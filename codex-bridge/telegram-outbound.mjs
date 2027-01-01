// Исходящее в Telegram: текст, файлы, альбомы, проверка, что чат допущен, файлы хода по квитанциям; сбой — человеку (в группе коротко, подробности владельцу).
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sendVideoChecked, videoMeta } from "../claude-router/video-meta.mjs";
import { consoleHome } from "../console-core/paths.mjs";
import { SERVICE_PREFIX_KEY } from "../console-core/service-text.mjs";
import { fileKindOf } from "../console-core/telegram-chat-actions.mjs";
import { leftInChatText, telegramFileRejected } from "../console-core/telegram-delivery.mjs";
import { chunkText } from "../console-core/telegram-text.mjs";
import { snapshotAgentFile } from "./agent-send-file.mjs";
import { say, tr } from "./bridge-texts.mjs";
import { formatError, safeErrorForTelegram } from "./bridge-util.mjs";
import { isGroupChatId } from "./group-chat.mjs";
import { deliverPendingFiles, telegramReplyMessageId } from "./telegram-file-reply.mjs";

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createTelegramOutbound(bridge) {
  const {
    accessGate, allowedUserId, chatLog, generatedImagesRoot, imagesDir, outboxDir, ownerUserId,
    runtime, stateDir, tg,
  } = bridge;

  /** Личка, куда мост пишет владельцу сам: владелец из 2FA, если ему можно писать, иначе первый
   *  допущенный в личке. Пусто — у агента только группы: тогда — только журнал. */
  function ownerChat() {
    if (ownerUserId && accessGate.chatAllowed(ownerUserId)) return ownerUserId;
    return allowedUserId || "";
  }

  /**
   * Сбой — человеку. В личке — как есть. В группе — коротко и без подробностей (текст ошибки,
   * пути, вход ChatGPT, лимит подписки — не дело участников): подробности — владельцу в личку и
   * в журнал моста.
   */
  async function reportTrouble(chatId, replyTo, detail) {
    if (!isGroupChatId(chatId)) return sendText(chatId, detail, replyTo);
    console.warn(`[группы] ${chatId}: сбой, группе — коротко: ${detail}`);
    const owner = ownerChat();
    if (owner) {
      const prefix = tr(SERVICE_PREFIX_KEY);
      const body = detail.startsWith(prefix) ? detail.slice(prefix.length).trimStart() : detail;
      await sendText(owner, say("codex.group.error_owner", { chat: chatId, detail: body })).catch((error) => console.error(`[группы] владельцу о сбое не отправлено: ${formatError(error)}`));
    }
    return sendText(chatId, say("codex.group.error"), replyTo);
  }

  async function materializeGeneratedImage(item, dir = imagesDir) {
    const path = join(dir ?? imagesDir, `${randomUUID()}.png`);
    // wx: новый файл и никогда не по ссылке.
    await writeFile(path, Buffer.from(item.result, "base64"), { flag: "wx" });
    return path;
  }

  async function deliverFiles(
    chatId,
    requestedPaths,
    replyTo,
    currentThreadId,
    alreadyDelivered = new Set(),
    uncertainDeliveryFiles = new Map(),
    deliveryScope = "unknown-turn",
    dirs = null,
  ) {
    return deliverPendingFiles({
      requestedPaths,
      alreadyDelivered,
      uncertainDeliveryFiles,
      validateFile: (requestedPath, threadId) => validateOutboundFile(requestedPath, threadId, dirs),
      sendFile,
      sendAlbum,
      chatId,
      replyTo,
      threadId: currentThreadId,
      onError: (error) => console.error(`[attachment] ${formatError(error)}`),
      safeError: safeErrorForTelegram,
      receiptStore: runtime.telegramReceiptStore,
      idempotencyKeyForFile: (preparedFile) => `final:${deliveryScope}:${preparedFile.sha256}`,
      effectScope: deliveryScope,
    });
  }

  async function validateOutboundFile(requestedPath, currentThreadId, dirs = null) {
    // Своя папка outbox, картинки моста и генератора, папка проекта и папка данных проекта —
    // как у агентов Claude (agent-send-file.mjs). dirs — папки ограниченного чата «сессии на чат»:
    // его outbox и images свои, а папки агента и других чатов — служебный каталог, отказ.
    return snapshotAgentFile(requestedPath, {
      stateDir, outboxDir: dirs?.outbox ?? outboxDir, imagesDir: dirs?.images ?? imagesDir,
      generated: currentThreadId ? { base: dirname(generatedImagesRoot), path: join(generatedImagesRoot, currentThreadId) } : null,
      projectDirs: [process.env.AGENT_PROJECT_DIR?.trim(), process.env.AGENT_PROJECT_DATA_DIR?.trim()],
      consoleHome: consoleHome(),
    });
  }

  async function sendFile(chatId, preparedFile, replyTo, caption = null, { asDocument = false, videoNote = null } = {}) {
    if (videoNote) {
      return telegramUpload("sendVideoNote", chatId, "video_note", preparedFile, replyTo, null, { length: videoNote.length, duration: videoNote.duration });
    }
    const kind = asDocument ? "document" : fileKindOf(preparedFile.fileName);
    if (kind === "video") {
      // Ролик — плеером в чате, с размерами и обложкой; квадрат 0:00 мост переотправит сам.
      let body = null;
      try {
        await sendVideoChecked({
          measure: () => videoMeta(preparedFile.bytes),
          send: async ({ meta, thumb }) => {
            body = await telegramUpload("sendVideo", chatId, "video", preparedFile, replyTo, caption, { ...meta, supports_streaming: true },
              thumb ? { thumbnail: { bytes: thumb, fileName: "thumb.jpg" } } : {});
            return body.result;
          },
          remove: (messageId) => telegram("deleteMessage", { chat_id: chatId, message_id: messageId }),
          log: (line) => console.warn(line),
        });
        return body;
      } catch (error) {
        // Ролик без размеров остался в чате: его номер — в ошибке, квитанция — «неизвестно».
        if (error?.sentIds) throw Object.assign(new Error(leftInChatText(tr, error), { cause: error }), { sentIds: error.sentIds });
        if (!telegramFileRejected(error)) throw error;
        console.warn(`[sendVideo] ${formatError(error)}; Telegram не принял видео, повторяю как документ`);
      }
    }
    // GIF — анимацией: sendPhoto оставил бы от него первый кадр (console-core/telegram-chat-actions.mjs).
    if (kind === "photo" || kind === "animation") {
      const method = kind === "photo" ? "sendPhoto" : "sendAnimation";
      try {
        return await telegramUpload(method, chatId, kind, preparedFile, replyTo, caption);
      } catch (error) {
        if (!telegramFileRejected(error)) throw error;
        console.warn(`[${method}] ${formatError(error)}; Telegram не принял ${kind === "photo" ? "фото" : "анимацию"}, повторяю как документ`);
      }
    }
    return telegramUpload("sendDocument", chatId, "document", preparedFile, replyTo, caption);
  }

  /** Альбом: sendMediaGroup, файлы — частями multipart (attach://pN), подпись у первой картинки. */
  async function sendAlbum(chatId, preparedFiles, replyTo, caption = null) {
    if (!Array.isArray(preparedFiles) || preparedFiles.length < 2) throw new Error("в альбоме минимум две картинки");
    assertOutbound(chatId);
    for (const file of preparedFiles) {
      if (!file || !Buffer.isBuffer(file.bytes) || typeof file.fileName !== "string") {
        throw new Error("исходящий файл не подготовлен как неизменяемый snapshot");
      }
    }
    const replyMessageId = telegramReplyMessageId(replyTo);
    const extra = { ...(replyMessageId ? { reply_parameters: { message_id: replyMessageId } } : {}), ...(caption ? { caption } : {}) };
    return { ok: true, result: await tg.uploadAlbum(chatId, preparedFiles, extra) };
  }

  async function telegramUpload(method, chatId, fieldName, preparedFile, replyTo, caption = null, fields = {}, attachments = {}) {
    if (
      !preparedFile
      || typeof preparedFile !== "object"
      || !Buffer.isBuffer(preparedFile.bytes)
      || typeof preparedFile.fileName !== "string"
    ) {
      throw new Error("исходящий файл не подготовлен как неизменяемый snapshot");
    }
    assertOutbound(chatId);
    const replyMessageId = telegramReplyMessageId(replyTo);
    const extra = { ...(replyMessageId ? { reply_parameters: { message_id: replyMessageId } } : {}), ...(caption ? { caption } : {}) };
    for (const [name, value] of Object.entries(fields)) extra[name] = String(value);
    // attachments — дополнительные файлы-параметры (обложка ролика), частью attach://.
    return { ok: true, result: await tg.upload(method, fieldName, chatId, preparedFile, extra, attachments) };
  }

  /** Подтверждение отправки и то, чем файл стал в чате. */
  function withReceipt(ack, chatId, ids) {
    const receipt = chatLog.receipt(chatId, ids);
    return JSON.stringify({ ...ack, ...(receipt ? { inChat: receipt } : {}) });
  }

  /**
   * Писать можно только туда, откуда входящее было бы пропущено (chatAllowed плагина и роутера):
   * личка допущенного или допущенная группа. Отозвали доступ посреди хода — ответ туда не уходит.
   * Единственная проверка для всего исходящего: текст, файлы, альбомы, инструменты чата.
   */
  function assertOutbound(chatId) {
    if (chatId === undefined || chatId === null || chatId === "") return;
    // EACCES — отказ до отправки, а не обрыв: квитанция доставки не станет «неопределённой».
    if (!accessGate.chatAllowed(String(chatId))) throw Object.assign(new Error(`чат ${chatId} не допущен (access.json): писать туда мост не станет`), { code: "EACCES" });
  }

  async function sendText(chatId, text, replyTo, { format = "text" } = {}) {
    const payload = { chat_id: chatId, text };
    const replyMessageId = telegramReplyMessageId(replyTo);
    if (replyMessageId) payload.reply_parameters = { message_id: replyMessageId };
    if (format !== "markdownv2") return telegram("sendMessage", payload);
    try {
      return await telegram("sendMessage", { ...payload, parse_mode: "MarkdownV2" });
    } catch (error) {
      // Разметка не разобралась — тот же текст обычным: ответ важнее оформления.
      if (!/can't parse entities/i.test(String(error?.message ?? error))) throw error;
      console.warn(`[Telegram] MarkdownV2 не разобрался, отправляю текстом: ${error.message}`);
      return telegram("sendMessage", payload);
    }
  }

  async function sendLongText(chatId, text, replyTo = null, options = {}) {
    let first = true;
    // 3900, а не 4096: запас на экранирование MarkdownV2 (финальный ответ с разметкой).
    for (const chunk of chunkText(String(text), 3900, "newline", { markdownV2: options.format === "markdownv2" })) {
      await sendText(chatId, chunk, first ? replyTo : null, options);
      first = false;
    }
  }

  /** JSON-метод Bot API в допущенный чат; ответ — { ok, result }, как его отдаёт Telegram. */
  async function telegram(method, payload = {}) {
    assertOutbound(payload.chat_id);
    return { ok: true, result: await tg.call(method, payload) };
  }

  return {
    deliverFiles, materializeGeneratedImage, ownerChat, reportTrouble, sendAlbum, sendFile,
    sendLongText, sendText, telegram, validateOutboundFile, withReceipt,
  };
}
