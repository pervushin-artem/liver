// Процессы, которые выполняют файлы самой панели: сервер, служба, перезапуск. Отдельно от processes.mjs: тот
// грузят обновления прежних версий, и новых импортов в нём быть не может (tests/test-console-host.mjs).

import { execFileSync } from "node:child_process";

import { windowsPowerShellEnv } from "../winps.mjs";
import { launchedBy, slashed } from "./command-line.mjs";
import { windowsProgram } from "./exec-search.mjs";
import { psArgsRows } from "./processes.mjs";

/** Программы, которые выполняют наши файлы: Node, Electron в его роли и PowerShell. */
const RUNNERS = /^(?:node|electron|powershell)(?:\.exe)?$/i;
/** Выполняет ли процесс файл script (полный путь) — по командной строке Linux и macOS: «программа файл …». */
export function runsScript(command, script) {
  const at = command.indexOf(` ${script}`);
  const after = command[at + script.length + 1];
  return at > 0 && (after === undefined || after === " ") && RUNNERS.test(command.slice(0, at).split("/").at(-1));
}

/** То же по командной строке Windows; упоминание файла среди слов другой команды — не выполнение. */
export function runsScriptWindows(command, scripts) {
  const { script } = launchedBy(command);
  return script !== "" && scripts.some((own) => slashed(own).toLowerCase() === script.toLowerCase());
}

/** pid процессов, которые выполняют один из файлов scripts (полные пути), кроме своего; не удалось узнать — null. */
export function scriptProcesses(scripts) {
  try {
    const out = process.platform === "win32"
      ? execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='electron.exe' OR Name='powershell.exe'\" | ForEach-Object { '{0} {1}' -f $_.ProcessId, [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$_.CommandLine)) }"],
      { encoding: "utf8", windowsHide: true, timeout: 45_000, maxBuffer: 16 * 1024 * 1024, env: windowsPowerShellEnv() })
        .split(/\r?\n/).map((line) => line.split(" ")).filter(([pid, command]) => pid && runsScriptWindows(Buffer.from(command ?? "", "base64").toString("utf8"), scripts)).map(([pid]) => pid).join("\n")
      : psArgsRows(execFileSync("/bin/ps", ["-A", "-ww", "-o", "pid=", "-o", "ppid=", "-o", "args="], { windowsHide: true, encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }))
        .filter((row) => scripts.some((script) => runsScript(row.command, script))).map((row) => row.pid).join("\n");
    return out.split(/\s+/).map(Number).filter((pid) => pid > 0 && pid !== process.pid);
  } catch { return null; }
}

/**
 * Завершить процессы, которые выполняют файлы scripts: сперва просьбой, не вышли за exitMs — силой.
 * → не осталось ли их. log — о том, что не вышло.
 */
export async function endScripts(scripts, { log = () => {}, exitMs = 8_000, stepMs = 500 } = {}) {
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    for (const deadline = Date.now() + exitMs, sent = new Set(); ;) {
      const pids = scriptProcesses(scripts);
      if (pids && !pids.length) return true;
      for (const pid of pids ?? []) {
        if (sent.has(pid)) continue;
        sent.add(pid);
        try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") log(`pid ${pid}: ${error.message}`); }
      }
      if (Date.now() > deadline) break;
      await new Promise((done) => setTimeout(done, stepMs));
    }
  }
  return false;
}
