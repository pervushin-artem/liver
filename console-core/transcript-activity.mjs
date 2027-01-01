// Чем занят агент Claude в общем режиме — по последней содержательной записи транскрипта сессии (.jsonl).
// Те же правила у супервизора Windows — Get-TranscriptActivity в panel/agent-activity.ps1, там же их
// причины: разбор идёт на каждую новую запись работающего агента, и звать ради него node супервизору
// PowerShell дорого. Одни ответы держит tests/fixtures/supervisor-parity/transcript-activity.json.
// Коротко:
// - содержательные записи — белый список (assistant, user): служебная запись обвязки прежнего ответа
//   не меняет; очередь сообщений (queue-operation) — тоже служебная;
// - assistant с isApiErrorMessage — сессию оборвало: разлогин (auth) будить бесполезно,
//   исчерпанный лимит подписки (limit, console-core/usage-limit.mjs) — до его срока,
//   остальное (transient) — можно;
// - assistant с tool_use или со stop_reason = tool_use — ход идёт → работает; иначе ход закончен;
// - user — мяч у модели → работает, кроме записей, на которые модель не отвечает: пересказ после
//   сжатия, показанное только в истории, вывод локальных команд (служебные), прерывание и ответ
//   инструмента, которым ход кончается (toolEndsTurn: так сдаёт работу помощник), — ход закончен.

import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { isTransientFsError } from "./fsutil.mjs";
import { isMain } from "./platform/is-main.mjs";
import { limitActive, parseUsageLimit } from "./usage-limit.mjs";

const AUTH_ERRORS = new Set(["authentication_failed", "oauth_org_not_allowed"]);
export const IDLE = Object.freeze({ busy: false, stall: null, stallKind: null });
export const BUSY = Object.freeze({ busy: true, stall: null, stallKind: null });

const textOf = (content) => (typeof content === "string" ? content
  : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join(" ") : "");

/** Вывод команд, набранных человеком в консоли («/…», «!…»). Те же метки — $transcriptLocalCommand PowerShell. */
const LOCAL_COMMAND = /^\s*<(?:local-command-(?:stdout|stderr|caveat)|command-(?:name|message|args)|bash-(?:input|stdout|stderr|exit-code))>/;
const INTERRUPTED = /^\s*\[Request interrupted by user/;

function userActivity(record) {
  if (record.isCompactSummary || record.queueTranscriptOnly) return null;
  const content = record.message?.content;
  const text = String((typeof content === "string" ? content : Array.isArray(content) ? content.find((b) => b?.type === "text")?.text : "") ?? "");
  if (LOCAL_COMMAND.test(text)) return null;
  return record.toolEndsTurn === true || INTERRUPTED.test(text) ? IDLE : BUSY;
}

/** Что значит запись: {busy, stall, stallKind, limit?}; limit — {at, until}. Служебная — null. */
function recordActivity(record) {
  if (record?.type === "user") return userActivity(record);
  if (record?.type !== "assistant") return null;
  if (record.isApiErrorMessage) {
    const stall = String(record.timestamp ?? "unknown");
    if (AUTH_ERRORS.has(String(record.error ?? ""))) return { busy: false, stall, stallKind: "auth" };
    // Лимит подписки — по тексту отказа: error = rate_limit бывает и у разового 429.
    const limit = parseUsageLimit(textOf(record.message?.content), { at: Date.parse(stall) || Date.now() });
    if (limit) return { busy: false, stall, stallKind: "limit", limit };
    // Неизвестный код — transient: не разбудить настоящий обрыв дороже, чем разбудить зря.
    return { busy: false, stall, stallKind: "transient" };
  }
  // Ответ пишется кусками: размышление и текст — отдельными записями раньше самого tool_use.
  if (record.message?.stop_reason === "tool_use") return BUSY;
  const content = record.message?.content;
  return Array.isArray(content) && content.some((b) => b?.type === "tool_use") ? BUSY : IDLE;
}

/**
 * Занятость агента, чей процесс запущен в startedAt (мс): ход, начатый прежним процессом, с ним и
 * кончился. Обрыв остаётся обрывом — его будят и после перезапуска. Время запуска или записи
 * неизвестно (null) — ответ по записи.
 */
export function activitySince({ activity, activityAt }, startedAt) {
  return activity.busy && startedAt > 0 && activityAt !== null && activityAt < startedAt ? IDLE : activity;
}

// --- чтение -------------------------------------------------------------------------------------
//
// Транскрипт бывает в сотни мегабайт и только растёт. Первый раз последняя содержательная запись
// ищется назад от конца, растущим окном; дальше читается только дописанное: одни служебные записи
// прежнего ответа не меняют, недописанная строка ждёт конца. Файл стал короче, другой или перед
// прочитанным местом лежит не то, что было, — поиск заново.
//
// Начала файла поиск не достал, а содержательной записи нет — «работает»: по «простаивает» агента
// усыпили бы посреди хода.

/** Окна поиска от конца файла. Прирост больше последнего — тоже поиск. Те же — $transcriptWindows PowerShell. */
export const SEARCH_WINDOWS = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024, 16 * 1024 * 1024];
/** Столько байтов перед прочитанным местом помнится: по ним видно, что файл — тот же и только вырос. */
export const PRINT_BYTES = 256;
const NEWLINE = 10;
/** Дешёвый отсев служебных строк; тип решает разбор JSON. */
const MEANINGFUL_LINE = /"type"\s*:\s*"(?:assistant|user)"/;

/** Файл для чтения кусками: size, read(от, до), close(). Не открылся или стал короче — исключение с code. */
export function openTranscript(path) {
  const fd = openSync(path, "r");
  return {
    size: fstatSync(fd).size,
    read(from, to) {
      const buffer = Buffer.alloc(to - from);
      for (let done = 0; done < buffer.length;) {
        const n = readSync(fd, buffer, done, buffer.length - done, from + done);
        if (n === 0) throw Object.assign(new Error(`${path}: the file became shorter`), { code: "ESHORT" });
        done += n;
      }
      return buffer;
    },
    close() { closeSync(fd); },
  };
}

/** Целые строки от новых к старым: дополнить found тем, чего в нём ещё нет. */
function judge(part, found) {
  const lines = part.toString("utf8").split("\n");
  for (let i = lines.length - 1; i >= 0 && !(found.activity && found.lastMessageAt !== null); i--) {
    if (!MEANINGFUL_LINE.test(lines[i])) continue;
    let record;
    try { record = JSON.parse(lines[i]); } catch { continue; } // не JSON — не запись
    if (record?.type !== "user" && record?.type !== "assistant") continue;
    const parsed = Date.parse(record.timestamp);
    const at = Number.isFinite(parsed) ? parsed : null;
    if (!found.activity) {
      found.activity = recordActivity(record);
      if (found.activity) found.activityAt = at;
    }
    found.lastMessageAt ??= at;
  }
}

const nothingFound = () => ({ activity: null, activityAt: null, lastMessageAt: null });

/** Поиск от конца файла. offset — конец последней целой строки; null — в самом большом окне её нет. */
function search(file) {
  const found = nothingFound();
  let offset = null;
  let low = file.size;
  let rest = Buffer.alloc(0); // начало окна до первого перевода строки: запись целиком — в следующем
  for (const window of SEARCH_WINDOWS) {
    const from = Math.max(0, file.size - window);
    let part = Buffer.concat([file.read(from, low), rest]);
    low = from;
    if (offset === null) {
      const end = part.lastIndexOf(NEWLINE) + 1;
      if (end === 0 && from > 0) { rest = part; continue; }
      offset = from + end;
      part = part.subarray(0, end);
    }
    const start = from === 0 ? 0 : part.indexOf(NEWLINE) + 1;
    judge(part.subarray(start), found);
    rest = part.subarray(0, start);
    if (from === 0 || (found.activity && found.lastMessageAt !== null)) break;
  }
  return { offset, print: offset === null ? null : file.read(Math.max(0, offset - PRINT_BYTES), offset),
    activity: found.activity ?? (low === 0 ? IDLE : BUSY), activityAt: found.activityAt, lastMessageAt: found.lastMessageAt };
}

/** Дочитать дописанное после known; null — файл не тот или прирост велик: искать заново. */
function follow(file, known) {
  if (known.offset === null || file.size < known.offset || file.size - known.offset > SEARCH_WINDOWS.at(-1)) return null;
  const from = known.offset - known.print.length;
  const part = file.read(from, file.size);
  const own = known.print.length;
  if (!part.subarray(0, own).equals(known.print)) return null;
  const end = Math.max(own, part.lastIndexOf(NEWLINE) + 1);
  const found = nothingFound();
  judge(part.subarray(own, end), found);
  const { activity, activityAt } = found.activity ? found : known;
  return { offset: from + end, print: Buffer.from(part.subarray(Math.max(0, end - PRINT_BYTES), end)),
    activity, activityAt, lastMessageAt: found.lastMessageAt ?? known.lastMessageAt };
}

/**
 * Что известно о транскрипте: { activity, activityAt (время решившей записи, мс или null),
 * lastMessageAt (мс; сообщений не нашлось — null), mtimeMs, … }.
 * known — прежний ответ этой функции: не изменившийся файл стоит одного stat. Файла нет — null; не
 * прочитался (занят другой программой) — исключение с code: прежний ответ остаётся у вызывающего.
 */
export function readTranscript(path, known = null, { open = openTranscript } = {}) {
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  const { ino, size, mtimeMs } = info;
  const same = known?.path === path && known.ino === ino;
  if (same && known.size === size && known.mtimeMs === mtimeMs) return known;
  const file = open(path);
  try { return { path, ino, size, mtimeMs, ...((same ? follow(file, known) : null) ?? search(file)) }; } finally { file.close(); }
}

/** Последние непустые строки файла; первая, обрезанная началом хвоста, отбрасывается. Не прочитался — исключение. */
export function tailLines(path, { maxBytes, maxLines }) {
  const file = openTranscript(path);
  try {
    const from = Math.max(0, file.size - maxBytes);
    const lines = file.read(from, file.size).toString("utf8").split("\n");
    return (from > 0 && lines.length > 1 ? lines.slice(1) : lines).filter((line) => line.trim()).slice(-maxLines);
  } finally { file.close(); }
}

/** Папки проектов Claude Code; ссылка или junction на папку — тоже папка проекта, как и у самого Claude Code. */
const projectFolders = (projectsRoot) => (existsSync(projectsRoot) ? readdirSync(projectsRoot, { withFileTypes: true }) : [])
  .filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => join(projectsRoot, entry.name));

const SESSION_ID = /^[0-9a-f-]{36}$/i;

/** Все файлы сессии: projects/<папка проекта>/<id>.jsonl; имя папки не вычисляем — ищем. */
export function transcriptCopies(projectsRoot, sessionId) {
  if (!SESSION_ID.test(String(sessionId ?? ""))) return [];
  return projectFolders(projectsRoot).map((folder) => join(folder, `${sessionId}.jsonl`)).filter((file) => existsSync(file));
}

/**
 * Какой из файлов сессии — её разговор: записанный последним. Их бывает два: перенос папки панели копирует
 * разговоры в папку нового места и оставляет прежние (install/move-app-to-liver.mjs), а пишет Claude Code
 * в один. Записаны в один миг (копия ещё не тронута) — больший. Ни одного нет — null. Недоступный сейчас
 * (его удаляют или держат закрытым) — как пропавший: выбор идёт из остальных.
 */
export function newestTranscript(paths, { stat = statSync } = {}) {
  let newest = null;
  for (const path of paths) {
    let info;
    try { info = stat(path, { throwIfNoEntry: false }); } catch (error) { if (!isTransientFsError(error)) throw error; }
    if (!info) continue;
    if (!newest || info.mtimeMs > newest.mtimeMs || (info.mtimeMs === newest.mtimeMs && info.size > newest.size)) newest = { path, mtimeMs: info.mtimeMs, size: info.size };
  }
  return newest?.path ?? null;
}

/** Транскрипт сессии или null. Один поиск на всю панель; на каждом проходе — createTranscriptFinder. */
export const findTranscript = (projectsRoot, sessionId) => newestTranscript(transcriptCopies(projectsRoot, sessionId));

/** Отметку папок проектов снимают не чаще: один проход спрашивает о многих сессиях. */
const STAMP_MS = 1000;
/** Папка записана только что — второй файл мог лечь в тот же отсчёт времени файловой системы: отметке не верят. */
const FRESH_MS = 2000;
/** Сколько живёт ответ: новый файл отметку не сдвинет, если часы перевели назад или папку вернули со старым временем. */
const KEEP_MS = 60_000;
/** У найденного разговора новую копию высматривают не чаще: спешить некуда, а отметка стоит stat каждой папки. */
const COPY_MS = 10_000;

/**
 * findTranscript с памятью — для того, кто спрашивает о тех же сессиях на каждом проходе. Помнятся все
 * файлы сессии, и на каждый вопрос из них берётся записанный последним: два stat, а не обход папок. Папки
 * обходят снова, когда в них появился файл (он меняет время записи своей папки), и не реже раза в минуту.
 * Поэтому о новой сессии узнают на ближайшем проходе, о новой копии найденного разговора — за COPY_MS, в худшем
 * случае — через минуту, а сколько агентов ждёт своей сессии, неважно: отметка на всех одна. clock — настоящее
 * время: с ним сравнивают время записи папок.
 */
export function createTranscriptFinder({ projectsRoot, clock = Date.now, search = transcriptCopies }) {
  const sessions = new Map(); // номер сессии → { paths, value, at, checkedAt }: файлы, отметка папок и когда искали, когда сверяли отметку
  let stamp = { at: -Infinity, value: 0 };

  /** Позднейшее время записи папок проектов. */
  function stampNow() {
    const age = clock() - stamp.at;
    if (age >= 0 && age < STAMP_MS) return stamp.value;
    let value = 0;
    for (const folder of projectFolders(projectsRoot)) {
      try { value = Math.max(value, statSync(folder).mtimeMs); } catch { continue; } // папку убрали посреди обхода
    }
    stamp = { at: clock(), value };
    return value;
  }

  return (sessionId) => {
    if (!sessionId) return null;
    const known = sessions.get(sessionId);
    const age = known ? clock() - known.at : -1;
    const path = known ? newestTranscript(known.paths) : null;
    // Был и пропал — искать сразу: разговор переехал в другую папку.
    if (age >= 0 && age < KEEP_MS && (path || !known.paths.length)) {
      if (path && clock() - known.checkedAt < COPY_MS) return path;
      if (stampNow() === known.value) { known.checkedAt = clock(); return path; }
    }
    // Отметка — до поиска: файл, появившийся между ними, найдёт сам поиск.
    const value = stampNow();
    const paths = search(projectsRoot, sessionId);
    if (sessions.size >= 1000) sessions.clear(); // сессии сменяются, память не растёт
    const at = clock();
    sessions.set(sessionId, { paths, value: at - value > FRESH_MS ? value : null, at, checkedAt: at });
    return newestTranscript(paths);
  };
}

let viewed = null;
/** Транскрипт сессии для того, кто спрашивает часто, но своей памяти не держит (страницы панели): поиск с памятью, один на процесс. */
export function findSessionTranscript(projectsRoot, sessionId) {
  if (viewed?.projectsRoot !== projectsRoot) viewed = { projectsRoot, find: createTranscriptFinder({ projectsRoot }) };
  return viewed.find(sessionId);
}

/**
 * Вход восстановлен после разлогина: файл входа Claude (~/.claude/.credentials.json)
 * записан позже, чем сессию оборвала ошибка входа. loginAt — время записи файла (мс или
 * Date), stall — метка ошибки из транскрипта (ISO). Неизвестное время — «не восстановлен».
 */
export function loginRenewedAfter(stall, loginAt) {
  const at = Date.parse(String(stall ?? ""));
  const login = loginAt instanceof Date ? loginAt.getTime() : Number(loginAt);
  return Number.isFinite(at) && Number.isFinite(login) && login > at;
}

/** Время записи файла входа Claude (мс) или null. Папка — CLAUDE_CONFIG_DIR или ~/.claude. */
export function claudeLoginAt(env = process.env) {
  const dir = String(env.CLAUDE_CONFIG_DIR ?? "").trim() || join(env.USERPROFILE || env.HOME || homedir(), ".claude");
  try { return statSync(join(dir, ".credentials.json")).mtimeMs; } catch { return null; }
}

/**
 * Будильник одного агента: перенос Resolve-AgentWakePlan (panel/agent-wake.ps1). Эпизод —
 * непрерывная полоса сбоя: счётчик сбрасывается только когда агент ожил, иначе каждая
 * новая ошибка обнуляла бы лимит и будильник крутился бы без конца (инцидент 08.2026).
 * Разлогин не будится, пока вход не восстановлен, лимит подписки — до своего срока: будить
 * бесполезно, сессия упрётся в ту же стену. Вход восстановлен (loginAt позже ошибки) — будится как обычный обрыв, теми же
 * попытками и паузой: иначе после нового входа агент так и стоял бы, забыв задачу.
 */
export function createWakePlan({ maxAttempts = 3, cooldownMs = 90_000 } = {}) {
  let attempts = 0;
  let last = null;
  return {
    /** "wake" — будить; иначе причина не будить: null (сбоя нет), auth, limit, cooldown, exhausted. */
    decide(activity, now, { loginAt = null } = {}) {
      if (!activity?.stall) { attempts = 0; last = null; return null; }
      if (activity.stallKind === "auth" && !loginRenewedAfter(activity.stall, loginAt)) return "auth";
      // Лимит подписки: до срока будить бесполезно, попытки не тратятся. Срок прошёл — это
      // обычный обрыв: агент просыпается и продолжает прерванное.
      if (activity.stallKind === "limit" && limitActive(activity.limit, now)) return "limit";
      if (attempts >= maxAttempts) return "exhausted";
      if (last !== null && now - last < cooldownMs) return "cooldown";
      return "wake";
    },
    /** Попытка засчитывается по факту, даже если ввод не удался: иначе крутилась бы вечно. */
    attempted(now) { attempts++; last = now; return attempts; },
    /** Ручной будильник: попыток не тратит, но пауза отсчитывается заново — иначе авто следом. */
    touched(now) { last = now; },
  };
}

// Супервизор Windows (panel/launch-all.ps1) разбирает транскрипт сам, а лимит и его срок
// спрашивает здесь — один разбор на обе панели: node transcript-activity.mjs limit <файл>
// печатает {"at","until"} или null (не лимит). Файл не прочитался — код 1: «не узнал», а не «не лимит».
if (isMain(import.meta.url) && process.argv[2] === "limit") {
  try {
    const activity = readTranscript(process.argv[3])?.activity;
    process.stdout.write(`${JSON.stringify(activity?.stallKind === "limit" ? activity.limit : null)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
