// Сон и пробуждение агентов в службе Linux и macOS. Правила — как у супервизора Windows
// (panel/agent-sleep.ps1), кроме одного: спит только тот, кого служба усыпила сама.
// Остановленный владельцем агент не спит, а выключен, и сообщение его не поднимет.
//
// ГЛАВНОЕ ОГРАНИЧЕНИЕ. Telegram отдаёт обновления одному потребителю: getUpdates отсюда
// отобрал бы канал у агента и подтвердил бы то самое сообщение, ради которого его будят.
// Поэтому проба — getWebhookInfo: он читает число ждущих обновлений и ничего не меняет.
//
// Реакции и правки ждут в той же очереди, но агента не будят: подъём сессии Claude — это
// платный ход модели, и каждый 👍 спящему агенту стоил бы его. Поэтому, когда что-то ждёт,
// содержимое очереди смотрит onlyQuiet — getUpdates БЕЗ offset. Подтверждает очередь только
// offset, так что ничего не теряется; у спящего агента нет своего опроса, отбирать канал не у
// кого. Любая неясность (сбой, 409, полная страница) — будить, как раньше.
//
// Сообщение, принятое перед самым сном, Telegram уже не покажет: оно лежит на диске у
// агента. Поэтому работа на диске (fleet.mjs, pendingWork) тоже не даёт спать и будит.

import { idleStartOf } from "../state-since.mjs";
import { SUPERVISOR_POLICY } from "../supervisor-policy.mjs";
import { createTelegramApi } from "../telegram-api.mjs";

// Числа — console-core/supervisor-policy.json (sleep), их же читает супервизор Windows.
const { sleep: policy } = SUPERVISOR_POLICY;
export const IDLE_MS = policy.idleMinutes * 60_000; // столько простоя до сна
export const PROBE_MS = policy.probeSeconds * 1000; // как часто спрашивать Telegram об одном спящем
export const FLOOD_MS = policy.floodBackoffSeconds * 1000; // пауза после 429: ранний запрос продлевает запрет
export const FAIL_GRACE_MS = policy.failGraceSeconds * 1000; // секундный обрыв связи — ещё не сбой
export const PROBE_TIMEOUT_MS = policy.probeTimeoutSeconds * 1000;
export const MAX_PROBES = policy.maxProbes;

/** Токен не попадает ни в журнал, ни в панель: ошибка запроса может содержать его адрес. */
export function hideToken(text) {
  return String(text ?? "").replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<токен скрыт>");
}

/** Сколько обновлений ждёт бота. Не удалось узнать — исключение, а не ноль: с нулём агент не проснулся бы. */
export async function pendingUpdates(token, { base, fetchImpl = globalThis.fetch }) {
  const tg = createTelegramApi(token, { base, fetchImpl });
  const response = await tg.request("getWebhookInfo", undefined, { timeoutMs: PROBE_TIMEOUT_MS });
  const body = await response.json().catch(() => null);
  const count = body?.result?.pending_update_count;
  if (!response.ok || body?.ok !== true || !Number.isSafeInteger(count) || count < 0) {
    throw Object.assign(new Error(hideToken(body?.description || `HTTP ${response.status}`)), { flood: response.status === 429 });
  }
  return count > 0 && await onlyQuiet(tg) ? 0 : count;
}

export const QUIET_UPDATES = ["edited_message", "message_reaction"];
const PEEK_LIMIT = 100;

async function onlyQuiet(tg) {
  try {
    const response = await tg.request("getUpdates", undefined, { timeoutMs: PROBE_TIMEOUT_MS, query: `timeout=0&limit=${PEEK_LIMIT}` });
    const body = await response.json();
    const waiting = response.ok && body?.ok === true && Array.isArray(body.result) ? body.result : [];
    return waiting.length > 0 && waiting.length < PEEK_LIMIT && waiting.every((update) => QUIET_UPDATES.some((kind) => update[kind]));
  } catch { return false; }
}

/**
 * Память о простое и пробах между тиками. Что делать с агентом, решает служба.
 * probe(token) — число ждущих обновлений или исключение.
 */
export function createSleepWatch({ now = Date.now, probe, log = () => {} }) {
  const idleSince = new Map();
  const backdated = new Map(); // key -> запуск процесса, чьё прошлое уже взято в отсчёт
  const probes = new Map(); // key -> { running, nextAt, count, failingSince }
  let running = 0;

  return {
    /**
     * Простаивает ли агент достаточно долго. Зовётся на каждом тике живого агента. facts —
     * последний ход (lastActivity) и запуск процесса (startedAt): простой начинается с хода, но
     * не раньше запуска (idleStartOf, console-core/state-since.mjs), и перезапуск службы его не
     * обнуляет (29.12.2026). Не известно одно из двух — с этого тика. Прошлое берётся один раз на
     * процесс: отсчёт, начатый заново (сон отложен, мягкая остановка ещё идёт), — с этого тика.
     */
    idleLongEnough(key, idle, limitMs = IDLE_MS, facts = {}) {
      probes.delete(key); // о живом агенте Telegram не спрашиваем
      if (!idle) { idleSince.delete(key); return false; }
      if (!idleSince.has(key)) {
        const past = backdated.get(key) !== facts?.startedAt ? idleStartOf({ now: now(), lastActivity: facts?.lastActivity, processStart: facts?.startedAt }) : null;
        if (past !== null) backdated.set(key, facts.startedAt);
        idleSince.set(key, past ?? now());
      }
      return now() - idleSince.get(key) >= limitMs;
    },
    /** Начать отсчёт простоя заново — с этого момента (идёт фоновая работа, принятое сообщение). */
    resetIdle(key) { idleSince.set(key, now()); },
    /** С какого момента идёт отсчёт простоя (мс) или null — не простаивает. */
    idleSince: (key) => idleSince.get(key) ?? null,
    /** Продолжить чужой отсчёт — того, кто присматривал раньше; startedAt — чей это процесс (idleLongEnough). */
    restore(key, { since, startedAt = null }) { idleSince.set(key, since); backdated.set(key, startedAt); },
    /** Агент больше не спит: поднят, остановлен или убран. */
    forget(key) { idleSince.delete(key); probes.delete(key); },

    /** Спящий агент: "wake" — ждут сообщения, "failed" — Telegram давно не отвечает, "sleep" — спит. */
    check(key, readToken) {
      idleSince.delete(key);
      if (!probes.has(key)) probes.set(key, { running: false, nextAt: 0, count: 0, failingSince: null });
      const state = probes.get(key);
      if (state.count > 0) return "wake";
      if (!state.running && now() >= state.nextAt && running < MAX_PROBES) {
        state.running = true;
        running++;
        // Через then: и нечитаемый токен — сбой пробы этого агента, а не всей службы.
        Promise.resolve().then(() => probe(readToken())).then((count) => {
          Object.assign(state, { count, failingSince: null, nextAt: now() + PROBE_MS });
        }, (error) => {
          if (state.failingSince === null) log(`${key}: Telegram не ответил на пробу: ${hideToken(error.message)}`);
          state.failingSince ??= now();
          state.nextAt = now() + (error.flood ? FLOOD_MS : PROBE_MS);
        }).finally(() => { state.running = false; running--; });
      }
      return state.failingSince !== null && now() - state.failingSince >= FAIL_GRACE_MS ? "failed" : "sleep";
    },
  };
}
