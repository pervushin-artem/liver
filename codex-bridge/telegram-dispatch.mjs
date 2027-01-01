// Входящее из Telegram: обновление под отметкой в state.json, доступ и кому оно — кнопкам и командам панели, группе (group-inbound.mjs) или личке (private-inbound.mjs).
import { noteSeenGroup } from "../console-core/seen-groups.mjs";
import { late } from "../console-core/wiring.mjs";
import { say } from "./bridge-texts.mjs";
import { formatError, safeErrorForTelegram } from "./bridge-util.mjs";

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createTelegramDispatch(bridge) {
  const {
    accessGate, busyNotice, chatLog, computerTools, panelCommands, perChat, runtime, slots, state, stateDir,
  } = bridge;
  const {
    handleGroupMessage, handlePrivateMessage, ownerChat, reportTrouble, saveState, sendText, slotKeyFor,
  } = late(bridge, "мост Codex");

  async function dispatchTelegramUpdate(update) {
    const updateId = Number(update?.update_id);
    if (!Number.isSafeInteger(updateId) || updateId < 0) {
      throw new Error("Telegram update не содержит валидный update_id");
    }

    // The claim is durable before Telegram's offset is advanced. A controlled
    // restart therefore cannot observe a false idle window between receiving an
    // update and publishing activeTurnId. An acknowledged-but-interrupted claim
    // is reported on startup, never replayed blindly.
    if (!state.pendingDispatchUpdateIds.includes(updateId)) {
      state.pendingDispatchUpdateIds = [...state.pendingDispatchUpdateIds, updateId];
      await saveState();
    }

    if (state.updateOffset <= updateId) {
      const previousOffset = state.updateOffset;
      state.updateOffset = updateId + 1;
      try {
        await saveState();
      } catch (error) {
        state.updateOffset = previousOffset;
        throw error;
      }
    }

    let handlingResolved = false;
    try {
      await handleUpdate(update);
      handlingResolved = true;
    } catch (error) {
      console.error(`[Telegram] ${formatError(error)}`);
      const chatId = update.message?.chat?.id;
      if (chatId) {
        try {
          await reportTrouble(String(chatId), undefined, say("codex.bridge_error", { error: safeErrorForTelegram(error) }));
          handlingResolved = true;
        } catch (sendError) {
          console.error(`[Telegram] Не удалось подтвердить error-report: ${formatError(sendError)}`);
        }
      }
    } finally {
      if (handlingResolved) {
        state.pendingDispatchUpdateIds = state.pendingDispatchUpdateIds.filter((id) => id !== updateId);
        await saveState();
      }
    }
  }

  async function handleUpdate(update) {
    // Кнопки у моста — только команд владельца (console-core/telegram-commands.mjs).
    if (update.callback_query) {
      if (panelCommands?.isCallback(update.callback_query)) await panelCommands.callback(update.callback_query);
      return;
    }
    // Правка человека хода не начинает: лента просто показывает то, что теперь в чате.
    if (update.edited_message) { chatLog.edited(update.edited_message); return; }
    if (update.message_reaction) {
      const { user, chat } = update.message_reaction;
      if (user && accessGate.allows(String(user.id), chat?.type, String(chat?.id ?? ""))) chatLog.reacted(update.message_reaction);
      return;
    }
    const message = update.message;
    // Группа, где бот есть, но её нет в списке доступа: сообщение отбрасывается, как всегда, а
    // группа отмечается для карточки доступа веб-панели — тем же модулем и в том же виде, что у
    // плагина и роутера Claude (console-core/seen-groups.mjs).
    const kind = message?.chat?.type;
    if ((kind === "group" || kind === "supergroup") && !accessGate.listsGroup(message.chat.id)) {
      noteSeenGroup(stateDir, { chatId: message.chat.id, title: message.chat.title }, { log: (text) => console.warn(`[группы] ${text}`) });
    }
    if (!message?.chat?.id || !message.from?.id) return;

    const chatId = String(message.chat.id);
    const senderId = String(message.from.id);
    const chatType = message.chat.type ?? "private";
    const group = chatType === "group" || chatType === "supergroup";
    // Команды владельца (/restart, /model, /effort) исполняет панель, а не агент: до Codex они не
    // доходят; отказ — тем, кому бот отвечает.
    if (panelCommands?.isCommand(message, runtime.botUsername)) {
      await panelCommands.command(message, { known: accessGate.allows(senderId, chatType, chatId) });
      return;
    }
    // Правило плагина Claude (gateMessage): личка — по списку, группа — по своей записи groups.
    if (accessGate.gate(message, runtime.botUsername) !== "deliver") {
      console.warn(`Заблокирован Telegram sender ${senderId} в chat ${chatId}`);
      return;
    }
    const reactions = chatLog.received(message);
    if (!group) await computerTools.ownerMessage?.();
    busyNotice.received(message, slots.get(slotKeyFor(chatId, chatType))?.activeTurn ?? null);
    // «Сессия на чат»: подпись чата и время для панели (status.json); в каталог они не попадают.
    if (perChat) {
      const chatSlot = slots.ensure(slotKeyFor(chatId, chatType));
      chatSlot.label = String(group ? message.chat.title ?? "" : message.from.username ? `@${message.from.username}` : message.from.first_name ?? "").slice(0, 120);
      chatSlot.lastActivity = new Date().toISOString();
    }

    const text = (message.text ?? message.caption ?? "").trim();
    if (group) await handleGroupMessage(message, text, reactions);
    else await handlePrivateMessage(message, text, reactions);
  }

  async function reportInterruptedDispatches() {
    const interruptedIds = state.pendingDispatchUpdateIds.filter((updateId) => updateId < state.updateOffset);
    if (!interruptedIds.length) return;
    const text = say("codex.recover.dispatch", { ids: interruptedIds.join(", ") });
    try {
      if (!ownerChat()) { console.warn(`[восстановление] ${text}`); } else await sendText(ownerChat(), text);
      state.pendingDispatchUpdateIds = state.pendingDispatchUpdateIds.filter(
        (updateId) => !interruptedIds.includes(updateId),
      );
      await saveState();
    } catch (error) {
      console.error(`[dispatch recovery] ${formatError(error)}`);
    }
  }

  return { dispatchTelegramUpdate, reportInterruptedDispatches };
}
