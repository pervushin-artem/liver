// Исход отправки в Telegram — одно правило для всех, кто шлёт ответы агента: роутер чатов
// (claude-router/router-reply.mjs), мост Codex (codex-bridge/telegram-outbound.mjs) и
// Telegram-плагин общего режима (вставка delivery, console-core/plugin-patch-delivery.mjs).
//
// Отправить то же другим видом (видео — документом, альбом — по одной) можно, только когда Telegram
// не принял сам файл: после обрыва сообщение могло дойти, и человек получил бы его дважды, а
// «подождите», чужой токен или закрытый чат другой вид не исправит.
//
// Модуль вшивается в плагин текстом целиком: без import и без типов TypeScript.

const statusOf = (error) => [error?.error_code, error?.errorCode, error?.telegramHttpStatus].find((code) => Number.isInteger(code));

/**
 * Telegram ответил отказом (4xx): сообщения в чате точно нет. Код — из ошибки grammy
 * (error_code) или нашего клиента (errorCode, telegramHttpStatus). Сбой на стороне Telegram
 * (5xx), ответ без разбора и обрыв сети — не отказ: сообщение могло дойти.
 */
function telegramRefused(error) {
  const status = statusOf(error);
  return status >= 400 && status < 500;
}

/** Telegram не принял сам файл (400 — вид или размеры, 413 — велик): другой вид может пройти. */
export function telegramFileRejected(error) {
  const status = statusOf(error);
  return status === 400 || status === 413;
}

/**
 * Отправка сорвалась, а прежнее сообщение осталось в чате (ролик без размеров не удалился):
 * ids — их номера (поле sentIds). Кода Telegram у такой ошибки нет, чем бы она ни была вызвана: это не
 * отказ и не «точно не ушло», и ни другим видом, ни ещё раз ответ не уходит.
 */
export function leftInChat(error, ids) {
  return Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: error }), { sentIds: ids });
}

/** Ошибка leftInChat словами: её читает и агент (инструмент), и человек — частью сообщения панели о файлах. */
export const leftInChatText = (t, error) => t("telegram.left_in_chat", { ids: error.sentIds.join(", "), reason: error.message });

/** Обрыв до ответа Telegram («fetch failed»). Запрос мог уже уйти: не задвоит только isConnectFailure. */
export const isNetworkFailure = (error) => error instanceof TypeError && /fetch failed/i.test(error.message);

// Последние два — коды Bun: в нём работает плагин.
const CONNECT_CODES = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT", "ConnectionRefused", "FailedToOpenSocket"];
const notConnected = (e) => CONNECT_CODES.includes(e?.code) || (e?.code === "ETIMEDOUT" && e.syscall === "connect");

/**
 * Соединение не состоялось: запрос Telegram точно не получил, и повтор сообщения не задвоит.
 * Обрыв уже открытого соединения (ECONNRESET, «other side closed») даёт тот же «fetch failed», но
 * сюда не входит. Несколько адресов сервера — отказать должны все (AggregateError).
 */
export function isConnectFailure(error) {
  if (!isNetworkFailure(error)) return false;
  const { cause } = error;
  return (Array.isArray(cause?.errors) && cause.errors.length ? cause.errors : [cause]).every(notConnected);
}

/**
 * Сообщения в чате точно нет: отказ Telegram или соединение не состоялось. grammy кладёт
 * ошибку сети в поле error своей HttpError.
 */
export function telegramNotSent(error) {
  return telegramRefused(error) || isConnectFailure(error) || notConnected(error?.error) || isConnectFailure(error?.error);
}

/**
 * Ошибка оборвавшегося ответа — словами для агента: что уже в чате и можно ли повторить. Без
 * этого агент слал весь ответ заново, и человек получал ушедшие части дважды.
 * sent — номера ушедших сообщений, t — переводчик (locales/<язык>/common.json, telegram.reply_…).
 */
export function partialReplyText(t, sent, error) {
  const reason = error instanceof Error ? error.message : String(error);
  const notes = [];
  if (sent.length) notes.push(t("telegram.reply_partial", { count: sent.length, ids: sent.join(", ") }));
  if (!telegramNotSent(error)) notes.push(t("telegram.reply_unconfirmed"));
  return notes.length ? `${notes.join(" ")} ${t("telegram.reply_reason", { reason })}` : reason;
}
