// Очередь сообщений Codex: ответ уходит тому, кто спросил, сообщение не теряется и не
// выполняется дважды (находка независимой проверки, 30.11.2026). Модуль очереди и настоящие
// acceptInput (agent-input.mjs), submitToCodex (turns.mjs), обработка turn/completed (turn-events.mjs),
// rpc (app-server-lifecycle.mjs), очередь переходов (bridge-shutdown.mjs) и связка слотов с
// очередью (chat-queue.mjs) — собранные, как в корне bridge.mjs, с подставным app-server.
import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAgentInput } from "../codex-bridge/agent-input.mjs";
import { createAppServerLifecycle } from "../codex-bridge/app-server-lifecycle.mjs";
import { createShutdown } from "../codex-bridge/bridge-shutdown.mjs";
import { createChatQueue } from "../codex-bridge/chat-queue.mjs";
import { SHARED_SLOT, slotKeyOf } from "../codex-bridge/chat-slots.mjs";
import { MAX_QUEUED, createInputQueue, parseItem, parseQueued } from "../codex-bridge/input-queue.mjs";
import { createOwnerErrors } from "../codex-bridge/owner-errors.mjs";
import { createStreamedItems } from "../codex-bridge/streamed-items.mjs";
import { createTurnConsole } from "../codex-bridge/turn-console.mjs";
import { createTurnEvents } from "../codex-bridge/turn-events.mjs";
import { createTurnFinalization } from "../codex-bridge/turn-finalization.mjs";
import { createTurnItems } from "../codex-bridge/turn-items.mjs";
import { tr } from "../codex-bridge/bridge-texts.mjs";
import { TURN_ORIGIN_FILE } from "../codex-bridge/turn-origin.mjs";
import { createTurns } from "../codex-bridge/turns.mjs";

// Настоящий таймер «печатает…» потерянного хода подвесил бы тест вместо провала.
mock.timers.enable({ apis: ["setInterval"] });
// Отметка хода (turn-origin.mjs) пишется в папку состояния — во временную.
const stateDir = mkdtempSync(join(tmpdir(), "codex-input-queue-"));
after(() => { mock.timers.reset(); removeTestDir(stateDir); });

/** finalization — конец хода настоящий (turn-finalization.mjs), иначе — запись, что он начат. */
function bridge({ denied = new Set(), finalization = false } = {}) {
  const t = { calls: [], sent: [], finalized: [], answers: [], disk: null, steer: async () => ({}), denied };
  let turns = 0;
  const state = { queuedInputs: [], startingInput: null, activeTurnId: null, finalizingTurnIds: [], authFailure: null };
  const runtime = {
    stopping: false, stop: new AbortController(), shutdownMode: null, backendChain: Promise.resolve(),
    appServer: { async request(method, params) {
      if (method === "turn/steer") { await t.steer(params); t.calls.push(["steer", params.expectedTurnId, params.input[0].text]); return {}; }
      const id = "turn-" + (++turns);
      t.calls.push(["start", id, params.input[0].text]);
      return { turn: { id } };
    } },
  };
  // Общий режим: «сессию на чат» проверяет test-codex-per-chat.mjs. Без 2FA владелец — допущенный в личке.
  const b = {
    state, runtime, stateDir, workspace: "w", approvalPolicy: "never", model: "m", effort: "low", permissions: null,
    sandbox: "workspace-write", outboxDir: "o", extraWritableRoots: [], networkAccess: false,
    localModel: null, engineCaps: {}, chatRouting: { mode: "shared" }, ownerUserId: "", ownerKey: "", restart: {},
    panelTools: [], OWNER_TOOL_DEFS: [], localAgentId: "", scheduleOwner: "",
    accessGate: { allows: (id) => !t.denied.has(id) },
    busyNotice: { answered() {} },
    saveState: async () => { t.disk = JSON.stringify(state); },
    stateNotSaved: () => {},
    decorateSlot: () => {}, chatStatusSnapshot: () => ({}),
    refreshUsageMirror: () => {}, telegram: async () => ({}),
    sendText: async (chatId, text) => { t.sent.push([chatId, text]); },
    reportTrouble: async (chatId, _replyTo, text) => { t.sent.push([chatId, text]); },
    trackTurnFinalization: (context, turn) => { t.finalized.push([turn.id, context.chatId, context.replyTo]); t.answers.push(context.finalText); },
  };
  // Значения и подставное — из b, модули — настоящие, функции модулей моста — при вызове (как late).
  Object.assign(b, { perChat: false, turnLimit: 1, streamedItemsEver: createStreamedItems(), finalizationTasks: new Set(), chatStatus: null });
  for (const create of [createChatQueue, createAppServerLifecycle, createTurns, createTurnEvents, createTurnItems, createTurnConsole, createAgentInput, createShutdown, createOwnerErrors]) Object.assign(b, create(b));
  if (finalization) Object.assign(b, {
    groupSendVerdict: () => ({ ok: true }), groupSent() {}, sendLongText: b.sendText,
    deliverFiles: async () => ({ sent: 0, skipped: 0, errors: [] }),
  }, createTurnFinalization(b));
  b.slots.ensure(SHARED_SLOT).threadId = "th";
  const quiet = { log: console.log, warn: console.warn, error: console.error };
  const silent = (fn) => async (...args) => {
    for (const name of Object.keys(quiet)) console[name] = () => {};
    try { return await fn(...args); } finally { Object.assign(console, quiet); }
  };
  t.accept = silent((chatId, messageId, text, options) => b.runLifecycleTransition(() => b.acceptInput(chatId, messageId, [{ type: "text", text }], options)));
  t.loginReread = () => b.loginReread();
  t.submitFailed = silent((error) => b.reportSubmitFailure("A", 99, error));
  t.complete = (id) => {
    for (const name of Object.keys(quiet)) console[name] = () => {};
    try { b.handleCodexNotification({ method: "turn/completed", params: { threadId: "th", turn: { id } } }); } finally { Object.assign(console, quiet); }
  };
  t.notify = (method, params) => {
    for (const name of Object.keys(quiet)) console[name] = () => {};
    try { b.handleCodexNotification({ method, params }); } finally { Object.assign(console, quiet); }
  };
  t.settle = silent(async () => { for (let i = 0; i < 20; i++) { await b.runLifecycleTransition(() => {}); await new Promise((r) => setTimeout(r, 0)); } });
  t.state = () => state;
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

test("отметка «ход не владельца» не записалась: чужое сообщение в ход не попадает — ни первое, ни следующее", async () => {
  const t = bridge({ denied: new Set(["чужой"]) });
  const mark = join(stateDir, TURN_ORIGIN_FILE);
  await t.accept("A", 1, "задача владельца");
  mkdirSync(mark); // на месте файла — папка: запись отметки не удаётся
  await assert.rejects(t.accept("A", 2, "первое", { senderId: "чужой" }));
  await assert.rejects(t.accept("A", 3, "второе", { senderId: "чужой" }));
  assert.equal(t.calls.length, 1, "без отметки модель чужого не видит");
  rmSync(mark, { recursive: true });
  await t.accept("A", 4, "третье", { senderId: "чужой" });
  assert.deepEqual(t.calls.at(-1), ["steer", "turn-1", "третье"]);
  assert.ok(existsSync(mark));
  t.complete("turn-1");
  assert.ok(!existsSync(mark), "ход кончился — отметка снята");
  await t.settle();
});

test("метку «нужен вход» ставит разлогин, снимает только принятый сервером вход: завершённый ход или лимит подписки", async () => {
  const LIMIT = "You've hit your usage limit. Try again in 2 hours 13 minutes.";
  const t = bridge({ finalization: true });
  const marked = () => Boolean(t.state().authFailure);
  let turn = 0;
  const finish = async (status, message) => {
    await t.accept("A", ++turn, "сообщение");
    t.notify("turn/completed", { threadId: "th", turn: { id: `turn-${turn}`, status, ...(message ? { error: { message } } : {}) } });
    await t.settle();
  };
  await finish("failed", "Your refresh token was revoked. Please log out and sign in again.");
  assert.ok(marked(), "разлогин узнан");
  await finish("interrupted");
  assert.ok(marked(), "прерванный ход о входе ничего не говорит");
  await finish("failed", "stream disconnected before completion");
  assert.ok(marked(), "сбой сети — тоже");
  await t.submitFailed(Object.assign(new Error("app-server не ответил"), { appServerKind: "timeout" }));
  assert.ok(marked(), "и сбой app-server");
  assert.equal(JSON.parse(t.disk).authFailure.message.includes("revoked"), true, "метка — на диске, причина прежняя");

  // Человек вошёл заново и пишет агенту: метка мешать ходу не должна и снимается его итогом.
  await finish("completed");
  assert.ok(!marked() && JSON.parse(t.disk).authFailure === null, "ход прошёл");
  await finish("failed", "401 Unauthorized");
  assert.ok(marked());
  await finish("failed", LIMIT);
  assert.ok(!marked() && t.state().usageLimit, "вход принят, упёрся в лимит: агент — «лимит», а не «нужен вход»");
  assert.equal(JSON.parse(t.disk).authFailure, null);
  await t.submitFailed(new Error("401 Unauthorized"));
  assert.ok(marked());
  await t.submitFailed(new Error(LIMIT));
  assert.ok(!marked() && JSON.parse(t.disk).authFailure === null, "лимит на передаче сообщения — то же");
});

test("вошли в другой аккаунт ChatGPT: агент просит перезапуск, а не вход; метку снимает новый app-server, обычный разлогин — нет", async () => {
  const OTHER = "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.";
  const REVOKED = "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.";
  const t = bridge({ finalization: true });
  await t.submitFailed(new Error(OTHER));
  assert.equal(t.state().authFailure?.restart, true);
  assert.equal(JSON.parse(t.disk).authFailure.restart, true, "метка — на диске");
  assert.ok(t.sent.at(-1)[1].includes(tr("codex.login.restart")), t.sent.at(-1)[1]);
  assert.match(tr("codex.login.restart"), /\/restart/);
  assert.equal(t.loginReread(), true);
  assert.equal(t.state().authFailure, null, "новый app-server прочитал вход заново");

  await t.submitFailed(new Error(REVOKED));
  assert.ok(t.state().authFailure && !t.state().authFailure.restart);
  assert.ok(t.sent.at(-1)[1].includes(tr("codex.login.telegram")), "перезапуск не советуем: он не поможет");
  assert.equal(t.loginReread(), false);
  assert.ok(t.state().authFailure, "отозванный вход перезапуск не чинит");
  // Причина сменилась — метка называет последнюю.
  await t.submitFailed(new Error(OTHER));
  assert.equal(t.state().authFailure.restart, true);
});

/** Запись вызова, который создал помощника (схема протокола Codex, ThreadItem). */
const SPAWNED = ["item/completed", { threadId: "th", turnId: "turn-1", item: { id: "c", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", senderThreadId: "th", receiverThreadIds: ["helper"] } }];

test("помощник агента: его ответ и конец хода — не ответ агента; пока он работает, агент занят", async () => {
  const t = bridge();
  await t.accept("A", 1, "задача");
  // Ход помощника начинается раньше, чем готова запись вызова, который его создал.
  t.notify("turn/started", { threadId: "helper", turn: { id: "h-1" } });
  const words = { threadId: "helper", turnId: "h-1", item: { id: "i", type: "agentMessage", phase: "commentary", text: "слова помощника" } };
  t.notify("item/completed", words);
  t.notify(...SPAWNED);
  assert.equal(JSON.parse(t.disk).helpersActive, true);
  t.notify("item/completed", words);
  assert.deepEqual(t.sent, [], "в чат слова помощника не уходят");
  t.complete("turn-1");
  await t.settle();
  assert.equal(t.state().helpersActive, true, "ход агента кончился, помощник работает");
  t.notify("turn/completed", { threadId: "helper", turn: { id: "h-1", status: "completed" } });
  assert.equal(t.state().helpersActive, false);
  assert.deepEqual(t.finalized, [["turn-1", "A", 1]]);
});

test("помощник пишет агенту (send_message): ответ агента и конец его хода доставлены, в каком бы порядке вести ни пришли", async () => {
  const turn = ["turn/started", { threadId: "helper", turn: { id: "h-1" } }];
  const wrote = ["item/completed", { threadId: "helper", turnId: "h-1", item: { id: "s", type: "subAgentActivity", kind: "interacted", agentThreadId: "th", agentPath: "/root" } }];
  for (const order of [[SPAWNED, turn, wrote], [turn, SPAWNED, wrote], [turn, wrote, SPAWNED]]) {
    const t = bridge();
    await t.accept("A", 1, "задача");
    for (const [method, params] of order) t.notify(method, params);
    t.notify("item/completed", { threadId: "th", turnId: "turn-1", item: { id: "m", type: "agentMessage", phase: "final_answer", text: "ответ агента" } });
    t.complete("turn-1");
    await t.settle();
    assert.deepEqual([t.finalized, t.answers], [[["turn-1", "A", 1]], ["ответ агента"]]);
    assert.equal(t.state().helpersActive, true, "помощник ещё работает");
    await t.accept("A", 2, "ещё");
    assert.deepEqual(t.calls.at(-1), ["start", "turn-2", "ещё"], "следующее сообщение — новым ходом");
  }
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
  const good = { id: "1", chatId: "A", chatType: "private", senderId: "A", messageId: 1, input: [], scheduled: false };
  assert.deepEqual(parseQueued([good, null, 5, {}, { ...good, chatId: 7 }, { ...good, input: "x" }]), [good]);
  // Записи прежних версий — без вида чата и отправителя: тогда мост слушал только личку, и
  // отправитель — сам чат.
  const { chatType, senderId, ...legacy } = good;
  assert.deepEqual(parseQueued([legacy, { ...good, chatType: "channel" }]), [good, good]);
  // Группа: отправитель свой, по нему проверяется доступ; без него запись не годится.
  assert.deepEqual([parseItem({ ...good, chatId: "-100", chatType: "supergroup", senderId: "7" }).chatType, parseItem({ ...good, chatId: "-100", chatType: "supergroup", senderId: "7" }).senderId], ["supergroup", "7"]);
  assert.equal(parseItem({ ...legacy, chatId: "-100", chatType: "supergroup" }), null, "запись группы без отправителя");
  assert.deepEqual([parseQueued(undefined), parseQueued("x"), parseItem(undefined)], [[], [], null]);
});

// --- слоты чатов (codex-bridge/chat-slots.mjs) -------------------------------------------

function slotted({ cap = Infinity } = {}) {
  const u = { state: { queuedInputs: [], startingInput: null }, active: new Map(), ran: [] };
  u.queue = createInputQueue({
    getState: () => u.state, save: async () => {},
    slotOf: (item) => slotKeyOf({ id: item.chatId, type: item.chatType }, { perChat: true }),
    activeChat: (key) => u.active.get(key) ?? null,
    canStart: () => u.active.size < cap,
    allowed: () => true,
    run: async (item) => { u.ran.push(item.messageId); u.active.set(slotKeyOf({ id: item.chatId, type: item.chatType }, { perChat: true }), item.chatId); },
    report: async () => {},
  });
  u.add = (messageId, chatId, chatType = "private") => u.queue.add({ chatId, chatType, messageId, input: [] });
  return u;
}

test("слоты: занятый слот ждёт, свободный — нет; порядок внутри слота сохраняется", async () => {
  const u = slotted();
  u.active.set("dm-1", "1");
  assert.equal(u.queue.mustWait("1", "dm-1"), false, "свой чат в своём слоте — добавить в ход");
  assert.equal(u.queue.mustWait("2", "dm-2"), false, "другой слот свободен");
  await u.add(10, "-100", "supergroup");
  assert.equal(u.queue.mustWait("-100", "grp-100"), true, "за ждущим своего слота");
  // В слоте dm-1 идёт ход чата 1 — сообщение чата 1 из очереди уходит в него (как в общем режиме).
  await u.add(11, "1");
  await u.add(12, "2");
  await u.queue.drain();
  assert.deepEqual(u.ran, [10, 11, 12]);
});

test("слоты: предел одновременных ходов держит новые слоты, а не ход своего", async () => {
  const u = slotted({ cap: 1 });
  u.active.set("dm-1", "1");
  assert.equal(u.queue.mustWait("2", "dm-2"), true, "предел — ждать");
  assert.equal(u.queue.mustWait("1", "dm-1"), false, "в идущий ход своего слота — можно");
  await u.add(1, "2");
  await u.add(2, "1");
  await u.queue.drain();
  assert.deepEqual(u.ran, [2], "чужой слот ждёт, свой — прошёл мимо него");
  assert.deepEqual(u.state.queuedInputs.map((i) => i.messageId), [1]);
  u.active.clear();
  await u.queue.drain();
  assert.deepEqual(u.ran, [2, 1]);
});

test("общий режим: один слот на все чаты — очередь прежняя", async () => {
  const u = { state: { queuedInputs: [], startingInput: null }, ran: [] };
  let active = "A";
  const queue = createInputQueue({ getState: () => u.state, save: async () => {}, activeChat: (key) => (key === SHARED_SLOT ? active : null), allowed: () => true, run: async (item) => { u.ran.push(item.messageId); }, report: async () => {} });
  await queue.add({ chatId: "B", messageId: 1, input: [] });
  await queue.add({ chatId: "A", messageId: 2, input: [] });
  assert.equal(queue.mustWait("A"), true, "за ждущим сообщением ждут и следующие");
  await queue.drain();
  assert.deepEqual(u.ran, [], "первым ждёт B — за ним и A");
  active = null;
  await queue.drain();
  assert.deepEqual(u.ran, [1, 2]);
});
