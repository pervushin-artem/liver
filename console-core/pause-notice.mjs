// Пауза агентов — что сказать людям (docs/ЭКСПЛУАТАЦИЯ.md, «Пауза агентов»). В чат каждого
// остановленного паузой агента его бот пишет «на паузе», а после снятия — что стало с агентом
// на деле: продолжает, ждёт, запущен, но работать не может, не запустился. Пишет панель: сам
// агент на паузе остановлен.
//
// Что сказать — чистые решения от файла паузы (agent-pause.mjs) и файла «что уже сказано».
// Отправляет отдельный короткий процесс (pause-cli.mjs notify), поэтому ни медленная сеть, ни
// 429 не задерживают остановку и подъём агентов, а перезапуск супервизора отправку не обрывает.
// Оба супервизора только зовут announcePause после своей записи в файл паузы.
//
// Каждое сообщение — не больше одного раза. «Сказано» пишется ДО отправки: процесс, убитый
// посреди неё, сообщение потеряет, но не повторит. Повторяется только то, что заведомо не
// дошло (соединение не состоялось, 429). Файл runtime/pause-notices.json пишет один процесс —
// тот, что держит замок:
//   { version, agents: { <ключ>: { event, result: sending|sent|failed, told: paused|resumed|null, at } } }
// told — что человек видел последним: остановленному снова до «пауза снята» второго «на паузе» нет.

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { clockText, isPaused, readPause } from "./agent-pause.mjs";
import { readFleetStatus } from "./agent-status.mjs";
import { tryFileLock } from "./file-lock.mjs";
import { readJsonOrDefault, readJsonState, writeFileAtomic } from "./fsutil.mjs";
import { panelTranslator } from "./i18n.mjs";
import { OwnerMessageError, operatorTarget, ownerTarget, sendToOwner } from "./owner-message.mjs";
import { consoleHome } from "./paths.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { pidAlive } from "./platform/processes.mjs";
import { nodeChildEnv } from "./platform/programs.mjs";
import { serviceText } from "./service-text.mjs";
import { resolveAgent } from "./timers.mjs";

/** Сколько сообщений отправляется одновременно. */
export const NOTICE_LIMIT = 4;
/** Паузы повторов, когда соединение не состоялось. */
const NETWORK_DELAYS_MS = [2000, 5000, 15_000];
/** 429 с большим сроком не ждём: сообщение устареет. */
const MAX_FLOOD_WAIT_MS = 60_000;
const MAX_FLOODS = 3;
/** Предел работы процесса отправки; замок старше LOCK_STALE_MS — от убитого. */
const RUN_LIMIT_MS = 10 * 60_000;
const LOCK_STALE_MS = 15 * 60_000;
/** О подъёме, законченном раньше, не пишем: новость устарела. */
const FRESH_MS = 60 * 60_000;
/** Пока идёт отправка, файл паузы перечитывается: её могли снять или поставить снова. */
const RECHECK_MS = 1000;
const MAX_LOG_BYTES = 256 * 1024;

/** Состояния живого агента (agent-states.json), в которых он работать не может, пока не вмешается человек или срок. */
export const CANNOT_WORK = Object.freeze(["starting", "no-channel", "trust-prompt", "duplicate", "need-login", "limit", "isolation-blocked"]);

const CLI = fileURLToPath(new URL("./pause-cli.mjs", import.meta.url));
const runtimeFile = (name, env) => join(consoleHome(env), "runtime", name);
export const noticesFile = (env = process.env) => runtimeFile("pause-notices.json", env);
export const noticesLog = (env = process.env) => runtimeFile("pause-notices.log", env);

// --- что сказать ---------------------------------------------------------------------------

function resumedText(agent) {
  if (agent.status === "failed") return "failed";
  if (!agent.resume) return "idle";
  if (agent.status !== "done") return null; // ещё поднимается
  if (CANNOT_WORK.includes(agent.upState)) return "blocked";
  // «Продолжает работу» — только тот, кому передано её продолжить (секретарь ходами не работает).
  return agent.messaged ? "working" : "online";
}

/** Сообщение об одной записи паузы: { key, kind, id, phase, event, text } или null — сказать пока нечего. */
function noticeOf(state, agent, now) {
  const base = { key: agent.key, kind: agent.kind, id: agent.id };
  if (isPaused(state)) {
    return agent.stopped ? { ...base, phase: "paused", event: `paused:${state.since}`, text: state.until ? "paused_until" : state.program ? "paused_program" : "paused" } : null;
  }
  const over = state.state === "off";
  if (over && !(now.getTime() - Date.parse(state.finishedAt) < FRESH_MS)) return null;
  const text = over || state.state === "resuming" ? resumedText(agent) : null;
  return text && { ...base, phase: "resumed", event: `resumed:${state.endedAt}`, text, upState: agent.upState };
}

/** Что ещё не сказано. said — содержимое файла «что уже сказано» (может быть null). */
export function dueNotices(state, said, now = new Date()) {
  return (state?.agents ?? []).map((agent) => noticeOf(state, agent, now)).filter((notice) => {
    const last = said?.agents?.[notice?.key];
    return notice && last?.event !== notice.event && !(notice.phase === "paused" && last?.told === "paused");
  });
}

/** Текст сообщения на языке t. sleepEnabled === false — простаивавший сам на сообщение не проснётся. */
export function noticeText(notice, state, t, { sleepEnabled = null } = {}) {
  const key = notice.text === "idle" && sleepEnabled === false ? "idle_off" : notice.text;
  return serviceText(t(`pause.chat.${key}`, {
    time: state.until ? clockText(state.until, state.since) : "", program: state.program ?? "",
    state: notice.upState ? t(`state.${notice.upState}.label`) : "",
  }), t);
}

// --- запуск отправки -------------------------------------------------------------------------

function spawnNotify(env) {
  const child = spawn(process.execPath, [CLI, "notify"], { detached: true, stdio: "ignore", windowsHide: true, env: nodeChildEnv(env) });
  child.once("error", (error) => writeLog(env, `отправка не запущена: ${error.message}`));
  child.unref();
}

/** Есть что сказать — запустить отправку, не дожидаясь её. Сбой паузе не мешает: он в журнале. */
export function announcePause(env = process.env, { now = new Date(), start = spawnNotify } = {}) {
  try {
    if (dueNotices(readPause(env), readJsonOrDefault(noticesFile(env)), now).length) start(env);
  } catch (error) { writeLog(env, `сообщения о паузе: ${error.message}`); }
}

// --- отправка ----------------------------------------------------------------------------------

function writeLog(env, line) {
  const file = noticesLog(env);
  try {
    mkdirSync(dirname(file), { recursive: true });
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES) renameSync(file, `${file}.1`);
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch { /* журнал вспомогательный: писать о его сбое некуда */ }
}

function targetOf({ kind, id }, env) {
  if (kind === "secretary") return operatorTarget(id, env);
  const agent = resolveAgent(id, env);
  if (!agent?.stateDir || !agent.enabled) throw new OwnerMessageError("agent removed or disabled", "nobody");
  return ownerTarget(agent, env);
}

/** Сколько ждать до повтора; null — не повторять. */
function retryDelay(error, tries) {
  if (error.kind === "network") return NETWORK_DELAYS_MS[tries.network++] ?? null;
  if (error.kind === "flood" && error.retryAfterMs <= MAX_FLOOD_WAIT_MS && tries.flood++ < MAX_FLOODS) return Math.max(1000, error.retryAfterMs);
  return null;
}

/**
 * Отправить всё, что не сказано, и выйти. Работает один процесс: второй, не взяв замок, сразу
 * уходит — новое подберёт первый (он перечитывает файл паузы, пока шлёт, и ещё раз, отпустив
 * замок). send, target, wait — подмены в тестах.
 */
export async function runPauseNotices(env = process.env, { send = sendToOwner, target = targetOf, wait = sleep, now = () => new Date(), log = (line) => writeLog(env, line) } = {}) {
  const deadline = now().getTime() + RUN_LIMIT_MS;
  const t = panelTranslator(env);
  const settled = new Set(); // разобранное этим процессом — и когда записать «сказано» не вышло
  const idOf = (notice) => `${notice.key} ${notice.event}`;
  let said = null;
  const load = () => {
    const saved = readJsonState(noticesFile(env), { onCorrupt: ({ aside }) => log(`файл сообщений о паузе испорчен, отложен: ${aside}`) });
    said = { version: 1, agents: saved?.agents ?? {} };
  };
  let state = null;
  /** Свежее состояние паузы; файл занят (антивирус) — прежнее: перечитается через миг. */
  const refresh = () => {
    try { state = readPause(env, { onCorrupt: ({ aside }) => log(`файл паузы испорчен, отложен: ${aside}`) }); } catch (error) { log(`файл паузы не прочитан: ${error.message}`); }
    return state;
  };
  const pending = () => dueNotices(refresh(), said, now()).filter((notice) => !settled.has(idOf(notice)));
  const isCurrent = (notice) => (refresh()?.agents ?? []).some((a) => a.key === notice.key && noticeOf(state, a, now())?.event === notice.event);

  function record(notice, entry) {
    // Помним только агентов нынешней паузы: иначе файл рос бы с каждым удалённым агентом.
    const keys = new Set((refresh()?.agents ?? []).map((a) => a.key)).add(notice.key);
    said.agents = Object.fromEntries(Object.entries({ ...said.agents, [notice.key]: { event: notice.event, at: now().toISOString(), ...entry } }).filter(([key]) => keys.has(key)));
    writeFileAtomic(noticesFile(env), `${JSON.stringify(said, null, 2)}\n`);
  }

  async function deliver(notice, pause) {
    settled.add(idOf(notice));
    let told = said.agents[notice.key]?.told ?? null;
    let result = "failed";
    try {
      const text = noticeText(notice, pause, t, { sleepEnabled: readFleetStatus(env).sleepEnabled });
      const to = target(notice, env);
      record(notice, { result: "sending", told: notice.phase });
      const tries = { network: 0, flood: 0 };
      for (;;) {
        try { await send(to, text, { env }); told = notice.phase; break; } catch (error) {
          if (error.kind === "uncertain") told = notice.phase;
          const delay = error instanceof OwnerMessageError ? retryDelay(error, tries) : null;
          if (delay === null || now().getTime() + delay > deadline) throw error;
          await wait(delay);
          if (!isCurrent(notice)) throw new OwnerMessageError("outdated", "nobody");
        }
      }
      result = "sent";
    } catch (error) { log(`${notice.key}: «${notice.text}» не отправлено: ${error.message}`); }
    try { record(notice, { result, told }); } catch (error) { log(`${notice.key}: итог отправки не записан: ${error.message}`); }
  }

  async function drain() {
    load();
    const running = new Map(); // ключ агента → отправка: одному агенту — строго по очереди
    for (;;) {
      const due = pending();
      if (now().getTime() < deadline) {
        for (const notice of due.filter((n) => !running.has(n.key)).slice(0, NOTICE_LIMIT - running.size)) {
          running.set(notice.key, deliver(notice, state).finally(() => running.delete(notice.key)));
        }
      } else if (due.length) log(`не успел за ${RUN_LIMIT_MS / 60_000} мин: ${due.map((n) => n.key).join(", ")}`);
      if (!running.size) return;
      const recheck = new AbortController();
      await Promise.race([...running.values(), sleep(RECHECK_MS, null, { signal: recheck.signal }).catch(() => { /* отправка кончилась раньше */ })]);
      recheck.abort();
    }
  }

  /** Замок или null — шлёт другой процесс. Повтор — на миг занятый файл (Windows) за владельца не считать. */
  async function acquire() {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(150);
      const release = tryFileLock(runtimeFile("pause-notices.lock", env), { staleMs: LOCK_STALE_MS, alive: pidAlive });
      if (release) return release;
    }
    return null;
  }

  try {
    while (now().getTime() < deadline) {
      const release = await acquire();
      if (!release) return;
      try { await drain(); } finally { release(); }
      if (!pending().length) return;
    }
  } catch (error) { log(`отправка прервана: ${error.message}`); }
}
