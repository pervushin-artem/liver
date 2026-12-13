// Место каталога агента при раскладке по проектам (console-core/paths.mjs, projectsRoot):
// каталог следует за агентом в другой проект. При прежней раскладке путь от проекта не
// зависит, и делать здесь нечего.

import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { saveConfig, updateAgent } from "./config.mjs";
import { TextError } from "./i18n.mjs";
import { configPath, projectsRoot, stateDirOf } from "./paths.mjs";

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
  if (!root || existsSync(target) || !existsSync(root) || !target.startsWith(root)) return target;
  const left = readdirSync(root).map((project) => join(root, project, agent.id)).find((dir) => existsSync(dir));
  if (left) moveAgentDir(left, target);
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
  try { return saveConfig(next, path); } catch (error) {
    if (moving) moveAgentDir(to, from);
    throw error;
  }
}
