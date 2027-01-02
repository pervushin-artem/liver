// Лента «Что происходит» (GET /api/agents/<id>/activity, console-core/activity-feed.mjs): разбор
// rollout и launch.log Codex, транскрипта Claude общего режима и сессий «сессия на чат», ленты
// чатов; курсор — только новое, источник сменился или стал короче — reset и свежий хвост;
// «сейчас» по снимку супервизора; маршрут настоящего сервера (вход, чужой чат, курсор).
// Данные выдуманные; проверки не зависят от языка машины: тексты сверяются со словарём.

import assert from "node:assert/strict";
import { request } from "node:http";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  activityNow, agentActivitySources, buildActivity, chatKeyOfId, chatLogSources, codexLogSource, decodeCursor, readLinesAfter, rolloutSource, stepText,
  transcriptSource, turnTrigger,
} from "../console-core/activity-feed.mjs";
import { claudeProjectKey } from "../console-core/isolation.mjs";
import { configPath, loadConfig, stateDirOf } from "../console-core/index.mjs";
import { statusPath } from "../console-core/agent-status.mjs";
import { translator } from "../console-core/i18n.mjs";
import { startServer } from "../web-panel/server.mjs";
import { launchAuthorization } from "../web-panel/auth.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";

const ru = translator("ru");
const en = translator("en");
const line = (o) => `${JSON.stringify(o)}\n`;
const SID = "11111111-2222-4333-8444-555555555555";
const SID2 = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const tmp = () => mkdtempSync(join(tmpdir(), "ac-activity-"));
// Лаунчер пишет время местными часами без пояса — так и строим строку, на любом поясе машины.
const pad = (n) => String(n).padStart(2, "0");
const localStamp = (iso) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const ROLLOUT = [
  { timestamp: "2026-12-27T10:00:00.000Z", type: "session_meta", payload: { id: "t" } },
  { timestamp: "2026-12-27T10:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } },
  { timestamp: "2026-12-27T10:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "[пишет Анна, id 42, владелец]" }, { type: "input_text", text: "Что в меню?" }] } },
  { timestamp: "2026-12-27T10:00:02.100Z", type: "event_msg", payload: { type: "user_message", message: "[пишет Анна, id 42, владелец]\nЧто в меню?" } },
  { timestamp: "2026-12-27T10:00:03.000Z", type: "response_item", payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "cat notes/menu.md"] }) } },
  { timestamp: "2026-12-27T10:00:04.000Z", type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "npm test" }) } },
  { timestamp: "2026-12-27T10:00:05.000Z", type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Update File: notes/menu.md\n@@\n-a\n+b\n*** End Patch" } },
  { timestamp: "2026-12-27T10:00:06.000Z", type: "event_msg", payload: { type: "agent_message", message: "Готово" } },
];

test("шаги — по-человечески: файл, команда, правка, поиск; ответ в Telegram — не шаг", () => {
  assert.equal(stepText("Read", { file_path: "C:/work/notes/menu.md" }, ru), ru("activity.step.read", { file: "menu.md" }));
  assert.equal(stepText("Bash", { command: "Get-Content .\\menu.md" }, ru), ru("command.read_file", { file: "menu.md" }), "чтение файла командой — тоже «смотрит»");
  assert.equal(stepText("Bash", { command: "npm test" }, en), en("command.test"), "без описания — разбор команды");
  assert.equal(stepText("Edit", { file_path: "/w/a/plan.md" }, ru), ru("activity.step.edit", { file: "plan.md" }));
  assert.equal(stepText("Grep", { pattern: "TODO" }, ru), ru("activity.step.search", { query: "TODO" }));
  assert.equal(stepText("mcp__plugin_telegram_telegram__reply", { text: "привет" }, ru), null);
  assert.equal(stepText("mcp__chat__react", {}, ru), null);
  assert.equal(stepText("mcp__panel__timers", {}, ru), ru("activity.step.timers"));
  assert.equal(stepText("Bash", { command: `echo ${"x".repeat(400)}` }, ru).length < 200, true, "длинная команда обрезана");
});

test("описание агента важнее разбора, если оно на языке панели; секреты, пути и адреса не показаны", () => {
  const bash = (command, description, t = ru, lang = "ru") => stepText("Bash", { command, description }, t, lang);
  assert.equal(bash("cd x; rm -f y", "Убрать старые черновики"), "Убрать старые черновики");
  assert.equal(bash("npm test", "Run the unit tests", en, "en"), "Run the unit tests");
  assert.equal(bash("npm test", "Run the unit tests"), ru("command.test"), "описание на другом языке — сначала разбор");
  assert.equal(bash("frobnicate --all", "Tidy the shop"), "Tidy the shop", "не разобрали — описание как есть");
  const key = ["sk", "proj", "Ab1".repeat(12)].join("-");
  const said = bash("x", `Проверить ключ ${key} в C:\\work\\shop\\menu.md и ~/orders/new.csv на https://shop.example/a?b=c`);
  assert.ok(!said.includes(key), said);
  assert.match(said, /menu\.md и new\.csv на shop\.example$/);
  assert.equal(bash("npm test", "x".repeat(500), en, "en").length <= 121, true);
});

test("инструменты — без внутренних имён, адресов и выражений", () => {
  assert.equal(stepText("mcp__shop__sync_everything", {}, ru), ru("activity.step.tool"));
  assert.equal(stepText("mcp__plugin_telegram_telegram__chat_history", {}, ru), ru("activity.step.chat"));
  assert.equal(stepText("mcp__computer__computer_click", {}, ru), ru("activity.step.computer"));
  assert.equal(stepText("TodoWrite", {}, ru), ru("activity.step.plan"));
  assert.equal(stepText("Grep", { pattern: "^\\s*foo(" }, ru), ru("activity.step.search_some"));
  assert.equal(stepText("WebFetch", { url: "https://shop.example/a?token=1" }, ru), ru("activity.step.web", { url: "shop.example" }));
  assert.equal(stepText("Read", {}, ru), ru("activity.step.read_some"));
});

test("кто начал ход: человек в канале Claude, человек у Codex, таймер, письмо агента", () => {
  assert.deepEqual(turnTrigger('<channel source="telegram" chat_id="-1005" user="Оля" ts="x">Привет</channel>', ru), { text: ru("activity.turn.from", { name: "Оля" }), chat: "grp-1005" });
  assert.equal(turnTrigger("[пишет Анна, id 42, владелец]\nвопрос", ru).text, ru("activity.turn.from", { name: "Анна" }), "поток прежней версии");
  assert.equal(turnTrigger("[пишет «Анна Ли», id 42, владелец]\nвопрос", ru).text, ru("activity.turn.from", { name: "Анна Ли" }));
  assert.equal(turnTrigger("Сообщения этой группы…\n[10:00] #1 @x → тебе: hi\n[пишет «@bob», id 7, не владелец]\n[группа «T», id -1; адресовано тебе]\nвопрос", ru).text, ru("activity.turn.from", { name: "@bob" }), "в группе — после блока контекста");
  assert.equal(turnTrigger("[пишет id 42]\nвопрос", ru).text, ru("activity.turn.message"));
  assert.equal(turnTrigger("[Таймер панели агентов] Сработал таймер «Почта» (t1).", en).text, en("activity.turn.timer", { name: "Почта" }));
  assert.equal(turnTrigger("[Сообщение от агента панели] Пишет «Склад» (stock), агент твоего проекта «Дом»:", ru).text, ru("activity.turn.mail", { name: "Склад" }));
  assert.equal(chatKeyOfId("42"), "dm-42");
  assert.equal(chatKeyOfId("../x"), null);
});

test("Codex: ходы и шаги из rollout, сбои и лимит из launch.log, сообщения из ленты чата", () => {
  const dir = tmp();
  try {
    const rollout = join(dir, "rollout-2026-12-27-t.jsonl");
    writeFileSync(rollout, ROLLOUT.map(line).join(""));
    const log = join(dir, "launch.log");
    writeFileSync(log, [
      `[${localStamp("2026-12-27T10:00:10.000Z")}] launcher start`,
      "[2026-12-27T10:00:07.000Z] error: [Codex error] You've hit your usage limit. Upgrade to Pro (https://example.invalid), visit https://example.invalid or try again at 4:09 AM.",
      "[2026-12-27T10:00:07.500Z] error: [Codex error] You've hit your usage limit. Upgrade to Pro (https://example.invalid), visit https://example.invalid or try again at 4:09 AM.",
      "[2026-12-27T10:00:08.000Z] error: [delivery] Telegram sendMessage failed: Bad Request",
      "[2026-12-27T10:00:09.000Z] warn: [предупреждение] что-то необычное",
      "",
    ].join("\n"));
    const chats = join(dir, "chat-log");
    mkdirSync(chats);
    writeFileSync(join(chats, "42.jsonl"), [
      line({ id: 1, at: "2026-12-27T10:00:01.500Z", from: "anna", text: "Что в меню?" }),
      line({ id: 2, at: "2026-12-27T10:00:06.500Z", mine: true, text: "Суп и салат." }),
      line({ id: 2, event: "reaction", emoji: "👍" }),
      line({ id: 3, at: "2026-12-27T10:00:07.800Z", mine: true, text: `${ru("panel.service_prefix")} лимит` }),
      line({ id: 4, at: "2026-12-27T10:00:09.000Z", from: "anna", media: { kind: "photo" } }),
    ].join(""));
    const sources = [rolloutSource(rollout), codexLogSource(log), ...chatLogSources(chats)];
    const feed = buildActivity({ sources, t: ru, lang: "ru" });
    assert.equal(feed.reset, false, "первый ответ — хвост, а не сброс");
    const view = feed.entries.map((e) => [e.kind, e.text]);
    assert.deepEqual(view.slice(0, 7), [
      ["in", "Что в меню?"],
      ["turn", ru("activity.turn.from", { name: "Анна" })],
      ["step", ru("command.read_file", { file: "menu.md" })],
      ["step", ru("command.test")],
      ["step", ru("activity.step.edit", { file: "menu.md" })],
      ["out", "Суп и салат."],
      ["limit", view[6][1]],
    ]);
    assert.match(view[6][1], /ChatGPT/);
    assert.doesNotMatch(view[6][1], /Upgrade to Pro/, "лимит — словами панели, а не OpenAI");
    assert.equal(view.filter(([k]) => k === "limit").length, 1, "повтор той же ошибки подряд — одной строкой");
    assert.deepEqual(view.slice(7).map(([k]) => k), ["system", "error", "in", "system"]);
    assert.equal(view[9][1], `[${ru("activity.media.photo")}]`);
    assert.equal(view[10][1], ru("activity.system.started"), "строка лаунчера — по местному времени");
    const turn = feed.entries.find((e) => e.kind === "turn");
    assert.ok(feed.entries.filter((e) => e.kind === "step").every((e) => e.turn === turn.id), "шаги — внутри хода");
    assert.deepEqual([...new Set(feed.entries.filter((e) => ["in", "out"].includes(e.kind)).map((e) => e.chat))], ["dm-42"]);
    assert.equal(new Set(feed.entries.map((e) => e.id)).size, feed.entries.length, "id уникальны");
    for (const e of feed.entries) assert.deepEqual(Object.keys(e), ["id", "time", "kind", "text", ...(e.detail ? ["detail"] : []), "chat", "turn"]);

    // Только новое: после курсора — дописанное, повтор того же курсора — пусто.
    appendFileSync(rollout, line({ timestamp: "2026-12-27T10:01:00.000Z", type: "event_msg", payload: { type: "user_message", message: "[Таймер панели агентов] Сработал таймер «Почта» (t1)." } }));
    const next = buildActivity({ sources, after: feed.cursor, t: ru });
    assert.deepEqual([next.reset, next.entries.map((e) => e.text)], [false, [ru("activity.turn.timer", { name: "Почта" })]]);
    const again = buildActivity({ sources, after: next.cursor, t: ru });
    assert.deepEqual(again.entries, []);
    assert.equal(again.last.text, next.entries[0].text, "последняя запись помнится курсором");
    // Те же id при повторном чтении: окно не задвоит записи.
    assert.deepEqual(buildActivity({ sources, t: ru }).entries.map((e) => e.id).slice(0, 3), feed.entries.map((e) => e.id).slice(0, 3));

    // Файл стал короче курсора (поток начат заново на том же месте) — сброс и хвост.
    writeFileSync(rollout, ROLLOUT.slice(0, 4).map(line).join(""));
    const shrunk = buildActivity({ sources, after: again.cursor, t: ru });
    assert.equal(shrunk.reset, true);
    assert.ok(shrunk.entries.some((e) => e.kind === "turn"));
    // Поток сменился — источник из курсора пропал: тоже сброс.
    const other = join(dir, "rollout-2026-12-27-u.jsonl");
    writeFileSync(other, ROLLOUT.map(line).join(""));
    assert.equal(buildActivity({ sources: [rolloutSource(other), codexLogSource(log)], after: shrunk.cursor, t: ru }).reset, true);
    assert.equal(buildActivity({ sources, after: "мусор", t: ru }).reset, true, "чужой курсор — с конца");
    assert.equal(decodeCursor("e30"), null);
  } finally { removeTestDir(dir); }
});

test("журнал моста и лента чата только что ушли в прежнюю часть (.1): лента показывает и её", () => {
  const dir = tmp();
  try {
    const log = join(dir, "launch.log");
    const failure = (second, text) => `[2026-12-27T10:00:0${second}.000Z] error: [delivery] ${text}\n`;
    writeFileSync(log, failure(1, "один") + failure(2, "два"));
    const chats = join(dir, "chat-log");
    mkdirSync(chats);
    writeFileSync(join(chats, "42.jsonl"), line({ id: 1, at: "2026-12-27T10:00:03.000Z", from: "anna", text: "раньше" }));
    const sources = () => [codexLogSource(log), ...chatLogSources(chats)];
    const before = buildActivity({ sources: sources(), t: ru });
    renameSync(log, `${log}.1`);
    renameSync(join(chats, "42.jsonl"), join(chats, "42.jsonl.1"));
    writeFileSync(log, failure(5, "три"));
    writeFileSync(join(chats, "42.jsonl"), line({ id: 2, at: "2026-12-27T10:00:04.000Z", mine: true, text: "потом" }));
    const after = buildActivity({ sources: sources(), after: before.cursor, t: ru });
    assert.equal(after.reset, true, "файл стал короче курсора");
    const error = (text) => ru("activity.error.delivery", { text });
    assert.deepEqual(after.entries.map((e) => e.text), [error("один"), error("два"), "раньше", "потом", error("три")]);
    assert.equal(new Set(after.entries.map((e) => e.id)).size, 5, "id не повторяются");
    assert.deepEqual(buildActivity({ sources: sources(), after: after.cursor, t: ru }).entries, [], "дальше — только новое");
  } finally { removeTestDir(dir); }
});

const CLAUDE = [
  { type: "user", timestamp: "2026-12-27T11:00:00.000Z", message: { content: [{ type: "text", text: '<channel source="telegram" chat_id="42" message_id="5" user="Оля" ts="x">Сделай отчёт</channel>' }] } },
  { type: "user", isMeta: true, timestamp: "2026-12-27T11:00:00.500Z", message: { content: "служебная вставка" } },
  { type: "assistant", timestamp: "2026-12-27T11:00:01.000Z", message: { content: [
    { type: "thinking", thinking: "думаю" }, { type: "text", text: "Смотрю." },
    { type: "tool_use", id: "a", name: "Read", input: { file_path: "C:/w/report.md" } },
    { type: "tool_use", id: "b", name: "Bash", input: { command: "npm run build" } },
  ] } },
  { type: "user", timestamp: "2026-12-27T11:00:02.000Z", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "x".repeat(500) }] } },
  { type: "assistant", timestamp: "2026-12-27T11:00:03.000Z", message: { content: [{ type: "tool_use", id: "c", name: "mcp__plugin_telegram_telegram__reply", input: { chat_id: "42", text: "Готово" } }] } },
  { type: "user", timestamp: "2026-12-27T11:05:00.000Z", message: { content: [{ type: "text", text: '<channel source="telegram" chat_id="-1007" user="Петя" ts="y">А мне?</channel>' }] } },
  { type: "assistant", timestamp: "2026-12-27T11:05:01.000Z", error: "rate_limit", isApiErrorMessage: true, message: { content: [{ type: "text", text: "5-hour limit reached ∙ resets 4am" }] } },
  { type: "assistant", timestamp: "2026-12-27T11:06:01.000Z", error: "server_error", isApiErrorMessage: true, message: { content: [{ type: "text", text: "API Error: 529 Overloaded" }] } },
  { type: "system", subtype: "compact_boundary", timestamp: "2026-12-27T11:07:00.000Z", content: "Conversation compacted" },
];

test("Claude общего режима: ходы по каналу с чатом, шаги, лимит и сбой API; фильтр по чату", () => {
  const dir = tmp();
  try {
    const file = join(dir, `${SID}.jsonl`);
    writeFileSync(file, CLAUDE.map(line).join(""));
    const feed = buildActivity({ sources: [transcriptSource(file)], t: en, lang: "en" });
    assert.deepEqual(feed.entries.map((e) => [e.kind, e.chat]), [
      ["turn", "dm-42"], ["step", "dm-42"], ["step", "dm-42"], ["turn", "grp-1007"], ["limit", "grp-1007"], ["error", "grp-1007"], ["system", "grp-1007"],
    ]);
    assert.equal(feed.entries[0].text, en("activity.turn.from", { name: "Оля" }));
    assert.equal(feed.entries[2].text, en("command.build"));
    assert.equal(feed.entries[2].detail, "npm run build", "сама команда — рядом, для «Работы агента»");
    assert.match(feed.entries[4].text, /Claude/);
    assert.equal(feed.entries[5].text, en("activity.error.api", { text: "API Error: 529 Overloaded" }));
    const own = buildActivity({ sources: [transcriptSource(file)], chat: "dm-42", t: en });
    assert.deepEqual(own.entries.map((e) => e.kind), ["turn", "step", "step"]);

    // Хвост с середины файла: первая строка оборвана — отброшена, не «битая запись».
    const chunk = readLinesAfter(file, null, { tailBytes: 200 });
    assert.ok(chunk.lines.every((l) => { try { JSON.parse(l.text); return true; } catch { return false; } }));
  } finally { removeTestDir(dir); }
});

test("«сессия на чат»: сессии чатов агента, записи — с чатом сессии; один чат — только его", () => {
  const dir = tmp();
  try {
    const stateDir = join(dir, "agent");
    const projects = join(dir, "projects");
    const workDir = join(dir, "work");
    mkdirSync(join(stateDir, "router"), { recursive: true });
    writeFileSync(join(stateDir, "router", "status.json"), JSON.stringify({ chats: [{ key: "dm-42", state: "idle" }, { key: "grp-7", state: "idle" }] }));
    for (const [key, sid] of [["dm-42", SID], ["grp-7", SID2]]) {
      mkdirSync(join(stateDir, "chats", key), { recursive: true });
      writeFileSync(join(stateDir, "chats", key, "session.id"), `${sid}\n`);
    }
    const folder = join(projects, claudeProjectKey(workDir));
    mkdirSync(folder, { recursive: true });
    // В сессии чата канал без chat_id: чат — тот, чья это сессия.
    writeFileSync(join(folder, `${SID}.jsonl`), line({ type: "user", timestamp: "2026-12-27T09:00:00.000Z", message: { content: "<channel user=\"Оля\">Привет</channel>" } })
      + line({ type: "assistant", timestamp: "2026-12-27T09:00:01.000Z", message: { content: [{ type: "tool_use", name: "Glob", input: { pattern: "*.md" } }] } }));
    writeFileSync(join(folder, `${SID2}.jsonl`), line({ type: "user", timestamp: "2026-12-27T09:30:00.000Z", message: { content: "<channel user=\"Петя\">Йо</channel>" } }));
    mkdirSync(join(stateDir, "chat-log"));
    writeFileSync(join(stateDir, "chat-log", "-7.jsonl"), line({ id: 9, at: "2026-12-27T09:29:59.000Z", from: "petya", text: "Йо" }));

    const all = buildActivity({ sources: agentActivitySources({ engine: "claude", stateDir, perChat: true, projectsRoot: projects }), t: ru });
    assert.deepEqual(all.entries.map((e) => [e.kind, e.chat]), [["turn", "dm-42"], ["step", "dm-42"], ["in", "grp-7"], ["turn", "grp-7"]]);
    const one = buildActivity({ sources: agentActivitySources({ engine: "claude", stateDir, perChat: true, chat: "grp-7", projectsRoot: projects }), chat: "grp-7", t: ru });
    assert.deepEqual(one.entries.map((e) => e.kind), ["in", "turn"]);
  } finally { removeTestDir(dir); }
});

test("«сейчас»: работает — последний шаг; лимит — строка лимита; простой, сон, сбой; без супервизора — пусто", () => {
  const states = [
    { code: "working", label: "работает" }, { code: "idle", label: "простаивает" }, { code: "sleeping", label: "спит" },
    { code: "limit", label: "ЛИМИТ", hint: "h", fix: { page: "agent" } }, { code: "need-login", label: "НУЖЕН ЛОГИН", hint: "войдите", fix: { page: "agent" } }, { code: "closed", label: "закрыт" },
  ];
  const since = "2026-12-27T10:00:00.000Z";
  const now = (entry, last = null, chat = null) => activityNow({ entry, states, last, chat, t: ru });
  assert.deepEqual(now({ state: "working", since }, { kind: "step", text: "смотрит menu.md" }), { kind: "working", text: "смотрит menu.md", since });
  assert.deepEqual(now({ state: "working", since }, { kind: "out", text: "x" }), { kind: "working", text: ru("activity.now.working"), since });
  assert.equal(activityNow({ entry: { state: "need-login", since }, states, hint: "перезапустите", t: ru }).text, "НУЖЕН ЛОГИН: перезапустите", "точная подсказка агента — вместо каталога");
  assert.deepEqual(now({ state: "limit", since, limit: { message: "Лимит ChatGPT закончился" } }), { kind: "limit", text: "Лимит ChatGPT закончился", since });
  assert.equal(now({ state: "idle", since }).kind, "idle");
  assert.equal(now({ state: "sleeping", since }).kind, "sleeping");
  assert.deepEqual(now({ state: "need-login", since }), { kind: "error", text: "НУЖЕН ЛОГИН: войдите", since });
  assert.deepEqual(now({ state: "closed", since }), { kind: null, text: "закрыт", since });
  assert.deepEqual(now(null), { kind: null, text: "", since: null });
  assert.equal(now({ state: "idle", since, chats: [{ key: "dm-1", state: "working" }] }, null, "dm-1").kind, "working", "у чата — состояние чата");
});

// --- маршрут ---------------------------------------------------------------------------

const SECRET = "test-secret-value-1234567890";
const TOKEN = "987654321:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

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
        resolve({ status: res.statusCode, text, json });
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
  const res = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "GET", path: url.pathname + url.search, headers: { Host: `127.0.0.1:${port}` } }, resolve);
    req.on("error", reject);
    req.end();
  });
  res.resume();
  const cookie = res.headers["set-cookie"][0].split(";")[0];
  const csrf = /^\/#k=([A-Za-z0-9_-]+)$/.exec(res.headers.location)[1];
  const headers = { Cookie: cookie, "X-CSRF-Token": csrf };
  return {
    get: (p) => call(port, "GET", p, headers),
    send: (method, p, body) => call(port, method, p, { ...headers, Origin: `http://127.0.0.1:${port}` }, body),
  };
}

test("сервер: лента за входом, ровно по договору, курсор — продолжение, чужой чат и агент — отказ", async () => {
  const dir = tmp();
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
    writeFileSync(join(stateDir, "session.id"), `${SID}\n`);
    const folder = join(dir, ".claude", "projects", claudeProjectKey(workDir));
    mkdirSync(folder, { recursive: true });
    const transcript = join(folder, `${SID}.jsonl`);
    writeFileSync(transcript, CLAUDE.slice(0, 3).map(line).join(""));
    mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime"), { recursive: true });
    const until = new Date(Date.now() + 3600_000).toISOString();
    writeFileSync(statusPath(env), JSON.stringify({ writtenAt: new Date().toISOString(), supervisor: { pid: process.pid },
      agents: [{ key: "claude:helper", kind: "claude", name: "helper", state: "limit", since: "2026-12-27T11:05:01.000Z", pid: process.pid, limit: { until, engine: "claude" } }] }));

    assert.equal((await call(port, "GET", "/api/agents/helper/activity")).status, 401, "без входа — закрыто");
    const first = await s.get("/api/agents/helper/activity");
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(Object.keys(first.json).sort(), ["cursor", "entries", "now", "reset"]);
    assert.equal(first.json.reset, false);
    assert.deepEqual(first.json.entries.map((e) => e.kind), ["turn", "step", "step"]);
    assert.deepEqual(Object.keys(first.json.now).sort(), ["kind", "since", "text"]);
    assert.equal(first.json.now.kind, "limit");
    assert.match(first.json.now.text, /Claude/);

    const status = await s.get("/api/status");
    const entry = status.json.agents.find((a) => a.key === "claude:helper");
    assert.deepEqual([entry.limit.until, entry.limit.engine], [until, "claude"]);
    assert.equal(entry.limit.message, first.json.now.text, "строка лимита одна: «Требуют внимания» и «сейчас»");

    appendFileSync(transcript, CLAUDE.slice(3, 5).map(line).join(""));
    const next = await s.get(`/api/agents/helper/activity?after=${encodeURIComponent(first.json.cursor)}`);
    assert.deepEqual([next.json.reset, next.json.entries.length], [false, 0], "итог инструмента и ответ в Telegram — не записи ленты");
    appendFileSync(transcript, line(CLAUDE[5]));
    const more = await s.get(`/api/agents/helper/activity?after=${encodeURIComponent(next.json.cursor)}`);
    assert.deepEqual(more.json.entries.map((e) => [e.kind, e.chat]), [["turn", "grp-1007"]]);
    const filtered = await s.get("/api/agents/helper/activity?chat=dm-42");
    assert.ok(filtered.json.entries.every((e) => e.chat === "dm-42"));
    assert.equal((await s.get("/api/agents/helper/activity?after=%D0%BC%D1%83%D1%81%D0%BE%D1%80")).json.reset, true, "чужой курсор — с конца");
    for (const evil of ["..%2F..", "dm-1%2F..", "x", "dm-"]) assert.equal((await s.get(`/api/agents/helper/activity?chat=${evil}`)).status, 400, evil);
    assert.equal((await s.get("/api/agents/nobody/activity")).status, 404);
    assert.equal((await s.get("/api/agents/..%2Fhelper/activity")).status, 404);
    assert.equal((await s.send("POST", "/api/agents/helper/activity", {})).status, 404, "только чтение");
  } finally { server.close(); removeTestDir(dir); }
});

test("имя файла в шаге — с путём любой системы, на любой системе", () => {
  for (const path of ["C:\\work\\notes\\menu.md", ".\\menu.md", "/srv/work/menu.md", "notes/menu.md"]) {
    assert.equal(stepText("Read", { file_path: path }, ru), ru("activity.step.read", { file: "menu.md" }), path);
  }
});
