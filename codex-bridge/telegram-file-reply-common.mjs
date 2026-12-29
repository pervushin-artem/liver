// Общее отправки файлов в Telegram из моста Codex (telegram-file-reply.mjs, альбом —
// telegram-album-reply.mjs, отложенные файлы хода — telegram-pending-files.mjs): пределы
// альбома и хода, проверка аргументов и хода, что уже ушло и что под сомнением.
import { basename } from "node:path";

import { fileKindOf } from "../console-core/telegram-chat-actions.mjs";

// Отметка квитанции — то, что не даёт отправить файл дважды; не записалась — строка в
// журнале, а не тишина (ход идёт дальше, как и прежде).
export function receiptMarkFailed(error) {
  console.warn(`[файлы] отметка отправки не записана: ${error instanceof Error ? error.message : String(error)}`);
}

// Альбом — сообщение из нескольких фото (sendMediaGroup). Telegram берёт от 2 до 10 штук.
// Без него серия картинок уходила десятком сообщений, и агент склеивал её в коллаж.
export const ALBUM_MAX_ITEMS = 10;
// Потолок файлов за ход: защита от потока сообщений. Альбом считается по числу картинок.
export const MAX_FILES_PER_TURN = 30;

/** Картинка альбома — то, что уходит фото (console-core/telegram-chat-actions.mjs); GIF — нет, он анимация. */
export function isAlbumPhoto(fileName) {
  return fileKindOf(fileName) === "photo";
}


export function telegramReplyMessageId(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

export function shouldRetryPhotoAsDocument(error) {
  const message = error instanceof Error ? error.message : String(error);
  // A transport error can be ambiguous: Telegram may have accepted the photo
  // before the connection died. Retry only after an explicit 4xx rejection.
  const status = Number(error?.telegramHttpStatus);
  if (Number.isInteger(status)) return status >= 400 && status < 500;
  return /^Telegram send(?:Photo|Animation|Video) failed: (?:Bad Request\b|Request Entity Too Large\b|Unauthorized\b|Forbidden\b|Not Found\b|Conflict\b|Too Many Requests\b|HTTP 4\d\d\b)/i.test(message);
}

export function telegramDeliveryMayBeUncertain(error) {
  const status = Number(error?.telegramHttpStatus);
  if (Number.isInteger(status) && status >= 400 && status < 500) return false;
  if (error?.code && ["ENOENT", "EACCES", "EPERM", "EISDIR", "EMFILE", "ENFILE"].includes(error.code)) return false;
  return true;
}

export function requiredString(value, field, maxLength) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} обязателен`);
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new Error(`${field} длиннее ${maxLength} символов`);
  return normalized;
}

export function ensureTurnMatches(params, context) {
  if (!context) throw new Error("нет активного Telegram-хода");
  if (context.suppressDelivery) throw new Error("доставка этого хода остановлена");
  if (!context.id) throw new Error("нет активного Telegram-хода");
  if (!context.threadId || params.threadId !== context.threadId) throw new Error("вызов относится не к активному thread");
}

export function initializeDeliveryState(context) {
  if (!(context.deliveredFiles instanceof Set)) context.deliveredFiles = new Set();
  if (!(context.deliveryResults instanceof Map)) context.deliveryResults = new Map();
  if (!(context.deliveryResultsByFile instanceof Map)) context.deliveryResultsByFile = new Map();
  if (!(context.uncertainDeliveryFiles instanceof Map)) context.uncertainDeliveryFiles = new Map();
  if (!context.deliveryChain || typeof context.deliveryChain.then !== "function") {
    context.deliveryChain = Promise.resolve();
  }
}

export function normalizePreparedFile(value) {
  if (typeof value === "string" && value) {
    return { canonicalPath: value, fileName: basename(value), sha256: null };
  }
  if (!value || typeof value !== "object" || typeof value.canonicalPath !== "string") {
    throw new Error("валидатор исходящего файла не вернул canonicalPath");
  }
  return value;
}

export function preparedFileIdentity(preparedFile) {
  const hash = /^[a-f0-9]{64}$/i.test(String(preparedFile.sha256 || ""))
    ? String(preparedFile.sha256).toLowerCase()
    : null;
  return hash ? JSON.stringify([preparedFile.canonicalPath, hash]) : preparedFile.canonicalPath;
}

export function receiptReference(receipt) {
  return {
    chatId: receipt.chatId,
    idempotencyKey: receipt.idempotencyKey,
    payloadFingerprint: receipt.payloadFingerprint,
    effectFingerprint: receipt.effectFingerprint,
    reservationId: receipt.reservationId,
  };
}

export function rememberSent(context, fileIdentity, caption, ack, requestSignature) {
  context.deliveredFiles.add(fileIdentity);
  context.deliveryResultsByFile.set(fileIdentity, { caption, ack });
  context.deliveryResults.set(ack.idempotencyKey, { status: "sent", requestSignature, ack });
}

export function rememberUncertain(
  context,
  fileIdentity,
  canonicalPath,
  caption,
  idempotencyKey,
  reason,
  requestSignature,
) {
  const uncertain = { filePath: canonicalPath, caption, idempotencyKey, reason };
  context.uncertainDeliveryFiles.set(fileIdentity, uncertain);
  context.deliveryResults.set(idempotencyKey, { status: "uncertain", requestSignature, uncertain });
  return uncertain;
}
