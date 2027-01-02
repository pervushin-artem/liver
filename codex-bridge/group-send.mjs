// Сторож петли ботов для сообщений хода в группе: сколько промежуточных можно, запись хода в пределы, финальный ответ на паузе петли.
import { chatKeyOfId, isGroupChatId } from "./group-chat.mjs";

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createGroupSend(bridge) {
  const { loopGuard, loopStore, runtime } = bridge;

  // Сторож петли в группе (docs/ЧАТЫ.md, «Группы у агентов под мостом Codex»). Ход — один ответ
  // в пределах replyBurst и replyPer10Min, сколько бы сообщений в нём ни было. Промежуточные
  // (commentary, файл, альбом, опрос) делят на ход replyBurst − 1 мест, одно всегда остаётся
  // финальному ответу: иначе промежуточные съели бы предел, и финальный ответ пропал бы молча.
  // Финальный ответ не уходит только на паузе петли ботов — и тогда не молча (noteDroppedFinal).
  // Предел записывается после того, как сообщение ушло: отказ Telegram его не тратит.

  /** Сколько промежуточных сообщений хода может уйти в группу. */
  const groupInterimCap = () => Math.max(0, Number(loopGuard.config.replyBurst ?? 5) - 1);

  /** Можно ли отправить сообщение хода context в его чат; ничего не записывает. → { ok, reason }. */
  function groupSendVerdict(context, { interim }) {
    const chatId = context?.chatId;
    if (!isGroupChatId(chatId)) return { ok: true };
    const key = chatKeyOfId(chatId);
    if (loopGuard.paused(key)) return { ok: false, paused: true, reason: `группа на паузе петли ботов (${loopStore.readState(key).loopReason ?? "предел"})` };
    if (!interim) return { ok: true };
    if ((context.groupInterim ?? 0) >= groupInterimCap()) return { ok: false, reason: `в группу за ход — не больше ${groupInterimCap()} промежуточных сообщений: одно место оставлено финальному ответу` };
    if (!context.groupCharged) return loopGuard.checkReply(key);
    return { ok: true };
  }

  /** Занять место промежуточного сообщения до отправки (два сообщения подряд не займут одно). */
  function groupReserve(context) {
    if (isGroupChatId(context?.chatId)) context.groupInterim = (context.groupInterim ?? 0) + 1;
  }

  /** Отправка не удалась — место вернуть. */
  function groupRelease(context) {
    if (isGroupChatId(context?.chatId) && context.groupInterim > 0) context.groupInterim -= 1;
  }

  /** Сообщение хода ушло в группу: ход записан в пределы один раз; ответ человека следом — продолжение разговора с этим ботом. */
  function groupSent(context) {
    if (!isGroupChatId(context?.chatId)) return;
    const key = chatKeyOfId(context.chatId);
    if (!context.groupCharged) { loopGuard.noteReply(key); context.groupCharged = true; }
    runtime.addressing?.noteOwnReply(key);
  }

  /** Финальный ответ не ушёл: группа на паузе петли. Журнал и state.json — панель покажет почему. */
  function noteDroppedFinal(context, reason) {
    console.warn(`[группы] ${context.chatId}: финальный ответ хода ${context.id} не отправлен — ${reason}. Пауза снимется, когда в группе напишет человек.`);
    loopStore.patchState(chatKeyOfId(context.chatId), { droppedAt: new Date().toISOString(), chatId: String(context.chatId) });
  }

  return {
    groupRelease, groupReserve, groupSendVerdict, groupSent, noteDroppedFinal,
  };
}
