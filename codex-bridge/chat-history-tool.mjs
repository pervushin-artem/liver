// Переписка чата глазами человека для агента Codex (console-core/chat-log.mjs). Чат — только
// тот, из которого идёт нынешний ход: номер чата модель не называет.
import { CHAT_HISTORY_DESCRIPTION, CHAT_HISTORY_PROPERTIES } from "../console-core/chat-log.mjs";
import { formatError } from "./bridge-util.mjs";

export const CHAT_HISTORY_TOOL = Object.freeze({
  type: "function",
  name: "TelegramChatHistory",
  description: CHAT_HISTORY_DESCRIPTION,
  inputSchema: { type: "object", properties: CHAT_HISTORY_PROPERTIES, additionalProperties: false },
});

/** → { success, text }; исключений нет. */
export async function executeChatHistory(args, { chatLog, context, threadId, inbox, download }) {
  try {
    if (!context?.chatId || !context.threadId || context.threadId !== threadId) throw new Error("нет активного Telegram-хода");
    if (!args.message_id) return { success: true, text: chatLog.page(context.chatId, args) };
    return { success: true, text: (await chatLog.open(context.chatId, args.message_id, { inbox, download })).text };
  } catch (error) {
    return { success: false, text: formatError(error) };
  }
}
