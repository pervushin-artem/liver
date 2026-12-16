// Программы, которые Liver приносит с собой (установочный файл, tools/build-package.mjs):
// <app>/runtime/node, git, bun, на Linux и macOS ещё tmux и запускалки в runtime/bin. Папки
// runtime нет (Liver поставлен из репозитория) — всё берётся из системы.
//
// Node — свой первым: панель проверена с ним. Остальное — последним: у человека, который
// уже пользуется git или bun, работают его собственные, с его настройками.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export const RUNTIME_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "runtime");

/** Свой Node этой установки или null. */
export function bundledNode({ root = RUNTIME_DIR, platform = process.platform, exists = existsSync } = {}) {
  const file = platform === "win32" ? win32.join(root, "node", "node.exe") : posix.join(root, "node", "bin", "node");
  return exists(file) ? file : null;
}

/** PATH со своими программами. Повторный вызов ничего не добавляет. */
export function bundledPath(path = "", { root = RUNTIME_DIR, platform = process.platform, home = homedir(), exists = existsSync } = {}) {
  const win = platform === "win32";
  const p = win ? win32 : posix;
  const sep = win ? ";" : ":";
  const first = [];
  // Сюда ставит себя Claude Code; панель, открытая до его установки, в своём PATH этого не видит.
  const last = [p.join(home, ".local", "bin")];
  const node = bundledNode({ root, platform, exists });
  if (node) {
    first.push(p.dirname(node));
    const own = win ? [p.join(root, "git", "cmd"), p.join(root, "bun")] : [p.join(root, "bin")];
    // На Mac без инструментов разработчика /usr/bin/git — заглушка: вместо работы она
    // открывает окно «установить инструменты».
    const stubGit = platform === "darwin" && !exists("/Library/Developer/CommandLineTools/usr/bin/git") && !exists("/var/db/xcode_select_link");
    (stubGit ? first : last).push(...own);
  }
  // Программа, открытая значком на Mac, не видит программ Homebrew (python с faster-whisper,
  // ffmpeg) — и в установке из репозитория тоже (16.12.2026, аудит систем). Раньше их перед
  // системными: /usr/bin/python3 от Apple без faster-whisper, а без инструментов разработчика —
  // заглушка, которая на каждое голосовое открывает окно установки.
  if (platform === "darwin") first.push(...["/opt/homebrew/bin", "/usr/local/bin"].filter((dir) => !path.split(sep).includes(dir)));
  const fold = (dir) => (win ? dir.toLowerCase() : dir).replace(/[\\/]+$/, "");
  const now = path.split(sep).filter(Boolean);
  const have = new Set(now.map(fold));
  const add = (dirs) => dirs.filter((dir) => !have.has(fold(dir)) && exists(dir));
  return [...add(first), ...now, ...add(last)].join(sep);
}

process.env.PATH = bundledPath(process.env.PATH);
