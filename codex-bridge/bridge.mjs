// Мост Telegram ↔ Codex app-server (docs/CODEX.md) — корень сборки: читает настройки, создаёт
// общие службы (состояние, слоты чатов, очередь, доступ, сторож групп), собирает модули моста
// в один объект bridge и запускает опрос Telegram (main). Сами дела — в модулях:
//   bridge-config.mjs        — настройки запуска и их проверка;
//   bridge-instructions.mjs  — указания агенту, схема финального ответа;
//   chat-queue.mjs           — слоты чатов и очередь сообщений;
//   app-server-client.mjs    — процесс app-server и его JSON-RPC;
//   app-server-lifecycle.mjs — подъём, перезапуск после сбоя, изоляция, шлюз локальной модели;
//   codex-threads.mjs        — поток Codex слота (resume, fork, start, перенос переписки);
//   turns.mjs                — ход: turn/start, turn/steer, ожидание конца ходов;
//   turn-context.mjs         — идущий ход одним объектом;
//   turn-events.mjs          — события app-server о ходе, конец хода, помощники агента;
//   turn-items.mjs           — законченный элемент хода: промежуточный текст, картинка, ответ;
//   turn-limits.mjs          — предел хода локальной модели: подсказать или прервать;
//   turn-console.mjs         — ход в консоли моста;
//   turn-finalization.mjs    — доставка финального ответа под отметкой в state.json;
//   telegram-dispatch.mjs    — входящее: отметка обновления в state.json, доступ, кому сообщение;
//   private-inbound.mjs      — личка: /status, /help, /new или ввод агенту;
//   group-inbound.mjs        — группа: ход агента или контекст к следующему ходу;
//   agent-input.mjs          — ввод агенту: собрать, передать сейчас или в очередь;
//   telegram-inbound.mjs     — сообщение Telegram → ввод Codex (вложения, голос);
//   telegram-outbound.mjs    — исходящее в Telegram, сбой — человеку;
//   group-send.mjs           — сторож петли ботов для сообщений хода в группе;
//   panel-tool-calls.mjs     — вызовы инструментов панели моделью;
//   chat-sessions.mjs        — «сессия на чат»: профили, статус, простой, команды панели чату;
//   schedule-glue.mjs        — планировщик пробуждений;
//   bridge-shutdown.mjs      — остановка и переходы жизненного цикла;
//   owner-errors.mjs         — ошибки человеку (разлогин, лимит подписки);
//   bridge-util.mjs, bridge-texts.mjs — помощники без состояния, тексты на языке панели.
// Модуль получает bridge: значения — сразу, функции других модулей — при вызове
// (console-core/wiring.mjs, late); assertWired после сборки проверяет, что подключено всё.
import { writeFileSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { createLoopGuard } from "../claude-router/loop-guard.mjs";
import { OWNER_TOOL_DEFS } from "../claude-router/owner-history.mjs";
import { busyText, createBusyNotice, startBusyTicks } from "../console-core/busy-notice.mjs";
import { CHAT_UPDATES } from "../console-core/chat-log.mjs";
import { createGroupAddressing } from "../console-core/group-addressing.mjs";
import { readTotpConfig } from "../console-core/guard.mjs";
import { consoleHome } from "../console-core/paths.mjs";
import { hasPosixModes } from "../console-core/platform/files.mjs";
import { securePrivateRoots } from "../console-core/private-dirs.mjs";
import { serviceText } from "../console-core/service-text.mjs";
import { commandOwnerOf } from "../console-core/telegram-command-base.mjs";
import { createPanelCommands } from "../console-core/telegram-commands.mjs";
import { assertWired, late } from "../console-core/wiring.mjs";
import { createAgentInput } from "./agent-input.mjs";
import { AGENT_MESSAGE_TOOL } from "./agent-message-tool.mjs";
import { defineAppServerClient } from "./app-server-client.mjs";
import { createAppServerLifecycle } from "./app-server-lifecycle.mjs";
import { readBridgeConfig } from "./bridge-config.mjs";
import { acquireBridgeInstanceLease } from "./bridge-instance-lease.mjs";
import { buildInstructions } from "./bridge-instructions.mjs";
import { createShutdown } from "./bridge-shutdown.mjs";
import { loadBridgeState } from "./bridge-state.mjs";
import { tr } from "./bridge-texts.mjs";
import { delay, formatError, renameWithRetry } from "./bridge-util.mjs";
import { CHAT_HISTORY_TOOL } from "./chat-history-tool.mjs";
import { chatKeysOnDisk, createChatStatus } from "./chat-router-status.mjs";
import { createChatQueue } from "./chat-queue.mjs";
import { createChatSessions } from "./chat-sessions.mjs";
import { SHARED_SLOT, concurrencyLimit } from "./chat-slots.mjs";
import { createCodexThreads } from "./codex-threads.mjs";
import { createComputerTools } from "./computer-tools.mjs";
import { createContextBuffer, createLoopStore, createOwnedMessages } from "./group-chat.mjs";
import { createGroupInbound } from "./group-inbound.mjs";
import { createGroupSend } from "./group-send.mjs";
import { createOwnerErrors } from "./owner-errors.mjs";
import { PANEL_TIMERS_TOOL } from "./panel-timers-tool.mjs";
import { createPanelToolCalls } from "./panel-tool-calls.mjs";
import { startPanelTools } from "./panel-tools.mjs";
import { createPrivateInbound } from "./private-inbound.mjs";
import { createScheduleGlue } from "./schedule-glue.mjs";
import { createStateWriter } from "./state-file.mjs";
import { assertNoPlantedLinks } from "./state-safety.mjs";
import { createStreamedItems } from "./streamed-items.mjs";
import { CHAT_TOOLS } from "./telegram-chat-tools.mjs";
import { createBridgeTelegramApi } from "./telegram-client.mjs";
import { createTelegramDispatch } from "./telegram-dispatch.mjs";
import { TELEGRAM_ALBUM_REPLY_TOOL, TELEGRAM_FILE_REPLY_TOOL } from "./telegram-file-reply.mjs";
import { createTelegramInbound } from "./telegram-inbound.mjs";
import { createTelegramOutbound } from "./telegram-outbound.mjs";
import { TelegramFileReceiptStore } from "./telegram-receipt-store.mjs";
import { createTurnConsole } from "./turn-console.mjs";
import { createTurnEvents } from "./turn-events.mjs";
import { createTurnFinalization } from "./turn-finalization.mjs";
import { createTurnItems } from "./turn-items.mjs";
import { createLimitActions } from "./turn-limits.mjs";
import { writeTurnOrigin } from "./turn-origin.mjs";
import { createTurns } from "./turns.mjs";

// Чья сборка — для текста ошибки «не подключена» (console-core/wiring.mjs).
const WIRING = "мост Codex";
const bridge = {};
// Общее изменяемое состояние модулей моста (один объект на процесс).
// appServer — поднятый целиком app-server (изоляция проверена, markReady): только такой виден
// ходам и запросам (rpc). Поднимающийся живёт в своей переменной до конца подъёма
// (startCodexBackend, ensureLocalBackend): «не готов» — то же, что «нет».
// backendChain — подъёмы app-server по одному (exclusiveBackend): локальный путь перед ходом и
// подъём после сбоя не запускают второй процесс одновременно с первым.
// starting — мост ещё не слушает Telegram.
// stop — прерывает ожидания, которых остановка ждать не должна (requestShutdown).
// stateSaveChain — последняя запись state.json (saveState); её ждёт остановка.
const runtime = {
  appServer: null,
  backendChain: Promise.resolve(),
  stateSaveChain: Promise.resolve(),
  starting: true,
  stopping: false,
  stop: new AbortController(),
  shutdownPromise: null,
  shutdownMode: null,
  botUsername: "",
  addressing: null,
  telegramReceiptStore: null,
  bridgeInstanceLease: null,
  panelServer: null,
  scheduleTimer: null,
  chatTimer: null,
};
const {
  chatStatusSnapshot, checkStopRequest, dispatchTelegramUpdate, ensureLocalBackend, handleChatControls,
  initializeCodexThread, noteGroupPrivacy, pumpInputs, reportInterruptedDispatches,
  reportInterruptedFinalizations, reportInterruptedScheduleDispatches, requestShutdown,
  runLifecycleTransition, runPanelTool, sendText, slotKeyFor, startCodexBackend,
  startControlWatcher, startScheduleTimer, telegram, toolNamesOf,
} = late(bridge, WIRING);
const config = await readBridgeConfig();
Object.assign(bridge, config);
const {
  accessStatic, agentName, approvalPolicy, approvedAccess, chatLog, chatRouting, effort,
  engineCaps, imagesDir, inboxDir, localAgentId, localModel, model, networkAccess, outboxDir,
  pidFile, sandbox, scheduleOwner, slimProfile, stateDir, stateFile, token,
  workspace,
} = config;

// До первой записи: раньше агент мог писать во весь state и оставить там ссылки.
assertNoPlantedLinks(stateDir);
await Promise.all([
  mkdir(imagesDir, { recursive: true }),
  mkdir(inboxDir, { recursive: true }),
  mkdir(outboxDir, { recursive: true }),
]);

// Агент занят долгим ходом, а человек в личке ждёт: панель один раз скажет за него
// (console-core/busy-notice.mjs). Ждёт — сообщение, пришедшее посреди хода: в него оно
// добавлено (turn/steer), но модель увидит его только после текущего действия, а долгая
// команда держит его; начала новое действие (item/started) — видела. Занят — идёт всё тот же
// ход; новый ход уже получил сообщение входом.
const busyNotice = createBusyNotice({
  send: (chatId) => sendText(chatId, busyText(tr)),
  isBusy: (chatId, { mark }) => Boolean(mark) && slots.get(slotKeyFor(chatId))?.activeTurn === mark,
  log: (text) => console.warn(`[занятость] ${text}`),
});
startBusyTicks(busyNotice, { log: (text) => console.warn(`[занятость] ${text}`) });
// Клиент Bot API (telegram-client.mjs): общий клиент ядра со сроками попытки и повтором обрыва.
const tg = createBridgeTelegramApi(token, { onResult: (method, payload, result) => { chatLog.called(method, payload, result); busyNotice.called(method, payload); } });
Object.assign(bridge, await buildInstructions(bridge));
// Переписка с агентами проекта и таймеры панели — только у агента реестра (его id ставит лаунчер).
// У агента на локальной модели — три инструмента панели (SLIM_PANEL_TOOLS): остальные — лишние
// токены и лишние ошибки слабой модели.
const panelTools = [TELEGRAM_FILE_REPLY_TOOL, TELEGRAM_ALBUM_REPLY_TOOL, CHAT_HISTORY_TOOL, ...CHAT_TOOLS,
  ...(process.env.AGENT_CONSOLE_AGENT_ID?.trim() ? [AGENT_MESSAGE_TOOL, PANEL_TIMERS_TOOL] : [])]
  .filter((tool) => !slimProfile || localModel.SLIM_PANEL_TOOLS.includes(tool.name));

// state.json (bridge-state.mjs): испорченный отложен рядом; занятый дольше повтора — мост не
// стартует (исключение ниже), а не начинает с пустого поверх живого файла.
let state;
try { state = loadBridgeState(stateFile, { log: (message) => console.warn(`[state] ${message}`) }); } catch (error) {
  console.error(`[fatal] ${formatError(error)}`);
  throw error;
}
// Записи state.json — по одной, снимок в момент вызова (saveState). Не легла — отказ тому, кто
// зовёт (смещение Telegram откатывается), а запись нынешнего состояния повторяется раз в 10 с,
// пока не ляжет; в журнале — строка на серию сбоев и на восстановление (state-file.mjs).
const stateWriter = createStateWriter({
  name: "state.json",
  log: (message) => console.warn(`[state] ${message}`),
  serialize: () => JSON.stringify(state, null, 2),
  write: async (snapshot) => {
    const temporary = `${stateFile}.tmp`;
    await writeFile(temporary, snapshot, "utf8");
    await renameWithRetry(temporary, stateFile);
  },
});
// Управление компьютером: только агенту, которому пишет один владелец (computer-tools.mjs).
const ownerUserId = process.env.AGENT_CONSOLE_AGENT_ID?.trim() ? String(readTotpConfig()?.ownerUserId ?? "") : "";
const computerTools = createComputerTools({
  approved: approvedAccess, accessStatic, ownerId: ownerUserId,
  stopped: () => state.computerStopped,
  setStopped: (value) => { state.computerStopped = value; return saveState(); },
});
// Управления компьютером у агента на локальной модели нет (engines.json: слабая модель).
if (!localModel) panelTools.push(...computerTools.tools);
if (localModel) console.log("[компьютер] управление выключено: агент на локальной модели");
else if (!computerTools.enabled) console.log(`[компьютер] управление выключено: ${computerTools.reason}`);
// Конец моста — зажатые агентом клавиши отпустить.
process.on("exit", () => computerTools.close());
// Группы (group-chat.mjs): сторож петли ботов, «свои» номера сообщений и контекст групп — в
// state.json; адресат — общий с роутером Claude модуль, он создаётся, когда известно имя бота.
const ownerKey = ownerUserId ? `dm-${ownerUserId}` : "";
// Команды владельца в меню бота (/restart, /model, /effort): исполняет панель, а не Codex
// (console-core/telegram-commands.mjs). Только агенту реестра; владелец — по общему правилу
// commandOwnerOf: из включённой 2FA, без неё — как у копий писем агентов.
const commandsAgent = { engine: engineCaps.id, id: process.env.AGENT_CONSOLE_AGENT_ID };
const panelCommands = createPanelCommands({
  stateDir, agent: commandsAgent, call: (method, payload) => tg.call(method, payload),
  ownerOf: () => commandOwnerOf(commandsAgent), log: (text) => console.warn(`[панель] ${text}`),
});
const loopStore = createLoopStore({ getState: () => state, save: saveState, onSaveError: stateNotSaved });
const loopGuard = createLoopGuard({
  store: loopStore, config: chatRouting.botLoop, ownerKey,
  log: (message) => console.warn(`[группы] ${message}`),
});
const ownedMessages = createOwnedMessages({ getState: () => state });
const groupContext = createContextBuffer({ getState: () => state });
// Слоты чатов (chat-slots.mjs): у каждого свой поток Codex и свой идущий ход. В общем режиме слот
// один — все чаты агента в одном потоке, поток — верхние поля state.json; в «сессии на чат»
// (chatRouting.mode, docs/CODEX.md) — поток на каждый чат, state/chats/<ключ>/thread.json.
const perChat = engineCaps.perChat === true && chatRouting.mode === "per-chat";
// Данные агента для владельца (owner_chats, owner_history; claude-router/owner-history.mjs) — только
// в «сессии на чат» и когда владелец известен из 2FA. Видны потоку с полным профилем, а выдаются
// только в ходе лички владельца (ownerTool): решает мост по ходу, из которого идёт вызов, а не
// модель. В общем режиме их нет, как у Claude: ответ инструмента остался бы в единственном потоке,
// который читают и ходы групп, и участник группы мог бы потом выспросить архив у модели. У агента
// на локальной модели их нет — урезанный набор слабой модели (SLIM_PANEL_TOOLS).
if (perChat && ownerUserId && !localModel) panelTools.push(...OWNER_TOOL_DEFS.map((tool) => ({ type: "function", ...tool })));
// Элементы, чей текст уже шёл в консоль потоком: готовую мысль не печатать второй раз. Элемент
// уходит отсюда, когда завершён, остатки оборванного хода — с его turn/completed, всё — когда
// не идёт ни один ход или упал app-server (streamed-items.mjs): набор не растёт всё время жизни моста.
const streamedItemsEver = createStreamedItems();
const finalizationTasks = new Set();
// Одновременных ходов разных чатов: min(maxLiveChats, maxConcurrency движка); в общем режиме — один.
const turnLimit = concurrencyLimit({ perChat, maxLiveChats: chatRouting.maxLiveChats, maxConcurrency: engineCaps.maxConcurrency });
const chatStatus = perChat
  ? createChatStatus({ stateDir, agentId: localAgentId || scheduleOwner, bot: () => runtime.botUsername, owner: Boolean(ownerUserId), snapshot: chatStatusSnapshot, log: (message) => console.warn(`[чаты] ${message}`) })
  : null;

// --- сборка модулей ------------------------------------------------------------------------
Object.assign(bridge, {
  runtime, busyNotice, tg, panelTools, state, stateWriter, computerTools, ownerUserId, ownerKey, loopStore, loopGuard, panelCommands,
  ownedMessages, groupContext, perChat, streamedItemsEver, finalizationTasks, turnLimit, chatStatus, saveState, stateNotSaved,
});
// Слоты чатов и очередь (chat-queue.mjs) — до остальных модулей: те берут slots и inputQueue значениями.
const { slots, inputQueue } = Object.assign(bridge, createChatQueue(bridge));
bridge.AppServerClient = defineAppServerClient(bridge);
for (const create of [createAppServerLifecycle, createCodexThreads, createTurns, createTurnEvents, createTurnItems, createLimitActions,
  createTurnConsole, createTurnFinalization, createTelegramDispatch, createPrivateInbound, createGroupInbound, createAgentInput,
  createTelegramInbound, createTelegramOutbound, createGroupSend, createPanelToolCalls, createChatSessions, createScheduleGlue,
  createShutdown, createOwnerErrors]) Object.assign(bridge, create(bridge));
assertWired(bridge, WIRING);

async function main() {
  if (hasPosixModes()) securePrivateRoots(process.env, [stateDir]); // на Windows каталоги закрывает профиль
  // The launcher also has a parent-owned FileShare lock, but the parent may die
  // while this Node process remains alive. A named-pipe listener is owned by
  // Node itself and prevents a replacement bridge from polling the same bot.
  runtime.bridgeInstanceLease = await acquireBridgeInstanceLease(stateDir);
  // Только с замком: просьба остановиться — тому, кто его держит, а не второй копии.
  startControlWatcher();
  // Режим чатов (chat-slots.mjs, switchMode): в «сессию на чат» общий поток откладывается в
  // state.shared, обратно — возвращается. Ходов ещё нет: прерывать нечего.
  const switched = slots.switchMode(perChat);
  if (switched !== "unchanged") {
    console.log(`[чаты] режим ${perChat ? "«сессия на чат»" : "общий"}: общий поток ${({ parked: "отложен", restored: "возвращён", retired: "прежний отложенный уже не вернуть" })[switched] ?? switched}`);
    await saveState();
  }
  if (perChat) for (const key of chatKeysOnDisk(stateDir)) slots.ensure(key);
  else createChatStatus({ stateDir, snapshot: () => ({}) }).remove();
  // Отметку хода прежнего запуска (оборвался посреди хода) — снять: ходов ещё нет.
  writeTurnOrigin(stateDir, false);
  runtime.telegramReceiptStore = await TelegramFileReceiptStore.open(stateDir);
  // «Сессия на чат»: у профилей full и restricted свои секреты — поток видит инструменты своего профиля.
  runtime.panelServer = await startPanelTools({ stateDir, tools: panelTools, call: runPanelTool, instructions: localModel ? "" : computerTools.instructions,
    profiles: perChat ? { full: toolNamesOf("full"), restricted: toolNamesOf("restricted") } : null });
  if (localModel) {
    // Сервер моделей выключен или ещё не поднялся — мост всё равно слушает Telegram и отвечает
    // «локальные модели выключены», а не падает по кругу; app-server поднимется к первому ходу.
    try { await ensureLocalBackend(); } catch (error) {
      if (!error?.localNotice) throw error;
      console.warn(`[модель] ${error.message} Агент отвечает об этом и ждёт сервер моделей.`);
    }
  } else {
    await startCodexBackend();
    // В «сессии на чат» потоки чатов продолжаются лениво — перед первым ходом своего чата.
    if (!perChat) await initializeCodexThread(slots.ensure(SHARED_SLOT));
  }

  const me = await telegram("getMe");
  if (runtime.stopping) return runtime.shutdownPromise;
  runtime.botUsername = me.result.username ?? "";
  // Адресат в группе — тот же модуль, что у роутера чатов Claude: свои имена — имя бота в
  // Telegram и имя агента в панели; имена других ботов узнаются из их сообщений.
  runtime.addressing = createGroupAddressing({
    botUsername: runtime.botUsername, names: [me.result.first_name, agentName], continuationMinutes: chatRouting.continuationMinutes,
    consoleHome: consoleHome(), agentId: localAgentId || scheduleOwner, loop: loopGuard,
  });
  await noteGroupPrivacy(me.result);
  // Меню бота у владельца, итог перезапуска и кнопки, о которых спрашивал прежний процесс моста.
  if (panelCommands) {
    void panelCommands.menu(["status", "new", "help"]).catch((error) => console.warn(`[панель] меню бота не записано: ${formatError(error)}`));
    void panelCommands.resume().catch((error) => console.warn(`[панель] итог команд: ${formatError(error)}`));
  }
  // Остановка ждёт сообщение, которое уже уходит, и запись о нём: иначе следующий запуск повторил бы
  // его. Остальные — за следующим запуском.
  for (const report of [
    reportInterruptedDispatches, reportInterruptedScheduleDispatches, reportInterruptedFinalizations,
    () => inputQueue.reportInterrupted((item, text) => sendText(item.chatId, serviceText(text, tr)))
      .catch((error) => console.error(`[очередь] ${formatError(error)}`)),
  ]) await runLifecycleTransition(() => (runtime.stopping ? undefined : report()));
  checkStopRequest();
  if (runtime.stopping) return runtime.shutdownPromise;
  // Одним тактом с проверкой: остановка убирает номер за собой.
  writeFileSync(pidFile, String(process.pid), "ascii");
  runtime.starting = false;
  startScheduleTimer();
  if (perChat) {
    // Команды панели чатам — раз в секунду; статус — при изменении и не реже раза в 10 с.
    runtime.chatTimer = setInterval(() => {
      try { handleChatControls(); } catch (error) { console.warn(`[чаты] ${formatError(error)}`); }
      chatStatus.write();
    }, 1000);
    runtime.chatTimer.unref?.();
    chatStatus.write({ force: true });
    console.log(`[чаты] «сессия на чат»: поток на каждый чат, одновременно ходов — до ${turnLimit}`);
  }
  printBanner(me.result.username);
  pumpInputs();

  process.on("SIGINT", () => void requestShutdown("Ctrl+C", "interrupt"));
  process.on("SIGTERM", () => void requestShutdown("сигнал завершения", "interrupt"));

  while (!runtime.stopping) {
    try {
      const updates = await telegram("getUpdates", {
        offset: state.updateOffset,
        timeout: 25,
        allowed_updates: [...CHAT_UPDATES, "callback_query"],
      });

      for (const update of updates.result) {
        if (runtime.stopping) break;
        await runLifecycleTransition(() => dispatchTelegramUpdate(update));
      }
    } catch (error) {
      console.error(`[poll] ${formatError(error)}`);
      await delay(2000);
    }
  }

  if (runtime.shutdownPromise) {
    await runtime.shutdownPromise;
  } else {
    if (runtime.scheduleTimer) clearInterval(runtime.scheduleTimer);
    await unlink(pidFile).catch(() => {});
  }
}

// Сбой записи состояния не молчит: в нём смещение Telegram, завершённые ходы и отметки входа и
// предела — без строки в журнале потеря видна только по повтору сообщений после перезапуска.
// Строка о сбое — одна на серию (state-file.mjs, noted), повтор записи назначен там же.
function stateNotSaved(error) {
  if (!error?.noted) console.warn(`[state] не записано: ${formatError(error)}`);
}

function saveState() {
  runtime.stateSaveChain = stateWriter.save();
  return runtime.stateSaveChain;
}
function printBanner(username) {
  console.log("\n============================================================");
  console.log(` ${agentName} — интерактивный Telegram-канал Codex`);
  console.log("============================================================");
  console.log(` Telegram: @${username}`);
  console.log(` Модель:   ${model}; рассуждение: ${effort}`);
  console.log(` Проект:   ${workspace}`);
  console.log(` Thread:   ${slots.get(SHARED_SLOT)?.threadId ?? "—"}`);
  console.log(` Доступ:   ${sandbox}; сеть ${networkAccess || sandbox === "danger-full-access" ? "включена" : "выключена"}; approvals ${approvalPolicy}`);
  console.log(" Режим:    поток событий + steering новых сообщений");
  console.log(" Команды:  /status, /new, /help, /restart, /model, /effort");
  console.log("------------------------------------------------------------");
  console.log("Ожидаю сообщения. Ход работы Codex будет отображаться здесь.\n");
}
try {
  await main();
} catch (error) {
  // Подъём оборвала остановка: она доводит выход сама.
  if (runtime.stopping) await runtime.shutdownPromise;
  console.error(`[fatal] ${formatError(error)}`);
  throw error;
} finally {
  // Startup may fail after the lease is acquired (for example, app-server or
  // Telegram auth failure). Do not leave this process alive solely because its
  // named-pipe server is still referenced.
  await runtime.panelServer?.close().catch(() => {});
  await runtime.bridgeInstanceLease?.release().catch(() => {});
}