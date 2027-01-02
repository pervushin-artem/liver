// Сообщение лички: справка (/status, /help), /new или ввод агенту.
import { late } from "../console-core/wiring.mjs";
import { composeInput } from "./agent-input.mjs";
import { appServerError } from "./app-server-client.mjs";
import { say, tr } from "./bridge-texts.mjs";
import { safeErrorForTelegram } from "./bridge-util.mjs";
import { SHARED_SLOT, retireThreads } from "./chat-slots.mjs";

function matchesCommand(text, command) {
  return text === command || text.startsWith(`${command}@`);
}

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createPrivateInbound(bridge) {
  const {
    approvalPolicy, effort, engineCaps, localModel, networkAccess, ownedMessages, ownerUserId,
    perChat, restart, restartPlan, runtime, sandbox, slots, state,
  } = bridge;
  const {
    anyActiveTurn, buildCodexInput, ensureLocalBackend, errorForOwner, initializeCodexThread, rpc, saveState,
    scheduleRestart, sendText, slotDirs, slotKeyFor, submitInput, telegram, turnModel, unloadSlot,
    waitForFinalizations, waitForIdle,
  } = late(bridge, "мост Codex");

  /**
   * Справка (/status, /help, /start) — функцией, которая даёт текст ответа; остальное — null. Ни хода, ни
   * разговора она не меняет, поэтому ждать очереди ей незачем (telegram-dispatch.mjs, immediateCommandOf).
   * /new — ждёт: он прерывает ход и сбрасывает поток, а сообщения, пришедшие до него, — ещё прежнего разговора.
   */
  function infoAnswerOf(message) {
    const chatType = message.chat.type ?? "private";
    if (chatType !== "private") return null;
    const text = (message.text ?? message.caption ?? "").trim();
    if (matchesCommand(text, "/status")) return () => statusText(slots.ensure(slotKeyFor(String(message.chat.id), chatType)));
    if (matchesCommand(text, "/help") || text === "/start") return () => say("codex.help");
    return null;
  }

  async function handlePrivateMessage(message, text, reactions) {
    const chatId = String(message.chat.id);
    const chatType = message.chat.type ?? "private";
    const slot = slots.ensure(slotKeyFor(chatId, chatType));
    const reply = (answer) => sendText(chatId, answer, message.message_id);
    if (matchesCommand(text, "/new")) { await startNewThread(slot, chatId, reply); return; }

    void telegram("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => { /* «печатает» — украшение: не ушло, и ладно */ });
    const input = await buildCodexInput(message, { inbox: slotDirs(slot).inbox });
    if (!input.length) { await reply(say("codex.unsupported")); return; }
    composeInput(input, message, { ownerUserId, reactions });
    ownedMessages.add(chatId, message.message_id);
    await submitInput(message, input, { chatType, senderId: String(message.from.id) });
  }

  /**
   * Ответ на /status. Чат «сессии на чат» видит своё: песочницу своего потока (у гостя — только
   * чтение), свою очередь и свой ход; о других чатах агента ему знать нечего.
   */
  function statusText(slot) {
    const own = perChat && slot.key !== SHARED_SLOT;
    return say("codex.status", {
      model: localModel ? `${turnModel()} · ${tr(`codex.status.provider.${engineCaps.id}`)}` : turnModel(),
      effort: localModel ? "—" : effort,
      sandbox: slot.limited ? "read-only" : sandbox,
      approvals: approvalPolicy,
      queued: own ? state.queuedInputs.filter((item) => slotKeyFor(item.chatId, item.chatType) === slot.key).length : state.queuedInputs.length,
      thread: slot.threadId ?? slot.record.threadId,
      network: tr(!slot.limited && (networkAccess || sandbox === "danger-full-access") ? "codex.status.network_on" : "codex.status.network_off"),
      busy: tr((own ? slot.activeTurn : anyActiveTurn()) ? "codex.status.busy" : "codex.status.idle"),
    });
  }

  /** /new: прервать ход этого чата и начать поток с чистого листа. Ход другого слота идёт дальше. */
  async function startNewThread(slot, chatId, reply) {
    // thread.json чата не читается: прежний поток неизвестен — не сбрасывать его вслепую.
    if (!slots.ready(slot)) { await reply(say("codex.chat.unreadable_new")); return; }
    // app-server завершился и поднимается (или попытки кончились): разговор не трогаем.
    if (!runtime.appServer && (!localModel || restart.timer || restart.running || restart.gaveUp)) {
      if (restart.gaveUp) scheduleRestart(restartPlan.rearm());
      await reply(errorForOwner(appServerError("down", "/new: Codex app-server не запущен")));
      return;
    }
    if (localModel && !anyActiveTurn()) {
      try { await ensureLocalBackend(); } catch (error) { await reply(errorForOwner(error)); return; }
    }
    if (slot.activeTurn?.id && !(await interruptTurn(slot, chatId, reply))) return;
    await waitForFinalizations();
    // «Сессия на чат»: прежний поток этого чата отписывается (B5), соседние чаты не трогаются.
    if (perChat) await unloadSlot(slot);
    // Прежний поток — агенту и дальше (место на диске), а не «прочему».
    retireThreads(state, [slot.record.threadId, slot.record.previousThreadId]);
    if (slot.key !== SHARED_SLOT) await saveState();
    slot.record.threadId = null;
    slot.record.initialized = false;
    slot.record.activeTurnId = null;
    slot.record.lastCompletedTurnId = null;
    slot.record.carryOver = null;
    await initializeCodexThread(slot);
    await reply(say("codex.new.done"));
  }

  /** Прервать идущий ход слота: его ответ не уходит. false — не вышло, человеку сказано, ход продолжается. */
  async function interruptTurn(slot, chatId, reply) {
    const turn = slot.activeTurn;
    turn.suppressDelivery = true;
    try {
      await rpc("turn/interrupt", { threadId: turn.threadId, turnId: turn.id });
      await waitForIdle(10000, slot);
      if (turn.chatId !== chatId) {
        await sendText(turn.chatId, say("codex.new.interrupted"), turn.replyTo).catch(() => { /* тот чат недоступен — /new всё равно выполняется */ });
      }
      return true;
    } catch (error) {
      if (slot.activeTurn === turn) turn.suppressDelivery = false;
      await reply(say("codex.new.failed", { error: safeErrorForTelegram(error) }));
      return false;
    }
  }

  return { handlePrivateMessage, infoAnswerOf };
}
