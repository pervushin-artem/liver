// Очередь сообщений Codex: ответ уходит тому, кто спросил, сообщение не теряется и не
// выполняется дважды (находка независимой проверки, 30.11.2026). Модуль очереди и
// настоящие acceptInput, submitToCodex и обработка turn/completed из bridge.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { MAX_QUEUED, createInputQueue, parseItem, parseQueued } from "../codex-bridge/input-queue.mjs";

const source = readFileSync(new URL("../codex-bridge/bridge.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n");
function cut(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `${from} … ${to}`);
  return source.slice(start, end);
}

function bridge({ denied = new Set() } = {}) {
  const t = { calls: [], sent: [], finalized: [], disk: null, steer: async () => ({}), denied };
  const queueUrl = { createInputQueue };
  const completed = cut('if (method === "turn/completed") {', 'if (method === "warning")');
  const code = `
    let state = { queuedInputs: [], startingInput: null, activeTurnId: null, finalizingTurnIds: [], authFailure: null };
    let activeTurn = null, stopping = false, shutdownMode = null, chain = Promise.resolve(), turns = 0;
    const threadId = "th", workspace = "w", approvalPolicy = "never", model = "m", effort = "low", permissions = null;
    const localModel = null, turnModel = () => model; // мост агента Codex
    const PERMISSION_PROFILE_ID = "", telegramResponseSchema = {};
    const buildSandboxPolicy = () => ({}), refreshUsageMirror = () => {}, endConsoleStream = () => {};
    const telegram = async () => ({}), formatError = (e) => e.message, errorForOwner = (e) => "ошибка: " + e.message, noteAuthFailure = () => false;
    const accessGate = { allows: (id) => !t.denied.has(id) };
    const tr = (key) => key; // словарь проверяет test-codex-texts.mjs
    const say = tr; // пометку панели проверяет test-service-text.mjs
    const console = { log() {}, warn() {}, error() {} };
    // Настоящий таймер «печатает…» потерянного хода подвесил бы тест вместо провала.
    const setInterval = () => 0, clearInterval = () => {};
    async function saveState() { t.disk = JSON.stringify(state); }
    async function sendText(chatId, text) { t.sent.push([chatId, text]); }
    const trackTurnFinalization = (context, turn) => t.finalized.push([turn.id, context.chatId, context.replyTo]);
    function runLifecycleTransition(task) { const run = chain.catch(() => {}).then(task); chain = run.catch(() => {}); return run; }
    const appServer = { async request(method, params) {
      if (method === "turn/steer") { await t.steer(params); t.calls.push(["steer", params.expectedTurnId, params.input[0].text]); return {}; }
      const id = "turn-" + (++turns);
      t.calls.push(["start", id, params.input[0].text]);
      return { turn: { id } };
    } };
    ${cut("const inputQueue = createInputQueue({", "async function main() {")}
    ${cut("async function reportSubmitFailure", "function handleCodexNotification")}
    function notify(method, params) { ${completed} }
    t.accept = (chatId, messageId, text, options) => runLifecycleTransition(() => acceptInput(chatId, messageId, [{ type: "text", text }], options));
    t.complete = (id) => notify("turn/completed", { turn: { id } });
    t.settle = async () => { for (let i = 0; i < 20; i++) { await chain; await new Promise((r) => setTimeout(r, 0)); } };
    t.state = () => state;
  `;
  new Function("t", "createInputQueue", code)(t, queueUrl.createInputQueue);
  return t;
}

test("сообщение из другого чата ждёт своего хода, и каждый ответ уходит своему отправителю", async () => {
  const t = bridge();
  await t.accept("A", 1, "задача А");
  await t.accept("B", 2, "вопрос Б");
  await t.accept("A", 3, "уточнение А");
  await t.accept("B", 4, "ещё от Б");
  assert.deepEqual(t.calls, [["start", "turn-1", "задача А"], ["steer", "turn-1", "уточнение А"]]);
  assert.deepEqual(JSON.parse(t.disk).queuedInputs.map((i) => [i.chatId, i.messageId]), [["B", 2], ["B", 4]], "ждущее — на диске");
  assert.ok(t.sent.every(([chatId]) => chatId === "B") && t.sent.length === 2, "человек знает, что сообщение принято");
  t.complete("turn-1");
  await t.settle();
  t.complete("turn-2");
  await t.settle();
  assert.deepEqual(t.calls.slice(2), [["start", "turn-2", "вопрос Б"], ["steer", "turn-2", "ещё от Б"]]);
  assert.deepEqual(t.finalized, [["turn-1", "A", 3], ["turn-2", "B", 4]]);
  assert.deepEqual([t.state().queuedInputs, t.state().startingInput], [[], null]);
});

test("порядок одного чата сохраняется; таймер ждёт чужого хода и отчитывается владельцу", async () => {
  const t = bridge();
  await t.accept("B", 1, "задача Б");
  await t.accept("OWNER", "schedule-cron-x", "таймер", { scheduled: true });
  await t.accept("OWNER", 2, "владелец");
  assert.deepEqual(t.sent.map(([chatId]) => chatId), ["OWNER"], "о таймере не пишем, о сообщении — да");
  t.complete("turn-1");
  await t.settle();
  assert.deepEqual(t.calls.slice(1), [["start", "turn-2", "таймер"], ["steer", "turn-2", "владелец"]]);
});

test("ход закончился во время передачи уточнения: сообщение принято, ошибки нет", async () => {
  const t = bridge();
  await t.accept("A", 1, "задача");
  t.steer = async () => { t.complete("turn-1"); };
  await t.accept("A", 2, "уточнение");
  await t.settle();
  assert.deepEqual(t.sent, []);
  assert.equal(t.calls.filter(([, , text]) => text === "уточнение").length, 1);
});

test("Codex ответил «ход уже завершён» раньше turn/completed: готовый ответ уходит, уточнение — следующим ходом", async () => {
  const t = bridge();
  await t.accept("A", 1, "задача");
  t.steer = async () => { throw new Error("no active turn to steer"); };
  await t.accept("A", 2, "уточнение");
  await t.settle();
  assert.deepEqual(t.calls, [["start", "turn-1", "задача"]]);
  assert.equal(t.state().queuedInputs.length, 1);
  t.complete("turn-1");
  await t.settle();
  assert.deepEqual(t.finalized, [["turn-1", "A", 1]], "ответ первого хода не потерян");
  assert.deepEqual(t.calls[1], ["start", "turn-2", "уточнение"]);
  assert.deepEqual(t.sent, []);
});

test("доступ отозвали, пока сообщение ждало, — оно не выполняется; остальные выполняются", async () => {
  const t = bridge();
  await t.accept("A", 1, "задача");
  await t.accept("B", 2, "от Б");
  await t.accept("C", 3, "от В");
  t.denied.add("B");
  const before = t.sent.length;
  t.complete("turn-1");
  await t.settle();
  assert.deepEqual(t.calls.slice(1), [["start", "turn-2", "от В"]]);
  assert.equal(t.sent.length, before, "отозванному ничего не пишем");
});

// --- модуль отдельно ------------------------------------------------------------------

function unit({ run = async () => true } = {}) {
  const u = { state: { queuedInputs: [], startingInput: null }, ran: [], reports: [], failSaves: 0, saved: [], active: null };
  u.queue = createInputQueue({
    getState: () => u.state,
    save: async () => { if (u.failSaves > 0) { u.failSaves--; throw new Error("диск"); } u.saved.push(JSON.stringify(u.state)); },
    activeChat: () => u.active, allowed: () => true,
    run: async (item) => { u.ran.push(item.messageId); return run(item, u); },
    report: async (item, error) => { u.reports.push([item.messageId, error.message]); },
  });
  u.add = (messageId, chatId = "A") => u.queue.add({ chatId, messageId, input: [] });
  return u;
}

test("запуск — только после записи на диск; сбой записи ничего не запускает и не теряет", async () => {
  const u = unit({ run: async (item, self) => {
    const disk = JSON.parse(self.saved.at(-1));
    assert.equal(disk.startingInput.messageId, item.messageId);
    assert.ok(!disk.queuedInputs.some((other) => other.messageId === item.messageId), "после падения не повторится");
  } });
  u.failSaves = 1;
  await assert.rejects(u.add(1), /диск/);
  assert.deepEqual(u.state.queuedInputs, [], "непринятое в очереди не остаётся");
  await u.add(1);
  await u.add(2);
  u.failSaves = 1;
  await assert.rejects(u.queue.drain(), /диск/);
  assert.deepEqual([u.ran, u.state.queuedInputs.map((i) => i.messageId), u.state.startingInput], [[], [1, 2], null]);
  await u.queue.drain();
  assert.deepEqual([u.ran, u.state.queuedInputs, u.state.startingInput], [[1, 2], [], null]);
});

test("ошибка одного сообщения не держит остальные, «подождать» возвращает его первым", async () => {
  const failing = unit({ run: async (item) => { if (item.messageId === 1) throw new Error("сбой"); } });
  await failing.add(1);
  await failing.add(2);
  await failing.queue.drain();
  assert.deepEqual([failing.ran, failing.reports], [[1, 2], [[1, "сбой"]]]);
  const waiting = unit({ run: async () => false });
  await waiting.add(1);
  await waiting.add(2);
  await waiting.queue.drain();
  assert.deepEqual([waiting.ran, waiting.state.queuedInputs.map((i) => i.messageId), waiting.state.startingInput], [[1], [1, 2], null]);
});

test("падение во время запуска: человек узнаёт, повтора нет; не дошло — сообщим в следующий раз", async () => {
  const u = unit();
  u.state.startingInput = { id: "x", chatId: "B", messageId: 7, input: [], scheduled: false };
  await assert.rejects(u.queue.reportInterrupted(async () => { throw new Error("сеть"); }), /сеть/);
  assert.equal(u.state.startingInput.messageId, 7);
  const told = [];
  await u.queue.reportInterrupted(async (item, text) => told.push([item.chatId, text]));
  assert.equal(told[0][0], "B");
  assert.deepEqual([u.state.startingInput, u.ran], [null, []]);
});

test("очередь ограничена, а повреждённые записи из файла отбрасываются", async () => {
  const u = unit();
  for (let i = 0; i < MAX_QUEUED; i++) await u.add(i);
  await assert.rejects(u.add("лишнее"), /очередь агента заполнена/);
  const good = { id: "1", chatId: "A", messageId: 1, input: [], scheduled: false };
  assert.deepEqual(parseQueued([good, null, 5, {}, { ...good, chatId: 7 }, { ...good, input: "x" }]), [good]);
  assert.deepEqual([parseQueued(undefined), parseQueued("x"), parseItem(undefined)], [[], [], null]);
});
