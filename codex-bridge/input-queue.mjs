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
// Все методы вызываются по одному: мост держит их под runLifecycleTransition.

import { randomUUID } from "node:crypto";

export const MAX_QUEUED = 50;

/** Записи из state.json; повреждённые отбрасываются. */
export function parseQueued(value) {
  return (Array.isArray(value) ? value : []).map(parseItem).filter(Boolean);
}

export function parseItem(item) {
  if (!item || typeof item.id !== "string" || typeof item.chatId !== "string" || !Array.isArray(item.input)) return null;
  return { id: item.id, chatId: item.chatId, messageId: item.messageId, input: item.input, scheduled: item.scheduled === true };
}

/**
 * getState() — состояние моста с queuedInputs и startingInput; save() его сохраняет.
 * activeChat() — чат идущего хода или null.
 * allowed(item) — допущен ли отправитель СЕЙЧАС: пока сообщение ждало, доступ могли отозвать.
 * run(item) — начать ход или добавить в ход того же чата; false — сейчас нельзя, подождать.
 * report(item, error) — сообщить отправителю об ошибке.
 */
export function createInputQueue({ getState, save, activeChat, allowed, run, report, log = () => {} }) {
  return {
    /** Порядок сообщений одного чата сохраняется: за ждущим сообщением ждут и следующие. */
    mustWait(chatId) {
      const active = activeChat();
      const { queuedInputs } = getState();
      if (active === null) return queuedInputs.length > 0;
      return active !== chatId || queuedInputs.some((item) => item.chatId === chatId);
    },

    async add({ chatId, messageId, input, scheduled = false }) {
      const state = getState();
      if (state.queuedInputs.length >= MAX_QUEUED) throw new Error("очередь агента заполнена, сообщение не принято: повторите позже");
      const item = { id: randomUUID(), chatId, messageId, input, scheduled };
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
      while (state.queuedInputs.length) {
        const [item, ...rest] = state.queuedInputs;
        const active = activeChat();
        if (active !== null && active !== item.chatId) return;
        const restore = () => { state.queuedInputs = [item, ...rest]; state.startingInput = null; };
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
