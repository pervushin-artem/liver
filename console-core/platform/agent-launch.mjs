// Запуск агентов одним именем на всех системах (docs/ПЕРЕНОС.md, «Интерфейс платформы»):
// запущенный агент — не ребёнок службы и живёт дольше неё.
// - Windows — agent-launch-win.mjs: лаунчер PowerShell во вкладке Windows Terminal, в держателе
//   консоли Liver или без окна (секретарь).
// - Linux и macOS — лаунчер на Node (launch-*.mjs) своей группой процессов, вывод — в журналы агента.

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";

import { trimHeldLog } from "../log-file.mjs";
import { agentEnv } from "./agent-env.mjs";
import { launchOnWindows } from "./agent-launch-win.mjs";
import "./exec-search.mjs"; // не искать программы в текущей папке
import { nodeChildEnv } from "./programs.mjs";

/** Журналы каталога агента, куда идёт вывод его процессов. */
const AGENT_LOGS = ["bridge.log", "launch.log"];

/**
 * Журналы каталога агента больше предела — в .1 (log-file.mjs). Их держит открытыми вывод агента
 * всю его жизнь, поэтому проверяет служба раз в несколько минут, а не только запуск.
 */
export function trimAgentLogs(dir) {
  for (const name of AGENT_LOGS) trimHeldLog(join(dir, name));
}

function openLog(dir, name) {
  rmSync(join(dir, `${name}.old`), { force: true }); // прежняя часть под именем прежних версий
  return openSync(join(dir, name), "a", 0o600);
}

async function launchOnPosix({ script, agent, stateDir, errorLog = "bridge.log", extraEnv = {} }, { env = process.env, signal = null } = {}) {
  if (signal?.aborted) return { result: "cancelled", via: "hidden" };
  const logs = [];
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    trimAgentLogs(stateDir);
    logs.push(openLog(stateDir, "bridge.log"));
    if (errorLog !== "bridge.log") logs.push(openLog(stateDir, errorLog));
    // Своя группа: агент переживает службу, а принудительная остановка снимает и его программы.
    const child = spawn(process.execPath, [script, agent], { windowsHide: true, detached: true, stdio: ["ignore", logs[0], logs.at(-1)], env: { ...nodeChildEnv(agentEnv(env)), ...extraEnv } });
    child.unref();
    await new Promise((done, fail) => { child.once("spawn", done); child.once("error", fail); });
    return { result: "started", via: "hidden", pid: child.pid };
  } catch (error) {
    return { result: "failed", via: "hidden", problem: error.message, error };
  } finally {
    for (const fd of logs) closeSync(fd);
  }
}

/**
 * Запустить агентов. Окружение чистится здесь (agent-env.mjs, agentEnv; на Windows вдобавок scrubbedEnv):
 * вызывающий отдаёт своё как есть.
 * @param {object[]} agents { kind, agent, title } — вид лаунчера (agent-launchers.mjs: claude, codex,
 *   codex-legacy, secretary), id или каталог агента, заголовок консоли; Linux и macOS берут
 *   { script, agent, stateDir, errorLog, extraEnv } — лаунчер, его аргумент, каталог журналов,
 *   журнал ошибок, если он отдельный, и метку процессов (на Windows её ставит сам лаунчер).
 * @param {object} [o]
 * @param {AbortSignal} [o.signal] запуск больше не нужен («Остановить», пауза, выход службы)
 * @returns {Promise<{agents: object[], veto: object|null}>} agents — по порядку: { result, via, pid, detail, problem }.
 *   result: started; failed — точно не запущен; unknown — мог запуститься, второй раз не запускать, а
 *   останавливать — как работающего; cancelled — отменён до запуска. via: liver, terminal, window
 *   (вкладки не вышло, problem — почему) или hidden. pid при started — держателя (liver) или
 *   лаунчера (hidden); у вкладки и окна номера нет. started без pid в режиме liver — живого процесса от
 *   этого запуска нет: detail "running" — агент уже работал в прежнем держателе, "exited" — запустился и
 *   сразу вышел (отказ лаунчера), повторный запуск — по обычным выдержкам. veto — что сделано с вето
 *   авторизации плагина (channel-veto.mjs); на Linux и macOS его снимает лаунчер — null.
 */
export async function launchAgents(agents, { platform = process.platform, ...options } = {}) {
  if (platform === "win32") return launchOnWindows(agents, options);
  return { agents: await Promise.all(agents.map((agent) => launchOnPosix(agent, options))), veto: null };
}
