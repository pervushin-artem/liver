// Что секретарь понял из сообщения собеседника.
//
// Секретарь отвечает от имени живого человека, поэтому отвечать на то, чего он не видел
// (голосовое, фото, опрос), нельзя: такое сообщение получает владелец (его решение,
// 30.11.2026). В историю попадает каждое сообщение: иначе на следующее «ну что?»
// модель ответила бы так, будто голосового не было.

import { describeMessage, messageKind, messageText } from "../console-core/telegram-content.mjs";

const MEDIA = {
  photo: "фото", video: "видео", animation: "GIF", document: "файл", voice: "голосовое сообщение",
  audio: "аудио", video_note: "видеокружок", sticker: "стикер",
};

// Из разметки — только ссылки: жирный и курсив модель могла бы повторить в ответе, и
// собеседник увидел бы звёздочки.
const onlyLinks = (entities) => (Array.isArray(entities) ? entities.filter((e) => e?.type === "text_link") : undefined);

/**
 * @returns {{text:string, answerable:boolean}|null} text — запись в историю; answerable —
 *   секретарь вправе отвечать сам. null — служебное событие, не реплика человека.
 */
export function readIncoming(message) {
  const kind = messageKind(message);
  if (!kind) return null;
  const media = MEDIA[kind];
  const words = String(message.text ?? message.caption ?? "").trim();
  if (words) {
    const text = messageText({ ...message, entities: onlyLinks(message.entities), caption_entities: onlyLinks(message.caption_entities) }).trim();
    return { text: kind === "text" ? text : `${text}\n[к сообщению приложено: ${media ?? kind}; содержание вложения недоступно]`, answerable: true };
  }
  return { text: media ? `[${media}; содержание недоступно]` : describeMessage(message).text, answerable: false };
}
