// Ввод агенту: собрать из сообщения человека, передать сейчас или поставить в очередь (input-queue.mjs), сказать о сбое; чей это ввод — владельца или нет.
import { senderLine } from "../console-core/telegram-gate.mjs";
import { noteUsageLimit } from "../console-core/usage-limit.mjs";
import { late } from "../console-core/wiring.mjs";
import { say } from "./bridge-texts.mjs";
import { formatError, textInput } from "./bridge-util.mjs";
import { neutralizeHeaders } from "./group-chat.mjs";

/**
 * Дополнить ввод сообщения строками моста. Порядок: контекст группы, строка отправителя, строка
 * чата, само сообщение, реакции. Строки человека, похожие на строки моста, помечаются цитатой.
 */
export function composeInput(input, message, { ownerUserId, reactions = "", header = "", context = "" }) {
  for (const entry of input) if (entry.type === "text") entry.text = neutralizeHeaders(entry.text);
  if (reactions) input.push(textInput(`Реакции с прошлого сообщения: ${reactions}`));
  if (header) input.unshift(textInput(header));
  // Кто пишет — до самого сообщения: правила «только владельцу» без этого не работают.
  const sender = senderLine(message, ownerUserId);
  if (sender) input.unshift(textInput(sender));
  if (context) input.unshift(textInput(context));
  return input;
}

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createAgentInput(bridge) {
  const { accessGate, inputQueue, ownerUserId, restart, restartPlan, runtime, slots, state } = bridge;
  const {
    errorForOwner, limitForOwner, loginAccepted, noteAuthFailure, pumpInputs, reportTrouble,
    saveState, scheduleRestart, sendText, slotKeyFor, stateNotSaved, submitToCodex,
  } = late(bridge, "мост Codex");

  let submitChain = Promise.resolve();

  /** Передать готовый ввод агенту по цепочке: сообщения одного моста — по одному. */
  async function submitInput(message, input, { chatType, senderId }) {
    const chatId = String(message.chat.id);
    const preview = input
      .filter((entry) => entry.type === "text")
      .map((entry) => entry.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .slice(0, 180);
    console.log(`\n[Telegram → Codex] #${message.message_id}: ${preview || "[вложение]"}`);

    submitChain = submitChain
      .then(() => acceptInput(chatId, message.message_id, input, { chatType, senderId }))
      .catch((error) => reportSubmitFailure(chatId, message.message_id, error));
    await submitChain;
  }

  async function reportSubmitFailure(chatId, messageId, error) {
    console.error(`[submit] ${formatError(error)}`);
    const limit = noteUsageLimit(state, formatError(error));
    if (limit) loginAccepted();
    if (limit || noteAuthFailure(error)) await saveState().catch(stateNotSaved);
    await reportTrouble(chatId, messageId, limit ? limitForOwner(limit) : errorForOwner(error)).catch(() => { /* сам сбой уже в журнале строкой выше */ });
  }

  /**
   * Сообщение не от владельца: группа или другой человек (turn-origin.mjs). Владелец — id из 2FA;
   * без 2FA — допущенный в личке, пишущий в личку (как и раньше, ему верят как владельцу).
   * Пробуждение по расписанию — владельца: завести расписание можно только в его ходе.
   */
  function foreignInput({ scheduled = false, chatType = "private", senderId = "" }) {
    if (scheduled) return false;
    if (ownerUserId) return String(senderId) !== ownerUserId;
    return chatType !== "private" || !accessGate.allows(String(senderId), "private");
  }

  /** Передать сообщение агенту сейчас или поставить в очередь (input-queue.mjs). */
  async function acceptInput(chatId, messageId, input, { scheduled = false, chatType = "private", senderId = chatId } = {}) {
    const slot = slots.ensure(slotKeyFor(chatId, chatType));
    const foreign = foreignInput({ scheduled, chatType, senderId });
    // Попытки поднять app-server кончились, а человек пишет снова — ещё один ограниченный круг, а
    // сообщение ждёт его в очереди. Пробуждение по расписанию круга не начинает: повторялось бы без конца.
    if (!runtime.appServer && restart.gaveUp && !scheduled && !runtime.stopping) scheduleRestart(restartPlan.rearm());
    if (!inputQueue.mustWait(chatId, slot.key) && (await submitToCodex(slot, chatId, messageId, input, { foreign })) !== false) return;
    const otherChat = slot.activeTurn !== null && slot.activeTurn.chatId !== chatId;
    await inputQueue.add({ chatId, chatType, senderId, messageId, input, scheduled });
    console.log(`[очередь] Сообщение #${messageId} ждёт своего хода`);
    // В группе — без служебного «занят»: группе он шум, ответ придёт своим ходом.
    if (otherChat && !scheduled && chatType === "private") {
      await sendText(chatId, say("codex.busy_other_chat"), messageId).catch(() => { /* сообщение уже в очереди: без этого уведомления не потеряется */ });
    } else if (slot.unread && !slots.ready(slot) && !scheduled && chatType === "private") {
      await sendText(chatId, say("codex.chat.unreadable"), messageId).catch(() => { /* сообщение уже в очереди: без этого уведомления не потеряется */ });
    }
    pumpInputs();
  }

  return { acceptInput, foreignInput, reportSubmitFailure, submitInput };
}
