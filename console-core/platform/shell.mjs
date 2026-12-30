// Оболочка и короткие команды по системам (docs/ПЕРЕНОС.md, «Интерфейс платформы»). Система
// (и проверка, есть ли файл) — параметром (tests/test-platform-shell.mjs).

import { existsSync } from "node:fs";
import { win32 } from "node:path";

import { windowsProgram } from "./exec-search.mjs";

/**
 * Аргумент команды, которую исполнит оболочка. Windows: двойные кавычки и прямые слэши —
 * их одинаково понимают bash и PowerShell. Linux и macOS: одинарные кавычки, потому что в
 * двойных оболочка раскрыла бы $ и ` из имени папки.
 */
export function shellArg(value, platform = process.platform) {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new Error("перевод строки в аргументе команды");
  return platform === "win32" ? `"${text.replaceAll("\\", "/")}"` : `'${text.replaceAll("'", "'\\''")}'`;
}

/** Инструменты-оболочки Claude Code на этой системе: Bash везде, PowerShell — ещё и на Windows. */
export function claudeShellTools(platform = process.platform) {
  return ["Bash", ...(platform === "win32" ? ["PowerShell"] : [])];
}

/**
 * Как Claude Code исполняет команду хука: на Windows — Git Bash (путь из
 * CLAUDE_CODE_GIT_BASH_PATH или обычная установка Git), на Linux и macOS — /bin/sh. Нужна
 * замеру слушателя таймеров (tools/measure-overhead.mjs): он запускает слушателя так же, как
 * сессия. Нет Git Bash — null.
 */
export function hookShellCommand(command, { platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (platform !== "win32") return ["/bin/sh", "-c", command];
  const bash = String(env.CLAUDE_CODE_GIT_BASH_PATH ?? "").trim() || win32.join(env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe");
  return exists(bash) ? [bash, "-c", command] : null;
}

// Короткие команды проверок песочницы — полным путём там, где PATH может быть подменён:
// проверки исполняются в рабочей папке агента, и подложенный туда cmd.exe мог бы подделать их
// результат.

/** Команда «перечислить папку». */
export function listDirCommand(path, platform = process.platform) {
  return platform === "win32" ? [windowsProgram("cmd.exe", { platform }), "/d", "/c", "dir", "/a", "/b", path] : ["/bin/ls", "-a", "--", path];
}

/**
 * Команда «прочитать файл», не выводя его. Windows: copy в nul (содержимое никуда не уходит,
 * отказ доступа — код 1); Linux, macOS — открыть файл на чтение перенаправлением.
 */
export function readFileCommand(path, platform = process.platform) {
  return platform === "win32" ? [windowsProgram("cmd.exe", { platform }), "/d", "/c", "copy", "/b", path, "nul"] : ["/bin/sh", "-c", ': < "$1"', "sh", path];
}

/** Команда «создать папку». */
export function makeDirCommand(path, platform = process.platform) {
  return platform === "win32" ? [windowsProgram("cmd.exe", { platform }), "/d", "/c", "mkdir", path] : ["/bin/mkdir", "--", path];
}
