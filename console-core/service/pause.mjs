// «Пауза агентов» в службе Linux и macOS — то же, что panel/agent-pause.ps1 у супервизора Windows
// (docs/ЭКСПЛУАТАЦИЯ.md, «Пауза агентов»). Решения и файл паузы — в ядре (agent-pause.mjs,
// pause-resume.mjs); здесь — остановить всех тем же путём, что «Остановить всех», погасить
// сервер моделей, после снятия поднимать занятых порциями. Пока пауза стоит, служба никого
// не будит: paused() смотрят присмотр (перезапуск, сон), таймеры, расписание и сервер моделей.

import { statSync } from "node:fs";

import { holdsAgent, isPaused, parsePauseValue, pauseFile, pauseView, programMatches, readPause } from "../agent-pause.mjs";
import { TextError, panelTranslator } from "../i18n.mjs";
import { stopModelServer } from "../model-server/index.mjs";
import { isProgramRunning } from "../platform/agent-processes.mjs";
import { backgroundCommands } from "../platform/processes.mjs";
import { announcePause, noticesOverdue } from "../pause-notice.mjs";
import { pauseAutoEnd, pauseDismiss, pauseOff, pauseOn, pauseStartFailed, pauseStep, pauseStopped } from "../pause-resume.mjs";

const TICK_MS = 3000;
const AUTO_MS = 10_000;
// Первую минуту паузы — добирать тех, чей подъём уже шёл (panel/agent-pause.ps1 так же).
const ENFORCE_MS = 60_000;

/** Строка службы → строка для ядра (rememberAgent): что агент делал до паузы. */
export function pauseRowOf(row, commandsOf) {
  const alive = row.pid > 0;
  return {
    key: row.agent.key, kind: row.agent.kind, id: row.agent.name, name: row.agent.name, state: row.state, alive,
    background: alive ? [row.pid, row.consolePid].filter(Boolean).flatMap((pid) => commandsOf(pid)) : [],
    chats: Array.isArray(row.chats) ? row.chats.map((c) => ({ key: c.key ?? c.chat ?? "", state: c.state })) : [],
  };
}

/**
 * stopAll(keys?) — остановить живых, как «Остановить всех» ({stopped, failed}); keys — только
 * этих; start(agent, due) — запустить, как кнопка, уже работающий — тоже ok; due() спрашивается, когда
 * дошла очередь агента: false — подъём отменён, вернуть null; release(agent) — снять остановку, поставленную
 * паузой (секретарю — отметку «остановлен оператором»), когда подъём не удался; agentOf(key) —
 * агент флота; programRunning(name) — открыта ли программа. Строки агентов служба отдаёт в tick
 * каждым проходом: что делал каждый до паузы, запоминается по строкам последнего прохода.
 * announce({ retry }) — сказать людям в чатах агентов (pause-notice.mjs): шлёт отдельный процесс,
 * его не ждут; retry — прошлая отправка не доделала.
 */
export function createServicePause({ env, now = Date.now, log, notify, stopAll, start, release = () => {}, agentOf, announce = (options) => announcePause(env, options),
  stopModels = () => stopModelServer(env), commandsOf = backgroundCommands, programRunning = (name) => isProgramRunning((processName) => programMatches(processName, name)) }) {
  const t = () => panelTranslator(env);
  const onCorrupt = ({ aside }) => log(`файл паузы испорчен, отложен: ${aside}`);
  let cache = { stamp: null, state: null };
  let nextTick = 0;
  let nextAuto = 0;
  let ticking = false; // подъём порции ждёт запусков — следующий тик не наслаивается
  let enforced = false; // первая проверка после запуска службы: пауза уже стояла
  let greeted = false; // первый тик службы: досказать то, что не успела прежняя
  const raising = new Set(); // порция, которую шаг поднимает прямо сейчас
  let lastRows = []; // строки последнего прохода присмотра (tick)

  /** Состояние паузы: файл перечитывается, только когда изменился. */
  function current() {
    let stamp = null;
    try { stamp = statSync(pauseFile(env)).mtimeMs; } catch { /* нет файла — паузы нет */ }
    if (stamp !== cache.stamp) cache = { stamp, state: stamp === null ? null : readPause(env, { onCorrupt }) };
    return cache.state;
  }
  // После своей записи — перечитать: на системах с секундной датой файла запись в ту же
  // секунду дату не меняет.
  const wrote = () => { cache = { stamp: undefined, state: null }; };
  const paused = () => isPaused(current());
  /** key → держит ли пауза агента: поднимать его остальным подсистемам службы нельзя. */
  function holds() {
    const state = current();
    return (key) => raising.has(key) || holdsAgent(state, key);
  }

  /** Ещё ли поднимать агента из порции: владелец мог его остановить или поставить новую паузу. */
  const due = (key) => { const state = current(); return state?.state === "resuming" && state.agents.some((a) => a.key === key && a.status === "starting"); };

  /**
   * Владелец останавливает агентов: их подъём после паузы отменён — и ждущих порции, и тех, кого
   * она поднимает сейчас. Возвращает ключи отменённых. Сбой записи остановке не мешает.
   */
  function dismiss(agents) {
    try {
      const keys = pauseDismiss(env, agents.map((agent) => agent.key), { now: new Date(now()), log, onCorrupt });
      if (keys.length) { wrote(); log(`пауза агентов: подъём отменён владельцем: ${keys.join(", ")}`); }
      return keys;
    } catch (error) { log(`пауза агентов: подъём не отменён: ${error.message}`); return []; }
  }

  async function on(choice) {
    if (paused()) throw new TextError("pause.error.already");
    const rows = lastRows.filter((row) => !row.agent.problem);
    const state = pauseOn(env, rows.map((row) => pauseRowOf(row, commandsOf)), choice, { now: new Date(now()), onCorrupt });
    wrote();
    log(`пауза агентов: останавливаю ${rows.filter((r) => r.pid).length}`);
    const { stopped, failed } = await stopAll();
    nextTick = 0; // остановленных отмечает ближайший тик
    let models = "";
    try { if (await stopModels()) models = ` ${t()("pause.answer.models_stopped")}`; } catch (error) { models = ` ${t()("pause.answer.models_not_stopped")}`; log(`пауза агентов: сервер моделей: ${error.message}`); }
    const view = pauseView(state, new Date(now()));
    const key = view.until ? "on_until" : view.program ? "on_program" : "on";
    const time = view.until ? new Date(view.until).toTimeString().slice(0, 5) : "";
    let message = t()(`pause.answer.${key}`, { count: stopped.length + failed.length, time, program: view.program ?? "" }) + models;
    if (failed.length) message += ` ${t()("pause.answer.not_stopped", { names: failed.join("; ") })}`;
    return { ok: failed.length === 0, message };
  }

  /** Команда pause: on, off, until:<ISO>, program:<имя>. */
  async function command(value) {
    // Пусто (клавиша консоли) — переключить.
    const choice = value === "" && paused() ? { on: false } : parsePauseValue(value, new Date(now()));
    if (choice.on) return on(choice);
    const state = pauseOff(env, { now: new Date(now()), by: "owner", onCorrupt });
    if (!state) return { ok: false, message: t()("pause.answer.not_paused") };
    wrote();
    announce();
    nextTick = 0;
    const view = pauseView(state, new Date(now()));
    log(`пауза агентов снята владельцем; поднимаются: ${view.toResume}`);
    return { ok: true, message: t()("pause.answer.off", { count: view.toResume, limit: view.limit }) };
  }

  /** Тик: свой конец паузы (срок, закрытая программа) и порции подъёма после снятия. */
  async function tick(rows) {
    lastRows = rows;
    if (ticking || now() < nextTick) return;
    ticking = true;
    try { await step(rows); } finally { ticking = false; }
  }
  async function step(rows) {
    nextTick = now() + TICK_MS;
    const state = current();
    if (state && !greeted) announce();
    else if (state && noticesOverdue(env, now())) announce({ retry: true });
    greeted = true;
    if (!state || state.state === "off") return;
    if (isPaused(state)) {
      await enforce(state, rows);
      confirmStopped(state, rows);
      if ((!state.until && !state.program) || now() < nextAuto) return;
      nextAuto = now() + AUTO_MS;
      const end = pauseAutoEnd(env, { now: new Date(now()), programRunning: state.program ? programRunning(state.program) : null, onCorrupt });
      if (end) { wrote(); announce(); nextTick = 0; log(`пауза агентов кончилась сама: ${end}`); notify(`pause.notice.ended_${end}`); }
      return;
    }
    // Непрочитанная строка живого («неизвестно») — как «запускается»: о нём ещё ничего не ясно.
    const live = new Map(rows.filter((row) => row.pid > 0).map((row) => [row.agent.key, { state: row.state === "unknown" ? "starting" : row.state, channel: row.channel ?? null }]));
    const portion = pauseStep(env, { now: new Date(now()), liveOf: (key) => live.get(key) ?? null, log, onCorrupt });
    wrote();
    const names = [];
    for (const { key } of portion.start) raising.add(key);
    try {
      for (const { key } of portion.start) {
        // Владелец поставил новую паузу посреди порции — остальных не поднимать.
        if (paused()) break;
        if (due(key) && await raise(key)) names.push(agentOf(key)?.name ?? key);
        raising.delete(key);
      }
    } finally { raising.clear(); }
    announce();
    if (names.length) notify("pause.notice.resuming", { names: names.join(", ") });
    if (portion.done) log("пауза агентов: подъём закончен");
  }

  /** Поднять одного из порции; false — не поднялся (отмечен) или подъём отменён. */
  async function raise(key) {
    const agent = agentOf(key);
    if (!agent) { startFailed(key); return false; }
    try {
      const result = await start(agent, () => due(key));
      if (!result) return false;
      if (!result.ok) throw new Error(result.message);
      return true;
    } catch (error) {
      log(`пауза агентов: ${key} не поднят: ${error.message}`);
      if (!due(key)) return false;
      try { release(agent); } catch (failure) { log(`пауза агентов: ${key}: ${failure.message}`); }
      startFailed(key);
      return false;
    }
  }
  const startFailed = (key) => { pauseStartFailed(env, key, { now: new Date(now()), onCorrupt }); wrote(); };

  /**
   * Отметить остановленных — по строкам этого прохода: им в чат уйдёт «на паузе». Остановленный
   * только что (enforce) отметится на следующем тике; непрочитанная строка — не «остановлен».
   */
  function confirmStopped(state, rows) {
    const up = new Set(rows.filter((row) => row.pid > 0 || row.state === "unknown").map((row) => row.agent.key));
    if (!(state.agents ?? []).some((a) => a.stopped === false && !up.has(a.key))) return;
    pauseStopped(env, (key) => up.has(key), { onCorrupt });
    wrote();
    announce();
  }

  /**
   * Пока пауза стоит, агенты лежат: первую минуту — все живые (их подъём шёл, когда пауза
   * началась, или их поднимала порция прошлой паузы); после запуска службы — те, кого пауза
   * останавливала (служба упала посреди остановки). Позже живой — запущен владельцем кнопкой.
   */
  async function enforce(state, rows) {
    const first = !enforced;
    enforced = true;
    const early = now() - Date.parse(state.since) < ENFORCE_MS;
    if (!early && !first) return;
    const listed = new Set((state.agents ?? []).map((a) => a.key));
    const keys = rows.filter((row) => row.pid > 0 && !row.agent.problem && (early || listed.has(row.agent.key))).map((row) => row.agent.key);
    if (!keys.length) return;
    log(`пауза агентов: подняты во время паузы, останавливаю: ${keys.join(", ")}`);
    const { failed } = await stopAll(new Set(keys));
    if (failed.length) log(`пауза агентов: не остановлены: ${failed.join("; ")}`);
  }

  return { paused, holds, dismiss, command, tick };
}
