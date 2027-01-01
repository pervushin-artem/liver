// Исход отправки в Telegram (console-core/telegram-delivery.mjs): повтор другим видом — только после
// явного отказа; оборвавшийся ответ говорит агенту, что уже в чате; предел ответов тратит только
// ушедшее. Роутер чатов — настоящий, обрыв делает поддельный Bot API. То же у плагина —
// tests/test-plugin-album.mjs, у моста Codex — tests/test-telegram-upload.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { partialReplyText, telegramNotSent, telegramRefused } from "../console-core/telegram-delivery.mjs";
import { TelegramError } from "../console-core/telegram-api.mjs";
import { translator } from "../console-core/i18n.mjs";
import { DO, OWNER, dm, grp, setup, waitFor } from "./helpers/chat-router.mjs";

const fetchFailed = (code) => new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code }) });
const grammyHttp = (code) => Object.assign(new Error("Network request failed"), { error: Object.assign(new Error("x"), { code }) });

test("отказ Telegram — только 4xx; 5xx, ответ без разбора и обрыв — сообщение могло дойти", () => {
  for (const error of [new TelegramError("sendVideo", 400, { error_code: 400 }), new TelegramError("sendVideo", 413, {}), { error_code: 403 }, { telegramHttpStatus: 429 }]) {
    assert.equal(telegramRefused(error), true, JSON.stringify(error));
    assert.equal(telegramNotSent(error), true);
  }
  for (const error of [new TelegramError("sendVideo", 502, {}), new TelegramError("sendVideo", 200, {}), { error_code: 500 }, fetchFailed("ECONNRESET"), grammyHttp("ECONNRESET"), new Error("Bad Request"), undefined]) {
    assert.equal(telegramRefused(error), false, String(error));
    assert.equal(telegramNotSent(error), false, String(error));
  }
  for (const error of [fetchFailed("ECONNREFUSED"), grammyHttp("ENOTFOUND"), grammyHttp("ConnectionRefused")]) {
    assert.equal(telegramRefused(error), false);
    assert.equal(telegramNotSent(error), true, "соединения не было — не ушло");
  }
});

test("текст оборвавшегося ответа: на обоих языках, с номерами; ничего не ушло и это известно — просто причина", () => {
  for (const lang of ["ru", "en"]) {
    const t = translator(lang);
    assert.equal(partialReplyText(t, [], { error_code: 400, toString: () => "отказ" }), "отказ");
    const text = partialReplyText(t, [5, 6], fetchFailed("ECONNRESET"));
    assert.match(text, /2 .*5, 6/);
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
