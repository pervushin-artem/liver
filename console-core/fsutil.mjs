// Атомарная запись файла: временный файл рядом + переименование.
//
// Читатели (Telegram-плагин, панель, лаунчер) перечитывают эти файлы в любой
// момент. Полузаписанный access.json плагин сочтёт испорченным и ОТЛОЖИТ в
// сторону (access.json.corrupt-…), то есть агент молча потеряет весь список
// допущенных. Поэтому файл на месте всегда либо старый целиком, либо новый.
//
// Кодировка — UTF-8 БЕЗ метки порядка байт: JSON.parse в плагине падает на BOM,
// а разбор .env видит его частью имени первой переменной.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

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

// На Windows переименование открытого чужим процессом файла изредка отказывает
// (EPERM/EBUSY): антивирус или читатель держат его долю секунды.
function renameRetrying(from, to) {
  let lastError;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code)) break;
      // Синхронная пауза без холостого цикла: функция синхронная намеренно.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (attempt + 1));
    }
  }
  throw lastError;
}

/** Отказ создать файл-замок («wx») означает «занято», а не сбой. На Windows имя, которое
 *  другой процесс только что удалил, миг даёт EPERM/EBUSY/EACCES вместо EEXIST; на
 *  Linux и macOS те же коды — настоящая нехватка прав. Ждать — только со сроком. */
export function isLockContention(error, platform = process.platform) {
  return error?.code === "EEXIST" || (platform === "win32" && ["EPERM", "EBUSY", "EACCES"].includes(error?.code));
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
//   readJsonState     — файл состояния: испорченный откладывается в сторону, null.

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
 *  Двоеточий нет — на Windows они в имени файла запрещены. */
export function corruptAsidePath(path, now = new Date()) {
  return `${path}.corrupt-${now.toISOString().replace(/[:.]/g, "-")}`;
}

/**
 * Файл состояния JSON. Нет файла — null. Испорчен (не JSON или не прошёл valid) — он
 * откладывается в сторону (corruptAsidePath), onCorrupt({ path, aside, error }) сообщает об
 * этом один раз (после переноса файла на месте нет), и возвращается null: начать с чистого.
 * Сбой чтения (занят, нет прав) и неудачный перенос — исключение: пустое состояние поверх
 * живого файла стёрло бы его при следующей записи. Файл не теряется ни в одном из случаев.
 */
export function readJsonState(path, { onCorrupt = () => {}, valid = (value) => value !== null && typeof value === "object" && !Array.isArray(value), now = () => new Date() } = {}) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch (error) {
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
