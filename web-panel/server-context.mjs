// Общее для модулей веб-панели (web-panel/server.mjs собирает их): окружение, часы, язык
// ответов, журнал сбоев, реестр и поиск агента. Модулю это приходит объектом ctx.

import { join } from "node:path";

import { configPath, emptyConfig, loadConfig, stateDirOf } from "../console-core/index.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { consoleHome } from "../console-core/paths.mjs";
import { maskSecrets } from "../console-core/agent-status.mjs";
import { openRestartLog } from "./restart-log.mjs";
import { HttpError } from "./server-errors.mjs";

// Веб-панель — всегда оператор: вошли одноразовой ссылкой с ярлыка. Переменная агента,
// унаследованная процессом сервера, его права не сужает и не расширяет.
export const OPERATOR = { kind: "operator" };

export function createContext({ env, clock, platform, logError }) {
  // Сбои обработчиков — в server.log каталога консоли (открывается при первом сбое): stdout и
  // stderr сервера никуда не ведут (open.mjs). Токены и ключи в тексте ошибки — замаскированы.
  // Журнал ограничен и во время работы (больше 256 КБ — в server.log.1), а та же ошибка того
  // же обработчика в пределах минуты не пишется снова: опрос страницы повторяет запрос.
  let serverLog = null;
  const failed = (where, text) => (logError ?? (serverLog ??= openRestartLog(join(consoleHome(env), "server.log"), { repeatMs: 60_000 })))(where, maskSecrets(text));
  // Ответы сервера — на языке панели (console-core/i18n.mjs): он один на машину.
  const tr = (key, params) => panelTranslator(env)(key, params);
  const path = configPath(env);
  const loadOrEmpty = () => loadConfig(path) ?? emptyConfig();

  function findAgent(id) {
    const config = loadOrEmpty();
    const agent = config.agents.find((a) => a.id === id);
    if (!agent) throw new HttpError(404, tr("server.no_agent", { id }));
    return { config, agent, stateDir: stateDirOf(agent, env), engine: agent.engine };
  }

  return { env, clock, platform, failed, tr, path, loadOrEmpty, findAgent };
}
