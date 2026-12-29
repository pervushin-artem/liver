// Действия агента в чате (console-core/telegram-chat-actions.mjs) — общие у роутера чатов Claude
// и моста Codex: правка своего сообщения с откатами, реакция, имя PDF, ролики.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { ANIMATION_EXTS, PHOTO_EXTS, VIDEO_EXTS, assertHtmlFile, editOwnMessage, fileKindOf, pdfTitle, reactionOf } from "../console-core/telegram-chat-actions.mjs";
import { bridgeSource } from "./helpers/bridge-source.mjs";
import { pluginPatchSource } from "./helpers/plugin-patch-source.mjs";
import { routerSource } from "./helpers/router-source.mjs";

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

test("вид файла: .gif — анимация (sendPhoto оставил бы первый кадр), картинки — фото, ролики — видео", () => {
  assert.deepEqual([...PHOTO_EXTS], [".jpg", ".jpeg", ".png", ".webp"]);
  assert.deepEqual([...ANIMATION_EXTS], [".gif"]);
  for (const [name, kind] of [["a.gif", "animation"], ["A.GIF", "animation"], ["b.png", "photo"], ["c.jpg", "photo"], ["c.JPEG", "photo"], ["d.webp", "photo"],
    ["e.mp4", "video"], ["e.MOV", "video"], ["f.pdf", "document"], ["gif", "document"], ["dir.png/file", "document"], [null, "document"]]) {
    assert.equal(fileKindOf(name), kind, String(name));
  }
});

test("роутер, мост Codex и вставка плагина берут действия из ядра, своих копий нет", () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const router = routerSource;
  const tools = read("codex-bridge/telegram-chat-tools.mjs");
  const bridge = bridgeSource;
  for (const [name, src] of [["роутер", router], ["инструменты Codex", tools]]) {
    assert.match(src, /editOwnMessage\(/, name);
    assert.match(src, /reactionOf\(args\.emoji\)/, name);
    assert.match(src, /pdfTitle\(args\.name, /, name);
    assert.doesNotMatch(src, /\\p\{L\}\\p\{N\}/, `${name}: своя очистка имени PDF`);
    assert.doesNotMatch(src, /"editMessageCaption"/, `${name}: своя правка подписи`);
  }
  for (const [name, src] of [["роутер", router], ["мост Codex", bridge], ["вставка плагина", pluginPatchSource]]) {
    assert.doesNotMatch(src, /const VIDEO_EXTS =/, `${name}: свой список роликов`);
  }
  // Отправка файлов моста Codex — корень telegram-file-reply.mjs и его модули.
  const codexFiles = ["telegram-file-reply.mjs", "telegram-file-reply-common.mjs", "telegram-album-reply.mjs", "telegram-pending-files.mjs"].map((name) => read(`codex-bridge/${name}`)).join("\n");
  // Свой список картинок — только у плагина: якорь на его исходный список, вставка пишет список
  // ядра (равенство — tests/test-plugin-album.mjs).
  for (const [name, src] of [["роутер", router], ["мост Codex", bridge], ["файлы Codex", codexFiles]]) {
    assert.doesNotMatch(src, /\[\s*["']\.jpe?g["'],/, `${name}: свой список картинок`);
  }
  assert.match(router, /fileKindOf\(snap\.fileName\)/, "роутер: вид файла — из ядра");
  assert.match(bridge, /fileKindOf\(preparedFile\.fileName\)/, "мост Codex: вид файла — из ядра");
  assert.match(codexFiles, /fileKindOf\(fileName\) === "photo"/, "альбом Codex — те же фото");
  assert.doesNotMatch(bridge, /function splitText\(/, "мост Codex делит текст общим chunkText");
  assert.match(bridge, /chunkText\(String\(text\), 3900, "newline", \{ markdownV2: options\.format === "markdownv2" \}\)/);
});
