// Инструмент TelegramAlbumReply моста Codex (telegram-file-reply.mjs): несколько картинок
// одним сообщением (sendMediaGroup) с одной квитанцией на весь альбом.
import { createHash } from "node:crypto";
import { basename, isAbsolute } from "node:path";

import { TELEGRAM_CAPTION_LIMIT } from "../console-core/telegram-text.mjs";
import { fingerprintTelegramEffect, fingerprintTelegramPayload, TELEGRAM_RECEIPT_STATES } from "./telegram-receipt-store.mjs";
import {
  ALBUM_MAX_ITEMS, MAX_FILES_PER_TURN, ensureTurnMatches, initializeDeliveryState, isAlbumPhoto, normalizePreparedFile,
  preparedFileIdentity, receiptMarkFailed, receiptReference, requiredString, telegramDeliveryMayBeUncertain,
} from "./telegram-file-reply-common.mjs";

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
