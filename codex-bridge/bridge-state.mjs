// state.json моста Codex: разбор прочитанного и чтение при запуске (state-file.mjs).
// Нет файла — состояние с чистого листа. Испорчен — отложен рядом, строка в журнал моста, с
// чистого листа. Занят дольше повтора — исключение: мост не стартует, а супервизор поднимет его
// снова; пустое состояние поверх живого файла стёрло бы поток агента, смещение Telegram,
// «свои» номера групп и сообщения, ждущие в очереди.

import { basename } from "node:path";

import { parseThreadRecord } from "./chat-slots.mjs";
import { parseItem, parseQueued } from "./input-queue.mjs";
import { readStateAtStart, why } from "./state-file.mjs";

/** Объект из state.json или пустой: массив и прочее — не он. */
function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

const text = (value) => (typeof value === "string" ? value : null);
const updateIds = (value) => [...new Set((Array.isArray(value) ? value : []).filter((id) => Number.isSafeInteger(id) && id >= 0))];
const strings = (value) => [...new Set((Array.isArray(value) ? value : []).filter((item) => typeof item === "string" && item))];

/** Состояние моста из прочитанного JSON; неверные поля — пусто, нет ничего — с чистого листа. */
export function parseBridgeState(parsed) {
  const source = plainObject(parsed);
  return {
    updateOffset: Number(source.updateOffset) || 0,
    updateBotId: text(source.updateBotId) ?? "", // чьё смещение (console-core/telegram-offset.mjs)
    threadId: text(source.threadId),
    initialized: Boolean(source.initialized),
    activeTurnId: text(source.activeTurnId),
    helpersActive: false, // помощники (helper-threads.mjs) кончились вместе с прежним app-server
    lastCompletedTurnId: text(source.lastCompletedTurnId),
    previousThreadId: text(source.previousThreadId),
    instructionsFingerprint: text(source.instructionsFingerprint),
    computerStopped: source.computerStopped === true,
    carryOver: typeof source.carryOver === "string" && source.carryOver ? source.carryOver : null,
    // Общий поток, отложенный на время «сессии на чат» (chat-slots.mjs, switchMode).
    shared: source.shared && typeof source.shared === "object" ? parseThreadRecord(source.shared) : null,
    // Отложенные общие потоки, которые уже не вернуть: их записи на диске — этого агента (disk-usage).
    retiredThreadIds: Array.isArray(source.retiredThreadIds) ? source.retiredThreadIds.filter((id) => typeof id === "string" && id) : [],
    // Разлогин переживает перезапуск моста: чинит его только вход. Метку «сменили аккаунт» (restart)
    // снимет поднятый app-server (owner-errors.mjs, loginReread).
    authFailure: source.authFailure && typeof source.authFailure === "object" ? source.authFailure : null,
    // Лимит подписки — тоже: {at, until, message}; снимается успешным ходом или сроком.
    usageLimit: source.usageLimit && typeof source.usageLimit === "object" ? source.usageLimit : null,
    finalizingTurnIds: strings(source.finalizingTurnIds),
    pendingDispatchUpdateIds: updateIds(source.pendingDispatchUpdateIds),
    commandUpdateIds: updateIds(source.commandUpdateIds), // команды владельца, исполненные раньше очереди (telegram-poll.mjs)
    pendingCommandUpdateIds: updateIds(source.pendingCommandUpdateIds), // из них — начатые и не законченные
    pendingScheduleDispatchIds: strings(source.pendingScheduleDispatchIds),
    queuedInputs: parseQueued(source.queuedInputs),
    startingInput: parseItem(source.startingInput),
    // Группы (group-chat.mjs): сторож петли, «свои» номера сообщений, контекст до ответа агента.
    groupLoops: plainObject(source.groupLoops),
    ownedMessages: plainObject(source.ownedMessages),
    groupContext: plainObject(source.groupContext),
    botPrivacy: source.botPrivacy === true,
  };
}

/**
 * state.json при запуске моста. log(text) — строка в журнал моста (испорченный отложен рядом).
 * Не читается (занят дольше повтора, нет прав) — исключение с причиной: мост не стартует.
 */
export function loadBridgeState(path, { log = () => {}, retry } = {}) {
  let parsed;
  try {
    parsed = readStateAtStart(path, {
      retry,
      onCorrupt: ({ aside, error }) => log(`state.json испорчен (${error.message}) — отложен в ${basename(aside)}, состояние с чистого листа`),
    });
  } catch (error) {
    throw Object.assign(new Error(`state.json не читается (${why(error)}) — мост не стартует, чтобы не начать с пустого и не затереть поток агента; супервизор поднимет его снова`), { code: error?.code, cause: error });
  }
  return parseBridgeState(parsed);
}
