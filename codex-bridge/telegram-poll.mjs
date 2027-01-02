// Опрос Telegram. Сообщения исполняются по одному и по порядку (telegram-dispatch.mjs, под замком
// жизненного цикла), а опрос их не ждёт: команды владельца (/restart, /model, /effort) и их кнопки
// исполняются сразу, как пришли, — и за зависшим ходом, который держит сообщения.
//
// Telegram подтверждаются только обновления, принятые на диск: ждущие своей очереди он отдаст
// новому процессу снова. Поэтому номера исполненных впереди команд — в state.json (commandUpdateIds):
// новый процесс не спросит и не перезапустит второй раз. За один ответ Telegram отдаёт до 100
// обновлений: команда за сотней ждущих видна, когда очередь сдвинется.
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
  const { dispatchTelegramUpdate, panelCommandOf, runLifecycleTransition, saveState, stateNotSaved, telegram } = late(bridge, "мост Codex");

  const waiting = []; // { id, update } — получены, но ещё не приняты на диск; по порядку
  let confirmed = state.updateOffset; // всё до этого номера принято на диск
  let working = false;
  let wake = () => {};
  let commands = Promise.resolve(); // команды владельца — по одной

  async function pollTelegram() {
    while (!runtime.stopping) {
      try {
        const offset = confirmed;
        const { result } = await telegram("getUpdates", { offset, timeout: 25, allowed_updates: [...CHAT_UPDATES, "callback_query"] });
        if (runtime.stopping) return;
        for (const update of result) receive(update);
        void work();
        if (result.length && (waiting.length || confirmed === offset)) await pause();
      } catch (error) {
        console.error(`[poll] ${formatError(error)}`);
        await delay(RETRY_MS);
      }
    }
  }

  function receive(update) {
    const id = Number(update?.update_id);
    if (!(id >= confirmed) || waiting.some((item) => item.id === id)) return;
    waiting.push({ id, update });
    const run = panelCommandOf(update);
    if (!run || state.commandUpdateIds.includes(id)) return;
    state.commandUpdateIds = [...state.commandUpdateIds, id];
    commands = commands.then(async () => {
      await saveState().catch(stateNotSaved);
      await run();
    }).catch((error) => console.error(`[панель] ${formatError(error)}`));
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

  /** Начатые команды владельца закончены: остановка ждёт ответ, который уже уходит. */
  const panelCommandsSettled = () => commands;

  return { panelCommandsSettled, pollTelegram };
}
