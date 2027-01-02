// Смещение опроса Telegram (console-core/telegram-offset.mjs): чьё оно и не начались ли номера заново.
// Мост Codex — tests/test-codex-telegram-poll.mjs, роутер — tests/test-chat-router-faults.mjs; здесь — правило и секретарь.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { botIdOf, numberingRestarted, offsetForBot } from "../console-core/telegram-offset.mjs";
import { Secretary } from "../secretary-bridge/bridge.mjs";
import { DEFAULT_CONFIG } from "../secretary-bridge/schedule.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const TOKEN = "111:TEST_TOKEN_NOT_REAL_000000";

test("чьё смещение: другой бот — с нуля, свой и запись без id — прежнее", () => {
  assert.deepEqual(offsetForBot({ offset: 50, botId: "222" }, TOKEN), { offset: 0, botId: "111", otherBot: true });
  assert.deepEqual(offsetForBot({ offset: 50, botId: "111" }, TOKEN), { offset: 50, botId: "111", otherBot: false });
  assert.deepEqual(offsetForBot({ offset: 50 }, TOKEN), { offset: 50, botId: "111", otherBot: false });
  for (const record of [null, {}, { offset: "мусор" }]) assert.deepEqual(offsetForBot(record, TOKEN), { offset: 0, botId: "111", otherBot: false });
});

test("не похоже на токен — id нет, и в файл такое не попадёт; смещение прежнее", () => {
  for (const broken of ["СЕКРЕТ_БЕЗ_ДВОЕТОЧИЯ", "ключ:111", "", undefined]) {
    assert.equal(botIdOf(broken), "");
    assert.deepEqual(offsetForBot({ offset: 50, botId: "222" }, broken), { offset: 50, botId: "222", otherBot: false });
  }
});

test("номера начались заново — только когда всё полученное меньше запрошенного", () => {
  const ids = (...list) => list.map((update_id) => ({ update_id }));
  assert.equal(numberingRestarted(ids(1, 2), 900), true);
  assert.equal(numberingRestarted(ids(899, 900), 900), false);
  assert.equal(numberingRestarted([], 900), false);
});

test("секретарь: номера начались заново — пачка разобрана один раз, смещение идёт по новым", async () => {
  const dir = mkdtempSync(join(tmpdir(), "secretary-offset-"));
  const realFetch = globalThis.fetch;
  const offsets = [];
  const batches = [[{ update_id: 900 }], [{ update_id: 1 }, { update_id: 2 }], []];
  globalThis.fetch = async (_url, init) => {
    offsets.push(JSON.parse(init.body).offset);
    return new Response(JSON.stringify({ ok: true, result: batches.shift() }), { headers: { "content-type": "application/json" } });
  };
  try {
    const secretary = new Secretary(dir, {
      token: TOKEN, knowledgeDir: dir, operatorChatId: "555", businessOwnerUsername: "owner",
      draftMode: false, maxParallel: 6, model: "x", schedule: { ...DEFAULT_CONFIG },
    }, () => {});
    const handled = [];
    secretary.handleUpdate = async (update) => { handled.push(update.update_id); };
    for (let i = 0; i < 3; i++) await secretary.poll();
    assert.deepEqual([offsets, handled], [[0, 901, 3], [900, 1, 2]]);
  } finally {
    globalThis.fetch = realFetch;
    removeTestDir(dir);
  }
});
