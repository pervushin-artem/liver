// Место каталога агента при раскладке по проектам (console-core/paths.mjs, projectsRoot):
// каталог следует за агентом в другой проект. При прежней раскладке путь от проекта не
// зависит, и делать здесь нечего.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { checkedConfig, loadConfig, updateAgent, updateRegistry } from "./config.mjs";
import { engineIdOf } from "./engines.mjs";
import { writeFileAtomic } from "./fsutil.mjs";
import { TextError } from "./i18n.mjs";
import { OUTSIDE_PROJECT, configPath, projectsRoot, stateDirOf } from "./paths.mjs";
import { pathsIgnoreCase } from "./platform/paths.mjs";
import { undoJournal } from "./undo-journal.mjs";

/** Полный путь в JSON записан с удвоенными обратными чертами, с одной (редко) или с прямыми. */
export function rewritePaths(text, pairs) {
  let out = text;
  for (const [from, to] of pairs) {
    for (const form of [(p) => JSON.stringify(p).slice(1, -1), (p) => p.replaceAll("\\", "/")]) {
      const escaped = form(from).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Граница: agents/claude/bot не должен задеть agents/claude/bot-two.
      out = out.replace(new RegExp(`${escaped}(?![\\w-])`, pathsIgnoreCase() ? "gi" : "g"), () => form(to));
    }
  }
  return out;
}

// Только свои записи панели: архив чата и состояние моста. Токен, список доступа (он подписан)
// и вложения людей не трогаются.
function ownRecords(dir) {
  // agent.json — только у Codex старой схемы: в нём путь к роли.
  const files = existsSync(join(dir, "agent.json")) ? [join(dir, "agent.json")] : [];
  for (const sub of ["chat-log", join("state", "chat-log"), "state", "router"]) {
    const at = join(dir, sub);
    if (!existsSync(at)) continue;
    for (const entry of readdirSync(at, { withFileTypes: true })) if (entry.isFile() && /\.jsonl?$/.test(entry.name)) files.push(join(at, entry.name));
  }
  return files;
}

export function rewriteRecords(dirs, pairs) {
  for (const dir of dirs) {
    for (const file of ownRecords(dir)) {
      const before = readFileSync(file, "utf8");
      const after = rewritePaths(before, pairs);
      if (after !== before) writeFileAtomic(file, after);
    }
  }
}

/** Чей это каталог: "codex" | "claude" | "" (не видно). Токен Codex на Linux и macOS лежит не здесь. */
export function engineOfDir(dir) {
  if (existsSync(join(dir, ".env")) || existsSync(join(dir, "session.id"))) return "claude";
  return ["token.dpapi", "agent.json", "state"].some((name) => existsSync(join(dir, name))) ? "codex" : "";
}

/** Каталог убранного агента с этим id, который достанется новому; null — такого нет. */
export function leftoverDir(agent, env = process.env) {
  const root = projectsRoot(env);
  const target = stateDirOf(agent, env);
  const dirs = [target, ...(root && target.startsWith(root) && existsSync(root) ? readdirSync(root).map((project) => join(root, project, agent.id)) : [])];
  const engine = engineIdOf(agent);
  return dirs.find((dir) => existsSync(dir) && [engine, ""].includes(engineOfDir(dir))) ?? null;
}

/** Перенести каталог целиком. Занят открытым файлом или место занято — отказ, ничего не сдвинуто. */
export function moveAgentDir(from, to) {
  if (existsSync(to)) throw new TextError("registry.place.busy", { path: to });
  mkdirSync(dirname(to), { recursive: true });
  try { renameSync(from, to); } catch (error) { throw Object.assign(new TextError("registry.place.locked", { path: from, error: error.code ?? error.message }), { cause: error }); }
  // Папка проекта без агентов не нужна; непустая останется.
  try { rmdirSync(dirname(from)); } catch { /* в ней ещё кто-то есть */ }
}

/**
 * Каталог вместе с путями в своих записях; журнал (undo-journal.mjs) запоминает, как вернуть.
 * Возврат переписывает пути обратно той же заменой: нового места в записях до переноса не было.
 */
export function relocateAgentDir(journal, from, to) {
  moveAgentDir(from, to);
  journal.add(to, () => moveAgentDir(to, from));
  journal.add(to, () => rewriteRecords([to], [[to, from]])); // сбой посередине — часть файлов уже с новыми путями
  rewriteRecords([to], [[from, to]]);
}

/**
 * Каталог нового агента. Агента с этим id раньше убирали из реестра, а каталог остался в
 * другом проекте — он переезжает: вернуть агента можно, заведя его снова с тем же id.
 */
export function placeNewAgent(agent, env = process.env) {
  const target = stateDirOf(agent, env);
  const root = projectsRoot(env);
  if (!root || !target.startsWith(root)) return target;
  const left = leftoverDir(agent, env);
  if (left === target) return target;
  // Здесь лежал агент другого движка: его токен и список доступа новому не достаются.
  if (existsSync(target)) {
    const base = join(root, OUTSIDE_PROJECT, `${agent.id}_${engineOfDir(target)}`);
    let aside = base;
    for (let n = 2; existsSync(aside); n++) aside = `${base}-${n}`;
    moveAgentDir(target, aside);
  }
  if (left) { moveAgentDir(left, target); rewriteRecords([target], [[left, target]]); }
  return target;
}

/** Правка записи агента в реестре: change(нынешняя запись) → новая. → сохранённая запись. */
export function updateRecord(id, path, change) {
  const saved = updateRegistry((config) => {
    if (!config?.agents.some((a) => a.id === id)) throw new TextError("registry.agent.missing", { id });
    return { ...config, agents: config.agents.map((a) => (a.id === id ? change(a) : a)) };
  }, path);
  return saved.agents.find((a) => a.id === id);
}

/**
 * Выключить агента на время переноса его файлов: ни сон, ни таймер не поднимут его посреди.
 * Зовётся первым шагом журнала, поэтому возвращается последним — и только если вернулось всё
 * остальное: агент без своего каталога завёл бы на его месте пустой и остался бы без токена и
 * списка доступа. → функция для последней записи: включён, как был (или как включили тем
 * временем из другого места).
 */
export function holdAgentOff(journal, { id, enabled }, path) {
  const asBefore = (a) => ({ ...a, enabled: a.enabled || enabled });
  updateRecord(id, path, (a) => ({ ...a, enabled: false }));
  journal.add(path, (failed) => { if (!failed.length) updateRecord(id, path, asBefore); });
  return asBefore;
}

/** Вернуть всё и бросить ошибку; вернулось не всё — она говорит, что агент оставлен выключенным. */
export const failHeldAgent = (journal, id, error) => journal.fail(error, { key: "registry.undo.agent_off", params: { id } });

/**
 * Правка агента в реестре; сменился проект — каталог переезжает. Агент должен быть остановлен.
 * check(агент) — право на правку (код 2FA за расширение): зовётся до переноса и ещё раз под
 * замком, для той записи, поверх которой правка ляжет. Сбой возвращает каталог на место; не
 * вернулся — агент остаётся выключенным (holdAgentOff).
 */
export function saveAgentChanges(id, changes, { env = process.env, path = configPath(env), check = () => {} } = {}) {
  const agentIn = (config) => {
    const agent = config?.agents.find((a) => a.id === id);
    if (!agent) throw new TextError("registry.agent.missing", { id });
    return agent;
  };
  const edit = (config) => {
    check(agentIn(config));
    return updateAgent(config, id, changes);
  };
  const config = loadConfig(path);
  const before = agentIn(config);
  const from = stateDirOf(before, env);
  const to = stateDirOf(agentIn(checkedConfig(edit(config))), env);
  const commit = (fresh) => {
    // Проект сменили из другого места — его каталог уже не from.
    if (from !== to && agentIn(fresh).project !== before.project) throw new TextError("registry.config.conflict", { id });
    return edit(fresh);
  };
  if (from === to || !existsSync(from)) return updateRegistry(commit, path);
  const journal = undoJournal();
  try {
    const asBefore = holdAgentOff(journal, before, path);
    relocateAgentDir(journal, from, to);
    return updateRegistry((fresh) => commit(fresh && { ...fresh, agents: fresh.agents.map((a) => (a.id === id ? asBefore(a) : a)) }), path);
  } catch (error) { return failHeldAgent(journal, id, error); }
}
