// Копии переписки агентов в Telegram владельца (console-core/agent-mail-copy.mjs) и
// описания инструментов чата, которые Claude Code видит всегда (anthropic/alwaysLoad).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { mailResultText } from "../console-core/agent-mail.mjs";
import { sendAgentMessageShown } from "../console-core/agent-mail-copy.mjs";
import { ownerChatOf } from "../console-core/owner-chat.mjs";
import { openCodexToken, writeCodexToken } from "../console-core/codex-token.mjs";
import { writeLanguage } from "../console-core/i18n.mjs";
import { ALWAYS_LOAD_TOOLS } from "../console-core/plugin-reply-patch.mjs";
import { applyAlwaysLoadPatch } from "../console-core/plugin-patch-tools.mjs";
import { readInbox } from "../console-core/timers.mjs";

const TOKENS = { cook: "111111:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", artist: "222222:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" };
const caller = { kind: "agent", agentId: "cook" };

async function sandbox(run) {
  const dir = mkdtempSync(join(tmpdir(), "ac-mail-copy-"));
  const env = {
    ...process.env, AGENT_CONSOLE_HOME: join(dir, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "channels"), AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"),
    LIVER_DATA_DIR: join(dir, "data"), USERPROFILE: dir, HOME: dir, AGENT_CONSOLE_TEST: "1", AGENT_CONSOLE_TELEGRAM_API: "http://127.0.0.1:9",
  };
  const access = (path, allowFrom) => { mkdirSync(path, { recursive: true }); writeFileSync(join(path, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom, groups: {} })); };
  try {
    mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
      version: 1, language: "ru", projects: [{ id: "life", name: "Дом", workDir: join(dir, "w") }],
      agents: [{ id: "cook", engine: "claude", project: "life", purpose: "Повар" }, { id: "artist", engine: "codex", project: "life", purpose: "Художник" }],
    }));
    writeLanguage(env, "ru");
    access(join(dir, "channels", "cook"), ["42"]);
    access(join(dir, "codex", "artist"), ["42"]);
    const calls = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, ...body });
      return { ok: true, json: async () => ({ ok: true, result: { message_id: calls.length, date: 1, chat: { id: 42 }, text: body.text } }) };
    };
    await run({ dir, env, access, calls, fetchImpl, tokenOf: (a) => TOKENS[a.id] });
  } finally { removeTestDir(dir); }
}

test("владелец видит сообщение дословно в чатах обоих агентов, без звука, и оно в архиве чата", () => sandbox(async ({ dir, env, calls, fetchImpl, tokenOf }) => {
  const result = await sendAgentMessageShown({ to: "artist", text: "Нарисуй суп" }, { env, caller, fetchImpl, tokenOf });
  assert.deepEqual(result.hidden, []);
  const by = (id) => calls.find((c) => c.url === `http://127.0.0.1:9/bot${TOKENS[id]}/sendMessage`);
  assert.deepEqual([by("artist").chat_id, by("artist").text, by("artist").disable_notification], ["42", "📩 Сообщение от агента «Повар»\n\nНарисуй суп", true]);
  assert.equal(by("cook").text, "📤 Сообщение агенту «Художник»\n\nНарисуй суп");
  assert.match(readFileSync(join(dir, "channels", "cook", "chat-log", "42.jsonl"), "utf8"), /Нарисуй суп/);
  // У Codex архив чата — в state моста: там его читает инструмент истории чата.
  assert.match(readFileSync(join(dir, "codex", "artist", "state", "chat-log", "42.jsonl"), "utf8"), /Нарисуй суп/);
  assert.doesNotMatch(mailResultText(result), /не вышло/);
}));

test("чужой адрес Bot API из окружения — копия не уходит никуда: подмена только в тестах и на петле", async () => {
  for (const override of [{ AGENT_CONSOLE_TELEGRAM_API: "https://api.example" }, { AGENT_CONSOLE_TEST: "", AGENT_CONSOLE_TELEGRAM_API: "http://127.0.0.1:9" }]) {
    await sandbox(async ({ env, calls, fetchImpl, tokenOf }) => {
      const result = await sendAgentMessageShown({ to: "artist", text: "x" }, { env: { ...env, ...override }, caller, fetchImpl, tokenOf });
      assert.equal(calls.length, 0, JSON.stringify(override));
      assert.deepEqual(result.hidden.map((h) => h.agent).sort(), ["artist", "cook"], "обе копии не показаны");
    });
  }
});

test("длинное сообщение доходит целиком", () => sandbox(async ({ env, calls, fetchImpl, tokenOf }) => {
  const text = "я".repeat(3990) + "конец";
  await sendAgentMessageShown({ to: "artist", text: text.padEnd(4000, "!") }, { env, caller, fetchImpl, tokenOf });
  assert.ok(calls.every((c) => c.text.length <= 4096));
  assert.ok(calls.filter((c) => c.url.includes(TOKENS.cook)).map((c) => c.text).join("").endsWith("конец!!!!!"));
}));

test("несколько людей и владелец не назван — никому не показано; сообщение дошло, отправитель знает", () => sandbox(async ({ dir, env, access, calls, fetchImpl, tokenOf }) => {
  access(join(dir, "codex", "artist"), ["42", "43"]);
  assert.equal(ownerChatOf({ id: "artist", engine: "codex" }, env), "");
  const result = await sendAgentMessageShown({ to: "artist", text: "x" }, { env, caller, fetchImpl, tokenOf });
  assert.deepEqual(result.hidden.map((h) => h.agent), ["artist"]);
  assert.equal(calls.length, 1);
  assert.match(mailResultText(result), /не вышло: «Художник»/);
}));

test("Telegram недоступен: сообщение всё равно у получателя, токена в журнале нет", () => sandbox(async ({ env, tokenOf }) => {
  const result = await sendAgentMessageShown({ to: "artist", text: "x" }, {
    env, caller, tokenOf, fetchImpl: async (url) => { throw new TypeError(`fail ${url}`); },
  });
  assert.equal(result.hidden.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /AAAA|BBBB/);
  assert.ok(Array.isArray(readInbox("artist", env)));
}));

test("токен Codex: записанный панелью она же и читает", () => sandbox(async ({ env }) => {
  const dir = join(env.AGENT_CONSOLE_CODEX_CHANNELS, "artist");
  assert.equal(openCodexToken(dir, { env }), "");
  writeCodexToken(dir, TOKENS.artist, { env });
  assert.equal(openCodexToken(dir, { env }), TOKENS.artist);
}));

test("плагин: у каждого инструмента чата пометка alwaysLoad, повтор ничего не меняет, CRLF цел", () => {
  for (const eol of ["\n", "\r\n"]) {
    const source = ALWAYS_LOAD_TOOLS.map((n) => `    {\n      name: '${n}',\n      description: 'd',\n    },\n`).join("").replaceAll("\n", eol);
    const { text, state } = applyAlwaysLoadPatch(source);
    assert.equal(state, "patched");
    assert.equal(text.split("_meta: { 'anthropic/alwaysLoad': true }").length - 1, ALWAYS_LOAD_TOOLS.length);
    assert.equal(text.replaceAll("\r\n", "").includes("\n"), eol === "\n");
    assert.deepEqual(applyAlwaysLoadPatch(text), { text, state: "already" });
  }
  assert.equal(applyAlwaysLoadPatch("x").state, "no-anchor");
});

test("роутер чатов: инструменты чата — всегда, компьютер — по надобности", async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../claude-router/chat-mcp.mjs", import.meta.url))], {
    env: { ...process.env, CHAT_ROUTER_PIPE: "none", CHAT_SESSION_SECRET: "x", CHAT_COMPUTER_TOOLS: "1" }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  try {
    const line = new Promise((done) => { let s = ""; child.stdout.on("data", (d) => { s += d; if (s.includes("\n")) done(s); }); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    const tools = new Map(JSON.parse(await line).result.tools.map((t) => [t.name, t._meta?.["anthropic/alwaysLoad"] === true]));
    for (const name of ALWAYS_LOAD_TOOLS) assert.equal(tools.get(name), true, name);
    assert.equal(tools.get("computer_click"), false);
  } finally { child.kill(); }
});
