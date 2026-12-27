// Служебные сообщения моста Codex людям — на языке панели, как у Claude (16.12.2026): раньше
// они были только по-русски, а помощь при разлогине звала в PowerShell, которого нет на Mac и Linux.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { translator } from "../console-core/i18n.mjs";

const bridge = readFileSync(new URL("../codex-bridge/bridge.mjs", import.meta.url), "utf8");

test("каждый текст tr(...) моста есть по-русски и по-английски, с теми же подстановками", () => {
  const keys = [...new Set([...bridge.matchAll(/\b(?:tr|say)\("([\w.]+)"/g)].map((m) => m[1]))];
  assert.ok(keys.length >= 15, `текстов мало: ${keys.length}`);
  for (const key of keys) {
    for (const lang of ["ru", "en"]) {
      const text = translator(lang)(key, { error: "E", ids: "1", count: 2, errors: "x", model: "m", effort: "e", sandbox: "s", network: "n", approvals: "a", busy: "b", queued: 0, thread: "t", chat: "-1", detail: "d" });
      assert.ok(text && text !== key && !/\{\w+\}/.test(text), `${lang}: ${key} → ${text}`);
    }
  }
});

test("людям мост не шлёт русский текст в обход словаря; разлогин — кнопкой панели, без PowerShell", () => {
  const literal = [...bridge.matchAll(/sendText\(\s*[^,()]+,\s*["`][^"`]*[А-Яа-яЁё]/g)].map((m) => m[0].slice(0, 120));
  assert.deepEqual(literal, []);
  for (const lang of ["ru", "en"]) {
    const help = translator(lang)("codex.login.telegram");
    assert.doesNotMatch(help, /PowerShell|cmd\.exe/);
    assert.match(help, lang === "ru" ? /Подключить ChatGPT/ : /Connect ChatGPT/);
  }
  assert.equal(translator("ru")("codex.login.telegram").includes(translator("ru")("account.connect_chatgpt") ?? "-"), true, "та же надпись, что на кнопке панели");
});
