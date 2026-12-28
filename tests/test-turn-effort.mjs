// Ступень рассуждения Codex обязана доезжать до turn/start из настройки, а не
// из литерала в коде — проверка исполнением.
//
// До 19.08.2026 в bridge.mjs стояло `effort: "high"` прямо в параметрах
// turn/start: сменить усилие можно было только правкой моста, а панель показать
// его не могла. Теперь ступень берётся из agent.json → CODEX_TELEGRAM_EFFORT, и
// этот тест держит три вещи: значение действительно уезжает в turn/start,
// стартовая проверка отвергает мусор, а список допустимых ступеней в мосте и в
// launch-telegram-agent.ps1 совпадает РАВЕНСТВОМ (иначе launcher начнёт пускать
// то, на чём мост упадёт при старте, или наоборот).
//
// Функции достаются из bridge.mjs разбором исходника: импортировать модуль
// целиком нельзя — он при загрузке ПОДНИМАЕТ мост. Проверяется код моста, а не
// его копия.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { RPC_HELPERS, UNNUMBERED_TURN_DECL } from "./helpers/bridge-source.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const bridgeSource = await readFile(join(here, "..", "codex-bridge", "bridge.mjs"), "utf8");
const launcherSource = await readFile(join(here, "..", "agents", "codex", "launch-telegram-agent.ps1"), "utf8");

let failed = 0;
let passed = 0;

function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  OK   ${name}`);
    return;
  }
  failed += 1;
  console.log(`  ПРОВАЛ ${name}${detail ? ` — ${detail}` : ""}`);
}

function cut(fromMarker, toMarker) {
  const start = bridgeSource.indexOf(fromMarker);
  const end = bridgeSource.indexOf(toMarker);
  if (start < 0 || end < 0 || end <= start) {
    console.error(`в bridge.mjs не найден блок "${fromMarker}" — тест устарел вместе с мостом`);
    process.exit(1);
  }
  return bridgeSource.slice(start, end);
}

// Лестница выводится из моста, а не переписывается сюда: список, продублированный
// в тесте, разъедется с кодом молча.
const ladderMatch = bridgeSource.match(/const EFFORT_LADDER = (\[[^\]]*\]);/);
if (!ladderMatch) {
  console.error("в bridge.mjs не найден EFFORT_LADDER — тест устарел вместе с мостом");
  process.exit(1);
}
const ladder = JSON.parse(ladderMatch[1]);

const harness = `
let appServer = null;
${UNNUMBERED_TURN_DECL}
${RPC_HELPERS}
let effort = "high";
let sent = null;
const state = { activeTurnId: null };
// Общий слот моста (codex-bridge/chat-slots.mjs): поток — верхние поля state.
const slot = { key: "shared", threadId: "thread-test", activeTurn: null, record: state };
const slots = { save: () => Promise.resolve() };
const workspace = "C:/workspace";
const approvalPolicy = "never";
const permissions = null;
function refreshUsageMirror() {}
const markTurnOrigin = () => {}; // отметка хода не владельца — test-codex-groups.mjs
const PERMISSION_PROFILE_ID = "agentconsole";
const model = "gpt-test";
// Мост агента Codex: модулей локальной модели нет (codex-bridge/local-model.mjs).
const localModel = null, turnModel = () => model;
// Общий режим: ждущих сообщений других чатов нет (submitToCodex зовёт очередь только в «сессии на чат»).
const perChat = false;
const telegramResponseSchema = { type: "object" };
function buildSandboxPolicy() { return { type: "readOnly" }; }
function telegram() { return Promise.resolve(); }
function saveState() { return Promise.resolve(); }
function formatError(error) { return error instanceof Error ? error.message : String(error); }
function setUp(nextEffort) {
  effort = nextEffort;
  slot.activeTurn = null;
  sent = null;
  appServer = {
    request(method, params) {
      sent = { method, params };
      return Promise.resolve({ turn: { id: "turn-1" } });
    },
  };
}
function stopTyping() {
  if (slot.activeTurn?.typingTimer) clearInterval(slot.activeTurn.typingTimer);
}
const submit = (...args) => submitToCodex(slot, ...args);
export { setUp, stopTyping, submit as submitToCodex };
export function sentCall() { return sent; }
export function assertEffort(candidate) {
  const value = candidate;
  if (!EFFORT_LADDER.includes(value)) {
    throw new Error("Unsupported CODEX_TELEGRAM_EFFORT: " + value);
  }
}
`;

const module = await import(
  "data:text/javascript," +
    encodeURIComponent(
      `const EFFORT_LADDER = ${JSON.stringify(ladder)};\n` +
        cut("async function submitToCodex", "function handleCodexNotification") +
        harness,
    )
);

console.log("Ступень уезжает в turn/start из настройки, а не из литерала:");
for (const candidate of ["ultra", "medium"]) {
  module.setUp(candidate);
  await module.submitToCodex("chat-1", 42, [{ type: "text", text: "привет", text_elements: [] }]);
  module.stopTyping();
  const call = module.sentCall();
  check(
    `настроено «${candidate}» — turn/start получил «${call?.params?.effort}»`,
    call?.method === "turn/start" && call?.params?.effort === candidate,
    JSON.stringify(call?.params?.effort ?? null),
  );
}

console.log("");
console.log("Стартовая проверка моста:");
for (const step of ladder) {
  let thrown = null;
  try {
    module.assertEffort(step);
  } catch (error) {
    thrown = error;
  }
  check(`ступень «${step}» принимается`, thrown === null, thrown?.message ?? "");
}
let rejected = null;
try {
  module.assertEffort("superduper");
} catch (error) {
  rejected = error;
}
check("значение вне лестницы отвергается", rejected !== null, "мост принял бы мусор и упал бы уже на turn/start");

console.log("");
console.log("Мост и launcher знают одну и ту же лестницу:");
const launcherMatch = launcherSource.match(/\$effort -notin @\(([^)]*)\)/);
if (!launcherMatch) {
  console.error("в launch-telegram-agent.ps1 не найдена проверка $effort — тест устарел вместе с launcher'ом");
  process.exit(1);
}
const launcherLadder = launcherMatch[1]
  .split(",")
  .map((item) => item.trim().replace(/^'|'$/g, ""))
  .filter(Boolean);
check(
  "списки совпадают равенством",
  launcherLadder.length === ladder.length && launcherLadder.every((step, index) => step === ladder[index]),
  `bridge=${JSON.stringify(ladder)} launcher=${JSON.stringify(launcherLadder)}`,
);

console.log("");
if (failed > 0) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
