// Помощники агента Codex (codex-bridge/helper-threads.mjs): чей это поток, работает ли он, когда о нём
// говорят мосту, и что зависший, брошенный и погибший с app-server агента не держат. Как это видит
// мост целиком — tests/test-codex-input-queue.mjs и tests/test-codex-per-chat.mjs.
import "./fixtures/clean-agent-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import { createHelperThreads } from "../codex-bridge/helper-threads.mjs";
import { HELPER_QUIET_MS } from "../console-core/session-helpers.mjs";

/** Поток агента — main. Записи хода — как в схеме протокола Codex (app-server-protocol, v2/item.rs, ThreadItem). */
function world() {
  const w = { now: 1_000_000, changes: 0, timer: null, own: new Set(["main"]) };
  w.threads = createHelperThreads({ isOwn: (id) => w.own.has(id), now: () => w.now, onChange: () => { w.changes++; }, every: (fn) => { w.timer = fn; return { unref() {} }; }, clear: () => { w.timer = null; } });
  w.note = (method, params) => w.threads.note({ method, params });
  w.item = (threadId, item, event = "completed") => w.note(`item/${event}`, { threadId, turnId: `${threadId}-1`, item: { id: "i", ...item } });
  w.call = (threadId, tool, receiverThreadIds, event) => w.item(threadId, { type: "collabAgentToolCall", tool, status: event === "started" ? "inProgress" : "completed", senderThreadId: threadId, receiverThreadIds, agentsStates: {} }, event);
  w.activity = (threadId, kind, agentThreadId) => w.item(threadId, { type: "subAgentActivity", kind, agentThreadId, agentPath: "/root/x" });
  w.born = (id, parent) => w.activity(parent, "started", id);
  w.turn = (threadId, event = "started") => w.note(`turn/${event}`, { threadId, turn: { id: `${threadId}-1` } });
  return w;
}

test("помощник работает от начала до конца своего хода; помощник помощника — тоже агента; чужой поток — нет", () => {
  const w = world();
  assert.deepEqual([w.turn("main"), w.threads.any()], [false, false], "сам агент — не помощник");
  assert.equal(w.born("a", "main"), false, "запись о вызове — из хода агента");
  assert.equal(w.threads.working("main"), false, "хода ещё нет");
  assert.equal(w.turn("a"), true);
  w.born("b", "a");
  w.turn("b");
  w.turn("a", "completed");
  assert.deepEqual([w.threads.working("main"), w.threads.working("other"), w.threads.working(null)], [true, false, false]);
  w.turn("b", "completed");
  assert.deepEqual([w.threads.any(), w.changes, w.timer], [false, 4, null], "весть — только о начале и конце; часы остановлены");
});

test("номер помощника известен только в конце вызова, а ход его уже идёт: он засчитан, слова его — не агента", () => {
  const w = world();
  assert.equal(w.call("main", "spawnAgent", [], "started"), false);
  assert.equal(w.turn("a"), true, "ход неизвестного потока — не ход агента");
  assert.equal(w.item("a", { type: "agentMessage", text: "слова" }), true);
  assert.deepEqual([w.threads.any(), w.changes], [false, 0], "чей он, ещё неизвестно");
  w.call("main", "spawnAgent", ["a"]);
  assert.deepEqual([w.threads.working("main"), w.changes], [true, 1]);
  w.turn("a", "completed");
  assert.deepEqual([w.threads.any(), w.changes], [false, 2]);
});

test("ход неизвестного потока кончился раньше, чем нашлась связь: помощник не работает", () => {
  const w = world();
  w.turn("a");
  assert.equal(w.turn("a", "completed"), true);
  w.call("main", "spawnAgent", ["a"]);
  assert.deepEqual([w.threads.any(), w.changes], [false, 0]);
});

test("помощник, созданный до перезапуска app-server: его выдаёт обращение самого агента", () => {
  const ways = [
    (w) => w.call("main", "resumeAgent", ["a"]), (w) => w.call("main", "followupTask", ["a"]),
    (w) => w.activity("main", "interacted", "a"),
  ];
  for (const way of ways) {
    const w = world();
    way(w);
    w.turn("a");
    assert.equal(w.threads.working("main"), true);
  }
});

test("помощник пишет агенту: получатель — поток агента, помощником он от этого не становится", () => {
  const w = world();
  w.own.clear(); // поток агента мосту ещё не известен
  w.born("a", "main");
  w.turn("a");
  for (const kind of ["interacted", "interrupted", "completed"]) w.activity("a", kind, "main");
  for (const tool of ["sendInput", "sendMessage", "resumeAgent", "wait", "closeAgent"]) w.call("a", tool, ["main"]);
  w.own.add("main");
  assert.deepEqual([w.turn("main"), w.turn("main", "completed"), w.threads.working("main")], [false, false, true]);
});

test("поток чата — не помощник, что бы о нём ни пришло: и когда мост знает его заранее, и когда узнал позже связи", () => {
  const known = world();
  known.born("a", "main");
  known.born("main", "a");
  assert.equal(known.turn("main"), false);

  const late = world();
  late.own.clear();
  late.born("main", "other");
  assert.equal(late.turn("main"), true, "чей поток, ещё неизвестно");
  late.born("a", "main");
  late.turn("a");
  late.own.add("main");
  assert.equal(late.threads.working("main"), true, "работает его помощник");
  assert.equal(late.turn("main", "completed"), false, "конец хода — агента");
  assert.deepEqual([late.turn("a", "completed"), late.threads.any()], [true, false], "свой поток в работающих помощниках не остался");
});

test("связи по кругу не бывает: звавший не становится помощником своего помощника", () => {
  const w = world();
  w.born("a", "main");
  w.born("b", "a");
  w.born("main", "b");
  w.born("main", "main");
  w.born("a", "b");
  w.turn("b");
  assert.equal(w.threads.working("main"), true);
});

test("молчит дольше срока — не держит; пишет — держит; app-server завершился — помощников нет", () => {
  const w = world();
  w.born("a", "main");
  w.turn("a");
  w.now += HELPER_QUIET_MS - 1;
  w.item("a", { type: "commandExecution" }, "started");
  w.now += HELPER_QUIET_MS - 1;
  w.timer();
  assert.equal(w.threads.working("main"), true);
  w.now += 1;
  w.timer();
  assert.deepEqual([w.threads.working("main"), w.changes, w.timer], [false, 2, null], "завис: сказано и без события");
  w.turn("a");
  w.turn("stranger");
  w.threads.clear();
  w.call("main", "spawnAgent", ["stranger"]);
  assert.deepEqual([w.threads.any(), w.timer], [false, null]);
});
