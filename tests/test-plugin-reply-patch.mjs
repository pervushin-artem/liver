// Вставка контекста ответа в server.ts Telegram-плагина: ставится один раз, на чужом
// виде файла не трогает его, понимает CRLF.
import test from "node:test";
import assert from "node:assert/strict";

import { PATCH_MARK, applyReplyPatch } from "../console-core/plugin-reply-patch.mjs";
import { PLUGIN_SERVER, pluginSkip } from "./helpers/plugin.mjs";

const SRC = [
  "function safeName(s) { return s }",
  "      meta: {",
  "        chat_id,",
  "        ...(imagePath ? { image_path: imagePath } : {}),",
  "      },",
  "",
].join("\n");

test("вставка ставится один раз и после якоря", () => {
  const first = applyReplyPatch(SRC);
  assert.equal(first.state, "patched");
  assert.ok(first.text.indexOf(PATCH_MARK) > first.text.indexOf("image_path: imagePath"));
  assert.match(first.text, /reply_to_message_id/);
  assert.equal(applyReplyPatch(first.text).state, "already");
});

test("CRLF: вставка с тем же концом строки", () => {
  const r = applyReplyPatch(SRC.replaceAll("\n", "\r\n"));
  assert.equal(r.state, "patched");
  assert.ok(!/[^\r]\n/.test(r.text), "нет одиночных \n");
});

test("якоря нет или нет safeName — файл не трогается", () => {
  assert.equal(applyReplyPatch("const x = 1\n").state, "no-anchor");
  assert.equal(applyReplyPatch(SRC.replace("function safeName", "function other")).state, "no-anchor");
});

test("старая вставка (v1, без строки конца) заменяется новой, а не дублируется", () => {
  const v1 = SRC.replace("        ...(imagePath ? { image_path: imagePath } : {}),\n",
    "        ...(imagePath ? { image_path: imagePath } : {}),\n        // agent-console: reply context (x)\n        ...(() => {\n          return {}\n        })(),\n");
  const r = applyReplyPatch(v1);
  assert.equal(r.state, "updated");
  assert.equal((r.text.match(/agent-console: reply context/g) ?? []).length, 2, "одна вставка: строка начала и строка конца");
  assert.match(r.text, /forwarded_from/);
  assert.equal(applyReplyPatch(r.text).state, "already");
});

// Подпись к файлу в плагине: на настоящем server.ts, если он установлен.
import { readFileSync } from "node:fs";
import { applyCaptionPatch, CAPTION_MARK } from "../console-core/plugin-reply-patch.mjs";
const installed = PLUGIN_SERVER;
test("подпись: все якоря в установленном плагине находятся, правка одна", { skip: pluginSkip() }, () => {
  const src = readFileSync(installed, "utf8");
  const clean = src.includes(CAPTION_MARK) ? null : src;
  const r = clean ? applyCaptionPatch(clean) : { state: "patched", text: src };
  assert.equal(r.state, "patched");
  // + по одному упоминанию в ветках видео и альбома, если плагин уже дополнен ими.
  assert.equal((r.text.match(/captionFirst/g) ?? []).length, (src.includes("agent-console: video v") ? 5 : 4) + (src.includes("agent-console: album v") ? 1 : 0) + (src.includes("agent-console: animation v") ? 1 : 0), "объявление, цикл текста, фото, документ");
  assert.equal(applyCaptionPatch(r.text).state, "already");
  assert.equal(applyCaptionPatch("const x = 1\n").state, "no-anchor", "чужой файл не трогается");
});

// Видео по выбору агента (09.11.2026): параметр video в схеме, ветка sendVideo, описание.
import { applyVideoPatch, VIDEO_MARK } from "../console-core/plugin-reply-patch.mjs";
test("видео: якоря в установленном плагине находятся, правка одна; без подписи — не трогает", { skip: pluginSkip() }, () => {
  const src = readFileSync(installed, "utf8");
  if (src.includes(VIDEO_MARK)) { assert.equal(applyVideoPatch(src).state, "already"); return; }
  const base = src.includes(CAPTION_MARK) ? src : applyCaptionPatch(src).text;
  const r = applyVideoPatch(base);
  assert.ok(["patched", "updated"].includes(r.state), r.state);
  assert.ok(r.text.includes("enum: ['video', 'file', 'both'"), "параметр video в схеме");
  assert.ok(!/default/i.test(r.text.slice(r.text.indexOf("video: {"), r.text.indexOf("video: {") + 600)), "способы равноправны: «по умолчанию» в описании нет");
  assert.ok(r.text.includes("bot.api.sendVideo("), "ветка sendVideo");
  assert.ok(r.text.includes("args.video === 'both'"), "исходник документом только при both");
  assert.equal(applyVideoPatch(r.text).state, "already");
  assert.equal(applyVideoPatch("const x = 1\n").state, "no-anchor", "чужой файл не трогается");
});

// Правка подписи и снятие реакции — как у моста Codex (16.12.2026).
import { applyEditPatch, EDIT_MARK } from "../console-core/plugin-reply-patch.mjs";
test("правка: подпись своего фото правится editMessageCaption, пустой emoji снимает реакцию", { skip: pluginSkip() }, () => {
  const src = readFileSync(installed, "utf8");
  const r = src.includes(EDIT_MARK) ? { state: "already", text: src } : applyEditPatch(src);
  assert.ok(["patched", "updated", "already"].includes(r.state), r.state);
  assert.match(r.text, /no text in the message[\s\S]{0,200}bot\.api\.editMessageCaption\(/);
  assert.match(r.text, /can't parse entities[\s\S]{0,120}editAs\(undefined\)/, "разметка не разобралась — обычным (поведение — tests/test-plugin-edit.mjs)");
  assert.match(r.text, /args\.emoji \? \[[\s\S]{0,120}\] : \[\]\)/);
  assert.equal(applyEditPatch(r.text).state, "already");
  assert.equal(applyEditPatch("const x = 1\n").state, "no-anchor");
  const router = readFileSync(new URL("../claude-router/router.mjs", import.meta.url), "utf8");
  // Роутер и мост Codex — общим модулем ядра (поведение — tests/test-telegram-chat-actions.mjs).
  assert.match(router, /editOwnMessage\(/, "роутер правит подпись так же");
  assert.match(router, /reaction: reactionOf\(args\.emoji\)/, "роутер снимает реакцию пустым emoji");
});
