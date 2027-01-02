// Живое состояние для страницы: статус флота, консоли и память агентов — один источник на все окна.
// GET /api/live?status=<метка>&terminals=<метка>&memory=<метка>: страница называет нужные ей части и метку
// того, что у неё уже есть (пустая — ничего). Изменилось — ответ сразу и только изменившимся,
// { <часть>: { tag, data } }; нет — запрос ждёт перемены до HOLD_MS и отвечает {}. Это обычный запрос:
// Host, cookie и токен вкладки проверяет server-handle.mjs, а пока он ждёт, вход сверяется на каждом
// чтении — кончился, значит ответ, и следующий запрос получит свой 401.
//
// Часть — { everyMs, read(), same?(value), own?(session), settle?(прежнее, новое) }: читается раз в everyMs, пока её ждёт
// хоть одно окно, и один раз на всех; никто не ждёт — не читается. same — то, по чему видно перемену (без
// времени чтения), own — поля этой сессии, settle — какое из двух значений показывать (память дрожит).
// Прямые GET /api/status и /api/terminals (после действия человека) читают сейчас и идут через
// тот же источник: метка у них та же, и в ожидающие окна перемена уходит сразу.

import { createHash } from "node:crypto";

import { handlerFailure, HttpError } from "./server-errors.mjs";

/** Сколько ждёт запрос, когда ничего не меняется. */
const HOLD_MS = 25_000;
/** Ожидающих запросов разом; сверх — ответ сразу, и страница спрашивает раз в несколько секунд (live.js). */
const MAX_WAITERS = 16;

function createSource(name, { everyMs, read, same = (value) => value, own = () => null, settle = (_, next) => next }, { now, failed }) {
  const listeners = new Set();
  let asks = 0, last = null, triedAt = -Infinity, timer = null, reading = null;

  /** Прочитать сейчас. Ответ на вопрос старше уже пришедшего его не заменяет. */
  async function ask() {
    const asked = ++asks;
    triedAt = now();
    try {
      const got = await read();
      if (asked < (last?.asked ?? 0)) return;
      const value = last ? settle(last.value, got) : got;
      last = { asked, at: now(), value, key: value === last?.value ? last.key : JSON.stringify(same(value)) };
    } finally {
      triedAt = now();   // срок — от конца чтения: медленное не идёт без перерыва
      for (const listener of [...listeners]) listener();
    }
  }
  /** Чтение для ждущих: сбой — строка в журнале, а на странице остаётся прежнее. */
  function renew() {
    reading ??= ask().catch((error) => { if (handlerFailure(error) !== "refusal") failed(`live ${name}`, String(error?.stack ?? error)); })
      .finally(() => { reading = null; arm(); });
    return reading;
  }
  function arm() {
    if (timer || reading || !listeners.size) return;
    timer = setTimeout(() => { timer = null; renew(); }, Math.max(0, triedAt + everyMs - now()));
  }
  const fresh = () => last !== null && now() - last.at < everyMs;
  function view(session) {
    const mine = own(session);
    return { tag: createHash("sha256").update(JSON.stringify([last.key, mine])).digest("base64url").slice(0, 16), data: mine ? { ...last.value, ...mine } : last.value };
  }
  return {
    ask, view,
    /** Свежее значение, если оно есть: { tag, data } или null. */
    current: (session) => (fresh() ? view(session) : null),
    /** Для запроса без ожидания: он приходит раз в тот же срок, и на его границе значение ещё «свежее». */
    renewed: () => (last && now() - last.at < everyMs / 2 ? null : renew()),
    /** Звать listener после каждого чтения; вернёт отписку. */
    watch(listener) {
      listeners.add(listener);
      arm();
      return () => { listeners.delete(listener); if (!listeners.size) { clearTimeout(timer); timer = null; } };
    },
  };
}

/** parts — { status, terminals, memory }; now — часы сроков (не часы машины: их переводят). */
export function createLive({ tr, failed }, parts, { holdMs = HOLD_MS, maxWaiters = MAX_WAITERS, now = () => performance.now() } = {}) {
  const sources = new Map(Object.entries(parts).map(([name, part]) => [name, createSource(name, part, { now, failed })]));
  let waiters = 0;

  async function answer(name, session) {
    const source = sources.get(name);
    await source.ask();
    const { tag, data } = source.view(session);
    return { ...data, tag };
  }

  async function live(_, __, session, url, request) {
    const known = [...sources].filter(([name]) => url.searchParams.has(name)).map(([name, source]) => [name, source, url.searchParams.get(name)]);
    if (!known.length) throw new HttpError(404, tr("server.no_method"));
    const news = () => Object.fromEntries(known.map(([name, source, tag]) => [name, source.current(session), tag]).filter(([, value, tag]) => value && value.tag !== tag));
    if (waiters >= maxWaiters) {
      await Promise.all(known.map(([, source]) => source.renewed()));
      return news();
    }
    const ready = news();
    if (Object.keys(ready).length) return ready;
    waiters += 1;
    const ends = [];
    try {
      return await new Promise((resolve) => {
        const look = () => {
          const changed = request.allowed() ? news() : null;   // вход кончился — без данных
          if (!changed || Object.keys(changed).length) resolve(changed ?? {});
        };
        const timer = setTimeout(() => resolve({}), holdMs);
        ends.push(() => clearTimeout(timer), ...known.map(([, source]) => source.watch(look)));
        request.onClose(() => resolve({}));
      });
    } finally {
      waiters -= 1;
      for (const end of ends) end();
    }
  }

  const routes = [
    ["GET", /^\/api\/live$/, live],
    ["GET", /^\/api\/status$/, (_, __, session) => answer("status", session)],
    ["GET", /^\/api\/terminals$/, (_, __, session) => answer("terminals", session)],
  ];
  return { routes };
}
