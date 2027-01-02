// Своя оболочка окна на диске и что ей нужно от системы (docs/АРХИТЕКТУРА.md, «Своя оболочка окна»).
// Доставляет и проверяет её console-core/window-shell.mjs; движок страниц Windows — webview2.mjs.

import { execFile } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { posix, resolve, win32 } from "node:path";
import { promisify } from "node:util";

import { runsExecutable } from "./desktop.mjs";
import "./exec-search.mjs"; // не искать программы в текущей папке

/** Имена программы окна на Windows: нынешнее — его показывает окно UAC — и то, что было у номеров до 0.1.2. */
export const WINDOWS_SHELL_NAMES = Object.freeze(["Liver.exe", "liver-shell.exe"]);

/** Программа окна в папке, куда распакован её архив (tools/build-shell.mjs). */
export function shellProgramIn(dir, platform = process.platform) {
  if (platform === "win32") return win32.join(dir, WINDOWS_SHELL_NAMES[0]);
  return platform === "darwin" ? posix.join(dir, "Liver.app", "Contents", "MacOS", "liver-shell") : posix.join(dir, "liver-shell");
}

/** Где она бывает в папке любого номера: нынешнее место — первым. */
export const shellProgramsIn = (dir, platform = process.platform) =>
  (platform === "win32" ? WINDOWS_SHELL_NAMES.map((name) => win32.join(dir, name)) : [shellProgramIn(dir, platform)]);

/** Имя файла программы окна: им помечена запись о её проверке. */
export const shellName = (platform = process.platform) => (platform === "win32" ? win32 : posix).basename(shellProgramIn("", platform));

/**
 * О нынешней ли программе запись проверки. Код до номера 0.1.2 файла в ней не называл, а искал прежний: новой
 * программы, которую он же и скачал, он не нашёл и записал негодной.
 */
export const recordsShell = (record, platform = process.platform) => (record?.program ?? (platform === "win32" ? WINDOWS_SHELL_NAMES[1] : shellName(platform))) === shellName(platform);

/**
 * Окно оболочки этой копии Liver (root) — любого её номера: command — как в listElectronProcesses. Проверка
 * программы (--check) — не окно.
 */
export function runsShellWindow(command, root, platform = process.platform) {
  const path = platform === "win32" ? win32 : posix;
  const home = path.join(platform === process.platform ? resolve(root) : root, "runtime", "shell") + path.sep;
  const same = (text) => (platform === "win32" ? text.toLowerCase() : text);
  if (!same(command).startsWith(same(home)) || command.endsWith(" --check")) return false;
  const version = /^\d+\.\d+\.\d+/.exec(command.slice(home.length))?.[0];
  return Boolean(version) && shellProgramsIn(path.join(home, version), platform).some((program) => runsExecutable(command, program, platform));
}

/**
 * Работает ли программа из этого файла. Windows переименует и папку с запущенной программой, поэтому
 * спрашивать надо до уборки: файл запущенной программы она не даёт открыть на запись (держит антивирус —
 * ответ тот же, уберётся в другой раз). Остальные системы отвечают списком процессов.
 */
export async function programRunning(program, platform = process.platform) {
  if (platform === "win32") {
    try { closeSync(openSync(program, "r+")); return false; } catch (error) { return error.code !== "ENOENT"; }
  }
  const { stdout } = await promisify(execFile)("ps", ["-eo", "args="], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return stdout.split("\n").some((line) => line === program || line.startsWith(`${program} `));
}

/**
 * Виден ли этому процессу экран человека: без него окно не проверить. На Linux экран называет окружение сеанса,
 * и у службы пользователя, поднятой раньше него, этих переменных нет; на Windows и macOS спрашивать нечего.
 */
export function screenKnown(platform = process.platform, env = process.env) {
  return platform !== "linux" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/** Команда, которой человек ставит движок страниц и его песочницу сам, или null: на Windows его ставит Liver, на macOS он в системе. */
export function webviewCommand(platform = process.platform) {
  return platform === "linux" ? "sudo apt install libwebkit2gtk-4.1-0 bubblewrap xdg-dbus-proxy" : null;
}
