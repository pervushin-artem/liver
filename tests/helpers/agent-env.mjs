// Переменные сессии агента панели (TELEGRAM_*, AGENT_*): тест, унаследовавший их, проверял бы
// у агента не то же, что на чистой машине. Без побочных действий при загрузке: снимает их из
// process.env tests/fixtures/clean-agent-env.mjs, из окружения сервера — helpers/clean-machine.mjs.
export const AGENT_ENV = /^(TELEGRAM_|AGENT_)/i;
