// Опрос в Telegram (16.12.2026): общая проверка аргументов, плагин Claude (правка poll v1,
// исполнением в bun) и мост Codex. Роутер чатов — в test-chat-router.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { POLL_MARK, applyPollPatch, pluginServerFiles } from "../console-core/plugin-reply-patch.mjs";
import { pollPayload, pollResultText } from "../console-core/telegram-poll.mjs";
import { executeChatTool } from "../codex-bridge/telegram-chat-tools.mjs";
import { chatLogFile, createChatLog } from "../console-core/chat-log.mjs";

test("аргументы: обычный, викторина, несколько ответов; неверное — понятный отказ", () => {
  assert.deepEqual(pollPayload({ question: " Когда? ", options: ["утром", " вечером "] }),
    { question: "Когда?", options: [{ text: "утром" }, { text: "вечером" }], is_anonymous: true });
  assert.deepEqual(pollPayload({ question: "2+2", options: ["3", "4"], quiz: 2, explanation: "просто", anonymous: false }),
    { question: "2+2", options: [{ text: "3" }, { text: "4" }], is_anonymous: false, type: "quiz", correct_option_id: 1, explanation: "просто" });
  assert.equal(pollPayload({ question: "q", options: ["a", "b"], multiple: true }).allows_multiple_answers, true);
  assert.deepEqual(pollPayload({ question: "q", options: '["a","b"]' }).options, [{ text: "a" }, { text: "b" }], "варианты строкой JSON");
  assert.throws(() => pollPayload({ question: "", options: ["a", "b"] }), /question пустой/);
  assert.throws(() => pollPayload({ question: "q", options: ["a"] }), /от 2 до 12/);
  assert.throws(() => pollPayload({ question: "q", options: Array.from({ length: 13 }, (_, i) => `v${i}`) }), /от 2 до 12/);
  assert.throws(() => pollPayload({ question: "q", options: ["a", " "] }), /пустой вариант/);
  assert.throws(() => pollPayload({ question: "q", options: ["a", "x".repeat(101)] }), /длиннее 100/);
  assert.throws(() => pollPayload({ question: "q", options: ["a", "b"], quiz: 3 }), /от 1 до 2/);
  assert.throws(() => pollPayload({ question: "q", options: ["a", "b"], quiz: 1, multiple: true }), /multiple/);
  assert.throws(() => pollPayload({ question: "q", options: ["a", "b"], explanation: "x" }), /только у викторины/);
});

test("итоги: голоса по вариантам", () => {
  const text = pollResultText({ question: "Q", options: [{ text: "a", voter_count: 2 }, { text: "b", voter_count: 0 }], total_voter_count: 2, is_closed: true, type: "regular" });
  assert.match(text, /опрос закрыт[\s\S]*проголосовало: 2[\s\S]*1\. a \(голосов: 2\)\n2\. b \(голосов: 0\)/);
});

test("Codex: TelegramPoll в чат хода; TelegramStopPoll — только свой опрос", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-codex-poll-"));
  try {
    const chatLog = createChatLog({ fileFor: (id) => chatLogFile(dir, id) });
    const chat = { id: 42 };
    chatLog.received({ message_id: 1, date: 1, chat, from: { id: 42, first_name: "A" }, text: "сделай опрос" });
    const calls = [];
    const telegram = async (method, payload) => {
      calls.push([method, payload]);
      if (method === "sendPoll") {
        const result = { message_id: 5, date: 2, chat, poll: { id: "p", question: payload.question, options: payload.options.map((o) => ({ text: o.text, voter_count: 0 })) } };
        chatLog.called(method, payload, result);
        return { ok: true, result };
      }
      return { ok: true, result: { question: "Q", options: [{ text: "a", voter_count: 1 }, { text: "b", voter_count: 0 }], is_closed: true, total_voter_count: 1, type: "regular" } };
    };
    const call = (name, args) => executeChatTool(name, args, { context: { chatId: "42", threadId: "t", replyTo: 1 }, threadId: "t", chatLog, telegram });
    assert.match(await call("TelegramPoll", { question: "Q", options: ["a", "b"] }), /опрос отправлен \(id: 5\); итоги — TelegramStopPoll/);
    assert.deepEqual(calls[0], ["sendPoll", { chat_id: "42", question: "Q", options: [{ text: "a" }, { text: "b" }], is_anonymous: true }]);
    await assert.rejects(call("TelegramPoll", { question: "Q", options: ["a"] }), /от 2 до 12/);
    await assert.rejects(call("TelegramStopPoll", { messageId: "1" }), /не твоё/);
    assert.match(await call("TelegramStopPoll", { messageId: "5" }), /опрос закрыт[\s\S]*1\. a \(голосов: 1\)/);
    assert.deepEqual(calls.at(-1), ["stopPoll", { chat_id: "42", message_id: 5 }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Плагин: настоящий server.ts после правки, ветки send_poll/stop_poll исполняются в bun.
const installed = pluginServerFiles(homedir())[0];
const hasPlugin = Boolean(installed && existsSync(installed));
let bun = null;
for (const candidate of ["bun", join(homedir(), ".bun", "bin", "bun.exe"), join(homedir(), ".bun", "bin", "bun")]) {
  try { execFileSync(candidate, ["--version"], { stdio: "ignore" }); bun = candidate; break; } catch { /* дальше */ }
}

function patched() {
  const src = readFileSync(installed, "utf8");
  const r = applyPollPatch(src);
  assert.ok(["patched", "already"].includes(r.state), r.state);
  return r.text.replaceAll("\r\n", "\n");
}

test("плагин: правка ставится один раз, инструменты описаны и всегда перед агентом", { skip: hasPlugin ? false : "плагин не установлен" }, () => {
  const out = patched();
  assert.equal((out.match(new RegExp(POLL_MARK, "g")) ?? []).length, 1);
  assert.match(out, /name: 'send_poll',\n {6}_meta: \{ 'anthropic\/alwaysLoad': true \}/);
  assert.match(out, /name: 'stop_poll',/);
  assert.equal(applyPollPatch(out).state, "already");
  assert.equal(applyPollPatch("const x = 1\n").state, "no-anchor", "чужой файл не трогается");
});

function runPlugin(source, calls) {
  const start = source.indexOf(`      // ${POLL_MARK}`);
  const end = source.indexOf("      case 'react': {", start);
  assert.ok(start > 0 && end > start, "ветка опроса найдена");
  const harness = `
const calls: any[] = []
const bot = { api: { raw: {
  sendPoll: async (p: any) => { calls.push(['sendPoll', p]); return { message_id: 77 } },
  stopPoll: async (p: any) => { calls.push(['stopPoll', p]); return { question: 'Q', options: [{ text: 'a', voter_count: 3 }], is_closed: true, total_voter_count: 3, type: 'regular' } },
} } }
const assertAllowedChat = (id: string) => { if (id !== '1') throw new Error('chat ' + id + ' is not allowlisted') }
async function handle(req: any) {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  switch (req.params.name) {
${source.slice(start, end)}
    default: return null
  }
}
const out: any[] = []
for (const req of ${JSON.stringify(calls)}) {
  try { out.push((await handle({ params: req }))?.content?.[0]?.text) } catch (err) { out.push('ERROR ' + (err as Error).message) }
}
console.log(JSON.stringify({ calls, out }))
`;
  const dir = mkdtempSync(join(tmpdir(), "plugin-poll-"));
  try {
    const file = join(dir, "h.ts");
    writeFileSync(file, harness);
    const chatLogModule = fileURLToPath(new URL("../console-core/chat-log.mjs", import.meta.url));
    const r = spawnSync(bun, ["run", file], { encoding: "utf8", env: { ...process.env, AGENT_CONSOLE_CHAT_LOG_MODULE: chatLogModule } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").at(-1));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("плагин: send_poll и stop_poll исполняются; чужой чат и неверные варианты — отказ", { skip: !hasPlugin ? "плагин не установлен" : !bun ? "нет bun" : false }, () => {
  const r = runPlugin(patched(), [
    { name: "send_poll", arguments: { chat_id: "1", question: "Q", options: ["a", "b"], multiple: true } },
    { name: "send_poll", arguments: { chat_id: "2", question: "Q", options: ["a", "b"] } },
    { name: "send_poll", arguments: { chat_id: "1", question: "Q", options: ["a"] } },
    { name: "stop_poll", arguments: { chat_id: "1", message_id: "77" } },
  ]);
  assert.deepEqual(r.calls, [
    ["sendPoll", { chat_id: "1", question: "Q", options: [{ text: "a" }, { text: "b" }], is_anonymous: true, allows_multiple_answers: true }],
    ["stopPoll", { chat_id: "1", message_id: 77 }],
  ]);
  assert.match(r.out[0], /опрос отправлен \(id: 77\)/);
  assert.match(r.out[1], /not allowlisted/);
  assert.match(r.out[2], /от 2 до 12/);
  assert.match(r.out[3], /опрос закрыт[\s\S]*1\. a \(голосов: 3\)/);
});
