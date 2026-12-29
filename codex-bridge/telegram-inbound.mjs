// Сообщение Telegram → ввод Codex: текст, ответ и пересылка, вложения и голос (скачивание из Bot API, расшифровка).
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MAX_MOTION_BYTES, SPOKEN_KINDS, prepareMotion } from "../console-core/motion-note.mjs";
import { late } from "../console-core/wiring.mjs";
import { voiceLanguage } from "./bridge-texts.mjs";
import { safeErrorForTelegram, sanitizeFileName, textInput } from "./bridge-util.mjs";
import { defaultPython, transcribeVoice, voiceNote } from "./voice-transcriber.mjs";

// Описание сообщения, на которое ответили, — общее с роутером Claude. Мост может жить и
// вне репозитория (старый лаунчер копирует его в свой каталог): тогда хватит текста.
let replySummary = (reply) => String(reply?.text ?? reply?.caption ?? "").trim();
let forwardSummary = (message) => (message?.forward_origin ? "неизвестный" : "");
export let senderLine = (message) => (message?.from?.id ? `[пишет id ${message.from.id}]` : "");
export let messageText = (message) => (message.text ?? message.caption ?? "").trim();
export let describeMessage = (message) => ({ text: `[получено сообщение неподдерживаемого типа; message_id ${message.message_id}]` });
try {
  ({ replySummary, forwardSummary, senderLine } = await import("../console-core/telegram-gate.mjs"));
  ({ messageText, describeMessage } = await import("../console-core/telegram-content.mjs"));
} catch {
  // вне репозитория — простая версия выше
}

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createTelegramInbound(bridge) {
  const { chatLog, inboxDir, runtime, tg } = bridge;
  const { telegram } = late(bridge, "мост Codex");

  /** inbox — куда скачать вложения: у ограниченного чата «сессии на чат» — его своя папка. */
  async function buildCodexInput(message, { inbox = inboxDir } = {}) {
    const entries = [];
    // Ответ на сообщение: агент должен знать, на ЧТО ответили («переделай эту»). Telegram
    // присылает исходное сообщение внутри ответа; картинку из него тоже показываем модели.
    const forwarded = forwardSummary(message);
    if (forwarded) entries.push(textInput(`Это пересланное сообщение. Автор оригинала: ${forwarded}.`));
    const reply = message.reply_to_message;
    if (reply) {
      // В группе ботов несколько: «твоё» — только сообщение своего бота.
      const own = reply.from?.is_bot && (!runtime.botUsername || String(reply.from.username ?? "").toLowerCase() === runtime.botUsername.toLowerCase());
      const who = own ? "твоё сообщение" : reply.from?.is_bot ? `сообщение бота @${String(reply.from.username ?? reply.from.id).replace(/[^A-Za-z0-9_]/g, "")}` : "сообщение человека";
      entries.push(textInput(`Это ответ на ${who} #${reply.message_id}: ${replySummary(reply, 400) || "(без текста)"}`));
      if (Array.isArray(reply.photo) && reply.photo.length) {
        try {
          entries.push({ type: "localImage", path: await downloadTelegramFile(reply.photo.at(-1).file_id, ".jpg", inbox) });
        } catch (error) {
          console.warn(`[ответ] Не удалось скачать картинку из сообщения #${reply.message_id}: ${error.message}`);
        }
      }
    }
    // Текст — с адресами вшитых ссылок. Виды, которые мост не разбирает ниже (опрос, видео,
    // стикер и любой незнакомый), описываются общим кодом, а их файл скачивается.
    // GIF Telegram присылает и как animation, и как document: это ролик, его разбирает общий код.
    const handled = !message.animation && (message.photo || message.document || message.voice || message.audio);
    if (message.text !== undefined || handled) {
      const text = messageText(message);
      if (text) entries.push(textInput(text));
    } else {
      const described = describeMessage(message);
      if (described) entries.push(textInput(described.text));
      if (described?.attachment) {
        const { kind, file_id: fileId, name } = described.attachment;
        try {
          const path = await downloadTelegramFile(fileId, `-${sanitizeFileName(name ?? kind)}`, inbox);
          // Ролик (кружок, видео, GIF, видео-стикер): лист кадров картинкой и путь к самому
          // ролику — как у роутера и плагина Claude (console-core/motion-note.mjs).
          const motion = described.motion?.file_id === fileId && Number(described.motion.size ?? 0) <= MAX_MOTION_BYTES ? await prepareMotion(path) : null;
          if (motion?.sheet) entries.push({ type: "localImage", path: motion.sheet });
          entries.push(textInput(motion ? motion.note : `К сообщению приложен локальный файл (${kind}): ${path}. Изучи его, если это нужно для задачи.`));
          // Речь из кружка — текстом, как голосовое.
          if (SPOKEN_KINDS.includes(kind)) entries.push(textInput(await transcribeNote(path, message)));
        } catch (error) {
          console.warn(`[вложение] Не удалось скачать ${kind} из сообщения #${message.message_id}: ${error.message}`);
          entries.push(textInput(`Файл из сообщения (${kind}) скачать не удалось.`));
        }
      }
    }

    // Файл не скачался (больше 20 МБ — предел Telegram для ботов, сбой сети) — сообщение всё
    // равно доходит: с текстом и причиной, как у роутера и плагина Claude.
    const fetchOrSay = async (fileId, suffix, what) => {
      try { return await downloadTelegramFile(fileId, suffix, inbox); } catch (error) {
        console.warn(`[вложение] Не удалось скачать ${what} из сообщения #${message.message_id}: ${error.message}`);
        entries.push(textInput(`Файл из сообщения (${what}) скачать не удалось: ${safeErrorForTelegram(error)}. Боту Telegram отдаёт файлы до 20 МБ — попроси прислать меньше или ссылкой.`));
        return null;
      }
    };

    if (Array.isArray(message.photo) && message.photo.length) {
      const photo = message.photo.at(-1);
      const path = await fetchOrSay(photo.file_id, ".jpg", "фото");
      if (path) entries.push({ type: "localImage", path });
    }

    if (message.document?.file_id && handled) {
      const suffix = sanitizeFileName(message.document.file_name ?? "document.bin");
      const path = await fetchOrSay(message.document.file_id, `-${suffix}`, `документ ${message.document.file_name ?? ""}`.trim());
      if (path) entries.push(textInput(`К сообщению приложен локальный файл: ${path}. Изучи его, если это нужно для задачи.`));
    }

    const voice = message.voice ?? message.audio;
    if (voice?.file_id) {
      console.log(`[голос] Расшифровываю сообщение #${message.message_id}…`);
      const voiceName = message.audio?.file_name ? `-${sanitizeFileName(message.audio.file_name)}` : ".oga";
      const path = await fetchOrSay(voice.file_id, voiceName, message.voice ? "голосовое" : "аудио");
      if (path) entries.push(textInput(await transcribeNote(path, message)));
    }

    return entries;
  }

  async function transcribeNote(path, { message_id: messageId, chat }) {
    try {
      // Python и язык — как у роутера и плагина Claude: AGENT_CONSOLE_PYTHON, язык панели.
      const python = process.env.CODEX_TELEGRAM_PYTHON?.trim() || process.env.AGENT_CONSOLE_PYTHON?.trim() || defaultPython();
      const transcript = await transcribeVoice(path, { python, language: voiceLanguage() });
      console.log(`[голос] #${messageId}: ${transcript}`);
      const note = voiceNote({ text: transcript, path });
      chatLog.heard(chat.id, messageId, note);
      return note;
    } catch (error) {
      console.log(`[голос] #${messageId} не расшифровано: ${error.message}`);
      return voiceNote({ path, error: error.message });
    }
  }

  async function fetchTelegramFile(fileId) {
    const info = await telegram("getFile", { file_id: fileId });
    // Предел — у Bot API (20 МБ); свой мост не ставил и не ставит.
    return { bytes: await tg.download(info.result.file_path, { maxBytes: Infinity }), filePath: info.result.file_path };
  }

  async function downloadTelegramFile(fileId, suffix, dir = inboxDir) {
    const { bytes } = await fetchTelegramFile(fileId);
    const path = join(dir ?? inboxDir, `${Date.now()}${suffix}`);
    await writeFile(path, bytes);
    return path;
  }

  return {
    buildCodexInput, fetchTelegramFile,
  };
}
