// «Сессия на чат» у агентов под мостом Codex (docs/CODEX.md, «Сессия на чат»; docs/ЧАТЫ.md).
//
// Сначала — части по отдельности: инструменты панели по профилям (свой секрет у профиля), статус
// чатов и команды панели (chat-router-status.mjs), чтение статуса службой (fleet.mjs), разговор
// чата из rollout Codex (chat-transcript.mjs), место потоков чатов на диске (disk-usage.mjs).
// Потом — мост целиком: настоящий bridge.mjs, поддельный Telegram (fixtures/fake-bot-api.mjs) и
// поддельный app-server (fixtures/fake-codex-app-server.mjs, сценарий по тексту хода).
import "./fixtures/clean-agent-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import http from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { startPanelTools } from "../codex-bridge/panel-tools.mjs";
import { chatState, createChatStatus, takeChatControls } from "../codex-bridge/chat-router-status.mjs";
import { activityOf, listFleet } from "../console-core/service/fleet.mjs";
import { addAgent, addProject, emptyConfig, saveConfig } from "../console-core/config.mjs";
import { configPath } from "../console-core/paths.mjs";
import { chatSessionId, chatTranscript, codexTranscriptEntries, routerChats } from "../console-core/chat-transcript.mjs";
import { codexThreadIds } from "../console-core/disk-usage.mjs";
import { agentActivitySources, buildActivity } from "../console-core/activity-feed.mjs";
import { translator } from "../console-core/i18n.mjs";
import { CONSENT_VERSION } from "../console-core/model-server/index.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const BRIDGE = join(ROOT, "codex-bridge", "bridge.mjs");
const TELEGRAM_REDIRECT = pathToFileURL(join(ROOT, "tests", "fixtures", "telegram-redirect.mjs")).href;
const CODEX_REDIRECT = pathToFileURL(join(ROOT, "tests", "fixtures", "codex-redirect.mjs")).href;
const TOKEN = "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "111";
const GUEST = "222";
const GUEST2 = "333";
const GUEST3 = "444";
const ME = "agent_one_bot";
const threadIdOf = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { timeoutMs = 30_000, what = "условие" } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`не дождались: ${typeof what === "function" ? what() : what}`);
    await sleep(50);
  }
}

// --- инструменты панели по профилям ------------------------------------------------------------

function mcpClient(path, secret) {
  const socket = createConnection(path);
  let buffer = "";
  const waiting = new Map();
  let closed = false;
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let at; (at = buffer.indexOf("\n")) >= 0;) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      waiting.get(message.id)?.(message);
    }
  });
  socket.on("close", () => { closed = true; for (const done of waiting.values()) done(null); });
  socket.on("error", () => {});
  let next = 1;
  const ready = new Promise((done) => socket.once("connect", () => { socket.write(`${JSON.stringify({ hello: secret })}\n`); done(); }));
  return {
    closed: () => closed,
    async request(method, params = {}) {
      await ready;
      const id = next++;
      const reply = new Promise((done) => waiting.set(id, done));
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return Promise.race([reply, sleep(3000).then(() => null)]);
    },
    close: () => socket.destroy(),
  };
}

test("инструменты панели: у профиля свой секрет и свой список; чужой инструмент профиль не вызовет", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-per-chat-tools-"));
  const calls = [];
  const tools = ["TelegramReact", "AgentMessage", "ComputerScreenshot"].map((name) => ({ name, description: name, inputSchema: { type: "object" } }));
  const server = await startPanelTools({
    stateDir: dir, tools, instructions: "общее о компьютере",
    profiles: { full: tools.map((tool) => tool.name), restricted: ["TelegramReact"] },
    call: async (name, args, meta) => { calls.push([name, meta.profile, meta.threadId]); return { success: true, text: "ok" }; },
  });
  t.after(async () => { await server.close(); removeTestDir(dir); });
  const envOf = (config) => config["mcp_servers.panel"].env;
  const full = envOf(server.configFor("full"));
  const restricted = envOf(server.configFor("restricted"));
  assert.deepEqual(server.config, server.configFor("full"), "config — профиль full, как без «сессии на чат»");
  assert.notEqual(full.AGENT_PANEL_SECRET, restricted.AGENT_PANEL_SECRET, "секрет свой у профиля");
  assert.throws(() => server.configFor("guest"), /нет профиля/);

  const guest = mcpClient(restricted.AGENT_PANEL_PIPE, restricted.AGENT_PANEL_SECRET);
  const owner = mcpClient(full.AGENT_PANEL_PIPE, full.AGENT_PANEL_SECRET);
  t.after(() => { guest.close(); owner.close(); });
  const init = await guest.request("initialize", {});
  assert.equal(init.result.instructions, undefined, "указания о компьютере — только профилю full");
  assert.equal((await owner.request("initialize", {})).result.instructions, "общее о компьютере");
  assert.deepEqual((await guest.request("tools/list")).result.tools.map((tool) => tool.name), ["TelegramReact"]);
  assert.deepEqual((await owner.request("tools/list")).result.tools.map((tool) => tool.name), ["TelegramReact", "AgentMessage", "ComputerScreenshot"]);
  const refused = await guest.request("tools/call", { name: "AgentMessage", arguments: {}, _meta: { threadId: "t-guest" } });
  assert.equal(refused.result.isError, true);
  assert.deepEqual(calls, [], "инструмент вне профиля мост не вызывал");
  await guest.request("tools/call", { name: "TelegramReact", arguments: {}, _meta: { threadId: "t-guest" } });
  await owner.request("tools/call", { name: "AgentMessage", arguments: {}, _meta: { threadId: "t-owner" } });
  assert.deepEqual(calls, [["TelegramReact", "restricted", "t-guest"], ["AgentMessage", "full", "t-owner"]], "мост знает профиль канала");

  const stranger = mcpClient(full.AGENT_PANEL_PIPE, "не тот секрет");
  t.after(() => stranger.close());
  assert.equal(await stranger.request("tools/list"), null);
  await until(() => stranger.closed(), { what: "чужой секрет — канал закрыт" });
});

// --- статус чатов и команды панели --------------------------------------------------------------

test("статус чатов: состояние по слоту, формат роутера Claude, запись при изменении и не реже раза в 10 с; служба его принимает", (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "codex-per-chat-status-"));
  t.after(() => removeTestDir(agentDir));
  const stateDir = join(agentDir, "state");
  assert.equal(chatState({ slot: { blocked: "x", activeTurn: {} } }), "isolation-blocked");
  assert.equal(chatState({ slot: { activeTurn: {} }, paused: true }), "loop-paused");
  assert.equal(chatState({ slot: { activeTurn: {} }, limitOn: true }), "working");
  assert.equal(chatState({ slot: { threadId: "t" }, limitOn: true }), "limit");
  assert.equal(chatState({ slot: null, queued: 2 }), "queued");
  assert.equal(chatState({ slot: { threadId: "t" } }), "idle");
  assert.equal(chatState({ slot: { threadId: null } }), "sleeping", "поток выгружен");

  let clock = Date.parse("2026-12-27T10:00:00Z");
  let snapshot = { live: 1, maxLiveChats: 3, chats: [{ key: "dm-1", state: "working", lastActivity: "2026-12-27T09:59:00.000Z" }, { key: "dm-2", state: "limit", limitUntil: "2026-12-27T12:00:00.000Z" }] };
  const status = createChatStatus({ stateDir, pid: 4242, agentId: "cx", bot: () => ME, owner: true, snapshot: () => snapshot, now: () => clock });
  status.write();
  const file = join(stateDir, "router", "status.json");
  const first = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([first.pid, first.agentId, first.bot, first.owner, first.live, first.maxLiveChats, first.chats.length], [4242, "cx", ME, true, 1, 3, 2]);
  clock += 5000;
  status.write();
  assert.equal(JSON.parse(readFileSync(file, "utf8")).updatedAt, first.updatedAt, "без изменений раньше 10 с — не пишется");
  clock += 6000;
  status.write();
  assert.notEqual(JSON.parse(readFileSync(file, "utf8")).updatedAt, first.updatedAt, "свежесть — не реже раза в 10 с");

  // Служба (fleet.mjs): тот же pid и свежий — состояние агента худшее из чатов.
  const agent = { kind: "codex", stateDir: agentDir, perChat: true };
  writeFileSync(join(stateDir, "bridge.pid"), "4242");
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({}));
  const seen = activityOf(agent, 4242, { now: clock });
  assert.equal(seen.state, "limit", "лимит важнее работы — как у роутера Claude");
  assert.equal(seen.limit.until, "2026-12-27T12:00:00.000Z");
  assert.equal(seen.limit.engine, "codex");
  assert.equal(seen.chats.length, 2);
  snapshot = { live: 0, maxLiveChats: 3, chats: [{ key: "dm-1", state: "sleeping" }] };
  status.write();
  assert.equal(activityOf(agent, 4242, { now: clock }).state, "idle");
  // Лимит подписки общий для чатов: ни один чат его не показывает (мост перезапущен, чат ещё не
  // упирался), а state.usageLimit действует — агент «ЛИМИТ».
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({ usageLimit: { at: new Date(clock).toISOString(), until: "2026-12-27T12:00:00.000Z" } }));
  const limited = activityOf(agent, 4242, { now: clock });
  assert.deepEqual([limited.state, limited.limit?.until, limited.chats.length], ["limit", "2026-12-27T12:00:00.000Z", 1]);
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({}));
  assert.equal(activityOf(agent, 4242, { now: clock + 31_000 }).state, "idle", "устаревший статус — запасной путь по state.json");
  assert.deepEqual(routerChats(agentDir, { engine: "codex" }).map((chat) => chat.key), ["dm-1"], "веб-панель видит чаты");
  status.remove();
  assert.equal(existsSync(file), false);
});

test("служба: агент Codex в «сессии на чат» читается по статусу чатов, в общем режиме — как раньше; проверки 2FA — и профили чатов", (t) => {
  const home = mkdtempSync(join(tmpdir(), "codex-per-chat-fleet-"));
  t.after(() => removeTestDir(home));
  const env = { AGENT_CONSOLE_HOME: join(home, "panel"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(home, "claude"), AGENT_CONSOLE_CODEX_CHANNELS: join(home, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(home, "secretary") };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  let config = addProject(emptyConfig(), { id: "home", name: "Дом", workDir: join(home, "work") });
  config = addAgent(config, { id: "chats", engine: "codex", project: "home", chatRouting: { mode: "per-chat" } });
  config = addAgent(config, { id: "talk", engine: "deepseek", project: "home" });
  saveConfig(config, configPath(env));
  const fleet = Object.fromEntries(listFleet({ env, consoles: () => true }).map((agent) => [agent.name, agent]));
  assert.equal(fleet.chats.perChat, true);
  assert.equal(fleet.talk.perChat, false, "прежний агент — в общем режиме");
  assert.deepEqual(fleet.chats.checks.map((c) => c.kind), ["codex-registry", "claude-chats"]);
  assert.deepEqual(fleet.talk.checks.map((c) => c.kind), ["codex-registry"]);
});

test("команды панели чату: забираются по порядку и удаляются; неизвестное — в журнал, не исполняется", (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "codex-per-chat-control-"));
  t.after(() => removeTestDir(stateDir));
  const control = join(stateDir, "chats", "dm-1", "control");
  mkdirSync(control, { recursive: true });
  writeFileSync(join(control, "0000000000000000002-b.json"), JSON.stringify({ action: "reset-context", at: "x" }));
  writeFileSync(join(control, "0000000000000000001-a.json"), JSON.stringify({ action: "stop", at: "x" }));
  writeFileSync(join(control, "0000000000000000003-c.json"), JSON.stringify({ action: "format-disk" }));
  mkdirSync(join(stateDir, "chats", "../evil"), { recursive: true });
  const logs = [];
  assert.deepEqual(takeChatControls(stateDir, { log: (line) => logs.push(line) }).map((c) => [c.key, c.action]), [["dm-1", "stop"], ["dm-1", "reset-context"]]);
  assert.deepEqual(readdirSync(control), []);
  assert.match(logs.join("\n"), /не разобрана/);
  assert.deepEqual(takeChatControls(stateDir), []);
});

// --- разговор чата и место на диске --------------------------------------------------------------

test("разговор чата Codex — из rollout потока по номеру из thread.json; место потоков чатов — этого агента", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "codex-per-chat-transcript-"));
  t.after(() => removeTestDir(agentDir));
  const thread = threadIdOf(7);
  mkdirSync(join(agentDir, "state", "chats", "dm-5"), { recursive: true });
  writeFileSync(join(agentDir, "state", "chats", "dm-5", "thread.json"), JSON.stringify({ threadId: thread, previousThreadId: threadIdOf(6) }));
  writeFileSync(join(agentDir, "state", "state.json"), JSON.stringify({ threadId: null, shared: { threadId: threadIdOf(1) }, retiredThreadIds: [threadIdOf(2)] }));
  const day = join(agentDir, "codex-home", "sessions", "2026", "12", "27");
  mkdirSync(day, { recursive: true });
  const at = "2026-12-27T10:00:00.000Z";
  const rows = [
    { timestamp: at, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>…</environment_context>" }] } },
    { timestamp: at, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "привет [со вставками моста]" }] } },
    { timestamp: at, type: "event_msg", payload: { type: "user_message", message: "привет" } },
    { timestamp: at, type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "думаю" }] } },
    { timestamp: at, type: "response_item", payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["ls"] }) } },
    { timestamp: at, type: "response_item", payload: { type: "function_call_output", output: "a.txt" } },
    { timestamp: at, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify({ message: "здравствуйте", format: "text", files: [] }) }] } },
  ];
  writeFileSync(join(day, `rollout-2026-12-27T10-00-00-${thread}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);

  assert.equal(chatSessionId(agentDir, "dm-5", { engine: "codex" }), thread);
  const entries = codexTranscriptEntries(readFileSync(join(day, `rollout-2026-12-27T10-00-00-${thread}.jsonl`), "utf8").trim().split("\n"));
  assert.deepEqual(entries.map((e) => [e.role, e.kind, e.text]), [
    ["user", "text", "привет"], ["assistant", "thinking", "думаю"], ["assistant", "tool", entries[2].text], ["user", "result", "a.txt"], ["assistant", "reply", "здравствуйте"],
  ], "вставки обвязки не сообщения; ответ — то, что ушло в Telegram");
  const view = chatTranscript({ stateDir: agentDir, engine: "deepseek", key: "dm-5", env: { USERPROFILE: agentDir, HOME: agentDir } });
  assert.equal(view.available, true);
  assert.equal(view.sessionId, thread);
  assert.equal(view.entries.at(-1).text, "здравствуйте");
  const again = chatTranscript({ stateDir: agentDir, engine: "deepseek", key: "dm-5", after: view.cursor, session: thread, env: { USERPROFILE: agentDir, HOME: agentDir } });
  assert.deepEqual(again.entries, [], "продолжение — только новое");

  // Лента «Что происходит»: rollout каждого чата, записи — с ключом своего чата.
  const env = { USERPROFILE: agentDir, HOME: agentDir };
  const sources = agentActivitySources({ engine: "codex", stateDir: agentDir, perChat: true, chat: null, env });
  assert.deepEqual(sources.filter((source) => source.type === "codex").map((source) => source.fixedChat), ["dm-5"]);
  const feed = buildActivity({ sources, chat: "dm-5", t: translator("ru"), lang: "ru" });
  assert.ok(feed.entries.length > 0 && feed.entries.every((entry) => entry.chat === "dm-5" || entry.chat === null), JSON.stringify(feed.entries.map((e) => e.chat)));
  assert.ok(feed.entries.some((entry) => entry.chat === "dm-5"));

  const ids = await codexThreadIds(agentDir);
  for (const n of [7, 6, 1, 2]) assert.ok(ids.has(threadIdOf(n)), `поток ${n} — этого агента`);
});

// --- мост целиком -----------------------------------------------------------------------------

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "codex-per-chat-"));
  const s = { root, home: join(root, "home"), agentDir: join(root, "agent"), stateDir: join(root, "agent", "state"), work: join(root, "work"), log: join(root, "codex.jsonl"), rollouts: join(root, "rollouts") };
  // Уборка — после остановки моста: app-server держит рабочую папку своей текущей.
  t.after(async () => { await s.stop?.(); removeTestDir(root); });
  for (const dir of [s.home, s.stateDir, s.work, join(s.home, "security")]) mkdirSync(dir, { recursive: true });
  // Владелец — из 2FA, как у роутера Claude: без неё все чаты ограничены.
  writeFileSync(join(s.home, "security", "totp.json"), JSON.stringify({ secret: "JBSWY3DPEHPK3PXP", ownerUserId: OWNER }));
  s.accessFile = join(s.agentDir, "access.json");
  writeFileSync(s.accessFile, JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER, GUEST, GUEST2, GUEST3], groups: {} }));
  utimesSync(s.accessFile, new Date(), new Date(Date.now() + 1000));
  return s;
}

function startBridge(s, bot, script, { mode = "per-chat", maxLiveChats = 3, engine = "codex", idleMinutes = 10 } = {}) {
  const scriptFile = join(s.root, "script.json");
  writeFileSync(scriptFile, JSON.stringify(script));
  const env = {
    ...process.env, USERPROFILE: s.root, HOME: s.root, AGENT_CONSOLE_HOME: s.home,
    TELEGRAM_BOT_TOKEN: TOKEN, FAKE_TELEGRAM_URL: bot.url, CODEX_CLI_PATH: "fake-codex", FAKE_CODEX_SCRIPT: scriptFile, FAKE_CODEX_LOG: s.log, FAKE_CODEX_ROLLOUTS: s.rollouts,
    CODEX_TELEGRAM_ENGINE: engine, CODEX_TELEGRAM_STATE_DIR: s.stateDir, CODEX_TELEGRAM_WORKSPACE: s.work,
    CODEX_TELEGRAM_ACCESS_FILE: s.accessFile, CODEX_TELEGRAM_AGENT_NAME: "Помощник", CODEX_AGENT_OWNER: "cx", AGENT_CONSOLE_AGENT_ID: "cx",
    CODEX_TELEGRAM_CHAT_ROUTING: JSON.stringify({ mode, maxLiveChats, idleMinutes, unaddressed: "all" }),
  };
  const child = spawn(process.execPath, ["--import", TELEGRAM_REDIRECT, "--import", CODEX_REDIRECT, BRIDGE], { cwd: s.work, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  const exited = new Promise((r) => child.once("exit", r));
  const stop = async () => {
    if (child.exitCode === null) {
      writeFileSync(join(s.stateDir, "stop.request"), "interrupt");
      const done = await Promise.race([exited.then(() => true), sleep(15_000).then(() => false)]);
      if (!done) { child.kill(); await exited; }
    }
  };
  s.stop = async () => { await stop(); await bot.close(); };
  return { child, exited, stop, output: () => output };
}

const readLog = (s) => (existsSync(s.log) ? readFileSync(s.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const requests = (s, method) => readLog(s).filter((e) => e.request === method).map((e) => e.params);
const turnText = (params) => params.input.filter((i) => i.type === "text").map((i) => i.text).join("\n");
const turnOf = (s, marker) => requests(s, "turn/start").find((p) => turnText(p).includes(marker));
const textsTo = (bot, chat) => bot.sent("sendMessage").filter((b) => String(b.chat_id) === String(chat)).map((b) => String(b.text ?? ""));
const threadRecord = (s, key) => JSON.parse(readFileSync(join(s.stateDir, "chats", key, "thread.json"), "utf8"));
const bridgeState = (s) => JSON.parse(readFileSync(join(s.stateDir, "state.json"), "utf8"));
const status = (s) => { try { return JSON.parse(readFileSync(join(s.stateDir, "router", "status.json"), "utf8")); } catch { return null; } };
const chatOf = (s, key) => status(s)?.chats?.find((chat) => chat.key === key) ?? null;
let nextMessage = 100;
const dm = (bot, from, text) => bot.push({ message: { message_id: ++nextMessage, date: Math.floor(Date.now() / 1000), chat: { id: Number(from), type: "private" }, from: { id: Number(from), username: `u${from}`, first_name: `U${from}` }, text } });
const control = (s, key, action) => {
  const dir = join(s.stateDir, "chats", key, "control");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${String(Date.now()).padStart(19, "0")}-${Math.random().toString(16).slice(2, 10)}.json`), JSON.stringify({ action, at: new Date().toISOString() }));
};
async function up(s, bridge) {
  await until(() => existsSync(join(s.stateDir, "bridge.pid")) || bridge.child.exitCode !== null, { what: "мост поднялся" });
  assert.equal(bridge.child.exitCode, null, bridge.output());
}

test("мост: поток на чат, профили, свои папки, предел ходов и очередь владельца, команды панели, статус, перезапуск, обрыв одного чата",
  { timeout: 180_000 }, async (t) => {
    const s = setup(t);
    const release = join(s.root, "release");
    // Файл гостя — в его outbox; файл агента — в общем outbox (гостю недоступен).
    const guestOutbox = join(s.stateDir, "chats", `dm-${GUEST}`, "outbox");
    mkdirSync(guestOutbox, { recursive: true });
    writeFileSync(join(guestOutbox, "guest.txt"), "гостю");
    mkdirSync(join(s.stateDir, "outbox"), { recursive: true });
    writeFileSync(join(s.stateDir, "outbox", "agent.txt"), "агенту");
    const script = [
      { match: "ВЛАДЕЛЕЦ-1", steps: [{ tool: "TelegramReact", args: { emoji: "👍" } }, { final: { message: "ответ владельцу" } }] },
      { match: "ГОСТЬ-1", steps: [
        { tool: "AgentMessage", args: { to: "other", text: "x" } },
        { tool: "TelegramFileReply", args: { filePath: join(s.stateDir, "outbox", "agent.txt"), caption: "чужой", idempotencyKey: "k-1" } },
        { tool: "TelegramFileReply", args: { filePath: join(guestOutbox, "guest.txt"), caption: "свой", idempotencyKey: "k-2" } },
        // Поток гостя называет поток владельца: тот не в ходе — вызов не действует в чужом чате.
        { tool: "TelegramReact", args: { emoji: "👎" }, threadId: threadIdOf(1) },
        { tool: "TelegramReact", args: { emoji: "👎" }, threadId: "ffffffff-0000-4000-8000-000000000000" },
        { final: { message: "ответ гостю" } },
      ] },
      { match: "ЖДИ", steps: [{ waitFile: release }, { final: { message: "дождался" } }] },
      { match: "ПОТОМ", steps: [{ final: { message: "потом" } }] },
    ];
    const bot = await startFakeBotApi({ username: ME });
    let bridge = startBridge(s, bot, script, { maxLiveChats: 2 });
    await up(s, bridge);
    assert.equal(requests(s, "thread/start").length, 0, "потоки чатов начинаются перед первым ходом, не при запуске");

    // 1. Два чата — два потока; у гостя — ограниченный профиль.
    dm(bot, OWNER, "ВЛАДЕЛЕЦ-1");
    await until(() => textsTo(bot, OWNER).includes("ответ владельцу"), { what: () => `ответ владельцу\n${bridge.output()}` });
    dm(bot, GUEST, "ГОСТЬ-1");
    await until(() => textsTo(bot, GUEST).includes("ответ гостю"), { what: () => `ответ гостю\n${bridge.output()}` });
    const [ownerStart, guestStart] = requests(s, "thread/start");
    assert.equal(requests(s, "thread/start").length, 2);
    assert.equal(threadRecord(s, `dm-${OWNER}`).threadId, threadIdOf(1));
    assert.equal(threadRecord(s, `dm-${GUEST}`).threadId, threadIdOf(2));
    assert.equal(threadRecord(s, `dm-${GUEST}`).profile, "restricted");
    assert.equal(threadRecord(s, `dm-${OWNER}`).profile, "full");
    assert.equal(turnOf(s, "ВЛАДЕЛЕЦ-1").threadId, threadIdOf(1));
    assert.equal(turnOf(s, "ГОСТЬ-1").threadId, threadIdOf(2));
    assert.equal(bridgeState(s).threadId ?? null, null, "общего потока в «сессии на чат» нет");
    // Профиль гостя: только чтение, без команд и картинок, свой канал инструментов.
    assert.equal(guestStart.sandbox, "read-only");
    assert.equal(guestStart.config["features.shell_tool"], false);
    assert.equal(guestStart.config["features.unified_exec"], false);
    assert.equal(guestStart.config["features.view_image"], false);
    assert.equal(ownerStart.config["features.shell_tool"], undefined, "у владельца — как было");
    assert.notEqual(guestStart.config["mcp_servers.panel"].env.AGENT_PANEL_SECRET, ownerStart.config["mcp_servers.panel"].env.AGENT_PANEL_SECRET);
    assert.notEqual(guestStart.developerInstructions, ownerStart.developerInstructions);
    assert.deepEqual(turnOf(s, "ГОСТЬ-1").sandboxPolicy, { type: "readOnly" });
    assert.notDeepEqual(turnOf(s, "ВЛАДЕЛЕЦ-1").sandboxPolicy ?? null, { type: "readOnly" });
    const replies = readLog(s).filter((e) => e.tool).map((e) => [e.tool, e.reply.success, e.reply.contentItems[0].text]);
    assert.deepEqual(replies.map(([tool, ok]) => [tool, ok]), [
      ["TelegramReact", true], ["AgentMessage", false], ["TelegramFileReply", false], ["TelegramFileReply", true], ["TelegramReact", false], ["TelegramReact", false],
    ], replies.map((r) => r.join(" ")).join("\n"));
    assert.match(replies[1][2], /профиль restricted/);
    assert.match(replies[5][2], /нет чата/);
    assert.deepEqual(bot.sent("sendDocument").map((b) => String(b.chat_id)), [GUEST], "гостю ушёл только файл из его outbox");
    assert.deepEqual(bot.sent("setMessageReaction").map((b) => String(b.chat_id)), [OWNER], "реакция гостя в чат владельца не попала");

    // 2. Статус для панели: формат роутера, pid моста; служба принимает.
    await until(() => chatOf(s, `dm-${GUEST}`)?.state === "idle", { what: () => `статус гостя\n${JSON.stringify(status(s))}` });
    const snap = status(s);
    assert.equal(snap.pid, bridge.child.pid);
    assert.equal(snap.maxLiveChats, 2);
    assert.equal(chatOf(s, `dm-${OWNER}`).owner, true);
    assert.equal(chatOf(s, `dm-${OWNER}`).profile, "full");
    assert.equal(chatOf(s, `dm-${GUEST}`).profile, "restricted");
    assert.equal(chatOf(s, `dm-${GUEST}`).sessionId, threadIdOf(2));
    assert.equal(chatOf(s, `dm-${GUEST}`).label, `@u${GUEST}`);
    const fleetAgent = { kind: "codex", stateDir: s.agentDir, perChat: true };
    assert.equal(activityOf(fleetAgent, bridge.child.pid).state, "idle");
    assert.equal(activityOf(fleetAgent, bridge.child.pid).chats.length, 2);
    // Разговор чата для окна «Переписка» — из rollout потока.
    const view = chatTranscript({ stateDir: s.agentDir, engine: "codex", key: `dm-${GUEST}`, env: { USERPROFILE: s.root, HOME: s.root } });
    assert.equal(view.available, false, "rollout поддельного Codex лежит не в ~/.codex — ниже он подложен туда");

    // 3. Предел одновременных ходов и очередь: два чата ждут, третий и владелец — в очереди;
    // освободилось место — первым идёт владелец.
    dm(bot, GUEST, "ЖДИ гость");
    dm(bot, GUEST2, "ЖДИ гость2");
    await until(() => readLog(s).filter((e) => e.turnStart).length >= 4, { what: "два хода идут" });
    assert.equal(readLog(s).filter((e) => e.turnStart).at(-1).live, 2, "два чата — одновременно");
    await until(() => chatOf(s, `dm-${GUEST}`)?.state === "working", { what: "статус: работает" });
    assert.equal(activityOf(fleetAgent, bridge.child.pid).state, "working");
    dm(bot, GUEST3, "ПОТОМ гость3");
    await sleep(300);
    dm(bot, OWNER, "ПОТОМ владелец");
    await until(() => chatOf(s, `dm-${GUEST3}`)?.state === "queued" && chatOf(s, `dm-${OWNER}`)?.state === "queued", { what: () => `в очереди\n${JSON.stringify(status(s))}` });
    assert.equal(requests(s, "turn/start").filter((p) => turnText(p).includes("ПОТОМ")).length, 0, "третьего хода нет");
    writeFileSync(release, "");
    await until(() => textsTo(bot, GUEST3).includes("потом") && textsTo(bot, OWNER).includes("потом"), { what: "очередь прошла" });
    const later = requests(s, "turn/start").filter((p) => turnText(p).includes("ПОТОМ")).map((p) => turnText(p));
    assert.ok(later[0].includes("владелец"), `владелец — первым: ${later.join(" | ")}`);
    assert.ok(Math.max(...readLog(s).filter((e) => e.turnStart).map((e) => e.live)) <= 2, "больше двух ходов разом не было");

    // 4. Команды панели: stop выгружает поток (thread/unsubscribe), следующий ход его продолжает;
    // reset-context — новый поток только этого чата.
    control(s, `dm-${GUEST}`, "stop");
    await until(() => requests(s, "thread/unsubscribe").some((p) => p.threadId === threadIdOf(2)), { what: () => `отписка гостя\n${bridge.output()}` });
    await until(() => chatOf(s, `dm-${GUEST}`)?.state === "sleeping", { what: "спит" });
    assert.equal(threadRecord(s, `dm-${GUEST}`).threadId, threadIdOf(2), "разговор не потерян");
    dm(bot, GUEST, "ПОТОМ снова");
    await until(() => requests(s, "thread/resume").some((p) => p.threadId === threadIdOf(2)), { what: "поток гостя продолжен" });
    await until(() => textsTo(bot, GUEST).filter((text) => text === "потом").length >= 1, { what: "ответ после выгрузки" });
    const startsBefore = requests(s, "thread/start").length;
    control(s, `dm-${GUEST2}`, "reset-context");
    await until(() => threadRecord(s, `dm-${GUEST2}`).threadId === null, { what: "разговор гостя2 сброшен" });
    dm(bot, GUEST2, "ПОТОМ после сброса");
    await until(() => requests(s, "thread/start").length === startsBefore + 1, { what: "новый поток гостя2" });
    assert.equal(threadRecord(s, `dm-${OWNER}`).threadId, threadIdOf(1), "соседний чат не тронут");
    await until(() => textsTo(bot, GUEST2).includes("потом"), { what: "ответ гостю2" });

    // 5. /new — заново только свой чат.
    dm(bot, OWNER, "/new");
    await until(() => threadRecord(s, `dm-${OWNER}`).threadId !== threadIdOf(1), { what: () => `/new владельца\n${bridge.output()}` });
    assert.equal(threadRecord(s, `dm-${GUEST}`).threadId, threadIdOf(2), "/new не тронул гостя");
    await until(() => !chatOf(s, `dm-${OWNER}`) || chatOf(s, `dm-${OWNER}`).state !== "working", { what: "/new закончен" });

    // 6. Перезапуск: потоки чатов продолжаются по своим номерам; оборванный ход одного чата —
    // ветка (fork) только у него.
    await bridge.stop();
    const ownerThread = threadRecord(s, `dm-${OWNER}`).threadId;
    const guestRecord = threadRecord(s, `dm-${GUEST}`);
    writeFileSync(join(s.stateDir, "chats", `dm-${GUEST}`, "thread.json"), JSON.stringify({ ...guestRecord, activeTurnId: "turn-lost", lastCompletedTurnId: guestRecord.lastCompletedTurnId ?? "turn-1" }));
    const before = readLog(s).length;
    bridge = startBridge(s, bot, script, { maxLiveChats: 2 });
    await up(s, bridge);
    dm(bot, OWNER, "ПОТОМ после перезапуска");
    dm(bot, GUEST, "ПОТОМ гость после перезапуска");
    await until(() => textsTo(bot, GUEST).filter((text) => text === "потом").length >= 2, { what: () => `ответ гостю после перезапуска\n${bridge.output()}` });
    const after = readLog(s).slice(before);
    assert.deepEqual(after.filter((e) => e.request === "thread/resume").map((e) => e.params.threadId), [ownerThread], "владелец — продолжен");
    assert.deepEqual(after.filter((e) => e.request === "thread/fork").map((e) => e.params.threadId), [threadIdOf(2)], "ветка — только у оборванного чата");
    assert.equal(after.filter((e) => e.request === "thread/start").length, 0);

    // 7. Rollout потока лежит в ~/.codex/sessions — окно «Переписка» показывает разговор чата.
    const sessions = join(s.root, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    for (const year of readdirSync(s.rollouts)) {
      for (const month of readdirSync(join(s.rollouts, year))) {
        for (const day of readdirSync(join(s.rollouts, year, month))) {
          mkdirSync(join(sessions, year, month, day), { recursive: true });
          for (const name of readdirSync(join(s.rollouts, year, month, day))) writeFileSync(join(sessions, year, month, day, name), readFileSync(join(s.rollouts, year, month, day, name)));
        }
      }
    }
    const ownerView = chatTranscript({ stateDir: s.agentDir, engine: "codex", key: `dm-${OWNER}`, env: { USERPROFILE: s.root, HOME: s.root } });
    assert.equal(ownerView.available, true);
    assert.ok(ownerView.entries.some((e) => e.kind === "reply" && e.text === "потом"), JSON.stringify(ownerView.entries));
    assert.ok(!ownerView.entries.some((e) => e.text.includes("гость")), "разговор гостя в окне владельца не виден");
  });

test("мост: переход режимов — общий поток откладывается на время «сессии на чат» и возвращается; прежний агент остаётся в своей беседе",
  { timeout: 120_000 }, async (t) => {
    const s = setup(t);
    const bot = await startFakeBotApi({ username: ME });
    let bridge = startBridge(s, bot, [], { mode: "shared" });
    await up(s, bridge);
    dm(bot, OWNER, "в общем режиме");
    await until(() => textsTo(bot, OWNER).length >= 1, { what: () => `ответ\n${bridge.output()}` });
    const sharedThread = bridgeState(s).threadId;
    assert.equal(sharedThread, threadIdOf(1));
    assert.equal(existsSync(join(s.stateDir, "router", "status.json")), false, "в общем режиме статуса чатов нет");
    await bridge.stop();

    bridge = startBridge(s, bot, [], { mode: "per-chat" });
    await up(s, bridge);
    assert.equal(bridgeState(s).shared.threadId, sharedThread, "общий поток отложен");
    assert.equal(bridgeState(s).threadId, null);
    dm(bot, OWNER, "в сессии на чат");
    await until(() => textsTo(bot, OWNER).length >= 2, { what: () => `ответ в сессии на чат\n${bridge.output()}` });
    assert.notEqual(threadRecord(s, `dm-${OWNER}`).threadId, sharedThread, "у чата свой поток");
    await until(() => status(s)?.pid === bridge.child.pid, { what: "статус чатов" });
    await bridge.stop();

    const before = readLog(s).length;
    bridge = startBridge(s, bot, [], { mode: "shared" });
    await up(s, bridge);
    assert.equal(bridgeState(s).threadId, sharedThread, "общий поток вернулся");
    assert.equal(bridgeState(s).shared, null);
    assert.equal(existsSync(join(s.stateDir, "router", "status.json")), false, "статус прошлой «сессии на чат» убран");
    assert.ok(readLog(s).slice(before).some((e) => e.request === "thread/resume" && e.params.threadId === sharedThread), "беседа продолжена");
    dm(bot, OWNER, "снова общий");
    await until(() => textsTo(bot, OWNER).length >= 3, { what: "ответ в общем режиме" });
    assert.equal(readLog(s).slice(before).filter((e) => e.request === "thread/start").length, 0, "нового потока нет");
  });

test("мост: простой чата — поток выгружается (thread/unsubscribe) через idleMinutes, следующее сообщение его продолжает",
  { timeout: 150_000 }, async (t) => {
    const s = setup(t);
    const bot = await startFakeBotApi({ username: ME });
    // idleMinutes — не меньше минуты (console-core/config.mjs): тест ждёт её честно.
    const bridge = startBridge(s, bot, [], { idleMinutes: 1 });
    await up(s, bridge);
    dm(bot, GUEST, "первое");
    await until(() => textsTo(bot, GUEST).length >= 1, { what: () => `ответ\n${bridge.output()}` });
    const thread = threadRecord(s, `dm-${GUEST}`).threadId;
    const answeredAt = Date.now();
    await until(() => requests(s, "thread/unsubscribe").some((p) => p.threadId === thread), { timeoutMs: 90_000, what: () => `выгрузка по простою\n${bridge.output()}` });
    assert.ok(Date.now() - answeredAt > 50_000, "не раньше idleMinutes");
    await until(() => chatOf(s, `dm-${GUEST}`)?.state === "sleeping", { what: "спит" });
    dm(bot, GUEST, "второе");
    await until(() => textsTo(bot, GUEST).length >= 2, { what: "ответ после простоя" });
    assert.ok(requests(s, "thread/resume").some((p) => p.threadId === thread), "тот же разговор продолжен");
    assert.equal(requests(s, "thread/start").length, 1);
  });

// Текст моста — на языке панели (ru у владельца, en на машинах CI): годится любой из двух.
const said = (texts, key) => texts.some((text) => ["ru", "en"].some((lang) => text.includes(translator(lang)(key))));

test("мост: самопроверка потока гостя, /status гостя, «Начать заново» и /new — прежний поток агенту, лимит чата переживает перезапуск",
  { timeout: 180_000 }, async (t) => {
    const s = setup(t);
    const bot = await startFakeBotApi({ username: ME });
    // 1. Ответ app-server называет у потока гостя не «только чтение» — поток не берётся, чат закрыт.
    let bridge = startBridge(s, bot, [{ threadSandbox: { type: "workspaceWrite" } }]);
    await up(s, bridge);
    dm(bot, GUEST, "привет");
    await until(() => said(textsTo(bot, GUEST), "codex.chat.blocked"), { what: () => `гостю — чат закрыт\n${bridge.output()}` });
    await until(() => chatOf(s, `dm-${GUEST}`)?.state === "isolation-blocked", { what: () => `статус гостя\n${JSON.stringify(status(s))}` });
    assert.match(String(chatOf(s, `dm-${GUEST}`).blocked), /sandbox:workspaceWrite/);
    assert.equal(requests(s, "turn/start").length, 0, "ход гостя не начат");
    assert.equal(existsSync(join(s.stateDir, "chats", `dm-${GUEST}`, "thread.json")) ? threadRecord(s, `dm-${GUEST}`).threadId : null, null, "чужой песочницы поток гостю не записан");
    // Закрытие чата видно в статусе раньше, чем мост отписал поток и записал state.json
    // (codex-threads.mjs, checkGuestThread): ждём записи, а не читаем файл в тот же миг.
    const retired = () => { try { return bridgeState(s).retiredThreadIds; } catch { return []; /* state.json ещё не записан или занят (Windows) — ждём */ } };
    await until(() => {
      const orphan = requests(s, "thread/unsubscribe").at(-1)?.threadId;
      return orphan && retired().includes(orphan);
    }, { what: () => `отвергнутый поток — отписан и остаётся агенту: ${JSON.stringify(retired())}` });
    const starts = requests(s, "thread/start").length;
    dm(bot, GUEST, "ещё раз");
    await until(() => textsTo(bot, GUEST).filter((text) => said([text], "codex.chat.blocked")).length >= 2, { what: "второй отказ" });
    assert.equal(requests(s, "thread/start").length, starts, "закрытый чат потоков не начинает");
    dm(bot, OWNER, "владелец");
    await until(() => textsTo(bot, OWNER).includes("ok"), { what: "владелец отвечает как обычно" });
    control(s, `dm-${GUEST}`, "restart");
    await until(() => chatOf(s, `dm-${GUEST}`)?.state !== "isolation-blocked", { what: "«Перезапустить» снимает закрытие" });
    await bridge.stop();

    // 2. Обычный app-server: /status гостя — его песочница и его очередь.
    const LIMIT = "You've hit your usage limit.";
    bridge = startBridge(s, bot, [{ match: "ЛИМИТ", steps: [{ fail: LIMIT }] }]);
    await up(s, bridge);
    dm(bot, GUEST, "первое");
    await until(() => textsTo(bot, GUEST).includes("ok"), { what: () => `ответ гостю\n${bridge.output()}` });
    dm(bot, GUEST, "/status");
    dm(bot, OWNER, "/status");
    await until(() => textsTo(bot, GUEST).some((text) => text.includes("read-only")) && textsTo(bot, OWNER).some((text) => text.includes("workspace-write")), { what: "статус гостя и владельца" });
    const guestStatus = textsTo(bot, GUEST).find((text) => text.includes("read-only"));
    assert.ok(!guestStatus.includes("workspace-write"), guestStatus);
    assert.ok(guestStatus.includes(threadRecord(s, `dm-${GUEST}`).threadId), "свой разговор");

    // 3. «Начать заново» и /new: прежний поток чата — в retiredThreadIds (место на диске — агенту).
    const guestThread = threadRecord(s, `dm-${GUEST}`).threadId;
    control(s, `dm-${GUEST}`, "reset-context");
    await until(() => threadRecord(s, `dm-${GUEST}`).threadId === null, { what: "сброс гостя" });
    assert.ok(bridgeState(s).retiredThreadIds.includes(guestThread));
    dm(bot, OWNER, "до new");
    await until(() => threadRecord(s, `dm-${OWNER}`)?.threadId, { what: "поток владельца" });
    const ownerThread = threadRecord(s, `dm-${OWNER}`).threadId;
    dm(bot, OWNER, "/new");
    await until(() => threadRecord(s, `dm-${OWNER}`).threadId !== ownerThread, { what: "/new владельца" });
    assert.ok(bridgeState(s).retiredThreadIds.includes(ownerThread));

    // 4. Лимит подписки в чате гостя — в его thread.json: после перезапуска моста чат по-прежнему «ЛИМИТ».
    dm(bot, GUEST, "ЛИМИТ");
    await until(() => threadRecord(s, `dm-${GUEST}`).limit, { what: () => `лимит гостя записан\n${bridge.output()}` });
    await until(() => chatOf(s, `dm-${GUEST}`)?.state === "limit", { what: "гость — ЛИМИТ" });
    await bridge.stop();
    bridge = startBridge(s, bot, []);
    await up(s, bridge);
    await until(() => status(s)?.pid === bridge.child.pid, { what: "статус нового моста" });
    assert.equal(chatOf(s, `dm-${GUEST}`).state, "limit", "лимит чата пережил перезапуск");
    assert.notEqual(chatOf(s, `dm-${OWNER}`).state, "limit", "чат, не упиравшийся в лимит, — без отметки");
    assert.equal(activityOf({ kind: "codex", stateDir: s.agentDir, perChat: true }, bridge.child.pid).state, "limit", "агент — ЛИМИТ (state.usageLimit)");
    dm(bot, GUEST, "снова");
    await until(() => textsTo(bot, GUEST).filter((text) => text === "ok").length >= 2, { what: "успешный ход гостя" });
    await until(() => chatOf(s, `dm-${GUEST}`)?.state !== "limit" && threadRecord(s, `dm-${GUEST}`).limit === null, { what: "успешный ход снимает лимит чата" });
  });

/**
 * Поддельный сервер моделей для агента DeepSeek: daemon.json (жив — этот процесс), канал
 * управления (issue-key) и шлюзы, которые только записывают класс хода. moveGateway() —
 * демон перезапустил шлюз на другом порту.
 */
async function fakeModelServer(s) {
  const dir = join(s.home, "model-server");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ enabled: false, deepseek: { enabled: true, consentAt: new Date().toISOString(), consentVersion: CONSENT_VERSION } }));
  writeFileSync(join(dir, "control.key"), "c".repeat(43));
  const servers = [];
  const d = { classes: [], keys: 0 };
  const serve = async (handler) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => handler(req, res, body));
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    servers.push(server);
    return server.address().port;
  };
  const gateway = () => serve((req, res, body) => {
    if (req.url === "/liver/v1/turn-class") d.classes.push({ port: req.socket.localPort, ...JSON.parse(body) });
    res.writeHead(204);
    res.end();
  });
  const controlPort = await serve((req, res) => {
    if (req.url !== "/control/issue-key") { res.writeHead(404); res.end("{}"); return; }
    d.keys++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ key: `k${d.keys}`.padEnd(43, "x") }));
  });
  d.state = { pid: process.pid, beatMs: 600_000, controlPort, deepseekPort: await gateway() };
  const save = () => writeFileSync(join(dir, "daemon.json"), JSON.stringify(d.state));
  save();
  d.moveGateway = async () => { d.state.deepseekPort = await gateway(); save(); return d.state.deepseekPort; };
  d.close = () => Promise.all(servers.map((server) => new Promise((done) => { server.closeAllConnections(); server.close(done); })));
  return d;
}

test("мост DeepSeek в «сессии на чат»: шлюз переехал — app-server не перезапускается под чужим ходом; класс хода — по потоку; app-server упал — сняты ходы всех чатов",
  { timeout: 180_000 }, async (t) => {
    const s = setup(t);
    const daemon = await fakeModelServer(s);
    t.after(() => daemon.close());
    const [r1, r2] = [join(s.root, "r1"), join(s.root, "r2")];
    const script = [
      { match: "ЖДИ-1", steps: [{ waitFile: r1 }, { final: { message: "дождался" } }] },
      { match: "ЖДИ-2", steps: [{ waitFile: r2 }, { final: { message: "не дождётся" } }] },
      { match: "ВЫХОД", steps: [{ exit: 1 }] },
      { match: "ПОТОМ", steps: [{ final: { message: "потом" } }] },
    ];
    const bot = await startFakeBotApi({ username: ME });
    const bridge = startBridge(s, bot, script, { engine: "deepseek" });
    await up(s, bridge);
    const appServers = () => requests(s, "initialize").length;
    await until(() => appServers() === 1, { what: () => `app-server на шлюзе\n${bridge.output()}` });
    const firstPort = daemon.state.deepseekPort;

    // 1. Ход владельца идёт; демон перенёс шлюз — сообщения гостей ждут, app-server не трогается.
    dm(bot, OWNER, "ЖДИ-1");
    await until(() => readLog(s).some((e) => e.turnStart), { what: () => `ход владельца\n${bridge.output()}` });
    const ownerThread = threadRecord(s, `dm-${OWNER}`).threadId;
    assert.deepEqual(daemon.classes.at(-1), { port: firstPort, class: "dm", thread: ownerThread }, "класс хода — у потока владельца");
    const secondPort = await daemon.moveGateway();
    dm(bot, GUEST, "ПОТОМ гость");
    dm(bot, GUEST2, "ПОТОМ гость2");
    await until(() => chatOf(s, `dm-${GUEST}`)?.state === "queued" && chatOf(s, `dm-${GUEST2}`)?.state === "queued", { what: () => `гости ждут\n${JSON.stringify(status(s))}\n${bridge.output()}` });
    await sleep(500);
    assert.equal(appServers(), 1, "под идущим ходом app-server не перезапущен");
    assert.equal(chatOf(s, `dm-${OWNER}`).state, "working");

    // 2. Ход кончился — app-server заново на новом шлюзе, гости идут, класс — у их потоков.
    writeFileSync(r1, "");
    await until(() => textsTo(bot, OWNER).includes("дождался"), { what: () => `ответ владельцу\n${bridge.output()}` });
    await until(() => textsTo(bot, GUEST).includes("потом") && textsTo(bot, GUEST2).includes("потом"), { what: () => `гостям после перезапуска\n${bridge.output()}` });
    assert.equal(appServers(), 2, "app-server перезапущен один раз — после хода");
    for (const key of [`dm-${GUEST}`, `dm-${GUEST2}`]) {
      assert.ok(daemon.classes.some((c) => c.port === secondPort && c.class === "other" && c.thread === threadRecord(s, key).threadId), `класс хода ${key}: ${JSON.stringify(daemon.classes)}`);
    }

    // 3. app-server завершился посреди хода гостя и хода владельца: обоим — что ход оборван,
    // «печатает» гаснет, отметка «не владельца» снята, следующий ход поднимает app-server заново.
    dm(bot, GUEST, "ЖДИ-2");
    await until(() => existsSync(join(s.stateDir, "turn-origin.json")) && chatOf(s, `dm-${GUEST}`)?.state === "working", { what: "ход гостя идёт" });
    dm(bot, OWNER, "ВЫХОД");
    await until(() => said(textsTo(bot, GUEST), "codex.appserver.stopped") && said(textsTo(bot, OWNER), "codex.appserver.stopped"), { what: () => `обоим — ход оборван\n${bridge.output()}` });
    assert.equal(existsSync(join(s.stateDir, "turn-origin.json")), false, "отметка хода снята");
    await until(() => ![`dm-${OWNER}`, `dm-${GUEST}`].some((key) => chatOf(s, key)?.state === "working"), { what: () => `никто не «работает»\n${JSON.stringify(status(s))}` });
    const typing = () => bot.sent("sendChatAction").filter((b) => String(b.chat_id) === GUEST).length;
    const before = typing();
    await sleep(5000);
    assert.equal(typing(), before, "«печатает» больше не шлётся");
    dm(bot, GUEST, "ПОТОМ после сбоя");
    await until(() => textsTo(bot, GUEST).filter((text) => text === "потом").length >= 2, { what: () => `гость после сбоя\n${bridge.output()}` });
    assert.equal(appServers(), 3, "app-server поднят заново к ходу");
    assert.ok(requests(s, "thread/fork").length >= 1, "оборванный поток гостя — веткой до последнего целого хода");
    assert.equal(bridge.child.exitCode, null, "мост жив");
  });

// Данные агента для владельца (docs/ЧАТЫ.md, «Данные агента для владельца»): как у роутера Claude —
// список чатов, переписка любого из них и прежний общий разговор, только в личке владельца.
test("мост: владелец видит все чаты агента и отложенный общий разговор; у гостя инструментов нет", { timeout: 120_000 }, async (t) => {
  const s = setup(t);
  // Общий поток, отложенный «сессией на чат» (chat-slots.mjs, switchMode).
  const sharedThread = "00000000-0000-4000-8000-000000000099";
  writeFileSync(join(s.stateDir, "state.json"), JSON.stringify({ threadId: null, shared: { threadId: sharedThread } }));
  const script = [
    { threadTurns: { [sharedThread]: [{ items: [{ type: "userMessage", content: [{ type: "text", text: "старый общий разговор" }] }, { type: "agentMessage", text: JSON.stringify({ message: "старый ответ", files: [] }) }] }] } },
    { match: "ГОСТЬ-ПРОБУЕТ", steps: [{ tool: "owner_chats" }, { tool: "owner_history", args: { chat: `dm-${OWNER}` } }, { final: { message: "гостю" } }] },
    { match: "ВЛАДЕЛЕЦ-СМОТРИТ", steps: [
      { tool: "owner_chats" }, { tool: "owner_history", args: { chat: `dm-${GUEST}` } }, { tool: "owner_history", args: { chat: "shared" } }, { tool: "owner_history", args: { chat: "../x" } },
      { final: { message: "владельцу" } },
    ] },
  ];
  const bot = await startFakeBotApi({ username: ME });
  const bridge = startBridge(s, bot, script);
  await up(s, bridge);
  dm(bot, GUEST, "секрет гостя");
  await until(() => textsTo(bot, GUEST).includes("ok"), { what: () => `первый ответ гостю\n${bridge.output()}` });
  dm(bot, GUEST, "ГОСТЬ-ПРОБУЕТ");
  await until(() => textsTo(bot, GUEST).includes("гостю"), { what: () => `ответ гостю\n${bridge.output()}` });
  dm(bot, OWNER, "ВЛАДЕЛЕЦ-СМОТРИТ");
  await until(() => textsTo(bot, OWNER).includes("владельцу"), { what: () => `ответ владельцу\n${bridge.output()}` });
  const replies = readLog(s).filter((e) => e.tool?.startsWith("owner_")).map((e) => ({ ok: e.reply.success, text: e.reply.contentItems[0].text }));
  assert.deepEqual(replies.map((r) => r.ok), [false, false, true, true, true, false], replies.map((r) => r.text).join("\n---\n"));
  assert.match(replies[0].text, /профиль restricted/, "гостю инструментов владельца не дано");
  assert.doesNotMatch(replies[1].text, /секрет|ВЛАДЕЛЕЦ/);
  assert.match(replies[2].text, new RegExp(`dm-${GUEST} — личка «@u${GUEST}», права: ограниченные`));
  assert.match(replies[2].text, new RegExp(`dm-${OWNER} — ваша личка «@u${OWNER}», права: полные`));
  assert.match(replies[2].text, /shared — прежняя общая переписка/);
  assert.match(replies[3].text, /секрет гостя/);
  assert.match(replies[4].text, /человек: старый общий разговор/);
  assert.match(replies[4].text, /агент: старый ответ/);
  assert.match(replies[5].text, /нет чата/);
  assert.equal(bridgeState(s).shared?.threadId, sharedThread, "чтение отложенного разговора его не трогает");
  assert.equal(requests(s, "thread/resume").filter((p) => p.threadId === sharedThread).length, 0, "общий поток не продолжен — только прочитан");
});
