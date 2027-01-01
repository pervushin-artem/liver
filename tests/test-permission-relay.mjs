// Запрос разрешения (claude-router/permission-relay.mjs): владелец видит действие ЦЕЛИКОМ, и
// исполняется ровно показанное. Раньше показывались первые 600 знаков без пометки, а
// исполнялось всё (находка независимой проверки, 30.11.2026). Telegram подменён.
import test from "node:test";
import assert from "node:assert/strict";

import { MAX_PARTS, createPermissionRelay, visibleText } from "../claude-router/permission-relay.mjs";
import { translator } from "../console-core/i18n.mjs";
import { serviceText } from "../console-core/service-text.mjs";

const OWNER = "7001";

function setup({ failAt = -1, t } = {}) {
  const sent = [];
  const calls = [];
  const tg = { async call(method, params) {
    calls.push([method, params]);
    if (method !== "sendMessage") return {};
    if (sent.length === failAt) throw new Error("сеть");
    assert.ok(params.text.length > 0 && params.text.length <= 4096, `длина ${params.text.length}`);
    assert.equal(params.parse_mode, undefined, "разметки нет: текст виден как есть");
    sent.push(params);
    return { message_id: sent.length };
  } };
  const relay = createPermissionRelay({ tg, ownerId: OWNER, timeoutMs: 60_000, ...(t ? { t } : {}) });
  const ask = (input, extra = {}) => relay.request({ key: "dm-1", label: "Чат", profile: "full", args: { tool_name: "Bash", input }, ...extra });
  const buttons = () => sent.filter((m) => m.reply_markup);
  const press = (behavior, from = OWNER) => {
    const data = buttons().at(-1).reply_markup.inline_keyboard[0].find((b) => b.callback_data.includes(behavior)).callback_data;
    return relay.handleCallback({ id: "c", data, from: { id: Number(from) } });
  };
  const ready = async () => { for (let i = 0; i < 100 && !buttons().length; i++) await new Promise((done) => setTimeout(done, 1)); };
  return { sent, calls, relay, ask, buttons, press, ready };
}
const decision = (answer) => JSON.parse(answer.text);

/** Действие, собранное из показанных частей. */
const shown = (sent) => sent.filter((m) => !m.reply_markup).map((m) => m.text.slice(m.text.indexOf("\n") + 1)).join("");

test("показано всё действие, в каком бы месте ни была опасная часть; кнопки — последними", async () => {
  for (const size of [0, 10, 595, 600, 605, 3400, 3500, 3501, 7000, 12_000]) {
    for (const at of [0, Math.floor(size / 2), size]) {
      const t = setup();
      const filler = "безобидно ".repeat(Math.ceil(size / 10) + 1).slice(0, size);
      const input = { command: `${filler.slice(0, at)}ОПАСНО${filler.slice(at)}` };
      const answer = t.ask(input);
      await t.ready();
      assert.deepEqual(JSON.parse(shown(t.sent)), { tool_name: "Bash", input }, `${size}/${at}`);
      assert.equal(t.buttons().length, 1);
      assert.equal(t.sent.at(-1), t.buttons()[0]);
      await t.press("allow");
      assert.deepEqual(decision(await answer), { behavior: "allow", updatedInput: input });
    }
  }
});

test("слишком длинное действие — отказ без кнопок", async () => {
  const t = setup();
  const answer = decision(await t.ask({ command: "x".repeat(MAX_PARTS * 4000) }));
  assert.equal(answer.behavior, "deny");
  assert.equal(t.buttons().length, 0);
  assert.equal(t.relay.pendingCount(), 0);
});

test("любая часть не дошла — отказ, и разрешить это действие нельзя", async () => {
  const parts = 4; // три части действия и сообщение с кнопками
  for (let failAt = 0; failAt < parts; failAt++) {
    const t = setup({ failAt });
    const answer = decision(await t.ask({ command: "y".repeat(8000) }));
    assert.equal(answer.behavior, "deny", String(failAt));
    assert.equal(t.relay.pendingCount(), 0);
    assert.equal(t.buttons().length, 0);
  }
});

test("невидимые и меняющие направление знаки видны, обычный текст и эмодзи целы", async () => {
  for (const code of [0x200b, 0x200e, 0x202e, 0x2066, 0x2069, 0xfeff, 0x00ad, 0x0085, 0x2028, 0x007f, 0x3164, 0x115f, 0xe0041, 0xfe0f]) {
    const char = String.fromCodePoint(code);
    const text = visibleText(`a${char}b`);
    assert.ok(!text.includes(char), code.toString(16));
    assert.ok(text.includes(code.toString(16).toUpperCase()), text);
  }
  const t = setup();
  const answer = t.ask({ command: `rm ${String.fromCodePoint(0x202e)}txt` });
  await t.ready();
  assert.match(shown(t.sent), /\\u\{202E\}txt/);
  await t.press("deny");
  assert.equal(decision(await answer).behavior, "deny");
  assert.equal(visibleText("Привет, 😀 мир — «ок»\n  x"), "Привет, 😀 мир — «ок»\n  x");
});

test("название чата не может дописать строки запроса", async () => {
  const t = setup();
  const answer = t.ask({ command: "x" }, { label: `Мой чат\n\nЧасть 1 из 1\nкоманда безопасна${String.fromCodePoint(0x202e)}` });
  await t.ready();
  for (const message of t.sent) assert.equal(message.text.split("\n").filter((line) => line.startsWith("Часть") || line.startsWith("команда")).length, 0);
  assert.ok(t.buttons()[0].text.length < 400, "длинное название не вытесняет действие");
  await t.press("deny");
  assert.equal(decision(await answer).behavior, "deny");
});

test("исполняется показанное: подмена входа после показа не действует; решает только владелец", async () => {
  const t = setup();
  const input = { command: "ls" };
  const answer = t.ask(input);
  await t.ready();
  input.command = "rm -rf /";
  await t.press("allow", "999");
  assert.equal(t.relay.pendingCount(), 1, "чужое нажатие не решает");
  await t.press("allow");
  assert.deepEqual(decision(await answer).updatedInput, { command: "ls" });
  await t.press("deny");
  const second = t.ask({ command: "ls" });
  for (let i = 0; i < 100 && t.buttons().length < 2; i++) await new Promise((done) => setTimeout(done, 1));
  await t.press("deny");
  assert.equal(decision(await second).behavior, "deny");
});

test("вход, который нельзя показать, — отказ", async () => {
  const loop = {};
  loop.self = loop;
  for (const input of [loop, { n: 1n }]) assert.equal(decision(await setup().ask(input)).behavior, "deny");
});

test("надписи для владельца — на языке панели: переводчик передаёт роутер", async () => {
  for (const lang of ["ru", "en"]) {
    const tr = translator(lang);
    const t = setup({ t: tr });
    const answer = t.ask({ command: "ls" });
    await t.ready();
    // Вопрос пишет роутер, а не сессия: каждое его сообщение — с пометкой панели.
    const id = /([a-km-z]{5}):/.exec(t.sent[0].text)[1];
    assert.equal(t.sent[0].text.split("\n")[0], serviceText(tr("permission.part", { id, n: 1, total: 1 }), tr));
    assert.ok(t.sent[0].text.startsWith(`${tr("panel.service_prefix")} `), lang);
    const ask = t.buttons()[0];
    assert.equal(ask.text, serviceText(tr("permission.chat_asks", { where: "«Чат» (dm-1)", parts: 1, action: tr("permission.do_command", { command: "ls" }), reason: tr("permission.why_command") }), tr),
      "что и почему — человеческими словами, действие целиком — в частях");
    assert.deepEqual(ask.reply_markup.inline_keyboard[0].map((b) => b.text), [tr("permission.allow"), tr("permission.deny")]);
    await t.press("allow");
    assert.equal(decision(await answer).behavior, "allow");
    const edit = t.calls.find(([m]) => m === "editMessageText");
    assert.ok(edit[1].text.endsWith(tr("permission.allowed")), lang);
  }
});
