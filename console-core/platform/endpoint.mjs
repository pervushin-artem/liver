// Адрес локального канала между процессами одной машины (docs/ПЕРЕНОС.md).
//
// Windows — именованный канал. Linux и macOS — Unix-сокет полным путём в закрытом
// каталоге (0700). Имя `\\.\pipe\…` там — обычный относительный путь: сервер создал бы
// файл в своей рабочей папке, а клиент с другой рабочей папкой его не нашёл бы.

import { createHash, randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { posix, resolve } from "node:path";

import { defaultRunDir } from "../../codex-bridge/posix-lease.mjs";
import { securePrivateDir } from "../private-dirs.mjs";

// sun_path: 104 байта на macOS, 108 на Linux, вместе с завершающим нулём.
const MAX_SOCKET_PATH = 103;

/** Новый адрес канала роутера чатов для каталога состояния. */
export const chatRouterEndpoint = (stateDir, options) => endpoint("chat-router", "chat", stateDir, options);
/** Новый адрес канала инструментов моста Codex (codex-bridge/panel-tools.mjs). */
export const codexToolsEndpoint = (stateDir, options) => endpoint("codex-tools", "tools", stateDir, options);

/**
 * Звать, только УЖЕ владея этим каталогом (lease роутера или моста): сокеты прошлых запусков
 * того же каталога удаляются, и живым среди них быть некому.
 */
function endpoint(pipeName, socketName, stateDir, { platform = process.platform, runDir, secureDir = securePrivateDir } = {}) {
  const nonce = randomBytes(6).toString("hex");
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  if (platform === "win32") {
    return `\\\\.\\pipe\\agent-console-${pipeName}-${digest(resolve(stateDir).toLowerCase()).slice(0, 24)}-${nonce}`;
  }
  // Регистр не меняется: «Агент» и «агент» на Linux — разные каталоги с разными
  // владельцами, и общее имя дало бы удалить чужой живой сокет.
  const dir = runDir ?? defaultRunDir();
  const prefix = `${socketName}-${digest(resolve(stateDir)).slice(0, 16)}-`;
  const path = posix.join(dir, `${prefix}${nonce}`);
  const bytes = Buffer.byteLength(path);
  if (bytes > MAX_SOCKET_PATH) throw new Error(`слишком длинный путь сокета (${bytes} байт, предел ${MAX_SOCKET_PATH}): ${path}`);
  secureDir(dir);
  for (const name of readdirSync(dir)) if (name.startsWith(prefix)) rmSync(posix.join(dir, name), { force: true });
  return path;
}
