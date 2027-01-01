// Исход отправки в Telegram (console-core/telegram-delivery.mjs): повтор другим видом — только после
// явного отказа; оборвавшийся ответ говорит агенту, что уже в чате; предел ответов тратит только
// ушедшее. Роутер чатов — настоящий, обрыв делает поддельный Bot API. То же у плагина —
// tests/test-plugin-album.mjs, у моста Codex — tests/test-telegram-upload.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { leftInChat, leftInChatText, partialReplyText, telegramFileRejected, telegramNotSent } from "../console-core/telegram-delivery.mjs";
import { TelegramError } from "../console-core/telegram-api.mjs";
import { translator } from "../console-core/i18n.mjs";
import { DO, OWNER, dm, grp, setup, waitFor } from "./helpers/chat-router.mjs";

const fetchFailed = (code) => new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code }) });
const grammyHttp = (code) => Object.assign(new Error("Network request failed"), { error: Object.assign(new Error("x"), { code }) });

test("точно не ушло — 4xx и несостоявшееся соединение; другой вид — только после 400 и 413", () => {
  for (const error of [new TelegramError("sendVideo", 400, { error_code: 400 }), new TelegramError("sendVideo", 413, {}), { error_code: 403 }, { telegramHttpStatus: 429 }]) {
    assert.equal(telegramNotSent(error), true, JSON.stringify(error));
  }
  for (const [status, fits] of [[400, true], [413, true], [401, false], [403, false], [429, false], [502, false]]) {
    for (const error of [new TelegramError("sendVideo", status, {}), { error_code: status }, { telegramHttpStatus: status }]) assert.equal(telegramFileRejected(error), fits, String(status));
  }
  const left = leftInChat(new TelegramError("sendVideo", 400, { description: "Bad Request" }), [7]);
  assert.deepEqual([telegramFileRejected(left), telegramNotSent(left), left.sentIds], [false, false, [7]], "в чате что-то осталось — ни отказ, ни «не ушло»");
  assert.match(left.message, /Bad Request/);
  for (const error of [new TelegramError("sendVideo", 502, {}), new TelegramError("sendVideo", 200, {}), { error_code: 500 }, fetchFailed("ECONNRESET"), grammyHttp("ECONNRESET"), new Error("Bad Request"), undefined]) {
    assert.equal(telegramNotSent(error), false, String(error));
  }
  for (const error of [fetchFailed("ECONNREFUSED"), grammyHttp("ENOTFOUND"), grammyHttp("ConnectionRefused")]) {
    assert.equal(telegramFileRejected(error), false);
    assert.equal(telegramNotSent(error), true, "соединения не было — не ушло");
  }
});

test("текст оборвавшегося ответа: на обоих языках, с номерами; ничего не ушло и это известно — просто причина", () => {
  for (const lang of ["ru", "en"]) {
    const t = translator(lang);
    assert.equal(partialReplyText(t, [], { error_code: 400, toString: () => "отказ" }), "отказ");
    const text = partialReplyText(t, [5, 6], fetchFailed("ECONNRESET"));
    assert.match(text, /2 .*5, 6/);
    const left = leftInChatText(t, leftInChat(new Error("обрыв"), [7]));
    assert.match(left, /id: 7.*обрыв/);
    assert.doesNotMatch(left, /\{\w+\}/, "все места заполнены");
    assert.match(text, /fetch failed/);
    assert.ok(text.includes(t("telegram.reply_unconfirmed")));
    assert.doesNotMatch(text, /\{\w+\}/, "все места заполнены");
    assert.ok(!partialReplyText(t, [5], fetchFailed("ECONNREFUSED")).includes(t("telegram.reply_unconfirmed")));
  }
});

const turnWith = (t, count, mark) => waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === count && e.text.includes(mark)), 60_000, `ход «${mark}»`);

test("роутер: видео документом — только после отказа; после обрыва и 5xx второй раз не уходит", async () => {
  const t = await setup();
  try {
    const video = join(t.workDir, "a.mp4");
    writeFileSync(video, "fake mp4");
    const reply = (mark) => dm(OWNER, DO({ call: "reply", args: { text: mark, files: [video], video: "video" } }));
    for (const how of ["drop", "gateway"]) {
      t.api.failMethod("sendVideo", how);
      t.api.push(reply(how));
      const [result] = (await turnWith(t, 1, how)).results;
      assert.equal(result.isError, true);
      assert.equal(t.api.sent("sendDocument").length, 0, `${how}: документом не ушло`);
      assert.ok(["ru", "en"].some((lang) => result.text.includes(translator(lang)("telegram.reply_unconfirmed"))), result.text);
    }
    assert.equal(t.api.sent("sendVideo").length, 2, "по одной отправке на вызов");
    t.api.failMethod("sendVideo", "refuse");
    t.api.push(reply("refuse"));
    assert.equal((await turnWith(t, 1, "refuse")).results[0].isError, false);
    assert.deepEqual(t.api.sent("sendDocument").map((b) => [b.fileName, b.caption]), [["a.mp4", "refuse"]], "отказ — документом, подпись с ним");
  } finally { await t.close(); }
});

test("роутер: альбом после 5xx по одной не уходит", async () => {
  const t = await setup();
  try {
    const files = ["a.png", "b.png"].map((n) => join(t.workDir, n));
    for (const f of files) writeFileSync(f, "fake");
    t.api.failMethod("sendMediaGroup", "gateway");
    t.api.push(dm(OWNER, DO({ call: "reply", args: { text: "альбом", files } })));
    assert.equal((await turnWith(t, 1, "альбом")).results[0].isError, true);
    assert.equal(t.api.sent("sendPhoto").length, 0);
  } finally { await t.close(); }
});

test("роутер: оборвалось на третьей части — в ошибке номера ушедших, они свои и в ленте чата", async () => {
  const t = await setup();
  try {
    t.api.failMethod("sendMessage", "drop", 2);
    const long = Array.from({ length: 4 }, (_, i) => `${i}`.repeat(4000)).join("\n");
    t.api.push(dm(OWNER, DO({ call: "reply", args: { text: long } })));
    const [result] = (await turnWith(t, 1, "0000")).results;
    assert.equal(result.isError, true);
    assert.equal(t.api.sent("sendMessage").length, 3, "после обрыва отправка остановилась");
    const ids = /(\d{4}), (\d{4})/.exec(result.text);
    assert.ok(ids, result.text);
    assert.deepEqual(t.router.store.owned(`dm-${OWNER}`).messages.slice(-2), ids.slice(1), "ушедшие части — свои: их можно править");
    assert.match(readFileSync(t.router.store.paths(`dm-${OWNER}`).history, "utf8"), /ушло не полностью/);
  } finally { await t.close(); }
});

test("роутер: неудачный вызов не тратит предел ответов, неподтверждённый — тратит", async () => {
  const t = await setup({ spec: { chatRouting: { idleMinutes: 10, maxLiveChats: 3, botLoop: { debounceMs: 0, replyBurst: 2 } } } });
  try {
    const bad = DO({ call: "reply", args: { text: "x", reply_to: 999999 } });
    t.api.failMethod("sendMessage", "refuse");
    t.api.push(grp([bad, bad, bad, DO({ call: "reply", args: { text: "отказ" } }), "ПЕРВЫЙ"].join("\n")));
    const first = await turnWith(t, 4, "ПЕРВЫЙ");
    assert.ok(first.results.every((r) => r.isError && !/предел/.test(r.text)), JSON.stringify(first.results));
    t.api.failMethod("sendMessage", "drop");
    t.api.push(grp([DO({ call: "reply", args: { text: "обрыв" } }), "ВТОРОЙ"].join("\n")));
    await turnWith(t, 1, "ВТОРОЙ");
    t.api.failMethod("sendMessage", null);
    t.api.push(grp([DO({ call: "reply", args: { text: "дошло" } }), DO({ call: "reply", args: { text: "сверх" } }), "ТРЕТИЙ"].join("\n")));
    const third = await turnWith(t, 2, "ТРЕТИЙ");
    assert.equal(third.results[0].isError, false, third.results[0].text);
    assert.match(third.results[1].text, /предел/);
  } finally { await t.close(); }
});

test("роутер: 429 и 403 на видео и альбом — ошибка, другим видом не уходит", async () => {
  const t = await setup();
  try {
    const files = ["a.mp4", "a.png", "b.png"].map((n) => join(t.workDir, n));
    for (const f of files) writeFileSync(f, "fake");
    for (const status of [429, 403]) {
      for (const method of ["sendVideo", "sendMediaGroup"]) t.api.failMethod(method, status);
      t.api.push(dm(OWNER, [DO({ call: "reply", args: { text: "v", files: files.slice(0, 1), video: "video" } }), DO({ call: "reply", args: { text: "a", files: files.slice(1) } }), `КОД ${status}`].join("\n")));
      const { results } = await turnWith(t, 2, `КОД ${status}`);
      assert.ok(results.every((r) => r.isError), JSON.stringify(results));
    }
    assert.deepEqual([t.api.sent("sendDocument").length, t.api.sent("sendPhoto").length], [0, 0]);
  } finally { await t.close(); }
});

test("роутер: ролик без размеров остался, второй не ушёл — номер первого у агента и среди своих, документа нет", async () => {
  const t = await setup();
  try {
    const video = join(t.workDir, "a.mp4");
    writeFileSync(video, "не видео: размеров не будет");
    for (const how of ["drop", "refuse"]) {
      t.api.failMethod("sendVideo", how, 1);
      t.api.failMethod("deleteMessage", "refuse");
      t.api.push(dm(OWNER, `${DO({ call: "reply", args: { text: how, files: [video], video: "video" } })}\nОСТАЛСЯ ${how}`));
      const [result] = (await turnWith(t, 1, `ОСТАЛСЯ ${how}`)).results;
      assert.equal(result.isError, true);
      const id = String(t.api.sent("deleteMessage").at(-1).message_id);
      assert.ok(result.text.includes(id), result.text);
      assert.ok(t.router.store.owned(`dm-${OWNER}`).messages.includes(id), "оставшийся ролик — свой: его можно удалить");
    }
    assert.equal(t.api.sent("sendDocument").length, 0);
  } finally { await t.close(); }
});

test("роутер: неподтверждённый ответ или опрос — без напоминания «ничего не отправлено»; отказ — с ним", async () => {
  const t = await setup();
  try {
    const turns = () => t.turns().filter((e) => e.ev === "turn").map((e) => e.text);
    const isReminder = (text) => /ничего не отправлено/.test(text);
    const poll = DO({ call: "send_poll", args: { question: "?", options: ["да", "нет"] } });
    for (const [method, action] of [["sendMessage", DO({ call: "reply", args: { text: "ответ" } })], ["sendPoll", poll]]) {
      t.api.failMethod(method, "drop");
      t.api.push(dm(OWNER, `${action}\nОБРЫВ ${method}`));
      assert.equal((await turnWith(t, 1, `ОБРЫВ ${method}`)).results[0].isError, true);
      assert.equal(t.api.sent(method).length, 1, `${method}: второй отправки нет`);
      t.api.failMethod(method, null);
      // Напоминание ушло бы сразу по концу хода — раньше следующего сообщения.
      t.api.push(dm(OWNER, `${DO({ call: "reply", args: { text: "дальше" } })}\nСЛЕДОМ ${method}`));
      await turnWith(t, 1, `СЛЕДОМ ${method}`);
    }
    assert.deepEqual(turns().filter(isReminder), []);
    t.api.failMethod("sendMessage", "refuse");
    t.api.push(dm(OWNER, `${DO({ call: "reply", args: { text: "ответ" } })}\nОТКАЗ`));
    await waitFor(() => turns().some(isReminder), 15_000, "напоминание после отказа");
  } finally { await t.close(); }
});
