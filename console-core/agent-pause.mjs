// «Пауза агентов» (игровой режим, docs/ЭКСПЛУАТАЦИЯ.md, «Пауза агентов»): один выключатель
// освобождает процессор, память и видеокарту — все агенты и все их процессы остановлены, —
// и после снятия каждый занятый агент спокойно продолжает с того же места.
//
// Здесь — правда о паузе и решения, без процессов: что запомнить, кого и сколько поднимать,
// что сказать агенту, когда пауза кончается сама. Останавливают и поднимают супервизоры
// (panel/agent-pause.ps1 на Windows, console-core/service/pause.mjs на Linux и macOS); таймеры
// при паузе молчат (timers-fire.mjs), сообщение агенту доставляет pause-resume.mjs.
//
// Файл — runtime/pause.json каталога консоли; переживает перезапуск службы и машины:
//   { version, state: "paused" | "resuming" | "off", since, until, program, programSeen,
//     endedAt, endedBy, finishedAt, agents: [запись], modelServer, spans: [{from, to}] }
// запись: { key, kind, id, name, was: working|background|idle|secretary, background: [команды],
//   chats: [ключи], stopped (остановка подтверждена), continued (пауза оборвала подъём после
//   прошлой: она для этого агента не кончалась), resume, status: waiting|starting|done|failed,
//   startedAt, upSince (с какого времени работает), upState (код состояния, с которым поднялся),
//   messaged, dismissed (владелец остановил его посреди подъёма: не поднимается) }. finishedAt — подъём закончен. Сообщения людям по этим полям — pause-notice.mjs.
// spans — прошлые паузы (последние MAX_SPANS): срок доставки события таймера их не считает.

import { join } from "node:path";

import { displayCommand } from "./agent-reap.mjs";
import { readJsonState, writeFileAtomic } from "./fsutil.mjs";
import { TextError } from "./i18n.mjs";
import { consoleHome } from "./paths.mjs";
import { serviceText } from "./service-text.mjs";

export const PAUSE_VERSION = 1;
/** Сколько агентов поднимается одновременно при снятии паузы — тот же предел, что после запуска службы. */
export const RESUME_LIMIT = 12;
/** Агент, не поднявшийся за это время, больше не держит место в порции (поднимут его потом сообщение или таймер). */
export const RESUME_START_TIMEOUT_MS = 120_000;
/** Поднялся — значит, столько проработал: мост, упавший через секунду после запуска, не поднялся. */
export const RESUME_STEADY_MS = 10_000;
/**
 * Сколько ждать, что агент слышит Telegram. Дольше выдержек панели (30 с на Windows, 90 с в
 * launch-claude-shared.mjs): к этому сроку канала либо нет в самом состоянии, либо он мигает.
 */
export const RESUME_CHANNEL_MS = 120_000;
/** Состояния живого агента (agent-states.json), в которых он работать не может, пока не вмешается человек или срок. */
export const CANNOT_WORK = Object.freeze(["starting", "no-channel", "trust-prompt", "duplicate", "need-login", "limit", "isolation-blocked"]);
/** Сколько раз пробовать поднять агента после паузы. */
export const RESUME_TRIES = 3;
const MAX_SPANS = 20;
const MAX_COMMANDS = 8;
const MAX_CHATS = 20;
// Имя программы для «пока открыта программа»: только имя файла, без пути — его сравнивают с
// именами процессов и никогда не запускают.
const PROGRAM_RE = /^[\p{L}\p{N} ._()+-]{1,64}$/u;

export const pauseFile = (env = process.env) => join(consoleHome(env), "runtime", "pause.json");

/** Состояние паузы; нет файла — выключена. Испорченный откладывается рядом (readJsonState) — пауза снята. */
export function readPause(env = process.env, { onCorrupt } = {}) {
  const saved = readJsonState(pauseFile(env), { onCorrupt });
  return saved && ["paused", "resuming", "off"].includes(saved.state) ? saved : { version: PAUSE_VERSION, state: "off", spans: Array.isArray(saved?.spans) ? saved.spans : [] };
}

export function writePause(state, env = process.env) {
  writeFileAtomic(pauseFile(env), `${JSON.stringify(state, null, 2)}\n`);
}

export const isPaused = (state) => state?.state === "paused";

// --- выбор владельца -----------------------------------------------------------------------

/**
 * Значение команды pause: "on", "off", "until:<ISO>", "program:<имя>". Возвращает
 * { on, until, program } или исключение с ключом словаря.
 */
export function parsePauseValue(value, now = new Date()) {
  const text = String(value ?? "").trim();
  if (text === "on" || text === "") return { on: true, until: null, program: null };
  if (text === "off") return { on: false };
  if (text.startsWith("until:")) {
    const at = Date.parse(text.slice(6));
    if (!Number.isFinite(at) || at <= now.getTime() || at - now.getTime() > 7 * 24 * 3600_000) throw new TextError("pause.error.bad_until");
    return { on: true, until: new Date(at).toISOString(), program: null };
  }
  if (text.startsWith("program:")) {
    const program = text.slice(8).trim();
    if (!PROGRAM_RE.test(program)) throw new TextError("pause.error.bad_program");
    return { on: true, until: null, program };
  }
  throw new TextError("pause.error.bad_value");
}

// --- что запомнить -------------------------------------------------------------------------

/**
 * Запись об агенте до паузы. row — {key, kind, id, name, state, alive, background: [команды],
 * chats: [{key, state}]}: state — код состояния супервизора. Поднимать после паузы — кто был
 * занят (ход, фоновая работа) и секретарей: их сообщением не разбудить.
 */
export function rememberAgent(row) {
  const background = (row.background ?? []).map((c) => displayCommand(String(c))).filter(Boolean).slice(0, MAX_COMMANDS);
  const chats = (row.chats ?? []).filter((c) => c?.state === "working" || c?.state === "queued").map((c) => String(c.key)).slice(0, MAX_CHATS);
  const was = row.kind === "secretary" ? "secretary" : background.length ? "background" : row.state === "working" || chats.length ? "working" : "idle";
  return {
    key: String(row.key), kind: String(row.kind), id: String(row.id ?? ""), name: String(row.name ?? row.key),
    was, background, chats, stopped: false, continued: false, resume: was !== "idle", status: was === "idle" ? "done" : "waiting",
    startedAt: null, upSince: null, upState: null, messaged: false,
  };
}

/** Начать паузу: rows — живые агенты флота. Уже на паузе — отказ (второй снимок затёр бы первый). */
export function beginPause(previous, rows, { now = new Date(), until = null, program = null, modelServer = false } = {}) {
  if (previous?.state === "paused") throw new TextError("pause.error.already");
  // Порция прошлой паузы ещё поднимается: ждущие и поднимающиеся переходят в новую паузу.
  // Простаивавшие — тоже: их остановила пауза, и о её конце им ещё скажут (pause-notice.mjs).
  const unfinished = previous?.state === "resuming" ? (previous.agents ?? []).filter((a) => a.status !== "failed" && !a.dismissed) : [];
  const interrupted = new Set(unfinished.map((a) => a.key));
  const carried = unfinished.filter((a) => !a.resume || a.status === "waiting" || a.status === "starting");
  // Уже поднятый прошлой порцией сейчас обычно простаивает: «занят до первой паузы» не теряется.
  const carriedBy = new Map(unfinished.filter((a) => a.resume).map((a) => [a.key, a]));
  const fresh = rows.filter((r) => r.alive).map((r) => ({ ...rememberAgent(r), continued: interrupted.has(String(r.key)) })).map((a) => {
    const before = carriedBy.get(a.key);
    return before && !a.resume ? { ...a, was: before.was, background: before.background, chats: before.chats, resume: true, status: "waiting" } : a;
  });
  const keys = new Set(fresh.map((a) => a.key));
  return {
    version: PAUSE_VERSION, state: "paused", since: now.toISOString(), until, program, programSeen: false, endedAt: null, endedBy: null,
    agents: [...fresh, ...carried.filter((a) => !keys.has(a.key)).map((a) => ({ ...a, stopped: false, continued: true, status: a.resume ? "waiting" : "done", startedAt: null, upSince: null, upState: null, messaged: false, tries: 0 }))],
    modelServer: Boolean(modelServer), spans: (previous?.spans ?? []).slice(-MAX_SPANS),
  };
}

/**
 * Отметить остановленных: кто из списка паузы больше не работает. Ничего не изменилось — то же
 * состояние. Записи прошлой версии панели (поля stopped нет) не отмечаются: их остановили давно.
 */
export function markStopped(state, isUp) {
  if (!isPaused(state)) return state;
  const fresh = (a) => a.stopped === false && !isUp(a.key);
  if (!(state.agents ?? []).some(fresh)) return state;
  return { ...state, agents: state.agents.map((a) => (fresh(a) ? { ...a, stopped: true } : a)) };
}

/** Снять паузу: by — owner | time | program. Не на паузе — null (снимать нечего). */
export function endPause(state, { now = new Date(), by = "owner" } = {}) {
  if (!isPaused(state)) return null;
  const spans = [...(state.spans ?? []), { from: state.since, to: now.toISOString() }].slice(-MAX_SPANS);
  return { ...state, state: "resuming", endedAt: now.toISOString(), endedBy: by, spans };
}

/**
 * Кончается ли пауза сама: срок прошёл — "time"; программа была открыта и закрылась —
 * "program". programRunning — открыта ли сейчас (null — не узнали: ничего не решаем).
 * Возвращает { end: причина | null, state } — state с отметкой «программу видели».
 */
export function autoEnd(state, { now = new Date(), programRunning = null } = {}) {
  if (!isPaused(state)) return { end: null, state };
  if (state.until && Date.parse(state.until) <= now.getTime()) return { end: "time", state };
  if (state.program && programRunning !== null) {
    if (programRunning && !state.programSeen) return { end: null, state: { ...state, programSeen: true } };
    if (!programRunning && state.programSeen) return { end: "program", state };
  }
  return { end: null, state };
}

/** Совпадает ли имя процесса с программой паузы (без регистра и без «.exe»). */
export function programMatches(processName, program) {
  const norm = (s) => String(s ?? "").trim().toLowerCase().replace(/\.(exe|app)$/, "");
  return Boolean(program) && norm(processName.split(/[\\/]/).at(-1)) === norm(program);
}

// --- снятие: понемногу ------------------------------------------------------------------------

/** Все подняты или не поднялись — подъём закончен. */
function finishIfDone(state, now) {
  const finished = state.agents.every((a) => a.status === "done" || a.status === "failed");
  return finished ? { ...state, state: "off", finishedAt: now.toISOString() } : state;
}

/**
 * С каким состоянием агент поднялся; null — ещё не ясно. Поднялся — проработал RESUME_STEADY_MS и
 * слышит Telegram; состояние, в котором он работать не может, ясно и без канала.
 */
function settledState({ state, channel }, upMs) {
  if (upMs < RESUME_STEADY_MS) return null;
  if (channel === true || CANNOT_WORK.includes(state)) return state;
  if (upMs < RESUME_CHANNEL_MS) return null;
  // null — супервизор или лаунчер прошлой версии о канале не говорит; его состояние уже учло потерю.
  return channel === false ? "no-channel" : state;
}

/**
 * Держит ли пауза агента: стоит сама или он ждёт своей порции подъёма. Такого поднимает только
 * подъём паузы — не сон, не срок и не правила перезапуска: иначе порция не имела бы предела.
 */
export function holdsAgent(state, key) {
  return isPaused(state) || (state?.state === "resuming" && (state.agents ?? []).some((a) => a.key === key && a.resume && a.status === "waiting"));
}

/**
 * Шаг снятия паузы. liveOf(key) — живой агент { state: код состояния, channel: слышит ли он
 * Telegram (true | false | null — не известно) }, null — не работает. Работающий
 * («запускается» — ещё не работает) освобождает место в порции сразу, а done отмечается, когда
 * ясно, с чем он поднялся (settledState). Зависшие дольше RESUME_START_TIMEOUT_MS — снова в очередь.
 * В свободные места (не больше limit одновременно поднимающихся) — следующие ждущие.
 * Возвращает { start: [записи], state } — state "off", когда ждать больше некого.
 */
export function resumeStep(state, { now = new Date(), liveOf = () => null, limit = RESUME_LIMIT, startTimeoutMs = RESUME_START_TIMEOUT_MS } = {}) {
  if (state?.state !== "resuming") return { start: [], state };
  const at = now.getTime();
  const agents = (state.agents ?? []).map((a) => {
    if (a.status !== "starting") return a;
    const live = liveOf(a.key);
    if (live && live.state !== "starting") {
      const upSince = a.upSince ?? now.toISOString();
      const upState = settledState(live, at - Date.parse(upSince));
      return upState ? { ...a, upSince, status: "done", upState } : { ...a, upSince };
    }
    if (at - Date.parse(a.startedAt) < startTimeoutMs) return a.upSince ? { ...a, upSince: null } : a;
    // Процесс есть, но так и «запускается»: второй раз запускать нечего.
    if (live) return { ...a, status: "done", upState: live.state };
    // Не поднялся вовремя (вкладка не открылась, супервизор упал между шагом и запуском) —
    // в очередь снова; после RESUME_TRIES попыток — failed: место не держит вечно.
    const tries = (a.tries ?? 0) + 1;
    return { ...a, tries, status: tries >= RESUME_TRIES ? "failed" : "waiting", startedAt: null, upSince: null };
  });
  let free = limit - agents.filter((a) => a.status === "starting" && !a.upSince).length;
  const start = [];
  const next = agents.map((a) => {
    if (free <= 0 || !a.resume || a.status !== "waiting") return a;
    free--;
    const started = { ...a, status: "starting", startedAt: now.toISOString() };
    start.push(started);
    return started;
  });
  return { start, state: finishIfDone({ ...state, agents: next }, now) };
}

const unsettled = (a) => a.status === "waiting" || a.status === "starting";

/** Запуск агента отказал (причина в журнале): запись больше не ждёт. Решённую раньше (остановил владелец) не меняет. */
export const markFailed = (state, key, now = new Date()) =>
  finishIfDone({ ...state, agents: (state.agents ?? []).map((a) => (a.key === key && unsettled(a) ? { ...a, status: "failed" } : a)) }, now);

/**
 * Владелец остановил агентов посреди подъёма: ждущие и поднимающиеся из keys больше не
 * поднимаются и сообщений о паузе не получают. → { dismissed: [записи до отмены], state }.
 */
export function dismissFromResume(state, keys, now = new Date()) {
  const wanted = new Set(keys);
  const dismissed = state?.state === "resuming" ? (state.agents ?? []).filter((a) => wanted.has(a.key) && a.resume && unsettled(a)) : [];
  if (!dismissed.length) return { dismissed, state };
  const agents = state.agents.map((a) => (dismissed.includes(a) ? { ...a, status: "done", dismissed: true, messaged: false } : a));
  return { dismissed, state: finishIfDone({ ...state, agents }, now) };
}

/** Отметить запись (messaged — сообщение агенту доставлено). */
export function markAgent(state, key, patch) {
  return { ...state, agents: (state.agents ?? []).map((a) => (a.key === key ? { ...a, ...patch } : a)) };
}

// --- время паузы -----------------------------------------------------------------------------

/**
 * Сколько из промежутка [fromMs, toMs] пришлось на паузы: прошлые (spans) и идущую. Срок
 * доставки события таймера (30 мин) этого времени не считает — событие, поставленное за
 * минуту до паузы, не сгорает, пока владелец играет.
 */
export function pausedWithin(state, fromMs, toMs, nowMs = toMs) {
  const spans = [...(state?.spans ?? [])];
  if (isPaused(state)) spans.push({ from: state.since, to: new Date(nowMs).toISOString() });
  let total = 0;
  for (const span of spans) {
    const a = Math.max(fromMs, Date.parse(span.from));
    const b = Math.min(toMs, Date.parse(span.to));
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) total += b - a;
  }
  return total;
}

// --- текст агенту ----------------------------------------------------------------------------

const pad = (n) => String(n).padStart(2, "0");
/** Время для текста: ЧЧ:ММ, если день тот же, иначе ДД.ММ ЧЧ:ММ (местное время машины). */
export function clockText(iso, sameDayAs = iso) {
  const d = new Date(iso);
  const other = new Date(sameDayAs);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === other.toDateString() ? time : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${time}`;
}

/**
 * Сообщение агенту после паузы, с пометкой «⚙️ Панель:» на языке t: с какого по какое время
 * стояла работа, какие фоновые команды оборваны (запомненные до остановки и убранные после),
 * какие чаты были заняты, и просьба проверить недоделанное и продолжить.
 */
export function resumeMessage(entry, { since, endedAt, reaped = [] }, t) {
  const commands = [...new Set([...(entry.background ?? []), ...reaped])].slice(0, MAX_COMMANDS);
  const parts = [t("pause.resume.message", { from: clockText(since), to: clockText(endedAt, since) })];
  if (commands.length) parts.push(t("pause.resume.commands", { list: commands.map((c) => `«${c}»`).join("; ") }));
  if (entry.chats?.length) parts.push(t("pause.resume.chats", { list: entry.chats.join(", ") }));
  parts.push(t("pause.resume.continue"));
  return serviceText(parts.join(" "), t);
}

// --- для страницы ------------------------------------------------------------------------------

/** Что показать в веб-панели: без путей каталогов; команды — уже очищенные супервизором. */
export function pauseView(state, now = new Date()) {
  if (!state || state.state === "off") {
    const last = state?.spans?.at(-1) ?? null;
    return { active: false, resuming: false, last, limit: RESUME_LIMIT };
  }
  const agents = (state.agents ?? []).map((a) => ({ key: a.key, name: a.name, kind: a.kind, was: a.was, background: a.background ?? [], status: a.status, resume: a.resume }));
  return {
    active: isPaused(state), resuming: state.state === "resuming", since: state.since, until: state.until ?? null, program: state.program ?? null,
    programSeen: Boolean(state.programSeen), endedAt: state.endedAt ?? null, minutes: Math.max(0, Math.floor((now.getTime() - Date.parse(state.since)) / 60_000)),
    modelServer: Boolean(state.modelServer), agents, limit: RESUME_LIMIT,
    toResume: agents.filter((a) => a.resume).length, resumed: agents.filter((a) => a.resume && (a.status === "done" || a.status === "failed")).length,
  };
}
