import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RPC_HELPERS } from "./helpers/bridge-source.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const source = await readFile(join(here, "..", "codex-bridge", "bridge.mjs"), "utf8");
const trackStart = source.indexOf("function trackTurnFinalization");
const trackEnd = source.indexOf("async function finalizeTurn", trackStart);
const waitStart = source.indexOf("function runLifecycleTransition");
const waitEnd = source.indexOf("function safeErrorForTelegram", waitStart);
const scheduleTrackStart = source.indexOf("function trackScheduleTick");
const scheduleTrackEnd = source.indexOf("function startControlWatcher", scheduleTrackStart);
const shutdownStart = source.indexOf("function requestShutdown");
const shutdownEnd = source.indexOf("async function dispatchTelegramUpdate", shutdownStart);
const scheduledWakeStart = source.indexOf("async function dispatchScheduledWake");
const scheduledWakeEnd = source.indexOf("async function initializeCodexThread", scheduledWakeStart);
if ([
  trackStart,
  trackEnd,
  waitStart,
  waitEnd,
  scheduleTrackStart,
  scheduleTrackEnd,
  shutdownStart,
  shutdownEnd,
  scheduledWakeStart,
  scheduledWakeEnd,
].some((value) => value < 0)) {
  throw new Error("finalization lifecycle blocks not found");
}

const harness = `
const finalizationTasks = new Set();
const events = [];
const savedStates = [];
let stateSaveFailures = 0;
let releaseFinalize;
const finalizeGate = new Promise((resolve) => { releaseFinalize = resolve; });
let state = { finalizingTurnIds: ["turn-1"] };
async function saveState() {
  savedStates.push([...state.finalizingTurnIds]);
  if (stateSaveFailures > 0) {
    stateSaveFailures--;
    throw new Error("state write failed");
  }
}
let finalizeEffect = async () => { events.push("finalize-start"); await finalizeGate; events.push("finalize-end"); };
let sendTextEffect = async () => {};
async function finalizeTurn(...args) { return finalizeEffect(...args); }
async function sendText(...args) { return sendTextEffect(...args); }
// Сбой в личке — как есть (reportTrouble моста; группы — test-codex-groups.mjs).
const ownerChat = () => allowedUserId;
const reportTrouble = (chatId, replyTo, detail) => (replyTo === undefined ? sendText(chatId, detail) : sendText(chatId, detail, replyTo));
const tr = (key) => key; // словарь проверяет test-codex-texts.mjs
const say = tr; // пометку панели проверяет test-service-text.mjs
async function delay() {}
function safeErrorForTelegram(error) { return String(error); }
function formatError(error) { return String(error); }
let lifecycleTransitionChain = Promise.resolve();
export { trackTurnFinalization, waitForFinalizations, runLifecycleTransition, events, savedStates, finalizationTasks, releaseFinalize, state };
export function configure(nextFinalize, nextSendText = async () => {}) {
  finalizeEffect = nextFinalize;
  sendTextEffect = nextSendText;
}
export function failNextStateSaves(count) { stateSaveFailures = count; }
${source.slice(trackStart, trackEnd)}
${source.slice(waitStart, waitEnd)}
`;
const lifecycle = await import(`data:text/javascript,${encodeURIComponent(harness)}`);

async function loadShutdownHarness(label) {
  const shutdownBlock = source.slice(shutdownStart, shutdownEnd)
    .replace("process.exit(0);", 'events.push("process-exit");');
  const shutdownHarness = `
const events = [];
const requests = [];
const scheduleTickTasks = new Set();
let scheduleTimer = null;
let chatTimer = null;
let panelServer = null;
let stopping = false;
let shutdownPromise = null;
let shutdownMode = null;
let activeTurn = null;
// Слоты моста (codex-bridge/chat-slots.mjs) — один общий, его ход — activeTurn.
const slots = { active: () => (activeTurn ? [{ key: "shared", activeTurn }] : []), flush: async () => true };
// Запись состояния, ждавшая повтора, — ещё раз перед выходом (codex-bridge/state-file.mjs, flush).
const stateWriter = { flush: async () => true };
const anyActiveTurn = () => slots.active().length > 0;
let scheduleTickEffect = async () => {};
let waitForIdleEffect = async () => { activeTurn = null; };
let lifecycleTransitionChain = Promise.resolve();
let stateSaveChain = Promise.resolve();
let state = { pendingScheduleDispatchIds: [], queuedInputs: [] };
let drainEffect = async () => {};
const inputQueue = { drain: () => drainEffect() };
export function queueForStop(items, effect) { state.queuedInputs = items; drainEffect = () => effect(state, (turn) => { activeTurn = turn; }); }
const allowedUserId = "operator";
const ownerChat = () => allowedUserId; // личка владельца для пробуждений (bridge.mjs ownerChat)
const pidFile = "bridge.pid";
const stopRequestFile = "stop.request";
const controlWatcher = { close() { events.push("watcher-close"); } };
const appServer = {
  // turn/interrupt ends the active turn, as the app-server does.
  async request(method) { requests.push(method); if (method === "turn/interrupt") activeTurn = null; },
  async stop() { events.push("app-stop"); },
};
const bridgeInstanceLease = { async release() { events.push("lease-release"); } };
// Подъём app-server после сбоя (bridge.mjs restart, backendChain): остановка отменяет ждущий и ждёт идущий.
const restart = { timer: null };
let backendChain = Promise.resolve();
export function holdBackendStart(promise) { backendChain = promise.then(() => events.push("backend-started")); }
${RPC_HELPERS}
async function runBridgeScheduleTick() { return scheduleTickEffect(); }
function formatError(error) { return String(error); }
function runLifecycleTransition(task) {
  const run = lifecycleTransitionChain.catch(() => {}).then(async () => {
    events.push("lifecycle-enter");
    return task();
  });
  lifecycleTransitionChain = run.catch(() => {});
  return run;
}
// A bounded wait (interrupt path) never blocks on the natural-end gate: it either
// sees the turn gone or fails like the real one does on timeout.
async function waitForIdle(timeoutMs = null) {
  if (timeoutMs !== null) { if (activeTurn) throw new Error("turn did not stop"); return; }
  return waitForIdleEffect();
}
async function waitForFinalizations() { events.push("finalizations-drained"); }
async function unlink(file) { events.push("unlink:" + file); }
async function saveState() { events.push("save-state"); }
async function acceptInput() { events.push("submit"); }
export {
  dispatchScheduledWake,
  events,
  requests,
  requestShutdown,
  runLifecycleTransition,
  stopModeFromRequest,
  stopping,
  trackScheduleTick,
};
export function configureTick(effect) { scheduleTickEffect = effect; }
export function acceptTurn(turn, completionGate) {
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
}
${source.slice(scheduleTrackStart, scheduleTrackEnd)}
${source.slice(scheduledWakeStart, scheduledWakeEnd)}
${shutdownBlock}
// unique harness: ${label}
`;
  return import(`data:text/javascript,${encodeURIComponent(shutdownHarness)}`);
}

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
const transitionEvents = [];
let releaseFirst;
const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
const firstTransition = lifecycle.runLifecycleTransition(async () => {
  transitionEvents.push("first-start");
  await firstGate;
  transitionEvents.push("first-end");
});
const secondTransition = lifecycle.runLifecycleTransition(async () => {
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
  operatorStop.stopModeFromRequest("interrupt 2026-10-31T10:00:00Z") === "interrupt");
check("режим остановки: drain и неизвестное содержимое — drain",
  ["drain 2026-10-31", "2026-10-31T10:00:00Z", "", null].every((text) => operatorStop.stopModeFromRequest(text) === "drain"));

console.log("Остановка ждёт идущий подъём app-server:");
const starting = await loadShutdownHarness("backend-start");
let releaseStart;
starting.holdBackendStart(new Promise((resolve) => { releaseStart = resolve; }));
const startingStop = starting.requestShutdown("operator", "interrupt");
await new Promise((resolve) => setTimeout(resolve, 50));
check("пока app-server поднимается, остановка не завершает процесс", !starting.events.includes("process-exit"));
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

console.log("Controlled shutdown дренирует начатый schedule tick:");
const scheduled = await loadShutdownHarness("schedule-tick");
let releaseTick;
const tickGate = new Promise((resolve) => { releaseTick = resolve; });
scheduled.configureTick(async () => {
  scheduled.events.push("tick-start");
  await tickGate;
  await scheduled.runLifecycleTransition(() => scheduled.dispatchScheduledWake({
    kind: "cron",
    id: "job-1",
    prompt: "work",
  }));
  scheduled.events.push("tick-end");
});
const trackedTick = scheduled.trackScheduleTick();
await waitForEvent(scheduled.events, "tick-start");
const scheduledShutdown = scheduled.requestShutdown("test rollout");
check("shutdown ждёт уже вошедший в schedule-store tick", !scheduled.events.includes("app-stop"));
releaseTick();
await Promise.all([trackedTick, scheduledShutdown]);
check("pre-stop tick достигает submit даже после stopping=true",
  scheduled.stopping === true && scheduled.events.includes("submit"));
check("schedule submit завершён до shutdown lifecycle",
  scheduled.events.indexOf("submit") < scheduled.events.indexOf("tick-end")
    && scheduled.events.indexOf("tick-end") < scheduled.events.lastIndexOf("lifecycle-enter")
    && scheduled.events.indexOf("tick-end") < scheduled.events.indexOf("app-stop"));

console.log("Порядок shutdown и /new:");
const shutdown = source.slice(shutdownStart, shutdownEnd);
check("shutdown дренирует finalization до app-server stop",
  shutdown.indexOf("await waitForFinalizations()") < shutdown.indexOf("await appServer?.stop()"));
// "drain by default never interrupts an accepted turn" is checked by EXECUTION
// above (requestShutdown without a mode, the turn completes naturally); the
// interrupt branch exists on purpose for the operator's Stop, so a text search
// for turn/interrupt here would only pin the absence of a wanted feature.
check("режим по умолчанию — drain (сигнатура requestShutdown)",
  /function requestShutdown\(reason, mode = "drain"\)/.test(shutdown));
check("shutdown дренирует schedule tick до lifecycle stop",
  shutdown.indexOf("await waitForScheduleTicks()") < shutdown.indexOf("await runLifecycleTransition"));
const newStart = source.indexOf('if (matchesCommand(text, "/new"))');
const newEnd = source.indexOf("void telegram", newStart);
const newBlock = source.slice(newStart, newEnd);
check("/new дренирует finalization до сброса thread",
  newBlock.indexOf("await waitForFinalizations()") < newBlock.indexOf("slot.record.threadId = null"));
check("restart guard читает durable finalizingTurnIds", source.includes("finalizingTurnIds"));
const dispatchStart = source.indexOf("async function dispatchTelegramUpdate");
const dispatchEnd = source.indexOf("async function initializeCodexThread", dispatchStart);
const dispatchBlock = source.slice(dispatchStart, dispatchEnd);
check("pending dispatch пишется до advance offset",
  dispatchBlock.indexOf("await saveState()") < dispatchBlock.indexOf("state.updateOffset = updateId + 1"));
check("Telegram update и shutdown идут через один mutex",
  source.includes("runLifecycleTransition(() => dispatchTelegramUpdate(update))")
    && shutdown.includes("await runLifecycleTransition(async () =>"));
check("scheduled wake использует тот же mutex и durable start marker",
  source.includes("() => dispatchScheduledWake({ kind, id, prompt })")
    && source.includes("pendingScheduleDispatchIds"));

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
