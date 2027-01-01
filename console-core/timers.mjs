// Таймеры панели: долговечные расписания агентов (запрос оператора 31.10.2026).
//
// Зачем. Агент Claude умеет ставить себе задания сам (CronCreate, /loop), но они
// живут в памяти сессии: «Recurring tasks auto-expire after 7 days» и пропадают при
// перезапуске. Оператору нужно другое — «раз в час проверяй почту», бессрочно, видно
// и управляемо в панели. Поэтому расписанием владеет ПАНЕЛЬ, а не сессия:
//
//   %AGENT_CONSOLE_HOME%\timers.json          что и когда будить (timers-store.mjs)
//   %AGENT_CONSOLE_HOME%\timers\inbox\<id>\   события, ждущие доставки в сессию
//   %AGENT_CONSOLE_HOME%\timers\keys\<id>.key ключ подписи событий агента
//   %AGENT_CONSOLE_HOME%\timers\listeners\    кто сейчас слушает в сессии агента
//
// Доставка в живую сессию Claude — хуком с `asyncRewake` (timer-listener.mjs): Claude
// Code держит такой хук в фоне и, когда тот выходит с кодом 2, будит модель его
// выводом — и простаивающую тоже. Проверено исполнением на claude 2.1.316: событие
// дошло до простаивающей сессии за ~6 с. Почему не канал MCP и не ввод в консоль —
// docs/ТАЙМЕРЫ.md.
//
// Таймер не исчезает сам НИКОГДА: ни сроком жизни, ни перезапуском. Конец — только
// явный (`until`, задаётся оператором) или удаление. Закончившийся по `until` таймер
// остаётся в списке с пометкой.
//
// Все изменения timers.json идут под одним замком (withStoreLock): пишут его демон,
// хук в сессии, консольная и веб-панель, и без замка они затирали бы друг друга.
//
// Этот файл — корень: команда (CLI ниже) и все имена таймеров, которые зовут другие модули,
// тесты и PowerShell через timers-cli.mjs. Дела — модулями:
//   timers-text.mjs     — тексты итогов: detail по-русски и ключ для перевода;
//   timers-base.mjs     — лёгкая основа: пути, замок хранилища, пульс, место слушателя (её одну
//                         держит слушатель в сессии, пока ждёт);
//   timers-store.mjs    — timers.json под замком, агент таймера по id;
//   timers-presence.mjs — спящие, место демона;
//   timers-schedule.mjs — разбор и проверка расписания, следующий срок, «закончился», словами;
//   timers-events.mjs   — ящик агента, подпись событий, запись без дубля, история;
//   timers-ops.mjs      — кто вызывает и что ему видно; список, завести, изменить, удалить;
//   timers-day.mjs      — запуски за сутки (страница «Расписание»);
//   timers-console.mjs  — одно событие — один доставщик: захват вводом в консоль, квитанции,
//                         забор слушателем, отказ и сбой ждущих;
//   timers-prompt.mjs   — текст, который увидит агент;
//   timers-fire.mjs     — адаптеры доставки по движку, тик планировщика, «запустить сейчас»,
//                         просьбы поднять агента.

import { isMain } from "./platform/is-main.mjs";

export { resultText, localizeResult } from "./timers-text.mjs";
export {
  TIMERS_VERSION, timersFile, timersDir, inboxDir, keyFile, listenerFile, startRequestFile, historyFile,
  panelStateFile, daemonFile, withStoreLock, emptyTimers, loadTimers, saveTimers, resolveAgent,
} from "./timers-store.mjs";
export {
  DAEMON_TICK_MS, LISTENER_BEAT_MS, beatFresh, touchBeat, readListener, writePanelState,
  readDaemon, claimDaemon, retireDaemon, stopDaemon, heartbeat,
} from "./timers-presence.mjs";
export {
  AGENT_LIMITS, OPERATOR_LIMITS, parseEvery, parseMoment, scheduleFromInput, validateSchedule,
  timerEnded, computeNext, describeSchedule,
} from "./timers-schedule.mjs";
export { MAIL_TIMER_ID, isMailEvent, agentKey, signEvent, verifyEvent, readInbox, readHistory } from "./timers-events.mjs";
export {
  OFFLINE_POLICIES, callerFromEnv, OPERATOR_CHAT, UNKNOWN_CHAT, chatsOfEvents, listTimers, addTimer,
  updateTimer, deleteTimer,
} from "./timers-ops.mjs";
export { DAY_RUNS_PER_TIMER, DAY_RUNS_MORE_CAP, localDay, dayRuns, readDayRuns } from "./timers-day.mjs";
export {
  markDelivered, CONSOLE_CLAIM_MS, consoleState, claimConsole, markConsoleTyped, markConsoleUnclear, releaseConsole,
  takeEvents, rejectEvents, failPending, staleEvents,
} from "./timers-console.mjs";
export { withProvenance, formatPrompt } from "./timers-prompt.mjs";
export {
  DELIVERY_GIVE_UP_MS, adapters, agentWhere, tick, fireNow, requestStart, listStartRequests, clearStartRequest,
} from "./timers-fire.mjs";

// Запуск как команды: node console-core/timers.mjs <команда>. Импорт — без await:
// timers-cli.mjs сам импортирует этот модуль, и ожидание на верхнем уровне замкнуло
// бы их друг на друга.
if (isMain(import.meta.url)) {
  import("./timers-cli.mjs").then(async ({ runCli }) => { process.exitCode = await runCli(process.argv.slice(2)); });
}
