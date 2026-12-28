// Смена роли обязана начинать НОВЫЙ thread — проверка исполнением.
//
// Codex app-server принимает developerInstructions и на thread/resume, и на
// thread/fork, но инструкции уже существующего треда ими не переписывает: обе
// операции возвращают успех, а модель продолжает работать по старой роли.
// Инцидент 19.08.2026 — роль агента заменили целиком, мост перезапустили, и в
// rollout треда новой роли не оказалось ни разу; агент отработал по старой и
// ничем этого не показал.
//
// Настоящие модули моста: поток слота — codex-threads.mjs, запросы к app-server — rpc из
// app-server-lifecycle.mjs, слоты — chat-slots.mjs; подставлен только app-server.
import { createAppServerLifecycle } from "../codex-bridge/app-server-lifecycle.mjs";
import { SHARED_SLOT, createChatSlots } from "../codex-bridge/chat-slots.mjs";
import { createCodexThreads } from "../codex-bridge/codex-threads.mjs";
import { bridgeFile } from "./helpers/bridge-source.mjs";

const calls = [];
const saved = [];
let state = null;
// Общий слот моста (chat-slots.mjs): его поток — верхние поля state.
let slot = null;
let threads = null;
let permissions = null;
function usePermissions(value) { permissions = value; }
function saveState() { saved.push(JSON.parse(JSON.stringify(state))); return Promise.resolve(); }

function setUp(nextState, fingerprint, responses) {
  state = nextState;
  calls.length = 0;
  saved.length = 0;
  const runtime = {
    panelServer: { config: { "mcp_servers.panel": {} } },
    appServer: {
      request(method, params) {
        calls.push(method);
        calls.push({ method, params });
        if (responses[method]) return Promise.resolve(responses[method]);
        return Promise.reject(new Error("не поддержано: " + method));
      },
    },
  };
  const slots = createChatSlots({ stateDir: "", getState: () => state, saveState });
  slot = slots.ensure(SHARED_SLOT);
  // Мост агента Codex: модулей локальной модели нет (codex-bridge/local-model.mjs).
  const bridge = {
    runtime, slots, state, permissions, localModel: null, model: "gpt-test",
    workspace: "C:/workspace", approvalPolicy: "never", sandbox: "workspace-write",
    developerInstructions: "РОЛЬ", instructionsFingerprint: fingerprint, chatStatus: null,
  };
  Object.assign(bridge, createAppServerLifecycle(bridge));
  threads = createCodexThreads(bridge);
  Object.assign(bridge, threads);
}

const module = {
  setUp, calls, saved, usePermissions,
  initializeCodexThread: () => threads.initializeCodexThread(slot),
  currentState: () => state,
  currentThreadId: () => slot.threadId,
};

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

// Пропавший импорт translator роняли бы новые указания (16.12.2026): теперь модуль исполняется
// целиком, а язык моста читается в bridge-texts.mjs.
check("поток импортирует translator, тексты моста — readLanguage",
  /^import \{[^}]*\btranslator\b[^}]*\} from "\.\.\/console-core\/i18n\.mjs";$/m.test(bridgeFile("codex-threads.mjs"))
    && /\breadLanguage\b[^}]*\} from "\.\.\/console-core\/i18n\.mjs"/.test(bridgeFile("bridge-texts.mjs")));

const answers = {
  "thread/resume": { thread: { id: "resumed" } },
  "thread/inject_items": {},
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

console.log("Роль или памятка изменилась — разговор тот же, новые указания дописаны в него:");
const injected = () => module.calls.find((call) => call?.method === "thread/inject_items")?.params;
for (const saved of ["A", null]) {
  module.setUp(blank({ threadId: "old", initialized: true, instructionsFingerprint: saved }), "B", answers);
  await module.initializeCodexThread();
  check("продолжает прежний thread", module.calls.includes("thread/resume") && !module.calls.includes("thread/start"));
  check("новые указания дописаны", injected()?.threadId === "resumed" && injected().items[0].role === "developer" && /обновились[^]*РОЛЬ$/.test(injected().items[0].content[0].text));
  check("новый отпечаток сохранён", module.saved.at(-1).instructionsFingerprint === "B");
}
module.setUp(module.currentState(), "B", answers);
await module.initializeCodexThread();
check("при следующем запуске не повторяется", !injected());
module.setUp(blank({ threadId: "old", initialized: true, instructionsFingerprint: "A" }), "B", { ...answers, "thread/inject_items": undefined });
await module.initializeCodexThread();
check("не дописались — уйдут с первым сообщением", module.currentThreadId() === "resumed" && /РОЛЬ/.test(module.currentState().carryOver ?? ""));

console.log("Прежний thread не продолжить — новый, с концом переписки:");
module.setUp(blank({ threadId: "old", initialized: true, instructionsFingerprint: "A" }), "A", { ...answers, "thread/resume": undefined });
await module.initializeCodexThread();
check("заводит новый thread", module.currentThreadId() === "started" && module.currentState().previousThreadId === "old");
check("переписка прочитана и ждёт первого сообщения", /Сообщение: Сделай обложку[^]*Твой ответ: Обложка готова/.test(module.currentState().carryOver ?? ""));
module.setUp(blank({ threadId: "old", initialized: true, instructionsFingerprint: "A" }), "A", { ...answers, "thread/resume": undefined, "thread/turns/list": undefined });
await module.initializeCodexThread();
check("переписку не прочитать — новый поток всё равно создан", module.currentThreadId() === "started" && !module.currentState().carryOver);

console.log("Обрыв посреди хода:");
module.setUp(
  blank({ threadId: "old", initialized: true, activeTurnId: "t2", lastCompletedTurnId: "t1", instructionsFingerprint: "A" }),
  "A",
  answers,
);
await module.initializeCodexThread();
check("та же роль -> история восстанавливается форком", module.calls.includes("thread/fork"));
check("и указания дописаны снова: вставка прошлого запуска могла остаться за обрезом", injected()?.threadId === "forked");
module.setUp(
  blank({ threadId: "old", initialized: true, activeTurnId: "t2", lastCompletedTurnId: "t1", instructionsFingerprint: "A" }),
  "B",
  answers,
);
await module.initializeCodexThread();
check("новая роль -> тоже форк, указания дописаны", module.calls.includes("thread/fork") && !module.calls.includes("thread/start") && injected()?.threadId === "forked");

console.log("Отпечаток фиксируется на каждом пути получения треда:");
module.setUp(blank({}), "C", answers);
await module.initializeCodexThread();
check("новый thread -> отпечаток в состоянии", module.currentState().instructionsFingerprint === "C");
const startCall = module.calls.find((call) => typeof call === "object" && call.method === "thread/start");
check("новый thread получает инструменты панели через MCP", Boolean(module.calls.find((call) => call?.method === "thread/start")?.params.config["mcp_servers.panel"]));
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

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
