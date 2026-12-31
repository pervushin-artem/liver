// Роутер чатов агента Claude: одна сессия claude -p на каждый чат бота (docs/ЧАТЫ.md).
//
//   node claude-router/router.mjs --spec <путь к router-spec.json>
//
// Спецификацию пишет лаунчер (agents/claude/launch.ps1, режим per-chat): рабочая папка,
// модель, роль и памятка, базовые настройки изоляции, владелец, параметры chatRouting.
// Токен роутер читает сам из .env каталога состояния и никому дальше не передаёт.
//
// Гарантии, ради которых он существует:
// - он ЕДИНСТВЕННЫЙ потребитель getUpdates токена: сессии чатов идут с
//   --strict-mcp-config и без пользовательских настроек, плагин Telegram в них не встаёт;
// - сообщение ложится в очередь своего чата на диск ДО сдвига offset;
// - инструменты сессии привязаны к чату каналом и секретом, а не параметром;
// - сессия, чей system/init не совпал с задуманным, сообщений не получает.
//
// Этот файл — корень сборки: runRouter создаёт общее (объект роутера: спецификация, журнал,
// хранилище чатов, клиент Bot API, живые чаты, флаги остановки в runtime) и собирает модули
// router-*.mjs фабриками createX(router); карта — docs/ЧАТЫ.md, «Код роутера».

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

import { attachLogFile, createLevelLog } from "../codex-bridge/bridge-log.mjs";
import { acquireBridgeInstanceLease } from "../codex-bridge/bridge-instance-lease.mjs";
import { stripBom } from "../console-core/fsutil.mjs";
import { chatAllowed, chatIdOfKey, isChatKey } from "../console-core/telegram-gate.mjs";
import { createGroupAddressing } from "../console-core/group-addressing.mjs";
import { processIdentity } from "../console-core/platform/processes.mjs";
import { prepareTree } from "../console-core/platform/process-tree.mjs";
import { createChatStore } from "./chat-store.mjs";
import { chatLogFile, createChatLog } from "../console-core/chat-log.mjs";
import { apiBaseFromEnv, assertBotToken, createTelegramApi } from "../console-core/telegram-api.mjs";
import { createLoopGuard } from "./loop-guard.mjs";
import { createPermissionRelay } from "./permission-relay.mjs";
import { recordEvent } from "../console-core/agent-history.mjs";
import { createTimerBridge } from "./timer-bridge.mjs";
import { OPERATOR_CHAT } from "../console-core/timers.mjs";
import { FALLBACK, readLanguage, translator } from "../console-core/i18n.mjs";
import { serviceText } from "../console-core/service-text.mjs";
import { busyText, createBusyNotice } from "../console-core/busy-notice.mjs";
import { commandOwnerOf } from "../console-core/telegram-command-base.mjs";
import { createPanelCommands } from "../console-core/telegram-commands.mjs";
import { normalizeChatRouting } from "../console-core/config.mjs";
import { securePrivateRoots } from "../console-core/private-dirs.mjs";
import { assertWired, late } from "../console-core/wiring.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { isMain } from "../console-core/platform/is-main.mjs";
import { STOP_REQUEST_FILE } from "../console-core/stop-request.mjs";

import { createRouterAccess } from "./router-access.mjs";
import { createRouterStatus } from "./router-status.mjs";
import { createToolChannel } from "./router-tools.mjs";
import { createComputerGate } from "./router-computer.mjs";
import { createSessions } from "./router-sessions.mjs";
import { createQueue } from "./router-queue.mjs";
import { createInbound } from "./router-inbound.mjs";

// Тестам и другим модулям — прежние имена отсюда.
export { computerGateStep, computerNews, noteOwnerDelivered } from "./router-computer.mjs";

const WIRING = "роутер чатов";

export function loadSpec(path) {
  const spec = JSON.parse(stripBom(readFileSync(path, "utf8")));
  for (const k of ["agentId", "workDir", "stateDir", "consoleHome", "model"]) if (!spec[k]) throw new Error(`в спецификации роутера нет ${k}`);
  return spec;
}

/** Токен бота из .env каталога агента; нет — пусто. */
export function readToken(stateDir) {
  try {
    const line = stripBom(readFileSync(join(stateDir, ".env"), "utf8")).split(/\r?\n/).find((l) => l.startsWith("TELEGRAM_BOT_TOKEN="));
    return line ? line.slice("TELEGRAM_BOT_TOKEN=".length).trim() : "";
  } catch { return ""; }
}

export async function runRouter(spec, { env = process.env, fetchImpl = globalThis.fetch, prepare = prepareTree } = {}) {
  const { agentId, stateDir, consoleHome, workDir } = spec;
  // Значения и пределы — те же, что проверяет реестр (normalizeChatRouting). Тестам
  // нужны доли минуты, поэтому только при AGENT_CONSOLE_TEST=1 действует chatRoutingTest.
  // Проверки подменяют драйвер управления компьютером (настоящий двигал бы мышь).
  const computerTestEnv = env.AGENT_CONSOLE_TEST === "1" && Array.isArray(spec.computerDriver) ? { CHAT_COMPUTER_DRIVER: JSON.stringify(spec.computerDriver), AGENT_CONSOLE_TEST: "1" } : {};
  const chatRouting = { ...normalizeChatRouting(spec.chatRouting), ...(env.AGENT_CONSOLE_TEST === "1" ? spec.chatRoutingTest ?? {} : {}) };
  // Журнал заводится ниже (ему нужен каталог роутера): строка о файле состояния чата
  // приходит только с первой записью состояния, когда журнал уже есть.
  const store = createChatStore({ stateDir, consoleHome, agentId, onProblem: (text) => log.error(text) });
  const logFile = join(store.routerDir, "router.log");
  // Непредвиденный console.error (из библиотек) — сбой; свои события роутер пишет с уровнем:
  // «сессия поднята» и «засыпает» — info, а не error (docs/ЧАТЫ.md, «Где что лежит»).
  attachLogFile(logFile);
  const log = createLevelLog(logFile, `[router ${agentId}]`);

  const lease = await acquireBridgeInstanceLease(store.routerDir);
  const token = readToken(stateDir);
  // Объект роутера — общее модулей: значения берут сразу, функции друг друга — при вызове
  // (console-core/wiring.mjs, late). Изменяемые флаги — в runtime. treeReady — обёртка для сессий
  // (session-runner.mjs) готова или её не будет: до этого обход чатов сессий не запускает, а
  // сообщения ждут в очереди. Ждать не дольше срока prepareTree.
  const runtime = { stopping: false, draining: false, pollStopped: false, treeReady: false };
  prepare({ log: log.warn })
    .catch((error) => log.warn(`подготовка обёртки процессов: ${error.message}`))
    .finally(() => { runtime.treeReady = true; });
  const chats = new Map(); // key → живое состояние
  // Управление компьютером: состояние ворот по чату (router-computer.mjs).
  const computerStates = new Map();
  const router = {
    spec, env, agentId, stateDir, consoleHome, workDir, chatRouting, computerTestEnv, store, log, runtime, chats, computerStates,
    labels: new Map(), bySecret: new Map(),
    // Сбой одного чата (файл очереди, запуск сессии) остаётся в этом чате: он ждёт и
    // пробует снова (router-queue.mjs); тот же срок — у отложенных сообщений (router-inbound.mjs).
    retryMs: Number(spec.retryMs ?? 5000),
  };
  const { dispatch, writeStatus } = late(router, WIRING);
  const chatLog = createChatLog({ fileFor: (id) => (chatAllowed(loadAccess(), id) ? chatLogFile(stateDir, id) : null), log: log.error });
  assertBotToken(token);
  // Агент занят долгим ходом, а человек в личке ждёт: панель один раз скажет за него
  // (console-core/busy-notice.mjs). Занят — ход чата идёт; прочитал — показано посреди хода.
  const busy = createBusyNotice({
    send: (chatId) => sendService(chatId, busyText(panelT)),
    isBusy: (chatId) => Boolean(chats.get(`dm-${chatId}`)?.inTurn),
    isRead: (chatId, messageId) => Boolean(computerStates.get(`dm-${chatId}`)?.shown.has(messageId)),
    log: (text) => log.error(text),
  });
  const tg = createTelegramApi(token, { base: apiBaseFromEnv(env), fetchImpl, onResult: (method, payload, result) => { chatLog.called(method, payload, result); busy.called(method, payload); } });
  const home = env.USERPROFILE || homedir();
  Object.assign(router, { chatLog, busy, tg, home });
  // Владелец, доступ и профили чатов (router-access.mjs).
  Object.assign(router, createRouterAccess(router));
  const { genv, ownerId, ownerKey, loadAccess } = router;

  const me = await tg.call("getMe");
  const botUsername = me.username ?? "";
  router.botUsername = botUsername;
  log(`опрос как @${botUsername}, владелец ${ownerId ? "задан" : "не задан (все чаты ограничены)"}`);

  // Мягкая остановка перед сном (router/stop.request, router-queue.mjs): старая просьба
  // новый запуск не трогает.
  const drainFile = join(store.routerDir, STOP_REQUEST_FILE);
  rmSync(drainFile, { force: true });
  let reportDrained;
  const drained = new Promise((done) => { reportDrained = done; });
  Object.assign(router, { drainFile, reportDrained });

  const chatOf = (key) => {
    if (!chats.has(key)) {
      const disk = store.readState(key);
      chats.set(key, {
        key, proc: null, inTurn: false, turnDelivered: false, turnHuman: false, reminded: false, lastActivity: Date.now(),
        blocked: disk.blocked ?? null, crashes: [], stopAfterTurn: false, generation: 0, starting: false,
        preparing: false, failures: 0, retryAt: 0, sent: new Set(),
      });
    }
    return chats.get(key);
  };
  router.chatOf = chatOf;

  const loop = createLoopGuard({ store, config: chatRouting.botLoop, ownerKey, log, onPause: (key) => writeStatus() });
  // Обращение по имени, продолжение разговора, «первый откликнувшийся» и сторож петли
  // (console-core/group-addressing.mjs, docs/ЧАТЫ.md, «Адресат»): свои имена — имя бота в
  // Telegram и имя агента в панели; имена других ботов узнаются из их сообщений в группе.
  const addressing = createGroupAddressing({
    botUsername, names: [me.first_name, spec.displayName], continuationMinutes: chatRouting.continuationMinutes ?? 5, consoleHome, agentId, loop,
  });
  // Вопросы о разрешении — на языке панели в момент вопроса (его можно сменить на ходу).
  const panelT = (key, params) => translator(readLanguage(env) ?? FALLBACK)(key, params);
  // Свой текст роутера человеку (не слова сессии) — с пометкой «⚙️ Панель:» (console-core/service-text.mjs).
  const sendService = (chatId, text) => tg.call("sendMessage", { chat_id: chatId, text: serviceText(text, panelT) });
  const relay = createPermissionRelay({ tg, ownerId, log: log.error, dirs: [workDir, spec.dataDir].filter(Boolean), onChange: () => writeStatus(), t: panelT,
    // Решение владельца — во вкладку «История» карточки агента (console-core/agent-history.mjs).
    onDecision: ({ tool, decision }) => recordEvent(agentId, "permission", { tool, decision }, { env: genv }) });
  const timers = createTimerBridge({ agentId, consoleHome, env, log,
    route: (chat) => {
      if (chat === OPERATOR_CHAT) return ownerKey ? { key: ownerKey, owner: true } : null;
      if (!isChatKey(chat)) return { reject: "unknown" };
      if (chat === ownerKey) return { key: chat, owner: true };
      return chatAllowed(loadAccess(), chatIdOfKey(chat)) ? { key: chat, owner: false } : { reject: "gone" };
    },
    deliver: (key, text) => store.enqueue(key, {
      // 14 цифр, иначе очередь не примет. Номер занят — enqueue вернёт false, и таймер повторится.
      updateId: Date.now() * 10 + Math.floor(Math.random() * 10),
      chat: { kind: key.startsWith("dm-") ? "dm" : "grp", chatId: chatIdOfKey(key) }, system: true, text,
    }),
  });
  // Команды владельца в меню бота (/restart, /model, /effort): исполняет панель, а не сессия
  // (console-core/telegram-commands.mjs). Владелец — из 2FA; без неё — как у копий писем агентов.
  const commandsAgent = { engine: spec.sessionEnv?.AGENT_CONSOLE_ENGINE, id: agentId };
  const panelCommands = createPanelCommands({ stateDir, env: genv, agent: commandsAgent, t: panelT, log: (text) => log(text),
    call: (method, payload) => tg.call(method, payload), ownerOf: () => ownerId || commandOwnerOf(commandsAgent, genv) });
  Object.assign(router, { loop, addressing, panelT, sendService, relay, timers, panelCommands });

  // --- статус для супервизора (router-status.mjs) ------------------------------------
  Object.assign(router, createRouterStatus(router));
  const { statusFile } = router;

  // --- канал инструментов (router-tools.mjs) -----------------------------------------
  const { pipeName, toolServer, downloadInto } = createToolChannel(router);
  await new Promise((ok, fail) => { toolServer.once("error", fail); toolServer.listen(pipeName, ok); });
  Object.assign(router, { pipeName, downloadInto });

  // --- компьютер, сессии, очереди, входящие ------------------------------------------
  Object.assign(router, createComputerGate(router));
  Object.assign(router, createSessions(router));
  Object.assign(router, createQueue(router));
  const inbound = createInbound(router);
  Object.assign(router, inbound);
  assertWired(router, WIRING);

  // --- сироты прежнего запуска -------------------------------------------------------
  sweepOrphans(store, log);

  const abort = new AbortController();
  router.abort = abort;
  const dispatchTimer = setInterval(() => void dispatch(), Number(spec.dispatchMs ?? 500));
  writeStatus();
  // Меню бота у владельца, итог перезапуска и кнопки, о которых спрашивал прежний процесс.
  if (panelCommands) {
    void panelCommands.menu(["start", "help", "status"]).catch((e) => log.error(`меню бота не записано: ${e.message}`));
    void panelCommands.resume().catch((e) => log.error(`итог команд панели: ${e.message}`));
  }
  let backoff = 1000;
  const pollLoop = (async () => {
    while (!runtime.stopping && !runtime.draining) {
      try { await inbound.pollOnce(abort.signal); backoff = 1000; }
      catch (e) {
        if (runtime.stopping || runtime.draining) break;
        log.error(`опрос: ${e.message}, повтор через ${backoff / 1000} с`);
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 15_000);
      }
    }
  })();

  void pollLoop.finally(() => { runtime.pollStopped = true; });

  async function stop() {
    if (runtime.stopping) return;
    runtime.stopping = true;
    abort.abort();
    clearInterval(dispatchTimer);
    timers.release();
    const live = [...chats.values()].filter((c) => c.proc);
    for (const c of live) c.proc.end();
    const deadline = Date.now() + Number(spec.stopGraceMs ?? 15_000);
    while ([...chats.values()].some((c) => c.proc) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    for (const c of chats.values()) if (c.proc) c.proc.kill();
    toolServer.close();
    try { rmSync(statusFile, { force: true }); } catch { /* ignore */ }
    await lease.release();
    await pollLoop.catch(() => {});
  }

  return { stop, drained, dispatch: router.dispatch, pipeName, store, chats, statusFile, get offset() { return inbound.currentOffset(); }, get draining() { return runtime.draining; } };
}

/** Снять сессии прошлого запуска: pid из state.json, только если процесс тот самый. */
export function sweepOrphans(store, log = () => {}) {
  for (const key of store.listKeys()) {
    const st = store.readState(key);
    if (!st.pid) continue;
    const info = processIdentity(st.pid);
    const sid = st.sessionId ?? "";
    if (info && sid && info.commandLine.includes(sid) && (!st.startedAt || info.created <= Date.parse(st.startedAt) + 5000)) {
      try { process.kill(st.pid); log(`чат ${key}: снята сессия-сирота pid ${st.pid}`); } catch { /* уже нет */ }
    }
    store.patchState(key, { pid: null, live: false });
  }
}

// --- запуск из командной строки ----------------------------------------------------
if (isMain(import.meta.url)) {
  const i = process.argv.indexOf("--spec");
  if (i < 0) { console.error("использование: node router.mjs --spec <router-spec.json>"); process.exit(2); }
  securePrivateRoots();
  const spec = loadSpec(process.argv[i + 1]);
  const router = await runRouter(spec).catch((e) => { console.error(`роутер не поднялся: ${e.message}`); process.exit(1); });
  const shutdown = () => router.stop().then(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGBREAK", shutdown);
  void router.drained.then(shutdown);
  // Лаунчер закрывает stdin, когда хочет остановить роутер мягко.
  process.stdin.on("end", shutdown);
  process.stdin.resume();
}
