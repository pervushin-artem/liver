// Запуск процесса Windows, который не зависит от запустившего Node: через короткий скрытый
// powershell.exe и Start-Process. Так поднимают службу агентов (supervisor.mjs), помощника
// перезапуска (web-panel/restart-launch.mjs) и агентов без вкладки (agent-launch-win.mjs).
//
// Почему не spawn напрямую.
// - Без detached Node кладёт ребёнка в свой job-объект и уносит его с собой. Внуков job не держит
//   (SILENT_BREAKAWAY у libuv): процесс, созданный промежуточным PowerShell, живёт сам.
// - С detached у процесса нет консоли — powershell.exe тогда завершается, ничего не запустив
//   (исполнением, 31.10.2026), — и он в новой группе: Ctrl+C в ней отключён, и это наследуют все
//   потомки, в том числе внутри псевдоконсоли.
// Start-Process -WindowStyle Hidden даёт процессу свою скрытую консоль и не отдаёт ему каналов Node.

import { spawn } from "node:child_process";

import { windowsPowerShellEnv } from "../winps.mjs";
import { windowsProgram } from "./exec-search.mjs";

const MAX_REPLY = 4096;

/**
 * Строка PowerShell в одинарных кавычках. Типографские ‘ ’ ‚ ‛ PowerShell тоже считает кавычками:
 * имя папки или заголовок с такой закрыли бы строку, а остаток стал бы командой.
 */
export const psQuote = (value) => `'${String(value).replace(/['\u2018-\u201b]/g, "$&$&")}'`;

/** Аргументы powershell.exe для команды текстом: разбирать её оболочке не приходится. */
export const encodedCommand = (script) => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];

/** Запуск без окна; процесс — в $p. argumentLine — готовая командная строка без программы. */
export const startHidden = (program, argumentLine) => `$p = Start-Process -FilePath ${psQuote(program)} -ArgumentList ${psQuote(argumentLine)} -WindowStyle Hidden -PassThru`;

/** Скрипт startApart: строка «pid N» или «fail причина», затем, если ждём выхода, «exit код». */
export function apartScript(program, argumentLine, { watch = false } = {}) {
  return [
    "$ErrorActionPreference = 'Stop'", "$ProgressPreference = 'SilentlyContinue'", "[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false",
    `try { ${startHidden(program, argumentLine)} } catch { [Console]::Out.WriteLine('fail ' + ($_.Exception.Message -replace '\\s+', ' ')); exit 1 }`,
    "[Console]::Out.WriteLine('pid ' + $p.Id)",
    // Обращение к Handle держит процесс открытым: без него ExitCode вышедшего бывает пустым.
    ...(watch ? ["$null = $p.Handle", "$p.WaitForExit()", "[Console]::Out.WriteLine('exit ' + $p.ExitCode)"] : []),
  ].join("; ");
}

/**
 * Запустить program без окна так, чтобы он пережил этот процесс. Ответ — состояние, оно меняется по
 * ходу: pid — номер процесса; exitCode — его код выхода (только с watch); problem — точно не
 * запущен, причина; ended — промежуточный PowerShell вышел. stop() снимает только PowerShell.
 */
export function startApart(program, argumentLine, { env = process.env, cwd, watch = false, spawnImpl = spawn } = {}) {
  const state = { pid: null, exitCode: null, problem: null, ended: false, stop: () => {} };
  const child = spawnImpl(windowsProgram("powershell.exe"), encodedCommand(apartScript(program, argumentLine, { watch })), {
    cwd, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: windowsPowerShellEnv(env),
  });
  state.stop = () => { if (!state.ended) child.kill(); };
  let rest = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    const lines = (rest + chunk).split(/\r?\n/);
    rest = lines.pop().slice(-MAX_REPLY);
    for (const line of lines) {
      const [, word, value] = /^(pid|exit|fail) (.*)$/.exec(line) ?? [];
      if (word === "pid") state.pid = Number(value);
      else if (word === "exit") state.exitCode = Number(value);
      else if (word === "fail") state.problem = value;
    }
  });
  child.once("error", (error) => { if (child.pid === undefined) state.problem = error.message; state.ended = true; });
  child.once("close", () => { state.ended = true; }); // весь вывод уже прочитан
  return state;
}
