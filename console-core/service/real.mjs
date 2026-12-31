// Настоящие процессы, таймеры и сервер моделей службы Linux и macOS (service.mjs): в проверках
// подменяются. Вынесены из service.mjs, чтобы служба оставалась в пределах размера файла.

import { AGENT_MARKER, agentMarker } from "../agent-reap.mjs";
import { ensureModelServer } from "../model-server/index.mjs";
import { launchAgents } from "../platform/agent-launch.mjs";
import { processIdentity } from "../platform/processes.mjs";
import { ensureDaemon } from "../timers-cli.mjs";
import {
  claimConsole, clearStartRequest, failPending, listStartRequests, markConsoleTyped, markDelivered, readInbox, releaseConsole, staleEvents,
  writePanelState,
} from "../timers.mjs";
import { harnessOf, pendingWork } from "./fleet.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке

export const MODELS_ENSURE_MS = 30_000;

// Метка процессов агента; имя, негодное для метки (не латиница), — без неё: уборка тогда
// держится на группе процессов, а запуск не отказывает.
function markerEnv(agent) {
  try { return { [AGENT_MARKER]: agentMarker({ kind: agent.kind, id: agent.name }) }; } catch { return {}; }
}

/**
 * Окружение агента: без токенов, сессий Claude и переменных ДРУГОГО агента (и его метки
 * LIVER_AGENT_ID — свою ставит start). Пути консоли остаются.
 */
export function agentEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => (
    !/^(TELEGRAM_|CODEX_TELEGRAM_|CODEX_AGENT_|CHAT_|AGENT_PROJECT_|AGENT_CONSOLE_(AGENT_ID|PROJECT_ID|EXTRA_INSTRUCTIONS)$|CLAUDECODE$|CLAUDE_PID$|CLAUDE_AGENT_SDK_|CLAUDE_CODE_(CHILD_SESSION|SESSION_ID|ENTRYPOINT)$|LIVER_AGENT_ID$)/i.test(name)
  )));
}

/** Настоящие процессы; в проверках подменяются. */
export const realProcesses = {
  identity: processIdentity,
  signal: (pid, signal) => process.kill(pid, signal),
  // EPERM — процесс другого пользователя: номер выдан заново, это не наш.
  exists(pid) { try { process.kill(pid, 0); return true; } catch { return false; } },
  /** Номер процесса лаунчера; не запустился — исключение. */
  async start(agent, env) {
    // Мост Codex сам пишет ошибки в launch.log — второй копии там не нужно. Метка LIVER_AGENT_ID —
    // у всех потомков агента, и ушедших из его группы (agent-reap.mjs).
    const errorLog = harnessOf(agent) === "codex" ? "bridge.log" : "launch.log";
    const { agents: [answer] } = await launchAgents([{ script: agent.script, agent: agent.arg, stateDir: agent.stateDir, errorLog, extraEnv: markerEnv(agent) }], { env: agentEnv(env) });
    if (answer.result !== "started") throw answer.error;
    return answer.pid;
  },
};

/**
 * Сервер моделей (console-core/model-server): тот же присмотр «жив ли», что у планировщика
 * таймеров. Без включённых локальных моделей ensureModelServer ничего не запускает.
 */
export const realModels = {
  ensure: (env) => ensureModelServer(agentEnv(env)),
};

/** Таймеры панели; в проверках планировщик подменяется. */
export const realTimers = {
  ensureDaemon: (env) => ensureDaemon(agentEnv(env)),
  requests: (env) => listStartRequests(env),
  // У Claude задание ждёт в очереди таймеров, у Codex — в расписании его моста.
  waiting: (id, env, agent) => (harnessOf(agent) === "codex" ? pendingWork(agent, { env }) : readInbox(id, env).length > 0),
  clear: (agent, env) => clearStartRequest(agent, env),
  fail: (agent, reason, env) => failPending(agent, reason, { env }),
  // Без этого таймер с offline=skip счёл бы спящего закрытым и пропустил срабатывание.
  reportSleeping: (ids, env, now) => writePanelState({ sleeping: ids }, { env, now: new Date(now) }),
  // События, которые слушатель сессии не забрал (сессия поднята до таймеров, хук отказал).
  stale: (env, now) => staleEvents({ env, now: new Date(now) }),
  delivered: (id, eventIds, env) => markDelivered(id, eventIds, { env, via: "console" }),
  // Одно событие — один доставщик (timers.mjs claimConsole): захват до ввода, квитанция после.
  claim: (id, eventIds, env, now) => claimConsole(id, eventIds, { env, now: new Date(now) }).claimed,
  typed: (id, eventIds, env, now) => markConsoleTyped(id, eventIds, { env, now: new Date(now) }),
  release: (id, eventIds, env, now) => releaseConsole(id, eventIds, { env, now: new Date(now) }),
};
