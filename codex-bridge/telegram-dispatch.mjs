// Входящее из Telegram: команда владельца панели или сообщение под отметкой в state.json — доступ и кому оно, группе (group-inbound.mjs) или личке (private-inbound.mjs).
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

  /**
   * Команда владельца (/restart, /model, /effort) или её кнопка (console-core/telegram-commands.mjs) —
   * функцией «исполнить»; остальное — null. Исполняет панель, а не агент: до Codex они не доходят, и
   * зависший ход их не держит (telegram-poll.mjs). Отказ — тем, кому бот отвечает.
   */
  function panelCommandOf(update) {
    if (panelCommands?.isCallback(update.callback_query)) return () => panelCommands.callback(update.callback_query);
    const message = update.message;
    if (!message?.chat?.id || !message.from?.id || !panelCommands?.isCommand(message, runtime.botUsername)) return null;
    return async () => {
      noteGroup(message);
      try {
        await panelCommands.command(message, { known: accessGate.allows(String(message.from.id), message.chat.type ?? "private", String(message.chat.id)) });
      } catch (error) { await reportUpdateFailure(update, error); }
    };
  }

  // Группа, где бот есть, но её нет в списке доступа: сообщение отбрасывается, как всегда, а
  // группа отмечается для карточки доступа веб-панели — тем же модулем и в том же виде, что у
  // плагина и роутера Claude (console-core/seen-groups.mjs).
  function noteGroup(message) {
    const kind = message?.chat?.type;
    if ((kind === "group" || kind === "supergroup") && !accessGate.listsGroup(message.chat.id)) {
      noteSeenGroup(stateDir, { chatId: message.chat.id, title: message.chat.title }, { log: (text) => console.warn(`[группы] ${text}`) });
    }
  }

  /** Сбой обработки — в журнал и человеку. true — человек о нём знает. */
  async function reportUpdateFailure(update, error) {
    console.error(`[Telegram] ${formatError(error)}`);
    const chatId = update.message?.chat?.id;
    if (!chatId) return false;
    try {
      await reportTrouble(String(chatId), undefined, say("codex.bridge_error", { error: safeErrorForTelegram(error) }));
      return true;
    } catch (sendError) {
      console.error(`[Telegram] Не удалось подтвердить error-report: ${formatError(sendError)}`);
      return false;
    }
  }

  /** onClaimed() — обновление принято на диск: Telegram его можно подтвердить, хотя обработка ещё идёт. */
  async function dispatchTelegramUpdate(update, onClaimed = () => {}) {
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
    onClaimed();

    let handlingResolved = false;
    try {
      await handleUpdate(update);
      handlingResolved = true;
    } catch (error) {
      handlingResolved = await reportUpdateFailure(update, error);
    } finally {
      if (handlingResolved) {
        state.pendingDispatchUpdateIds = state.pendingDispatchUpdateIds.filter((id) => id !== updateId);
        await saveState();
      }
    }
  }

  async function handleUpdate(update) {
    // Кнопки у моста — только команд владельца: они и сами команды сюда не доходят (panelCommandOf).
    if (update.callback_query) return;
    // Правка человека хода не начинает: лента просто показывает то, что теперь в чате.
    if (update.edited_message) { chatLog.edited(update.edited_message); return; }
    if (update.message_reaction) {
      const { user, chat } = update.message_reaction;
      if (user && accessGate.allows(String(user.id), chat?.type, String(chat?.id ?? ""))) chatLog.reacted(update.message_reaction);
      return;
    }
    const message = update.message;
    noteGroup(message);
    if (!message?.chat?.id || !message.from?.id) return;

    const chatId = String(message.chat.id);
    const senderId = String(message.from.id);
    const chatType = message.chat.type ?? "private";
    const group = chatType === "group" || chatType === "supergroup";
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

  return { dispatchTelegramUpdate, panelCommandOf, reportInterruptedDispatches };
}
