// Опрос Telegram моста Codex (codex-bridge/telegram-poll.mjs) с настоящим разбором обновлений
// (telegram-dispatch.mjs) и замком (bridge-shutdown.mjs, runLifecycleTransition): команды владельца — сразу,
// и за зависшим сообщением; сообщения — по порядку; Telegram подтверждается только принятое на диск.
import test from "node:test";
import assert from "node:assert/strict";

import { createShutdown } from "../codex-bridge/bridge-shutdown.mjs";
import { parseBridgeState } from "../codex-bridge/bridge-state.mjs";
import { createTelegramDispatch } from "../codex-bridge/telegram-dispatch.mjs";
import { createTelegramPoll } from "../codex-bridge/telegram-poll.mjs";
import { until } from "./helpers/codex-bridge.mjs";

const message = (id, text) => ({ update_id: id, message: { message_id: id, date: 1, chat: { id: 7, type: "private" }, from: { id: 7 }, text } });
const button = (id) => ({ update_id: id, callback_query: { id: `q${id}`, data: "lvr-restart:yes:x", from: { id: 7 } } });

/** Telegram: отдаёт всё не подтверждённое (offset) и помнит, что спросили. */
function telegramOf(updates) {
  const offsets = [];
  return {
    updates, offsets,
    async telegram(method, { offset }) {
      assert.equal(method, "getUpdates");
      offsets.push(offset);
      const got = updates.filter((u) => u.update_id >= offset);
      if (!got.length) await new Promise((r) => setTimeout(r, 10));
      return { result: got };
    },
  };
}

/** Мост с подставными Telegram, диском и агентом; disk — state.json, он переживает «перезапуск». */
function bridgeOn(t, server, disk = { text: "{}" }, { handle = async () => {} } = {}) {
  const done = [];
  const state = parseBridgeState(JSON.parse(disk.text));
  const runtime = { stopping: false, botUsername: "bot" };
  let failures = 0;
  const bridge = {
    state, runtime, perChat: false, stateDir: "", slots: { get: () => null, active: () => [] }, restart: {}, telegram: server.telegram,
    accessGate: { allows: () => true, listsGroup: () => true, gate: () => "deliver" },
    chatLog: { received: () => null }, computerTools: {}, busyNotice: { received() {} },
    panelCommands: {
      isCallback: (query) => Boolean(query), callback: async (query) => { done.push(`кнопка ${query.id}`); },
      isCommand: (m) => m.text === "/restart", command: async (m) => { done.push(`команда ${m.message_id}`); },
    },
    saveState: async () => { if (failures > 0) { failures--; throw new Error("диск занят"); } disk.text = JSON.stringify(state); },
    stateNotSaved() {}, slotKeyFor: () => "shared", ownerChat: () => "", sendText: async () => {}, reportTrouble: async () => {},
    handleGroupMessage: async () => {}, handlePrivateMessage: async (m) => { done.push(m.text); await handle(m); },
  };
  for (const create of [createTelegramPoll, createTelegramDispatch, createShutdown]) Object.assign(bridge, create(bridge));
  const polling = bridge.pollTelegram();
  const stop = async () => { runtime.stopping = true; await polling; await bridge.panelCommandsSettled(); };
  t.after(stop);
  return { done, state, disk, stop, failSaves: (count) => { failures = count; } };
}

test("сообщение зависло: команда владельца и её кнопка исполняются, ждущие Telegram не подтверждены; новый процесс команду не повторяет", async (t) => {
  const server = telegramOf([message(1, "завис"), message(2, "второе")]);
  const first = bridgeOn(t, server, undefined, { handle: (m) => (m.text === "завис" ? new Promise(() => {}) : undefined) });
  await until(() => first.done.includes("завис"), { what: "первое сообщение передано" });
  server.updates.push(message(3, "/restart"), button(4));
  await until(() => first.done.length === 3, { what: () => `команда и кнопка: ${first.done}` });
  assert.deepEqual(first.done, ["завис", "команда 3", "кнопка q4"], "второе ждёт своей очереди");
  await until(() => JSON.parse(first.disk.text).commandUpdateIds.length === 2, { what: "номера команд на диске" });
  assert.equal(JSON.parse(first.disk.text).updateOffset, 2, "принято на диск — только первое");
  assert.ok(server.offsets.every((offset) => offset <= 2), `ждущее не подтверждено: ${server.offsets}`);

  // Супервизор снял процесс: новый начинает с того же state.json, Telegram отдаёт неподтверждённое снова.
  await first.stop();
  const second = bridgeOn(t, server, first.disk);
  await until(() => second.state.updateOffset === 5, { what: () => `всё принято: ${second.done}` });
  assert.deepEqual(second.done, ["второе"], "сообщение исполнено, команда и кнопка — нет");
  assert.deepEqual(second.state.commandUpdateIds, [], "номера исполненных команд не копятся");
});

test("обычный порядок: сообщения и команды — каждое один раз, смещение — за последним", async (t) => {
  const server = telegramOf([message(1, "а"), message(2, "/restart"), message(3, "б")]);
  const bridge = bridgeOn(t, server);
  await until(() => bridge.state.updateOffset === 4 && bridge.done.length === 3, { what: () => String(bridge.done) });
  server.updates.push(message(4, "в"));
  await until(() => bridge.state.updateOffset === 5 && bridge.done.length === 4, { what: () => String(bridge.done) });
  assert.deepEqual(bridge.done.filter((x) => !x.startsWith("команда")), ["а", "б", "в"]);
  assert.deepEqual(JSON.parse(bridge.disk.text).commandUpdateIds, []);
});

test("состояние не записалось: сообщение не подтверждается и исполняется, когда запись легла, — один раз", async (t) => {
  const server = telegramOf([]);
  const bridge = bridgeOn(t, server);
  bridge.failSaves(1);
  server.updates.push(message(1, "а"), message(2, "б"));
  await until(() => bridge.state.updateOffset === 3 && bridge.done.length === 2, { what: () => String(bridge.done) });
  assert.deepEqual(bridge.done, ["а", "б"]);
});
