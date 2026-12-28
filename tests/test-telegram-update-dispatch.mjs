// Обновление Telegram и пробуждение по расписанию — под отметкой в state.json: настоящие
// dispatchTelegramUpdate (telegram-dispatch.mjs) и пробуждение планировщика (schedule-glue.mjs)
// с подставными записью состояния, доступом и отправкой.
import { mock } from "node:test";
import { createScheduleGlue } from "../codex-bridge/schedule-glue.mjs";
import { createTelegramDispatch } from "../codex-bridge/telegram-dispatch.mjs";

const state = { updateOffset: 0, pendingDispatchUpdateIds: [], pendingScheduleDispatchIds: [], queuedInputs: [] };
let failures = 0;
let handleEffect = () => {};
let sendEffect = async () => {};
let submitEffect = async () => {};
const events = [];
const bridge = {
  state,
  runtime: { stopping: false },
  // Первое, что делает обработка сообщения лички, — правило доступа (зовётся без await, поэтому
  // сбой обработки здесь — синхронный): здесь оно и есть «обработка».
  accessGate: {
    gate: (message) => { events.push({ type: "handle", id: message.message_id }); handleEffect(); return "drop"; },
    listsGroup: () => true,
  },
  async saveState() {
    events.push({
      type: "save",
      offset: state.updateOffset,
      pending: [...state.pendingDispatchUpdateIds],
      pendingSchedule: [...state.pendingScheduleDispatchIds],
    });
    if (failures > 0) { failures--; throw new Error("state save failed"); }
  },
  // Сбой в личке — как есть (reportTrouble моста; группы — test-codex-groups.mjs).
  async reportTrouble() { events.push({ type: "report" }); return sendEffect(); },
  async sendText(...args) { events.push({ type: "notify", text: String(args[1]) }); },
  ownerChat: () => "operator",
  async acceptInput(...args) { events.push({ type: "submit" }); return submitEffect(...args); },
  runLifecycleTransition: (fn) => fn(),
  pumpInputs() {},
  // Одно задание cron без замка: каждый тик будит его снова.
  scheduleStore: {
    due: () => ({ expired: [], crons: [{ jobId: "job-1", owner: "agent", expression: "* * * * *", prompt: "tick" }], wakeups: [] }),
    markCronRun() {},
  },
  scheduleTimezone: "UTC",
};
const { dispatchTelegramUpdate } = createTelegramDispatch(bridge);
const glue = createScheduleGlue(bridge);
const dispatch = {
  state,
  events,
  dispatchTelegramUpdate,
  failNextSaves(count) { failures = count; },
  configure(handle, send = async () => {}) { handleEffect = handle; sendEffect = send; },
  configureSubmit(submit) { submitEffect = submit; },
};
// Тик планировщика — раз в 30 с (startScheduleTimer): часы подставные, тик — по команде.
mock.timers.enable({ apis: ["setInterval"] });
glue.startScheduleTimer();
async function scheduleTick() {
  mock.timers.tick(30_000);
  await glue.waitForScheduleTicks();
}
const MESSAGE = { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7 } };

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

console.log("Durable Telegram update dispatch:");
dispatch.failNextSaves(1);
let firstError = null;
try {
  await dispatch.dispatchTelegramUpdate({ update_id: 41, message: MESSAGE });
} catch (error) {
  firstError = error;
}
check("marker save failure prevents offset advance and handler effect",
  Boolean(firstError) && dispatch.state.updateOffset === 0
    && !dispatch.events.some((event) => event.type === "handle"));

await dispatch.dispatchTelegramUpdate({ update_id: 41, message: MESSAGE });
const handleAt = dispatch.events.findIndex((event) => event.type === "handle");
const durableAdvanceAt = dispatch.events.findIndex((event) =>
  event.type === "save" && event.offset === 42 && event.pending.includes(41));
check("pending marker is durable no later than offset advance",
  durableAdvanceAt >= 0 && durableAdvanceAt < handleAt);
check("successful handling clears marker", dispatch.state.pendingDispatchUpdateIds.length === 0);

dispatch.configure(
  () => { throw new Error("handler failed"); },
  async () => { throw new Error("report failed"); },
);
await dispatch.dispatchTelegramUpdate({ update_id: 42, message: MESSAGE });
check("unreported handler failure retains recovery marker",
  dispatch.state.pendingDispatchUpdateIds.includes(42));

dispatch.configure(
  () => { throw new Error("handler failed"); },
  async () => {},
);
await dispatch.dispatchTelegramUpdate({ update_id: 43, message: MESSAGE });
check("confirmed error report permits marker clearance",
  !dispatch.state.pendingDispatchUpdateIds.includes(43));

console.log("Durable scheduled wake dispatch:");
const submitsBeforeFailure = dispatch.events.filter((event) => event.type === "submit").length;
dispatch.failNextSaves(1);
const failureStart = dispatch.events.length;
await scheduleTick();
// Отказ пробуждения планировщик не глотает молча: оператор узнаёт причину (schedule-runner.mjs).
const scheduleSaveError = dispatch.events.slice(failureStart).some((event) => event.type === "notify" && /state save failed/.test(event.text));
check("schedule marker save failure prevents turn effect",
  scheduleSaveError
    && dispatch.events.filter((event) => event.type === "submit").length === submitsBeforeFailure);
const scheduleRetryStart = dispatch.events.length;
await scheduleTick();
const scheduleRetryEvents = dispatch.events.slice(scheduleRetryStart);
const retrySubmitAt = scheduleRetryEvents.findIndex((event) => event.type === "submit");
const retryMarkerSaveAt = scheduleRetryEvents.findIndex((event) =>
  event.type === "save" && event.pendingSchedule.includes("cron:job-1"));
check("schedule retry persists marker before starting turn",
  retryMarkerSaveAt >= 0 && retryMarkerSaveAt < retrySubmitAt);
check("accepted schedule turn clears start marker", dispatch.state.pendingScheduleDispatchIds.length === 0);

mock.timers.reset();

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
