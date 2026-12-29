// Инструменты Codex наравне с Claude: реакция, правка своего сообщения, PDF
// (codex-bridge/telegram-chat-tools.mjs) и таймеры панели (codex-bridge/panel-timers-tool.mjs).
// И общий список возможностей: у каждого движка каждая либо есть, либо названа недостающей.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { takeApprovedAccess } from "../codex-bridge/child-env.mjs";
import { createComputerTools } from "../codex-bridge/computer-tools.mjs";
import { PANEL_TIMERS_TOOL, executePanelTimers, timerArgs } from "../codex-bridge/panel-timers-tool.mjs";
import { executeChatTool } from "../codex-bridge/telegram-chat-tools.mjs";
import { chatLogFile, createChatLog } from "../console-core/chat-log.mjs";
import { ENGINES } from "../console-core/config.mjs";
import { bridgeSource } from "./helpers/bridge-source.mjs";
import { pluginPatchSource } from "./helpers/plugin-patch-source.mjs";
import { computerSource, routerSource } from "./helpers/router-source.mjs";

async function withChat(run) {
  const dir = mkdtempSync(join(tmpdir(), "ac-codex-chat-"));
  const chatLog = createChatLog({ fileFor: (id) => chatLogFile(dir, id) });
  const chat = { id: 42 };
  chatLog.received({ message_id: 1, date: 1, chat, from: { id: 42, first_name: "A" }, text: "вопрос" });
  chatLog.called("sendMessage", {}, { message_id: 2, date: 2, chat, text: "ответ" });
  chatLog.called("sendPhoto", {}, { message_id: 3, date: 3, chat, caption: "было", photo: [{ file_id: "f", file_unique_id: "u", width: 1, height: 1 }] });
  const calls = [];
  const base = {
    context: { chatId: "42", threadId: "t", replyTo: 1 }, threadId: "t", chatLog, pdfDir: join(dir, "images"),
    telegram: async (method, payload) => { calls.push([method, payload]); },
    readFile: async (path) => ({ bytes: Buffer.from("<p>"), fileName: path.split("/").pop() }),
    renderPdf: async (bytes, out) => { writeFileSync(out, "%PDF-"); return out; },
  };
  try { await run({ calls, dir, call: (name, args, extra = {}) => executeChatTool(name, args, { ...base, ...extra }) }); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

test("реакция: на сообщение хода или по номеру; чужой номер и чужой ход — отказ", () => withChat(async ({ calls, call }) => {
  await call("TelegramReact", { emoji: "👍" });
  await call("TelegramReact", { emoji: "", messageId: "2" });
  assert.deepEqual(calls, [
    ["setMessageReaction", { chat_id: "42", message_id: 1, reaction: [{ type: "emoji", emoji: "👍" }] }],
    ["setMessageReaction", { chat_id: "42", message_id: 2, reaction: [] }],
  ]);
  await assert.rejects(call("TelegramReact", { emoji: "👍", messageId: "99" }), /не сообщение этого чата/);
  await assert.rejects(call("TelegramReact", { emoji: "👍" }, { threadId: "other" }), /нет активного/);
}));

test("правка: свой текст и своя подпись; сообщение человека — нельзя", () => withChat(async ({ calls, call }) => {
  await call("TelegramEditMessage", { messageId: "2", text: "новый" });
  await call("TelegramEditMessage", { messageId: "3", text: "стало" });
  assert.deepEqual(calls.map(([method, p]) => [method, p.message_id, p.text ?? p.caption]), [["editMessageText", 2, "новый"], ["editMessageCaption", 3, "стало"]]);
  await assert.rejects(call("TelegramEditMessage", { messageId: "1", text: "x" }), /не твоё/);
}));

test("PDF: в папку моста, имя без пути; не HTML — отказ", () => withChat(async ({ dir, call }) => {
  const out = await call("MakePdf", { htmlFile: "/w/page.html", name: "../../отчёт.pdf" });
  assert.ok(out.startsWith(join(dir, "images")) && out.endsWith("отчёт.pdf") && readFileSync(out, "utf8") === "%PDF-", out);
  await assert.rejects(call("MakePdf", { htmlFile: "/w/secret.txt" }), /\.html/);
}));

test("таймеры: завёл, увидел, удалил — только свой; путь и чужие ключи не проходят", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-codex-timers-"));
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(dir, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "c"), AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "x"), LIVER_DATA_DIR: join(dir, "data"), USERPROFILE: dir, HOME: dir };
  for (const name of ["AGENT_CONSOLE_CHAT_KEY", "AGENT_CONSOLE_CHAT_OWNER"]) delete env[name];
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({ version: 1, projects: [{ id: "p", name: "P", workDir: dir }], agents: ["artist", "other"].map((id) => ({ id, engine: "codex", project: "p", purpose: id })) }));
  const call = (args, agentId = "artist") => executePanelTimers(args, { env, agentId });
  try {
    const added = await call({ action: "add", every: "1h", title: "Почта", prompt: "Проверь почту" });
    assert.ok(added.success, added.text);
    const id = /^(\S+)\s+artist/m.exec(added.text)[1];
    assert.match((await call({ action: "list" })).text, /Почта/);
    assert.doesNotMatch((await call({ action: "list" }, "other")).text, /Почта/);
    assert.equal((await call({ action: "delete", id }, "other")).success, false);
    assert.equal((await call({ action: "delete", id })).success, true);
    assert.equal((await call({ action: "add", every: "1m", title: "x", prompt: "x" })).success, false, "чаще предела");
    assert.equal((await call({ action: "list" }, "")).success, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.throws(() => timerArgs({ action: "panel-sync" }), /action/);
  assert.throws(() => timerArgs({ action: "add", prompt: "--prompt-file" }), /не начинай/);
  assert.throws(() => timerArgs({ action: "delete", id: "--home" }), /id/);
  assert.deepEqual(PANEL_TIMERS_TOOL.inputSchema.required, ["action"]);
});

test("компьютер: только агенту, которому пишет один владелец; забрал управление — до нового сообщения", async () => {
  let stopped = false;
  const calls = [];
  const make = (approved, extra = {}) => createComputerTools({
    // Как в мосте: лаунчер кладёт список в окружение, мост забирает.
    approved: takeApprovedAccess(approved ? { TELEGRAM_APPROVED_ACCESS: JSON.stringify(approved) } : {}), ownerId: "42", accessStatic: true, stopped: () => stopped, setStopped: async (v) => { stopped = v; }, lease: null,
    create: () => ({
      resume: async () => { calls.push("resume"); },
      call: async (name) => { calls.push(name); if (name === "computer_click") throw Object.assign(new Error("забрал"), { stopped: true }); return { text: "ok", image: Buffer.from("png") }; },
      close() { calls.push("close"); },
    }),
    ...extra,
  });
  const only = { dmPolicy: "allowlist", allowFrom: ["42"], groups: {} };
  for (const tools of [make({ ...only, allowFrom: ["42", "43"] }), make(null), make(only, { ownerId: "" })]) {
    assert.equal(tools.enabled, false);
    assert.deepEqual([tools.tools, tools.has("computer_click")], [[], false]);
  }
  const tools = make(only);
  assert.ok(tools.tools.some((t) => t.name === "computer_screenshot") && tools.instructions);
  assert.deepEqual(await tools.call("computer_screenshot", {}), { success: true, text: "ok", image: { data: Buffer.from("png").toString("base64"), mimeType: "image/png" } });
  assert.equal((await tools.call("computer_click", {})).success, false);
  assert.equal(stopped, true);
  assert.match((await tools.call("computer_screenshot", {})).text, /забрал управление/);
  assert.deepEqual(calls, ["resume", "computer_screenshot", "computer_click"], "до драйвера не дошло");
  await tools.ownerMessage();
  assert.equal((await tools.call("computer_screenshot", {})).success, true);
  assert.equal(calls.filter((c) => c === "resume").length, 2);
  tools.close();
});

// Возможность есть у всех движков или честно названа недостающей (missing). Новый движок в
// ENGINES или возможность без него — тест краснеет.
const source = (...names) => names.map((name) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8")).join("\n");
const CODE = {
  claude: [source("claude-router/chat-mcp.mjs"), computerSource, source("console-core/agent-guide.md"), routerSource, pluginPatchSource].join("\n"),
  codex: bridgeSource + source("codex-bridge/telegram-file-reply.mjs", "codex-bridge/telegram-album-reply.mjs", "codex-bridge/telegram-pending-files.mjs", "codex-bridge/telegram-file-reply-common.mjs", "codex-bridge/telegram-chat-tools.mjs", "codex-bridge/chat-history-tool.mjs", "codex-bridge/agent-message-tool.mjs", "codex-bridge/panel-timers-tool.mjs"),
  // Агент на локальной модели: тот же мост, но урезанный набор (SLIM_PANEL_TOOLS) — для слабой модели.
  local: source("codex-bridge/local-model.mjs"),
};
// DeepSeek: тот же мост и полный набор инструментов (toolProfile "full"), что у Codex.
CODE.deepseek = CODE.codex;
const SLIM = { missing: "урезанный набор слабой модели (local-model.mjs, SLIM_PANEL_TOOLS)" };
const FEATURES = {
  "файл в чат": { claude: /name: "reply"/, codex: /name: "TelegramFileReply"/, local: /"TelegramFileReply"/, deepseek: /name: "TelegramFileReply"/ },
  "альбом": { claude: /files/, codex: /name: "TelegramAlbumReply"/, local: SLIM, deepseek: /name: "TelegramAlbumReply"/ },
  "кружок": { claude: /"note"/, codex: /videoNote/, local: SLIM, deepseek: /videoNote/ },
  // Квадрат 0:00 переотправляется: роутер — sendVideoChecked, плагин — та же логика в правке video v6.
  "ролик плеером в чате": { claude: /sendVideoChecked[\s\S]*video v6|video v6[\s\S]*sendVideoChecked/, codex: /sendVideoChecked/, local: SLIM, deepseek: /sendVideoChecked/ },
  "переписка чата": { claude: /name: "chat_history"/, codex: /name: "TelegramChatHistory"/, local: SLIM, deepseek: /name: "TelegramChatHistory"/ },
  "реакция": { claude: /name: "react"/, codex: /name: "TelegramReact"/, local: SLIM, deepseek: /name: "TelegramReact"/ },
  "правка сообщения": { claude: /name: "edit_message"/, codex: /name: "TelegramEditMessage"/, local: SLIM, deepseek: /name: "TelegramEditMessage"/ },
  "PDF": { claude: /name: "make_pdf"/, codex: /name: "MakePdf"/, local: SLIM, deepseek: /name: "MakePdf"/ },
  "опрос": { claude: /name: "send_poll"[\s\S]*name: 'send_poll'|name: 'send_poll'[\s\S]*name: "send_poll"/, codex: /name: "TelegramPoll"/, local: SLIM, deepseek: /name: "TelegramPoll"/ },
  "письмо коллеге": { claude: /send --to/, codex: /name: "AgentMessage"/, local: /"AgentMessage"/, deepseek: /name: "AgentMessage"/ },
  "свои таймеры": { claude: /TIMER_COMMAND/, codex: /name: "PanelTimers"/, local: /"PanelTimers"/, deepseek: /name: "PanelTimers"/ },
  "управление компьютером": { claude: /name: "computer_screenshot"/, codex: /computerTools\.tools/, local: SLIM, deepseek: { missing: "облачная модель: снимки экрана ушли бы в облако, а картинок модель не видит" } },
  "отдельный разговор на чат и группы": { claude: /CHAT_SESSION_SECRET/, codex: { missing: "следующий шаг" }, local: { missing: "следующий шаг" }, deepseek: { missing: "следующий шаг" } },
};

test("возможности движков: у каждого есть или названа недостающей", () => {
  for (const [feature, by] of Object.entries(FEATURES)) {
    for (const engine of ENGINES) {
      const mark = by[engine];
      assert.ok(mark, `${feature}: для ${engine} не сказано, есть ли она`);
      if (mark instanceof RegExp) assert.match(CODE[engine], mark, `${feature}: ${engine}`);
      else assert.ok(mark.missing);
    }
  }
});

// Разметка у Codex — как у Claude (format: markdownv2), не разобралась — обычным текстом (16.12.2026).
test("правка с разметкой: MarkdownV2, а при ошибке разбора — тот же текст обычным", () => withChat(async ({ calls, call }) => {
  await call("TelegramEditMessage", { messageId: "2", text: "*жирно*", format: "markdownv2" });
  assert.deepEqual(calls.at(-1), ["editMessageText", { chat_id: "42", message_id: 2, text: "*жирно*", parse_mode: "MarkdownV2" }]);
  let first = true;
  const telegram = async (method, payload) => { calls.push([method, payload]); if (first) { first = false; throw new Error("Telegram editMessageText failed: Bad Request: can't parse entities"); } };
  await call("TelegramEditMessage", { messageId: "2", text: "a.b", format: "markdownv2" }, { telegram });
  assert.deepEqual(calls.slice(-2).map(([, p]) => p.parse_mode ?? "plain"), ["MarkdownV2", "plain"]);
  const bridge = bridgeSource;
  assert.match(bridge, /required: \["message", "format", "files"\]/, "финальный ответ выбирает разметку");
  assert.match(bridge, /can't parse entities[\s\S]{0,200}telegram\("sendMessage", payload\)/, "финальный ответ при ошибке разбора — текстом");
}));

test("таймеры Codex: описание инструмента не называет их бессрочными и подсказывает срок для временного", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../codex-bridge/panel-timers-tool.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /бессрочные расписания/);
  assert.match(src, /с until/);
});
