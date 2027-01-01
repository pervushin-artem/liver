// Помощники агента Codex (codex-bridge/helper-threads.mjs): чей это поток, работает ли он, когда о нём
// говорят мосту, и что зависший, брошенный и погибший с app-server агента не держат. Как это видит
// мост целиком — tests/test-codex-input-queue.mjs и tests/test-codex-per-chat.mjs.
import "./fixtures/clean-agent-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import { createHelperThreads } from "../codex-bridge/helper-threads.mjs";
import { HELPER_QUIET_MS } from "../console-core/session-helpers.mjs";

function world() {
  const w = { now: 1_000_000, changes: 0, timer: null, own: new Set() };
  w.threads = createHelperThreads({ isOwn: (id) => w.own.has(id), now: () => w.now, onChange: () => { w.changes++; }, every: (fn) => { w.timer = fn; return { unref() {} }; }, clear: () => { w.timer = null; } });
  w.note = (method, params) => w.threads.note({ method, params });
  w.born = (id, parentThreadId) => w.note("thread/started", { thread: { id, parentThreadId } });
  w.turn = (threadId, event = "started") => w.note(`turn/${event}`, { threadId, turn: { id: `${threadId}-1` } });
  return w;
}

test("помощник работает от начала до конца своего хода; помощник помощника — тоже агента; чужой поток — нет", () => {
  const w = world();
  assert.deepEqual([w.born("main"), w.turn("main"), w.threads.any()], [false, false, false], "сам агент — не помощник");
  assert.equal(w.born("a", "main"), true);
  assert.equal(w.threads.working("main"), false, "хода ещё нет");
  w.turn("a");
  w.born("b", "a");
  w.turn("b");
  w.turn("a", "completed");
  assert.deepEqual([w.threads.working("main"), w.threads.working("other"), w.threads.working(null)], [true, false, false]);
  w.turn("b", "completed");
  assert.deepEqual([w.threads.any(), w.changes, w.timer], [false, 4, null], "весть — только о начале и конце; часы остановлены");
});

test("о помощнике говорит и запись хода агента: вызов и его итог", () => {
  const w = world();
  w.note("item/started", { threadId: "main", item: { type: "collabAgentToolCall", tool: "spawnAgent", senderThreadId: "main", receiverThreadIds: ["a"] } });
  w.note("item/started", { threadId: "main", item: { type: "subAgentActivity", kind: "started", agentThreadId: "b" } });
  assert.deepEqual([w.turn("a"), w.turn("b"), w.threads.working("main")], [true, true, true]);
});

test("помощник пишет агенту: получатель — поток агента, помощником он от этого не становится", () => {
  const w = world();
  w.born("a", "main");
  w.turn("a");
  for (const kind of ["interacted", "interrupted"]) w.note("item/completed", { threadId: "a", item: { type: "subAgentActivity", kind, agentThreadId: "main" } });
  for (const tool of ["sendInput", "resumeAgent", "wait", "closeAgent"]) w.note("item/completed", { threadId: "a", item: { type: "collabAgentToolCall", tool, senderThreadId: "a", receiverThreadIds: ["main"] } });
  assert.deepEqual([w.turn("main"), w.turn("main", "completed"), w.threads.working("main")], [false, false, true]);
});

test("поток чата — не помощник, что бы о нём ни пришло: и когда мост знает его заранее, и когда узнал позже связи", () => {
  const known = world();
  known.own.add("main");
  known.born("a", "main");
  assert.equal(known.born("main", "a"), false);
  assert.equal(known.turn("main"), false);

  const late = world();
  assert.equal(late.born("main", "other"), true, "чей поток, ещё неизвестно");
  late.turn("main");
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
  assert.equal(w.born("main", "b"), false);
  assert.equal(w.born("main", "main"), false);
  w.turn("b");
  assert.equal(w.threads.working("main"), true);
});

test("молчит дольше срока — не держит; пишет — держит; app-server завершился — помощников нет", () => {
  const w = world();
  w.born("a", "main");
  w.turn("a");
  w.now += HELPER_QUIET_MS - 1;
  w.note("item/started", { threadId: "a", item: { type: "commandExecution" } });
  w.now += HELPER_QUIET_MS - 1;
  w.timer();
  assert.equal(w.threads.working("main"), true);
  w.now += 1;
  w.timer();
  assert.deepEqual([w.threads.working("main"), w.changes, w.timer], [false, 2, null], "завис: сказано и без события");
  w.turn("a");
  w.threads.clear();
  assert.deepEqual([w.threads.any(), w.turn("a"), w.timer], [false, false, null]);
});
