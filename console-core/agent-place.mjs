// Место каталога агента при раскладке по проектам (console-core/paths.mjs, projectsRoot):
// каталог следует за агентом в другой проект. При прежней раскладке путь от проекта не
// зависит, и делать здесь нечего.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { saveConfig, updateAgent } from "./config.mjs";
import { engineIdOf } from "./engines.mjs";
import { writeFileAtomic } from "./fsutil.mjs";
import { TextError } from "./i18n.mjs";
import { OUTSIDE_PROJECT, configPath, projectsRoot, stateDirOf } from "./paths.mjs";
import { pathsIgnoreCase } from "./platform/paths.mjs";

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
  try { renameSync(from, to); } catch (error) { throw new TextError("registry.place.locked", { path: from, error: error.code ?? error.message }); }
  // Папка проекта без агентов не нужна; непустая останется.
  try { rmdirSync(dirname(from)); } catch { /* в ней ещё кто-то есть */ }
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

/** Правка агента в реестре; сменился проект — каталог переезжает. Агент должен быть остановлен. */
export function saveAgentChanges(config, id, changes, { env = process.env, path = configPath(env) } = {}) {
  const before = config.agents.find((a) => a.id === id);
  const next = updateAgent(config, id, changes);
  const from = stateDirOf(before, env);
  const to = stateDirOf(next.agents.find((a) => a.id === id), env);
  const moving = from !== to && existsSync(from);
  if (moving) moveAgentDir(from, to);
  let saved;
  try { saved = saveConfig(next, path); } catch (error) {
    if (moving) moveAgentDir(to, from);
    throw error;
  }
  if (moving) rewriteRecords([to], [[from, to]]);
  return saved;
}
