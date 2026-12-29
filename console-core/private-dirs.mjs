// Каталоги состояния — только для своего пользователя (Linux и macOS).
//
// В них лежат токены ботов, списки доступа, секрет веб-панели и переписка. На
// Windows их закрывает профиль пользователя, а на Linux домашняя папка часто
// открыта на чтение всем (0755), и файлы создаются 0644: любой пользователь
// машины прочёл бы токены, а с секретом панели — управлял бы агентами.
//
// Граница — права 0700 на КОРНЯХ: под таким корнем недоступен любой файл, с какими
// бы правами его ни создали мы, плагин или CLI. Второй слой — 0600 у
// writeFileAtomic (fsutil.mjs). umask процесса намеренно не меняем: его
// унаследовали бы Claude и Codex, и закрытыми стали бы файлы проектов владельца.
//
// Каждая точка входа, которая пишет состояние, зовёт securePrivateRoots() ПЕРВЫМ
// делом (список держит tests/test-private-dirs.mjs). Не удалось закрыть — ошибка и
// отказ от запуска, а не работа с открытыми токенами.

import { chmodSync, mkdirSync, statSync } from "node:fs";

import { TextError } from "./i18n.mjs";
import { agentRoots, consoleHome, secretaryRoot } from "./paths.mjs";
import { hasPosixModes } from "./platform/files.mjs";

const OTHERS = 0o077;
const REAL_FS = { chmodSync, mkdirSync, statSync };

export function privateRoots(env = process.env) {
  return [...new Set([consoleHome(env), ...agentRoots(env).map((r) => r.root), secretaryRoot(env)])];
}

/** Создать каталог (если нет), закрыть от остальных и убедиться, что закрылся. */
export function securePrivateDir(dir, { platform = process.platform, uid = process.getuid?.(), fs = REAL_FS } = {}) {
  if (!hasPosixModes(platform)) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const before = fs.statSync(dir);
  // Чужой каталог закрыть нельзя, а его владелец может вернуть себе доступ.
  if (before.uid !== uid) throw new TextError("files.error.foreign_owner", { path: dir });
  if ((before.mode & OTHERS) === 0) return;
  fs.chmodSync(dir, 0o700);
  // Некоторые файловые системы (exFAT, сетевые) принимают chmod и не меняют права.
  if ((fs.statSync(dir).mode & OTHERS) !== 0) throw new TextError("files.error.not_private", { path: dir });
}

/** extra — каталог состояния, который может лежать вне корней (старые агенты). */
export function securePrivateRoots(env = process.env, extra = [], options = {}) {
  for (const dir of new Set([...privateRoots(env), ...extra])) securePrivateDir(dir, options);
}
