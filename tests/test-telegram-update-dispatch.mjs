import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = await readFile(join(here, "..", "codex-bridge", "bridge.mjs"), "utf8");
const start = source.indexOf("async function dispatchTelegramUpdate");
const end = source.indexOf("async function initializeCodexThread", start);
if (start < 0 || end < 0) throw new Error("dispatchTelegramUpdate block not found");

const harness = `
let state = { updateOffset: 0, pendingDispatchUpdateIds: [], pendingScheduleDispatchIds: [] };
let failures = 0;
let handleEffect = async () => {};
let sendEffect = async () => {};
let submitEffect = async () => {};
let stopping = false;
const allowedUserId = "operator";
const events = [];
async function saveState() {
  events.push({
    type: "save",
    offset: state.updateOffset,
    pending: [...state.pendingDispatchUpdateIds],
    pendingSchedule: [...state.pendingScheduleDispatchIds],
  });
  if (failures > 0) { failures--; throw new Error("state save failed"); }
}
async function handleUpdate(update) { events.push({ type: "handle", id: update.update_id }); return handleEffect(update); }
async function sendText(...args) { events.push({ type: "report" }); return sendEffect(...args); }
// Сбой в личке — как есть (reportTrouble моста; группы — test-codex-groups.mjs).
const ownerChat = () => allowedUserId;
const reportTrouble = (chatId, replyTo, detail) => (replyTo === undefined ? sendText(chatId, detail) : sendText(chatId, detail, replyTo));
const tr = (key) => key; // словарь проверяет test-codex-texts.mjs
const say = tr; // пометку панели проверяет test-service-text.mjs
async function acceptInput(...args) { events.push({ type: "submit" }); return submitEffect(...args); }
function formatError(error) { return String(error); }
function safeErrorForTelegram(error) { return String(error); }
export { dispatchTelegramUpdate, dispatchScheduledWake, state, events };
export function failNextSaves(count) { failures = count; }
export function configure(handle, send = async () => {}) { handleEffect = handle; sendEffect = send; }
export function configureSubmit(submit) { submitEffect = submit; }
${source.slice(start, end)}
`;
const dispatch = await import(`data:text/javascript,${encodeURIComponent(harness)}`);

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
  await dispatch.dispatchTelegramUpdate({ update_id: 41, message: { chat: { id: 7 } } });
} catch (error) {
  firstError = error;
}
check("marker save failure prevents offset advance and handler effect",
  Boolean(firstError) && dispatch.state.updateOffset === 0
    && !dispatch.events.some((event) => event.type === "handle"));

await dispatch.dispatchTelegramUpdate({ update_id: 41, message: { chat: { id: 7 } } });
const handleAt = dispatch.events.findIndex((event) => event.type === "handle");
const durableAdvanceAt = dispatch.events.findIndex((event) =>
  event.type === "save" && event.offset === 42 && event.pending.includes(41));
check("pending marker is durable no later than offset advance",
  durableAdvanceAt >= 0 && durableAdvanceAt < handleAt);
check("successful handling clears marker", dispatch.state.pendingDispatchUpdateIds.length === 0);

dispatch.configure(
  async () => { throw new Error("handler failed"); },
  async () => { throw new Error("report failed"); },
);
await dispatch.dispatchTelegramUpdate({ update_id: 42, message: { chat: { id: 7 } } });
check("unreported handler failure retains recovery marker",
  dispatch.state.pendingDispatchUpdateIds.includes(42));

dispatch.configure(
  async () => { throw new Error("handler failed"); },
  async () => {},
);
await dispatch.dispatchTelegramUpdate({ update_id: 43, message: { chat: { id: 7 } } });
check("confirmed error report permits marker clearance",
  !dispatch.state.pendingDispatchUpdateIds.includes(43));

console.log("Durable scheduled wake dispatch:");
const submitsBeforeFailure = dispatch.events.filter((event) => event.type === "submit").length;
dispatch.failNextSaves(1);
let scheduleSaveError = null;
try {
  await dispatch.dispatchScheduledWake({ kind: "cron", id: "job-1", prompt: "tick" });
} catch (error) {
  scheduleSaveError = error;
}
check("schedule marker save failure prevents turn effect",
  Boolean(scheduleSaveError)
    && dispatch.events.filter((event) => event.type === "submit").length === submitsBeforeFailure);
const scheduleRetryStart = dispatch.events.length;
await dispatch.dispatchScheduledWake({ kind: "cron", id: "job-1", prompt: "tick" });
const scheduleRetryEvents = dispatch.events.slice(scheduleRetryStart);
const retrySubmitAt = scheduleRetryEvents.findIndex((event) => event.type === "submit");
const retryMarkerSaveAt = scheduleRetryEvents.findIndex((event) =>
  event.type === "save" && event.pendingSchedule.includes("cron:job-1"));
check("schedule retry persists marker before starting turn",
  retryMarkerSaveAt >= 0 && retryMarkerSaveAt < retrySubmitAt);
check("accepted schedule turn clears start marker", dispatch.state.pendingScheduleDispatchIds.length === 0);

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
