// Очередь сообщений Codex, которые нельзя добавить в идущий ход.
//
// Ход отвечает в один чат. Сообщение другого допущенного человека добавлялось в чужой ход,
// и ответ на него уходил не тому (находка независимой проверки, 30.11.2026). Теперь оно
// ждёт своего хода.
//
// Очередь лежит в state.json, а не в памяти: отметка «сообщение принято» у Telegram уже
// сдвинута, и после перезапуска второй раз оно не придёт. Перед запуском запись
// переносится в state.startingInput. Мост упал в этот момент — неизвестно, начался ли ход,
// поэтому вслепую он не повторяется, а человек получает сообщение (reportInterrupted).
//
// Слоты чатов (chat-slots.mjs): у каждого слота свой поток и свой ход. Сообщение ждёт, если
// его слот занят ходом другого чата или если ходов уже столько, сколько можно одновременно
// (canStart). Порядок сообщений одного слота сохраняется; сообщение свободного слота не ждёт
// занятого чужого. В общем режиме слот один — очередь та же, что была.
//
// Все методы вызываются по одному: мост держит их под runLifecycleTransition.

import { randomUUID } from "node:crypto";

const SHARED_SLOT = "shared";
const CHAT_TYPES = ["private", "group", "supergroup"];

export const MAX_QUEUED = 50;

/** Записи из state.json; повреждённые отбрасываются. */
export function parseQueued(value) {
  return (Array.isArray(value) ? value : []).map(parseItem).filter(Boolean);
}

/**
 * Запись очереди. Записи прежних версий — без вида чата и отправителя: тогда мост слушал только
 * личку, и отправитель — сам чат. В группе отправитель свой: доступ проверяется по нему.
 */
export function parseItem(item) {
  if (!item || typeof item.id !== "string" || typeof item.chatId !== "string" || !Array.isArray(item.input)) return null;
  const chatType = CHAT_TYPES.includes(item.chatType) ? item.chatType : "private";
  const senderId = typeof item.senderId === "string" && /^\d{1,20}$/.test(item.senderId) ? item.senderId : chatType === "private" ? item.chatId : null;
  if (!senderId) return null;
  return { id: item.id, chatId: item.chatId, chatType, senderId, messageId: item.messageId, input: item.input, scheduled: item.scheduled === true };
}

/**
 * getState() — состояние моста с queuedInputs и startingInput; save() его сохраняет.
 * slotOf(item) — ключ слота записи (по умолчанию общий).
 * activeChat(slotKey) — чат идущего хода этого слота или null.
 * canStart() — можно ли начать ещё один ход (предел одновременных ходов); по умолчанию да.
 * priority(item) — чья запись начинается первой, когда можно начать несколько (меньше — раньше;
 *   «сессия на чат»: личка владельца — 0). Порядок записей одного слота не меняется.
 * allowed(item) — допущен ли отправитель item.senderId в чате item.chatId СЕЙЧАС: пока сообщение
 *   ждало, доступ могли отозвать.
 * waiting(slotKey) — слот сейчас не принимает ходов (thread.json чата не читается): его записи
 *   ждут, а записи других слотов идут мимо них.
 * run(item) — начать ход или добавить в ход того же чата; false — сейчас нельзя, подождать.
 * report(item, error) — сообщить отправителю об ошибке.
 */
export function createInputQueue({ getState, save, slotOf = () => SHARED_SLOT, activeChat, canStart = () => true, priority = () => 0, allowed, run, report, log = () => {}, waiting = () => false }) {
  /** Ждать ли записи слота slotKey от чата chatId: слот не принимает ходов, занят другим чатом или ходов уже предел. */
  const blocked = (slotKey, chatId) => {
    if (waiting(slotKey)) return true;
    const active = activeChat(slotKey);
    return active === null ? !canStart() : active !== chatId;
  };
  return {
    /** Порядок сообщений одного слота сохраняется: за ждущим сообщением ждут и следующие. */
    mustWait(chatId, slotKey = SHARED_SLOT) {
      const active = activeChat(slotKey);
      const queued = getState().queuedInputs.filter((item) => slotOf(item) === slotKey);
      if (active === null) return queued.length > 0 || !canStart();
      return active !== chatId || queued.some((item) => item.chatId === chatId);
    },

    async add({ chatId, chatType = "private", senderId = chatId, messageId, input, scheduled = false }) {
      const state = getState();
      if (state.queuedInputs.length >= MAX_QUEUED) throw new Error("очередь агента заполнена, сообщение не принято: повторите позже");
      const item = { id: randomUUID(), chatId, chatType, senderId: String(senderId), messageId, input, scheduled };
      state.queuedInputs = [...state.queuedInputs, item];
      try {
        await save();
      } catch (error) {
        state.queuedInputs = state.queuedInputs.filter((other) => other !== item);
        throw error;
      }
    },

    /** Запустить всё, что можно сейчас. Бросает, только если не сохранилось состояние. */
    async drain() {
      const state = getState();
      for (;;) {
        // Первая запись каждого слота — кандидат: занятый слот пропускается вместе со всеми своими
        // следующими записями, чтобы не нарушить их порядок. Из кандидатов — с меньшим priority,
        // при равном — пришедшая раньше.
        const seen = new Set();
        let index = -1;
        state.queuedInputs.forEach((entry, at) => {
          const key = slotOf(entry);
          if (seen.has(key)) return;
          seen.add(key);
          if (blocked(key, entry.chatId)) return;
          if (index < 0 || priority(entry) < priority(state.queuedInputs[index])) index = at;
        });
        if (index < 0) return;
        const item = state.queuedInputs[index];
        const rest = state.queuedInputs.filter((_, at) => at !== index);
        const restore = () => { state.queuedInputs = [...rest.slice(0, index), item, ...rest.slice(index)]; state.startingInput = null; };
        state.queuedInputs = rest;
        state.startingInput = item;
        try {
          await save();
        } catch (error) {
          restore();
          throw error;
        }
        let started = true;
        if (!item.scheduled && !allowed(item)) {
          log(`сообщение #${item.messageId} снято с очереди: доступ отправителя отозван`);
        } else {
          try {
            started = (await run(item)) !== false;
          } catch (error) {
            await report(item, error);
          }
        }
        if (started) state.startingInput = null;
        else restore();
        await save();
        if (!started) return;
      }
    },

    /** После падения: о сообщении с неизвестной судьбой — отправителю, без повтора. */
    async reportInterrupted(send) {
      const state = getState();
      const item = state.startingInput;
      if (!item) return;
      if (item.scheduled || allowed(item)) {
        await send(item, "Мост оборвался в момент передачи вашего сообщения из очереди агенту. Выполнилось ли оно, неизвестно, поэтому само не повторяется: проверьте результат и при необходимости отправьте ещё раз.");
      }
      state.startingInput = null;
      await save();
    },
  };
}
