// Новый поток Codex не теряет разговор (codex-bridge/thread-carryover.mjs): после правки
// инструкций или инструментов, а также когда прежний поток не продолжить, мост читает конец
// прежней переписки у app-server и отдаёт агенту с первым сообщением нового потока.
// Команда /new — явная просьба забыть: её это не касается.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { parseBridgeState } from "../codex-bridge/bridge-state.mjs";
import { createCodexThreads } from "../codex-bridge/codex-threads.mjs";
import { createTurns } from "../codex-bridge/turns.mjs";
import { CARRYOVER_LIMITS, carryOverText, dialogueFromTurns, readPreviousDialogue } from "../codex-bridge/thread-carryover.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const user = (text) => ({ type: "userMessage", id: "u", content: [{ type: "text", text }] });
const agent = (text) => ({ type: "agentMessage", id: "a", text });
const turns = [
  { id: "t1", items: [user("Сделай обложку 1"), { type: "reasoning", id: "r" }, agent(JSON.stringify({ message: "Готово", files: ["C:/w/cover-1.png"] }))] },
  { id: "t2", items: [user("Теперь вторую"), { type: "commandExecution", id: "c" }, agent("Делаю"), agent(JSON.stringify({ message: "Вторая готова", files: [] }))] },
];

test("переписка из ходов: сообщения и ответы по порядку, ответ моста — текстом с файлами, служебное — мимо", () => {
  assert.deepEqual(dialogueFromTurns(turns), [
    { role: "user", text: "Сделай обложку 1" },
    { role: "agent", text: "Готово\n[файл] C:/w/cover-1.png" },
    { role: "user", text: "Теперь вторую" },
    { role: "agent", text: "Делаю" },
    { role: "agent", text: "Вторая готова" },
  ]);
});

test("чтение прежнего потока: постранично (новые первыми → по порядку), запасной путь thread/read, ошибка — пусто", async () => {
  const quiet = { warn() {} };
  const calls = [];
  const paged = await readPreviousDialogue(async (method, params) => {
    calls.push([method, params]);
    return { data: [...turns].reverse() };
  }, "old-thread", { log: quiet });
  assert.equal(paged[0].text, "Сделай обложку 1");
  assert.deepEqual(calls[0], ["thread/turns/list", { threadId: "old-thread", limit: CARRYOVER_LIMITS.turns, itemsView: "full", sortDirection: "desc" }]);

  const fallback = await readPreviousDialogue(async (method) => {
    if (method === "thread/turns/list") throw new Error("unknown method");
    return { thread: { turns } };
  }, "old-thread", { log: quiet });
  assert.equal(fallback.length, 5);

  assert.deepEqual(await readPreviousDialogue(async () => { throw new Error("нет rollout"); }, "old-thread", { log: quiet }), []);
  assert.deepEqual(await readPreviousDialogue(async () => ({}), null, { log: quiet }), []);
});

test("текст для агента: причина, конец переписки в пределах размера, длинная реплика обрезана, пусто — null", () => {
  const text = carryOverText(dialogueFromTurns(turns));
  assert.match(text, /^\[Панель агентов\] Прежний поток разговора продолжить не удалось/);
  assert.match(text, /Сообщение: Сделай обложку 1[^]*Твой ответ: Вторая готова[^]*\[Конец прежней переписки/);
  assert.equal(carryOverText([]), null);

  const limits = { turns: 40, maxChars: 300, maxEntryChars: 50 };
  const many = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "agent" : "user", text: `реплика ${i} ${"х".repeat(80)}` }));
  const cut = carryOverText(many, { limits });
  assert.match(cut, /реплика 29/, "последняя реплика на месте");
  assert.doesNotMatch(cut, /реплика 0 /, "начало не влезло");
  assert.match(cut, /не поместил/);
  assert.ok(!cut.includes("х".repeat(60)), "реплика обрезана до maxEntryChars");
});

test("мост: перенос при потере потока, перед первым сообщением нового потока; /new — без переноса", async () => {
  // Поток — у слота чата (codex-bridge/chat-slots.mjs): у общего слота record — сам state.json.
  // codex-threads.mjs исполнением: оборванный ход без ветки и неудачное продолжение — новый
  // поток с переносом переписки прежнего.
  const open = async (record, { resumeFails = false } = {}) => {
    const calls = [];
    const request = async (method, params) => {
      calls.push(method);
      if (method === "thread/resume" && resumeFails) throw new Error("поток не найден");
      if (method === "thread/start") return { thread: { id: "new-thread" } };
      if (method === "thread/turns/list") return { data: [...turns].reverse() };
      return {};
    };
    const slot = { key: "shared", threadId: null, record, profile: null, limited: null };
    const threads = createCodexThreads({
      state: { retiredThreadIds: [] }, slots: { save: async () => {} }, runtime: { panelServer: { config: {} } },
      workspace: "C:/w", approvalPolicy: "never", permissions: null, sandbox: "workspace-write",
      developerInstructions: "роль", instructionsFingerprint: "fp", chatStatus: null,
      turnModel: () => "gpt-test", rpc: request,
    });
    await threads.initializeCodexThread(slot, request);
    return { slot, calls };
  };
  const cut = await open({ threadId: "old", activeTurnId: "t3", lastCompletedTurnId: null, carryOver: null });
  assert.deepEqual(cut.calls, ["thread/start", "thread/turns/list"], "оборванный ход без целого — новый поток, переписка прежнего");
  assert.equal(cut.slot.record.previousThreadId, "old");
  assert.match(cut.slot.record.carryOver ?? "", /Вторая готова/);
  const lost = await open({ threadId: "old", activeTurnId: null, lastCompletedTurnId: "t2", carryOver: null }, { resumeFails: true });
  assert.deepEqual(lost.calls, ["thread/resume", "thread/start", "thread/turns/list"], "не продолжился — новый поток с переносом");
  assert.match(lost.slot.record.carryOver ?? "", /Сделай обложку 1/);

  // turns.mjs исполнением: перенос — перед первым сообщением, один раз.
  const sent = [];
  const record = { carryOver: "ПЕРЕНОС", activeTurnId: null };
  const slot = { key: "shared", threadId: "new-thread", activeTurn: null, record };
  const runtime = { stopping: false, appServer: {} };
  const dir = mkdtempSync(join(tmpdir(), "carryover-"));
  const turnsApi = createTurns({
    effort: "high", approvalPolicy: "never", permissions: null, workspace: "C:/w", localModel: null, perChat: false,
    engineCaps: {}, local: {}, restart: {}, runtime, state: { queuedInputs: [] }, stateDir: dir, ownerKey: "",
    slots: { ready: () => true, save: async () => {}, active: () => [], unload() {} },
    refreshUsageMirror() {}, turnModel: () => "gpt-test", buildSandboxPolicy: () => ({ type: "readOnly" }),
    telegram: async () => {}, slotNotSaved() {},
    rpc: async (method, params) => { sent.push(params); return { turn: { id: `turn-${sent.length}` } }; },
  });
  await turnsApi.submitToCodex(slot, "chat", 1, [{ type: "text", text: "привет" }]);
  clearInterval(slot.activeTurn?.typingTimer);
  assert.equal(sent[0].input[0].text, "ПЕРЕНОС", "перенос — первым входом");
  assert.equal(sent[0].input[1].text, "привет");
  assert.equal(record.carryOver, null, "ушёл — снят");
  removeTestDir(dir);

  // /new (telegram-dispatch.mjs) начинает поток с чистого листа: перенос снят до нового потока.
  const dispatch = readFileSync(join(root, "codex-bridge", "telegram-dispatch.mjs"), "utf8").replaceAll("\r\n", "\n");
  const newCommand = dispatch.slice(dispatch.indexOf('matchesCommand(text, "/new")'), dispatch.indexOf("await initializeCodexThread(slot);", dispatch.indexOf('matchesCommand(text, "/new")')));
  assert.match(newCommand, /slot\.record\.threadId = null;[^]*slot\.record\.carryOver = null;/);
  // Перенос переживает перезапуск моста (bridge-state.mjs).
  assert.equal(parseBridgeState({ carryOver: "текст" }).carryOver, "текст", "переживает перезапуск моста");
  assert.equal(parseBridgeState({ carryOver: 5 }).carryOver, null);
});
