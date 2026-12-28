// Действия агента в чате (console-core/telegram-chat-actions.mjs) — общие у роутера чатов Claude
// и моста Codex: правка своего сообщения с откатами, реакция, имя PDF, ролики.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { VIDEO_EXTS, assertHtmlFile, editOwnMessage, pdfTitle, reactionOf } from "../console-core/telegram-chat-actions.mjs";

/** Bot API понарошку: fail(method, payload) → текст ошибки или null. */
function fakeCall(fail = () => null) {
  const calls = [];
  const call = async (method, payload) => {
    calls.push([method, payload.parse_mode ?? "plain"]);
    const error = fail(method, payload);
    if (error) throw new Error(`Telegram ${method} failed: Bad Request: ${error}`);
    return { message_id: payload.message_id };
  };
  return { calls, call };
}

test("правка: текст, подпись файла на «no text», разметка — обычным на «can't parse entities»", async () => {
  const plain = fakeCall();
  assert.deepEqual(await editOwnMessage(plain.call, { chatId: "1", messageId: 5, text: "a" }), { message_id: 5 });
  assert.deepEqual(plain.calls, [["editMessageText", "plain"]]);

  const caption = fakeCall((m) => (m === "editMessageText" ? "there is no text in the message to edit" : null));
  await editOwnMessage(caption.call, { chatId: "1", messageId: 5, text: "a" });
  assert.deepEqual(caption.calls, [["editMessageText", "plain"], ["editMessageCaption", "plain"]]);

  const known = fakeCall();
  await editOwnMessage(known.call, { chatId: "1", messageId: 5, text: "a", media: true });
  assert.deepEqual(known.calls, [["editMessageCaption", "plain"]], "подпись известна — сразу editMessageCaption");

  const markup = fakeCall((m, p) => (p.parse_mode ? "can't parse entities: x" : null));
  await editOwnMessage(markup.call, { chatId: "1", messageId: 5, text: "a.b", parseMode: "MarkdownV2" });
  assert.deepEqual(markup.calls, [["editMessageText", "MarkdownV2"], ["editMessageText", "plain"]]);

  const both = fakeCall((m, p) => (m === "editMessageText" ? "no text in the message" : p.parse_mode ? "can't parse entities" : null));
  await editOwnMessage(both.call, { chatId: "1", messageId: 5, text: "a.b", parseMode: "MarkdownV2" });
  assert.deepEqual(both.calls.at(-1), ["editMessageCaption", "plain"], "подпись с неразобранной разметкой — обычной подписью");

  const other = fakeCall(() => "message to edit not found");
  await assert.rejects(editOwnMessage(other.call, { chatId: "1", messageId: 5, text: "a", parseMode: "MarkdownV2" }), /not found/);
  assert.equal(other.calls.length, 1, "другая ошибка — без повторов");
});

test("реакция, имя PDF, HTML и ролики", () => {
  assert.deepEqual(reactionOf(" 👍 "), [{ type: "emoji", emoji: "👍" }]);
  assert.deepEqual(reactionOf(""), [], "пустой emoji снимает реакцию");
  assert.deepEqual(reactionOf(undefined), []);
  assert.equal(pdfTitle("../Отчёт: итог.pdf", "page.html"), "_Отчёт_ итог");
  assert.equal(pdfTitle("...", "page.html"), "page", "из точек — имя HTML");
  assert.equal(pdfTitle(" имя .pdf", "p.htm"), "имя");
  assert.equal(pdfTitle(" .env", "p.html"), "env", "не скрытый файл");
  assert.equal(pdfTitle(". ..secret.key", "p.html"), "secret.key");
  assert.equal(pdfTitle("x.pdf ", "p.html"), "x", "без двойного .pdf");
  assert.equal(pdfTitle("x".repeat(200), "p.html").length, 80);
  assert.doesNotThrow(() => assertHtmlFile("a.HTM"));
  assert.throws(() => assertHtmlFile("a.txt"), /нужен файл \.html/);
  assert.deepEqual([...VIDEO_EXTS], [".mp4", ".m4v", ".mov"]);
});

test("роутер, мост Codex и вставка плагина берут действия из ядра, своих копий нет", () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const router = read("claude-router/router.mjs");
  const tools = read("codex-bridge/telegram-chat-tools.mjs");
  const bridge = read("codex-bridge/bridge.mjs");
  for (const [name, src] of [["роутер", router], ["инструменты Codex", tools]]) {
    assert.match(src, /editOwnMessage\(/, name);
    assert.match(src, /reactionOf\(args\.emoji\)/, name);
    assert.match(src, /pdfTitle\(args\.name, /, name);
    assert.doesNotMatch(src, /\\p\{L\}\\p\{N\}/, `${name}: своя очистка имени PDF`);
    assert.doesNotMatch(src, /"editMessageCaption"/, `${name}: своя правка подписи`);
  }
  for (const [name, src] of [["роутер", router], ["мост Codex", bridge], ["вставка плагина", read("console-core/plugin-reply-patch.mjs")]]) {
    assert.doesNotMatch(src, /const VIDEO_EXTS =/, `${name}: свой список роликов`);
  }
  assert.doesNotMatch(bridge, /function splitText\(/, "мост Codex делит текст общим chunkText");
  assert.match(bridge, /chunkText\(String\(text\), 3900, "newline"\)/);
});
