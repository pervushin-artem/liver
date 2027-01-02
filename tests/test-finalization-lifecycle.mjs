// Финальная доставка, остановка и пробуждения по расписанию в одном жизненном цикле моста —
// настоящими модулями (turn-finalization.mjs, bridge-shutdown.mjs, schedule-glue.mjs, rpc из
// app-server-lifecycle.mjs) с подставленными эффектами: Telegram, app-server и диск — свои.
import { mkdtempSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";

import { createAppServerLifecycle } from "../codex-bridge/app-server-lifecycle.mjs";
import { createShutdown } from "../codex-bridge/bridge-shutdown.mjs";
import { stopModeFromRequest } from "../console-core/stop-request.mjs";
import { createScheduleGlue } from "../codex-bridge/schedule-glue.mjs";
import { createTurnFinalization } from "../codex-bridge/turn-finalization.mjs";
import { bridgeFile, bridgeSource } from "./helpers/bridge-source.mjs";

// pid и stop.request остановки — во временной папке (их нет: unlink молча не находит).
const scratch = mkdtempSync(join(tmpdir(), "codex-finalization-"));

// Финальная доставка (turn-finalization.mjs): finalizeTurn настоящий, его эффект — отправка
// ответа (sendLongText) — подставной; ответ об ошибке — reportTrouble моста.
function loadFinalization() {
  const events = [];
  const savedStates = [];
  let stateSaveFailures = 0;
  let releaseFinalize;
  const finalizeGate = new Promise((resolve) => { releaseFinalize = resolve; });
  const state = { finalizingTurnIds: ["turn-1"] };
  let finalizeEffect = async () => { events.push("finalize-start"); await finalizeGate; events.push("finalize-end"); };
  let sendTextEffect = async () => {};
  const bridge = {
    engineCaps: {}, finalizationTasks: new Set(), slots: {}, state,
    async saveState() {
      savedStates.push([...state.finalizingTurnIds]);
      if (stateSaveFailures > 0) {
        stateSaveFailures--;
        throw new Error("state write failed");
      }
    },
    sendLongText: (...args) => finalizeEffect(...args),
    deliverFiles: async () => ({ sent: 0, skipped: 0, errors: [] }),
    // Личка: сторож петли групп не мешает (у группы он проверен в test-codex-groups.mjs).
    groupSendVerdict: () => ({ ok: true }), groupSent: () => {},
    // Сбой в личке — как есть (reportTrouble моста; группы — test-codex-groups.mjs).
    reportTrouble: (chatId, replyTo, detail) => sendTextEffect(chatId, detail, replyTo),
  };
  Object.assign(bridge, createTurnFinalization(bridge));
  return {
    events, savedStates, state, releaseFinalize, finalizationTasks: bridge.finalizationTasks,
    trackTurnFinalization: (context, turn) => bridge.trackTurnFinalization(finalTurnContext(context), { status: "completed", ...turn }),
    waitForFinalizations: bridge.waitForFinalizations,
    configure(nextFinalize, nextSendText = async () => {}) { finalizeEffect = nextFinalize; sendTextEffect = nextSendText; },
    failNextStateSaves(count) { stateSaveFailures = count; },
  };
}

/** Ход, как его собирает submitToCodex (turns.mjs): готовый ответ без файлов. */
function finalTurnContext(extra) {
  return {
    id: "turn", threadId: "th", dirs: null, finalText: JSON.stringify({ message: "готово", files: [] }),
    files: new Set(), generatedFiles: new Set(), deliveredFiles: new Set(), uncertainDeliveryFiles: new Map(),
    attachmentTasks: [], deliveryChain: Promise.resolve(), midTurnFileReplyUsed: false, spoke: false,
    suppressDelivery: false, limitStopped: null, ...extra,
  };
}

// Остановка (bridge-shutdown.mjs) и пробуждения (schedule-glue.mjs). process.exit в конце
// остановки — отметка в событиях той остановки, что последней отпустила аренду моста.
const realExit = process.exit;
let exitEvents = null;
process.exit = () => { exitEvents?.push("process-exit"); };

function loadShutdownHarness(_label) {
  const events = [];
  const requests = [];
  let activeTurn = null;
  let waitForIdleEffect = async () => { activeTurn = null; };
  let drainEffect = async () => {};
  let saveGate = Promise.resolve();
  let commandsEffect = Promise.resolve(); // команда Telegram, начатая до остановки
  const state = { pendingScheduleDispatchIds: [], queuedInputs: [] };
  const runtime = {
    stopping: false, stop: new AbortController(), shutdownMode: null, shutdownPromise: null, scheduleTimer: null, chatTimer: null, panelServer: null,
    backendChain: Promise.resolve(), stateSaveChain: Promise.resolve(),
    appServer: {
      // turn/interrupt ends the active turn, as the app-server does.
      async request(method) { requests.push(method); if (method === "turn/interrupt") activeTurn = null; },
      async stop() { events.push("app-stop"); },
    },
    bridgeInstanceLease: { async release() { events.push("lease-release"); exitEvents = events; } },
  };
  // Слоты моста (codex-bridge/chat-slots.mjs) — один общий, его ход — activeTurn. Первый взгляд
  // остановки на слоты — уже под очередью переходов (shutdown-lifecycle).
  const active = () => (activeTurn ? [{ key: "shared", activeTurn }] : []);
  const bridge = {
    runtime, state, stateDir: scratch,
    pidFile: join(scratch, "bridge.pid"), stopRequestFile: join(scratch, "stop.request"),
    // Подъём app-server после сбоя (restart, backendChain): остановка отменяет ждущий и ждёт идущий.
    restart: { timer: null },
    slots: {
      active() { if (runtime.stopping && !events.includes("shutdown-lifecycle")) events.push("shutdown-lifecycle"); return active(); },
      flush: async () => true,
    },
    // Запись состояния, ждавшая повтора, — ещё раз перед выходом (codex-bridge/state-file.mjs, flush).
    stateWriter: { flush: async () => true },
    inputQueue: { drain: () => drainEffect() },
    anyActiveTurn: () => active().length > 0,
    // A bounded wait (interrupt path) never blocks on the natural-end gate: it either
    // sees the turn gone or fails like the real one does on timeout.
    async waitForIdle(timeoutMs = null) {
      if (timeoutMs !== null) { if (activeTurn) throw new Error("turn did not stop"); return; }
      return waitForIdleEffect();
    },
    async waitForFinalizations() { events.push("finalizations-drained"); },
    async saveState() { events.push("save-state"); await saveGate; },
    async acceptInput() { events.push("submit"); },
    ownerChat: () => "operator", // личка владельца для пробуждений (telegram-outbound.mjs ownerChat)
    pumpInputs: () => {},
    sendText: async () => {},
    scheduleTimezone: "UTC",
    // Расписание (schedule-store.mjs): в тике одно разовое пробуждение.
    scheduleStore: {
      due() { events.push("tick-start"); return { expired: [], crons: [], wakeups: [{ owner: "agent", wakeupId: "job-1", prompt: "work" }] }; },
      removeWakeup: () => true,
    },
  };
  const { rpc } = createAppServerLifecycle(bridge);
  const glue = createScheduleGlue(bridge);
  Object.assign(bridge, { rpc }, createShutdown(bridge), glue, {
    // Тики дренированы — остановка идёт дальше (tick-end прежнего теста).
    async waitForScheduleTicks() { await glue.waitForScheduleTicks(); events.push("ticks-drained"); },
    commandsSettled: () => commandsEffect,
  });
  return {
    events, requests, runtime,
    requestShutdown: bridge.requestShutdown,
    holdCommand(settled) { commandsEffect = settled; },
    runLifecycleTransition: bridge.runLifecycleTransition,
    startScheduleTimer: bridge.startScheduleTimer,
    queueForStop(items, effect) { state.queuedInputs = items; drainEffect = () => effect(state, (turn) => { activeTurn = turn; }); },
    holdBackendStart(promise) { runtime.backendChain = promise.then(() => events.push("backend-started")); },
    holdStateSave(promise) { saveGate = promise; },
    acceptTurn(turn, completionGate) {
      activeTurn = turn;
      // Like the real waitForIdle: returns as soon as the turn is gone — naturally
      // (completionGate) or because turn/interrupt ended it.
      waitForIdleEffect = async () => {
        events.push("wait-natural-turn");
        let natural = false;
        void completionGate.then(() => { natural = true; });
        while (activeTurn === turn && !natural) await new Promise((resolve) => setTimeout(resolve, 10));
        if (natural) { activeTurn = null; events.push("turn-natural-end"); }
      };
    },
  };
}

const lifecycle = loadFinalization();

let failed = 0;
let passed = 0;
function check(name, condition) {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  ПРОВАЛ ${name}`);
  }
}

console.log("Финальная доставка участвует в lifecycle:");
const tracked = lifecycle.trackTurnFinalization({ chatId: "chat", replyTo: 1 }, { id: "turn-1" });
await Promise.resolve();
check("finalization promise зарегистрирован", lifecycle.finalizationTasks.size === 1);
check("durable marker сохраняется до доставки", lifecycle.savedStates.some((value) => value.includes("turn-1")));

let drainFinished = false;
const drain = lifecycle.waitForFinalizations().then(() => { drainFinished = true; });
await new Promise((resolve) => setTimeout(resolve, 5));
check("drain не завершился во время активной доставки", drainFinished === false);
lifecycle.releaseFinalize();
await Promise.all([tracked, drain]);
check("drain завершился после доставки", drainFinished === true && lifecycle.events.at(-1) === "finalize-end");
check("durable marker снят после доставки", lifecycle.state.finalizingTurnIds.length === 0);
check("снятие marker сохранено", lifecycle.savedStates.at(-1)?.length === 0);

console.log("Ошибки финальной доставки:");
lifecycle.state.finalizingTurnIds.push("turn-2");
lifecycle.configure(
  async () => { throw new Error("final delivery failed"); },
  async () => { throw new Error("error report failed"); },
);
await lifecycle.trackTurnFinalization({ chatId: "chat", replyTo: 1 }, { id: "turn-2" });
check("marker остаётся, если ни ответ, ни error-report не подтверждены",
  lifecycle.state.finalizingTurnIds.includes("turn-2"));

lifecycle.state.finalizingTurnIds.push("turn-3");
let reports = 0;
lifecycle.configure(
  async () => { throw new Error("final delivery failed"); },
  async () => { reports++; },
);
await lifecycle.trackTurnFinalization({ chatId: "chat", replyTo: 1 }, { id: "turn-3" });
check("подтверждённый error-report разрешает снять marker",
  reports === 1 && !lifecycle.state.finalizingTurnIds.includes("turn-3"));

console.log("Сбой первичной записи guard:");
lifecycle.state.finalizingTurnIds.push("turn-4");
let finalizedAfterRetry = 0;
lifecycle.configure(async () => { finalizedAfterRetry++; });
lifecycle.failNextStateSaves(1);
await lifecycle.trackTurnFinalization({ chatId: "chat", replyTo: 1 }, { id: "turn-4" });
check("временный сбой state не теряет финализацию", finalizedAfterRetry === 1);
check("guard снят только после retry и финализации",
  !lifecycle.state.finalizingTurnIds.includes("turn-4"));

console.log("Единый lifecycle mutex:");
const mutex = loadShutdownHarness("mutex");
const transitionEvents = [];
let releaseFirst;
const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
const firstTransition = mutex.runLifecycleTransition(async () => {
  transitionEvents.push("first-start");
  await firstGate;
  transitionEvents.push("first-end");
});
const secondTransition = mutex.runLifecycleTransition(async () => {
  transitionEvents.push("second-start");
});
for (let attempt = 0; attempt < 5 && !transitionEvents.length; attempt++) await Promise.resolve();
check("второй transition не обгоняет первый", transitionEvents.join(",") === "first-start");
releaseFirst();
await Promise.all([firstTransition, secondTransition]);
check("transition выполнены строго последовательно",
  transitionEvents.join(",") === "first-start,first-end,second-start");

console.log("Остановка и очередь:");
{
  const sleep = await loadShutdownHarness("queue-sleep");
  sleep.queueForStop(["a", "b"], async (state) => { sleep.events.push(`run-${state.queuedInputs.shift()}`); });
  await sleep.requestShutdown("сон");
  check("сон выполняет всю очередь до выключения",
    sleep.events.filter((event) => /^run-|app-stop/.test(event)).join() === "run-a,run-b,app-stop");

  const stop = await loadShutdownHarness("queue-interrupt");
  stop.queueForStop(["a"], async () => { stop.events.push("run"); });
  await stop.requestShutdown("кнопка", "interrupt");
  check("«Остановить» новых ходов из очереди не начинает", !stop.events.includes("run") && stop.events.includes("app-stop"));

  const late = await loadShutdownHarness("queue-late-interrupt");
  const lateTurn = { id: "late" };
  late.queueForStop(["a", "b"], async (state, start) => {
    late.events.push(`run-${state.queuedInputs.shift()}`);
    void late.requestShutdown("кнопка", "interrupt");
    start(lateTurn);
  });
  await late.requestShutdown("сон");
  check("«Остановить» во время запуска хода из очереди прерывает его",
    late.requests.join() === "turn/interrupt" && lateTurn.suppressDelivery === true && !late.events.includes("run-b"));

  const stuck = await loadShutdownHarness("queue-stuck");
  stuck.queueForStop(["a"], async () => { throw new Error("диск"); });
  await stuck.requestShutdown("сон");
  check("сбой очереди не вешает остановку", stuck.events.includes("app-stop"));
}

console.log("Controlled shutdown не теряет принятый turn:");
const controlled = await loadShutdownHarness("accepted-turn");
let releaseDispatch;
const dispatchGate = new Promise((resolve) => { releaseDispatch = resolve; });
let releaseNaturalTurn;
const naturalTurnGate = new Promise((resolve) => { releaseNaturalTurn = resolve; });
const acceptedTurn = { id: "accepted-before-stop", suppressDelivery: false };
const acceptedDispatch = controlled.runLifecycleTransition(async () => {
  controlled.events.push("dispatch-start");
  await dispatchGate;
  controlled.acceptTurn(acceptedTurn, naturalTurnGate);
  controlled.events.push("dispatch-accepted");
});
await waitForEvent(controlled.events, "dispatch-start");
const controlledShutdown = controlled.requestShutdown("test rollout");
releaseDispatch();
await acceptedDispatch;
await waitForEvent(controlled.events, "wait-natural-turn");
check("turn, принятый перед stop, не interrupt/suppress",
  acceptedTurn.suppressDelivery === false && controlled.requests.length === 0);
check("app-server не остановлен до естественного terminal turn",
  !controlled.events.includes("app-stop"));
releaseNaturalTurn();
await controlledShutdown;
check("после terminal turn дренируется finalization и только затем stop",
  controlled.events.indexOf("turn-natural-end") < controlled.events.indexOf("finalizations-drained")
    && controlled.events.indexOf("finalizations-drained") < controlled.events.indexOf("app-stop")
    && controlled.events.indexOf("app-stop") < controlled.events.indexOf("process-exit"));

console.log("Остановка оператором прерывает ход, а не ждёт его:");
const operatorStop = await loadShutdownHarness("operator-interrupt");
const longTurn = { id: "long-running", suppressDelivery: false };
// The turn "ends naturally" only after 2 s; turn/interrupt ends it at once. If
// the interrupt branch were lost, the stop would wait the turn out (in real life:
// until the panel's 25 s force-kill) and the checks below go red, not hang.
operatorStop.acceptTurn(longTurn, new Promise((resolve) => setTimeout(resolve, 2000)));
await operatorStop.requestShutdown("operator", "interrupt");
check("interrupt: turn/interrupt отправлен", operatorStop.requests.includes("turn/interrupt"));
check("interrupt: недоделанный ответ подавлен", longTurn.suppressDelivery === true);
check("interrupt: процесс завершился после остановки app-server",
  operatorStop.events.indexOf("app-stop") >= 0
    && operatorStop.events.indexOf("app-stop") < operatorStop.events.indexOf("process-exit"));
check("режим остановки: interrupt распознаётся",
  stopModeFromRequest("interrupt 2026-10-31T10:00:00Z") === "interrupt");
check("режим остановки: drain и неизвестное содержимое — drain",
  ["drain 2026-10-31", "2026-10-31T10:00:00Z", "", null].every((text) => stopModeFromRequest(text) === "drain"));

console.log("Остановка ждёт идущий подъём app-server:");
const starting = await loadShutdownHarness("backend-start");
let releaseStart;
starting.holdBackendStart(new Promise((resolve) => { releaseStart = resolve; }));
const startingStop = starting.requestShutdown("operator", "interrupt");
await new Promise((resolve) => setTimeout(resolve, 50));
check("пока app-server поднимается, остановка не завершает процесс", !starting.events.includes("process-exit"));
check("ожидание перед запуском app-server прервано сразу (prepareTree, app-server-client.mjs)", starting.runtime.stop.signal.aborted);
releaseStart();
await startingStop;
check("поднявшийся app-server остановлен до выхода процесса",
  starting.events.indexOf("backend-started") >= 0
    && starting.events.indexOf("backend-started") < starting.events.indexOf("app-stop")
    && starting.events.indexOf("app-stop") < starting.events.indexOf("process-exit"));

console.log("«Остановить» во время дренажа сна прерывает ход:");
const upgraded = await loadShutdownHarness("drain-then-interrupt");
const sleepyTurn = { id: "accepted-before-sleep", suppressDelivery: false };
upgraded.acceptTurn(sleepyTurn, new Promise((resolve) => setTimeout(resolve, 3000)));
const drainStop = upgraded.requestShutdown("sleep", "drain");
await waitForEvent(upgraded.events, "wait-natural-turn");
const upgradeStarted = Date.now();
const operatorPromise = upgraded.requestShutdown("operator", "interrupt");
check("повторный запрос возвращает ту же остановку", operatorPromise === drainStop);
await drainStop;
check("turn/interrupt отправлен поверх идущего дренажа", upgraded.requests.includes("turn/interrupt"));
check("ответ прерванного хода подавлен", sleepyTurn.suppressDelivery === true);
check("остановка не ждала естественного конца хода", Date.now() - upgradeStarted < 2500);

console.log("Команда Telegram, которая не кончается, остановку не держит:");
const busyCommand = await loadShutdownHarness("command-hangs");
busyCommand.holdCommand(new Promise(() => {}));
const sleepStop = busyCommand.requestShutdown("sleep", "drain");
await new Promise((resolve) => setTimeout(resolve, 50));
check("сон ждёт начатую команду", !busyCommand.events.includes("app-stop"));
const commandStopAt = Date.now();
busyCommand.requestShutdown("operator", "interrupt");
await sleepStop;
check("«Остановить» — несколько секунд, а не до снятия процесса панелью",
  busyCommand.events.includes("process-exit") && Date.now() - commandStopAt < 15_000);

console.log("Controlled shutdown дренирует начатый schedule tick:");
const scheduled = await loadShutdownHarness("schedule-tick");
let releaseTick;
// Тик вошёл в schedule-store и будит агента; пробуждение ждёт записи отметки (pendingScheduleDispatchIds).
scheduled.holdStateSave(new Promise((resolve) => { releaseTick = resolve; }));
mock.timers.enable({ apis: ["setInterval"] });
scheduled.startScheduleTimer();
mock.timers.tick(30_000);
await waitForEvent(scheduled.events, "tick-start");
await waitForEvent(scheduled.events, "save-state");
const scheduledShutdown = scheduled.requestShutdown("test rollout");
await new Promise((resolve) => setTimeout(resolve, 20));
check("shutdown ждёт уже вошедший в schedule-store tick", !scheduled.events.includes("app-stop"));
releaseTick();
await scheduledShutdown;
mock.timers.reset();
check("pre-stop tick достигает submit даже после stopping=true",
  scheduled.runtime.stopping === true && scheduled.events.includes("submit"));
check("schedule submit завершён до shutdown lifecycle",
  scheduled.events.indexOf("submit") >= 0
    && scheduled.events.indexOf("submit") < scheduled.events.indexOf("ticks-drained")
    && scheduled.events.indexOf("ticks-drained") < scheduled.events.indexOf("shutdown-lifecycle")
    && scheduled.events.indexOf("ticks-drained") < scheduled.events.indexOf("app-stop"));
check("таймер расписания снят остановкой", scheduled.runtime.scheduleTimer === null);

console.log("Порядок shutdown и /new:");
const shutdownSource = bridgeFile("bridge-shutdown.mjs");
const shutdown = shutdownSource.slice(shutdownSource.indexOf("function requestShutdown"), shutdownSource.indexOf("async function drainInputsForStop"));
check("shutdown дренирует finalization до app-server stop",
  shutdown.indexOf("await waitForFinalizations()") >= 0
    && shutdown.indexOf("await waitForFinalizations()") < shutdown.indexOf("await runtime.appServer?.stop()"));
// "drain by default never interrupts an accepted turn" is checked by EXECUTION
// above (requestShutdown without a mode, the turn completes naturally); the
// interrupt branch exists on purpose for the operator's Stop, so a text search
// for turn/interrupt here would only pin the absence of a wanted feature.
check("режим по умолчанию — drain (сигнатура requestShutdown)",
  /function requestShutdown\(reason, mode = "drain"\)/.test(shutdown));
check("shutdown дренирует schedule tick до lifecycle stop",
  shutdown.indexOf("await waitForScheduleTicks()") >= 0
    && shutdown.indexOf("await waitForScheduleTicks()") < shutdown.indexOf("await runLifecycleTransition"));
check("shutdown дожидается начатой команды владельца до lifecycle stop",
  shutdown.indexOf("await waitForCommands()") >= 0
    && shutdown.indexOf("await waitForCommands()") < shutdown.indexOf("await runLifecycleTransition"));
const dispatchSource = bridgeFile("telegram-dispatch.mjs");
const privateSource = bridgeFile("private-inbound.mjs");
const newStart = privateSource.indexOf("async function startNewThread");
const newBlock = privateSource.slice(newStart, privateSource.indexOf("\n  }\n", newStart));
check("/new дренирует finalization до сброса thread",
  newStart >= 0 && newBlock.indexOf("await waitForFinalizations()") >= 0
    && newBlock.indexOf("await waitForFinalizations()") < newBlock.indexOf("slot.record.threadId = null"));
check("restart guard читает durable finalizingTurnIds", bridgeSource.includes("finalizingTurnIds"));
const dispatchStart = dispatchSource.indexOf("async function dispatchTelegramUpdate");
const dispatchBlock = dispatchSource.slice(dispatchStart, dispatchSource.indexOf("\n  }\n", dispatchStart));
check("pending dispatch пишется до advance offset",
  dispatchStart >= 0 && dispatchBlock.indexOf("await saveState()") >= 0
    && dispatchBlock.indexOf("await saveState()") < dispatchBlock.indexOf("state.updateOffset = updateId + 1"));
check("Telegram update и shutdown идут через один mutex",
  bridgeFile("telegram-poll.mjs").includes("runLifecycleTransition(() => (runtime.stopping ? undefined : dispatchTelegramUpdate(update, claimed)))")
    && shutdown.includes("await runLifecycleTransition(async () =>"));
check("scheduled wake использует тот же mutex и durable start marker",
  bridgeFile("schedule-glue.mjs").includes("() => dispatchScheduledWake({ kind, id, prompt })")
    && bridgeSource.includes("pendingScheduleDispatchIds"));

process.exit = realExit;
removeTestDir(scratch);
console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);

async function waitForEvent(events, expected) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (events.includes(expected)) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`event not observed: ${expected}; got ${events.join(",")}`);
}
