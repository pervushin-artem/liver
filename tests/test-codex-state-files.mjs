// Файлы состояния моста Codex (docs/CODEX.md, «Файлы состояния»; docs/ЭТАЛОН-КОДА.md, п. 8):
// state.json и thread.json чата «сессии на чат». В них номер потока агента — потерять его
// значит потерять разговор. Испорченный файл откладывается рядом, занятый (на Windows его держит
// антивирус: EBUSY) не подменяется пустым и не перезаписывается, несостоявшаяся запись
// повторяется, пока не ляжет; в журнале — строка на серию сбоев и на восстановление.
//
// «Занят» подставляется в node:fs на время проверки (syncBuiltinESMExports), как в
// tests/test-state-files.mjs. Прежний мост читал thread.json тем же readFileSync, сбой считал
// «с чистого листа» и следующей записью затирал файл — проверки «не перезаписан» и «номер
// потока цел» на нём красные; state.json он при сбое чтения начинал с пустого (State reset).
import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createChatSlots, threadFileOf } from "../codex-bridge/chat-slots.mjs";
import { loadBridgeState, parseBridgeState } from "../codex-bridge/bridge-state.mjs";
import { createStateWriter } from "../codex-bridge/state-file.mjs";
import { createInputQueue } from "../codex-bridge/input-queue.mjs";
import { writeFileAtomic } from "../console-core/fsutil.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// Сам тест читает мимо подмены: проверить, что лежит на диске, пока «занято».
const realRead = fs.readFileSync;
const readText = (path) => realRead(path, "utf8");
const json = (path) => JSON.parse(readText(path));
const FAST = { attempts: 3, stepMs: 1 };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "codex-state-"));
  try { return await run(dir); } finally { removeTestDir(dir); }
}

/**
 * Пока не вызван release, fs[name] с путём из locked отказывает с code (первые times раз, по
 * умолчанию — всегда). → { calls, release }.
 */
function failing(name, code, locked, { times = Infinity } = {}) {
  const targets = new Set(locked.map((p) => resolve(p)));
  const original = fs[name];
  const state = { calls: 0 };
  fs[name] = function patched(...args) {
    if (state.calls < times && args.some((a) => typeof a === "string" && targets.has(resolve(a)))) {
      state.calls++;
      throw Object.assign(new Error(`${code}: resource busy or locked, ${name} '${args[0]}'`), { code, syscall: name });
    }
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  return {
    get calls() { return state.calls; },
    release() { fs[name] = original; syncBuiltinESMExports(); },
  };
}
/** На время run (синхронного или промиса) fs[name] отказывает: снята подмена — сразу по окончании. */
function whileFailing(name, code, locked, run, options) {
  const lock = failing(name, code, locked, options);
  let result;
  try { result = run(lock); } catch (error) { lock.release(); throw error; }
  if (typeof result?.then !== "function") { lock.release(); return result; }
  return result.finally(() => lock.release());
}
const whileLocked = (locked, run, options) => whileFailing("readFileSync", "EBUSY", locked, run, options);

const asideOf = (path) => readdirSync(dirname(path)).filter((n) => n.startsWith(`${path.split(/[\\/]/).pop()}.corrupt-`));

const LIVE_STATE = {
  updateOffset: 41, threadId: "thread-live", initialized: true,
  ownedMessages: { "grp-5": ["9"] }, groupLoops: { "grp-5": { paused: true } },
  pendingDispatchUpdateIds: [40],
};

// --- state.json ---------------------------------------------------------------------

test("state.json: испорченный отложен рядом, строка в журнал одна, состояние с чистого листа", () => withDir((dir) => {
  const file = join(dir, "state.json");
  writeFileSync(file, "{не json", "utf8");
  const logs = [];
  const state = loadBridgeState(file, { log: (line) => logs.push(line), retry: FAST });
  assert.deepEqual(state, parseBridgeState(null), "с чистого листа");
  const aside = asideOf(file);
  assert.equal(aside.length, 1, "испорченный отложен рядом");
  assert.equal(readText(join(dir, aside[0])), "{не json", "содержимое цело");
  assert.equal(logs.length, 1);
  assert.match(logs[0], /state\.json/);
  writeFileSync(file, "[1, 2]", "utf8");
  loadBridgeState(file, { log: (line) => logs.push(line), retry: FAST });
  assert.equal(asideOf(file).length, 2, "не объект — тоже отложен, а не стёрт");
}));

test("state.json занят при запуске: повтор, не прочитался — мост не стартует, файл и поток целы", () => withDir((dir) => {
  const file = join(dir, "state.json");
  writeFileSync(file, JSON.stringify(LIVE_STATE));
  const before = readText(file);
  whileLocked([file], (lock) => {
    assert.throws(() => loadBridgeState(file, { retry: FAST, log: () => assert.fail("занят — не испорчен") }), (error) => {
      assert.equal(error.code, "EBUSY");
      assert.match(error.message, /не стартует/);
      return true;
    });
    assert.ok(lock.calls >= FAST.attempts * 3, `чтение повторялось (${lock.calls})`);
  });
  assert.equal(readText(file), before, "занятый не перезаписан");
  assert.deepEqual(asideOf(file), [], "занятый не откладывается");
  const state = loadBridgeState(file, { retry: FAST });
  assert.equal(state.threadId, "thread-live", "освободился — поток агента на месте");
  assert.deepEqual(state.ownedMessages, LIVE_STATE.ownedMessages);
  assert.deepEqual(state.groupLoops, LIVE_STATE.groupLoops);
  assert.deepEqual(state.pendingDispatchUpdateIds, [40]);
}));

test("state.json занят недолго: повтор при запуске дочитывает его — поток не теряется", () => withDir((dir) => {
  const file = join(dir, "state.json");
  writeFileSync(file, JSON.stringify(LIVE_STATE));
  whileLocked([file], () => {
    const state = loadBridgeState(file, { retry: { attempts: 4, stepMs: 1 } });
    assert.equal(state.threadId, "thread-live");
    assert.equal(state.updateOffset, 41);
  }, { times: 5 });
}));

test("мост читает state.json через loadBridgeState и не начинает с пустого при сбое чтения", () => {
  const source = readText(join(here, "..", "codex-bridge", "bridge.mjs"));
  assert.match(source, /state = loadBridgeState\(stateFile,/);
  assert.doesNotMatch(source, /State reset/);
  assert.doesNotMatch(source, /async function loadState\(/);
  assert.match(source, /const stateWriter = createStateWriter\(\{/);
});

test("запись state.json не легла: отказ тому, кто зовёт, строка на серию, повтор нынешнего содержимого, строка о восстановлении", () => withDir(async (dir) => {
  const file = join(dir, "state.json");
  const state = { ...LIVE_STATE };
  const logs = [];
  const writer = createStateWriter({
    name: "state.json", retryMs: 20, log: (line) => logs.push(line),
    serialize: () => JSON.stringify(state), write: (text) => writeFileAtomic(file, text),
  });
  await writer.save();
  await whileFailing("renameSync", "EBUSY", [file], async () => {
    state.updateOffset = 42;
    await assert.rejects(writer.save(), (error) => error.noted === true);
    state.updateOffset = 43;
    await assert.rejects(writer.save(), (error) => error.noted === true);
    assert.equal(json(file).updateOffset, 41, "на диске прежнее, файл цел");
    assert.equal(logs.length, 1, "о сбое — одна строка на серию");
    assert.equal(writer.failing(), true);
    await sleep(60);
  });
  state.updateOffset = 44;
  for (let i = 0; i < 50 && writer.failing(); i++) await sleep(10);
  assert.equal(writer.failing(), false, "повтор лёг сам, без новой записи");
  assert.equal(json(file).updateOffset, 44, "легло нынешнее содержимое");
  assert.equal(json(file).threadId, "thread-live");
  assert.equal(logs.length, 2);
  assert.match(logs[1], /снова записывается/);
  writer.stop();
}));

// --- thread.json чата -----------------------------------------------------------------

function makeSlots(dir, logs, extra = {}) {
  return createChatSlots({ stateDir: dir, getState: () => ({}), saveState: async () => {}, log: (line) => logs.push(line), retryMs: 20, ...extra });
}
function writeThread(dir, key, record) {
  const file = threadFileOf(dir, key);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof record === "string" ? record : JSON.stringify(record));
  return file;
}

test("thread.json испорчен: отложен рядом, строка в журнал, чат с чистого листа", () => withDir(async (dir) => {
  const file = writeThread(dir, "dm-7", "{битый");
  const logs = [];
  const slots = makeSlots(dir, logs);
  const slot = slots.ensure("dm-7");
  assert.equal(slot.record.threadId, null);
  assert.equal(slot.unread, null, "испорченный — не «не прочитан»: начат с чистого");
  const aside = asideOf(file);
  assert.equal(aside.length, 1);
  assert.equal(readText(join(dirname(file), aside[0])), "{битый");
  assert.equal(logs.length, 1);
  slot.record.threadId = "thread-new";
  await slots.save(slot);
  assert.equal(json(file).threadId, "thread-new");
}));

test("thread.json занят при чтении: слот «не прочитан», поверх не пишется, прочитался — номер потока прежний", () => withDir(async (dir) => {
  const file = writeThread(dir, "dm-7", { threadId: "thread-dm", initialized: true, limit: { until: "2099-01-01T00:00:00.000Z" } });
  const before = readText(file);
  const logs = [];
  const reread = [];
  const slots = makeSlots(dir, logs, { reread: (slot) => reread.push(slot.key) });
  let slot;
  await whileLocked([file], async () => {
    slot = slots.ensure("dm-7");
    assert.ok(slot.unread, "не прочитан");
    assert.equal(slots.ready(slot), false);
    // Ход начал бы новый поток: мост ждёт ready, но и прямая запись не ложится поверх.
    slot.record.threadId = "thread-should-not-land";
    await assert.rejects(slots.save(slot), (error) => error.noted === true);
    await assert.rejects(slots.save(slot));
    assert.equal(readText(file), before, "занятый не перезаписан");
  });
  assert.equal(logs.length, 1, "о «не читается» — одна строка");
  assert.equal(slots.ready(slot), true, "освободился — прочитан");
  assert.equal(slot.record.threadId, "thread-dm", "номер потока чата не потерян");
  assert.equal(slot.record.initialized, true);
  assert.deepEqual(reread, ["dm-7"], "мост узнаёт о прочтении (лимит чата)");
  assert.equal(slot.unread, null);
  assert.match(logs[1], /прочитан/);
  slot.record.lastCompletedTurnId = "turn-1";
  await slots.save(slot);
  assert.equal(json(file).threadId, "thread-dm", "после записи номер прежний");
  assert.equal(json(file).lastCompletedTurnId, "turn-1");
  assert.deepEqual(asideOf(file), [], "занятый не откладывался");
}));

test("thread.json не записался: отказ, строка на серию, повтор ложится сам, номер потока цел", () => withDir(async (dir) => {
  const file = writeThread(dir, "grp-5", { threadId: "thread-grp" });
  const logs = [];
  const slots = makeSlots(dir, logs);
  const slot = slots.ensure("grp-5");
  assert.equal(slot.record.threadId, "thread-grp");
  await whileFailing("renameSync", "EBUSY", [file], async () => {
    slot.record.activeTurnId = "turn-2";
    await assert.rejects(slots.save(slot), (error) => error.noted === true);
    await assert.rejects(slots.save(slot), (error) => error.noted === true);
    assert.notEqual(json(file).activeTurnId, "turn-2", "на диске прежнее");
    assert.equal(logs.length, 1, "о сбое — одна строка на серию");
    await sleep(60);
  });
  for (let i = 0; i < 50 && json(file).activeTurnId !== "turn-2"; i++) await sleep(10);
  assert.equal(json(file).activeTurnId, "turn-2", "повтор лёг без новой записи");
  assert.equal(json(file).threadId, "thread-grp");
  assert.equal(logs.length, 2);
  assert.match(logs[1], /снова записывается/);
  slots.stop();
}));

test("очередь: сообщения чата, чей thread.json не читается, ждут, а другие чаты идут мимо них", async () => {
  const state = { queuedInputs: [], startingInput: null };
  const ran = [];
  const queue = createInputQueue({
    getState: () => state, save: async () => {}, slotOf: (item) => `dm-${item.chatId}`,
    activeChat: () => null, priority: (item) => (item.chatId === "1" ? 0 : 1), allowed: () => true,
    waiting: (key) => key === "dm-1",
    run: async (item) => { ran.push(item.chatId); }, report: async () => assert.fail("без ошибок"),
  });
  await queue.add({ chatId: "1", messageId: 10, input: [] });
  await queue.add({ chatId: "2", messageId: 20, input: [] });
  await queue.drain();
  assert.deepEqual(ran, ["2"], "личка владельца первая по очереди, но её файл занят — второй чат не ждёт");
  assert.deepEqual(state.queuedInputs.map((item) => item.chatId), ["1"], "сообщение ждущего чата цело в очереди");
});

test("конец моста: запись, ждавшая повтора, ложится сейчас (flush); не легла — строка и false", () => withDir(async (dir) => {
  const file = join(dir, "state.json");
  const state = { threadId: "thread-live", n: 1 };
  const logs = [];
  const writer = createStateWriter({
    name: "state.json", retryMs: 60_000, log: (line) => logs.push(line),
    serialize: () => JSON.stringify(state), write: (text) => writeFileAtomic(file, text),
  });
  assert.equal(await writer.flush(), true, "сбоев не было — нечего дописывать");
  await whileFailing("renameSync", "EBUSY", [file], async () => {
    await assert.rejects(writer.save());
    assert.equal(await writer.flush(), false);
  });
  assert.match(logs.at(-1), /перед выходом/);
  state.n = 2;
  await assert.rejects(whileFailing("renameSync", "EBUSY", [file], () => writer.save()));
  assert.equal(await writer.flush(), true, "файл освободился — легло без ожидания повтора");
  assert.deepEqual(json(file), { threadId: "thread-live", n: 2 });
}));
