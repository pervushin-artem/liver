// Действия агента в чате Telegram, одинаковые у роутера чатов Claude (react, edit_message,
// make_pdf, reply) и моста Codex (TelegramReact, TelegramEditMessage, MakePdf, ответ ходом).
// Кто может действовать в каком чате, решает отправитель; здесь — то, как действие делается.
//
// Плагин Telegram Claude (общий режим) — чужой код: те же правила в нём держит вставка
// console-core/plugin-reply-patch.mjs, своим текстом (edit v2, video v6, animation v1).

import { extname } from "node:path";

/** Ролики, которые по выбору агента уходят плеером в чате (sendVideo), а не документом. */
export const VIDEO_EXTS = Object.freeze([".mp4", ".m4v", ".mov"]);

/** Картинки: уходят фото (sendPhoto), подряд — альбомом (sendMediaGroup). */
export const PHOTO_EXTS = Object.freeze([".jpg", ".jpeg", ".png", ".webp"]);

/**
 * GIF — анимацией (sendAnimation): sendPhoto оставил бы от него один первый кадр. В альбом не
 * входит: sendMediaGroup анимаций не принимает.
 */
export const ANIMATION_EXTS = Object.freeze([".gif"]);

/**
 * Как файл уходит в чат по расширению: "photo", "animation", "video" (ролик: плеером или
 * документом — решает выбор агента у отправителя) или "document".
 */
export function fileKindOf(fileName) {
  const ext = extname(String(fileName ?? "")).toLowerCase();
  if (PHOTO_EXTS.includes(ext)) return "photo";
  if (ANIMATION_EXTS.includes(ext)) return "animation";
  if (VIDEO_EXTS.includes(ext)) return "video";
  return "document";
}

/** Реакция для setMessageReaction: пустой emoji снимает реакцию, а не ставит пустую. */
export function reactionOf(emoji) {
  const value = String(emoji ?? "").trim();
  return value ? [{ type: "emoji", emoji: value }] : [];
}

/** HTML для PDF: только .html или .htm — печатается страница, а не что угодно. */
export function assertHtmlFile(fileName) {
  if (!/\.html?$/i.test(String(fileName ?? ""))) throw new Error("нужен файл .html");
}

/**
 * Имя PDF без пути и расширения: из имени, которое дал агент (буквы, цифры, «._ -», до 80
 * знаков, без точек в начале), иначе — из имени HTML.
 */
export function pdfTitle(name, htmlFileName) {
  // Сначала пробелы по краям: иначе « .env» дал бы скрытый .env.pdf, а «x.pdf » — x.pdf.pdf.
  const asked = String(name ?? "").trim().replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^[.\s]+/, "").slice(0, 80).replace(/\.pdf$/i, "").trim();
  return asked || String(htmlFileName ?? "").replace(/\.html?$/i, "");
}

const errorText = (error) => String(error?.message ?? error);

/**
 * Правка своего сообщения. call(method, payload) — JSON-метод Bot API отправителя. media —
 * известно, что это подпись к файлу (editMessageCaption сразу); не известно — сначала текст,
 * а на «no text in the message» — подпись. parseMode "MarkdownV2" не разобрался («can't parse
 * entities») — тот же текст обычным, как у финального ответа. → ответ последнего вызова.
 */
export async function editOwnMessage(call, { chatId, messageId, text, parseMode, media = false }) {
  const send = (caption, mode) => call(caption ? "editMessageCaption" : "editMessageText", {
    chat_id: chatId, message_id: messageId, ...(caption ? { caption: text } : { text }), ...(mode ? { parse_mode: mode } : {}),
  });
  const edit = async (mode) => {
    try { return await send(media, mode); } catch (error) {
      if (media || !/no text in the message/i.test(errorText(error))) throw error;
      return send(true, mode);
    }
  };
  if (!parseMode) return edit(undefined);
  try { return await edit(parseMode); } catch (error) {
    if (!/can't parse entities/i.test(errorText(error))) throw error;
    return edit(undefined);
  }
}
