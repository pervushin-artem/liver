// Хранилище таймеров: чтение и запись timers.json под замком хранилища (mutate), агент таймера
// по id; пути и замок — из основы (timers-base.mjs). Часть таймеров панели
// (console-core/timers.mjs — корень, docs/ТАЙМЕРЫ.md).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { loadConfig } from "./config.mjs";
import { knownEngine } from "./engines.mjs";
import { readJsonOrDefault, writeFileAtomic, stripBom } from "./fsutil.mjs";
import { TextError } from "./i18n.mjs";
import { isValidId } from "./ids.mjs";
import { codexChannelsRoot, configPath, stateDirOf } from "./paths.mjs";
import { timersFile, withStoreLock as withBaseLock } from "./timers-base.mjs";

export const TIMERS_VERSION = 1;

// Пути и замок — в лёгкой основе (timers-base.mjs): их держит и слушатель в сессии.
export {
  timersFile, timersDir, inboxDir, keyFile, listenerFile, startRequestFile, historyFile, panelStateFile, daemonFile,
} from "./timers-base.mjs";

/** Замок хранилища (timers-base.mjs); не дождались — ошибка словаря. */
export function withStoreLock(env, fn, { timeoutMs = 10_000 } = {}) {
  return withBaseLock(env, fn, { timeoutMs, busy: () => new TextError("timer.error.store_busy") });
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

/** fn(data) правит таймеры под замком. Файл пишется, только если она что-то изменила: обход идёт
 *  раз в 15 с, а таймеры меняются, когда подошёл срок. */
export function mutate(env, fn) {
  return withStoreLock(env, () => {
    const data = loadTimers(env);
    const before = JSON.stringify(data);
    const result = fn(data);
    if (JSON.stringify(data) !== before) saveTimers(data, env);
    return result;
  });
}

// --- агенты ---------------------------------------------------------------------
//
// Таймер ссылается на агента по id: агент реестра любого движка или агент Codex
// старой схемы (каталог %USERPROFILE%\.codex\channels\<id> с agent.json вне реестра).
function registryOrNull(env) {
  try { return loadConfig(configPath(env)); } catch { return null; }
}
/** config — уже прочитанный реестр: тому, кто ищет многих агентов за один проход. */
export function resolveAgent(agentId, env = process.env, { config } = {}) {
  if (!isValidId(agentId)) return null;
  const registered = (config ?? registryOrNull(env))?.agents?.find((a) => a.id === agentId);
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
