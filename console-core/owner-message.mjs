// Сообщение панели владельцу в чат агента — ботом этого агента и без участия самого агента
// (он может быть остановлен). Одно место для всех, кто так пишет: копии писем агентов
// (agent-mail-copy.mjs), сообщения о паузе (pause-notice.mjs), итоги дел панели (web-panel/liver-job.mjs)
// и вопросы о них (liver-ask.mjs).
//
// Только sendMessage: getUpdates отобрал бы у агента его сообщения. Адресат — личка владельца
// (owner-chat.mjs), никогда не группа. Отправленное попадает в архив чата (chat-log.mjs), как у
// самого движка: агент видит в истории то же, что человек. Токен наружу не выходит ни в
// ошибке, ни в журнале.

import { chatLogFile, chatLogRoot, createChatLog } from "./chat-log.mjs";
import { openCodexTokenAsync } from "./codex-token.mjs";
import { engineOfAgent } from "./engines.mjs";
import { readBotToken } from "./envfile.mjs";
import { readProjection } from "./guard.mjs";
import { operatorChatOf, ownerChatOf } from "./owner-chat.mjs";
import { stateDirOf } from "./paths.mjs";
import { TelegramError, apiBaseFromEnv, createTelegramApi } from "./telegram-api.mjs";
import { isConnectFailure } from "./telegram-delivery.mjs";
import { TELEGRAM_TEXT_LIMIT, chunkText } from "./telegram-text.mjs";

const SEND_TIMEOUT_MS = 10_000;

/**
 * Не отправлено. message — без токена и адреса. kind — что это значит для повтора:
 *   "nobody"    — писать некому или нечем (нет лички владельца, токена), Telegram не спрашивали;
 *   "refused"   — Telegram отказал: повтор ничего не даст;
 *   "flood"     — 429, повторить не раньше retryAfterMs;
 *   "network"   — соединение не состоялось, повтор не задвоит;
 *   "uncertain" — ответа не дождались: сообщение могло дойти, повтор задвоил бы.
 */
export class OwnerMessageError extends Error {
  constructor(message, kind, retryAfterMs = 0) {
    super(message);
    this.name = "OwnerMessageError";
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

function sendFailure(error) {
  if (error instanceof TelegramError) {
    // 200 без понятного тела: сообщение, скорее всего, принято.
    const kind = error.status === 429 ? "flood" : error.status >= 400 ? "refused" : "uncertain";
    return new OwnerMessageError(`HTTP ${error.status}`, kind, error.retryAfter * 1000);
  }
  return new OwnerMessageError(`network ${error.name}`, isConnectFailure(error) ? "network" : "uncertain"); // наружу только класс ошибки
}

const agentToken = (agent, stateDir, env) => (engineOfAgent(agent).tokenStore === "codex-token" ? openCodexTokenAsync(stateDir, { env }) : readBotToken(stateDir));

/** Куда писать владельцу агента любого движка (agent — { id, engine, project }). tokenOf — подмена в тестах. */
export function ownerTarget(agent, env = process.env, { tokenOf } = {}) {
  const stateDir = stateDirOf(agent, env);
  return { chat: ownerChatOf(agent, env), openToken: () => (tokenOf ? tokenOf(agent) : agentToken(agent, stateDir, env)), logDir: chatLogRoot(agent.engine, stateDir) };
}

/** Куда писать оператору секретаря (id — имя его каталога). Архива чата у секретаря нет. */
export function operatorTarget(id, env = process.env) {
  return { chat: operatorChatOf(id, env), openToken: () => String(readProjection("secretary", id, { env }).raw?.token ?? "").trim(), logDir: null };
}

/** Bot API бота агента с записью отправленного в архив чата; нечем — OwnerMessageError. target — ownerTarget. */
export async function ownerApi({ openToken, logDir }, { env = process.env, fetchImpl } = {}) {
  const token = await openToken();
  if (!token) throw new OwnerMessageError("no token", "nobody");
  // Подмена адреса — только в тестах и на петле; иначе отказ, а не токен на чужой сервер.
  const base = apiBaseFromEnv(env);
  // Тот же архив, что пишет движок: у Codex он в state — иначе сообщения нет в истории чата агента.
  const chatLog = logDir ? createChatLog({ fileFor: (id) => chatLogFile(logDir, id) }) : null;
  try { return createTelegramApi(token, { base, ...(fetchImpl ? { fetchImpl } : {}), onResult: (...sent) => chatLog?.called(...sent) }); }
  catch { throw new OwnerMessageError("no token", "nobody"); } // токен не того вида — как его нет
}

/**
 * Отправить text (длинный — частями). silent — без звука; replyMarkup — кнопки под последней частью. Ответ —
 * номер последнего сообщения. Не вышло — OwnerMessageError.
 */
export async function sendToOwner(target, text, { env = process.env, fetchImpl, silent = true, replyMarkup = null } = {}) {
  const { chat } = target;
  if (!/^\d{1,20}$/.test(chat)) throw new OwnerMessageError("no owner chat", "nobody");
  const tg = await ownerApi(target, { env, fetchImpl });
  const parts = text ? chunkText(text, TELEGRAM_TEXT_LIMIT, "newline") : [];
  let messageId = null;
  for (const [i, part] of parts.entries()) {
    const buttons = replyMarkup && i === parts.length - 1 ? { reply_markup: replyMarkup } : {};
    try {
      const sent = await tg.call("sendMessage", { chat_id: chat, text: part, disable_notification: silent, link_preview_options: { is_disabled: true }, ...buttons }, { timeoutMs: SEND_TIMEOUT_MS });
      messageId = Number(sent?.message_id) || null;
    } catch (error) { throw sendFailure(error); }
  }
  return messageId;
}
