// Файлы, которые модель назвала в ответе хода (telegram-file-reply.mjs): доставка по одному
// или альбомом, каждый под квитанцией — после перезапуска уже отправленное не уходит снова.
import { basename } from "node:path";

import { telegramFileRejected } from "../console-core/telegram-delivery.mjs";
import { fingerprintTelegramEffect, fingerprintTelegramPayload, TELEGRAM_RECEIPT_STATES } from "./telegram-receipt-store.mjs";
import {
  ALBUM_MAX_ITEMS, isAlbumPhoto, normalizePreparedFile, preparedFileIdentity, receiptMarkFailed, receiptReference,
  telegramDeliveryMayBeUncertain,
} from "./telegram-file-reply-common.mjs";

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
      if (deliveryMayBeUncertain(error) || !telegramFileRejected(error)) {
        for (const item of sending) await recordFailure(item, error, { networkStarted: true });
        return;
      }
      // Telegram не принял сам альбом (размеры, формат) — ничего не ушло. Шлём по одной:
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
