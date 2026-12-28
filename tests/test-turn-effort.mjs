// Ступень рассуждения Codex обязана доезжать до turn/start из настройки, а не
// из литерала в коде — проверка исполнением.
//
// До 19.08.2026 в bridge.mjs стояло `effort: "high"` прямо в параметрах
// turn/start: сменить усилие можно было только правкой моста, а панель показать
// его не могла. Теперь ступень берётся из agent.json → CODEX_TELEGRAM_EFFORT, и
// этот тест держит три вещи: значение действительно уезжает в turn/start
// (codex-bridge/turns.mjs), стартовая проверка настроек (codex-bridge/bridge-config.mjs)
// отвергает мусор, а список допустимых ступеней в мосте и в launch-telegram-agent.ps1
// совпадает РАВЕНСТВОМ (иначе launcher начнёт пускать то, на чём мост упадёт при
// старте, или наоборот).
//
// Модули моста импортируются как есть: ход собирается фабрикой createTurns с
// подставными зависимостями, настройки читает настоящий readBridgeConfig.
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { EFFORT_LADDER, readBridgeConfig } from "../codex-bridge/bridge-config.mjs";
import { createTurns } from "../codex-bridge/turns.mjs";

const here = dirname(fileURLToPath(import.meta.url));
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

// Лестница — из моста, а не переписана сюда: список, продублированный в тесте,
// разъедется с кодом молча.
const ladder = EFFORT_LADDER;

/** Ход общего слота с подставным app-server: что ушло в turn/start. */
function turnsWith(effort, stateDir) {
  let sent = null;
  const state = { activeTurnId: null, queuedInputs: [] };
  // Общий слот моста (codex-bridge/chat-slots.mjs): поток — верхние поля state.
  const slot = { key: "shared", threadId: "thread-test", activeTurn: null, record: state };
  const runtime = {
    stopping: false,
    appServer: { request(method, params) { sent = { method, params }; return Promise.resolve({ turn: { id: "turn-1" } }); } },
  };
  const turns = createTurns({
    effort, approvalPolicy: "never", permissions: null, workspace: "C:/workspace", localModel: null, perChat: false,
    engineCaps: {}, local: {}, restart: {}, runtime, state, stateDir, ownerKey: "",
    slots: { ready: () => true, save: () => Promise.resolve(), active: () => [], unload() {} },
    refreshUsageMirror() {},
    rpc: (method, params) => runtime.appServer.request(method, params),
    turnModel: () => "gpt-test",
    buildSandboxPolicy: () => ({ type: "readOnly" }),
    telegram: () => Promise.resolve(),
    slotNotSaved() {},
  });
  return {
    submit: (...args) => turns.submitToCodex(slot, ...args),
    stopTyping: () => { if (slot.activeTurn?.typingTimer) clearInterval(slot.activeTurn.typingTimer); },
    sent: () => sent,
  };
}

console.log("Ступень уезжает в turn/start из настройки, а не из литерала:");
const origin = mkdtempSync(join(tmpdir(), "turn-effort-"));
for (const candidate of ["ultra", "medium"]) {
  // Отметку хода (turn-origin.mjs) мост пишет в свой stateDir — здесь это временный каталог.
  const turn = turnsWith(candidate, origin);
  await turn.submit("chat-1", 42, [{ type: "text", text: "привет", text_elements: [] }]);
  turn.stopTyping();
  const call = turn.sent();
  check(
    `настроено «${candidate}» — turn/start получил «${call?.params?.effort}»`,
    call?.method === "turn/start" && call?.params?.effort === candidate,
    JSON.stringify(call?.params?.effort ?? null),
  );
}

console.log("");
console.log("Стартовая проверка моста (readBridgeConfig):");
const stateDir = mkdtempSync(join(tmpdir(), "turn-effort-state-"));
async function startWith(effort) {
  Object.assign(process.env, {
    TELEGRAM_BOT_TOKEN: "123456789:test-token-not-real",
    TELEGRAM_ALLOWED_USER_ID: "1001",
    CODEX_TELEGRAM_STATE_DIR: stateDir,
    CODEX_TELEGRAM_WORKSPACE: stateDir,
    CODEX_TELEGRAM_EFFORT: effort,
  });
  try {
    await readBridgeConfig();
    return null;
  } catch (error) {
    return error;
  }
}
for (const step of ladder) {
  const thrown = await startWith(step);
  check(`ступень «${step}» принимается`, thrown === null, thrown?.message ?? "");
}
const rejected = await startWith("superduper");
check("значение вне лестницы отвергается", /Unsupported CODEX_TELEGRAM_EFFORT: superduper/.test(rejected?.message ?? ""), "мост принял бы мусор и упал бы уже на turn/start");
rmSync(stateDir, { recursive: true, force: true });
rmSync(origin, { recursive: true, force: true });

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
