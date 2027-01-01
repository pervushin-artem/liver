// Хранилище чатов роутера (claude-router/chat-store.mjs): прочитанное помнится, но с диском не
// расходится — ни после своих записей, ни после падения, ни при сбое диска, — а живой
// разговор не начинается заново из-за занятого файла.
import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createChatStore } from "../claude-router/chat-store.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

function stand(t) {
  const root = mkdtempSync(join(tmpdir(), "chat-store-"));
  t.after(() => removeTestDir(root));
  const open = () => createChatStore({ stateDir: join(root, "state"), consoleHome: join(root, "console"), agentId: "agent-a", retryMs: 0 });
  return { store: open(), open };
}

/** Всё, что роутер спрашивает на обходе. */
const view = (store) => ({
  keys: store.listKeys(), aside: store.listAside(),
  chats: store.listKeys().map((key) => ({ key, queue: store.queued(key), session: store.sessionId(key), state: store.readState(key), owned: store.owned(key) })),
});

/** На время run вызов fs[name] с путём, где есть part, отказывает. */
function failing(name, part, run) {
  const real = fs[name];
  fs[name] = (...args) => {
    if (args.some((a) => typeof a === "string" && a.includes(part))) throw Object.assign(new Error("busy"), { code: "EINVAL" });
    return real(...args);
  };
  syncBuiltinESMExports();
  try { return run(); } finally { fs[name] = real; syncBuiltinESMExports(); }
}

const message = (updateId, text = "привет") => ({ updateId, messageId: updateId, text, chat: { kind: "dm", chatId: "1" } });

test("после каждой записи память совпадает с тем, что прочёл бы новый роутер после падения", (t) => {
  const { store, open } = stand(t);
  const steps = [
    () => store.enqueue("dm-1", message(1)),
    () => store.enqueue("dm-1", message(2)),
    () => store.enqueue("dm-2", message(3)),
    () => store.dequeue(store.queued("dm-1").slice(0, 1)),
    () => store.newSessionId("dm-1"),
    () => store.patchState("dm-1", { started: true, loopPaused: true }),
    () => store.addOwned("dm-1", { messages: [5] }),
    () => store.saveAside("dm-3", message(9)),
    () => store.resetSession("dm-1"),
    () => store.patchState("dm-1", { started: false }),
    () => store.newSessionId("dm-1"),
    () => store.dropAside(store.listAside()[0].file),
    () => store.ensure("grp-4"),
  ];
  for (const [i, step] of steps.entries()) {
    view(store); // прочитанное до записи — уже в памяти
    step();
    assert.deepEqual(view(store), view(open()), `шаг ${i + 1}`);
  }
});

test("запись или удаление не удались — память всё равно показывает диск", (t) => {
  const { store, open } = stand(t);
  store.enqueue("dm-1", message(1));
  store.newSessionId("dm-1");
  view(store);
  failing("renameSync", "queue", () => assert.throws(() => store.enqueue("dm-1", message(2))));
  assert.deepEqual(view(store), view(open()));
  failing("renameSync", "session.id", () => assert.throws(() => store.newSessionId("dm-1")));
  assert.deepEqual(view(store), view(open()));
  const items = store.queued("dm-1");
  failing("rmSync", "queue", () => assert.throws(() => store.dequeue(items)));
  assert.deepEqual(store.queued("dm-1").map((i) => i.updateId), [1], "не удалилось — ждёт в очереди");
});

test("роутер дописывает в сообщение своё — в памяти очереди оно остаётся как на диске", (t) => {
  const { store, open } = stand(t);
  store.enqueue("dm-1", message(1, "голосовое"));
  const [item] = store.queued("dm-1");
  item.text += "\nрасшифровка";
  item.voiceNote = "расшифровка";
  assert.deepEqual(store.queued("dm-1"), open().queued("dm-1"));
});

test("занятый файл очереди не забыт: освободился — сообщение видно без сверки", (t) => {
  const { store } = stand(t);
  store.enqueue("dm-1", message(1));
  store.enqueue("dm-1", message(2));
  failing("readFileSync", "00000000000001.json", () => assert.deepEqual(store.queued("dm-1").map((i) => i.updateId), [2]));
  assert.deepEqual(store.queued("dm-1").map((i) => i.updateId), [1, 2]);
});

test("правку мимо роутера показывает recheck", (t) => {
  const { store, open } = stand(t);
  store.enqueue("dm-1", message(1));
  const [{ file }] = store.queued("dm-1");
  view(store);
  rmSync(file);
  mkdirSync(store.paths("dm-7").dir, { recursive: true });
  writeFileSync(store.paths("dm-1").session, "00000000-0000-4000-8000-000000000001\n");
  writeFileSync(store.paths("dm-1").state, JSON.stringify({ started: true }));
  store.recheck();
  assert.deepEqual(view(store), view(open()));
  assert.deepEqual(store.listKeys(), ["dm-1", "dm-7"]);
  assert.deepEqual(store.resumePoint("dm-1"), { sessionId: "00000000-0000-4000-8000-000000000001", started: true });
});

test("что продолжать, решает диск: занятый файл — исключение, а не новая сессия; испорченное состояние разговор не сбрасывает", (t) => {
  const { store } = stand(t);
  assert.deepEqual(store.resumePoint("dm-1"), { sessionId: null, started: false }, "нового чата на диске нет");
  const sessionId = store.newSessionId("dm-1");
  store.patchState("dm-1", { started: true });
  for (const name of ["session.id", "state.json"]) {
    failing("readFileSync", name, () => assert.throws(() => store.resumePoint("dm-1"), { code: "EINVAL" }, name));
  }
  assert.deepEqual(store.resumePoint("dm-1"), { sessionId, started: true });
  writeFileSync(store.paths("dm-1").state, "{битый");
  assert.deepEqual(store.resumePoint("dm-1"), { sessionId, started: true });
  // Первая же запись поверх испорченного (сторож петли, команда панели, выход сессии) — тоже.
  store.patchState("dm-1", { pid: null });
  assert.deepEqual(store.resumePoint("dm-1"), { sessionId, started: true });
  store.patchState("dm-1", { started: false });
  assert.equal(store.resumePoint("dm-1").started, false, "«Начать заново» по-прежнему начинает заново");
});
