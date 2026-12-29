// Слоты чатов и очередь сообщений моста (chat-slots.mjs, input-queue.mjs): слот сообщения чата,
// идёт ли ход, очередь ввода, которому нельзя попасть в идущий ход, и её запуск.
import { late } from "../console-core/wiring.mjs";
import { formatError } from "./bridge-util.mjs";
import { createChatSlots, slotKeyOf } from "./chat-slots.mjs";
import { createInputQueue } from "./input-queue.mjs";

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createChatQueue(bridge) {
  const { accessGate, ownerKey, perChat, runtime, state, stateDir, turnLimit } = bridge;
  const { decorateSlot, foreignInput, reportSubmitFailure, runLifecycleTransition, saveState, submitToCodex } = late(bridge, "мост Codex");

  // thread.json чата не читается (антивирус) — слот «не прочитан»: ходов и записей нет, пока файл
  // не прочитается (chat-slots.mjs, ready); прочитался — лимит чата из прочитанного.
  const slots = createChatSlots({ stateDir, getState: () => state, saveState, strict: perChat, log: (message) => console.warn(`[слоты] ${message}`), decorate: (slot) => decorateSlot(slot), reread: (slot) => { slot.limit = slot.record.limit ?? null; } });
  /** Сбой записи thread.json: о серии сбоев слоты сказали сами (noted) — здесь только прочее. */
  function slotNotSaved(error) {
    if (!error?.noted) console.warn(`[слоты] ${formatError(error)}`);
  }
  // Сообщения чата, чей thread.json не читается, ждут в очереди: она пробуется снова раз в 10 с.
  let unreadPump = null;
  function retryUnreadLater() {
    if (unreadPump) return;
    unreadPump = setTimeout(() => { unreadPump = null; pumpInputs(); }, 10_000);
    unreadPump.unref?.();
  }

  /** Слот сообщения чата chatId (вид чата — private, group, supergroup). */
  const slotKeyFor = (chatId, chatType = "private") => slotKeyOf({ id: chatId, type: chatType }, { perChat });
  /** Ход хоть одного слота идёт. */
  const anyActiveTurn = () => slots.active().length > 0;

  // Сообщения, которым нельзя попасть в идущий ход (input-queue.mjs).
  const inputQueue = createInputQueue({
    getState: () => state,
    save: saveState,
    slotOf: (item) => slotKeyFor(item.chatId, item.chatType),
    // thread.json чата не читается: его сообщения ждут (повтор раз в 10 с), остальные чаты — мимо.
    waiting: (key) => {
      const slot = slots.get(key);
      if (!slot?.unread || slots.ready(slot)) return false;
      retryUnreadLater();
      return true;
    },
    activeChat: (key) => slots.get(key)?.activeTurn?.chatId ?? null,
    // «Сессия на чат»: ходов разных чатов не больше turnLimit; личка владельца — первой в очереди.
    canStart: () => slots.active().length < turnLimit,
    priority: (item) => (ownerKey && slotKeyFor(item.chatId, item.chatType) === ownerKey ? 0 : 1),
    // Отправитель — свой у сообщения группы; у записи лички прежних версий — сам чат.
    allowed: (item) => accessGate.allows(item.senderId, item.chatType, item.chatId),
    // Нажали «Остановить»: новых ходов не начинаем, очередь дождётся следующего запуска.
    run: (item) => (runtime.shutdownMode === "interrupt" ? false : submitToCodex(slots.ensure(slotKeyFor(item.chatId, item.chatType)), item.chatId, item.messageId, item.input, { foreign: foreignInput(item) })),
    report: (item, error) => reportSubmitFailure(item.chatId, item.messageId, error),
    log: (message) => console.warn(`[очередь] ${message}`),
  });

  function pumpInputs() {
    if (runtime.stopping || !state.queuedInputs.length) return;
    void runLifecycleTransition(async () => {
      if (!runtime.stopping) await inputQueue.drain();
    }).catch((error) => { if (!error?.noted) console.error(`[очередь] ${formatError(error)}`); });
  }

  return { anyActiveTurn, inputQueue, pumpInputs, retryUnreadLater, slotKeyFor, slotNotSaved, slots };
}
