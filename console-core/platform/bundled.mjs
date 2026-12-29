// Программы, которые Liver приносит с собой (установочный файл, tools/build-package.mjs):
// <app>/runtime/node, git, bun, ffmpeg (Windows — runtime/ffmpeg с ffprobe и библиотеками), на
// Linux и macOS tmux, ffmpeg, ffprobe и запускалки в runtime/bin. Папки runtime нет (Liver
// поставлен из репозитория) — всё берётся из системы.
//
// Node — свой первым: панель проверена с ним. Остальное — последним: у человека, который
// уже пользуется git, bun или ffmpeg, работают его собственные, с его настройками.
//
// Этот PATH получают все, кто запускает ffmpeg по имени: модуль ставится при импорте
// exec-search.mjs (панель, роутер, мост Codex), а лаунчеры, Claude Code с плагином Telegram и
// команда расшифровки наследуют окружение панели; консоли tmux — окружение своего сервера,
// которое тоже от панели.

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

/**
 * Свой git этой установки или null. Обновление и номер версии (console-core/git-exec.mjs) берут
 * его прямо, а не первый git в PATH: у человека бывает свой, со своими настройками.
 */
export function bundledGit({ app = null, root = null, platform = process.platform, exists = existsSync } = {}) {
  // app — папка копии Liver (её runtime рядом), root — сама папка runtime.
  root ??= app ? (platform === "win32" ? win32 : posix).join(app, "runtime") : RUNTIME_DIR;
  const file = platform === "win32" ? win32.join(root, "git", "cmd", "git.exe") : posix.join(root, "bin", "git");
  return exists(file) ? file : null;
}

/**
 * Свои программы в runtime/bin (Linux и macOS: запускалки и сами программы рядом). На Windows —
 * каждая в своей папке: runtime/git/cmd, runtime/bun, runtime/ffmpeg (с библиотеками).
 */
export function runtimeInBin(platform = process.platform) {
  return platform !== "win32";
}

/** Папка ffmpeg и ffprobe внутри runtime: "ffmpeg" на Windows, "bin" на Linux и macOS. */
export function ffmpegSubdir(platform = process.platform) {
  return runtimeInBin(platform) ? "bin" : "ffmpeg";
}

/** Сборка ffmpeg этой системы — с библиотеками .dll рядом (Windows); иначе программы цельные. */
export function ffmpegShipsDlls(platform = process.platform) {
  return platform === "win32";
}

/** Сборка ffmpeg этой системы выпущена под GPL 3 (martin-riedl.de, macOS); у Windows и Linux — LGPL (FFmpeg-Builds). */
export function ffmpegGplBuild(platform = process.platform) {
  return platform === "darwin";
}

/**
 * Один установщик на все процессоры системы: Windows (x64 и ARM; на ARM панель может идти на
 * x64-Node в эмуляции). У Linux и macOS — установщик на каждый процессор.
 */
export function oneInstallerForAllArches(platform = process.platform) {
  return platform === "win32";
}

/**
 * Переносимому git из установщика нужны PREFIX и свой список сертификатов (ssl/cacert.pem):
 * сборка Linux. Сборка macOS находит их сама.
 */
export function portableGitNeedsPrefix(platform = process.platform) {
  return platform === "linux";
}

const homebrew = (platform, path, sep) => (platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"].filter((dir) => !path.split(sep).includes(dir)) : []);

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
    const own = win ? [p.join(root, "git", "cmd"), p.join(root, "bun"), p.join(root, "ffmpeg")] : [p.join(root, "bin")];
    // На Mac без инструментов разработчика /usr/bin/git — заглушка: вместо работы она
    // открывает окно «установить инструменты».
    const stubGit = platform === "darwin" && !exists("/Library/Developer/CommandLineTools/usr/bin/git") && !exists("/var/db/xcode_select_link");
    // Homebrew — раньше своих: свой ffmpeg человека главнее принесённого и здесь.
    if (stubGit) first.push(...homebrew(platform, path, sep));
    (stubGit ? first : last).push(...own);
  }
  // Программа, открытая значком на Mac, не видит программ Homebrew (python с faster-whisper,
  // ffmpeg) — и в установке из репозитория тоже (16.12.2026, аудит систем). Раньше их перед
  // системными: /usr/bin/python3 от Apple без faster-whisper, а без инструментов разработчика —
  // заглушка, которая на каждое голосовое открывает окно установки.
  first.push(...homebrew(platform, path, sep).filter((dir) => !first.includes(dir)));
  const fold = (dir) => (win ? dir.toLowerCase() : dir).replace(/[\\/]+$/, "");
  const now = path.split(sep).filter(Boolean);
  const have = new Set(now.map(fold));
  const add = (dirs) => dirs.filter((dir) => !have.has(fold(dir)) && exists(dir));
  return [...add(first), ...now, ...add(last)].join(sep);
}

process.env.PATH = bundledPath(process.env.PATH);
