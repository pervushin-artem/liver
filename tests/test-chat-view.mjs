// Разговоры чатов в панели (агент Claude в режиме «сессия на чат», docs/ЧАТЫ.md, «Что видно
// в панели»): разбор транскрипта Claude Code в записи окна, чтение кусками по байту, список
// чатов из status.json роутера, маршруты настоящего сервера (вход, чужой ключ, обход
// каталогов, after), выбор чата в окне (onSelect — для «Переписки» карточки агента) и уровни
// журнала роутера (обычное событие — не error).

import assert from "node:assert/strict";
import { request } from "node:http";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";

import {
  STEP_BYTES, chatSessionId, chatTranscript, readTranscriptChunk, routerChats, transcriptEntries,
} from "../console-core/chat-transcript.mjs";
import { claudeProjectKey } from "../console-core/isolation.mjs";
import { configPath, loadConfig, stateDirOf } from "../console-core/index.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { statusPath } from "../console-core/agent-status.mjs";
import { findSessionTranscript } from "../console-core/transcript-activity.mjs";
import { createLevelLog } from "../codex-bridge/bridge-log.mjs";
import { startServer } from "../web-panel/server.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";
import { launchAuthorization } from "../web-panel/auth.mjs";
import { routerSource } from "./helpers/router-source.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "test-secret-value-1234567890";
const TOKEN = "987654321:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const SID = "11111111-2222-4333-8444-555555555555";
const SID2 = "66666666-7777-4888-9999-aaaaaaaaaaaa";

const line = (o) => `${JSON.stringify(o)}\n`;
const FIXTURE = [
  { type: "user", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: [
    { type: "text", text: '<channel source="telegram" chat_id="1" message_id="5" user="Оля" ts="x">Привет, сделай отчёт</channel>' },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
  ] } },
  { type: "user", isMeta: true, timestamp: "2026-12-01T10:00:00.500Z", message: { role: "user", content: "служебная вставка" } },
  { type: "assistant", timestamp: "2026-12-01T10:00:01.000Z", message: { role: "assistant", content: [
    { type: "thinking", thinking: "Нужно прочитать файл отчёта" },
    { type: "thinking", thinking: "", signature: "x" },
    { type: "text", text: "Смотрю файлы." },
    { type: "tool_use", id: "t1", name: "Read", input: { file_path: "C:/w/report.md" } },
  ] } },
  { type: "user", timestamp: "2026-12-01T10:00:02.000Z", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "x".repeat(2000) }] },
  ] } },
  { type: "user", timestamp: "2026-12-01T10:00:02.500Z", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "t2", is_error: true, content: "нет доступа" },
  ] } },
  { type: "assistant", timestamp: "2026-12-01T10:00:03.000Z", message: { role: "assistant", content: [
    { type: "tool_use", id: "t3", name: "mcp__chat__reply", input: { chat_id: "1", text: "Готово, отчёт в файле." } },
  ] } },
  { type: "assistant", isApiErrorMessage: true, timestamp: "2026-12-01T10:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "API Error: 529" }] } },
  { type: "system", timestamp: "2026-12-01T10:00:05.000Z", content: "Conversation compacted" },
];

test("транскрипт → записи окна: получено, думает, текст, инструмент, итог коротко, ответ, сбой", () => {
  const entries = transcriptEntries([...FIXTURE.map(line).map((l) => l.trim()), "не JSON", ""]);
  assert.deepEqual(entries.map((e) => `${e.role}:${e.kind}`), [
    "user:text", "user:image", "assistant:thinking", "assistant:text", "assistant:tool", "user:result", "user:result",
    "assistant:reply", "assistant:error", "system:system",
  ], "служебные вставки, пустое размышление и битые строки пропущены");
  assert.equal(entries[0].text, "Оля: Привет, сделай отчёт", "обёртка <channel> — «кто: текст»");
  assert.equal(entries[0].at, "2026-12-01T10:00:00.000Z");
  assert.equal(entries[2].text, "Нужно прочитать файл отчёта");
  assert.deepEqual({ name: entries[4].name, text: entries[4].text }, { name: "Read", text: "C:/w/report.md" });
  assert.equal(transcriptEntries(FIXTURE.map(line), { step: (name) => `шаг ${name}` })[4].step, "шаг Read", "слова о шаге — рядом с самим вызовом");
  assert.ok(entries[5].text.length <= 301, "длинный итог инструмента обрезан");
  assert.equal(entries[6].error, true, "итог с ошибкой отмечен");
  assert.deepEqual({ name: entries[7].name, text: entries[7].text }, { name: "reply", text: "Готово, отчёт в файле." }, "ответ в Telegram — текстом");
  assert.equal(entries[8].text, "API Error: 529");
});

test("кусок разговора: только целые строки, after — продолжение, за концом или далеко позади — снова конец", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-cv-"));
  try {
    const file = join(dir, "t.jsonl");
    writeFileSync(file, FIXTURE.slice(0, 3).map(line).join(""));
    const first = readTranscriptChunk(file);
    assert.equal(first.reset, true);
    assert.equal(first.lines.length, 3);
    assert.equal(first.cursor, readFileSync(file).length);
    // Строка дописывается не целиком: в кусок она не входит, курсор стоит перед ней.
    const half = line(FIXTURE[5]);
    appendFileSync(file, half.slice(0, 20));
    const partial = readTranscriptChunk(file, first.cursor);
    assert.deepEqual([partial.lines.length, partial.cursor, partial.reset], [0, first.cursor, false]);
    appendFileSync(file, half.slice(20));
    const next = readTranscriptChunk(file, partial.cursor);
    assert.equal(next.lines.length, 1);
    assert.equal(transcriptEntries(next.lines)[0].kind, "reply");
    assert.equal(readTranscriptChunk(file, next.cursor + 1000).reset, true, "файл короче курсора — начат заново");
    assert.equal(readTranscriptChunk(file, -1).reset, true);
    // Отстали больше чем на шаг: конец разговора, первая (оборванная) строка отброшена.
    const big = join(dir, "big.jsonl");
    const filler = line({ type: "user", message: { content: "y".repeat(1000) } });
    writeFileSync(big, filler.repeat(Math.ceil((STEP_BYTES + 4096) / filler.length)));
    const tail = readTranscriptChunk(big, 0);
    assert.equal(tail.reset, true);
    assert.ok(tail.lines.every((l) => JSON.parse(l)));
  } finally { removeTestDir(dir); }
});

function chatState(stateDir, { status, sessions = {} }) {
  mkdirSync(join(stateDir, "router"), { recursive: true });
  if (status) writeFileSync(join(stateDir, "router", "status.json"), JSON.stringify(status));
  for (const [key, sid] of Object.entries(sessions)) {
    mkdirSync(join(stateDir, "chats", key), { recursive: true });
    writeFileSync(join(stateDir, "chats", key, "session.id"), `${sid}\n`);
  }
}

test("список чатов: из status.json и каталога chats, личка владельца первой, чужие имена отброшены", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-cv-"));
  try {
    chatState(dir, {
      status: { chats: [
        { key: "grp-100", label: "Команда", state: "idle", queue: 2, lastActivity: "2026-12-01T10:00:00.000Z", sessionId: SID2 },
        { key: "dm-7", state: "sleeping", lastActivity: "2026-12-01T12:00:00.000Z" },
        { key: "dm-42", state: "working", lastActivity: "2026-12-01T09:00:00.000Z", owner: true },
        { key: "..\\..\\x", state: "idle" },
      ] },
      sessions: { "dm-42": SID, "dm-9": SID },
    });
    mkdirSync(join(dir, "chats", "not-a-key"), { recursive: true });
    const chats = routerChats(dir);
    assert.deepEqual(chats.map((c) => c.key), ["dm-42", "dm-7", "grp-100", "dm-9"]);
    assert.deepEqual(chats.map((c) => c.owner), [true, false, false, false]);
    assert.deepEqual([chats[2].kind, chats[2].label, chats[2].queue], ["group", "Команда", 2]);
    assert.equal(chats[3].state, "sleeping", "чат без строки в статусе — спит");
    // Работающий роутер старой версии поля owner не пишет: личка владельца — по id из 2FA.
    chatState(dir, { status: { chats: [{ key: "dm-7", state: "idle", lastActivity: "2026-12-01T12:00:00.000Z" }, { key: "dm-42", state: "idle" }] } });
    assert.equal(routerChats(dir, { ownerUserId: "42" })[0].key, "dm-42");
    assert.equal(chatSessionId(dir, "dm-42"), SID);
    assert.equal(chatSessionId(dir, "grp-100"), null, "нет session.id и нет в статусе");
    assert.equal(chatSessionId(dir, "../dm-42"), null);
  } finally { removeTestDir(dir); }
});

test("файл разговора: в любой папке projects, из двух — записанный последним, а не папка проекта агента; id не UUID — ничего", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-cv-"));
  try {
    const projects = join(dir, "projects");
    const workDir = join(dir, "work dir");
    mkdirSync(join(projects, claudeProjectKey(workDir)), { recursive: true });
    mkdirSync(join(projects, "other"), { recursive: true });
    const own = join(projects, claudeProjectKey(workDir), `${SID}.jsonl`);
    writeFileSync(own, "");
    writeFileSync(join(projects, "other", `${SID2}.jsonl`), "");
    assert.equal(findSessionTranscript(projects, SID2), join(projects, "other", `${SID2}.jsonl`));
    const live = join(projects, "other", `${SID}.jsonl`);
    writeFileSync(live, "");
    utimesSync(own, 1_700_000_000, 1_700_000_000);
    assert.equal(findSessionTranscript(projects, SID), live);
    assert.equal(findSessionTranscript(projects, "../other/x"), null);
    assert.equal(findSessionTranscript(join(dir, "none"), SID), null);
    const state = join(dir, "state");
    chatState(state, { sessions: { "dm-1": SID } });
    assert.deepEqual(chatTranscript({ stateDir: state, key: "dm-2", projectsRoot: projects }).available, false);
  } finally { removeTestDir(dir); }
});

// --- настоящий сервер ---------------------------------------------------------------

function call(port, method, path, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port, method, path, headers: { Host: `127.0.0.1:${port}`, ...(payload ? { "Content-Type": "application/json" } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* не JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function login(port) {
  const issued = await call(port, "POST", "/api/launch-code", { Authorization: launchAuthorization(SECRET).header });
  const url = new URL(issued.json.url);
  const res = await call(port, "GET", url.pathname + url.search);
  const cookie = res.headers["set-cookie"][0].split(";")[0];
  const csrf = /^\/#k=([A-Za-z0-9_-]+)$/.exec(res.headers.location)[1];
  const headers = { Cookie: cookie, "X-CSRF-Token": csrf };
  return {
    get: (p) => call(port, "GET", p, headers),
    send: (method, p, body) => call(port, method, p, { ...headers, Origin: `http://127.0.0.1:${port}` }, body),
  };
}

test("сервер: чаты и разговор — за входом, ключ только из списка чатов, after — продолжение", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-cv-web-"));
  const env = {
    ...cleanEnv(dir), AGENT_CONSOLE_HOME: join(dir, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "channels"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(dir, "secretary"),
  };
  const { server, port } = await startServer({ env, port: 0, secret: SECRET, ...cleanPanelOptions() });
  try {
    const s = await login(port);
    const workDir = join(dir, "w");
    assert.equal((await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir })).status, 200);
    assert.equal((await s.send("POST", "/api/agents", { id: "helper", project: "home", purpose: "Помощник", token: TOKEN })).status, 200);
    const agent = loadConfig(configPath(env)).agents.find((a) => a.id === "helper");
    const stateDir = stateDirOf(agent, env);
    chatState(stateDir, {
      status: { chats: [{ key: "dm-42", state: "idle", owner: true, lastActivity: "2026-12-01T10:00:00.000Z" }, { key: "grp-5", state: "sleeping" }] },
      sessions: { "dm-42": SID },
    });
    const projectDir = join(dir, ".claude", "projects", claudeProjectKey(workDir));
    mkdirSync(projectDir, { recursive: true });
    const transcript = join(projectDir, `${SID}.jsonl`);
    writeFileSync(transcript, FIXTURE.slice(0, 3).map(line).join(""));

    assert.equal((await call(port, "GET", "/api/agents/helper/chats")).status, 401, "без входа — закрыто");
    assert.equal((await call(port, "GET", `/api/agents/helper/chats/dm-42/transcript`)).status, 401);

    const list = await s.get("/api/agents/helper/chats");
    assert.equal(list.status, 200, list.text);
    assert.deepEqual(list.json.chats.map((c) => [c.key, c.owner]), [["dm-42", true], ["grp-5", false]]);
    assert.equal(list.json.chats[0].stateLabel, panelTranslator(env)("state.idle.label"), "состояние — подписью из словаря");

    const first = await s.get("/api/agents/helper/chats/dm-42/transcript");
    assert.equal(first.status, 200, first.text);
    assert.deepEqual([first.json.available, first.json.sessionId, first.json.reset], [true, SID, true]);
    assert.deepEqual(first.json.entries.map((e) => e.kind), ["text", "image", "thinking", "text", "tool"]);

    appendFileSync(transcript, line(FIXTURE[5]));
    const next = await s.get(`/api/agents/helper/chats/dm-42/transcript?after=${first.json.cursor}`);
    assert.deepEqual([next.json.reset, next.json.entries.map((e) => e.kind)], [false, ["reply"]]);
    const same = await s.get(`/api/agents/helper/chats/dm-42/transcript?after=${next.json.cursor}`);
    assert.deepEqual([same.json.entries.length, same.json.cursor], [0, next.json.cursor], "нового нет — пусто");
    assert.equal((await s.get(`/api/agents/helper/chats/dm-42/transcript?after=999999999`)).json.reset, true);
    const other = await s.get(`/api/agents/helper/chats/dm-42/transcript?after=${next.json.cursor}&session=${SID2}`);
    assert.deepEqual([other.json.reset, other.json.entries.length], [true, 6], "after другой сессии (чат начат заново) не действует — с конца");
    assert.equal((await s.get(`/api/agents/helper/chats/dm-42/transcript?after=abc`)).json.reset, true, "не число — с конца");

    const none = await s.get("/api/agents/helper/chats/grp-5/transcript");
    assert.deepEqual([none.status, none.json.available], [200, false], "чат без сессии — пусто, а не сбой");
    for (const evil of ["dm-1", "dm-42%2F..%2F..", "..", "%2e%2e", "..%5c..%5cx", "dm-42%00"]) {
      const res = await s.get(`/api/agents/helper/chats/${evil}/transcript`);
      assert.ok([400, 404].includes(res.status), `${evil}: ${res.status}`);
    }
    assert.equal((await s.get("/api/agents/nobody/chats")).status, 404);

    // Работающий агент «сессия на чат» без консоли в окне: отдельной «вкладки с чатами» больше
    // нет — ящик «Работа агента» показывает его работу лентой, консоль у него недоступна.
    const switched = await s.send("PATCH", "/api/agents/helper", { chatRouting: { mode: "per-chat" }, confirmModeSwitch: true });
    assert.equal(switched.status, 200, switched.text);
    mkdirSync(dirname(statusPath(env)), { recursive: true });
    writeFileSync(statusPath(env), JSON.stringify({ writtenAt: new Date().toISOString(), supervisor: { pid: process.pid },
      agents: [{ key: "claude:helper", kind: "claude", name: "helper", state: "idle", pid: process.pid }] }));
    const tabs = (await s.get("/api/terminals")).json.terminals;
    assert.deepEqual(tabs, [], "консолей нет — и списка нет");
    assert.equal((await s.get("/api/agents/..%2Fhelper/chats")).status, 404);
  } finally { server.close(); removeTestDir(dir); }
});

// --- журнал роутера -----------------------------------------------------------------

test("журнал роутера: ход работы — info, сбой — error; в stderr строка прежняя", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-cv-log-"));
  try {
    const file = join(dir, "router.log");
    const written = [];
    const log = createLevelLog(file, "[router a]", { stream: { write: (s) => written.push(s) } });
    log("чат dm-1: засыпает после 10 мин простоя");
    log.warn("чат dm-1: неизвестная команда x");
    log.error("чат dm-1: сессия вышла с кодом 1");
    const lines = readFileSync(file, "utf8").trim().split("\n");
    assert.deepEqual(lines.map((l) => /^\[[^\]]+\] (\w+): \[router a\] /.exec(l)?.[1]), ["info", "warn", "error"]);
    assert.deepEqual(written, ["[router a] чат dm-1: засыпает после 10 мин простоя\n", "[router a] чат dm-1: неизвестная команда x\n", "[router a] чат dm-1: сессия вышла с кодом 1\n"]);
  } finally { removeTestDir(dir); }
  // Роутер пишет своим журналом с уровнем, а не console.error: обычные события — log(…),
  // сбои — log.error(…).
  const router = routerSource;
  assert.match(router, /const log = createLevelLog\(logFile, /);
  assert.doesNotMatch(router, /const log = \(m\) => console\.error/);
  for (const info of ["сессия поднята", "засыпает после", "голосовое расшифровано", "команда панели"]) {
    assert.match(router, new RegExp(`[^.]log\\(\`[^\`]*${info}`), `info: ${info}`);
  }
  for (const error of ["сессия вышла с кодом", "статус не записан", "голосовое не расшифровано", "фото не скачано", "обход чатов"]) {
    assert.match(router, new RegExp(`log\\.error\\(\`[^\`]*${error}`), `error: ${error}`);
  }
});

// --- окно чатов: выбор чата человеком уходит наружу -------------------------------------

/** chatview.js в изолированном контексте: простые элементы вместо DOM, ответы сервера — заглушка. */
function loadChatView(answers) {
  class El {
    constructor(tag, attrs = {}) { this.tag = tag; this.attrs = { ...attrs }; this.children = []; this.textContent = ""; this.scrollTop = 0; }
    get scrollHeight() { return 0; }
    get clientHeight() { return 0; }
    get childElementCount() { return this.children.length; }
    get firstElementChild() { return this.children[0]; }
    append(...c) { this.children.push(...c.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false)); }
    replaceChildren(...c) { this.children = []; this.append(...c); }
    setAttribute(k, v) { this.attrs[k] = v; }
    remove() {}
    all() { return [this, ...this.children.flatMap((c) => (c instanceof El ? c.all() : []))]; }
  }
  const h = (tag, attrs, ...children) => { const el = new El(tag, attrs ?? {}); el.append(...children); return el; };
  const store = new Map();
  const sandbox = {
    h, addChildren: (el, ...c) => el.append(...c), t: (key) => key, clock: () => "", ago: () => "", statusBadge: () => "", chatTitle: (c) => c.key,
    api: async (method, path) => answers(path),
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
    // Опрос страницы (polls.js) не тикает: тест зовёт выбор сам.
    LiverPolls: { every: () => ({ stop() {} }) }, Intl,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  runInNewContext(readFileSync(join(root, "web-panel/public/dash.js"), "utf8"), sandbox, { filename: "dash.js" });
  runInNewContext(readFileSync(join(root, "web-panel/public/dash-agent.js"), "utf8"), sandbox, { filename: "dash-agent.js" });
  runInNewContext(readFileSync(join(root, "web-panel/public/chatview.js"), "utf8"), sandbox, { filename: "chatview.js" });
  return { ChatView: sandbox.ChatView, store };
}

test("окно чатов: выбор чата человеком — onSelect(ключ) и память; выбор снаружи и чат по умолчанию onSelect не зовут", async () => {
  const chats = [{ key: "dm-1", owner: true, state: "idle" }, { key: "grp-2", state: "working" }];
  const { ChatView, store } = loadChatView((path) => (path.endsWith("/chats") ? { chats } : { key: /chats\/([^/]+)\//.exec(path)[1], available: false }));
  const picked = [];
  const view = ChatView.create({ agentId: "a", onSelect: (key) => picked.push(key) });
  view.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(view.current, "dm-1", "по умолчанию — личка владельца");
  assert.deepEqual(picked, [], "чат по умолчанию — не выбор человека");
  const button = view.el.all().find((el) => el.tag === "button" && el.attrs.title === "grp-2");
  button.attrs.onclick();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(picked, ["grp-2"], "щелчок по чату — наружу");
  assert.equal(view.current, "grp-2");
  assert.equal(store.get("liver.chatview.a"), "grp-2", "и помнится");
  view.select("dm-1");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(picked, ["grp-2"], "выбор снаружи (из адреса) не возвращается эхом");
  assert.equal(view.current, "dm-1");
  view.stop();
  // Без onSelect окно работает как прежде (окно «Смотреть разговор» страницы агента).
  const plain = ChatView.create({ agentId: "b", selected: "grp-2" });
  plain.select("dm-1", true);
  assert.equal(plain.current, "dm-1");
});
