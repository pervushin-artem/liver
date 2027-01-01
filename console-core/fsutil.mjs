// Атомарная запись файла: временный файл рядом + переименование.
//
// Читатели (Telegram-плагин, панель, лаунчер) перечитывают эти файлы в любой
// момент. Полузаписанный access.json плагин сочтёт испорченным и ОТЛОЖИТ в
// сторону (access.json.corrupt-…), то есть агент молча потеряет весь список
// допущенных. Поэтому файл на месте всегда либо старый целиком, либо новый.
//
// Кодировка — UTF-8 БЕЗ метки порядка байт: JSON.parse в плагине падает на BOM,
// а разбор .env видит его частью имени первой переменной.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

import { isTransientFsRefusal } from "./platform/files.mjs";

export function writeFileAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  // 0600: здесь токены, списки доступа и секрет панели. На Windows права задаёт
  // профиль пользователя, режим там не действует (каталоги — private-dirs.mjs).
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  try { renameRetrying(tmp, path); } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

// Файл, открытый чужим процессом, на Windows изредка не даётся долю секунды (EPERM/EBUSY/
// EACCES): антивирус или читатель держат его. Такие сбои повторяются с растущей паузой, прочие —
// сразу исключение. Повтор одинаков на всех системах: на Linux и macOS те же коды — нехватка
// прав, и лишние доли секунды перед тем же исключением ничего не меняют.
const TRANSIENT_CODES = ["EPERM", "EBUSY", "EACCES"];
/** Сбой «файл сейчас занят» (повторить позже), а не «нет файла» или «испорчен» — и под понятной
 *  человеку ошибкой, причина которой (cause) такой сбой. */
export const isTransientFsError = (error) => TRANSIENT_CODES.includes(error?.code ?? error?.cause?.code);
/**
 * fn() с повтором на «занято» (isTransientFsError): attempts попыток, пауза stepMs × номер
 * попытки. budgetMs — предел на всё вместе: для fn, которая и сама повторяет свои шаги.
 */
export function retryTransient(fn, { attempts, stepMs, budgetMs = Infinity }) {
  const until = Date.now() + budgetMs;
  for (let attempt = 1; ; attempt++) {
    try { return fn(); } catch (error) {
      if (!isTransientFsError(error) || attempt >= attempts || Date.now() >= until) throw error;
      // Синхронная пауза без холостого цикла: функции синхронные намеренно.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stepMs * attempt);
    }
  }
}

/** То же, не останавливая процесс: fn() с повтором на «занято», до ~10 с (антивирус держит свежий файл). */
export async function retryBusy(fn, { attempts = 40, stepMs = 250 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); } catch (error) {
      if (!isTransientFsError(error) || attempt >= attempts) throw error;
      await new Promise((later) => { setTimeout(later, stepMs); });
    }
  }
}

// Переименование — до 10 попыток (пауз в сумме ~1,4 с): без него запись не состоится вовсе.
const renameRetrying = (from, to) => retryTransient(() => renameSync(from, to), { attempts: 10, stepMs: 30 });
// Чтение файла состояния — коротко (пауз в сумме ~60 мс): его читают на горячем пути (роутер
// перед каждой записью состояния чата), а не прочитанный файл и так не перезаписывается.
const readTextRetrying = (path) => retryTransient(() => readFileSync(path, "utf8"), { attempts: 3, stepMs: 20 });

/** Отказ создать файл-замок («wx») означает «занято», а не сбой. На Windows имя, которое
 *  другой процесс только что удалил, миг даёт EPERM/EBUSY/EACCES вместо EEXIST; на
 *  Linux и macOS те же коды — настоящая нехватка прав. Ждать — только со сроком. */
export function isLockContention(error, platform = process.platform) {
  return error?.code === "EEXIST" || isTransientFsRefusal(error, platform);
}

export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// Чтение JSON — четыре смысла, у каждого своё имя: что делать, если файла нет и если он
// испорчен. Метка порядка байт снимается везде (её пишет PowerShell 5.1). Свой readJson в
// модуле не заводится (tests/test-code-standard.mjs): выбирается смысл отсюда.
//   readJsonRequired  — нет файла или испорчен: исключение (каталоги, словари, входные данные);
//   readJsonOptional  — нет файла: null; не читается или испорчен: исключение;
//   readJsonOrDefault — нет, не читается или испорчен: fallback (отметки и пульсы, которые
//                       только читаются). Прочитанное так и переписанное поверх стирает
//                       испорченный файл молча: для такого — readJsonState;
//   readJsonState     — файл состояния: испорченный откладывается в сторону, null; занятый
//                       перечитывается коротко, потом исключение (не пустое поверх живого).

/** JSON, без которого нельзя: нет файла, не читается или испорчен — исключение. */
export function readJsonRequired(path) {
  return JSON.parse(stripBom(readFileSync(path, "utf8")));
}

/** Необязательный JSON: нет файла (ENOENT) — null; не читается или испорчен — исключение. */
export function readJsonOptional(path) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  return JSON.parse(stripBom(text));
}

/** JSON «если есть»: нет файла, не читается или испорчен — fallback (по умолчанию null). */
export function readJsonOrDefault(path, fallback = null) {
  try { return readJsonRequired(path); } catch { return fallback; }
}

/** Имя, под которое откладывается испорченный файл: <имя>.corrupt-<время UTC без двоеточий>.
 *  Двоеточий нет — на Windows они в имени файла запрещены. Имя уже занято (испорчен дважды за
 *  миллисекунду) — следующая: отложенный прежде не затирается. */
export function corruptAsidePath(path, now = new Date()) {
  for (let at = now.getTime(); ; at++) {
    const aside = `${path}.corrupt-${new Date(at).toISOString().replace(/[:.]/g, "-")}`;
    if (!existsSync(aside)) return aside;
  }
}

/**
 * Файл состояния JSON. Нет файла — null. Испорчен (не JSON или не прошёл valid) — он
 * откладывается в сторону (corruptAsidePath), onCorrupt({ path, aside, error }) сообщает об
 * этом один раз (после переноса файла на месте нет), и возвращается null: начать с чистого.
 * Сбой чтения (занят, нет прав) повторяется коротко (readTextRetrying), не прошёл — исключение,
 * как и неудачный перенос: пустое состояние поверх живого файла стёрло бы его при следующей
 * записи. Тот, кто зовёт, при исключении запись пропускает. Файл не теряется ни в одном случае.
 */
export function readJsonState(path, { onCorrupt = () => {}, valid = (value) => value !== null && typeof value === "object" && !Array.isArray(value), now = () => new Date() } = {}) {
  let text;
  try { text = readTextRetrying(path); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let value;
  let problem = null;
  try {
    value = JSON.parse(stripBom(text));
    if (!valid(value)) problem = new Error("unexpected shape");
  } catch (error) { problem = error; }
  if (!problem) return value;
  const aside = corruptAsidePath(path, now());
  renameRetrying(path, aside);
  onCorrupt({ path, aside, error: problem });
  return null;
}
