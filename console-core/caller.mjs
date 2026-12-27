// Кто запускает команду владельца: агент на слабой модели (trust "weak" таблицы движков) или
// нет. Слабая модель выполняет внедрённые команды (спайк 2: 4B исполнила подложенный
// `guard-cli grant` 5 раз из 5), поэтому команды, которые меняют доступы, реестр, 2FA и
// сервер моделей, такому агенту отказывают сами, а не только памяткой (PLAN 1.5).
//
// Как узнаём. Лаунчеры ставят сессии агента AGENT_CONSOLE_AGENT_ID и AGENT_CONSOLE_ENGINE
// (движок), мост Codex пропускает обе переменные командам модели (child-env.mjs). Слабый —
// если слабый движок назван в переменной ИЛИ агент с этим id в реестре — на слабом движке:
// подменить одну из двух мало.
//
// Предел честно: переменные окружения процесс той же учётной записи может снять или
// подменить. Это защита от послушной слабой модели, а не граница: граница — песочница
// (на Windows она закрывает запись в каталог консоли, а запрет чтения не исполняет,
// docs/БЕЗОПАСНОСТЬ.md, «Агент на локальной модели»).

import { loadConfig } from "./config.mjs";
import { engineOf, isEngine } from "./engines.mjs";
import { TextError } from "./i18n.mjs";
import { configPath } from "./paths.mjs";

/** Переменная движка сессии агента: ставят лаунчеры, видят команды агента. */
export const ENGINE_ENV = "AGENT_CONSOLE_ENGINE";

const weak = (engine) => isEngine(engine) && engineOf(engine).trust === "weak";

/**
 * Слабый ли вызывающий. → { id, engine } | null. config — реестр (для тестов); без него
 * читается реестр панели, а не прочитался (на Linux и macOS каталог консоли песочнице
 * закрыт) — решает переменная движка.
 */
export function weakCaller(env = process.env, { config } = {}) {
  const id = String(env.AGENT_CONSOLE_AGENT_ID ?? "").trim();
  const engine = String(env[ENGINE_ENV] ?? "").trim();
  if (weak(engine)) return { id, engine };
  if (!id) return null;
  let agents = [];
  try { agents = (config === undefined ? loadConfig(configPath(env)) : config)?.agents ?? []; } catch { agents = []; }
  const agent = agents.find((a) => a.id === id);
  return agent && weak(agent.engine) ? { id, engine: agent.engine } : null;
}

/** Отказ слабому вызывающему: TextError cli.caller.weak_refused. */
export function refuseWeakCaller(command, env = process.env, options = {}) {
  const caller = weakCaller(env, options);
  if (caller) throw new TextError("cli.caller.weak_refused", { agent: caller.id || "—", engine: caller.engine, command });
}
