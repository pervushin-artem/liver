// Настоящие процессы, таймеры и сервер моделей службы Linux и macOS (service.mjs): в проверках
// подменяются. Вынесены из service.mjs, чтобы служба оставалась в пределах размера файла.

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

import { AGENT_MARKER, agentMarker } from "../agent-reap.mjs";
import { ensureModelServer } from "../model-server/index.mjs";
import { nodeChildEnv } from "../platform/programs.mjs";
import { processIdentity } from "../platform/processes.mjs";
import { ensureDaemon } from "../timers-cli.mjs";
import {
  claimConsole, clearStartRequest, failPending, listStartRequests, markConsoleTyped, markDelivered, readInbox, releaseConsole, staleEvents,
  writePanelState,
} from "../timers.mjs";
import { harnessOf, pendingWork } from "./fleet.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке

const MAX_LOG_BYTES = 5 * 1024 * 1024;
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
  start(agent, env) {
    mkdirSync(agent.stateDir, { recursive: true, mode: 0o700 });
    const open = (name) => {
      const file = join(agent.stateDir, name);
      if (existsSync(file) && statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.old`);
      return openSync(file, "a", 0o600);
    };
    const out = open("bridge.log");
    // Мост Codex сам пишет ошибки в launch.log — второй копии там не нужно.
    const err = harnessOf(agent) === "codex" ? out : open("launch.log");
    try {
      // Своя группа: агент переживает службу, а принудительная остановка снимает и его программы.
      // Метка LIVER_AGENT_ID — у всех его потомков, и ушедших из группы (agent-reap.mjs).
      const child = spawn(process.execPath, [agent.script, agent.arg], { windowsHide: true, detached: true, stdio: ["ignore", out, err], env: { ...nodeChildEnv(agentEnv(env)), ...markerEnv(agent) } });
      child.unref();
      return new Promise((done, fail) => {
        child.once("spawn", () => done(child.pid));
        child.once("error", fail);
      });
    } finally {
      for (const fd of new Set([out, err])) closeSync(fd);
    }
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
