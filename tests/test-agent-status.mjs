// Состояние агентов и действия пульта: один источник истины на обе панели.
//
// Супервизор (panel/launch-all.ps1) вычисляет состояние и исполняет действия,
// веб-панель показывает и отправляет. Связывают их два общих каталога —
// console-core/agent-states.json и panel-actions.json. Здесь проверяется, что
// каждая сторона держится каталога РАВЕНСТВОМ: состояние, которое супервизор
// умеет выдать, а каталог не знает (или наоборот), и действие, у которого нет
// клавиши, ветки исполнения или кнопки, — красный тест, а не молчаливый пробел.

import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  AGENT_STATES, PANEL_ACTIONS, agentLogTail, claudeTranscriptEntries, codexRolloutEntries,
  commandsDir, enqueueCommand, ensureSupervisor, maskSecrets, parseAgentKey, readFleetStatus,
  statusPath, summarizeStates, supervisorLaunchCommand, validateCommand,
} from "../console-core/index.mjs";
import { appScripts } from "./helpers/page-scripts.mjs";
import { supervisorSource } from "./helpers/supervisor-source.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8").replace(/^﻿/, "");
const launchAll = read("panel/launch-all.ps1");
// Функции супервизора — в launch-all.ps1 и его модулях panel/supervisor-*.ps1.
const supervisor = supervisorSource(root);
const codes = new Set(AGENT_STATES.map((s) => s.code));
const ids = new Set(PANEL_ACTIONS.map((a) => a.id));

/** Тело функции PowerShell по имени: от объявления до следующей функции верхнего уровня. */
function psFunction(source, name) {
  const start = source.indexOf(`function ${name}`);
  assert.ok(start >= 0, `в коде супервизора нет функции ${name}`);
  const next = source.slice(start + 1).search(/\n(function |# ---|\$script:)/);
  return source.slice(start, next < 0 ? undefined : start + 1 + next);
}

test("коды состояний уникальны, у каждого подпись, тон и цвет консоли", () => {
  assert.equal(codes.size, AGENT_STATES.length);
  for (const s of AGENT_STATES) {
    assert.ok(s.label && s.tone && s.consoleColor && s.hint, s.code);
  }
});

test("у каждого состояния решено, нужен ли человек: fix — действие пульта или страница агента", () => {
  // Поле обязано стоять у КАЖДОГО состояния (null — «не нужен»): новое состояние без
  // решения краснит здесь, а не тихо выпадает из полосы «Требуют внимания» веб-панели.
  const agentActions = new Set(PANEL_ACTIONS.filter((a) => a.scope === "agent").map((a) => a.id));
  for (const s of AGENT_STATES) {
    assert.ok(Object.hasOwn(s, "fix"), `у состояния ${s.code} нет поля fix`);
    if (s.fix === null) continue;
    const keys = Object.keys(s.fix).sort();
    if (s.fix.action) {
      assert.deepEqual(keys, ["action"], s.code);
      assert.ok(agentActions.has(s.fix.action), `${s.code}: fix.action ${s.fix.action} — не действие агента из panel-actions.json`);
    } else {
      assert.deepEqual(keys, ["label", "page"], s.code);
      assert.equal(s.fix.page, "agent", s.code);
      assert.ok(s.fix.label.trim(), s.code);
    }
  }
  // Тон «проблемы» и fix согласованы: всё, что панель красит тоном warn/stall/danger, зовёт человека.
  const problemTones = new Set(["warn", "stall", "danger"]);
  assert.deepEqual(AGENT_STATES.filter((s) => problemTones.has(s.tone)).map((s) => s.code).sort(),
    AGENT_STATES.filter((s) => s.fix).map((s) => s.code).sort());
});

test("супервизор выдаёт РОВНО те состояния, что в каталоге", () => {
  const rows = ["Get-ClaudeOwnLook", "Get-CodexOwnLook", "Get-SecretaryOwnLook", "Get-ClaudeStatusRow", "Get-CodexStatusRow", "Get-SecretaryStatusRow", "Set-RowLockState"].map((name) => psFunction(supervisor, name)).join("\n");
  const sleep = psFunction(supervisor, "Get-SleepStatusCode");
  const emitted = new Set([
    ...[...rows.matchAll(/\$state\s*=\s*'([a-z-]+)'/g)].map((m) => m[1]),
    ...[...rows.matchAll(/\{\s*'([a-z]+(?:-[a-z]+)*)'\s*\}/g)].map((m) => m[1]),
    ...[...sleep.matchAll(/return\s+'([a-z-]+)'/g)].map((m) => m[1]),
  ]);
  assert.deepEqual([...emitted].sort(), [...codes].sort());
  // И ни одной подписи литералом мимо каталога — прежняя форма «$status = 'закрыт'».
  assert.doesNotMatch(rows, /\$status\s*=\s*'/);
  assert.equal(rows.match(/\$status = Get-AgentStateLabel \$state \$look\.Args/g)?.length, 3);
});

test("решения PowerShell — по коду состояния, а не по его подписи", () => {
  // Подпись («простаивает») переводится и правится в каталоге: сравнение с ней молча
  // выключило бы сон, доставку расписания и ввод таймеров. Сравнивается StateCode.
  const labels = AGENT_STATES.flatMap((s) => [s.label, ...(s.countFormat ? [s.countFormat.replace(/\s*\{\d\}.*$/, "")] : [])]);
  for (const dir of ["panel", "agents/claude", "agents/codex"]) {
    for (const name of readdirSync(join(root, dir)).filter((f) => f.endsWith(".ps1"))) {
      const code = read(`${dir}/${name}`).split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join("\n");
      assert.doesNotMatch(code, /\.Статус\s*-(c|i)?(eq|ne|like|notlike|match|notmatch|in|notin)\b/i, `${dir}/${name}: сравнение подписи состояния`);
      for (const label of labels) {
        assert.ok(!code.includes(`-eq '${label}'`) && !code.includes(`-ne '${label}'`), `${dir}/${name}: сравнение с подписью «${label}»`);
      }
    }
  }
});

test("действия супервизора, клавиши консоли и кнопки веба — один набор", () => {
  // Ветки исполнения.
  const invoke = psFunction(supervisor, "Invoke-PanelAction");
  const branches = new Set([...invoke.matchAll(/^\s{8}'([a-z-]+)'\s*\{/gm)].map((m) => m[1]));
  assert.deepEqual([...branches].sort(), [...ids].sort());

  // Клавиши: сама консоль обрабатывает только навигацию, остальное — через каталог.
  const loop = launchAll.slice(launchAll.indexOf("switch ([string]$key.Key)"));
  const own = new Set([...loop.slice(0, loop.indexOf("default {")).matchAll(/^\s+'([A-Za-z]+)'\s*\{/gm)].map((m) => m[1]));
  assert.deepEqual([...own].sort(), JSON.parse(readFileSync(join(root, "console-core", "panel-actions.json"), "utf8")).navigationKeys.sort());
  assert.match(loop, /Resolve-ConsoleKeyAction \(\[string\]\$key\.Key\)/);
  // Клавиша есть у каждого действия, КРОМЕ действий чата: строк чатов в консоли нет
  // (docs/ЧАТЫ.md), их кнопки — только в вебе, — и дел панели: их просят из Telegram. Равенством, а не «у кого-то есть».
  for (const action of PANEL_ACTIONS) {
    assert.equal(action.consoleKeys.length === 0, ["chat", "job"].includes(action.scope), `${action.id}: клавиша есть ровно у действий не-чата и не дел панели`);
  }
  const byKey = new Map();
  for (const action of PANEL_ACTIONS) for (const key of action.consoleKeys) byKey.set(key, [...(byKey.get(key) ?? []), action.id]);
  for (const [key, actions] of byKey) {
    // Одна клавиша — одно действие; единственное исключение — Enter/Space: запуск или остановка по живости.
    if (actions.length > 1) assert.deepEqual(actions.sort(), ["start", "stop"], `клавиша ${key}`);
  }

  // Кнопки веба: у каждого действия есть место на странице (код страницы — app-*.js и app.js).
  const app = appScripts().map((name) => read(`web-panel/public/${name}`)).join("\n");
  const placement = /const ACTION_PLACEMENT = \{([\s\S]*?)\};/.exec(app)?.[1] ?? "";
  const placed = new Set([...placement.matchAll(/"?([a-z-]+)"?\s*:/g)].map((m) => m[1]));
  assert.deepEqual([...placed].sort(), [...ids].sort());
  // quit своей кнопки в вебе не имеет: службу останавливает вариант «Всё» окна «Остановить»
  // (POST /api/shutdown выполняет stop-all и quit), отдельная кнопка дублировала бы его.
  const viaShutdown = new Set(["quit"]);
  // «Проверить» кнопки нет: страница опрашивает состояние сама.
  const notInWeb = new Set(["refresh", "liver"]);
  const chatList = /function chatActions\(chat\) \{([\s\S]*?)\n  \}/.exec(read("web-panel/public/dash-agent.js"))?.[1] ?? "";
  const chatActionIds = new Set([...chatList.matchAll(/\{ id: "([a-z-]+)"/g)].map((m) => m[1]));
  assert.ok(chatActionIds.size > 0, "dash-agent.js: список действий чата");
  for (const id of ids) {
    if (notInWeb.has(id)) { assert.match(app, new RegExp(`${id}: "none"`), `${id}: в вебе без кнопки — намеренно`); continue; }
    if (viaShutdown.has(id)) { assert.match(app, /api\("POST", "\/api\/shutdown"/, `${id}: окно «Остановить»`); continue; }
    // Действия чата — общим списком dash.js (chatActions): его рисуют страница агента, строка чата
    // в таблице и «Переписка» карточки одной функцией chatButtons → actionButton.
    if (chatActionIds.has(id)) { assert.match(app, /AgentDash\.chatActions\(chat\)\.map\(\(a\) => actionButton\(a\.id,/, `${id}: chatButtons`); continue; }
    // Кнопки таймеров — в общем списке таймеров (timers.js), он и на странице агента, и в карточке.
    // Выключатель паузы агентов — в шапке, его рисует pause.js.
    assert.match(app + read("web-panel/public/timers.js") + read("web-panel/public/pause.js"), new RegExp(`(actionButton|runAction)\\("${id}"`), `кнопка ${id} не нарисована`);
  }
});

test("у каждого тона состояния есть цвет в стилях веба — равенством", () => {
  const css = read("web-panel/public/style.css");
  const styled = new Set([...css.matchAll(/^\.st-([a-z]+), \.tone-\1 \{/gm)].map((m) => m[1]));
  const tones = new Set([...AGENT_STATES.map((s) => s.tone), "unknown"]);
  assert.deepEqual([...styled].sort(), [...tones].sort());
});

test("счёт по состояниям — по всем кодам, с нулями", () => {
  const summary = summarizeStates([{ state: "working" }, { state: "working" }, { state: "sleeping" }, { state: "чужое" }]);
  assert.deepEqual(Object.keys(summary).sort(), [...codes].sort());
  assert.equal(summary.working, 2);
  assert.equal(summary.sleeping, 1);
  assert.equal(summary.idle, 0);
});

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "ac-status-"));
  return { dir, env: { AGENT_CONSOLE_HOME: join(dir, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "channels"), AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(dir, ".secretary"), USERPROFILE: dir } };
}

function writeStatus(env, { pid = process.pid, writtenAt = new Date().toISOString(), agents = [] } = {}) {
  mkdirSync(dirname(statusPath(env)), { recursive: true });
  writeFileSync(statusPath(env), JSON.stringify({ version: 1, supervisor: { pid, mode: "headless", startedAt: writtenAt }, writtenAt, sleepEnabled: true, agents }));
}

test("снимок супервизора: каждый отказ называется своим именем", () => {
  const { dir, env } = tempEnv();
  try {
    assert.equal(readFleetStatus(env).reason, "not-started");
    mkdirSync(dirname(statusPath(env)), { recursive: true });
    writeFileSync(statusPath(env), "{ полу");
    assert.equal(readFleetStatus(env).reason, "unreadable");
    writeStatus(env, { agents: [{ key: "claude:a", state: "working", label: "работает", pid: 5 }, { key: "../x", state: "idle" }, { key: "codex:b", state: "из будущего" }] });
    const ok = readFleetStatus(env);
    assert.equal(ok.running, true);
    assert.deepEqual(ok.agents.map((a) => `${a.key}=${a.state}`), ["claude:a=working", "codex:b=unknown"], "чужой ключ отброшен, неизвестный код не выдан за известный");
    assert.equal(readFleetStatus(env, { isAlive: () => false }).reason, "process-gone");
    writeStatus(env, { writtenAt: new Date(Date.now() - 120_000).toISOString() });
    assert.equal(readFleetStatus(env).reason, "stale");
  } finally { removeTestDir(dir); }
});

test("служба запускается: снимок прошлого запуска не выдаётся ни за текущий, ни за «не работает»", () => {
  const { dir, env } = tempEnv();
  const now = Date.now();
  const marker = join(env.AGENT_CONSOLE_HOME, "runtime", "supervisor-starting.json");
  const mark = (agoMs) => { mkdirSync(dirname(marker), { recursive: true }); writeFileSync(marker, JSON.stringify({ at: new Date(now - agoMs).toISOString() })); };
  try {
    mark(2_000);
    assert.equal(readFleetStatus(env, { now }).reason, "starting", "снимка ещё нет");
    writeStatus(env, { writtenAt: new Date(now - 3_600_000).toISOString(), agents: [{ key: "claude:a", state: "idle" }] });
    const starting = readFleetStatus(env, { now, isAlive: () => false });
    assert.equal(starting.reason, "starting");
    assert.equal(starting.running, false);
    assert.deepEqual(starting.agents, [], "состояния прошлого запуска не показываются");
    writeStatus(env, { writtenAt: new Date(now - 1_000).toISOString(), agents: [{ key: "claude:a", state: "idle" }] });
    assert.equal(readFleetStatus(env, { now }).running, true, "первый снимок новой службы — работает");
    assert.equal(readFleetStatus(env, { now, isAlive: () => false }).reason, "process-gone", "служба упала после первого снимка — так и сказано");
    writeStatus(env, { writtenAt: new Date(now - 3_600_000).toISOString() });
    mark(61_000);
    assert.equal(readFleetStatus(env, { now, isAlive: () => false }).reason, "process-gone", "дольше минуты не поднялась — не работает");
    rmSync(statusPath(env));
    assert.equal(readFleetStatus(env, { now }).reason, "not-started");
    writeFileSync(marker, "{ полу");
    assert.equal(readFleetStatus(env, { now }).reason, "not-started", "битая отметка — не «запускается»");
  } finally { removeTestDir(dir); }
});

test("команда пульта: проверка до записи, файл забирает супервизор", () => {
  assert.throws(() => validateCommand({ action: "format-disk" }), /неизвестное действие/);
  assert.throws(() => validateCommand({ action: "start" }), /нужен агент/);
  assert.throws(() => validateCommand({ action: "start", target: "claude:../../x" }), /нужен агент/);
  assert.throws(() => validateCommand({ action: "stop-all", target: "claude:a" }), /нет цели/);
  assert.throws(() => validateCommand({ action: "model", target: "claude:a", value: "gpt" }), /модель/);
  assert.throws(() => validateCommand({ action: "sleep", value: "maybe" }), /сон/);
  // Экран таймеров (value = screen) открывает только клавиша консоли: команда извне
  // его не откроет, иначе супервизор в окне встал бы в ожидании клавиш.
  assert.throws(() => validateCommand({ action: "timers", target: "claude:a", value: "screen" }), /только sync/);
  assert.equal(validateCommand({ action: "timers", target: "claude:a", value: "sync" }).value, "sync");
  assert.equal(parseAgentKey("secretary:.."), null);
  const { dir, env } = tempEnv();
  try {
    const id = enqueueCommand(env, { action: "restart", target: "claude:shop" });
    const files = readdirSync(commandsDir(env));
    assert.deepEqual(files, [`${id}.json`], "временный файл не остаётся и не похож на команду");
    const body = JSON.parse(readFileSync(join(commandsDir(env), files[0]), "utf8"));
    assert.deepEqual({ ...body, issuedAt: undefined }, { id, action: "restart", target: "claude:shop", value: "", issuedAt: undefined });
  } finally { removeTestDir(dir); }
});

test("журнал: коротко, без токенов, по виду агента", () => {
  assert.equal(maskSecrets("токен 123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA и ключ sk-abcdefghijklmnopqrstu"), "токен ••• и ключ •••");
  // Токен внутри адреса Bot API: перед цифрами «bot», границы слова нет. Токены выдуманы.
  const fake = "123456789:FAKEfakeFAKEfakeFAKEfakeFAKEfake-_";
  assert.equal(maskSecrets(`GET https://api.telegram.org/bot${fake}/sendMessage 429`), "GET https://api.telegram.org/bot•••/sendMessage 429");
  assert.equal(maskSecrets(`https://api.telegram.org/file/bot${fake}/photos/file_1.jpg`), "https://api.telegram.org/file/bot•••/photos/file_1.jpg");
  assert.equal(maskSecrets("Authorization: Bearer fake.TOKEN_value-0123456789abcdef"), "Authorization: Bearer •••");
  assert.equal(maskSecrets("authorization: bearer FAKEfakeFAKEfake1234"), "authorization: bearer •••");
  assert.equal(maskSecrets("Bearer short"), "Bearer short", "короткое слово после Bearer — не токен");
  assert.equal(maskSecrets("порт 8080:80, версия 1.3001"), "порт 8080:80, версия 1.3001");
  const claude = claudeTranscriptEntries([
    JSON.stringify({ type: "user", timestamp: "t1", message: { content: '<channel source="telegram">Привет</channel>' } }),
    JSON.stringify({ type: "assistant", timestamp: "t2", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "секрет" } }, { type: "text", text: "x".repeat(500) }] } }),
    JSON.stringify({ type: "user", timestamp: "t3", message: { content: [{ type: "tool_result", content: "содержимое файла" }] } }),
    JSON.stringify({ type: "assistant", isApiErrorMessage: true, message: { content: [{ type: "text", text: "API Error: 500" }] } }),
    "не json",
  ]);
  assert.deepEqual(claude.map((e) => e.who), ["in", "tool", "agent", "error"]);
  assert.equal(claude[0].text, "Привет");
  assert.equal(claude[1].text, "Read", "входные данные инструмента наружу не идут");
  assert.equal(claude[2].text.length, 240);
  assert.ok(!JSON.stringify(claude).includes("содержимое файла"), "результаты инструментов наружу не идут");
  const codex = codexRolloutEntries([
    JSON.stringify({ type: "response_item", timestamp: "t", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "задача" }] } }),
    JSON.stringify({ type: "response_item", timestamp: "t", payload: { type: "function_call", name: "shell", arguments: "rm -rf" } }),
    JSON.stringify({ type: "response_item", timestamp: "t", payload: { type: "function_call_output", output: "вывод" } }),
    JSON.stringify({ type: "response_item", timestamp: "t", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "системное" }] } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "дубль" } }),
  ]);
  assert.deepEqual(codex.map((e) => `${e.who}:${e.text}`), ["in:задача", "tool:shell"]);

  const { dir, env } = tempEnv();
  try {
    const sid = "11111111-2222-4333-8444-555555555555";
    mkdirSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "a"), { recursive: true });
    const session = join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "a", "session.id");
    writeFileSync(session, sid.replace(/5$/, "6"));
    assert.equal(agentLogTail(env, "claude:a").available, false);
    writeFileSync(session, sid);
    mkdirSync(join(dir, ".claude", "projects", "C--work"), { recursive: true });
    writeFileSync(join(dir, ".claude", "projects", "C--work", `${sid}.jsonl`), `${JSON.stringify({ type: "user", message: { content: "привет" } })}\n`);
    assert.deepEqual(agentLogTail(env, "claude:a").entries.map((e) => e.text), ["привет"]);
    const left = join(dir, ".claude", "projects", "A--old", `${sid}.jsonl`);
    mkdirSync(dirname(left));
    writeFileSync(left, `${JSON.stringify({ type: "user", message: { content: "старая копия" } })}\n`);
    utimesSync(left, 1_700_000_000, 1_700_000_000);
    assert.deepEqual(agentLogTail(env, "claude:a").entries.map((e) => e.text), ["привет"]);
    assert.equal(agentLogTail(env, "secretary:x").available, false);
    // Журнал запусков секретаря (launch.log): события лаунчера со временем, stderr моста — «сбой».
    const secDir = join(env.USERPROFILE, ".secretary", "x");
    mkdirSync(secDir, { recursive: true });
    writeFileSync(join(secDir, "launch.log"), "﻿[2026-11-01T03:00:00] запуск: лаунчер pid 1\r\nError: boom 123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\r\n[2026-11-01T03:00:05] мост завершился с кодом 1\r\n");
    const sec = agentLogTail(env, "secretary:x");
    assert.equal(sec.available, true);
    assert.deepEqual(sec.entries.map((e) => `${e.at}|${e.who}|${e.text}`), [
      "2026-11-01T03:00:00|service|запуск: лаунчер pid 1", "|error|Error: boom •••", "2026-11-01T03:00:05|service|мост завершился с кодом 1",
    ]);
    // Журнал только что ушёл в .1: последние записи — из обеих частей, старые — первыми.
    renameSync(join(secDir, "launch.log"), join(secDir, "launch.log.1"));
    assert.deepEqual(agentLogTail(env, "secretary:x").entries, sec.entries);
    writeFileSync(join(secDir, "launch.log"), "[2026-11-01T04:00:00] запуск: лаунчер pid 2\r\n");
    assert.deepEqual(agentLogTail(env, "secretary:x", { limit: 2 }).entries.map((e) => e.at), ["2026-11-01T03:00:05", "2026-11-01T04:00:00"]);
    assert.throws(() => agentLogTail(env, "claude:.."), /неверный агент/);
  } finally { removeTestDir(dir); }
});

test("супервизор поднимается только если не работает, скрыто и без переменных сессии Claude", async () => {
  const calls = [];
  let exitCode = 0;
  const spawnImpl = (file, args, options) => {
    calls.push({ file, args, options });
    const child = new EventEmitter();
    setImmediate(() => child.emit("exit", exitCode));
    return child;
  };
  assert.equal(await ensureSupervisor({ env: {}, spawnImpl, status: { running: true } }), "running");
  assert.equal(calls.length, 0, "живой супервизор второй раз не поднимается");
  const { dir, env: home } = tempEnv();
  const marker = join(home.AGENT_CONSOLE_HOME, "runtime", "supervisor-starting.json");
  try {
    assert.equal(await ensureSupervisor({ env: { AGENT_CONSOLE_HOME: home.AGENT_CONSOLE_HOME, CLAUDECODE: "1", ANTHROPIC_X: "1", PATH: "p", PSModulePath: "C:/pwsh7/Modules" }, spawnImpl, status: { running: false }, platform: "win32" }), "started");
    assert.equal(readFleetStatus(home).reason, "starting", "запуск отдан — служба запускается, а не «не работает»");
    rmSync(marker);
    exitCode = 1;
    await assert.rejects(ensureSupervisor({ env: home, spawnImpl, status: { running: false }, platform: "win32" }), /не запустился/, "отказ запуска не выдаётся за успех");
    assert.equal(readFleetStatus(home).reason, "not-started", "неудачный запуск отметку не ставит");
  } finally { removeTestDir(dir); }
  assert.equal(calls.length, 2);
  const { file, args, options } = calls[0];
  assert.equal(file, windowsProgram("powershell.exe"));
  // Без detached: без консоли powershell молча не запускает ничего.
  assert.equal(options.detached, undefined);
  assert.equal(options.windowsHide, true);
  // И без PSModulePath: под pwsh 7 он ломает загрузку модулей в powershell.exe 5.1.
  assert.deepEqual(Object.keys(options.env).sort(), ["AGENT_CONSOLE_HOME", "PATH"]);
  const script = Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
  assert.equal(script, supervisorLaunchCommand());
  assert.match(script, /-WindowStyle Hidden/);
  assert.match(script, /'-Headless'/);
  assert.match(script, /panel[\\/]launch-all\.ps1/);
});

test("проход статуса не дорожает со временем: подпись модели — словарь, снимок процессов один на проход", { skip: process.platform !== "win32" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const models = read("panel/claude-models.ps1");
  const hold = launchAll.match(/^\$script:processSnapshotHoldUntil = .*$/m)[0];
  const helper = (name) => `. '${join(root, "tests", "helpers", name).replace(/'/g, "''")}'`;
  const script = [
    helper("StrictCommands.ps1"),
    helper("SupervisorSource.ps1"),
    hold,
    "$script:supervisorProblems = @{}",
    "$script:cimCalls = 0",
    "function Get-CimInstance { [CmdletBinding()] param([Parameter(Position = 0)]$ClassName, $OperationTimeoutSec) $script:cimCalls++; [pscustomobject]@{ ProcessId = 4 } }",
    "$out = @((Get-ClaudeModelLabel 'claude-opus-5-5'), (Get-ClaudeModelLabel 'claude-x-unknown'))",
    "$null = Get-ProcessSnapshot; $script:processSnapshotHoldUntil = (Get-Date).AddSeconds(30)",
    "Start-Sleep -Milliseconds 700; $null = Get-ProcessSnapshot; $out += $script:cimCalls",
    "$script:processSnapshotHoldUntil = [DateTime]::MinValue; $last = Get-ProcessSnapshot; $out += $script:cimCalls",
    // Удачный опрос, а не ветка сбоя WMI: процесс в снимке, в журнале пусто.
    "$out += [int]$last.ById.ContainsKey(4); $out += $script:supervisorProblems.Count",
    "$out -join '|'",
  ].join("\n");
  const out = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", "-"], { windowsHide: true, input: script, encoding: "utf8" }).trim();
  assert.equal(out.split(/\r?\n/).pop(), "Opus 5.5|claude-x-unknown|1|2|1|0");
  assert.ok(launchAll.includes(". (Join-Path $PSScriptRoot 'claude-models.ps1')"), "супервизор берёт подписи из общей таблицы");
  assert.doesNotMatch(psFunction(models, "Get-ClaudeModelLabel") + psFunction(models, "Test-ClaudeModelKnown"), /Where-Object|Select-Object/);
  const rows = psFunction(supervisor, "Get-AgentStatusRows");
  assert.match(rows, /processSnapshotHoldUntil = \(Get-Date\)\.AddSeconds/);
  assert.match(rows, /processSnapshotHoldUntil = \[DateTime\]::MinValue\s+return \$statusRows/);
});
