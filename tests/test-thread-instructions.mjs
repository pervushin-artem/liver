// Смена роли обязана начинать НОВЫЙ thread — проверка исполнением.
//
// Codex app-server принимает developerInstructions и на thread/resume, и на
// thread/fork, но инструкции уже существующего треда ими не переписывает: обе
// операции возвращают успех, а модель продолжает работать по старой роли.
// Инцидент 19.08.2026 — роль агента заменили целиком, мост перезапустили, и в
// rollout треда новой роли не оказалось ни разу; агент отработал по старой и
// ничем этого не показал.
//
// Функции достаются из bridge.mjs разбором исходника: импортировать модуль целиком
// нельзя — он при загрузке ПОДНИМАЕТ мост (нужен токен, сеть, Telegram). Проверяется
// код моста, а не его копия.
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const source = await readFile(join(here, "..", "codex-bridge", "bridge.mjs"), "utf8");

function cut(fromMarker, toMarker) {
  const start = source.indexOf(fromMarker);
  const end = source.indexOf(toMarker);
  if (start < 0 || end < 0 || end <= start) {
    console.error(`в bridge.mjs не найден блок "${fromMarker}" — тест устарел вместе с мостом`);
    process.exit(1);
  }
  return source.slice(start, end);
}

const carryoverUrl = pathToFileURL(join(here, "..", "codex-bridge", "thread-carryover.mjs")).href;
const movedUrl = pathToFileURL(join(here, "..", "codex-bridge", "moved-state.mjs")).href;
const harness = `
import { movedInstructions, movedNote } from "${movedUrl}";
import { carryOverText, readPreviousDialogue } from "${carryoverUrl}";
let state = null;
let appServer = null;
let threadId = null;
let instructionsFingerprint = "";
const calls = [];
const saved = [];
const model = "gpt-test";
const workspace = "C:/workspace";
const approvalPolicy = "never";
const sandbox = "workspace-write";
let permissions = null;
const PERMISSION_PROFILE_ID = "agentconsole";
function usePermissions(value) { permissions = value; }
const stateDir = "C:/new/state";
const developerInstructions = "роль агента, файлы в C:/new/state/outbox";
const fingerprintOf = (text) => text;
const TELEGRAM_FILE_REPLY_TOOL = { type: "function", name: "TelegramFileReply", inputSchema: { type: "object" } };
const TELEGRAM_ALBUM_REPLY_TOOL = { type: "function", name: "TelegramAlbumReply", inputSchema: { type: "object" } };
const dynamicTools = [TELEGRAM_FILE_REPLY_TOOL, TELEGRAM_ALBUM_REPLY_TOOL];
function saveState() { saved.push(JSON.parse(JSON.stringify(state))); return Promise.resolve(); }
function formatError(error) { return error instanceof Error ? error.message : String(error); }
function setUp(nextState, fingerprint, responses) {
  state = nextState;
  instructionsFingerprint = fingerprint;
  threadId = null;
  calls.length = 0;
  saved.length = 0;
  appServer = {
    request(method, params) {
      calls.push(method);
      calls.push({ method, params });
      if (responses[method]) return Promise.resolve(responses[method]);
      return Promise.reject(new Error("не поддержано: " + method));
    },
  };
}
export { setUp, calls, saved, initializeCodexThread, shouldRestartThread, usePermissions };
export function currentState() { return state; }
export function currentThreadId() { return threadId; }
`;

const module = await import(
  "data:text/javascript," +
    encodeURIComponent(
      cut("function shouldRestartThread", "const telegramResponseSchema") +
        cut("async function initializeCodexThread", "async function handleUpdate") +
        harness,
    )
);

let failed = 0;
let passed = 0;
const check = (name, condition) => {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  ПРОВАЛ ${name}`);
  }
};

const answers = {
  "thread/resume": { thread: { id: "resumed" } },
  "thread/start": { thread: { id: "started" } },
  "thread/fork": { thread: { id: "forked" } },
  "thread/turns/list": { data: [{ id: "t1", items: [
    { type: "userMessage", id: "u1", content: [{ type: "text", text: "Сделай обложку" }] },
    { type: "agentMessage", id: "a1", text: JSON.stringify({ message: "Обложка готова", files: [] }) },
  ] }] },
};
const blank = (extra) => ({
  updateOffset: 0,
  threadId: null,
  initialized: false,
  activeTurnId: null,
  lastCompletedTurnId: null,
  previousThreadId: null,
  instructionsFingerprint: null,
  movedFrom: [],
  threadPath: null,
  authFailure: null,
  ...extra,
});

console.log("Роль не менялась — прежний контекст сохраняется:");
module.setUp(blank({ threadId: "old", initialized: true, instructionsFingerprint: "A" }), "A", answers);
await module.initializeCodexThread();
check("продолжает прежний thread", module.calls.includes("thread/resume"));
check("нового не заводит", !module.calls.includes("thread/start"));
check("переносить нечего", !module.currentState().carryOver);
check("thread тот же", module.currentThreadId() === "resumed");

console.log("Каталог агента переехал, роль та же — разговор продолжается:");
const here_ = "роль агента, файлы в C:/new/state/outbox";
const moved = { threadId: "old", initialized: true, movedFrom: ["C:/old/state"], instructionsFingerprint: here_.replace("new", "old") };
module.setUp(blank(moved), here_, answers);
await module.initializeCodexThread();
check("продолжает прежний thread", module.calls.includes("thread/resume") && !module.calls.includes("thread/start"));
check("новый путь уйдёт с первым сообщением", /вместо C:\/old\/state теперь C:\/new\/state/.test(module.currentState().carryOver ?? ""));
module.setUp({ ...module.currentState(), carryOver: null }, here_, answers);
await module.initializeCodexThread();
check("и после следующего перезапуска — тоже", module.calls.includes("thread/resume") && /C:\/new\/state/.test(module.currentState().carryOver ?? ""));
module.setUp(blank({ ...moved, instructionsFingerprint: "другая роль" }), here_, answers);
await module.initializeCodexThread();
check("роль другая — заново", module.calls.includes("thread/start") && module.currentState().movedFrom.length === 0);

console.log("Роль изменилась — thread начинается заново:");
module.setUp(blank({ threadId: "old", initialized: true, instructionsFingerprint: "A" }), "B", answers);
await module.initializeCodexThread();
check("заводит новый thread", module.calls.includes("thread/start"));
check("НЕ продолжает старый", !module.calls.includes("thread/resume"));
check("НЕ форкает старый", !module.calls.includes("thread/fork"));
check("прежний thread записан как предыдущий", module.currentState().previousThreadId === "old");
check("новый отпечаток сохранён", module.currentState().instructionsFingerprint === "B");
check("переписка прежнего потока прочитана", module.calls.some((call) => call?.method === "thread/turns/list" && call.params.threadId === "old"));
check("и ждёт первого сообщения нового потока", /Сообщение: Сделай обложку[^]*Твой ответ: Обложка готова/.test(module.currentState().carryOver ?? ""));
module.setUp(blank({ threadId: "old", initialized: true, instructionsFingerprint: "A" }), "B", { ...answers, "thread/turns/list": undefined });
await module.initializeCodexThread();
check("переписку не прочитать — новый поток всё равно создан, переноса нет", module.currentThreadId() === "started" && !module.currentState().carryOver);

console.log("Состояние без отпечатка — какие инструкции у треда, неизвестно:");
module.setUp(blank({ threadId: "old", initialized: true }), "B", answers);
await module.initializeCodexThread();
check("заводит новый thread", module.calls.includes("thread/start"));
check("НЕ продолжает старый", !module.calls.includes("thread/resume"));

console.log("Обрыв посреди хода:");
module.setUp(
  blank({ threadId: "old", initialized: true, activeTurnId: "t2", lastCompletedTurnId: "t1", instructionsFingerprint: "A" }),
  "A",
  answers,
);
await module.initializeCodexThread();
check("та же роль -> история восстанавливается форком", module.calls.includes("thread/fork"));
module.setUp(
  blank({ threadId: "old", initialized: true, activeTurnId: "t2", lastCompletedTurnId: "t1", instructionsFingerprint: "A" }),
  "B",
  answers,
);
await module.initializeCodexThread();
check("новая роль -> форка нет, только новый thread", !module.calls.includes("thread/fork") && module.calls.includes("thread/start"));

console.log("Отпечаток фиксируется на каждом пути получения треда:");
module.setUp(blank({}), "C", answers);
await module.initializeCodexThread();
check("новый thread -> отпечаток в состоянии", module.currentState().instructionsFingerprint === "C");
const startCall = module.calls.find((call) => typeof call === "object" && call.method === "thread/start");
check(
  "новый thread регистрирует TelegramFileReply",
  startCall?.params?.dynamicTools?.[0]?.name === "TelegramFileReply",
);
check("без профиля изоляции thread получает sandbox", startCall?.params?.sandbox === "workspace-write" && startCall?.params?.permissions === undefined);
module.usePermissions({ filesystem: [[":root", "read"]], network: false });
module.setUp(blank({}), "C", answers);
await module.initializeCodexThread();
const profiledStart = module.calls.find((call) => typeof call === "object" && call.method === "thread/start");
// app-server отвергает sandbox вместе с permissions: должно уйти ровно одно.
check("с профилем изоляции thread получает permissions и НЕ sandbox",
  profiledStart?.params?.permissions === "agentconsole" && profiledStart?.params?.sandbox === undefined);
module.usePermissions(null);
module.setUp(blank({ threadId: "old", initialized: true, instructionsFingerprint: "C" }), "C", answers);
await module.initializeCodexThread();
check("продолженный thread -> отпечаток в состоянии", module.saved.at(-1)?.instructionsFingerprint === "C");

console.log("Сравнение отпечатков:");
check("равные -> продолжаем", module.shouldRestartThread("A", "A") === false);
check("разные -> заново", module.shouldRestartThread("A", "B") === true);
check("отпечатка нет -> заново", module.shouldRestartThread(null, "B") === true);

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
