// Когда запущен процесс с этим номером — вопросом системе, без остановки цикла событий. Для проверки перед
// самой печатью в консоль (console-host/holder.mjs): номер вышедшего агента мог достаться другой программе.
// То же у помощника — Test-WakeTarget в panel/wake-agent.ps1. Служба на проходе спрашивает таблицу
// процессов (process-table.mjs): там один снимок на всех.

import { windowsPowerShellEnv } from "../winps.mjs";
import { windowsProgram } from "./exec-search.mjs";
import { parsePsIdentity, processInfoFromPs } from "./processes.mjs";
import { runFile } from "./tree-job-tool.mjs";

/** На сколько расходятся часы разных способов узнать время запуска. */
export const START_SLACK_MS = 2000;
const ASK_MS = 15_000;

/** Время запуска процесса, мс эпохи; нет процесса или не узнать — null. run — для проверок. */
export async function processStartedAt(pid, { platform = process.platform, run = runFile } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (processInfoFromPs(platform)) {
    // LC_ALL=C и UTC — чтобы время не зависело от языка и часового пояса машины.
    const { status, stdout } = await run("/bin/ps", ["-ww", "-o", "lstart=", "-o", "command=", "-p", String(pid)], { timeout: ASK_MS, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
    return status === 0 ? parsePsIdentity(stdout)?.created ?? null : null;
  }
  const { status, stdout } = await run(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
    `$ErrorActionPreference = 'Stop'; ([DateTimeOffset](Get-Process -Id ${pid}).StartTime).ToUnixTimeMilliseconds()`], { timeout: ASK_MS, env: windowsPowerShellEnv() });
  const at = status === 0 ? Number(String(stdout).trim() || NaN) : NaN;
  return Number.isFinite(at) ? at : null;
}
