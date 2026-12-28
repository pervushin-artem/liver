import { createHash } from "node:crypto";
import { basename, isAbsolute } from "node:path";

import { fileKindOf } from "../console-core/telegram-chat-actions.mjs";
import { TELEGRAM_CAPTION_LIMIT } from "../console-core/telegram-text.mjs";
import {
  fingerprintTelegramEffect,
  fingerprintTelegramPayload,
  TELEGRAM_RECEIPT_STATES,
} from "./telegram-receipt-store.mjs";

// Отметка квитанции — то, что не даёт отправить файл дважды; не записалась — строка в
// журнале, а не тишина (ход идёт дальше, как и прежде).
function receiptMarkFailed(error) {
  console.warn(`[файлы] отметка отправки не записана: ${error instanceof Error ? error.message : String(error)}`);
}

export const TELEGRAM_FILE_REPLY_TOOL_VERSION = "telegram-file-reply-v3";

// Dynamic app-server tool. Unlike a final response attachment, this call blocks
// until Telegram has acknowledged one concrete file message. Keeping the
// contract to one file makes the caption-to-file relationship unambiguous.
export const TELEGRAM_FILE_REPLY_TOOL = Object.freeze({
  type: "function",
  name: "TelegramFileReply",
  description:
    "Немедленно отправить оператору один готовый локальный файл с подписью во время активного хода и дождаться подтверждения Telegram. Используй для каждого готового результата отдельно; после успешного ответа не добавляй этот файл повторно в files финального ответа.",
  inputSchema: {
    type: "object",
    properties: {
      filePath: {
        type: "string",
        minLength: 1,
        description: "Абсолютный путь к одному готовому файлу в разрешённом каталоге отправки.",
      },
      caption: {
        type: "string",
        minLength: 1,
        maxLength: TELEGRAM_CAPTION_LIMIT,
        description: `Подпись, однозначно объясняющая, что это за файл. Не больше ${TELEGRAM_CAPTION_LIMIT} символов.`,
      },
      asDocument: {
        type: "boolean",
        description: "true — отправить картинку или ролик документом: картинку без сжатия Telegram, ролик файлом для скачивания (исходник). По умолчанию картинки уходят фото с предпросмотром, ролики .mp4, .m4v и .mov — видео с плеером прямо в чате.",
      },
      videoNote: {
        type: "boolean",
        description: "true — отправить ролик кружком (видеосообщением): мост сам обрежет его до квадрата по центру и перекодирует. До 60 секунд; длиннее — вырежи кусок или раздели на части. Подпись у кружка в Telegram не показывается.",
      },
      idempotencyKey: {
        type: "string",
        minLength: 1,
        maxLength: 200,
        pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$",
        description: "Стабильный ключ этой попытки доставки; повтор с тем же файлом и подписью не отправит его второй раз, в том числе после перезапуска моста.",
      },
    },
    required: ["filePath", "caption", "idempotencyKey"],
    additionalProperties: false,
  },
});

// Альбом — сообщение из нескольких фото (sendMediaGroup). Telegram берёт от 2 до 10 штук.
// Без него серия картинок уходила десятком сообщений, и агент склеивал её в коллаж.
export const ALBUM_MAX_ITEMS = 10;
// Потолок файлов за ход: защита от потока сообщений. Альбом считается по числу картинок.
export const MAX_FILES_PER_TURN = 30;

/** Картинка альбома — то, что уходит фото (console-core/telegram-chat-actions.mjs); GIF — нет, он анимация. */
export function isAlbumPhoto(fileName) {
  return fileKindOf(fileName) === "photo";
}

export const TELEGRAM_ALBUM_REPLY_TOOL = Object.freeze({
  type: "function",
  name: "TelegramAlbumReply",
  description:
    "Немедленно отправить оператору альбом — от 2 до 10 картинок одним сообщением с общей подписью, как пачку фото в Telegram, — и дождаться подтверждения. Для серии картинок (варианты, обложки, раскадровка) используй его, а не коллаж и не отправку по одной. Только jpg/png/webp; GIF (уйдёт анимацией), документы и оригиналы без сжатия — TelegramFileReply.",
  inputSchema: {
    type: "object",
    properties: {
      filePaths: {
        type: "array",
        minItems: 2,
        maxItems: ALBUM_MAX_ITEMS,
        items: { type: "string", minLength: 1 },
        description: "Абсолютные пути картинок в разрешённом каталоге отправки, в порядке показа.",
      },
      caption: {
        type: "string",
        minLength: 1,
        maxLength: TELEGRAM_CAPTION_LIMIT,
        description: `Общая подпись альбома (видна под первой картинкой). Не больше ${TELEGRAM_CAPTION_LIMIT} символов.`,
      },
      idempotencyKey: {
        type: "string",
        minLength: 1,
        maxLength: 200,
        pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$",
        description: "Стабильный ключ этой отправки; повтор с теми же файлами и подписью не отправит альбом второй раз, в том числе после перезапуска моста.",
      },
    },
    required: ["filePaths", "caption", "idempotencyKey"],
    additionalProperties: false,
  },
});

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

function requiredString(value, field, maxLength) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} обязателен`);
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new Error(`${field} длиннее ${maxLength} символов`);
  return normalized;
}

function ensureTurnMatches(params, context) {
  if (!context) throw new Error("нет активного Telegram-хода");
  if (context.suppressDelivery) throw new Error("доставка этого хода остановлена");
  if (!context.id) throw new Error("нет активного Telegram-хода");
  if (!context.threadId || params.threadId !== context.threadId) throw new Error("вызов относится не к активному thread");
}

function initializeDeliveryState(context) {
  if (!(context.deliveredFiles instanceof Set)) context.deliveredFiles = new Set();
  if (!(context.deliveryResults instanceof Map)) context.deliveryResults = new Map();
  if (!(context.deliveryResultsByFile instanceof Map)) context.deliveryResultsByFile = new Map();
  if (!(context.uncertainDeliveryFiles instanceof Map)) context.uncertainDeliveryFiles = new Map();
  if (!context.deliveryChain || typeof context.deliveryChain.then !== "function") {
    context.deliveryChain = Promise.resolve();
  }
}

function normalizePreparedFile(value) {
  if (typeof value === "string" && value) {
    return { canonicalPath: value, fileName: basename(value), sha256: null };
  }
  if (!value || typeof value !== "object" || typeof value.canonicalPath !== "string") {
    throw new Error("валидатор исходящего файла не вернул canonicalPath");
  }
  return value;
}

function preparedFileIdentity(preparedFile) {
  const hash = /^[a-f0-9]{64}$/i.test(String(preparedFile.sha256 || ""))
    ? String(preparedFile.sha256).toLowerCase()
    : null;
  return hash ? JSON.stringify([preparedFile.canonicalPath, hash]) : preparedFile.canonicalPath;
}

function receiptReference(receipt) {
  return {
    chatId: receipt.chatId,
    idempotencyKey: receipt.idempotencyKey,
    payloadFingerprint: receipt.payloadFingerprint,
    effectFingerprint: receipt.effectFingerprint,
    reservationId: receipt.reservationId,
  };
}

function rememberSent(context, fileIdentity, caption, ack, requestSignature) {
  context.deliveredFiles.add(fileIdentity);
  context.deliveryResultsByFile.set(fileIdentity, { caption, ack });
  context.deliveryResults.set(ack.idempotencyKey, { status: "sent", requestSignature, ack });
}

function rememberUncertain(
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

export async function executeTelegramFileReply({
  params,
  context,
  validateFile,
  sendFile,
  prepareVideoNote = null,
  receiptStore = null,
  deliveryMayBeUncertain = telegramDeliveryMayBeUncertain,
}) {
  ensureTurnMatches(params, context);
  if (typeof validateFile !== "function" || typeof sendFile !== "function") {
    throw new Error("TelegramFileReply настроен некорректно");
  }

  const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
    ? params.arguments
    : {};
  const filePath = requiredString(args.filePath, "filePath", 32_000);
  if (!isAbsolute(filePath)) throw new Error("filePath должен быть абсолютным путём");
  const caption = requiredString(args.caption, "caption", TELEGRAM_CAPTION_LIMIT);
  const idempotencyKey = requiredString(args.idempotencyKey, "idempotencyKey", 200);
  // Картинка документом — без сжатия Telegram. Отдельное действие: то же фото уже
  // могло уйти с предпросмотром, и вторая отправка оригиналом не должна считаться повтором.
  const asDocument = args.asDocument === true;
  const videoNote = args.videoNote === true;
  if (asDocument && videoNote) throw new Error("выбери одно: asDocument или videoNote");
  if (videoNote && typeof prepareVideoNote !== "function") throw new Error("отправка кружком не настроена");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(idempotencyKey)) {
    throw new Error("idempotencyKey содержит недопустимые символы");
  }
  initializeDeliveryState(context);
  context.midTurnFileReplyUsed = true;

  const work = context.deliveryChain.catch(() => {}).then(async () => {
    // The call may have waited behind another upload. Shutdown or /new can mark
    // the turn suppressed during that wait, so validate the trusted context
    // again before doing any work and immediately before the network effect.
    ensureTurnMatches(params, context);
    const preparedFile = normalizePreparedFile(await validateFile(filePath, context.threadId));
    const canonicalPath = preparedFile.canonicalPath;
    const fileIdentity = preparedFileIdentity(preparedFile);
    const requestSignature = JSON.stringify({ fileIdentity, caption, ...(asDocument ? { asDocument } : {}), ...(videoNote ? { videoNote } : {}) });
    const prior = context.deliveryResults.get(idempotencyKey);
    if (prior) {
      if (prior.requestSignature !== requestSignature) {
        throw new Error("idempotencyKey уже использован с другим файлом, содержимым или подписью");
      }
      if (prior.status === "uncertain") {
        throw new Error("предыдущая доставка не подтверждена; автоматический повтор подавлен, чтобы не создать дубликат");
      }
      return { ...prior.ack, replayed: true };
    }

    if (context.deliveryResultsByFile.size + context.uncertainDeliveryFiles.size >= MAX_FILES_PER_TURN) {
      throw new Error(`превышен лимит ${MAX_FILES_PER_TURN} файлов за один ход`);
    }

    const uncertainSameFile = context.uncertainDeliveryFiles.get(fileIdentity);
    if (uncertainSameFile && uncertainSameFile.caption !== undefined && uncertainSameFile.caption !== caption) {
      throw new Error("доставка этого файла уже имеет неопределённый результат; автоматический повтор подавлен");
    }
    const deliveredSameFile = asDocument || videoNote ? null : context.deliveryResultsByFile.get(fileIdentity);
    if (deliveredSameFile && deliveredSameFile.caption !== caption) {
      throw new Error("этот файл уже доставлен с другой подписью");
    }

    let durableReference = null;
    if (receiptStore) {
      if (!/^[a-f0-9]{64}$/i.test(String(preparedFile.sha256 || ""))) {
        throw new Error("без SHA-256 проверенных байтов нельзя создать durable receipt");
      }
      const payloadFingerprint = fingerprintTelegramPayload({
        canonicalPath,
        caption,
        fileSha256: preparedFile.sha256,
        ...(asDocument ? { asDocument } : {}),
        ...(videoNote ? { videoNote } : {}),
      });
      const effectFingerprint = fingerprintTelegramEffect({
        caption,
        fileSha256: preparedFile.sha256,
        scope: videoNote ? "video-note" : asDocument ? "document" : "",
      });
      const reservation = await receiptStore.reserve({
        chatId: context.chatId,
        idempotencyKey,
        payloadFingerprint,
        effectFingerprint,
      });
      if (!reservation.acquired) {
        const receipt = reservation.receipt;
        if (receipt.state === TELEGRAM_RECEIPT_STATES.SENT) {
          const ack = {
            delivered: true,
            filePath: canonicalPath,
            telegramMessageId: receipt.telegramMessageId,
            idempotencyKey,
            fileSha256: preparedFile.sha256,
          };
          rememberSent(context, fileIdentity, caption, ack, requestSignature);
          return { ...ack, replayed: true, durable: true };
        }
        const reason = receipt.reason || `durable receipt имеет состояние ${receipt.state}`;
        if (
          receipt.state === TELEGRAM_RECEIPT_STATES.SENDING
          || receipt.state === TELEGRAM_RECEIPT_STATES.INDETERMINATE
        ) {
          rememberUncertain(
            context,
            fileIdentity,
            canonicalPath,
            caption,
            idempotencyKey,
            reason,
            requestSignature,
          );
          throw new Error(
            `предыдущая доставка имеет неопределённый результат; автоматический повтор подавлен: ${reason}`,
          );
        }
        throw new Error(`доставка с этим idempotencyKey уже выполняется; повтор подавлен (${receipt.state})`);
      }
      durableReference = receiptReference(reservation.receipt);
    }

    // Durable lookup must happen before an in-memory same-file replay. This
    // lets the store atomically alias a new key to the already confirmed (or
    // indeterminate) effect, so that the new key remains safe after restart.
    if (context.uncertainDeliveryFiles.has(fileIdentity)) {
      throw new Error("доставка этого файла уже имеет неопределённый результат; автоматический повтор подавлен");
    }
    if (deliveredSameFile) {
      const ack = { ...deliveredSameFile.ack, idempotencyKey };
      context.deliveryResults.set(idempotencyKey, { status: "sent", requestSignature, ack });
      return { ...ack, replayed: true };
    }

    let telegramResult;
    let networkStarted = false;
    try {
      // Кружок собирается до обращения к Telegram: сбой ffmpeg — точно «не отправлено».
      const note = videoNote ? await prepareVideoNote(preparedFile) : null;
      ensureTurnMatches(params, context);
      if (durableReference) {
        try {
          await receiptStore.markSending(durableReference);
        } catch (error) {
          await receiptStore.markFailedBeforeSend(durableReference, {
            reason: error instanceof Error ? error.message : String(error),
          }).catch(receiptMarkFailed);
          throw error;
        }
        try {
          ensureTurnMatches(params, context);
        } catch (error) {
          await receiptStore.markFailedBeforeSend(durableReference, {
            reason: error instanceof Error ? error.message : String(error),
          }).catch(receiptMarkFailed);
          throw error;
        }
      }
      networkStarted = true;
      telegramResult = await sendFile(
        context.chatId,
        note ?? preparedFile,
        context.replyTo,
        note ? null : caption,
        { asDocument, videoNote: note },
      );
    } catch (error) {
      if (!networkStarted) {
        if (durableReference) {
          await receiptStore.markFailedBeforeSend(durableReference, {
            reason: error instanceof Error ? error.message : String(error),
          }).catch(receiptMarkFailed);
        }
        throw error;
      }
      if (deliveryMayBeUncertain(error)) {
        const reason = error instanceof Error ? error.message : String(error);
        if (durableReference) {
          await receiptStore.markIndeterminate(durableReference, { reason }).catch(receiptMarkFailed);
        }
        rememberUncertain(
          context,
          fileIdentity,
          canonicalPath,
          caption,
          idempotencyKey,
          reason,
          requestSignature,
        );
        throw new Error(
          `Telegram не подтвердил результат отправки; автоматический повтор подавлен, чтобы не создать дубликат: ${reason}`,
        );
      }
      if (durableReference) {
        await receiptStore.markFailedBeforeSend(durableReference, {
          reason: error instanceof Error ? error.message : String(error),
        }).catch(receiptMarkFailed);
      }
      throw error;
    }
    const telegramMessageId = telegramResult?.result?.message_id;
    if (!Number.isInteger(telegramMessageId) || telegramMessageId <= 0) {
      const reason = "Telegram не вернул message_id; доставка не подтверждена";
      if (durableReference) {
        await receiptStore.markIndeterminate(durableReference, { reason }).catch(receiptMarkFailed);
      }
      rememberUncertain(
        context,
        fileIdentity,
        canonicalPath,
        caption,
        idempotencyKey,
        reason,
        requestSignature,
      );
      throw new Error(`${reason}; автоматический повтор подавлен, чтобы не создать дубликат`);
    }

    const ack = {
      delivered: true,
      filePath: canonicalPath,
      telegramMessageId,
      idempotencyKey,
      fileSha256: preparedFile.sha256,
    };
    if (durableReference) {
      try {
        await receiptStore.markSent(durableReference, { telegramMessageId });
      } catch (error) {
        const reason = `Telegram подтвердил message_id, но durable receipt не сохранён: ${
          error instanceof Error ? error.message : String(error)
        }`;
        await receiptStore.markIndeterminate(durableReference, { reason }).catch(receiptMarkFailed);
        rememberUncertain(
          context,
          fileIdentity,
          canonicalPath,
          caption,
          idempotencyKey,
          reason,
          requestSignature,
        );
        throw new Error(`${reason}; автоматический повтор подавлен, чтобы не создать дубликат`);
      }
    }
    rememberSent(context, fileIdentity, caption, ack, requestSignature);
    return { ...ack, replayed: false, durable: Boolean(durableReference) };
  });

  // A rejected delivery must not poison later, independent deliveries.
  context.deliveryChain = work.catch(() => {});
  return work;
}

/**
 * TelegramAlbumReply: несколько картинок одним сообщением. Альбом — одно действие с
 * одним durable receipt: Telegram принимает его целиком или не принимает вовсе.
 * После подтверждения каждый файл помечен доставленным, и финальный ответ его не повторит.
 */
export async function executeTelegramAlbumReply({
  params,
  context,
  validateFile,
  sendAlbum,
  receiptStore = null,
  deliveryMayBeUncertain = telegramDeliveryMayBeUncertain,
}) {
  ensureTurnMatches(params, context);
  if (typeof validateFile !== "function" || typeof sendAlbum !== "function") {
    throw new Error("TelegramAlbumReply настроен некорректно");
  }
  const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
    ? params.arguments
    : {};
  if (!Array.isArray(args.filePaths)) throw new Error("filePaths обязателен");
  const filePaths = args.filePaths.map((path, index) => requiredString(path, `filePaths[${index}]`, 32_000));
  if (filePaths.length < 2 || filePaths.length > ALBUM_MAX_ITEMS) {
    throw new Error(`в альбоме от 2 до ${ALBUM_MAX_ITEMS} картинок; одну отправляй TelegramFileReply`);
  }
  if (filePaths.some((path) => !isAbsolute(path))) throw new Error("filePaths должны быть абсолютными путями");
  const caption = requiredString(args.caption, "caption", TELEGRAM_CAPTION_LIMIT);
  const idempotencyKey = requiredString(args.idempotencyKey, "idempotencyKey", 200);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(idempotencyKey)) {
    throw new Error("idempotencyKey содержит недопустимые символы");
  }
  initializeDeliveryState(context);
  context.midTurnFileReplyUsed = true;

  const work = context.deliveryChain.catch(() => {}).then(async () => {
    ensureTurnMatches(params, context);
    const preparedFiles = [];
    for (const path of filePaths) preparedFiles.push(normalizePreparedFile(await validateFile(path, context.threadId)));
    const notPhoto = preparedFiles.find((file) => !isAlbumPhoto(file.fileName ?? file.canonicalPath));
    if (notPhoto) {
      throw new Error(`${basename(notPhoto.canonicalPath)} — в альбом идут только картинки jpg/png/webp; другой файл отправь TelegramFileReply`);
    }
    const identities = preparedFiles.map(preparedFileIdentity);
    if (new Set(identities).size !== identities.length) throw new Error("одна и та же картинка указана в альбоме дважды");
    const requestSignature = JSON.stringify({ album: identities, caption });
    const prior = context.deliveryResults.get(idempotencyKey);
    if (prior) {
      if (prior.requestSignature !== requestSignature) {
        throw new Error("idempotencyKey уже использован с другим набором файлов или подписью");
      }
      if (prior.status === "uncertain") {
        throw new Error("предыдущая доставка не подтверждена; автоматический повтор подавлен, чтобы не создать дубликат");
      }
      return { ...prior.ack, replayed: true };
    }
    if (context.deliveryResultsByFile.size + context.uncertainDeliveryFiles.size + identities.length > MAX_FILES_PER_TURN) {
      throw new Error(`превышен лимит ${MAX_FILES_PER_TURN} файлов за один ход`);
    }
    const delivered = identities.filter((identity) => context.deliveredFiles.has(identity));
    if (delivered.length) throw new Error("часть картинок уже отправлена в этом ходе; повтор подавлен");
    if (identities.some((identity) => context.uncertainDeliveryFiles.has(identity))) {
      throw new Error("доставка части картинок уже имеет неопределённый результат; автоматический повтор подавлен");
    }

    const markAll = (status, payload) => {
      for (const [index, identity] of identities.entries()) {
        if (status === "sent") {
          context.deliveredFiles.add(identity);
          context.deliveryResultsByFile.set(identity, { caption, ack: payload });
        } else {
          context.uncertainDeliveryFiles.set(identity, {
            filePath: preparedFiles[index].canonicalPath,
            caption,
            idempotencyKey,
            reason: payload.reason,
          });
        }
      }
      context.deliveryResults.set(idempotencyKey, { status, requestSignature, [status === "sent" ? "ack" : "uncertain"]: payload });
    };
    const uncertain = (reason) => {
      markAll("uncertain", { reason });
      return new Error(`${reason}; автоматический повтор подавлен, чтобы не создать дубликат`);
    };

    let durableReference = null;
    if (receiptStore) {
      if (preparedFiles.some((file) => !/^[a-f0-9]{64}$/i.test(String(file.sha256 || "")))) {
        throw new Error("без SHA-256 проверенных байтов нельзя создать durable receipt");
      }
      const albumSha256 = createHash("sha256")
        .update(preparedFiles.map((file) => String(file.sha256).toLowerCase()).join(","))
        .digest("hex");
      const reservation = await receiptStore.reserve({
        chatId: context.chatId,
        idempotencyKey,
        payloadFingerprint: fingerprintTelegramPayload({
          album: preparedFiles.map((file) => [file.canonicalPath, file.sha256]),
          caption,
        }),
        effectFingerprint: fingerprintTelegramEffect({ caption, fileSha256: albumSha256, scope: "album" }),
      });
      if (!reservation.acquired) {
        const receipt = reservation.receipt;
        if (receipt.state === TELEGRAM_RECEIPT_STATES.SENT) {
          const ack = {
            delivered: true,
            filePaths: preparedFiles.map((file) => file.canonicalPath),
            telegramMessageId: receipt.telegramMessageId,
            idempotencyKey,
          };
          markAll("sent", ack);
          return { ...ack, replayed: true, durable: true };
        }
        const reason = receipt.reason || `durable receipt имеет состояние ${receipt.state}`;
        if (receipt.state === TELEGRAM_RECEIPT_STATES.SENDING || receipt.state === TELEGRAM_RECEIPT_STATES.INDETERMINATE) {
          throw uncertain(`предыдущая доставка альбома имеет неопределённый результат: ${reason}`);
        }
        throw new Error(`доставка с этим idempotencyKey уже выполняется; повтор подавлен (${receipt.state})`);
      }
      durableReference = receiptReference(reservation.receipt);
    }

    let telegramResult;
    let networkStarted = false;
    try {
      ensureTurnMatches(params, context);
      if (durableReference) await receiptStore.markSending(durableReference);
      ensureTurnMatches(params, context);
      networkStarted = true;
      telegramResult = await sendAlbum(context.chatId, preparedFiles, context.replyTo, caption);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (networkStarted && deliveryMayBeUncertain(error)) {
        if (durableReference) await receiptStore.markIndeterminate(durableReference, { reason }).catch(receiptMarkFailed);
        throw uncertain(`Telegram не подтвердил результат отправки альбома: ${reason}`);
      }
      if (durableReference) await receiptStore.markFailedBeforeSend(durableReference, { reason }).catch(receiptMarkFailed);
      throw error;
    }
    const ids = Array.isArray(telegramResult?.result) ? telegramResult.result.map((message) => message?.message_id) : [];
    if (ids.length !== preparedFiles.length || !ids.every((id) => Number.isInteger(id) && id > 0)) {
      const reason = "Telegram не вернул message_id всех фото альбома; доставка не подтверждена";
      if (durableReference) await receiptStore.markIndeterminate(durableReference, { reason }).catch(receiptMarkFailed);
      throw uncertain(reason);
    }
    const ack = {
      delivered: true,
      filePaths: preparedFiles.map((file) => file.canonicalPath),
      telegramMessageId: ids[0],
      telegramMessageIds: ids,
      idempotencyKey,
    };
    if (durableReference) {
      try {
        await receiptStore.markSent(durableReference, { telegramMessageId: ids[0] });
      } catch (error) {
        const reason = `Telegram подтвердил альбом, но durable receipt не сохранён: ${error instanceof Error ? error.message : String(error)}`;
        await receiptStore.markIndeterminate(durableReference, { reason }).catch(receiptMarkFailed);
        throw uncertain(reason);
      }
    }
    markAll("sent", ack);
    return { ...ack, replayed: false, durable: Boolean(durableReference) };
  });

  context.deliveryChain = work.catch(() => {});
  return work;
}

export async function deliverPendingFiles({
  requestedPaths,
  alreadyDelivered = new Set(),
  uncertainDeliveryFiles = new Map(),
  validateFile,
  sendFile,
  // Альбом: картинки подряд уходят одним сообщением (sendMediaGroup, до 10 штук), как
  // их шлёт человек. Без sendAlbum — прежняя доставка по одной.
  sendAlbum = null,
  chatId,
  replyTo,
  threadId,
  onError = () => {},
  safeError = (error) => (error instanceof Error ? error.message : String(error)),
  deliveryMayBeUncertain = telegramDeliveryMayBeUncertain,
  receiptStore = null,
  idempotencyKeyForFile = null,
  // Граница дедупликации по содержимому для финального вложения — ход. Повтор
  // того же хода (рестарт) файл не задвоит, а новая просьба в новом ходе — отправит.
  effectScope = "",
}) {
  const uniquePaths = [...new Set((requestedPaths || []).map((path) => String(path).trim()).filter(Boolean))];
  const result = { sent: 0, skipped: 0, uncertain: 0, errors: [] };
  const attemptedFileIdentities = new Set();
  let pendingPhotos = [];

  const nextReplyTo = () => (result.sent === 0 ? replyTo : null);

  async function recordFailure(item, error, { networkStarted, telegramAcknowledged = false }) {
    onError(error);
    const reason = safeError(error);
    const uncertain = telegramAcknowledged || (networkStarted && deliveryMayBeUncertain(error));
    if (uncertain) {
      if (item.durableReference) {
        await receiptStore.markIndeterminate(item.durableReference, { reason }).catch(receiptMarkFailed);
      }
      uncertainDeliveryFiles.set(item.fileIdentity, { filePath: item.canonicalPath, reason });
      result.uncertain++;
      result.errors.push(
        `${basename(item.requestedPath)} — результат отправки не подтверждён; автоматический повтор подавлен: ${reason}`,
      );
      return;
    }
    if (item.durableReference) {
      await receiptStore.markFailedBeforeSend(item.durableReference, { reason }).catch(receiptMarkFailed);
    }
    result.errors.push(`${basename(item.requestedPath)} — ${reason}`);
  }

  async function sendSingle(item, { alreadySending = false } = {}) {
    let networkStarted = false;
    let telegramAcknowledged = false;
    try {
      if (item.durableReference && !alreadySending) await receiptStore.markSending(item.durableReference);
      networkStarted = true;
      const telegramResult = await sendFile(chatId, item.preparedFile, nextReplyTo());
      const telegramMessageId = telegramResult?.result?.message_id;
      if (!Number.isInteger(telegramMessageId) || telegramMessageId <= 0) {
        throw new Error("Telegram не вернул message_id; доставка не подтверждена");
      }
      telegramAcknowledged = true;
      if (item.durableReference) await receiptStore.markSent(item.durableReference, { telegramMessageId });
      alreadyDelivered.add(item.fileIdentity);
      result.sent++;
    } catch (error) {
      await recordFailure(item, error, { networkStarted, telegramAcknowledged });
    }
  }

  async function sendGroup(items) {
    const sending = [];
    for (const item of items) {
      try {
        if (item.durableReference) await receiptStore.markSending(item.durableReference);
        sending.push(item);
      } catch (error) {
        await recordFailure(item, error, { networkStarted: false });
      }
    }
    if (sending.length < 2) {
      for (const item of sending) await sendSingle(item, { alreadySending: true });
      return;
    }
    let telegramResult;
    try {
      telegramResult = await sendAlbum(chatId, sending.map((item) => item.preparedFile), nextReplyTo());
    } catch (error) {
      if (deliveryMayBeUncertain(error)) {
        for (const item of sending) await recordFailure(item, error, { networkStarted: true });
        return;
      }
      // Telegram явно отклонил альбом (размеры, формат) — ничего не ушло. Шлём по одной:
      // там своя страховка (фото, не прошедшее как фото, уходит документом).
      onError(error);
      for (const item of sending) await sendSingle(item, { alreadySending: true });
      return;
    }
    const ids = Array.isArray(telegramResult?.result)
      ? telegramResult.result.map((message) => message?.message_id)
      : [];
    if (ids.length !== sending.length || !ids.every((id) => Number.isInteger(id) && id > 0)) {
      const error = new Error("Telegram не вернул message_id всех фото альбома; доставка не подтверждена");
      for (const item of sending) await recordFailure(item, error, { networkStarted: true, telegramAcknowledged: true });
      return;
    }
    for (const [index, item] of sending.entries()) {
      try {
        if (item.durableReference) await receiptStore.markSent(item.durableReference, { telegramMessageId: ids[index] });
        alreadyDelivered.add(item.fileIdentity);
        result.sent++;
      } catch (error) {
        await recordFailure(item, error, { networkStarted: true, telegramAcknowledged: true });
      }
    }
  }

  async function flushPhotos() {
    const photos = pendingPhotos;
    pendingPhotos = [];
    for (let index = 0; index < photos.length; index += ALBUM_MAX_ITEMS) {
      const chunk = photos.slice(index, index + ALBUM_MAX_ITEMS);
      if (chunk.length === 1) await sendSingle(chunk[0]);
      else await sendGroup(chunk);
    }
  }

  for (const requestedPath of uniquePaths) {
    let canonicalPath;
    let preparedFile;
    try {
      preparedFile = normalizePreparedFile(await validateFile(requestedPath, threadId));
      canonicalPath = preparedFile.canonicalPath;
    } catch (error) {
      onError(error);
      result.errors.push(`${basename(requestedPath)} — ${safeError(error)}`);
      continue;
    }
    const fileIdentity = preparedFileIdentity(preparedFile);

    // Raw path aliases can point to the same file. Mark the canonical target as
    // attempted before any network effect so an ambiguous first upload of the
    // same bytes cannot be followed by an accidental alias upload. A genuinely
    // new byte version at the same path remains a distinct payload.
    if (attemptedFileIdentities.has(fileIdentity)) {
      result.skipped++;
      continue;
    }
    attemptedFileIdentities.add(fileIdentity);

    if (alreadyDelivered.has(fileIdentity)) {
      result.skipped++;
      continue;
    }
    if (uncertainDeliveryFiles.has(fileIdentity)) {
      result.uncertain++;
      result.errors.push(
        `${basename(requestedPath)} — предыдущая отправка не подтверждена; автоматический повтор подавлен`,
      );
      continue;
    }

    let durableReference = null;
    if (receiptStore) {
      try {
        if (!/^[a-f0-9]{64}$/i.test(String(preparedFile.sha256 || ""))) {
          throw new Error("без SHA-256 проверенных байтов нельзя создать durable receipt");
        }
        if (typeof idempotencyKeyForFile !== "function") {
          throw new Error("для durable final delivery не задан idempotencyKeyForFile");
        }
        const idempotencyKey = String(idempotencyKeyForFile(preparedFile));
        const payloadFingerprint = fingerprintTelegramPayload({
          canonicalPath,
          caption: "",
          fileSha256: preparedFile.sha256,
        });
        const effectFingerprint = fingerprintTelegramEffect({
          caption: "",
          fileSha256: preparedFile.sha256,
          scope: effectScope ? `final:${effectScope}` : "",
        });
        const reservation = await receiptStore.reserve({
          chatId,
          idempotencyKey,
          payloadFingerprint,
          effectFingerprint,
        });
        if (!reservation.acquired) {
          if (reservation.receipt.state === TELEGRAM_RECEIPT_STATES.SENT) {
            alreadyDelivered.add(fileIdentity);
            result.skipped++;
          } else {
            const reason = reservation.receipt.reason || `durable receipt имеет состояние ${reservation.receipt.state}`;
            uncertainDeliveryFiles.set(fileIdentity, { filePath: canonicalPath, reason });
            result.uncertain++;
            result.errors.push(
              `${basename(requestedPath)} — предыдущая отправка не подтверждена; автоматический повтор подавлен: ${reason}`,
            );
          }
          continue;
        }
        durableReference = receiptReference(reservation.receipt);
      } catch (error) {
        onError(error);
        result.errors.push(`${basename(requestedPath)} — ${safeError(error)}`);
        continue;
      }
    }

    const item = { requestedPath, canonicalPath, preparedFile, fileIdentity, durableReference };
    if (typeof sendAlbum === "function" && isAlbumPhoto(preparedFile.fileName ?? canonicalPath)) {
      pendingPhotos.push(item);
      continue;
    }
    // Порядок файлов сохраняется: накопленные картинки уходят раньше следующего не-фото.
    await flushPhotos();
    await sendSingle(item);
  }
  await flushPhotos();

  return result;
}
