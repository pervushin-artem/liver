// Хранилище таймеров: пути файлов каталога консоли, замок хранилища, чтение и запись
// timers.json под замком (mutate), агент таймера по id. Часть таймеров панели
// (console-core/timers.mjs — корень, docs/ТАЙМЕРЫ.md).

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { loadConfig } from "./config.mjs";
import { knownEngine } from "./engines.mjs";
import { readJsonOrDefault, writeFileAtomic, stripBom } from "./fsutil.mjs";
import { withFileLock } from "./file-lock.mjs";
import { TextError } from "./i18n.mjs";
import { isValidId } from "./ids.mjs";
import { codexChannelsRoot, configPath, consoleHome, stateDirOf } from "./paths.mjs";
import { pidAlive } from "./platform/processes.mjs";

export const TIMERS_VERSION = 1;

// --- пути ---------------------------------------------------------------------

export function timersFile(env = process.env) { return join(consoleHome(env), "timers.json"); }
export function timersDir(env = process.env) { return join(consoleHome(env), "timers"); }
export function inboxDir(agentId, env = process.env) { return join(timersDir(env), "inbox", agentId); }
export function keyFile(agentId, env = process.env) { return join(timersDir(env), "keys", `${agentId}.key`); }
export function listenerFile(agentId, env = process.env) { return join(timersDir(env), "listeners", `${agentId}.json`); }
export function startRequestFile(agentId, env = process.env) { return join(timersDir(env), "start-requests", `${agentId}.json`); }
export function historyFile(agentId, env = process.env) { return join(timersDir(env), "history", `${agentId}.jsonl`); }
export function panelStateFile(env = process.env) { return join(timersDir(env), "panel-state.json"); }
export function daemonFile(env = process.env) { return join(timersDir(env), "daemon.json"); }

// --- замок хранилища ------------------------------------------------------------
//
// Общий замок на файл (file-lock.mjs): держат миллисекунды; оставшийся от упавшего процесса
// снимается по смерти владельца или по возрасту.
export function withStoreLock(env, fn, { timeoutMs = 10_000 } = {}) {
  mkdirSync(timersDir(env), { recursive: true });
  return withFileLock(join(timersDir(env), "store.lock"), fn, { timeoutMs, alive: pidAlive, busy: () => new TextError("timer.error.store_busy") });
}

// --- хранилище -----------------------------------------------------------------

export function emptyTimers() { return { version: TIMERS_VERSION, timers: [] }; }

export function loadTimers(env = process.env) {
  const path = timersFile(env);
  if (!existsSync(path)) return emptyTimers();
  let raw;
  try { raw = JSON.parse(stripBom(readFileSync(path, "utf8"))); }
  catch (error) {
    // Нечитаемый файл — НЕ пустой список: пустой выглядел бы как «таймеров нет», а
    // следующая запись молча стёрла бы все таймеры оператора.
    throw new TextError("timer.error.store_unreadable", { error: error.message });
  }
  return { version: TIMERS_VERSION, ...raw, timers: Array.isArray(raw.timers) ? raw.timers : [] };
}

export function saveTimers(data, env = process.env) {
  writeFileAtomic(timersFile(env), `${JSON.stringify(data, null, 2)}\n`);
}

export function mutate(env, fn) {
  return withStoreLock(env, () => {
    const data = loadTimers(env);
    const result = fn(data);
    saveTimers(data, env);
    return result;
  });
}

// --- агенты ---------------------------------------------------------------------
//
// Таймер ссылается на агента по id: агент реестра любого движка или агент Codex
// старой схемы (каталог %USERPROFILE%\.codex\channels\<id> с agent.json вне реестра).
export function resolveAgent(agentId, env = process.env) {
  if (!isValidId(agentId)) return null;
  let config = null;
  try { config = loadConfig(configPath(env)); } catch { config = null; }
  const registered = config?.agents?.find((a) => a.id === agentId);
  if (registered) {
    const engine = registered.engine || "claude";
    // Каталог состояния — общим правилом ядра: у Codex реестра это
    // .codex\channels\<id> (мост держит state\ внутри), как и у старой схемы.
    // Движок, которого эта версия не знает: агент есть, каталога нет — срабатывание
    // запишет «нет адаптера», а не уронит обход всех таймеров.
    const stateDir = knownEngine(engine) ? stateDirOf({ id: agentId, engine }, env) : null;
    return { id: agentId, engine, project: registered.project, enabled: registered.enabled !== false, purpose: registered.purpose || agentId, stateDir };
  }
  const codexDir = join(codexChannelsRoot(env), agentId);
  if (existsSync(join(codexDir, "agent.json"))) {
    const meta = readJsonOrDefault(join(codexDir, "agent.json"), {});
    return { id: agentId, engine: "codex", project: "", enabled: meta.enabled !== false, purpose: meta.title || meta.name || agentId, stateDir: codexDir };
  }
  return null;
}
