// Окружение без переменных другого агента и сессии Claude (docs/БЕЗОПАСНОСТЬ.md, «Чужие переменные
// окружения»). Список — console-core/agent-env.json, его же читает panel/agent-env.ps1.

import { fileURLToPath } from "node:url";

import { readJsonRequired } from "../fsutil.mjs";

const RULES = readJsonRequired(fileURLToPath(new URL("../agent-env.json", import.meta.url)));

/** Образец имени: целиком или начало со «*» в конце; регистр не важен, как у Windows. */
const matches = (name, pattern) => (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern);

function foreign(names, groups) {
  const patterns = groups.flatMap((group) => RULES[group]);
  return names.filter((name) => {
    const upper = name.toUpperCase();
    return !RULES.keep.includes(upper) && patterns.some((pattern) => matches(upper, pattern));
  });
}

function without(env, groups) {
  const drop = new Set(foreign(Object.keys(env), groups));
  return Object.fromEntries(Object.entries(env).filter(([name]) => !drop.has(name)));
}

/**
 * Окружение без токенов и переменных ДРУГОГО агента и его метки: служба, поднятая из сессии агента,
 * отдала бы их всем. Пути консоли, вход и настройки машины остаются.
 */
export const agentEnv = (env) => without(env, ["agent", "starter"]);

/** Окружение без переменных сессии Claude, из которой запустили панель: с ними агент — «дочерняя сессия», без канала Telegram. */
export const scrubbedEnv = (env) => without(env, ["session"]);

/** Сам лаунчер: убрать чужое из своего окружения на месте. То, что дал ему запустивший (starter), остаётся. */
export function dropForeignEnv(env) {
  for (const name of foreign(Object.keys(env), ["agent"])) delete env[name];
}
