// Заглушка в конце хода Codex: агент ответил коллеге письмом — «без текстового ответа»
// в чат не уходит; ход совсем без ответа — уходит, как прежде.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { finalFallbackKey } from "../codex-bridge/final-reply.mjs";

test("ход без ответа — заглушка; файлы — их заглушки", () => {
  assert.equal(finalFallbackKey({}), "codex.final.empty");
  assert.equal(finalFallbackKey({ sent: 1 }), "codex.final.file_sent");
  assert.equal(finalFallbackKey({ midTurnDeliveries: true, spoke: true }), "codex.final.file_sent");
  assert.equal(finalFallbackKey({ skipped: 2 }), "codex.final.file_already");
});

test("агент уже ответил письмом, опросом или промежуточным текстом — заглушки нет", () => {
  assert.equal(finalFallbackKey({ spoke: true }), null);
});

test("мост отмечает письмо агенту панели и не шлёт пустой текст", () => {
  const bridge = readFileSync(new URL("../codex-bridge/bridge.mjs", import.meta.url), "utf8");
  assert.match(bridge, /reply\.success && args\?\.action === "send" && context\) context\.spoke = true/);
  assert.match(bridge, /if \(text\) \{\s*await sendLongText\(context\.chatId, text/);
});
