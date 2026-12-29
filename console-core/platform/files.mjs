// Файлы, права и секреты по системам (docs/ПЕРЕНОС.md, «Интерфейс платформы»). Только чистые
// функции: система — параметром, поэтому каждая проверяется на любой машине
// (tests/test-platform-files.mjs).

import { constants } from "node:fs";

/**
 * Права файлов — биты режима (chmod, 0o700): Linux и macOS. На Windows каталоги закрывает
 * профиль пользователя или DACL (icacls), а chmod там ничего не закрывает.
 */
export function hasPosixModes(platform = process.platform) {
  return platform !== "win32";
}

/**
 * Временный отказ файловой системы, а не нехватка прав: на Windows файл, который другой
 * процесс только что удалил или держит открытым, миг даёт EPERM/EBUSY/EACCES. На Linux и
 * macOS те же коды — настоящая нехватка прав.
 */
export function isTransientFsRefusal(error, platform = process.platform) {
  return platform === "win32" && ["EPERM", "EBUSY", "EACCES"].includes(error?.code);
}

/**
 * Флаги открытия чужого файла на чтение: на Linux и macOS — O_NONBLOCK, иначе подложенный
 * именованный канал (FIFO) повесил бы открытие. На Windows таких файлов нет.
 */
export function readOpenFlags(platform = process.platform) {
  return platform === "win32" ? "r" : constants.O_RDONLY | constants.O_NONBLOCK;
}

/**
 * Команда, которая снимает метку карантина macOS со скачанного (иначе Gatekeeper не даст
 * запустить программу): [программа, аргументы] или null — на этой системе меток нет.
 * recursive — со всей папки.
 */
export function quarantineClearCommand(path, { recursive = false, platform = process.platform } = {}) {
  if (platform !== "darwin") return null;
  return ["xattr", [recursive ? "-dr" : "-d", "com.apple.quarantine", path]];
}

/**
 * Секреты (токены ботов, ключи) шифрует для пользователя DPAPI — Windows. На Linux и macOS
 * секрет лежит открытым текстом в закрытой папке (0700, файл 0600).
 */
export function secretsViaDpapi(platform = process.platform) {
  return platform === "win32";
}
