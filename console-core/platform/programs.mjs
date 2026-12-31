// Где на каждой системе лежат внешние программы и чем открыть адрес (docs/ПЕРЕНОС.md,
// «Интерфейс платформы»). Только чистые функции: система передаётся параметром, поэтому
// все три проверяются на любой машине (tests/test-platform-programs.mjs).

import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";

import { bundledNode } from "./bundled.mjs";
import { windowsProgram } from "./exec-search.mjs";
import { pathDirs } from "./paths.mjs";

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
 * Node для процесса, который живёт дольше запустившего (держатель консоли): свой (runtime/node), Node
 * этого процесса, node из PATH; Electron в режиме Node — последним: пока он работает, программу
 * Liver не обновить. electron — для nodeChildEnv.
 */
export function longLivedNode({
  env = process.env, platform = process.platform, bundled = bundledNode({ platform }), execPath = process.execPath,
  electron = Boolean(process.versions.electron), exists = existsSync,
} = {}) {
  if (bundled) return { program: bundled, electron: false };
  if (!electron) return { program: execPath, electron: false };
  const join = (platform === "win32" ? win32 : posix).join;
  const found = pathDirs(env, platform).map((dir) => join(dir, executableName("node", platform))).find((file) => exists(file));
  return found ? { program: found, electron: false } : { program: execPath, electron: true };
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

/**
 * Окружение без токенов, сессии Claude и переменных ДРУГОГО агента (и его метки LIVER_AGENT_ID): служба,
 * поднятая из сессии агента, отдала бы их всем. Пути консоли и вход остаются.
 */
export function agentEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => (
    !/^(TELEGRAM_|CODEX_TELEGRAM_|CODEX_AGENT_|CHAT_|AGENT_PROJECT_|AGENT_CONSOLE_(AGENT_ID|PROJECT_ID|EXTRA_INSTRUCTIONS)$|CLAUDECODE$|CLAUDE_PID$|CLAUDE_AGENT_SDK_|CLAUDE_CODE_(CHILD_SESSION|SESSION_ID|ENTRYPOINT)$|LIVER_AGENT_ID$)/i.test(name)
  )));
}

/** Окружение без переменных сессии Claude, из которой запустили панель: с ними агент — «дочерняя сессия», без канала Telegram. */
export function scrubbedEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(CLAUDE|ANTHROPIC)/i.test(name) && name.toUpperCase() !== "MCP_TIMEOUT"));
}

/** Имя программы на диске: на Windows — с .exe (если его ещё нет), на Linux и macOS — как есть. */
export function executableName(base, platform = process.platform) {
  return platform === "win32" && !/\.exe$/i.test(base) ? `${base}.exe` : base;
}

/**
 * Как запустить npm: на Windows это npm.cmd, а .cmd запускает только оболочка (shell: true —
 * и тогда аргументы только постоянные). На Linux и macOS — npm без оболочки.
 */
export function npmCommand(platform = process.platform) {
  return platform === "win32" ? { program: "npm.cmd", shell: true } : { program: "npm", shell: false };
}

/**
 * Нужна ли оболочка, чтобы запустить программу по имени: на Windows не-.exe (claude.cmd из
 * npm) запускает только оболочка. Оболочка склеивает аргументы пробелами.
 */
export function needsShellForCmd(program, platform = process.platform) {
  return platform === "win32" && !/\.exe$/i.test(program);
}

/** tar: на Windows — bsdtar из System32 полным путём (он распаковывает и zip), иначе tar из системы. */
export function systemTar({ platform = process.platform, env = process.env } = {}) {
  return platform === "win32" ? windowsProgram("tar.exe", { platform, env }) : "tar";
}

/** Распаковывает ли tar этой системы и .zip: bsdtar Windows — да; на Linux и macOS zip — через unzip. */
export function tarReadsZip(platform = process.platform) {
  return platform === "win32";
}

/**
 * Служба агентов, установка и лаунчеры — скрипты Windows PowerShell 5.1 (panel/*.ps1,
 * install/install.ps1): Windows. На Linux и macOS всё это делает Node.
 */
export function powershellScripts(platform = process.platform) {
  return platform === "win32";
}

/** Чем отвязать перезапуск от своего процесса, если обычного detached мало: Start-Process на Windows, nohup иначе. */
export function detachTool(platform = process.platform) {
  return platform === "win32" ? "start-process" : "nohup";
}

/** Официальная команда установки Claude Code (code.claude.com/docs): [программа, аргументы]. */
export function claudeInstaller(platform = process.platform) {
  return platform === "win32"
    ? [windowsProgram("powershell.exe", { platform }), ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "$ErrorActionPreference='Stop'; irm https://claude.ai/install.ps1 | iex"]]
    : ["/bin/bash", ["-c", "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash"]];
}

/** Папки моделей службы Ollama этой системы (кроме своей ~/.ollama): Linux — пользователь ollama. */
export function ollamaServiceRoots(platform = process.platform) {
  return platform === "linux" ? ["/usr/share/ollama/.ollama/models"] : [];
}

/**
 * Переменные, по которым загрузчик найдёт библиотеки рядом с программой (whisper.cpp,
 * llama.cpp): LD_LIBRARY_PATH на Linux, DYLD_LIBRARY_PATH на macOS; Windows ищет их рядом сам.
 */
export function libraryPathEnv(libDir, env = process.env, platform = process.platform) {
  const name = { linux: "LD_LIBRARY_PATH", darwin: "DYLD_LIBRARY_PATH" }[platform];
  return name ? { [name]: [libDir, env[name]].filter(Boolean).join(":") } : {};
}

/** Сборке CUDA llama.cpp нужен путь к своим библиотекам (cudart) в LD_LIBRARY_PATH: Linux. */
export function cudaNeedsLibraryPath(platform = process.platform) {
  return platform === "linux";
}
