// Журналы панели: одна ротация на всех (docs/ЭТАЛОН-КОДА.md, п. 4). Журнал больше предела уходит в
// <файл>.1, прежний .1 — в .2 и так до keep; старшая часть пропадает. Поэтому на диске не больше
// (keep + 1) частей, сколько бы панель ни работала. То же правило у сценариев PowerShell —
// panel/log-file.ps1 (имена частей, предел и замок общие: одни журналы пишут и те, и другие).
//
//   appendLog   — журнал, который пишут открыл-дописал-закрыл: ротация переименованием, ни одна
//                 строка не теряется, даже если в этот миг пишет другой процесс;
//   trimHeldLog — журнал, который держит открытым чужой вывод (stdout службы и агентов на Linux и
//                 macOS): переименованный писался бы дальше под новым именем, поэтому копия в .1 и
//                 обрезка до нуля. Строка, дописанная между ними, теряется;
//   linesFromEnd — чтение с конца, через границу частей: столько, сколько нужно тому, кто читает.
//
// Ротирует один (замок <файл>.rotate.lock); остальные в этот миг дописывают в прежний файл. Файл
// держит открытым антивирус или редактор — запись идёт дальше, ротацию повторит следующая.

import { appendFileSync, closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, truncateSync } from "node:fs";
import { dirname } from "node:path";

import { tryFileLock } from "./file-lock.mjs";
import { retryTransient } from "./fsutil.mjs";

/** Предел обычного журнала (Limit-LogFile в panel/log-file.ps1 — такой же). */
export const LOG_MAX_BYTES = 1024 * 1024;
/** Ротация — миллисекунды; копия большого журнала на медленном диске — секунды. */
const ROTATE_STALE_MS = 60_000;
const CHUNK_BYTES = 64 * 1024;

const sizeOf = (file) => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const partOf = (file, n) => (n ? `${file}.${n}` : file);

function append(file, text, mode) {
  try { appendFileSync(file, text, { encoding: "utf8", mode }); } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    mkdirSync(dirname(file), { recursive: true }); // каталога ещё нет — только тогда
    appendFileSync(file, text, { encoding: "utf8", mode });
  }
}

/** rotate() под замком ротации журнала, если он всё ещё больше предела. → сделано ли. */
function underLock(file, maxBytes, rotate) {
  let release = null;
  try {
    release = tryFileLock(`${file}.rotate.lock`, { staleMs: ROTATE_STALE_MS });
    if (!release || sizeOf(file) <= maxBytes) return false;
    rotate();
    return true;
  } catch { return false; /* журнал или его часть держат открытыми: ротацию повторит следующая запись */ } finally {
    try { release?.(); } catch { /* замок снимут по возрасту: работа под ним сделана */ }
  }
}

/**
 * Дописать text (со своим переводом строки) в журнал. Больше maxBytes — сначала ротация: прежние
 * части — keep штук. onDrop(путь) — перед тем, как старшая часть пропадёт: что он вернёт, станет
 * первой записью после ротации. Исключение — только если не дописалось: журнал вспомогательный,
 * и что делать со сбоем, решает тот, кто пишет.
 */
export function appendLog(file, text, { maxBytes = LOG_MAX_BYTES, keep = 1, mode = 0o600, onDrop = null } = {}) {
  if (sizeOf(file) > maxBytes) {
    let dropped = "";
    underLock(file, maxBytes, () => {
      // Сдвигаются только части до первого свободного места: ротация, оборванная занятым файлом,
      // при повторе не сдвигает архив ещё раз и не теряет старшую часть зря.
      let free = 1;
      while (free < keep && existsSync(partOf(file, free))) free++;
      const note = onDrop && existsSync(partOf(file, free)) ? onDrop(partOf(file, free)) : "";
      for (let n = free; n > 0; n--) {
        renameSync(partOf(file, n - 1), partOf(file, n));
        if (n === free) dropped = note;
      }
    });
    if (dropped) append(file, dropped, mode);
  }
  append(file, text, mode);
}

/** Обрезать журнал, который держит открытым чужой вывод (O_APPEND). → обрезан ли. */
export function trimHeldLog(file, { maxBytes = LOG_MAX_BYTES } = {}) {
  return sizeOf(file) > maxBytes && underLock(file, maxBytes, () => {
    copyFileSync(file, partOf(file, 1));
    truncateSync(file, 0);
  });
}

/** Непустые строки открытого файла от последней к первой. */
function* linesBack(fd, size) {
  let pieces = []; // куски ещё не целой строки, от конца к началу
  const whole = () => { const text = Buffer.concat(pieces.reverse()).toString("utf8"); pieces = []; return text; };
  for (let end = size; end > 0;) {
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, end));
    end -= chunk.length;
    if (readSync(fd, chunk, 0, chunk.length, end) < chunk.length) return; // файл обрезали, пока читали
    let stop = chunk.length;
    while (stop > 0) {
      const at = chunk.lastIndexOf(10, stop - 1);
      pieces.push(chunk.subarray(at + 1, stop));
      if (at < 0) break;
      const text = whole();
      if (text) yield text;
      stop = at;
    }
  }
  const text = whole();
  if (text) yield text;
}

/**
 * Строки журнала от последней к первой: сам файл, затем keep прежних частей. Читается кусками по
 * мере надобности: остановился цикл — остальное не читается. Ротация посреди чтения не даёт
 * повторов: часть, которую уже прочитали под прежним именем, узнаётся и пропускается.
 */
export function* linesFromEnd(file, { keep = 1 } = {}) {
  const seen = new Set();
  for (let n = 0; n <= keep; n++) {
    let fd;
    try { fd = retryTransient(() => openSync(partOf(file, n), "r"), { attempts: 3, stepMs: 20 }); } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    try {
      const { dev, ino, size } = fstatSync(fd, { bigint: true });
      if (seen.has(`${dev}:${ino}`)) continue;
      seen.add(`${dev}:${ino}`);
      yield* linesBack(fd, Number(size));
    } finally { closeSync(fd); }
  }
}
