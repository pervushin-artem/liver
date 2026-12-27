// Слоты чатов моста Codex (codex-bridge/chat-slots.mjs): чей поток у сообщения, чьё уведомление,
// где лежит поток слота и как общий поток паркуется при переходе в «сессию на чат».
// Прежние агенты Codex обязаны остаться в своей беседе: общий слот — верхние поля state.json.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SHARED_SLOT, THREAD_FIELDS, createChatSlots, parseThreadRecord, slotKeyOf, threadFileOf } from "../codex-bridge/chat-slots.mjs";

function setup(t, state = {}) {
  const dir = mkdtempSync(join(tmpdir(), "chat-slots-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const box = { state: { updateOffset: 5, ...state }, saves: 0, logs: [] };
  const slots = createChatSlots({ stateDir: dir, getState: () => box.state, saveState: async () => { box.saves++; }, log: (line) => box.logs.push(line) });
  return { dir, box, slots };
}

test("ключ слота: общий режим — всегда общий; «сессия на чат» — ключ чата, у чужого вида чата — никакого", () => {
  assert.equal(slotKeyOf({ id: 7, type: "private" }), SHARED_SLOT);
  assert.equal(slotKeyOf({ id: -100500, type: "supergroup" }), SHARED_SLOT);
  assert.equal(slotKeyOf({ id: 7, type: "private" }, { perChat: true }), "dm-7");
  assert.equal(slotKeyOf({ id: -100500, type: "supergroup" }, { perChat: true }), "grp-100500");
  assert.equal(slotKeyOf({ id: -1, type: "channel" }, { perChat: true }), null);
});

test("поля потока: неверные — пусто; набор полей один у общего и у чата", () => {
  assert.deepEqual(parseThreadRecord({ threadId: "t", initialized: 1, activeTurnId: 5, carryOver: "" }), {
    threadId: "t", initialized: true, activeTurnId: null, lastCompletedTurnId: null, previousThreadId: null, instructionsFingerprint: null, carryOver: null,
  });
  assert.deepEqual(Object.keys(parseThreadRecord(null)), [...THREAD_FIELDS]);
});

test("общий слот — верхние поля state.json: прежняя беседа агента продолжается без переноса", (t) => {
  const { box, slots } = setup(t, { threadId: "old-thread", initialized: true, instructionsFingerprint: "A" });
  const shared = slots.ensure(SHARED_SLOT);
  assert.equal(slots.ensure(SHARED_SLOT), shared, "слот один на ключ");
  assert.equal(shared.record.threadId, "old-thread");
  shared.record.lastCompletedTurnId = "turn-9";
  assert.equal(box.state.lastCompletedTurnId, "turn-9", "record — сам state");
  box.state = { ...box.state, threadId: "reloaded" };
  assert.equal(shared.record.threadId, "reloaded", "state заменён целиком — record следует за ним");
  return slots.save(shared).then(() => assert.equal(box.saves, 1));
});

test("слот чата — chats/<ключ>/thread.json: пишется атомарно, читается при следующем запуске; битый — с чистого листа", async (t) => {
  const { dir, box, slots } = setup(t);
  const dm = slots.ensure("dm-7");
  assert.equal(dm.record.threadId, null);
  dm.record.threadId = "dm-thread";
  dm.record.initialized = true;
  await slots.save(dm);
  assert.equal(box.saves, 0, "state.json слот чата не трогает");
  assert.equal(JSON.parse(readFileSync(threadFileOf(dir, "dm-7"), "utf8")).threadId, "dm-thread");
  const again = createChatSlots({ stateDir: dir, getState: () => ({}), saveState: async () => {} });
  assert.equal(again.ensure("dm-7").record.threadId, "dm-thread");
  mkdirSync(join(dir, "chats", "grp-5"), { recursive: true });
  writeFileSync(threadFileOf(dir, "grp-5"), "{не json");
  assert.equal(slots.ensure("grp-5").record.threadId, null);
  assert.match(box.logs.join("\n"), /grp-5/);
  assert.throws(() => slots.ensure("../evil"), /неверный ключ/);
  assert.equal(existsSync(join(dir, "evil")), false);
});

test("чей поток: по нынешнему потоку слота или по потоку идущего хода; без номера — единственный слот", (t) => {
  const { slots } = setup(t);
  const shared = slots.ensure(SHARED_SLOT);
  shared.threadId = "s1";
  assert.equal(slots.slotFor(undefined), shared, "один слот — уведомление без threadId его (как мост работал всегда)");
  assert.equal(slots.slotFor("alien"), shared);
  const dm = slots.ensure("dm-7");
  dm.threadId = "d2";
  dm.activeTurn = { id: "turn", threadId: "d1" }; // /new сменил поток, прежний ход ещё идёт
  assert.equal(slots.slotFor("d1"), dm);
  assert.equal(slots.slotFor("d2"), dm);
  assert.equal(slots.slotFor("s1"), shared);
  assert.equal(slots.slotFor(undefined), null, "слотов несколько — без номера ничей");
  assert.equal(slots.slotFor("alien"), null);
  assert.deepEqual(slots.active(), [dm]);
  assert.deepEqual(slots.all().map((s) => s.key), [SHARED_SLOT, "dm-7"]);
});

test("переход режимов: общий поток паркуется в state.shared и возвращается, если общий не начат заново", (t) => {
  const { box, slots } = setup(t, { threadId: "talk", initialized: true, lastCompletedTurnId: "t5", instructionsFingerprint: "F" });
  slots.ensure(SHARED_SLOT);
  assert.equal(slots.switchMode(true), "parked");
  assert.equal(box.state.shared.threadId, "talk");
  assert.equal(box.state.threadId, null);
  assert.equal(box.state.updateOffset, 5, "прочее состояние моста не тронуто");
  assert.equal(slots.get(SHARED_SLOT), null, "живой слот общего потока сброшен");
  assert.equal(slots.switchMode(true), "unchanged");
  assert.equal(slots.switchMode(false), "restored");
  assert.deepEqual([box.state.threadId, box.state.lastCompletedTurnId, box.state.instructionsFingerprint, box.state.shared], ["talk", "t5", "F", null]);
  // Общий начат заново, пока был отложен, — отложенный не затирает новый.
  slots.switchMode(true);
  box.state.threadId = "new-talk";
  assert.equal(slots.switchMode(false), "unchanged");
  assert.equal(box.state.threadId, "new-talk");
});
