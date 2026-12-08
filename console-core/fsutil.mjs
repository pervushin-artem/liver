// Атомарная запись файла: временный файл рядом + переименование.
//
// Читатели (Telegram-плагин, панель, лаунчер) перечитывают эти файлы в любой
// момент. Полузаписанный access.json плагин сочтёт испорченным и ОТЛОЖИТ в
// сторону (access.json.corrupt-…), то есть агент молча потеряет весь список
// допущенных. Поэтому файл на месте всегда либо старый целиком, либо новый.
//
// Кодировка — UTF-8 БЕЗ метки порядка байт: JSON.parse в плагине падает на BOM,
// а разбор .env видит его частью имени первой переменной.

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

export function writeFileAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  // 0600: здесь токены, списки доступа и секрет панели. На Windows права задаёт
  // профиль пользователя, режим там не действует (каталоги — private-dirs.mjs).
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  // На Windows переименование поверх открытого чужим процессом файла изредка
  // отказывает (EPERM/EBUSY): антивирус или читатель держат его долю секунды.
  let lastError;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (error) {
      lastError = error;
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code)) break;
      // Синхронная пауза без холостого цикла: функция синхронная намеренно.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (attempt + 1));
    }
  }
  rmSync(tmp, { force: true });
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
