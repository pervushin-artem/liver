// Программа Liver по системам: запросы к системе — запущенные окна (Electron и своя оболочка) и настоящий рабочий
// стол Windows (решения без запуска программ — desktop.mjs).

import { execFileSync } from "node:child_process";

import { windowsPowerShellEnv } from "../winps.mjs";
import { windowsProgram } from "./exec-search.mjs";
import { WINDOWS_SHELL_NAMES, runsShellWindow } from "./window-shell.mjs";

const WINDOWS_PROCESSES = `Name='electron.exe' OR ${WINDOWS_SHELL_NAMES.map((name) => `Name='${name}'`).join(" OR ")}`;
const NOT_A_WINDOW = "$_.Name -ne 'electron.exe' -and $_.CommandLine -match '\\s--(check|tasks\\S*(\\s\\S*)?)\\s*$'";

/**
 * Процессы окон Liver — Electron и своей оболочки: [{pid, command}]. На Windows command — путь к исполняемому файлу
 * (Win32_Process), на Linux и macOS — командная строка (ps). Проверка программы окна (--check) и её работа с задачами
 * Планировщика (--tasks…) — не окно: на Windows их выдаёт только командная строка, и отсеиваются они здесь, на
 * остальных — runsShellWindow.
 */
export function listElectronProcesses(platform = process.platform) {
  if (platform === "win32") {
    const out = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter \"" + WINDOWS_PROCESSES + "\" | Where-Object { -not (" + NOT_A_WINDOW + ") } | ForEach-Object { \"$($_.ProcessId)`t$($_.ExecutablePath)\" }"], { encoding: "utf8", windowsHide: true, env: windowsPowerShellEnv() });
    return out.split(/\r?\n/).filter(Boolean).map((line) => { const [pid, command = ""] = line.split("\t"); return { pid: Number(pid), command }; });
  }
  const out = execFileSync("ps", ["-eo", "pid=,args="], { windowsHide: true, encoding: "utf8" });
  return out.split("\n").map((line) => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(Boolean).map((m) => ({ pid: Number(m[1]), command: m[2] }));
}

/** pid окон своей оболочки копии Liver в папке root. */
export const listShellPids = (root, { platform = process.platform, list = listElectronProcesses } = {}) =>
  list(platform).filter((p) => p.pid > 0 && runsShellWindow(p.command, root, platform)).map((p) => p.pid);

/** Настоящий рабочий стол Windows (его могли перенести, например в OneDrive); иначе undefined — обычное место. */
export function desktopFolder(platform = process.platform) {
  if (platform !== "win32") return undefined;
  return execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetFolderPath('Desktop')"], { windowsHide: true, encoding: "utf8", env: windowsPowerShellEnv() }).trim();
}
