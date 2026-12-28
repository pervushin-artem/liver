// Тест не должен зависеть от того, где его запустили. Сессия агента панели несёт
// TELEGRAM_ACCESS_MODE=static, снимок одобренного списка, номер владельца и пути
// панели (TELEGRAM_*, AGENT_*): унаследованные кодом или дочерним процессом, они
// меняют решения защиты, и тест у агента и на чистой машине проверял бы разное.
// Импортировать ПЕРВЫМ: модули ниже могут прочитать окружение при загрузке.

import { AGENT_ENV } from "../helpers/agent-env.mjs";

export { AGENT_ENV };

export function stripAgentEnv(env = process.env) {
  for (const name of Object.keys(env)) if (AGENT_ENV.test(name)) delete env[name];
  return env;
}

stripAgentEnv();
