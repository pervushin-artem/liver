// Опрос Telegram моста Codex (codex-bridge/telegram-poll.mjs) с настоящим разбором обновлений
// (telegram-dispatch.mjs) и замком (bridge-shutdown.mjs, runLifecycleTransition): команды владельца — сразу,
// и за зависшим сообщением; сообщения — по порядку; Telegram подтверждается только принятое на диск;
// другой бот или номера обновлений начались заново — с начала.
import test from "node:test";
import assert from "node:assert/strict";

import { createShutdown } from "../codex-bridge/bridge-shutdown.mjs";
import { parseBridgeState } from "../codex-bridge/bridge-state.mjs";
import { createTelegramDispatch } from "../codex-bridge/telegram-dispatch.mjs";
import { createTelegramPoll } from "../codex-bridge/telegram-poll.mjs";
import { until } from "./helpers/codex-bridge.mjs";

const TOKEN = "123456:TEST_TOKEN_NOT_REAL_000000";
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
      // Как настоящий: смещение дальше всех номеров бота — очередь с начала.
      const ahead = updates.length > 0 && offset > updates.at(-1).update_id + 10;
      const got = ahead ? [...updates] : updates.filter((u) => u.update_id >= offset);
      if (!got.length) await new Promise((r) => setTimeout(r, 10));
      return { result: got };
    },
  };
}

/** Мост с подставными Telegram, диском и агентом; disk — state.json, он переживает «перезапуск». */
function bridgeOn(t, server, disk = { text: "{}" }, { handle = async () => {}, command = async () => {}, allowed = true } = {}) {
  const done = [];
  const sent = [];
  const state = parseBridgeState(JSON.parse(disk.text));
  const runtime = { stopping: false, botUsername: "bot" };
  let failures = 0;
  const bridge = {
    state, runtime, token: TOKEN, perChat: false, stateDir: "", slots: { get: () => null, active: () => [] }, restart: {}, telegram: server.telegram,
    accessGate: { allows: () => true, listsGroup: () => true, gate: () => (allowed ? "deliver" : "drop") },
    chatLog: { received: () => null }, computerTools: {}, busyNotice: { received() {} },
    panelCommands: {
      isCallback: (query) => Boolean(query), callback: async (query) => { done.push(`кнопка ${query.id}`); },
      isCommand: (m) => m.text === "/restart", command: async (m) => { done.push(`команда ${m.message_id}`); await command(m); },
    },
    saveState: async () => { if (failures > 0) { failures--; throw new Error("диск занят"); } disk.text = JSON.stringify(state); },
    stateNotSaved() {}, slotKeyFor: () => "shared", ownerChat: () => "7", sendText: async (_chat, text) => { sent.push(text); },
    infoAnswerOf: (m) => (m.text === "/status" ? () => "состояние" : null), reportTrouble: async () => {},
    handleGroupMessage: async () => {}, handlePrivateMessage: async (m) => { done.push(m.text); await handle(m); },
  };
  for (const create of [createTelegramPoll, createTelegramDispatch, createShutdown]) Object.assign(bridge, create(bridge));
  const polling = bridge.pollTelegram();
  const stop = async () => { runtime.stopping = true; await polling; await bridge.commandsSettled(); };
  t.after(() => { runtime.stopping = true; return polling; });
  return { done, sent, state, disk, stop, reportInterruptedCommands: bridge.reportInterruptedCommands, failSaves: (count) => { failures = count; } };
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

test("справка отвечает и за зависшим сообщением; не допущенному — молчание", async (t) => {
  const server = telegramOf([message(1, "завис"), message(2, "/status")]);
  const bridge = bridgeOn(t, server, undefined, { handle: () => new Promise(() => {}) });
  await until(() => bridge.sent.length === 1, { what: "ответ на /status" });
  assert.deepEqual([bridge.sent, bridge.done], [["состояние"], ["завис"]]);
  const stranger = bridgeOn(t, telegramOf([message(1, "/status"), message(2, "дальше")]), undefined, { allowed: false });
  await until(() => stranger.state.updateOffset === 3, { what: "оба приняты" });
  await stranger.stop();
  assert.deepEqual([stranger.sent, stranger.done], [[], []]);
});

// Номера нового бота — 51…54; смещение прежнего — с разных сторон от них.
for (const [what, updateOffset] of [["чуть больше", 56], ["намного больше", 900_000], ["меньше", 11]]) {
  test(`боту сменили токен, смещение прежнего ${what} номеров нового: принято всё, каждое один раз, номера команд — с нуля`, async (t) => {
    const server = telegramOf([message(51, "первое"), message(52, "/restart")]);
    const bridge = bridgeOn(t, server, { text: JSON.stringify({ updateOffset, updateBotId: "777", commandUpdateIds: [52], pendingCommandUpdateIds: [52], pendingDispatchUpdateIds: [51] }) });
    await until(() => bridge.state.updateOffset === 53 && bridge.done.length === 2, { what: () => String(bridge.done) });
    assert.equal(server.offsets[0], 0, "смещение прежнего бота новому не послано: Telegram подтвердил бы им сообщения");
    server.updates.push(message(53, "второе"));
    await until(() => bridge.state.updateOffset === 54 && bridge.done.length === 3, { what: () => String(bridge.done) });
    await bridge.stop();
    assert.deepEqual([...bridge.done].sort(), ["второе", "команда 52", "первое"]);
    const saved = JSON.parse(bridge.disk.text);
    assert.deepEqual([saved.updateBotId, saved.commandUpdateIds, saved.pendingCommandUpdateIds, saved.pendingDispatchUpdateIds], ["123456", [], [], []]);
    assert.ok(!bridge.disk.text.includes(TOKEN.split(":")[1]), "токена на диске нет");
  });
}

test("тот же бот и запись без id бота: смещение и номера команд остаются, id — на диске до первого сообщения", async (t) => {
  for (const updateBotId of ["123456", undefined]) {
    const server = telegramOf([]);
    const bridge = bridgeOn(t, server, { text: JSON.stringify({ updateOffset: 3, updateBotId, commandUpdateIds: [4] }) });
    await until(() => server.offsets.length > 0 && JSON.parse(bridge.disk.text).updateBotId === "123456", { what: "id бота на диске" });
    assert.equal(server.offsets[0], 3);
    server.updates.push(message(2, "старое"), message(3, "новое"), message(4, "/restart"));
    await until(() => bridge.state.updateOffset === 5, { what: () => String(bridge.done) });
    await bridge.stop();
    assert.deepEqual(bridge.done, ["новое"], "принятое и исполненная команда не повторены");
  }
});

test("бот тот же, а номера начались заново: принимаем с начала, каждое один раз", async (t) => {
  const server = telegramOf([message(1, "первое"), message(2, "/restart")]);
  const bridge = bridgeOn(t, server, { text: JSON.stringify({ updateOffset: 900_000, updateBotId: "123456", commandUpdateIds: [2, 899_999] }) });
  await until(() => bridge.state.updateOffset === 3 && bridge.done.length === 2, { what: () => String(bridge.done) });
  server.updates.push(message(3, "второе"));
  await until(() => bridge.state.updateOffset === 4 && bridge.done.length === 3, { what: () => String(bridge.done) });
  assert.deepEqual([...bridge.done].sort(), ["второе", "команда 2", "первое"], "номер команды из прежней нумерации новой не мешает");
  assert.deepEqual(JSON.parse(bridge.disk.text).commandUpdateIds, []);
});

test("мост упал посреди команды: новый её не повторяет, а говорит владельцу — один раз", async (t) => {
  const server = telegramOf([message(1, "/restart")]);
  const first = bridgeOn(t, server, undefined, { command: () => new Promise(() => {}) });
  await until(() => first.done.length === 1 && JSON.parse(first.disk.text).updateOffset === 2, { what: "команда начата" });
  const second = bridgeOn(t, server, { text: first.disk.text });
  await second.reportInterruptedCommands();
  assert.equal(second.sent.length, 1);
  assert.match(second.sent[0], /\(1\)/);
  await second.reportInterruptedCommands();
  assert.deepEqual([second.sent.length, second.done, JSON.parse(second.disk.text).pendingCommandUpdateIds], [1, [], []]);

  const whole = bridgeOn(t, telegramOf([message(1, "/restart")]));
  await until(() => whole.done.length === 1 && whole.state.updateOffset === 2 && !JSON.parse(whole.disk.text).pendingCommandUpdateIds.length, { what: "законченная команда" });
  await whole.reportInterruptedCommands();
  assert.deepEqual(whole.sent, [], "о законченной — ни слова");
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
