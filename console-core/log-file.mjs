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
//   linesFromEnd — чтение с конца, через границу частей: столько, сколько нужно тому, кто читает;
//   followLog    — дописанное с прошлого раза, через ротацию.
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

/** Запись: файл на миг держит антивирус или редактор — короткий повтор, а не потерянная строка. */
const APPEND_RETRY = { attempts: 4, stepMs: 10 };

const sizeOf = (file) => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const partOf = (file, n) => (n ? `${file}.${n}` : file);

function append(file, text, mode) {
  const write = () => retryTransient(() => appendFileSync(file, text, { encoding: "utf8", mode }), APPEND_RETRY);
  try { write(); } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    mkdirSync(dirname(file), { recursive: true }); // каталога ещё нет — только тогда
    write();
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
    if (dropped) try { append(file, dropped, mode); } catch { /* запись об ушедшей части не важнее самой строки: её пишем в любом случае */ }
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

const idOf = ({ dev, ino }) => `${dev}:${ino}`;

/** Целые строки открытой части с offset: { lines, next } — next за последней целой строкой. */
function readOn(fd, offset, size) {
  const bytes = Buffer.alloc(size - offset);
  let got = 0;
  while (got < bytes.length) {
    const n = readSync(fd, bytes, got, bytes.length - got, offset + got);
    if (!n) break; // файл обрезали, пока читали
    got += n;
  }
  const end = bytes.lastIndexOf(10, got - 1) + 1;
  return { lines: got ? bytes.toString("utf8", 0, end).split("\n").filter(Boolean) : [], next: offset + (got ? end : 0) };
}

/**
 * Следить за журналом: вызов ответа — строки, дописанные с прошлого вызова (с создания — для
 * первого), по порядку. Журнал ушёл в .1 — сначала остаток прежней части, потом новая с начала: часть
 * узнаётся по самому файлу, а не по размеру. Недописанная последняя строка ждёт следующего вызова; у
 * ушедшей части её уже не допишут. Файл подменён или дописано больше maxBytes — с этого места.
 */
export function followLog(file, { maxBytes }) {
  const end = () => { const stat = statSync(file, { bigint: true, throwIfNoEntry: false }); return stat ? { id: idOf(stat), offset: Number(stat.size) } : { id: null, offset: 0 }; };
  let at = end();
  return () => {
    const fds = [];
    const look = (path) => {
      let fd;
      try { fd = retryTransient(() => openSync(path, "r"), { attempts: 3, stepMs: 20 }); } catch (error) { if (error?.code === "ENOENT") return null; throw error; }
      fds.push(fd);
      const stat = fstatSync(fd, { bigint: true });
      return { fd, id: idOf(stat), size: Number(stat.size) };
    };
    try {
      const now = look(file);
      const same = now?.id === at.id || at.id === null;
      const old = same ? null : look(partOf(file, 1));
      const moved = old?.id === at.id;
      const from = moved ? 0 : at.offset;
      const size = now?.size ?? 0;
      if (!(same || moved) || size < from || (moved && old.size < at.offset) || size - from + (moved ? old.size - at.offset : 0) > maxBytes) {
        at = { id: now?.id ?? null, offset: size };
        return [];
      }
      const rest = moved ? readOn(old.fd, at.offset, old.size) : { lines: [], next: 0 };
      // Новая часть ещё не начата: место — в прежней (или журнала всё ещё нет).
      const added = now ? readOn(now.fd, from, size) : { lines: [], next: rest.next };
      at = { id: now?.id ?? old?.id ?? null, offset: added.next };
      return [...rest.lines, ...added.lines];
    } finally { for (const fd of fds) closeSync(fd); }
  };
}
