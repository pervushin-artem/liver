// Таймеры панели: долговечные расписания агентов (запрос оператора 31.10.2026).
//
// Зачем. Агент Claude умеет ставить себе задания сам (CronCreate, /loop), но они
// живут в памяти сессии: «Recurring tasks auto-expire after 7 days» и пропадают при
// перезапуске. Оператору нужно другое — «раз в час проверяй почту», бессрочно, видно
// и управляемо в панели. Поэтому расписанием владеет ПАНЕЛЬ, а не сессия:
//
//   %AGENT_CONSOLE_HOME%\timers.json          что и когда будить (этот модуль)
//   %AGENT_CONSOLE_HOME%\timers\inbox\<id>\   события, ждущие доставки в сессию
//   %AGENT_CONSOLE_HOME%\timers\keys\<id>.key ключ подписи событий агента
//   %AGENT_CONSOLE_HOME%\timers\listeners\    кто сейчас слушает в сессии агента
//
// Доставка в живую сессию Claude — хуком с `asyncRewake` (timer-listener.mjs): Claude
// Code держит такой хук в фоне и, когда тот выходит с кодом 2, будит модель его
// выводом — и простаивающую тоже. Проверено исполнением на claude 2.1.316: событие
// дошло до простаивающей сессии за ~6 с. Почему не канал MCP и не ввод в консоль —
// docs/ТАЙМЕРЫ.md.
//
// Таймер не исчезает сам НИКОГДА: ни сроком жизни, ни перезапуском. Конец — только
// явный (`until`, задаётся оператором) или удаление. Закончившийся по `until` таймер
// остаётся в списке с пометкой.
//
// Все изменения timers.json идут под одним замком (withStoreLock): пишут его демон,
// хук в сессии, консольная и веб-панель, и без замка они затирали бы друг друга.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync,
  statSync, utimesSync, writeFileSync,
} from "node:fs";
import { uptime } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";

import { nextRun } from "./cron-schedule.mjs";
import { ScheduleStore } from "./schedule-store.mjs";
import { recordEvent } from "./agent-history.mjs";
import { loadConfig } from "./config.mjs";
import { knownEngine } from "./engines.mjs";
import { foreignOrigin, hasForeign, mergeOrigin, provenanceLine, splitProvenance } from "./foreign-log.mjs";
import { writeFileAtomic, stripBom } from "./fsutil.mjs";
import { withFileLock } from "./file-lock.mjs";
import { TextError, translator } from "./i18n.mjs";
import { isValidId } from "./ids.mjs";
import { codexChannelsRoot, configPath, consoleHome, stateDirOf } from "./paths.mjs";

import { isMain } from "./platform/is-main.mjs";
export const TIMERS_VERSION = 1;
export const OFFLINE_POLICIES = ["skip", "start"];
// Сколько ждать доставки события, прежде чем признать её несостоявшейся. Тридцать
// минут покрывают и подъём спящего агента, и долгий ход занятого.
export const DELIVERY_GIVE_UP_MS = 30 * 60_000;
// Пределы для таймеров, которые агент заводит сам: без них ошибка агента («каждую
// минуту») превращается в бесконечный расход подписки.
export const AGENT_LIMITS = { minEveryMinutes: 5, maxTimers: 20, maxPromptLength: 4000 };
export const OPERATOR_LIMITS = { minEveryMinutes: 1, maxTimers: 200, maxPromptLength: 20000 };
const MAX_EVERY_MINUTES = 366 * 24 * 60;
const HISTORY_KEEP = 200;

// --- тексты (locales/*/core-timers.json) ----------------------------------------
//
// Итог срабатывания (lastResult, строка истории) хранит detail по-русски — его читают
// консоль, timers-cli и тесты — и рядом detailKey/detailParams, чтобы веб-панель
// показала его на своём языке (resultText). Параметр может сам быть фразой
// { key, params }: так «не доставлено за 30 мин: <причина>» переводится целиком.

let ruTranslator = null;
function ru() { return (ruTranslator ??= translator("ru")); }

function render(key, params, t) {
  const filled = {};
  for (const [name, value] of Object.entries(params ?? {})) {
    filled[name] = value && typeof value === "object" && typeof value.key === "string" ? render(value.key, value.params, t) : value;
  }
  return t(key, filled);
}

/** Поля итога: detail по-русски плюс ключ для перевода. */
function detailOf(key, params = {}) {
  return { detail: render(key, params, ru()), detailKey: key, detailParams: params };
}

/** Текст ошибки как параметр фразы: у TextError — сама фраза, у прочих — как есть. */
function errorPhrase(error) {
  return error?.key ? { key: error.key, params: error.params } : String(error?.message ?? error ?? "");
}

/** Пояснение итога (lastResult, строки истории) на языке t; старые записи без ключа — как есть. */
export function resultText(result, t = ru()) {
  if (!result) return "";
  if (result.detailKey && (t.has?.(result.detailKey) ?? true)) return render(result.detailKey, result.detailParams, t);
  return String(result.detail ?? "");
}

/** Итог с detail на языке t (для ответов веб-панели). */
export function localizeResult(result, t = ru()) {
  return result ? { ...result, detail: resultText(result, t) } : result;
}

// --- пути ---------------------------------------------------------------------

export function timersFile(env = process.env) { return join(consoleHome(env), "timers.json"); }
export function timersDir(env = process.env) { return join(consoleHome(env), "timers"); }
export function inboxDir(agentId, env = process.env) { return join(timersDir(env), "inbox", agentId); }
export function keyFile(agentId, env = process.env) { return join(timersDir(env), "keys", `${agentId}.key`); }
export function listenerFile(agentId, env = process.env) { return join(timersDir(env), "listeners", `${agentId}.json`); }
export function startRequestFile(agentId, env = process.env) { return join(timersDir(env), "start-requests", `${agentId}.json`); }
export function historyFile(agentId, env = process.env) { return join(timersDir(env), "history", `${agentId}.jsonl`); }
export function panelStateFile(env = process.env) { return join(timersDir(env), "panel-state.json"); }
export function daemonFile(env = process.env) { return join(timersDir(env), "daemon.json"); }


// --- процессы -----------------------------------------------------------------

export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

// Живость демона и слушателей — по пульсу, а не только по номеру процесса: после перезагрузки
// номер из файла достаётся другому процессу, и «жив» по номеру значило бы «демона больше не
// поднимут», а «Остановить → Всё» сняло бы чужую программу. Живым считается тот, кто отметился
// (файл переписан или тронут) после загрузки машины и не пропустил три пульса подряд — как
// держатели консолей (console-host/client.mjs).
export const DAEMON_TICK_MS = 15_000;
export const LISTENER_BEAT_MS = 10_000;
const MISSED_BEATS = 3;
export function beatFresh(file, beatMs, { now = Date.now(), bootedAt = Date.now() - uptime() * 1000 } = {}) {
  let at;
  try { at = statSync(file).mtimeMs; } catch { return false; }
  return at > bootedAt && now - at < MISSED_BEATS * beatMs;
}
/** Отметиться: тронуть свой файл, не переписывая его. */
export function touchBeat(file) {
  const t = new Date();
  try { utimesSync(file, t, t); return true; } catch { return false; }
}

function readJson(path, fallback = null) {
  try { return JSON.parse(stripBom(readFileSync(path, "utf8"))); } catch { return fallback; }
}

// --- замок хранилища ------------------------------------------------------------
//
// Общий замок на файл (file-lock.mjs): держат миллисекунды; оставшийся от упавшего процесса
// снимается по смерти владельца или по возрасту.
export function withStoreLock(env, fn, { timeoutMs = 10_000 } = {}) {
  mkdirSync(timersDir(env), { recursive: true });
  return withFileLock(join(timersDir(env), "store.lock"), fn, { timeoutMs, alive: pidAlive, busy: () => new TextError("timer.error.store_busy") });
}

// --- хранилище -----------------------------------------------------------------

export function emptyTimers() { return { version: TIMERS_VERSION, timers: [] }; }

export function loadTimers(env = process.env) {
  const path = timersFile(env);
  if (!existsSync(path)) return emptyTimers();
  let raw;
  try { raw = JSON.parse(stripBom(readFileSync(path, "utf8"))); }
  catch (error) {
    // Нечитаемый файл — НЕ пустой список: пустой выглядел бы как «таймеров нет», а
    // следующая запись молча стёрла бы все таймеры оператора.
    throw new TextError("timer.error.store_unreadable", { error: error.message });
  }
  return { version: TIMERS_VERSION, ...raw, timers: Array.isArray(raw.timers) ? raw.timers : [] };
}

export function saveTimers(data, env = process.env) {
  writeFileAtomic(timersFile(env), `${JSON.stringify(data, null, 2)}\n`);
}

function mutate(env, fn) {
  return withStoreLock(env, () => {
    const data = loadTimers(env);
    const result = fn(data);
    saveTimers(data, env);
    return result;
  });
}

// --- агенты ---------------------------------------------------------------------
//
// Таймер ссылается на агента по id: агент реестра любого движка или агент Codex
// старой схемы (каталог %USERPROFILE%\.codex\channels\<id> с agent.json вне реестра).
export function resolveAgent(agentId, env = process.env) {
  if (!isValidId(agentId)) return null;
  let config = null;
  try { config = loadConfig(configPath(env)); } catch { config = null; }
  const registered = config?.agents?.find((a) => a.id === agentId);
  if (registered) {
    const engine = registered.engine || "claude";
    // Каталог состояния — общим правилом ядра: у Codex реестра это
    // .codex\channels\<id> (мост держит state\ внутри), как и у старой схемы.
    // Движок, которого эта версия не знает: агент есть, каталога нет — срабатывание
    // запишет «нет адаптера», а не уронит обход всех таймеров.
    const stateDir = knownEngine(engine) ? stateDirOf({ id: agentId, engine }, env) : null;
    return { id: agentId, engine, project: registered.project, enabled: registered.enabled !== false, purpose: registered.purpose || agentId, stateDir };
  }
  const codexDir = join(codexChannelsRoot(env), agentId);
  if (existsSync(join(codexDir, "agent.json"))) {
    const meta = readJson(join(codexDir, "agent.json"), {});
    return { id: agentId, engine: "codex", project: "", enabled: meta.enabled !== false, purpose: meta.title || meta.name || agentId, stateDir: codexDir };
  }
  return null;
}

// --- расписание -------------------------------------------------------------------

/** «90», «90m», «2h», «1d», «1h30m» → минуты. */
export function parseEvery(text) {
  const value = String(text ?? "").trim().toLowerCase();
  if (/^\d+$/.test(value)) return Number(value);
  const re = /(\d+)\s*(мин|d|h|m|д|ч|м)/g;
  let total = 0; let consumed = "";
  for (const m of value.matchAll(re)) {
    const n = Number(m[1]);
    total += /^[dд]/.test(m[2]) ? n * 1440 : /^[hч]/.test(m[2]) ? n * 60 : n;
    consumed += m[0];
  }
  if (!total || consumed.replace(/\s/g, "") !== value.replace(/\s/g, "")) throw new TextError("timer.error.bad_interval", { text });
  return total;
}

function localTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

// errorKey — ключ ошибки «<поле>: не дата «{value}»» (timer.error.bad_time и т. п.).
function isoOrNull(value, errorKey) {
  if (value === null || value === undefined || value === "" || value === "none") return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new TextError(errorKey, { value: String(value) });
  return d.toISOString();
}

/** «09:30» сегодня/завтра в местном времени или ISO-дата. */
export function parseMoment(text, now = new Date()) {
  const value = String(text ?? "").trim();
  const hm = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (hm) {
    const d = new Date(now.getTime());
    d.setHours(Number(hm[1]), Number(hm[2]), 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d.toISOString();
  }
  return isoOrNull(value, "timer.error.bad_time");
}

/** Расписание из полей формы: { every: "1h", first? } или { cron: "0 9 * * *", tz? }. */
export function scheduleFromInput({ every, cron, tz, first } = {}, now = new Date()) {
  const hasEvery = every !== undefined && every !== null && String(every).trim() !== "";
  const hasCron = cron !== undefined && cron !== null && String(cron).trim() !== "";
  if (hasEvery === hasCron) throw new TextError("timer.error.every_or_cron");
  if (hasEvery) return { kind: "interval", everyMinutes: parseEvery(every), anchor: first ? parseMoment(first, now) : null };
  return { kind: "cron", expression: String(cron).trim(), timeZone: tz ? String(tz) : undefined };
}

export function validateSchedule(schedule, limits = OPERATOR_LIMITS) {
  if (!schedule || typeof schedule !== "object") throw new TextError("timer.error.no_schedule");
  if (schedule.kind === "interval") {
    const every = Number(schedule.everyMinutes);
    if (!Number.isInteger(every) || every < limits.minEveryMinutes || every > MAX_EVERY_MINUTES) {
      throw new TextError("timer.error.interval_range", { min: limits.minEveryMinutes, max: MAX_EVERY_MINUTES });
    }
    return { kind: "interval", everyMinutes: every, anchor: isoOrNull(schedule.anchor, "timer.error.bad_anchor") };
  }
  if (schedule.kind === "cron") {
    const expression = String(schedule.expression ?? "").trim();
    const timeZone = String(schedule.timeZone || localTimeZone());
    nextRun(expression, timeZone, new Date());   // бросит понятную ошибку
    if (limits.minEveryMinutes > 1) {
      // Агенту cron «каждую минуту» не даём тем же пределом, что и интервал.
      const a = nextRun(expression, timeZone, new Date());
      const b = nextRun(expression, timeZone, a);
      if (b.getTime() - a.getTime() < limits.minEveryMinutes * 60_000) throw new TextError("timer.error.too_frequent", { min: limits.minEveryMinutes });
    }
    return { kind: "cron", expression, timeZone };
  }
  throw new TextError("timer.error.bad_kind");
}

/**
 * Таймер закончился: срок окончания прошёл или следующий запуск уже после него. Решает по
 * `until`, а не по итогу «закончился»: ручной запуск переписывает итог, и закончившийся
 * таймер выглядел бы снова действующим (найдено 28.12.2026).
 */
export function timerEnded(timer, now = new Date()) {
  if (!timer?.until) return false;
  const until = Date.parse(timer.until);
  if (!Number.isFinite(until)) return false;
  const next = Date.parse(timer.nextFireAt);
  return until < now.getTime() || (Number.isFinite(next) && next > until);
}

/** Первый срок СТРОГО после `after`. */
export function computeNext(schedule, after) {
  const t = after.getTime();
  if (schedule.kind === "interval") {
    const period = schedule.everyMinutes * 60_000;
    const anchor = schedule.anchor ? Date.parse(schedule.anchor) : t;
    if (t < anchor) return new Date(anchor);
    return new Date(anchor + (Math.floor((t - anchor) / period) + 1) * period);
  }
  return nextRun(schedule.expression, schedule.timeZone, after);
}

// t — переводчик языка панели (console-core/i18n.mjs) для веб-панели; без него —
// по-русски, как в консоли и в ответах агентам (timers-cli).
export function describeSchedule(schedule, t = ru()) {
  if (!schedule) return "—";
  if (schedule.kind === "interval") {
    const m = schedule.everyMinutes;
    if (m % 1440 === 0) return t("timer.every_days", { count: m / 1440 });
    if (m === 60) return t("timer.every_hour");
    if (m % 60 === 0) return t("timer.every_hours", { count: m / 60 });
    if (m > 60) return t("timer.every_hours_minutes", { hours: Math.floor(m / 60), minutes: m % 60 });
    return t("timer.every_minutes", { count: m });
  }
  return t("timer.cron", { expression: schedule.expression, zone: schedule.timeZone });
}

// --- контроль доступа ---------------------------------------------------------------
//
// Кто вызывает. Лаунчер ставит сессии агента AGENT_CONSOLE_AGENT_ID, и всё, что агент
// запускает, его наследует: такой вызов — «агент», он видит и меняет только СВОИ
// таймеры. Без переменной — оператор (панели, консоль человека).
// Предел честно: переменную агент может снять командой оболочки — все работают под
// одной учётной записью Windows (см. «Безопасность и изоляция»). Это защита от
// ошибки агента, а не от намеренного обхода; граница от чужого человека — отдельная
// учётная запись.
export function callerFromEnv(env = process.env) {
  const self = String(env.AGENT_CONSOLE_AGENT_ID ?? "").trim();
  if (!self) return { kind: "operator" };
  // В режиме «сессия на чат» роутер называет чат сессии. Сессия чата (кроме лички
  // владельца) видит и меняет только таймеры своего чата: иначе группа переписала бы
  // задание владельца (F16, 01.12.2026).
  const chat = String(env.AGENT_CONSOLE_CHAT_KEY ?? "").trim();
  return { kind: "agent", agentId: self, ...(chat ? { chat, chatOwner: env.AGENT_CONSOLE_CHAT_OWNER === "1" } : {}) };
}

function maySee(caller, timer) {
  if (caller.kind !== "agent") return true;
  return timer.agent === caller.agentId && (!caller.chat || caller.chatOwner || timer.chat === caller.chat);
}

// Откуда задание: ключ чата, OPERATOR_CHAT (панель) или UNKNOWN_CHAT — его завёл агент, а
// из какого чата, неизвестно. Действует только в режиме «сессия на чат».
export const OPERATOR_CHAT = "operator";
export const UNKNOWN_CHAT = "unknown";
const chatOfCaller = (caller) => (caller.kind === "agent" ? caller.chat : OPERATOR_CHAT);
const chatOfTimer = (timer) => timer.chat ?? (timer.createdBy === "operator" ? OPERATOR_CHAT : UNKNOWN_CHAT);

/** Чат каждого события — из его таймера. В само событие чат не пишется: планировщик и
 *  слушатели обновляются не одновременно, и новый формат подписи оборвал бы доставку. */
export function chatsOfEvents(agentId, events, env = process.env) {
  const timers = new Map(loadTimers(env).timers.filter((t) => t.agent === agentId).map((t) => [t.id, t]));
  // Сообщение коллеги по проекту (agent-mail.mjs) — в личку владельца: там агент работает на него.
  return new Map(events.map((e) => [e.id, isMailEvent(e) ? OPERATOR_CHAT : timers.has(e.timerId) ? chatOfTimer(timers.get(e.timerId)) : UNKNOWN_CHAT]));
}

/** Событие-сообщение от другого агента проекта (agent-mail.mjs): текст для агента в нём готов. */
export const MAIL_TIMER_ID = "mail";
export function isMailEvent(event) { return event?.timerId === MAIL_TIMER_ID; }

function limitsFor(caller) { return caller.kind === "agent" ? AGENT_LIMITS : OPERATOR_LIMITS; }

function assertMayTouch(caller, agentId) {
  if (caller.kind === "agent" && caller.agentId !== agentId) {
    throw new TextError("timer.error.foreign_agent", { agent: caller.agentId, other: agentId });
  }
}

function findTimer(data, id, caller) {
  const timer = data.timers.find((t) => t.id === id);
  // Чужой таймер для агента «не существует»: так он не узнаёт и чужие id.
  if (!timer || !maySee(caller, timer)) throw new TextError("timer.error.no_timer", { id });
  return timer;
}

// --- операции ------------------------------------------------------------------------

// field — prompt | title: ключи timer.error.<field>_empty и timer.error.<field>_too_long.
function cleanText(value, max, field) {
  // Управляющие знаки — пробел (переводы строк остаются): текст задания позже может
  // набираться в консоль агента, где одиночный \r — это Enter.
  const text = String(value ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim();
  if (!text) throw new TextError(`timer.error.${field}_empty`);
  if (text.length > max) throw new TextError(`timer.error.${field}_too_long`, { max });
  return text;
}

/** Имя таймера по умолчанию — начало задания. */
const defaultTitle = (prompt) => prompt.split("\n")[0].slice(0, 60);

function newTimerId(data) {
  for (;;) {
    const id = `t-${randomBytes(4).toString("hex")}`;
    if (!data.timers.some((t) => t.id === id)) return id;
  }
}

export function listTimers({ env = process.env, caller = callerFromEnv(env), agent } = {}) {
  const data = loadTimers(env);
  return data.timers.filter((t) => maySee(caller, t) && (!agent || t.agent === agent));
}

// origin — кто, кроме владельца, писал агенту за полчаса до вызова (foreign-log.mjs): таймер,
// заведённый агентом в такой момент, помечается, и при срабатывании модель это видит.
// Владельцу (панель) пометка не нужна: он завёл таймер сам.
const originOfCaller = (caller, env, now) => (caller.kind === "agent" ? foreignOrigin(caller.agentId, { env, now }) : null);

export function addTimer(input, { env = process.env, caller = callerFromEnv(env), now = new Date(), origin = originOfCaller(caller, env, now) } = {}) {
  const agentId = String(input.agent ?? (caller.kind === "agent" ? caller.agentId : "")).trim();
  assertMayTouch(caller, agentId);
  const agent = resolveAgent(agentId, env);
  if (!agent) throw agentId ? new TextError("timer.error.no_agent", { agent: agentId }) : new TextError("timer.error.no_agent_given");
  const limits = limitsFor(caller);
  const schedule = validateSchedule(input.schedule, limits);
  if (schedule.kind === "interval" && !schedule.anchor) schedule.anchor = now.toISOString();
  const prompt = cleanText(input.prompt, limits.maxPromptLength, "prompt");
  const whenOffline = input.whenOffline ?? "skip";
  if (!OFFLINE_POLICIES.includes(whenOffline)) throw new TextError("timer.error.bad_offline");
  const until = isoOrNull(input.until, "timer.error.bad_until");

  const added = mutate(env, (data) => {
    if (data.timers.filter((t) => t.agent === agentId).length >= limits.maxTimers) {
      throw new TextError("timer.error.too_many", { max: limits.maxTimers });
    }
    const timer = {
      id: newTimerId(data),
      agent: agentId,
      title: input.title && String(input.title).trim() ? cleanText(input.title, 120, "title") : defaultTitle(prompt),
      schedule,
      prompt,
      enabled: input.enabled !== false,
      until,
      whenOffline,
      createdAt: now.toISOString(),
      createdBy: caller.kind === "agent" ? `agent:${caller.agentId}` : "operator",
      ...(caller.chat ? { chat: caller.chat } : {}),
      ...(hasForeign(origin) ? { origin } : {}),
      updatedAt: now.toISOString(),
      nextFireAt: computeNext(schedule, new Date(now.getTime() - 1)).toISOString(),
      lastFiredAt: null,
      lastResult: null,
    };
    // Интервал без явного начала отсчёта стартует «от сейчас»: первый срок — через
    // интервал, а не немедленно (иначе каждое создание будило бы агента сразу).
    if (schedule.kind === "interval" && !input.schedule?.anchor) {
      timer.nextFireAt = computeNext(schedule, now).toISOString();
    }
    data.timers.push(timer);
    return timer;
  });
  noteTimer(added, "added", caller, env, now);
  return added;
}

/** Таймер заведён, убран, на паузе — в историю агента (console-core/agent-history.mjs). */
function noteTimer(timer, change, caller, env, now = new Date()) {
  recordEvent(timer.agent, "timer", { change, title: timer.title, by: caller.kind === "agent" ? "agent" : "owner" }, { env, now });
}

export function updateTimer(id, changes, { env = process.env, caller = callerFromEnv(env), now = new Date(), origin = originOfCaller(caller, env, now) } = {}) {
  const limits = limitsFor(caller);
  let wasEnabled = null;
  let before = "";
  // Что считается «изменён» в истории: сами поля, а не то, что форма их прислала.
  // Точка отсчёта интервала (anchor) форма не присылает — её смена не правка.
  const editable = (t) => JSON.stringify([{ ...t.schedule, anchor: undefined }, t.prompt, t.title, t.until ?? null, t.whenOffline ?? null]);
  const updated = mutate(env, (data) => {
    const timer = findTimer(data, id, caller);
    wasEnabled = timer.enabled;
    before = editable(timer);
    if (changes.agent !== undefined && changes.agent !== timer.agent) throw new TextError("timer.error.agent_fixed");
    let rescheduled = false;
    if (changes.schedule !== undefined) {
      const schedule = validateSchedule(changes.schedule, limits);
      if (schedule.kind === "interval" && !schedule.anchor) schedule.anchor = now.toISOString();
      timer.schedule = schedule;
      rescheduled = true;
    }
    // Сохранивший текст задания берёт таймер с неизвестным чатом себе. Чужой чат такого
    // таймера не видит.
    if (changes.prompt !== undefined) timer.prompt = cleanText(changes.prompt, limits.maxPromptLength, "prompt");
    if (changes.prompt !== undefined && !timer.chat && chatOfCaller(caller)) {
      // Ждущее событие — с прежним, непроверенным текстом: под новым чатом ему не уйти.
      const stale = chatOfTimer(timer) === UNKNOWN_CHAT ? readInbox(timer.agent, env).filter((e) => e.timerId === timer.id) : [];
      for (const event of stale) rmSync(event.path, { force: true });
      if (stale.some((e) => e.id === timer.lastResult?.eventId)) {
        record(timer, { status: "failed", at: now.toISOString(), eventId: timer.lastResult.eventId, scheduledFor: timer.lastResult.scheduledFor, ...detailOf("timer.detail.chat_unknown") }, env);
      }
      timer.chat = chatOfCaller(caller);
    }
    // Пустое имя — начало задания, как при создании.
    if (changes.title !== undefined) timer.title = String(changes.title ?? "").trim() ? cleanText(changes.title, 120, "title") : defaultTitle(timer.prompt);
    // Правка задания агентом (не пауза), когда рядом писали не владельцы, — к пометке; владелец, сохранивший
    // текст задания в панели, его проверил — пометка снимается.
    if (caller.kind === "agent" && ["schedule", "prompt", "title", "until", "whenOffline"].some((k) => changes[k] !== undefined)) {
      const merged = mergeOrigin(timer.origin, origin);
      if (merged) timer.origin = merged;
    } else if (changes.prompt !== undefined) delete timer.origin;
    if (changes.until !== undefined) { timer.until = isoOrNull(changes.until, "timer.error.bad_until"); rescheduled = true; }
    if (changes.whenOffline !== undefined) {
      if (!OFFLINE_POLICIES.includes(changes.whenOffline)) throw new TextError("timer.error.bad_offline");
      timer.whenOffline = changes.whenOffline;
    }
    if (changes.enabled !== undefined) {
      const enable = Boolean(changes.enabled);
      // Возобновлённый таймер не «догоняет» время паузы: следующий срок — от сейчас.
      if (enable && !timer.enabled) rescheduled = true;
      timer.enabled = enable;
    }
    if (rescheduled) {
      timer.nextFireAt = computeNext(timer.schedule, now).toISOString();
      // Новый срок окончания или расписание снимают отметку «закончился».
      if (timer.lastResult?.status === "finished") timer.lastResult = null;
    }
    timer.updatedAt = now.toISOString();
    return timer;
  });
  const toggled = updated.enabled !== wasEnabled;
  const other = editable(updated) !== before;
  if (toggled) noteTimer(updated, updated.enabled ? "resumed" : "paused", caller, env, now);
  if (other) noteTimer(updated, "changed", caller, env, now);
  return updated;
}

export function deleteTimer(id, { env = process.env, caller = callerFromEnv(env) } = {}) {
  const removed = mutate(env, (data) => {
    const timer = findTimer(data, id, caller);
    data.timers = data.timers.filter((t) => t.id !== id);
    for (const event of readInbox(timer.agent, env)) if (event.timerId === id) rmSync(event.path, { force: true });
    return timer;
  });
  noteTimer(removed, "removed", caller, env);
  return removed;
}

// --- подпись событий ---------------------------------------------------------------------
//
// Событие в inbox подписано ключом агента. Слушатель принимает только подписанное:
// подделать срабатывание (подсунуть агенту «задание от оператора») может лишь тот,
// кто читает ключ, а ключи лежат в каталоге консоли, закрытом агентам чужих проектов.

export function agentKey(agentId, env = process.env) {
  const path = keyFile(agentId, env);
  if (existsSync(path)) {
    const key = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(key)) return key;
  }
  mkdirSync(join(timersDir(env), "keys"), { recursive: true });
  const key = randomBytes(32).toString("hex");
  try {
    const fd = openSync(path, "wx");
    writeFileSync(fd, key);
    closeSync(fd);
    return key;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return readFileSync(path, "utf8").trim();   // создал соседний процесс — берём его
  }
}

function eventPayload(event) {
  return JSON.stringify([event.id, event.agent, event.timerId, event.scheduledFor, event.createdAt, event.title, event.prompt]);
}

export function signEvent(event, key) {
  return createHmac("sha256", Buffer.from(key, "hex")).update(eventPayload(event)).digest("hex");
}

export function verifyEvent(event, key) {
  if (!event || typeof event.sig !== "string" || !/^[0-9a-f]{64}$/.test(event.sig)) return false;
  const expected = Buffer.from(signEvent(event, key), "hex");
  return timingSafeEqual(expected, Buffer.from(event.sig, "hex"));
}

export function readInbox(agentId, env = process.env) {
  const dir = inboxDir(agentId, env);
  if (!existsSync(dir)) return [];
  const events = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    const event = readJson(path, null);
    if (event) events.push({ ...event, path });
  }
  return events.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

/** Создаёт событие; второе с тем же id не создаётся (O_EXCL) — защита от дубля. */
function writeEvent(agentId, event, env) {
  const dir = inboxDir(agentId, env);
  mkdirSync(dir, { recursive: true });
  const signed = { ...event, sig: signEvent(event, agentKey(agentId, env)) };
  const path = join(dir, `${event.id}.json`);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(signed));
  try {
    if (existsSync(path)) return false;
    renameSync(tmp, path);
    return true;
  } finally { rmSync(tmp, { force: true }); }
}

// --- история и результат ------------------------------------------------------------------

function record(timer, result, env, { keepLast = false } = {}) {
  if (!keepLast) timer.lastResult = result;
  try {
    const path = historyFile(timer.agent, env);
    mkdirSync(join(timersDir(env), "history"), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ timerId: timer.id, title: timer.title, ...result })}\n`);
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    if (lines.length > HISTORY_KEEP * 2) writeFileAtomic(path, `${lines.slice(-HISTORY_KEEP).join("\n")}\n`);
  } catch { /* история — удобство, не причина ронять доставку */ }
}

// t — переводчик веб-панели: detail строк — на его языке (resultText); без него — как записано.
export function readHistory(agentId, { env = process.env, limit = 20, t = null } = {}) {
  try {
    return readFileSync(historyFile(agentId, env), "utf8").split("\n").filter(Boolean).slice(-limit)
      .map((line) => JSON.parse(line)).map((line) => (t ? localizeResult(line, t) : line)).reverse();
  } catch { return []; }
}

// --- запуски за день (страница «Расписание» веб-панели) ---------------------------
//
// Прошедшие запуски берутся из ИСТОРИИ, а не пересчитываются из расписания: из
// расписания видно, когда таймер должен был сработать, а не что случилось на деле
// (агент выключен, доставка сорвалась, сработал вручную). Предстоящие — из
// расписания, начиная с nextFireAt: именно этот срок исполнит планировщик.
// Одно срабатывание пишет в историю несколько строк с одним eventId («в очереди»,
// затем «доставлено» или «сбой») — в день оно попадает одной строкой с последним итогом.

/** Сколько предстоящих запусков одного таймера показывать за день: таймер «каждую минуту» не должен заслонить остальные. */
export const DAY_RUNS_PER_TIMER = 48;
/** Сколько ещё запусков cron досчитывать за пределом DAY_RUNS_PER_TIMER; дальше — «ещё 48+». */
export const DAY_RUNS_MORE_CAP = 48;

/** Начало и конец местных суток, в которые попадает `now`. */
export function localDay(now = new Date()) {
  const start = new Date(now.getTime());
  start.setHours(0, 0, 0, 0);
  const end = new Date(start.getTime());
  end.setDate(end.getDate() + 1);
  return { start, end };
}

/**
 * Запуски таймеров за сутки: прошедшие (по истории) и предстоящие (по расписанию).
 * @param timers   таймеры из timers.json
 * @param history  { [agentId]: строки истории в любом порядке }
 * @returns {{ runs: Array<{ at, timerId, agent, title, status, detail, manual }>, truncated: Array<{ timerId, agent, title, more, capped }> }}
 *   truncated.capped — запусков cron больше, чем more (досчитано до DAY_RUNS_MORE_CAP).
 *   status: delivered | queued | skipped | failed — прошедшие; upcoming — предстоящий; paused — предстоящий у таймера на паузе.
 */
export function dayRuns(timers, history, { now = new Date(), day = localDay(now), perTimer = DAY_RUNS_PER_TIMER, t = null, horizonMs = 0 } = {}) {
  const from = day.start.getTime();
  // horizonMs — предстоящие не до полуночи, а на столько вперёд от «сейчас» (страница
  // «Расписание» — на сутки: поздно вечером до полуночи почти пусто).
  const to = Math.max(day.end.getTime(), now.getTime() + horizonMs);
  const byId = new Map(timers.map((t) => [t.id, t]));
  const runs = [];
  const truncated = [];

  // Прошедшие: по одной строке на срабатывание, итог — самая поздняя запись.
  const past = new Map();
  for (const [agent, lines] of Object.entries(history ?? {})) {
    for (const line of Array.isArray(lines) ? lines : []) {
      if (!line || line.status === "finished") continue;
      const at = Date.parse(line.scheduledFor ?? line.at);
      const recorded = Date.parse(line.at);
      if (!Number.isFinite(at) || at < from || at >= to) continue;
      const key = line.eventId ? `${agent}|${line.eventId}` : `${agent}|${line.timerId}|${line.at}|${line.status}`;
      const seen = past.get(key);
      if (seen && seen.recorded > recorded) continue;
      past.set(key, {
        recorded, at: new Date(at).toISOString(), timerId: String(line.timerId ?? ""), agent,
        title: String(line.title ?? byId.get(line.timerId)?.title ?? ""), status: String(line.status ?? ""),
        detail: t ? resultText(line, t) : String(line.detail ?? ""), manual: line.manual === true,
      });
    }
  }
  for (const { recorded, ...run } of past.values()) runs.push(run);

  // Предстоящие: от nextFireAt (просроченный срок — тоже предстоящий: его исполнит следующий обход).
  for (const timer of timers) {
    if (timerEnded(timer, now)) continue;
    const until = timer.until ? Date.parse(timer.until) : Infinity;
    let next = Date.parse(timer.nextFireAt);
    if (!timer.enabled) {
      // Таймер на паузе: при возобновлении срок считается от «сейчас» — показываем, что пропадёт сегодня.
      try { next = computeNext(timer.schedule, now).getTime(); } catch { continue; }
    }
    if (!Number.isFinite(next)) continue;
    const status = timer.enabled ? "upcoming" : "paused";
    const last = Math.min(to - 1, until);
    // Просроченный срок до начала суток не показывается: следующий — от начала суток.
    if (next < from) { try { next = computeNext(timer.schedule, new Date(from - 1)).getTime(); } catch { continue; } }
    let count = 0;
    while (next <= last && count < perTimer) {
      runs.push({ at: new Date(next).toISOString(), timerId: timer.id, agent: timer.agent, title: timer.title, status, detail: "", manual: false });
      count += 1;
      let following;
      try { following = computeNext(timer.schedule, new Date(next)).getTime(); } catch { following = NaN; }
      next = following > next ? following : NaN;
    }
    // Сколько ещё не показано — без перебора до конца суток: таймер «каждую минуту» иначе
    // считал бы 1440 сроков, а 50 таких в Нью-Йорке держали страницу 48 секунд (28.12.2026).
    // Интервал — арифметикой по сетке; cron — перебором не дальше DAY_RUNS_MORE_CAP, а
    // больше — «ещё 48+» (capped).
    let more = 0;
    let capped = false;
    if (count === perTimer && next <= last) {
      if (timer.schedule?.kind === "interval") more = Math.floor((last - next) / (timer.schedule.everyMinutes * 60_000)) + 1;
      else {
        while (next <= last && more < DAY_RUNS_MORE_CAP) {
          more += 1;
          let following;
          try { following = computeNext(timer.schedule, new Date(next)).getTime(); } catch { following = NaN; }
          next = following > next ? following : NaN;
        }
        capped = more === DAY_RUNS_MORE_CAP && next <= last;
      }
    }
    if (more) truncated.push({ timerId: timer.id, agent: timer.agent, title: timer.title, more, capped });
  }
  runs.sort((a, b) => a.at.localeCompare(b.at) || a.agent.localeCompare(b.agent) || a.title.localeCompare(b.title));
  return { runs, truncated };
}

/** dayRuns по живым файлам: таймеры и история каждого агента, у которого они есть. */
// t — переводчик веб-панели для detail прошедших запусков (как в readHistory).
export function readDayRuns({ env = process.env, caller = callerFromEnv(env), now = new Date(), t = null, horizonMs = 0 } = {}) {
  const timers = listTimers({ env, caller });
  const agents = new Set(timers.map((t) => t.agent));
  const dir = join(timersDir(env), "history");
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const id = name.replace(/\.jsonl$/, "");
      if (name.endsWith(".jsonl") && isValidId(id) && (caller.kind !== "agent" || id === caller.agentId)) agents.add(id);
    }
  }
  const history = Object.fromEntries([...agents].map((id) => [id, readHistory(id, { env, limit: HISTORY_KEEP * 2 })]));
  const day = localDay(now);
  const end = new Date(Math.max(day.end.getTime(), now.getTime() + horizonMs));
  return { now: now.toISOString(), dayStart: day.start.toISOString(), dayEnd: end.toISOString(), ...dayRuns(timers, history, { now, day, t, horizonMs }) };
}

/** Отметка доставки — её ставит слушатель в сессии (или запасной путь панели). Повтор той же
 *  отметки (её повторяет супервизор, пока не убедится, что она записана) истории не дублирует. */
export function markDelivered(agentId, eventIds, { env = process.env, via = "hook", now = new Date() } = {}) {
  const ids = new Set(eventIds);
  return mutate(env, (data) => {
    recordDelivered(data, agentId, ids, via, now, env);
    for (const event of readInbox(agentId, env)) if (ids.has(event.id)) rmSync(event.path, { force: true });
  });
}

function recordDelivered(data, agentId, ids, via, now, env) {
  for (const timer of data.timers) {
    const last = timer.lastResult;
    if (timer.agent !== agentId || !ids.has(last?.eventId) || last.status === "delivered") continue;
    record(timer, { status: "delivered", at: now.toISOString(), eventId: last.eventId, scheduledFor: last.scheduledFor, via,
      ...detailOf(via === "hook" ? "timer.detail.delivered_hook" : "timer.detail.delivered_console") }, env);
  }
}

// --- одно событие — один доставщик ----------------------------------------------------------
//
// Событие доставляет либо слушатель (хук сессии, роутер чатов), либо супервизор вводом в
// консоль — не оба. Ввод в консоль идёт секунды (у будильника Windows — до минуты: замок
// консоли), и слушатель, оживший за это время, доставил бы то же событие второй раз. Поэтому
// супервизор до ввода захватывает события (claimConsole), а слушатель берёт только
// незахваченные (takeEvents); то и другое — под замком хранилища.
//
// Отметка — в самом файле события, поле `console` (вне подписи: его пишет супервизор):
// { at, receipt?, typed? }. Она же — квитанция ввода по событию: набранное событие второй раз
// не набирается, в каком бы наборе оно ни оказалось (строка несёт все ждущие события разом, и
// набор после перезапуска супервизора и нового события — другой). Состояние события:
//   typed   — набрано: typed (служба Linux и macOS) или квитанция будильника на диске
//             (receipt, Windows); его только отмечают доставленным;
//   pending — захвачено меньше CONSOLE_CLAIM_MS назад: ввод в работе, слушатель его не берёт;
//   null    — свободно: отметки нет, или захват протух (супервизор упал посреди попытки).
// Будильник Windows не печатает позже срока typeBefore, который выдаёт захват: так протухший
// захват никогда не совпадает с вводом, который ещё идёт.
export const CONSOLE_CLAIM_MS = 5 * 60_000;
const CONSOLE_TYPE_MARGIN_MS = 60_000;
const RECEIPT_MAX = 1024;

export function consoleState(event, now = Date.now()) {
  const mark = event?.console;
  if (!mark || typeof mark !== "object") return null;
  if (mark.typed === true) return "typed";
  if (receiptPathOk(mark.receipt) && existsSync(mark.receipt)) return "typed";
  const at = Date.parse(mark.at);
  return Number.isFinite(at) && Math.abs(now - at) < CONSOLE_CLAIM_MS ? "pending" : null;
}

// Квитанция — локальный абсолютный путь: поле не подписано, и сетевой путь (\\server\…)
// заставил бы проверку ходить в сеть.
function receiptPathOk(path) {
  return typeof path === "string" && path.length > 0 && path.length <= RECEIPT_MAX && isAbsolute(path) && !/^[\\/]{2}/.test(path);
}

function rewriteEvent(event, mark) {
  const { path, ...stored } = event;
  if (mark) stored.console = mark; else delete stored.console;
  writeFileAtomic(path, JSON.stringify(stored));
}

/** Захват событий для ввода в консоль: все или ни одного (строка несёт их разом). Нет в ящике
 *  или уже у кого-то — false. receipt — квитанция будильника (Windows). Возвращает
 *  { claimed, typeBefore } — позже typeBefore печатать нельзя. */
export function claimConsole(agentId, eventIds, { env = process.env, receipt = "", now = new Date() } = {}) {
  const ids = [...new Set(eventIds)];
  if (receipt && !receiptPathOk(receipt)) throw new TextError("timer.error.bad_receipt");
  return withStoreLock(env, () => {
    const inbox = new Map(readInbox(agentId, env).map((e) => [e.id, e]));
    const events = ids.map((id) => inbox.get(id));
    if (!ids.length || events.some((e) => !e || consoleState(e, now.getTime()) !== null)) return { claimed: false };
    for (const event of events) rewriteEvent(event, { at: now.toISOString(), ...(receipt ? { receipt } : {}) });
    return { claimed: true, typeBefore: new Date(now.getTime() + CONSOLE_CLAIM_MS - CONSOLE_TYPE_MARGIN_MS).toISOString() };
  });
}

/** Набрано (служба Linux и macOS): квитанция — в самих событиях, переживает перезапуск службы. */
export function markConsoleTyped(agentId, eventIds, { env = process.env, now = new Date() } = {}) {
  const ids = new Set(eventIds);
  withStoreLock(env, () => {
    for (const event of readInbox(agentId, env)) if (ids.has(event.id)) rewriteEvent(event, { ...event.console, at: now.toISOString(), typed: true });
  });
}

/** Попытка ввода не удалась: события снова свободны — их возьмёт слушатель или следующая
 *  попытка. Набранные не трогаются. */
export function releaseConsole(agentId, eventIds, { env = process.env, now = new Date() } = {}) {
  const ids = new Set(eventIds);
  withStoreLock(env, () => {
    for (const event of readInbox(agentId, env)) {
      if (ids.has(event.id) && event.console && consoleState(event, now.getTime()) !== "typed") rewriteEvent(event, null);
    }
  });
}

/** Слушатель забирает события (проверенные им): только те, что ещё в ящике и не у ввода в
 *  консоль. hand(events) — доставка под тем же замком; false — не доставлено, события
 *  остаются. Возвращает забранные. */
export function takeEvents(agentId, events, { env = process.env, via = "hook", now = new Date(), hand = () => true } = {}) {
  return mutate(env, (data) => {
    const inbox = new Map(readInbox(agentId, env).map((e) => [e.id, e]));
    const free = events.filter((e) => inbox.has(e.id) && consoleState(inbox.get(e.id), now.getTime()) === null);
    if (!free.length || !hand(free)) return [];
    recordDelivered(data, agentId, new Set(free.map((e) => e.id)), via, now, env);
    for (const event of free) rmSync(inbox.get(event.id).path, { force: true });
    return free;
  });
}

/** Доставлять некуда: чат неизвестен (unknown) или больше не допущен (gone). */
export function rejectEvents(agentId, eventIds, reason, { env = process.env, now = new Date() } = {}) {
  const ids = new Set(eventIds);
  const detail = reason === "gone" ? detailOf("timer.detail.chat_gone") : detailOf("timer.detail.chat_unknown");
  return mutate(env, (data) => {
    for (const timer of data.timers) {
      if (timer.agent !== agentId || !ids.has(timer.lastResult?.eventId)) continue;
      record(timer, { status: "failed", at: now.toISOString(), eventId: timer.lastResult.eventId, scheduledFor: timer.lastResult.scheduledFor, ...detail }, env);
    }
    for (const event of readInbox(agentId, env)) if (ids.has(event.id)) rmSync(event.path, { force: true });
  });
}

/** Супервизор отказался поднять агента (замок, доступ, изоляция, нет токена): ждущие
 *  его срабатывания — сбой с причиной, а не тихая «очередь» до истечения срока. */
export function failPending(agentId, reason, { env = process.env, now = new Date() } = {}) {
  // Причину присылает супервизор готовым текстом; без неё — своя фраза.
  const given = String(reason ?? "").trim().slice(0, 300);
  const detail = given ? { detail: given } : detailOf("timer.detail.not_started");
  return mutate(env, (data) => {
    const pending = new Set(readInbox(agentId, env).map((e) => e.id));
    let failed = 0;
    for (const timer of data.timers) {
      if (timer.agent !== agentId || timer.lastResult?.status !== "queued" || !pending.has(timer.lastResult.eventId)) continue;
      record(timer, { status: "failed", at: now.toISOString(), eventId: timer.lastResult.eventId, scheduledFor: timer.lastResult.scheduledFor, ...detail }, env);
      failed++;
    }
    for (const event of readInbox(agentId, env)) rmSync(event.path, { force: true });
    return failed;
  });
}

// --- состояние агента ---------------------------------------------------------------------

/** alive — слушатель жив и отмечается; sessionAlive — и его сессия (номер из того же файла). */
export function readListener(agentId, env = process.env) {
  const file = listenerFile(agentId, env);
  const listener = readJson(file, null);
  if (!listener) return null;
  // Слушатель без отметки beat — прежней версии (сессия поднята до обновления): он не
  // отбивает пульс, и судить его можно только по номеру процесса — но лишь если файл
  // записан после загрузки машины. Иначе служба сочла бы его мёртвой и доставила бы событие
  // второй раз вводом в консоль.
  const fresh = listener.beat ? beatFresh(file, LISTENER_BEAT_MS) : beatFresh(file, Infinity);
  return { ...listener, fresh, alive: fresh && pidAlive(listener.pid), sessionAlive: fresh && pidAlive(listener.claudePid) };
}

function readPanelState(env, now) {
  const state = readJson(panelStateFile(env), null);
  if (!state?.updatedAt) return { fresh: false, sleeping: [] };
  const fresh = now.getTime() - Date.parse(state.updatedAt) < 5 * 60_000;
  return { fresh, sleeping: fresh && Array.isArray(state.sleeping) ? state.sleeping.map(String) : [] };
}

/** Панель сообщает, кто сейчас спит (выключен режимом сна, а не закрыт оператором). */
export function writePanelState({ sleeping = [] }, { env = process.env, now = new Date() } = {}) {
  writeFileAtomic(panelStateFile(env), JSON.stringify({ updatedAt: now.toISOString(), sleeping: sleeping.filter(isValidId) }));
}

// Адаптеры доставки по движку. Каждый отвечает на два вопроса: где агент сейчас и как
// передать ему событие. Новый движок — новый адаптер, остальное не меняется.
export const adapters = {
  claude: {
    status(agent, env, now) {
      const listener = readListener(agent.id, env);
      if (listener?.alive && listener.sessionAlive) return { state: "online", listening: true };
      // Сессия жива, а слушателя нет: поднята до появления таймеров или хук отказал.
      // Событие ставим в очередь — консольная панель доставит его вводом в консоль.
      if (listener?.sessionAlive) return { state: "online", listening: false };
      const botPid = Number(safeRead(join(agent.stateDir, "bot.pid")).trim());
      if (pidAlive(botPid)) return { state: "online", listening: false };
      if (readPanelState(env, now).sleeping.includes(agent.id)) return { state: "sleeping" };
      return { state: "offline" };
    },
    deliver(agent, event, env) {
      return writeEvent(agent.id, event, env)
        ? { status: "queued", ...detailOf("timer.detail.queued") }
        : { status: "queued", ...detailOf("timer.detail.already_queued") };
    },
  },
  codex: {
    // У Codex свой мост и своё расписание на диске (state\schedule.json): разовое
    // пробуждение «сейчас» мост выполнит сам, а если он выключен — выполнит при
    // подъёме (его планировщик догоняет просроченное), и панель поднимает спящий мост
    // к сроку уже сейчас. Поэтому событие передаётся сразу, без своей очереди.
    status(agent, env, now) {
      const pid = Number(String(safeRead(join(agent.stateDir, "state", "bridge.pid"))).trim());
      if (pidAlive(pid)) return { state: "online", listening: true };
      // Спящий — не «выключен»: иначе его таймер с whenOffline=skip пропускался, а письмо
      // коллеги отвечало «не запущен» (19.12.2026). Список спящих — от панели, как у Claude.
      if (readPanelState(env, now).sleeping.includes(agent.id)) return { state: "sleeping" };
      return { state: "offline" };
    },
    deliver(agent, event) {
      // Хранилищем самого моста, а не своей копией формата: разойтись с ним молча
      // значило бы пробуждения, которых мост не видит. Повтор с тем же
      // idempotencyKey второго пробуждения не создаёт. Правка — под замком файла
      // расписания (schedule-store.mjs): запись моста в ту же миллисекунду его не затрёт.
      const store = new ScheduleStore(join(agent.stateDir, "state"));
      const { created } = store.addWakeup({ owner: "panel-timers", prompt: formatPrompt([event]), runAt: event.createdAt, idempotencyKey: event.id });
      return { status: "delivered", ...detailOf(created ? "timer.detail.codex_passed" : "timer.detail.codex_already") };
    },
  },
};

function safeRead(path) { try { return readFileSync(path, "utf8"); } catch { return ""; } }

/** Где агент сейчас для таймеров: "online" | "sleeping" | "offline"; null — движок без адаптера. */
export function agentWhere(agent, { env = process.env, now = new Date(), adapterSet = adapters } = {}) {
  const adapter = agent ? adapterSet[knownEngine(agent.engine)?.harness ?? agent.engine] : null;
  if (!adapter || !agent.stateDir) return null;
  try { return adapter.status(agent, env, now).state; } catch { return null; }
}

// --- текст, который увидит агент ------------------------------------------------------------

// Всегда по-русски, на каком бы языке ни была панель: на префикс
// «[Таймер панели агентов]» опираются заготовки ролей агентов и тесты.
// foreignChat — задание завели в этом чате, а он не личка владельца: выдать его за
// поручение владельца нельзя.
/** Текст задания события: таймер с пометкой происхождения начинается её строкой. */
export function withProvenance(timer) {
  const line = provenanceLine(timer.origin, "timer");
  return line ? `${line}\n${timer.prompt}` : timer.prompt;
}

export function formatPrompt(events, { operatorChat = "", foreignChat = false } = {}) {
  const mail = events.filter(isMailEvent).map((e) => e.prompt);
  const timed = events.filter((e) => !isMailEvent(e));
  if (!timed.length) return mail.join("\n\n");
  const text = formatTimerPrompt(timed, { operatorChat, foreignChat });
  return mail.length ? [text, ...mail].join("\n\n") : text;
}

function formatTimerPrompt(events, { operatorChat, foreignChat }) {
  const t = ru();
  const head = events.length === 1
    ? t("timer.agent_prompt.head_one", { title: events[0].title, id: events[0].timerId })
    : t("timer.agent_prompt.head_many", { list: events.map((e) => t("timer.agent_prompt.list_item", { title: e.title, id: e.timerId })).join(", ") });
  // Таймер, заведённый агентом, когда рядом писали не владельцы: строка происхождения — сразу
  // за заголовком (у нескольких — у своего задания), и такое задание не выдаётся за поручение
  // владельца. Остальные задания той же пачки — со своим прежним вступлением.
  const parts = events.map((e) => ({ ...e, ...splitProvenance(e.prompt) }));
  const marked = parts.some((p) => p.provenance);
  const report = operatorChat ? t("timer.agent_prompt.report_chat", { chat: operatorChat }) : t("timer.agent_prompt.report");
  const perTask = marked && parts.length > 1 && !foreignChat;
  const lines = [head];
  if (parts.length === 1 && parts[0].provenance) lines.push(parts[0].provenance);
  if (foreignChat) lines.push(t("timer.agent_prompt.foreign_chat"));
  else if (perTask) lines.push(report);
  else lines.push(marked ? t("timer.agent_prompt.origin_intro") : t("timer.agent_prompt.intro"), report);
  for (const part of parts) {
    lines.push("", parts.length > 1 ? t("timer.agent_prompt.task_named", { title: part.title }) : t("timer.agent_prompt.task"));
    if (parts.length > 1 && part.provenance) lines.push(part.provenance);
    if (perTask) lines.push(part.provenance ? t("timer.agent_prompt.origin_intro") : t("timer.agent_prompt.intro"));
    lines.push(part.text);
  }
  return lines.join("\n");
}

// --- тик планировщика ---------------------------------------------------------------------------
//
// Догон после простоя: просроченный таймер срабатывает ОДИН раз, следующий срок
// считается от «сейчас». Компьютер, выключенный на ночь, не будит утром агента
// восемью часовыми заданиями подряд.
//
// Дубль исключён дважды: срок сдвигается под замком ДО доставки, а событие с тем же
// id (таймер + срок) второй раз не создаётся.
export function tick({ env = process.env, now = new Date(), adapterSet = adapters } = {}) {
  const summary = { fired: [], skipped: [], failed: [], finished: [], startRequests: [] };
  mutate(env, (data) => {
    for (const timer of data.timers) {
      if (!timer.enabled) continue;
      if (timer.lastResult?.status === "finished") continue;
      const due = Date.parse(timer.nextFireAt);
      if (!Number.isFinite(due)) {
        try { timer.nextFireAt = computeNext(timer.schedule, now).toISOString(); } catch (error) {
          record(timer, { status: "failed", at: now.toISOString(), ...detailOf("timer.detail.bad_schedule", { error: errorPhrase(error) }) }, env);
        }
        continue;
      }
      if (timer.until && due > Date.parse(timer.until)) {
        record(timer, { status: "finished", at: now.toISOString(), ...detailOf("timer.detail.until_reached") }, env);
        summary.finished.push(timer.id);
        continue;
      }
      if (due > now.getTime()) continue;

      const scheduledFor = new Date(due).toISOString();
      try { timer.nextFireAt = computeNext(timer.schedule, now).toISOString(); }
      catch (error) {
        record(timer, { status: "failed", at: now.toISOString(), ...detailOf("timer.detail.bad_schedule", { error: errorPhrase(error) }) }, env);
        continue;
      }
      timer.lastFiredAt = now.toISOString();
      const outcome = fire(timer, scheduledFor, { env, now, adapterSet });
      summary[outcome.bucket].push(timer.id);
      if (outcome.startRequest) summary.startRequests.push(timer.agent);
    }

    // Недоставленное за отведённое время — громко, а не вечной «очередью».
    for (const timer of data.timers) {
      const result = timer.lastResult;
      if (result?.status !== "queued" || !result.eventId) continue;
      if (now.getTime() - Date.parse(result.at) < DELIVERY_GIVE_UP_MS) continue;
      record(timer, { status: "failed", at: now.toISOString(), eventId: result.eventId, scheduledFor: result.scheduledFor,
        ...detailOf("timer.detail.gave_up", {
          minutes: DELIVERY_GIVE_UP_MS / 60_000,
          reason: result.detailKey ? { key: result.detailKey, params: result.detailParams } : String(result.detail ?? ""),
        }) }, env);
      summary.failed.push(timer.id);
    }
    // Протухшие события убираем из очереди: поднятый через сутки агент не должен
    // получить пачку вчерашних заданий.
    const root = join(timersDir(env), "inbox");
    if (existsSync(root)) {
      for (const agentId of readdirSync(root)) {
        for (const event of readInbox(agentId, env)) {
          if (now.getTime() - Date.parse(event.createdAt) >= DELIVERY_GIVE_UP_MS || !Number.isFinite(Date.parse(event.createdAt))) rmSync(event.path, { force: true });
        }
      }
    }
  });
  return summary;
}

function fire(timer, scheduledFor, { env, now, adapterSet, manual = false }) {
  const agent = resolveAgent(timer.agent, env);
  const base = { at: now.toISOString(), scheduledFor, manual };
  if (!agent) {
    record(timer, { ...base, status: "failed", ...detailOf("timer.detail.agent_gone") }, env);
    return { bucket: "failed" };
  }
  if (!agent.enabled) {
    record(timer, { ...base, status: "skipped", ...detailOf("timer.detail.agent_disabled") }, env);
    return { bucket: "skipped" };
  }
  const adapter = adapterSet[knownEngine(agent.engine)?.harness ?? agent.engine]; // адаптер — ведущего: local доставляется как Codex
  if (!adapter) {
    record(timer, { ...base, status: "failed", ...detailOf("timer.detail.no_adapter", { engine: agent.engine }) }, env);
    return { bucket: "failed" };
  }
  // Прошлое срабатывание ещё не доставлено (агент занят долгим ходом, поднимается)
  // — второе не ставим: агент сделал бы одну и ту же работу дважды подряд.
  if (knownEngine(agent.engine)?.timerInbox && readInbox(agent.id, env).some((e) => e.timerId === timer.id)) {
    // В историю — да, в «последний результат» — нет: там ждёт отметка о доставке
    // прошлого события, и затереть её значило бы потерять «доставлено».
    record(timer, { ...base, status: "skipped", ...detailOf("timer.detail.previous_pending") }, env, { keepLast: true });
    return { bucket: "skipped" };
  }
  const where = adapter.status(agent, env, now);
  let startRequest = false;
  if (where.state === "offline" || where.state === "sleeping") {
    if (where.state === "offline" && timer.whenOffline !== "start" && !manual) {
      record(timer, { ...base, status: "skipped", ...detailOf("timer.detail.offline") }, env);
      return { bucket: "skipped" };
    }
    // Поднять просят и Claude, и Codex: задание Codex уже лежит в расписании его моста,
    // но выключенный мост его не выполнит, пока его не поднимут (03.12.2026: на Linux и
    // macOS Codex с offline=start не поднимался вовсе).
    startRequest = true;
  }
  const event = {
    id: `${timer.id}-${Date.parse(scheduledFor)}${manual ? `-m${now.getTime()}` : ""}`,
    // Строка происхождения — в самом тексте задания: он подписан, и слушатели прежней версии
    // (формат события тот же) покажут её тоже, просто ниже.
    agent: agent.id, timerId: timer.id, title: timer.title, prompt: withProvenance(timer), scheduledFor, createdAt: now.toISOString(),
  };
  let delivered;
  try { delivered = adapter.deliver(agent, event, env); }
  catch (error) {
    record(timer, { ...base, status: "failed", eventId: event.id, ...detailOf("timer.detail.send_failed", { error: errorPhrase(error) }) }, env);
    return { bucket: "failed" };
  }
  // Адаптер мог вернуть только detail (свой набор адаптеров в тестах) — ключ тогда не пишем.
  let detail = delivered.detailKey
    ? { detail: delivered.detail, detailKey: delivered.detailKey, detailParams: delivered.detailParams }
    : { detail: delivered.detail };
  if (startRequest) {
    requestStart(agent.id, env, now);
    detail = detailOf(where.state === "sleeping" ? "timer.detail.sleeping_wake" : "timer.detail.offline_wake");
  } else if (where.state === "online" && where.listening === false && knownEngine(agent.engine)?.timerInbox) {
    detail = detailOf("timer.detail.no_listener");
  }
  record(timer, { ...base, status: delivered.status, eventId: event.id, ...detail }, env);
  return { bucket: "fired", startRequest };
}

/** «Запустить сейчас» — вне расписания; следующий срок не сдвигается. */
export function fireNow(id, { env = process.env, caller = callerFromEnv(env), now = new Date(), adapterSet = adapters } = {}) {
  return mutate(env, (data) => {
    const timer = findTimer(data, id, caller);
    // Закончившийся таймер не запускается: сначала продлить (новый срок окончания).
    if (timerEnded(timer, now)) throw new TextError("timer.error.ended");
    fire(timer, now.toISOString(), { env, now, adapterSet, manual: true });
    timer.lastFiredAt = now.toISOString();
    return timer;
  });
}

// --- просьбы поднять агента ----------------------------------------------------------------------
//
// Поднимать агентов умеет только консольная панель (она одна надёжно узнаёт живую
// сессию — дубли, старые launcher'ы, сон). Планировщик оставляет ей просьбу файлом.

export function requestStart(agentId, env, now) {
  writeFileAtomic(startRequestFile(agentId, env), JSON.stringify({ agent: agentId, at: now.toISOString() }));
}

export function listStartRequests(env = process.env) {
  const dir = join(timersDir(env), "start-requests");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => readJson(join(dir, n), null)).filter((r) => r && isValidId(r.agent));
}

export function clearStartRequest(agentId, env = process.env) {
  if (isValidId(agentId)) rmSync(startRequestFile(agentId, env), { force: true });
}

/** Для ввода в консоль: eventIds и prompt — свободные события, которые ждут дольше
 *  `olderThanMs` у агента без живого слушателя; typed — уже набранные (квитанция в событии),
 *  их только отметить доставленными — и у агента со слушателем: он набранное не берёт;
 *  pending — захваченные вводом, который ещё идёт. */
export function staleEvents({ env = process.env, now = new Date(), olderThanMs = 60_000 } = {}) {
  const root = join(timersDir(env), "inbox");
  if (!existsSync(root)) return [];
  const out = [];
  const t = now.getTime();
  for (const agentId of readdirSync(root)) {
    if (!isValidId(agentId)) continue;
    const inbox = readInbox(agentId, env);
    if (!inbox.length) continue;
    const key = agentKey(agentId, env);
    const events = inbox.filter((e) => verifyEvent(e, key));
    const typed = events.filter((e) => consoleState(e, t) === "typed").map((e) => e.id);
    const listening = readListener(agentId, env)?.alive;   // слушатель жив — он и доставит
    const pending = events.filter((e) => consoleState(e, t) === "pending").map((e) => e.id);
    const free = listening ? [] : events.filter((e) => consoleState(e, t) === null && t - Date.parse(e.createdAt) >= olderThanMs);
    if (typed.length || free.length || pending.length) out.push({ agent: agentId, eventIds: free.map((e) => e.id), prompt: free.length ? formatPrompt(free) : "", typed, pending });
  }
  return out;
}

// --- демон ------------------------------------------------------------------------------------------

/** alive — процесс жив и отметился не дольше трёх тиков назад (пульс — сам файл). */
export function readDaemon(env = process.env) {
  const file = daemonFile(env);
  const info = readJson(file, null);
  if (!info) return { alive: false };
  const tickMs = Number(info.tickMs) > 0 ? Number(info.tickMs) : DAEMON_TICK_MS;
  // Тик может затянуться (сотни таймеров, медленный диск): меньше 30 с не ждём.
  const fresh = beatFresh(file, Math.max(tickMs, 10_000));
  return { ...info, fresh, alive: fresh && pidAlive(info.pid) };
}

/** Захват места демона. false — уже работает другой. */
export function claimDaemon(env = process.env, now = new Date(), { tickMs = DAEMON_TICK_MS } = {}) {
  return withStoreLock(env, () => {
    const current = readDaemon(env);
    if (current.alive && current.pid !== process.pid) return false;
    writeFileAtomic(daemonFile(env), JSON.stringify({ pid: process.pid, startedAt: now.toISOString(), lastTickAt: null, tickMs }));
    return true;
  });
}

/**
 * Остановить демона («Остановить → Всё»): сигнал — только живому по пульсу, файл убирается
 * в любом случае, чтобы номер из него не достался никому как «демон».
 */
export function stopDaemon(env = process.env, { kill = (pid) => process.kill(pid) } = {}) {
  const daemon = readDaemon(env);
  let stopped = false;
  if (daemon.alive && daemon.pid) { try { kill(daemon.pid); stopped = true; } catch { /* уже вышел */ } }
  rmSync(daemonFile(env), { force: true });
  return stopped;
}

export function heartbeat(env = process.env, now = new Date(), extra = {}) {
  const current = readJson(daemonFile(env), null);
  if (!current || current.pid !== process.pid) return false;   // место занял другой
  writeFileAtomic(daemonFile(env), JSON.stringify({ ...current, lastTickAt: now.toISOString(), ...extra }));
  return true;
}

// Запуск как команды: node console-core/timers.mjs <команда>. Импорт — без await:
// timers-cli.mjs сам импортирует этот модуль, и ожидание на верхнем уровне замкнуло
// бы их друг на друга.
if (isMain(import.meta.url)) {
  import("./timers-cli.mjs").then(async ({ runCli }) => { process.exitCode = await runCli(process.argv.slice(2)); });
}
