// Вызовы инструментов панели моделью (канал MCP panel-tools.mjs): права по профилю чата и ходу, отправка файлов и альбомов, инструменты чата, данные владельца, компьютер, таймеры, письма агентам.
import { basename } from "node:path";
import { NO_SHARED, OWNER_ONLY_TEXT, OWNER_TOOL_NAMES, chatHistory, chatLogStore, listChats, noChatText, sharedText } from "../claude-router/owner-history.mjs";
import { renderPdf } from "../claude-router/pdf-render.mjs";
import { chatLogChatIds } from "../console-core/chat-log.mjs";
import { translator } from "../console-core/i18n.mjs";
import { isChatKey } from "../console-core/telegram-gate.mjs";
import { videoNoteFromSnapshot } from "../console-core/video-note.mjs";
import { late } from "../console-core/wiring.mjs";
import { AGENT_MESSAGE_TOOL, executeAgentMessage } from "./agent-message-tool.mjs";
import { safeErrorForTelegram } from "./bridge-util.mjs";
import { CHAT_HISTORY_TOOL, executeChatHistory } from "./chat-history-tool.mjs";
import { chatKeysOnDisk } from "./chat-router-status.mjs";
import { chatKeyOfId, isGroupChatId } from "./group-chat.mjs";
import { PANEL_TIMERS_TOOL, executePanelTimers } from "./panel-timers-tool.mjs";
import { CHAT_TOOLS, executeChatTool } from "./telegram-chat-tools.mjs";
import { TELEGRAM_ALBUM_REPLY_TOOL, TELEGRAM_FILE_REPLY_TOOL, executeTelegramAlbumReply, executeTelegramFileReply } from "./telegram-file-reply.mjs";
import { readPreviousDialogue } from "./thread-carryover.mjs";
import { FOREIGN_SCHEDULE_REFUSAL } from "./turn-origin.mjs";

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createPanelToolCalls(bridge) {
  const {
    chatLog, computerTools, imagesDir, inboxDir, localModel, ownedMessages, ownerKey, panelTools,
    perChat, runtime, slots, state, stateDir,
  } = bridge;
  const {
    applyLimit, fetchTelegramFile, groupRelease, groupReserve, groupSendVerdict, groupSent,
    profileOf, rpc, sendAlbum, sendFile, telegram, toolNamesOf, validateOutboundFile, withReceipt,
  } = late(bridge, "мост Codex");

  /** Вызов инструмента панели моделью. → { success, text }; исключений нет. */
  async function runPanelTool(name, args, { threadId: callThread, profile } = {}) {
    // Ход того слота, чей поток зовёт инструмент (_meta.threadId).
    const callSlot = slots.slotFor(callThread);
    const context = callSlot?.activeTurn ?? null;
    const params = { arguments: args ?? {}, threadId: callThread };
    // Папки ограниченного чата «сессии на чат» (null — папки агента).
    const dirs = context?.dirs ?? null;
    let reserved = false;
    try {
      if (!panelTools.some((tool) => tool.name === name)) throw new Error(`инструмента ${name ?? "unknown"} у моста Telegram нет`);
      // «Сессия на чат» (docs/ЧАТЫ.md, «Профили инструментов»): поток действует только в своём чате и
      // только инструментами своего профиля; канал инструментов другого профиля ему не отвечает.
      if (perChat) {
        if (!callSlot) throw new Error("у этого потока нет чата: вызов отклонён");
        if (profile && profile !== callSlot.profile) throw new Error("канал инструментов другого профиля: этот поток его не получал");
        if (!toolNamesOf(callSlot.profile).includes(name)) throw new Error(`инструмента ${name} в этом чате нет (профиль ${callSlot.profile})`);
        if (computerTools.has(name) && callSlot.key !== ownerKey) throw new Error("управление компьютером — только в личке владельца");
      }
      // Пределы хода (local): повтор того же вызова — отказ, дальше — остановка хода; сообщений
      // в Telegram за ход — не больше turnLimits.telegramMessages. Тексты — модели, по-русски.
      if (context?.limits) {
        const verdict = applyLimit(context, context.limits.toolCall(localModel.callKey(name, args), { panel: true }));
        if (verdict?.stop) return { success: false, text: translator("ru")("codex.local.tool.stopped") };
        if (verdict?.refuse) return { success: false, text: translator("ru")("codex.local.tool.repeat") };
        if (name === TELEGRAM_FILE_REPLY_TOOL.name && !context.limits.mayMessage()) return { success: false, text: translator("ru")("codex.local.tool.messages") };
      }
      // Расписания, таймеры и письма коллегам — только в ходе владельца (turn-origin.mjs): иначе
      // просьба участника группы сработала бы позже как поручение владельца.
      if (context?.foreign && (name === PANEL_TIMERS_TOOL.name || (name === AGENT_MESSAGE_TOOL.name && args?.action === "send"))) {
        console.warn(`[${name}] отказ: ход не владельца`);
        return { success: false, text: name === PANEL_TIMERS_TOOL.name ? FOREIGN_SCHEDULE_REFUSAL : translator("ru")("mail.error.foreign_chat") };
      }
      // В группе файл, альбом и опрос посреди хода — промежуточные сообщения (groupSendVerdict).
      const groupSend = context && isGroupChatId(context.chatId) && [TELEGRAM_FILE_REPLY_TOOL.name, TELEGRAM_ALBUM_REPLY_TOOL.name, "TelegramPoll"].includes(name);
      if (groupSend) {
        const verdict = groupSendVerdict(context, { interim: true });
        if (!verdict.ok) return { success: false, text: verdict.reason };
        groupReserve(context);
        reserved = true;
      }
      if (name === TELEGRAM_FILE_REPLY_TOOL.name) {
        const ack = await executeTelegramFileReply({
          params,
          context,
          // Immediate delivery is deliberately narrower than final fallback:
          // only an explicitly selected, branded outbox file may be sent.
          validateFile: (requestedPath) => validateOutboundFile(requestedPath, null, dirs),
          sendFile,
          prepareVideoNote: videoNoteFromSnapshot,
          receiptStore: runtime.telegramReceiptStore,
        });
        console.log(`[TelegramFileReply] ${basename(ack.filePath)} подтверждён сообщением #${ack.telegramMessageId}${ack.replayed ? " (повтор подавлен)" : ""}`);
        groupSent(context);
        return { success: true, text: withReceipt(ack, context.chatId, [ack.telegramMessageId]) };
      }
      if (name === TELEGRAM_ALBUM_REPLY_TOOL.name) {
        const ack = await executeTelegramAlbumReply({
          params,
          context,
          // Как и у TelegramFileReply: немедленно уходят только файлы из outbox.
          validateFile: (requestedPath) => validateOutboundFile(requestedPath, null, dirs),
          sendAlbum,
          receiptStore: runtime.telegramReceiptStore,
        });
        console.log(`[TelegramAlbumReply] ${ack.filePaths.length} картинок подтверждены сообщением #${ack.telegramMessageId}${ack.replayed ? " (повтор подавлен)" : ""}`);
        groupSent(context);
        return { success: true, text: withReceipt(ack, context.chatId, ack.telegramMessageIds ?? [ack.telegramMessageId]) };
      }
      if (name === CHAT_HISTORY_TOOL.name) {
        return await executeChatHistory(params.arguments, { chatLog, context, threadId: callThread, inbox: dirs?.inbox ?? inboxDir, download: fetchTelegramFile });
      }
      if (CHAT_TOOLS.some((tool) => tool.name === name)) {
        const text = await executeChatTool(name, params.arguments, {
          context, threadId: callThread, chatLog, telegram, renderPdf, pdfDir: dirs?.images ?? imagesDir,
          readFile: (requestedPath) => validateOutboundFile(requestedPath, null, dirs),

          // В группе «своё» — только адресованное агенту; в личке адресовано ему всё.
          owned: (id) => !isGroupChatId(context?.chatId) || ownedMessages.has(context.chatId, id),
        });
        if (context) context.spoke = true;
        if (groupSend) groupSent(context);
        return { success: true, text };
      }
      if (OWNER_TOOL_NAMES.includes(name)) return await ownerTool(name, params.arguments, context, callThread);
      if (computerTools.has(name)) {
        if (!context?.threadId || context.threadId !== callThread || context.suppressDelivery) throw new Error("нет активного Telegram-хода");
        return await computerTools.call(name, params.arguments);
      }
      if (name === PANEL_TIMERS_TOOL.name) {
        const reply = await executePanelTimers(params.arguments);
        console.log(`[PanelTimers] ${args?.action ?? "?"}: ${reply.success ? "ok" : reply.text}`);
        return reply;
      }
      const reply = await executeAgentMessage(params.arguments);
      if (reply.success && args?.action === "send" && context) context.spoke = true;
      console.log(`[AgentMessage] ${args?.action ?? "?"}${args?.to ? ` → ${args.to}` : ""}: ${reply.success ? "ok" : reply.text}`);
      return reply;
    } catch (error) {
      if (reserved) groupRelease(context);
      const message = safeErrorForTelegram(error);
      // details — только журналу: в них пути компьютера (claude-router/pdf-render.mjs).
      console.error(`[${name}] ${message}${error?.details ? `\n${error.details}` : ""}`);
      return { success: false, text: message };
    }
  }

  /**
   * Данные агента владельцу (claude-router/owner-history.mjs): список чатов, архив переписки любого
   * из них (console-core/chat-log.mjs) и прежний общий поток, отложенный «сессией на чат». Только в
   * ходе лички владельца из 2FA, где нет сообщений других людей (context.foreign): чат определяет
   * ход, из которого идёт вызов, а не то, что напишет модель.
   */
  async function ownerTool(name, args, context, callThread) {
    const ownerTurn = Boolean(ownerKey) && context?.threadId === callThread && !context.foreign && !context.suppressDelivery && chatKeyOfId(context.chatId) === ownerKey;
    if (!ownerTurn) {
      console.warn(`[${name}] отказ: не ход лички владельца`);
      return { success: false, text: OWNER_ONLY_TEXT };
    }
    const keys = () => [...new Set([...chatLogChatIds(stateDir).map(chatKeyOfId).filter(Boolean), ...chatKeysOnDisk(stateDir)])].sort();
    const store = chatLogStore(chatLog, keys);
    const sharedThread = perChat ? state.shared?.threadId ?? null : null;
    if (name === "owner_chats") {
      return { success: true, text: listChats(store, { labelOf: (key) => slots.get(key)?.label ?? "", profileOf, ownerKey, hasShared: Boolean(sharedThread) }) };
    }
    const chat = String(args?.chat ?? "");
    if (chat === "shared") {
      if (!sharedThread) return { success: true, text: NO_SHARED };
      const entries = await readPreviousDialogue(rpc, sharedThread, { limits: { turns: 100 } });
      return { success: true, text: sharedText(entries.map((entry) => ({ who: entry.role === "user" ? "человек" : "агент", text: entry.text })), { limit: args?.limit }) };
    }
    if (!isChatKey(chat) || !keys().includes(chat)) return { success: false, text: noChatText(chat) };
    return { success: true, text: chatHistory(store, chat, { limit: args?.limit }) };
  }

  return {
    runPanelTool,
  };
}
