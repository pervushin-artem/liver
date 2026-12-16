// Реакция, правка своего сообщения и PDF для агента Codex — то же, что react, edit_message и
// make_pdf у агентов Claude. Чат — только тот, из которого идёт ход: номер чата модель не
// называет, а сообщение должно быть в записанной переписке этого чата.
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

export const TELEGRAM_REACT_TOOL = Object.freeze({
  type: "function",
  name: "TelegramReact",
  description: "Поставить реакцию на сообщение этого чата. Без messageId — на сообщение, на которое ты сейчас отвечаешь. Telegram принимает только свой набор эмодзи (👍 👎 ❤ 🔥 👀 🎉 и т. п.); пустой emoji снимает твою реакцию.",
  inputSchema: {
    type: "object",
    properties: {
      emoji: { type: "string", maxLength: 16, description: "Одно эмодзи." },
      messageId: { type: "string", description: "Номер сообщения: его показывает TelegramChatHistory." },
    },
    required: ["emoji"],
    additionalProperties: false,
  },
});

export const TELEGRAM_EDIT_TOOL = Object.freeze({
  type: "function",
  name: "TelegramEditMessage",
  description: "Изменить текст своего сообщения, которое уже в чате, или подпись к своему файлу. Правка приходит без уведомления: итог работы шли обычным ответом.",
  inputSchema: {
    type: "object",
    properties: {
      messageId: { type: "string", description: "Номер своего сообщения: его показывает TelegramChatHistory." },
      text: { type: "string", minLength: 1, maxLength: 4096 },
      format: { type: "string", enum: ["text", "markdownv2"], description: "markdownv2 — разметка Telegram MarkdownV2, как в финальном ответе; по умолчанию обычный текст." },
    },
    required: ["messageId", "text"],
    additionalProperties: false,
  },
});

export const MAKE_PDF_TOOL = Object.freeze({
  type: "function",
  name: "MakePdf",
  description: "Собрать PDF из HTML-файла, который ты написал в outbox или папку проекта. Возвращает путь PDF — отправь его TelegramFileReply. Печатает браузер: CSS работает, скрипты — нет; картинки и шрифты — только встроенные (data:).",
  inputSchema: {
    type: "object",
    properties: {
      htmlFile: { type: "string", minLength: 1, description: "Абсолютный путь .html." },
      name: { type: "string", maxLength: 80, description: "Имя PDF без пути, например otchet.pdf." },
    },
    required: ["htmlFile"],
    additionalProperties: false,
  },
});

export const CHAT_TOOLS = Object.freeze([TELEGRAM_REACT_TOOL, TELEGRAM_EDIT_TOOL, MAKE_PDF_TOOL]);

/** → текст для модели; отказ — исключением. readFile(path) — проверенный снимок { bytes, fileName }. */
export async function executeChatTool(name, args, { context, threadId, chatLog, telegram, readFile, renderPdf, pdfDir }) {
  if (!context?.chatId || !context.threadId || context.threadId !== threadId) throw new Error("нет активного Telegram-хода");
  if (context.suppressDelivery) throw new Error("доставка этого хода остановлена");
  const { chatId } = context;
  if (name === MAKE_PDF_TOOL.name) {
    const page = await readFile(String(args.htmlFile ?? ""));
    if (!/\.html?$/i.test(page.fileName)) throw new Error("нужен файл .html");
    const title = String(args.name ?? "").replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+/, "").slice(0, 80).replace(/\.pdf$/i, "").trim() || page.fileName.replace(/\.html?$/i, "");
    // Папка моста, а не outbox: туда пишет агент и мог бы подложить ссылку на чужой файл.
    const dir = join(pdfDir, randomBytes(6).toString("hex"));
    await mkdir(dir, { recursive: true });
    return renderPdf(page.bytes, join(dir, `${title}.pdf`));
  }
  const id = Number(args.messageId ?? context.replyTo);
  const known = Number.isInteger(id) && id > 0 ? chatLog.message(chatId, id) : null;
  if (name === TELEGRAM_REACT_TOOL.name) {
    if (!known && id !== context.replyTo) throw new Error("messageId — не сообщение этого чата");
    const emoji = String(args.emoji ?? "").trim();
    await telegram("setMessageReaction", { chat_id: chatId, message_id: id, reaction: emoji ? [{ type: "emoji", emoji }] : [] });
    return emoji ? `реакция ${emoji} стоит на #${id}` : `реакция с #${id} снята`;
  }
  if (!known?.mine) throw new Error("messageId — не твоё сообщение в этом чате");
  const text = String(args.text ?? "").trim();
  if (!text) throw new Error("text пустой");
  if (known.media && text.length > 1024) throw new Error("подпись к файлу — до 1024 знаков");
  const edit = (parse) => (known.media
    ? telegram("editMessageCaption", { chat_id: chatId, message_id: id, caption: text, ...parse })
    : telegram("editMessageText", { chat_id: chatId, message_id: id, text, ...parse }));
  if (args.format !== "markdownv2") await edit({});
  else {
    // Разметка не разобралась — тот же текст обычным, как у финального ответа.
    try { await edit({ parse_mode: "MarkdownV2" }); } catch (error) {
      if (!/can't parse entities/i.test(String(error?.message ?? error))) throw error;
      await edit({});
    }
  }
  return `сообщение #${id} изменено`;
}
