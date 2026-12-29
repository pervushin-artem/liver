import { isAbsolute } from "node:path";

import { TELEGRAM_CAPTION_LIMIT } from "../console-core/telegram-text.mjs";
import {
  fingerprintTelegramEffect,
  fingerprintTelegramPayload,
  TELEGRAM_RECEIPT_STATES,
} from "./telegram-receipt-store.mjs";
import {
  MAX_FILES_PER_TURN, ensureTurnMatches, initializeDeliveryState, normalizePreparedFile, preparedFileIdentity, receiptMarkFailed,
  receiptReference, rememberSent, rememberUncertain, requiredString, telegramDeliveryMayBeUncertain,
} from "./telegram-file-reply-common.mjs";

// Альбом (telegram-album-reply.mjs), файлы из ответа хода (telegram-pending-files.mjs) и общее
// (telegram-file-reply-common.mjs) — своими модулями; снаружи их берут отсюда.
export {
  ALBUM_MAX_ITEMS, MAX_FILES_PER_TURN, isAlbumPhoto, shouldRetryPhotoAsDocument, telegramDeliveryMayBeUncertain, telegramReplyMessageId,
} from "./telegram-file-reply-common.mjs";
export { TELEGRAM_ALBUM_REPLY_TOOL, executeTelegramAlbumReply } from "./telegram-album-reply.mjs";
export { deliverPendingFiles } from "./telegram-pending-files.mjs";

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
