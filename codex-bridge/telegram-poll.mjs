// Опрос Telegram. Сообщения исполняются по одному и по порядку (telegram-dispatch.mjs, под замком
// жизненного цикла), а опрос их не ждёт: команды владельца (/restart, /model, /effort) с кнопками и
// справка (/status, /help) исполняются сразу, как пришли, — и за зависшим ходом, который держит сообщения.
//
// Telegram подтверждаются только обновления, принятые на диск: ждущие своей очереди он отдаст
// новому процессу снова. Поэтому номера исполненных впереди команд — в state.json (commandUpdateIds):
// новый процесс не спросит и не перезапустит второй раз; начатые и не законченные — в
// pendingCommandUpdateIds: о них он скажет владельцу (reportInterruptedCommands). За один ответ Telegram отдаёт до 100
// обновлений: команда за сотней ждущих видна, когда очередь сдвинется.
//
// Номера обновлений — у каждого бота свои: боту сменили токен — смещение прежнего к ним не подходит.
import { CHAT_UPDATES } from "../console-core/chat-log.mjs";
import { late } from "../console-core/wiring.mjs";
import { delay, formatError } from "./bridge-util.mjs";

/** Пауза опроса, пока есть ждущие: на неподтверждённые Telegram отвечает сразу, без длинного ожидания. */
const PEEK_MS = 1000;
/** Пауза после сбоя опроса или записи состояния. */
const RETRY_MS = 2000;

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createTelegramPoll(bridge) {
  const { runtime, state } = bridge;
  const { dispatchTelegramUpdate, immediateCommandOf, runLifecycleTransition, saveState, stateNotSaved, telegram } = late(bridge, "мост Codex");

  const waiting = []; // { id, update } — получены, но ещё не приняты на диск; по порядку
  let confirmed = state.updateOffset; // всё до этого номера принято на диск
  let working = false;
  let wake = () => {};
  let commands = Promise.resolve(); // команды — по одной

  async function pollTelegram() {
    while (!runtime.stopping) {
      try {
        const offset = confirmed;
        const { result } = await telegram("getUpdates", { offset, timeout: 25, allowed_updates: [...CHAT_UPDATES, "callback_query"] });
        if (runtime.stopping) return;
        // Меньше запрошенного Telegram отдаёт, только когда такого номера у бота ещё не было. Ждущих нет:
        // их он отдал бы вместе с остальными.
        if (result.length && !waiting.length && result.every((update) => Number(update?.update_id) < offset)) startNumberingOver(offset);
        for (const update of result) receive(update);
        void work();
        if (result.length && (waiting.length || confirmed === offset)) await pause();
      } catch (error) {
        console.error(`[poll] ${formatError(error)}`);
        await delay(RETRY_MS);
      }
    }
  }

  function startNumberingOver(offset) {
    console.warn(`[poll] номера обновлений Telegram начались заново (ждали с ${offset}): другой бот или долгий простой — принимаю с начала`);
    confirmed = 0;
    state.updateOffset = 0;
    state.commandUpdateIds = [];
  }

  function receive(update) {
    const id = Number(update?.update_id);
    if (!(id >= confirmed) || waiting.some((item) => item.id === id)) return;
    waiting.push({ id, update });
    const run = immediateCommandOf(update);
    if (!run || state.commandUpdateIds.includes(id)) return;
    state.commandUpdateIds = [...state.commandUpdateIds, id];
    state.pendingCommandUpdateIds = [...state.pendingCommandUpdateIds, id];
    commands = commands.then(async () => {
      await saveState().catch(stateNotSaved);
      try { await run(); } catch (error) { console.error(`[команды] ${formatError(error)}`); }
      state.pendingCommandUpdateIds = state.pendingCommandUpdateIds.filter((item) => item !== id);
      await saveState().catch(stateNotSaved);
    });
  }

  /** Полученное — по порядку; опрос этого не ждёт. Не записалось — то же обновление ещё раз. */
  async function work() {
    if (working) return;
    working = true;
    while (waiting.length && !runtime.stopping) {
      const { id, update } = waiting[0];
      const claimed = () => {
        confirmed = id + 1;
        waiting.shift();
        if (!waiting.length) wake();
      };
      try {
        if (state.commandUpdateIds.includes(id)) await passCommand(id).then(claimed);
        else await runLifecycleTransition(() => (runtime.stopping ? undefined : dispatchTelegramUpdate(update, claimed)));
      } catch (error) {
        console.error(`[poll] ${formatError(error)}`);
        await delay(RETRY_MS);
      }
    }
    working = false;
  }

  /** Команда уже исполняется сама — здесь только сдвинуть смещение за неё. */
  async function passCommand(id) {
    const previousOffset = state.updateOffset;
    state.updateOffset = id + 1;
    state.commandUpdateIds = state.commandUpdateIds.filter((item) => item !== id);
    try { await saveState(); } catch (error) {
      state.updateOffset = previousOffset;
      state.commandUpdateIds = [...state.commandUpdateIds, id];
      throw error;
    }
  }

  function pause() {
    return new Promise((done) => {
      const timer = setTimeout(done, PEEK_MS);
      wake = () => { clearTimeout(timer); done(); };
    });
  }

  /** Начатые команды закончены: остановка ждёт ответ, который уже уходит (bridge-shutdown.mjs). */
  const commandsSettled = () => commands;

  return { commandsSettled, pollTelegram };
}
