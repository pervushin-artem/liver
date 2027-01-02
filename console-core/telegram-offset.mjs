// Смещение опроса Telegram (getUpdates, offset) — общее правило всех, кто опрашивает: мост Codex, роутер
// чатов, секретарь. Номера обновлений у каждого бота свои, поэтому рядом с сохранённым смещением лежит id
// бота — часть токена до двоеточия: она не секрет, сам токен на диск не пишется. Судить по одним номерам
// нельзя: на смещение чуть дальше номеров нового бота Telegram отвечает пустотой, и сообщения пропали бы молча.

/** id бота из токена; не похоже на токен — "": в файл состояния такое попасть не должно. */
export const botIdOf = (token) => /^(\d+):/.exec(String(token ?? ""))?.[1] ?? "";

/**
 * С какого номера опрашивать. record — сохранённое {offset, botId}; запись без botId — своя.
 * otherBot — боту сменили токен на другого бота: смещение с нуля. botId в ответе записать рядом со смещением.
 */
export function offsetForBot(record, token) {
  const botId = botIdOf(token) || String(record?.botId ?? "");
  const otherBot = Boolean(record?.botId) && String(record.botId) !== botId;
  return { offset: otherBot ? 0 : Number(record?.offset) || 0, botId, otherBot };
}

/**
 * Тот же бот, а номера начались заново (Telegram делает так после долгого простоя): всё полученное —
 * меньше запрошенного, так он отвечает, только когда такого номера ещё не было.
 */
export const numberingRestarted = (updates, offset) =>
  updates.length > 0 && updates.every((update) => Number(update?.update_id) < offset);
