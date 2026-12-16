// Где на каждой системе лежат внешние программы и чем открыть адрес (docs/ПЕРЕНОС.md,
// «Интерфейс платформы»). Только чистые функции: система передаётся параметром, поэтому
// все три проверяются на любой машине (tests/test-platform-programs.mjs).

import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";

import { windowsProgram } from "./exec-search.mjs";

/** Claude Code: родной установщик кладёт его в ~/.local/bin; иначе — поиск в PATH. */
export function claudeProgram({ platform = process.platform, home, exists = existsSync }) {
  const local = platform === "win32"
    ? win32.join(home, ".local", "bin", "claude.exe")
    : posix.join(home, ".local", "bin", "claude");
  return exists(local) ? local : "claude";
}

const BROWSERS = {
  win32: [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ],
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
  ],
  linux: [
    "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome",
    "/usr/bin/microsoft-edge-stable", "/usr/bin/microsoft-edge",
    "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/snap/bin/chromium", "/usr/bin/brave-browser", "/usr/bin/vivaldi-stable",
  ],
};

/** Полные пути браузеров, умеющих печатать PDF. В PATH не ищем: там может быть что угодно. */
export function browserCandidates(platform = process.platform) {
  return BROWSERS[platform] ?? [];
}

/** Команда, которая открывает адрес в браузере: [программа, ...аргументы]. */
export function openUrlCommand(url, platform = process.platform) {
  // start: первый аргумент в кавычках — заголовок окна, не адрес.
  if (platform === "win32") return [windowsProgram("cmd.exe", { platform }), "/c", "start", "", url];
  if (platform === "darwin") return ["/usr/bin/open", url];
  return ["xdg-open", url];
}

/**
 * Окружение процесса Node, который запускается этой же программой (process.execPath).
 * Без системного Node панель работает на Electron в режиме Node (desktop/panel-link.mjs):
 * тогда process.execPath — Electron, и ребёнку нужен ELECTRON_RUN_AS_NODE, иначе он
 * откроется программой, а не скриптом. Под настоящим Node переменная лишняя и убирается.
 */
export function nodeChildEnv(env = process.env, { electron = Boolean(process.versions.electron) } = {}) {
  const clean = desktopAppEnv(env);
  return electron ? { ...clean, ELECTRON_RUN_AS_NODE: "1" } : clean;
}

/**
 * Окружение для запуска программы Liver (Electron) и всего, что не Node этой программы:
 * без ELECTRON_RUN_AS_NODE. Иначе переменная, нужная только серверу панели на Electron,
 * доходит до окна, и Electron вместо окна запускается как Node.
 */
export function desktopAppEnv(env = process.env) {
  const { ELECTRON_RUN_AS_NODE: _drop, ...rest } = env;
  return rest;
}
