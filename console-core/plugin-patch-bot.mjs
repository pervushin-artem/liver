// Правки работы бота в server.ts Telegram-плагина Claude: пауза по требованию Telegram (429) и
// сверенный список доступа (корень правок — console-core/plugin-reply-patch.mjs;
// карта модулей — docs/ЧАТЫ.md, «Код правки плагина»).

// Пауза по требованию Telegram (24.11.2026). На 429 Telegram отвечает «повторите через N
// секунд», и каждый запрос раньше срока продлевает запрет. Цикл опроса плагина ждал
// 1…15 с при запрете в 32 с и не выходил из него никогда: только что заведённый бот не
// слышал сообщений, пока цикл не разорвали. Правка — ждать не меньше retry_after.
export const FLOOD_MARK = "agent-console: flood wait v1";
const FLOOD_ANCHOR = "      const delay = Math.min(1000 * attempt, 15000)\n";
const FLOOD_INSERT = [
  `      // ${FLOOD_MARK} (agent-console/console-core/plugin-reply-patch.mjs)`,
  "      const floodWait = err instanceof GrammyError && err.error_code === 429 ? Number(err.parameters?.retry_after ?? 0) : 0",
  "      const delay = Math.max(Math.min(1000 * attempt, 15000), Number.isFinite(floodWait) && floodWait > 0 ? (floodWait + 1) * 1000 : 0)",
  "",
].join("\n");

export function applyFloodPatch(source) {
  if (source.includes(FLOOD_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const anchor = FLOOD_ANCHOR.replaceAll("\n", eol);
  const at = source.indexOf(anchor);
  if (at < 0 || source.indexOf(anchor, at + 1) >= 0) return { text: source, state: "no-anchor" };
  return { text: source.slice(0, at) + FLOOD_INSERT.replaceAll("\n", eol) + source.slice(at + anchor.length), state: "patched" };
}

// При 2FA плагин читает список доступа один раз за СВОЙ запуск, а сверен он при запуске
// агента: отдельно перезапущенный плагин взял бы непроверенный файл. Кто допущен — из
// окружения лаунчера (approved-access.mjs), из файла — только оформление ответов.
// Повреждённое значение роняет плагин: лучше молчать, чем пустить лишнего.
export const ACCESS_MARK = "agent-console: approved access v1";
const ACCESS_FROM = "      const a = readAccessFile()\n      if (a.dmPolicy === 'pairing') {\n";
const ACCESS_TO = [
  `      // ${ACCESS_MARK} (agent-console/console-core/plugin-reply-patch.mjs)`,
  "      const a: Access = { ...readAccessFile(), ...JSON.parse(process.env.TELEGRAM_APPROVED_ACCESS || '{}') }",
  "      if (a.dmPolicy === 'pairing') {",
  "",
].join("\n");

export function applyAccessPatch(source) {
  if (source.includes(ACCESS_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const anchor = ACCESS_FROM.replaceAll("\n", eol);
  const parts = source.split(anchor);
  if (parts.length !== 2) return { text: source, state: "no-anchor" };
  return { text: parts.join(ACCESS_TO.replaceAll("\n", eol)), state: "patched" };
}
