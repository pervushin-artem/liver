// Долговечное расписание Claude-агентов — решения для обеих служб: служба Linux и macOS
// зовёт их прямо (createDurableSchedule), супервизор Windows — командой этого файла раз в
// минуту (docs/ТАЙМЕРЫ.md, «Задания, которые агент ставит себе сам»):
//   node console-core/durable-schedule.mjs sweep --input <файл> --json-out <файл>
//   node console-core/durable-schedule.mjs mark  --input <файл> --json-out <файл>
// Доставка (подъём, ввод в консоль, учёт отправленного) у каждой службы своя.
//
// Задания, которые агент Claude ставит себе сам (CronCreate, ScheduleWakeup), живут только
// в памяти сессии и гибнут при каждом перезапуске агента. Служба снимает их копию с
// транскрипта, держит её на диске и сама поднимает агента к сроку.
//
// ФАЙЛ ОДИН НА ВСЕ СИСТЕМЫ. panel-schedule.json рядом с состоянием агента, поля — Id, Cron,
// DueAt, Prompt, Recurring, CreatedAt, ResultText, LastRunAt, Origin; version, scanOffset;
// моменты — в виде .NET «o» (семь знаков долей секунды). Файл, записанный Windows
// PowerShell 5.1 (с BOM), читается без потерь — проверяет tests/test-durable-schedule.mjs.
//
// Сроки cron считает console-core/cron-schedule.mjs — тот же разбор, что у моста Codex.
// Второго разбора нет.

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

import { consoleRetryDelayMs } from "./console-retry.mjs";
import { localTimeZone, nextRun } from "./cron-schedule.mjs";
import { knownEngine } from "./engines.mjs";
import { readJsonOptional, readJsonRequired, readJsonState, stripBom, writeFileAtomic } from "./fsutil.mjs";
import { isSessionId } from "./session-id.mjs";
import { translator } from "./i18n.mjs";
import { isMain } from "./platform/is-main.mjs";
import { createProblemLog } from "./problem-log.mjs";
import { scheduleOriginMap } from "./schedule-origin.mjs";
import { takesInput } from "./session-helpers.mjs";
import { SUPERVISOR_POLICY } from "./supervisor-policy.mjs";
import { findTranscript } from "./transcript-activity.mjs";

// Как сам Claude Code: «Recurring tasks auto-expire after 7 days».
const EXPIRE_DAYS = 7;
/** Когда копия задания истекает (мс); момент создания неизвестен — null, не истекает. */
const expiresAt = (job, days = EXPIRE_DAYS) => { const created = job.CreatedAt ? time(job.CreatedAt) : null; return created === null ? null : created + days * 86_400_000; };
const STORE_FILE = "panel-schedule.json";
// Метка конца цепочки ScheduleWakeup: ставит разбор, читает слияние.
const WAKEUP_STOP_MARK = "wakeup:stop";
// Ответ инструмента приходит следующей строкой; повисший вызов дольше мегабайта — навсегда.
export const PENDING_CAP_BYTES = 1024 * 1024;

const CREATE_TOOLS = new Set(["CronCreate"]);
const DELETE_TOOLS = new Set(["CronDelete"]);
const WAKEUP_TOOLS = new Set(["ScheduleWakeup"]);
const NEWLINE = 0x0a;
const CHUNK = 1024 * 1024;

/** Момент в виде .NET «o» в UTC (2026-09-03T04:30:00.0000000Z) — так пишет PowerShell. */
export function isoRoundTrip(ms) {
  return new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$10000Z");
}

const time = (text) => {
  const ms = Date.parse(String(text ?? ""));
  return Number.isNaN(ms) ? null : ms;
};

// --- файл расписания ------------------------------------------------------------------

export const storePath = (stateDir) => (stateDir ? join(stateDir, STORE_FILE) : "");

/** Приведение к форме PowerShell: строки — строками, Recurring — логическим. */
function normalizeJob(job) {
  return {
    Id: String(job?.Id ?? ""), Cron: String(job?.Cron ?? ""), DueAt: String(job?.DueAt ?? ""), Prompt: String(job?.Prompt ?? ""),
    Recurring: Boolean(job?.Recurring), CreatedAt: String(job?.CreatedAt ?? ""), ResultText: String(job?.ResultText ?? ""), LastRunAt: String(job?.LastRunAt ?? ""),
    // Строка происхождения (schedule-origin.mjs): задание заведено, когда рядом писали не владельцы.
    Origin: String(job?.Origin ?? ""),
  };
}

/** Текст, который панель наберёт агенту: с пометкой происхождения, если она есть (одной строкой). */
export function jobPrompt(job) {
  const origin = String(job?.Origin ?? "");
  return origin ? `${origin} ${String(job?.Prompt ?? "")}` : String(job?.Prompt ?? "");
}

/** Текст файла копии: им же сравнивается, изменилось ли что-нибудь. */
const storeText = (jobs, scanOffset) => `${JSON.stringify({ version: 1, scanOffset: Number(scanOffset) || 0, jobs: (jobs ?? []).map(normalizeJob) }, null, 2)}\n`;

/**
 * Копия на диске одним чтением: { exists, unreadable, jobs, scanOffset }. exists: false — копии нет
 * (ещё не заведена или испорчена): задания придут из транскрипта, прочитанного с начала.
 * unreadable — файл есть, но не читается (занят антивирусом, не файл): копию сейчас не знаем, и
 * писать поверх нельзя — стёрлись бы отметки о запуске. Испорченная (не JSON) — пусто; кто будет
 * писать (repair), сначала откладывает её рядом (readJsonState), onCorrupt(путь) — куда.
 */
function loadStore(stateDir, { repair = false, onCorrupt = () => {} } = {}) {
  const path = storePath(stateDir);
  let raw = null;
  let unreadable = false;
  if (path) {
    try {
      raw = repair ? readJsonState(path, { onCorrupt: ({ aside }) => onCorrupt(aside) }) : readJsonOptional(path);
    } catch (error) { unreadable = !(error instanceof SyntaxError); }
  }
  // ConvertTo-Json мог бы записать одиночное задание объектом, а не списком.
  const jobs = raw?.jobs === null || raw?.jobs === undefined ? [] : Array.isArray(raw.jobs) ? raw.jobs : [raw.jobs];
  const offset = Number(raw?.scanOffset ?? 0);
  return {
    exists: raw !== null, unreadable, jobs: jobs.filter((job) => job && typeof job === "object").map(normalizeJob),
    scanOffset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
  };
}

export const readStore = (stateDir) => loadStore(stateDir).jobs;

/** Через временный файл: обрыв записи оставил бы расписание нечитаемым. */
export function writeStore(stateDir, jobs, scanOffset = 0) {
  const path = storePath(stateDir);
  if (!path) return false;
  try {
    writeFileAtomic(path, storeText(jobs, scanOffset));
    return true;
  } catch { return false; }
}

/** Записать, если копия на диске (before — текст того, что прочитано) другая. → на диске нужное. */
const saveStore = (stateDir, { exists, unreadable, before }, jobs, scanOffset) =>
  !unreadable && ((exists && storeText(jobs, scanOffset) === before) || writeStore(stateDir, jobs, scanOffset));

// --- разбор транскрипта -----------------------------------------------------------------

/**
 * Приращение транскрипта с байта fromOffset: { known, jobs, deletes, offset }.
 * Только записи tool_use (а не упоминания слова), удаление
 * ищется по идентификатору в тексте ответа, граница возвращается БЕЗОПАСНАЯ — до вызова,
 * чей ответ ещё не пришёл. Разбираются только целые строки: недописанную последнюю
 * дочитает следующий обход. runs — Map, если нужно знать, что уже выполнялось: текст реплики
 * человека после первого задания -> её время, мс (последнее). Задание выполняется вводом его текста.
 */
export function readTranscriptCronJobs(path, fromOffset = 0, { runs = null } = {}) {
  const unknown = (offset) => ({ known: false, jobs: [], deletes: [], offset });
  if (!path || !existsSync(path)) return unknown(0);

  const pending = new Map(); // tool_use id -> задание, ждущее ответа
  const jobs = new Map(); // id -> задание
  const deletes = [];
  let offset = Math.max(0, Number(fromOffset) || 0);
  let safeOffset = offset;

  const handle = (record) => {
    const content = record?.message?.content;
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const input = part.input ?? {};
      if (part.type === "tool_use" && CREATE_TOOLS.has(String(part.name))) {
        const id = String(part.id ?? "");
        pending.set(id, {
          Id: id, Cron: String(input.cron ?? ""), DueAt: "", Prompt: String(input.prompt ?? ""),
          Recurring: input.recurring === null || input.recurring === undefined ? true : Boolean(input.recurring),
          CreatedAt: String(record.timestamp ?? ""), ResultText: "", LastRunAt: "",
        });
        continue;
      }
      // Отложенное пробуждение: срок — момент постановки плюс задержка.
      if (part.type === "tool_use" && WAKEUP_TOOLS.has(String(part.name))) {
        if (input.stop) {
          for (const [key, job] of jobs) if (job.DueAt) jobs.delete(key);
          deletes.push(WAKEUP_STOP_MARK);
          continue;
        }
        const delay = Number(input.delaySeconds);
        if (!delay) continue;
        const placedAt = time(record.timestamp);
        if (!record.timestamp || placedAt === null) continue;
        const id = String(part.id ?? "");
        jobs.set(id, {
          Id: id, Cron: "", DueAt: isoRoundTrip(placedAt + delay * 1000), Prompt: String(input.prompt ?? ""),
          Recurring: false, CreatedAt: String(record.timestamp), ResultText: "", LastRunAt: "",
        });
        continue;
      }
      if (part.type === "tool_use" && DELETE_TOOLS.has(String(part.name))) {
        const victim = String(input.id ?? "");
        if (!victim) continue;
        // Снятое могло быть заведено в прошлом приращении — снятия возвращаются наружу.
        deletes.push(victim);
        for (const [key, job] of jobs) if (mentions(job.ResultText, victim)) jobs.delete(key);
        continue;
      }
      if (part.type === "tool_result") {
        const useId = String(part.tool_use_id ?? "");
        if (!useId || !pending.has(useId)) continue;
        const job = pending.get(useId);
        pending.delete(useId);
        job.ResultText = typeof part.content === "string" ? part.content : JSON.stringify(part.content ?? null);
        jobs.set(useId, job);
      }
    }
  };

  const CRON = Buffer.from("Cron");
  const WAKEUP = Buffer.from("ScheduleWakeup");
  /** Предварительный отсев без разбора JSON; пока ждём ответа — и строки с его номером. */
  const interesting = (line) => {
    if (line.includes(CRON) || line.includes(WAKEUP)) return true;
    for (const id of pending.keys()) if (id && line.includes(id)) return true;
    return false;
  };

  let fd;
  try {
    fd = openSync(path, "r");
    const length = fstatSync(fd).size;
    // Файл стал короче — это другой файл: перечитать сначала лучше, чем с середины чужого.
    if (offset > length) { offset = 0; safeOffset = 0; }
    let carry = Buffer.alloc(0);
    let position = offset;
    const buffer = Buffer.alloc(CHUNK);
    while (position < length) {
      const read = readSync(fd, buffer, 0, Math.min(CHUNK, length - position), position);
      if (read <= 0) break;
      position += read;
      let data = carry.length ? Buffer.concat([carry, buffer.subarray(0, read)]) : buffer.subarray(0, read);
      let start = 0;
      for (let end = data.indexOf(NEWLINE, start); end !== -1; end = data.indexOf(NEWLINE, start)) {
        // Граница «всё разобрано» — по итогам ПРЕДЫДУЩИХ строк: строка, создавшая
        // ожидание ответа, обязана перечитаться в следующий раз.
        if (pending.size === 0) safeOffset = offset;
        const line = data.subarray(start, end);
        offset += end - start + 1; // в байтах: транскрипт русскоязычный
        start = end + 1;
        if (runs && (jobs.size || pending.size)) noteRun(line, runs);
        if (!interesting(line)) continue;
        let record;
        try { record = JSON.parse(line.toString("utf8")); } catch { continue; }
        handle(record);
      }
      carry = Buffer.from(data.subarray(start));
      data = null;
    }
    if (pending.size === 0) safeOffset = offset;
  } catch {
    return unknown(Number(fromOffset) || 0);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }

  // Предел отката: повисший вызов принимаем заданием, иначе приращение росло бы без конца.
  if (pending.size > 0 && offset - safeOffset > PENDING_CAP_BYTES) {
    for (const job of pending.values()) jobs.set(job.Id, job);
    safeOffset = offset;
  }
  return { known: true, jobs: [...jobs.values()], deletes, offset: safeOffset };
}

// Текст в консоль уходит одной строкой, поэтому пробелы и переводы строк не различаются.
const oneLine = (text) => String(text ?? "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
const USER_LINE = Buffer.from('"type":"user"');
const TOOL_RESULT = Buffer.from('"tool_result"');

/** Реплика человека из строки транскрипта — в runs. Команда («/loop …») лежит в записи разметкой. */
function noteRun(line, runs) {
  if (!line.includes(USER_LINE) || line.includes(TOOL_RESULT)) return;
  let record;
  try { record = JSON.parse(line.toString("utf8")); } catch { return; }
  const at = time(record?.timestamp);
  if (record?.type !== "user" || record.isSidechain || at === null) return;
  const content = record.message?.content;
  const text = typeof content === "string" ? content : (Array.isArray(content) ? content : []).filter((part) => part?.type === "text").map((part) => part.text).join("\n");
  const command = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1];
  const said = oneLine(command ? `${command} ${/<command-args>([^]*?)<\/command-args>/.exec(text)?.[1] ?? ""}` : text);
  if (said) runs.set(said, Math.max(at, runs.get(said) ?? 0));
}

/** Claude запускает разовое задание до полутора минут раньше срока. */
const EARLY_RUN_MS = 2 * 60_000;

/**
 * Задания, найденные без копии на диске: отметок о запуске нет, но выполненное видно по самому
 * транскрипту (runs). Разовое, чей текст введён к сроку или позже, уже выполнено и уходит;
 * повторяющемуся возвращается последний запуск. Не нашлось — задание остаётся: повтор лучше пропуска.
 */
function withoutDone(jobs, runs, { origins, timeZone = localTimeZone() }) {
  return jobs.filter((job) => {
    const origin = origins.get(String(job.Id)) ?? job.Origin;
    const ran = Math.max(0, ...[job.Prompt, jobPrompt({ ...job, Origin: origin })].map((text) => runs.get(oneLine(text)) ?? 0));
    const created = time(job.CreatedAt);
    if (created === null || ran <= created) return true;
    if (job.Recurring) { job.LastRunAt = isoRoundTrip(ran); return true; }
    let due = time(job.DueAt);
    try { due ??= nextRun(job.Cron, timeZone, new Date(created)).getTime(); } catch { return true; } // о кривом cron скажет отбор
    return ran < due - EARLY_RUN_MS;
  });
}

/** Вхождение идентификатора в текст ответа, без учёта регистра. */
function mentions(text, id) {
  return String(text ?? "").toLowerCase().includes(String(id).toLowerCase());
}

// --- слияние и выбор ----------------------------------------------------------------

/** Тождество задания — что оно делает; у цепочки ScheduleWakeup — одно на агента. */
export function jobKey(job) {
  if (String(job?.DueAt ?? "")) return "отложенное-пробуждение";
  return `${String(job?.Cron ?? "")}||${String(job?.Prompt ?? "")}`;
}

/**
 * Найденное в приращении + сохранённое: снятия касаются и
 * сохранённого, отметка о запуске живёт по сути задания, истёкшее и выполненное разовое
 * уходят, копии одного задания схлопываются в самое свежее с самым поздним запуском.
 */
export function mergeDurableSchedule(stored, found, now, { expireDays = EXPIRE_DAYS, deletes = [], origins = new Map() } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const combined = new Map();
  for (const job of stored ?? []) if (job?.Id) combined.set(String(job.Id), job);

  for (const victim of deletes ?? []) {
    if (!victim) continue;
    if (victim === WAKEUP_STOP_MARK) {
      for (const [key, job] of combined) if (String(job.DueAt ?? "")) combined.delete(key);
      continue;
    }
    for (const [key, job] of combined) if (mentions(job.ResultText, victim)) combined.delete(key);
  }

  const lastRuns = new Map();
  for (const job of [...(stored ?? []), ...(found ?? [])]) {
    const key = jobKey(job);
    const run = String(job.LastRunAt ?? "");
    if (run > (lastRuns.get(key) ?? "")) lastRuns.set(key, run);
  }
  for (const job of found ?? []) combined.set(String(job.Id), job);

  const merged = [];
  for (const job of combined.values()) {
    const lastRun = lastRuns.get(jobKey(job)) ?? "";
    const until = expiresAt(job, expireDays);
    if (until !== null && until <= nowMs) continue;
    // Разовое после срабатывания больше не наше дело.
    if (!job.Recurring && lastRun) continue;
    // Пометка хука PreToolUse (schedule-origin.mjs) — по номеру вызова, и сохранённому заданию
    // тоже: пробуждение могло попасть в копию раньше, чем хук записал пометку.
    const origin = origins.has(String(job.Id)) ? origins.get(String(job.Id)) : job.Origin;
    merged.push({ ...normalizeJob({ ...job, Origin: origin }), LastRunAt: lastRun });
  }

  const groups = new Map();
  for (const job of merged) {
    const key = jobKey(job);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(job);
  }
  const unique = [];
  for (const group of groups.values()) {
    const sorted = [...group].sort((a, b) => (a.CreatedAt < b.CreatedAt ? -1 : a.CreatedAt > b.CreatedAt ? 1 : 0));
    const winner = sorted.at(-1);
    for (const job of sorted) if (job.LastRunAt > winner.LastRunAt) winner.LastRunAt = job.LastRunAt;
    // Пометка — самой свежей копии, даже пустая: задание, пересозданное по просьбе владельца
    // вне окна чужих сообщений, пометку снимает.
    unique.push(winner);
  }
  return unique;
}

/**
 * Отметка о срабатывании — по сути задания; граница разбора остаётся прежней. → лежит ли она на диске.
 * Копии нет или она испорчена (отложена, onCorrupt(путь)) — отмечать негде: false, и отметку помнит
 * вызывающий. Пустая копия вместо неё вернула бы задание из транскрипта неотмеченным, и оно
 * выполнилось бы второй раз. Повтор — после обхода, который заведёт копию заново.
 */
export function markJobRun(stateDir, key, now, { id = "", onCorrupt = () => {} } = {}) {
  const store = loadStore(stateDir, { repair: true, onCorrupt });
  if (!store.exists) return false;
  const before = storeText(store.jobs, store.scanOffset);
  const at = isoRoundTrip(now instanceof Date ? now.getTime() : Number(now));
  // id — только это задание: у всех отложенных пробуждений ключ один, и поздняя отметка
  // иначе легла бы и на следующее звено цепочки, поставленное уже после отправки.
  for (const job of store.jobs) if (jobKey(job) === key && (!id || job.Id === id)) job.LastRunAt = at;
  return saveStore(stateDir, { ...store, before }, store.jobs, store.scanOffset);
}

/** От какого момента искать следующий срок. */
const jobAfterMoment = (job) => String(job.LastRunAt || "") || String(job.CreatedAt || "");

/** Заведённое после старта текущего процесса агент выполнит сам. processStart — мс или null. */
export function handledInSession(job, processStart) {
  if (processStart === null || processStart === undefined) return false;
  const created = job.CreatedAt ? time(job.CreatedAt) : null;
  return created !== null && created >= processStart;
}

function wakeupDue(job, now) {
  const due = job.DueAt ? time(job.DueAt) : null;
  return due !== null && due <= now;
}

/**
 * Вердикты по cron-заданиям: [{ id, nextRun, due, error }]. Ошибка одного задания не
 * роняет остальные: кривое выражение у одного агента не останавливает расписание флоту.
 */
export function dueVerdicts(jobs, { now = Date.now(), timeZone = localTimeZone() } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  return (jobs ?? []).map((job) => {
    const id = String(job?.id ?? "");
    const after = job?.after ? new Date(job.after) : null;
    if (!after || Number.isNaN(after.getTime())) return { id, due: false, error: "не задан момент отсчёта" };
    try {
      const next = nextRun(String(job.cron ?? ""), timeZone, after);
      return { id, nextRun: next.toISOString(), due: next.getTime() <= nowMs };
    } catch (error) {
      return { id, due: false, error: String(error?.message ?? error) };
    }
  });
}

/**
 * Что служба берётся выполнить сама. dueMap — id -> вердикт;
 * cron-задание без вердикта или с ошибкой не выполняется: молчание про кривое выражение
 * хуже несработавшего задания.
 */
export function selectFirableJobs(jobs, dueMap, processStart, now) {
  return (jobs ?? []).filter((job) => {
    if (job.DueAt) { if (!wakeupDue(job, now)) return false; } else if (!dueMap?.get?.(job.Id)?.due) return false;
    return !handledInSession(job, processStart);
  });
}

/**
 * Обход одного агента: дочитать транскрипт, слить с сохранённым, записать изменившееся. Возвращает
 * задания или null, если транскрипт неизвестен (незнание — не «заданий нет»). save: false —
 * только посмотреть: файл не трогается.
 */
export function refreshAgentSchedule(stateDir, transcriptPath, now, { onSaved = () => {}, onCorrupt = () => {}, save = true, timeZone } = {}) {
  const store = loadStore(stateDir, { repair: save, onCorrupt });
  const before = storeText(store.jobs, store.scanOffset);
  const runs = store.exists || store.unreadable ? null : new Map();
  const found = readTranscriptCronJobs(transcriptPath, store.scanOffset, { runs });
  if (!found.known) return null;
  const origins = scheduleOriginMap(stateDir);
  const fresh = runs?.size ? withoutDone(found.jobs, runs, { origins, timeZone }) : found.jobs;
  const jobs = mergeDurableSchedule(store.jobs, fresh, now, { deletes: found.deletes, origins });
  // Не сохранилось — задания этого обхода в памяти, следующий перечитает то же приращение;
  // о сбое говорит вызывающий (onSaved(false)): копия на диске стареет.
  // Копию не прочитать — задания этого обхода в памяти, а файл не трогаем: запись поверх
  // занятого стёрла бы его отметки о запуске.
  // Ничего не изменилось (обход раз в минуту, агент ничего не заводил) — на диске уже нужное.
  if (save) onSaved(saveStore(stateDir, { ...store, before }, jobs, found.offset));
  return jobs;
}

/** Номер общей сессии агента (<stateDir>/session.id) или null. */
export function sharedSessionId(stateDir) {
  try {
    const id = stripBom(readFileSync(join(stateDir, "session.id"), "utf8")).trim();
    return isSessionId(id) ? id : null;
  } catch { return null; } // файла ещё нет — и сессии нет
}

/**
 * Транскрипт общей сессии агента: <stateDir>/session.id -> projects/<папка>/<id>.jsonl, как
 * Get-AgentTranscriptPath панели Windows. Нет сессии или файла — null. Файл сменился на копию в папке нового
 * места — копия начинается с тех же байтов, и место чтения (scanOffset) остаётся верным.
 */
export function sharedTranscriptPath(stateDir, projectsRoot) {
  const sessionId = sharedSessionId(stateDir);
  return sessionId && findTranscript(projectsRoot, sessionId);
}

// --- обход для супервизора Windows --------------------------------------------------------

/**
 * Один обход расписаний (команда sweep для Invoke-ScheduleSweep супервизора Windows): по
 * каждому агенту дочитать транскрипт, слить с копией на диске, записать её и отобрать
 * подошедшие задания. Доставка — у вызывающего.
 *   agents — [{ dir, transcript, processStart, startUnknown }]: processStart — момент старта
 *            живого процесса claude (ISO) или null — агент не запущен; startUnknown — живой,
 *            но время старта не прочитать;
 *   ответ  — [{ dir, known, saved, firable, errors, error? }]: known — транскрипт прочитан
 *            (иначе копия не тронута: незнание — не «заданий нет»), saved — копия на диске
 *            нужная, corrupt — куда отложена испорченная копия (если была),
 *            firable — [{ id, key, text, recurring, dueAt, expiresAt }] к доставке (key — тождество для
 *            отметки mark, text — что набрать в консоль, expiresAt — докуда ждать подъёма агента), errors — [{ id, error }] cron,
 *            который не разобрался; error — обход этого агента упал.
 * save: false — только посмотреть, что подошло: копии на диске не трогаются.
 */
export function sweepSchedules(agents, { now = Date.now(), timeZone, save = true } = {}) {
  const at = now instanceof Date ? now.getTime() : Number(now);
  const answers = [];
  const work = [];
  const requests = [];
  for (const agent of agents ?? []) {
    const dir = String(agent?.dir ?? "");
    if (!dir) continue;
    const answer = { dir, known: false, saved: false, firable: [], errors: [] };
    answers.push(answer);
    let jobs;
    try {
      jobs = refreshAgentSchedule(dir, String(agent.transcript ?? ""), at, { save, timeZone, onSaved: (saved) => { answer.saved = saved; }, onCorrupt: (aside) => { answer.corrupt = aside; } });
    } catch (error) {
      answer.error = String(error?.message ?? error);
      continue;
    }
    answer.known = jobs !== null;
    // Живой, но неизвестно с какого момента: выдать задание нельзя — агент мог уже держать его
    // в памяти, и оно сработало бы дважды. Копия обновлена; ждём следующего обхода.
    if (!jobs?.length || agent.startUnknown) continue;
    work.push({ answer, jobs, start: agent.processStart ? time(agent.processStart) : null });
    for (const job of jobs) if (!job.DueAt) requests.push({ id: `${dir}|${job.Id}`, cron: job.Cron, after: jobAfterMoment(job) });
  }
  const verdicts = new Map(dueVerdicts(requests, { now: at, ...(timeZone ? { timeZone } : {}) }).map((v) => [v.id, v]));
  for (const { answer, jobs, start } of work) {
    const perJob = new Map(jobs.map((job) => [job.Id, verdicts.get(`${answer.dir}|${job.Id}`)]).filter(([, v]) => v));
    for (const [id, verdict] of perJob) if (verdict.error) answer.errors.push({ id, error: verdict.error });
    answer.firable = selectFirableJobs(jobs, perJob, start, at)
      .map((job) => ({ id: job.Id, key: jobKey(job), text: jobPrompt(job), recurring: job.Recurring, dueAt: job.DueAt, expiresAt: expiresAt(job) === null ? "" : new Date(expiresAt(job)).toISOString() }));
  }
  return answers;
}

// --- исполнение в службе ----------------------------------------------------------------

// Числа — console-core/supervisor-policy.json (schedule), их же читает супервизор Windows.
export const SWEEP_MS = SUPERVISOR_POLICY.schedule.sweepSeconds * 1000; // как часто пересматривать расписания
export const GIVE_UP_MS = SUPERVISOR_POLICY.schedule.giveUpMinutes * 60_000; // сколько пытаться набрать одно задание живому агенту
export const RELAUNCH_MS = SUPERVISOR_POLICY.schedule.relaunchSeconds * 1000; // выдержка между попытками поднять агента
// Экран claude в первую минуту ещё не готов принять текст (как у будильника лаунчера).
export const CONSOLE_READY_MS = SUPERVISOR_POLICY.schedule.consoleReadySeconds * 1000;

/**
 * Исполнитель для службы Linux и macOS. У супервизора Windows доставка своя
 * (Invoke-ScheduleDelivery), а решения — те же, командой sweep (sweepSchedules).
 *   transcriptOf(agent) — путь транскрипта общей сессии или null;
 *   processStart(row)   — когда поднят текущий процесс claude (мс) или null.
 * Строка (row) — строка присмотра службы: { agent, pid, state }.
 */
export function createDurableSchedule({ now = Date.now, log = () => {}, notify = () => {}, transcriptOf, processStart, timeZone } = {}) {
  const pending = new Map(); // «каталог|задание» -> { stateDir, agentKey, job, since, launchedAt, startFailed, said, typeFailures, typeRetryAt }
  // Набрано в консоль, но отметка о выполнении не записалась: задание помнится отправленным
  // (обход не поставит его снова), запись отметки повторяет обход (Repair-ScheduleRunMarks).
  const unmarked = new Map(); // «каталог|задание» -> { stateDir, key, id, at }; id — только у отложенного пробуждения
  // Сбой записи — в журнал один раз на тему (как Write-SupervisorProblem), тексты — те же ключи.
  const problems = createProblemLog(log);
  const logText = translator("ru");
  const corruptLog = (bot) => (aside) => log(logText("ps.log.schedule_store_corrupt", { bot, path: aside }));
  let nextSweep = 0;

  /** Несохранённые отметки агента после обхода, когда копия расписания записана: повтор записи,
   *  а в заданиях этого обхода отметка ставится в памяти в любом случае — срок считается от
   *  неё, и задание не уходит второй раз, пока диск не пишет. Задания больше нет — помнить нечего. */
  function applyRunMarks({ stateDir, name }, jobs) {
    for (const [key, mark] of unmarked) {
      if (mark.stateDir !== stateDir) continue;
      const own = jobs.filter((job) => jobKey(job) === mark.key && (!mark.id || job.Id === mark.id));
      const at = isoRoundTrip(mark.at);
      for (const job of own) if (!job.LastRunAt || job.LastRunAt < at) job.LastRunAt = at;
      if (own.length && !markJobRun(stateDir, mark.key, mark.at, { id: mark.id, onCorrupt: corruptLog(name) })) continue;
      unmarked.delete(key);
      problems.clear(`schedule-run:${key}`);
    }
  }

  /** Обход раз в минуту: какие задания подошли к сроку. */
  function sweep(rows, { force = false } = {}) {
    const at = now();
    if (!force && at < nextSweep) return;
    nextSweep = at + SWEEP_MS;
    const agents = [];
    const requests = [];
    for (const row of rows) {
      const { agent } = row;
      // Только общий режим: как и на Windows, у агента «сессия на чат» общего
      // транскрипта нет (session.id отложен), и копию снимать не с чего.
      if (knownEngine(agent.kind)?.harness !== "claude" || !agent.shared || !agent.enabled || agent.unsupported || !agent.stateDir) continue;
      let jobs;
      const topic = `schedule-store:${agent.stateDir}`;
      const onSaved = (saved) => {
        if (saved) problems.clear(topic);
        else problems.report(topic, "ps.log.schedule_store_failed", logText("ps.log.schedule_store_failed", { bot: agent.name, path: storePath(agent.stateDir) }));
      };
      const onCorrupt = corruptLog(agent.name);
      try { jobs = refreshAgentSchedule(agent.stateDir, transcriptOf(agent), at, { onSaved, onCorrupt, timeZone }); } catch (error) { log(`${agent.key}: расписание не прочитано: ${error.message}`); continue; }
      if (jobs && unmarked.size) applyRunMarks(agent, jobs);
      if (!jobs?.length) continue;
      let start = null;
      if (row.pid) {
        start = processStart(row);
        // Живой, но неизвестно с какого момента: выдать задание нельзя — агент мог уже
        // держать его в памяти, и оно сработало бы дважды. Ждём следующего обхода.
        if (start === null || start === undefined) continue;
      }
      agents.push({ row, jobs, start });
      for (const job of jobs) if (!job.DueAt) requests.push({ id: `${agent.stateDir}|${job.Id}`, cron: job.Cron, after: jobAfterMoment(job) });
    }
    const verdicts = new Map(dueVerdicts(requests, { now: at, ...(timeZone ? { timeZone } : {}) }).map((v) => [v.id, v]));
    for (const { row, jobs, start } of agents) {
      const dir = row.agent.stateDir;
      const perJob = new Map(jobs.map((job) => [job.Id, verdicts.get(`${dir}|${job.Id}`)]).filter(([, v]) => v));
      for (const [id, verdict] of perJob) if (verdict.error) log(`${row.agent.key}: задание ${id} не разобрано: ${verdict.error}`);
      for (const job of selectFirableJobs(jobs, perJob, start, at)) {
        const key = `${dir}|${job.Id}`;
        // Разовое, уже отправленное (отметка в памяти, на диск не легла) — второй раз не шлём.
        if (pending.has(key) || (!job.Recurring && job.LastRunAt)) continue;
        pending.set(key, { stateDir: dir, agentKey: row.agent.key, job, since: at, launchedAt: null, startFailed: false, said: "", typeFailures: 0, typeRetryAt: -Infinity });
        notify("ps.notice.schedule.due", { bot: row.agent.name });
      }
    }
  }

  /**
   * Доставка: спящего поднять (start — как кнопкой «Запустить»), живому простаивающему
   * набрать текст задания в консоль (type), занятого не трогать. 15 минут не вышло — сдаться
   * вслух. Лежащего ждёт, сколько бы ни шли попытки правил перезапуска или пауза, — срок считается с его
   * подъёма, предел — конец хранения задания (expiresAt). Возвращает обещание начатых подъёмов (службе ждать его не обязательно).
   */
  function deliver(rows, { start, type }) {
    const at = now();
    const launches = [];
    for (const [key, item] of pending) {
      const row = rows.find((r) => r.agent.key === item.agentKey);
      if (!row) { pending.delete(key); continue; }
      const bot = row.agent.name;
      // Попытки подъёма идут часами: одна и та же причина — в журнал один раз.
      const explain = (text) => { if (item.said !== text) log(`${row.agent.key}: ${text}`); item.said = text; };
      if (!row.pid) {
        item.since = at;
        if (at >= (expiresAt(item.job) ?? Infinity)) {
          pending.delete(key);
          notify("ps.notice.schedule.expired", { bot });
          log(`${row.agent.key}: задание по расписанию истекло, а агент так и не поднялся`);
          continue;
        }
      }
      if (at - item.since >= GIVE_UP_MS) {
        pending.delete(key);
        notify("ps.notice.schedule.gave_up", { bot, minutes: GIVE_UP_MS / 60_000 });
        log(`${row.agent.key}: задание по расписанию не доставлено за ${GIVE_UP_MS / 60_000} мин`);
        continue;
      }
      if (!row.pid) {
        if (item.launchedAt !== null && at - item.launchedAt < RELAUNCH_MS) continue;
        // Попытка отмечается и при отказе: иначе её повторял бы каждый тик.
        item.launchedAt = at;
        launches.push(Promise.resolve().then(() => start(row.agent)).then((result) => {
          // started: false — поднимает не этот вызов (правила перезапуска, пауза): о подъёме не говорим.
          if (result?.started === false) { explain(`подошло задание по расписанию: ${result.message}`); return; }
          if (result?.ok !== false) { notify("ps.notice.schedule.starting", { bot }); return; }
          if (!item.startFailed) {
            item.startFailed = true;
            notify("ps.notice.schedule.start_failed", { bot, reason: result.message });
          }
          explain(`не поднят к заданию по расписанию: ${result.message}`);
        }, (error) => {
          if (!item.startFailed) {
            item.startFailed = true;
            // Ошибка ключом словаря — вложенной фразой: строку переведёт страница на своём языке.
            notify("ps.notice.schedule.start_failed", { bot, reason: error?.key ? { key: error.key, params: error.params ?? {}, text: String(error.message ?? "") } : String(error?.message ?? error) });
          }
          explain(`не поднят к заданию по расписанию: ${error.message}`);
        }));
        continue;
      }
      // Занятому задание не суём; только что поднятому — дать экрану claude подняться.
      if (!takesInput(row)) continue;
      const since = processStart(row);
      if (since === null || since === undefined || at - since < CONSOLE_READY_MS) continue;
      // Не набралось — повтор с растущей паузой (console-retry.mjs), в журнал — один раз на
      // задание, как у супервизора Windows (Start-TrackedConsoleInput).
      if (at < item.typeRetryAt) continue;
      try {
        type(row.agent, jobPrompt(item.job));
      } catch (error) {
        item.typeFailures++;
        item.typeRetryAt = at + consoleRetryDelayMs(item.typeFailures);
        if (item.typeFailures === 1) log(`${row.agent.key}: задание по расписанию не набрано в консоль: ${error.message}; повтор с растущей паузой`);
        continue; // повторим после паузы, пока не истекут 15 минут
      }
      if (!markJobRun(item.stateDir, jobKey(item.job), at, { onCorrupt: corruptLog(bot) })) {
        unmarked.set(key, { stateDir: item.stateDir, key: jobKey(item.job), id: item.job.DueAt ? item.job.Id : "", at });
        problems.report(`schedule-run:${key}`, "ps.log.schedule_run_failed", logText("ps.log.schedule_run_failed", { bot, path: storePath(item.stateDir) }));
      }
      pending.delete(key);
      notify("ps.notice.schedule.sent", { bot });
      log(`${row.agent.key}: задание по расписанию доставлено вводом в консоль`);
    }
    return Promise.allSettled(launches);
  }

  return { sweep, deliver, get pending() { return pending.size; }, get unmarked() { return unmarked.size; } };
}

// --- команда для супервизора Windows -------------------------------------------------------
//
// Вход и ответ — файлами UTF-8: в Windows PowerShell 5.1 текст конвейера проходит через
// кодировку консоли, и кириллица в задании превратилась бы в мусор.
//   sweep — вход { now?, timeZone?, agents }, ответ { ok, agents } (sweepSchedules);
//   mark  — вход { dir, key, at, id? }, ответ { ok, saved, corrupt? } (markJobRun; corrupt — куда отложена
//           испорченная копия).
// Сбой — { ok: false, error } и код выхода 1: вызывающий выбирает безопасную сторону.

function momentOf(text) {
  if (!text) return Date.now();
  const ms = time(text);
  if (ms === null) throw new Error(`неразбираемый момент: ${text}`);
  return ms;
}

export function runScheduleCommand(command, input) {
  if (command === "sweep") {
    const agents = Array.isArray(input?.agents) ? input.agents : [];
    return { ok: true, agents: sweepSchedules(agents, { now: momentOf(input?.now), timeZone: input?.timeZone || undefined }) };
  }
  if (command === "mark") {
    const answer = { ok: true };
    answer.saved = markJobRun(String(input?.dir ?? ""), String(input?.key ?? ""), momentOf(input?.at), { id: String(input?.id ?? ""), onCorrupt: (aside) => { answer.corrupt = aside; } });
    return answer;
  }
  throw new Error("usage: node console-core/durable-schedule.mjs sweep|mark --input <file> [--json-out <file>]");
}

if (isMain(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const arg = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : null; };
  const out = arg("--json-out");
  const emit = (value) => {
    const text = `${JSON.stringify(value)}\n`;
    if (out) writeFileAtomic(out, text); else process.stdout.write(text);
  };
  try {
    if (!arg("--input")) throw new Error("usage: node console-core/durable-schedule.mjs sweep|mark --input <file> [--json-out <file>]");
    emit(runScheduleCommand(command, readJsonRequired(arg("--input"))));
  } catch (error) {
    emit({ ok: false, error: String(error?.message ?? error) });
    process.exitCode = 1;
  }
}
