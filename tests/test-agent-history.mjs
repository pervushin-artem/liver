// История агента (вкладка «История» карточки, console-core/agent-history.mjs): журнал —
// дописывание, ротация, битые строки; смена состояния у обоих супервизоров (служба Node и
// PowerShell — один формат); тексты событий в ru и en; таймеры, решение о разрешении; маршрут
// настоящего сервера (вход, договор ответа, «показать ещё»). Данные выдуманные, каталоги временные.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  HISTORY_CLASSES, HISTORY_KINDS, STATE_CLASSES, createStateRecorder, describeEvent, historyFile, historyKeys, lastStateClass, readEvents, recordEvent,
} from "../console-core/agent-history.mjs";
import { AGENT_STATES, enqueueCommand, readCommandResult } from "../console-core/agent-status.mjs";
import { knownEngine } from "../console-core/engines.mjs";
import { loadMessages, panelTranslator, translator } from "../console-core/i18n.mjs";
import { addTimer, deleteTimer, updateTimer } from "../console-core/timers.mjs";
import { realTimers } from "../console-core/service/real.mjs";
import { createService } from "../console-core/service/service.mjs";
import { createPermissionRelay } from "../claude-router/permission-relay.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { killAgent } from "../console-core/platform/agent-stop.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { startServer } from "../web-panel/server.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";
import { launchAuthorization } from "../web-panel/auth.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ru = translator("ru");
const en = translator("en");
const T0 = Date.parse("2026-12-01T09:00:00.000Z");
const at = (s) => new Date(T0 + s * 1000);

function sandbox() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-history-")));
  const env = {
    ...cleanEnv(dir), AGENT_CONSOLE_HOME: join(dir, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(dir, "secretary"),
  };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  return { dir, env, done: () => removeTestDir(dir) };
}

test("журнал: дописывание, новые сверху, страницы через before, чужое не пишется", () => {
  const { env, done } = sandbox();
  try {
    for (let i = 0; i < 7; i++) assert.ok(recordEvent("helper", "token", {}, { env, now: at(i) }));
    assert.equal(recordEvent("helper", "nonsense", {}, { env }), null, "неизвестный вид");
    assert.equal(recordEvent("../evil", "token", {}, { env }), null, "id не из реестра — без файла за пределами каталога");
    assert.equal(recordEvent("Helper", "token", {}, { env }), null);
    const first = readEvents("helper", { env, limit: 3 });
    assert.equal(first.entries.length, 3);
    assert.equal(first.more, true);
    assert.deepEqual(first.entries.map((e) => e.time), [at(6), at(5), at(4)].map((d) => d.toISOString()), "новые сверху");
    const second = readEvents("helper", { env, limit: 3, before: first.entries.at(-1).id });
    assert.deepEqual(second.entries.map((e) => e.time), [at(3), at(2), at(1)].map((d) => d.toISOString()));
    const last = readEvents("helper", { env, limit: 3, before: second.entries.at(-1).id });
    assert.deepEqual([last.entries.length, last.more], [1, false]);
    assert.deepEqual(readEvents("nobody", { env }), { entries: [], more: false });
    assert.equal(readEvents("helper", { env, limit: 100000 }).entries.length, 7, "предел страницы — не отказ");
  } finally { done(); }
});

test("журнал: параметры только короткие и плоские — ни вложенных объектов, ни длинного текста", () => {
  const { env, done } = sandbox();
  try {
    recordEvent("helper", "timer", { title: "x".repeat(500), nested: { secret: "s" }, list: ["a", { b: 1 }], ok: true, n: 3, bad: NaN, "we-ird": "1" }, { env });
    const [entry] = readEvents("helper", { env }).entries;
    assert.equal(entry.params.title.length, 80);
    assert.deepEqual(Object.keys(entry.params).sort(), ["list", "n", "ok", "title"]);
    assert.deepEqual(entry.params.list, ["a"]);
  } finally { done(); }
});

test("журнал: больше предела — в .1, на диске не больше двух частей; битые строки пропускаются", () => {
  const { env, done } = sandbox();
  try {
    for (let i = 0; i < 40; i++) recordEvent("helper", "timer", { change: "added", title: `t${i}` }, { env, now: at(i), maxBytes: 600 });
    const file = historyFile("helper", env);
    assert.ok(existsSync(`${file}.1`) && !existsSync(`${file}.2`));
    assert.ok(readFileSync(file).length <= 600 + 200 && readFileSync(`${file}.1`).length <= 600 + 200, "каждая часть — около предела");
    const all = readEvents("helper", { env, limit: 200 }).entries;
    assert.equal(all[0].params.title, "t39", "свежее не теряется");
    assert.ok(all.length < 40, "старое ушло с ротацией");
    // Пропавшая с ротацией запись в before — продолжение по времени, а не с начала.
    const gone = `${at(0).getTime().toString(36)}-abcdef`;
    assert.deepEqual(readEvents("helper", { env, before: gone }).entries, []);

    appendFileSync(file, "не JSON\n{\"id\":\"x\",\"time\":\"2026\",\"kind\":\"token\"}\n{\"id\":\"mj00aaaa-abcdef\",\"time\":\"2026-12-01T10:00:00Z\",\"kind\":\"evil\"}\n[1,2]\n\n");
    appendFileSync(file, `${JSON.stringify({ id: "mj00zzzz-abcdef", time: "2026-12-02T10:00:00.000Z", kind: "prompt", params: [1] })}\n`);
    const after = readEvents("helper", { env, limit: 200 }).entries;
    assert.equal(after.length, all.length + 1, "битые и чужого вида строки пропущены");
    assert.deepEqual([after[0].kind, after[0].params], ["prompt", {}]);
  } finally { done(); }
});

test("каталог состояний: у каждого состояния решено, идёт ли оно в историю", () => {
  for (const s of AGENT_STATES) {
    assert.ok(Object.hasOwn(s, "history"), `${s.code}: нет поля history`);
    assert.ok(s.history === null || (typeof s.history === "string" && s.history), s.code);
  }
  assert.equal(STATE_CLASSES.working, STATE_CLASSES.idle, "ход агента в историю не идёт");
  assert.equal(STATE_CLASSES.starting, null);
  for (const cls of HISTORY_CLASSES) {
    const { key } = describeEvent({ id: "x", time: at(0).toISOString(), kind: "state", params: { state: cls } }, ru);
    assert.notEqual(key, "history.state.other", `${cls}: у класса нет своих слов`);
  }
});

test("смена состояния: пишется смена класса, переходные пропускаются, перезапуск супервизора не повторяет", () => {
  const { env, done } = sandbox();
  try {
    let clock = T0;
    const rec = createStateRecorder({ env, now: () => clock });
    const step = (state, extra = {}) => { clock += 1000; rec.note([{ agentId: "helper", engine: "claude", state, ...extra }]); };
    for (const s of ["closed", "starting", "idle", "working", "idle", "permission-wait", "sleeping", "sleep-probe-failed", "starting", "working", "limit", "idle", "crashed", "crash-loop", "starting", "idle"]) {
      step(s, s === "limit" ? { limitUntil: "2026-12-01T12:00:00.000Z" } : {});
    }
    const states = () => readEvents("helper", { env, limit: 200 }).entries.reverse().map((e) => [e.params.state, e.params.from ?? null]);
    assert.deepEqual(states(), [
      ["stopped", null], ["running", "stopped"], ["sleeping", "running"], ["running", "sleeping"], ["limit", "running"],
      ["running", "limit"], ["crashed", "running"], ["crash-loop", "crashed"], ["running", "crash-loop"],
    ]);
    const limit = readEvents("helper", { env, limit: 200 }).entries.find((e) => e.params.state === "limit");
    assert.deepEqual([limit.params.engine, limit.params.until], ["claude", "2026-12-01T12:00:00.000Z"]);
    assert.equal(lastStateClass("helper", env), "running");
    const again = createStateRecorder({ env, now: () => clock });
    again.note([{ agentId: "helper", engine: "claude", state: "working" }]);
    assert.equal(states().length, 9, "новый супервизор помнит последнее с диска");
    again.note([{ agentId: "helper", engine: "claude", state: "unknown" }, { agentId: "", state: "idle" }]);
    assert.equal(states().length, 9, "неизвестное состояние и пустой id не пишутся");
  } finally { done(); }
});

// Общий золотой набор с супервизором Windows (Test-AgentStatus.ps1): те же снимки флота дают те
// же строки журнала — равенством params, без лишних полей.
test("смена состояния: золотой набор tests/fixtures/agent-history-states.json — те же записи, что у супервизора Windows", () => {
  const { env, done } = sandbox();
  try {
    const golden = JSON.parse(readFileSync(join(root, "tests", "fixtures", "agent-history-states.json"), "utf8"));
    const start = Date.parse(golden.start);
    let clock = start;
    const rec = createStateRecorder({ env, now: () => clock });
    golden.steps.forEach((rows, step) => {
      clock = start + step * golden.stepSeconds * 1000;
      // Как служба: агенты без движка (секретарь) в запись не передаются.
      rec.note(rows.filter((row) => knownEngine(row.kind)).map((row) => ({ agentId: row.id, engine: row.kind, state: row.state, limitUntil: row.until })));
    });
    for (const [id, expected] of Object.entries(golden.expected)) {
      const file = historyFile(id, env);
      const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
      assert.deepEqual(lines.map((e) => ({ kind: e.kind, time: e.time, params: e.params })),
        expected.map((e) => ({ kind: "state", time: new Date(start + e.step * golden.stepSeconds * 1000).toISOString(), params: e.params })), id);
      for (const entry of lines) assert.match(entry.id, /^[0-9a-z]{6,12}-[0-9a-f]{6}$/);
    }
  } finally { done(); }
});

test("тексты: каждый ключ истории есть в ru и en, слова зависят от того, откуда агент вернулся", () => {
  const ruAll = loadMessages("ru");
  const enAll = loadMessages("en");
  for (const key of historyKeys()) {
    assert.ok(key in ruAll, `ru: ${key}`);
    assert.ok(key in enAll, `en: ${key}`);
  }
  const ev = (kind, params) => ({ id: "mj00aaaa-abcdef", time: at(0).toISOString(), kind, params });
  const text = (kind, params, t = ru) => describeEvent(ev(kind, params), t).text;
  assert.equal(text("state", { state: "running", from: "sleeping" }), ru("history.state.running.woke"));
  assert.equal(text("state", { state: "running", from: "limit" }), ru("history.state.running.limit_over"));
  assert.equal(text("state", { state: "running", from: "crashed" }), ru("history.state.running.recovered"));
  assert.equal(text("state", { state: "running", from: "stopped" }), ru("history.state.running.started"));
  assert.equal(text("state", { state: "running" }), ru("history.state.running"));
  assert.equal(text("state", { state: "limit", engine: "codex" }, en), en("history.state.limit", { service: "ChatGPT" }));
  const limit = describeEvent(ev("state", { state: "limit", engine: "claude", until: new Date(Date.now() + 3600_000).toISOString() }), en, { lang: "en" });
  assert.match(limit.detail, /\d{1,2}:\d{2}/);
  assert.equal(limit.tone, "warn");
  assert.equal(describeEvent(ev("state", { state: "crashed" }), ru).tone, "bad");
  assert.equal(text("engine", { from: "claude", to: "codex" }), ru("history.engine", { from: "Claude", to: "Codex" }));
  assert.equal(text("model", { from: "a", to: "b" }), ru("history.model", { from: "a", to: "b" }));
  assert.equal(text("action", { action: "model", model: "m1" }, en), en("history.action.model", { model: "m1" }));
  assert.equal(describeEvent(ev("action", { action: "restart", ok: false }), ru).detail, ru("history.detail.failed"));
  assert.equal(describeEvent(ev("settings", { fields: ["role", "project", "bogus"] }), ru).detail, `${ru("history.field.role")}, ${ru("history.field.project")}`);
  assert.equal(text("settings", { fields: ["enabled"], enabled: false }), ru("history.settings.disabled"));
  assert.equal(describeEvent(ev("access", { change: "dm-policy", policy: "allowlist" }), en).detail, en("history.detail.dm_policy", { policy: en("access.policy.allowlist") }));
  const timer = describeEvent(ev("timer", { change: "paused", title: "Отчёт", by: "agent" }), ru);
  assert.deepEqual([timer.text, timer.detail], [ru("history.timer.paused", { title: "Отчёт" }), ru("history.by.agent")]);
  assert.equal(text("permission", { tool: "Bash", decision: "timeout" }), ru("history.permission.timeout", { tool: "Bash" }));
  assert.equal(text("state", { state: "from-the-future" }), ru("history.state.other"), "класс новой версии — общими словами");
  for (const kind of HISTORY_KINDS) assert.ok(describeEvent(ev(kind, {}), en).text, kind);
});

test("таймеры: заведён, пауза, возобновлён, изменён, убран — с тем, кто это сделал", () => {
  const { dir, env, done } = sandbox();
  try {
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
      version: 1, projects: [{ id: "alpha", name: "A", workDir: join(dir, "w") }], agents: [{ id: "mail", engine: "claude", project: "alpha", purpose: "Почта" }],
    }));
    mkdirSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "mail"), { recursive: true });
    const operator = { kind: "operator" };
    const agent = { kind: "agent", agentId: "mail" };
    const timer = addTimer({ agent: "mail", title: "Сводка", prompt: "собери сводку", schedule: { kind: "interval", everyMinutes: 60 } }, { env, caller: agent, now: at(0) });
    updateTimer(timer.id, { enabled: false }, { env, caller: operator, now: at(1) });
    updateTimer(timer.id, { enabled: true }, { env, caller: operator, now: at(2) });
    updateTimer(timer.id, { title: "Сводка утром" }, { env, caller: operator, now: at(3) });
    // Форма прислала всё как есть — это не правка.
    updateTimer(timer.id, { title: "Сводка утром", prompt: "собери сводку", schedule: { kind: "interval", everyMinutes: 60 }, enabled: true }, { env, caller: operator, now: at(4) });
    deleteTimer(timer.id, { env, caller: operator });
    const rows = readEvents("mail", { env }).entries.reverse().map((e) => [e.kind, e.params.change, e.params.title, e.params.by]);
    assert.deepEqual(rows, [
      ["timer", "added", "Сводка", "agent"], ["timer", "paused", "Сводка", "owner"], ["timer", "resumed", "Сводка", "owner"],
      ["timer", "changed", "Сводка утром", "owner"], ["timer", "removed", "Сводка утром", "owner"],
    ]);
    assert.ok(!JSON.stringify(readEvents("mail", { env })).includes("собери сводку"), "текст задания в историю не идёт");
  } finally { done(); }
});

test("разрешение: решение владельца — имя инструмента и ответ, без самого действия", async () => {
  const decisions = [];
  const sent = [];
  const tg = { async call(method, params) { if (method === "sendMessage") { sent.push(params); return { message_id: sent.length }; } return {}; } };
  const relay = createPermissionRelay({ tg, ownerId: "7001", timeoutMs: 60_000, onDecision: (d) => decisions.push(d) });
  const ask = () => relay.request({ key: "dm-1", label: "Чат", profile: "full", args: { tool_name: "Bash", input: { command: "секретная команда" } } });
  const press = async (behavior) => {
    for (let i = 0; i < 100 && !sent.some((m) => m.reply_markup); i++) await new Promise((r) => setTimeout(r, 1));
    const data = sent.filter((m) => m.reply_markup).at(-1).reply_markup.inline_keyboard[0].find((b) => b.callback_data.includes(behavior)).callback_data;
    sent.length = 0;
    await relay.handleCallback({ id: "c", data, from: { id: 7001 } });
  };
  const first = ask();
  await press("allow");
  await first;
  const second = ask();
  await press("deny");
  await second;
  assert.deepEqual(decisions, [{ tool: "Bash", decision: "allow" }, { tool: "Bash", decision: "deny" }]);
});

// --- служба Linux и macOS: смена состояния пишется на снимке ------------------------------

test("служба: запуск, падение, остановка — в истории агента; секретарь — нет", async () => {
  const { dir, env, done } = sandbox();
  try {
    const mk = (kind, name) => { const stateDir = join(dir, kind, name); mkdirSync(stateDir, { recursive: true });
      return { key: `${kind}:${name}`, kind, name, role: "", model: "m", project: null, enabled: true, stateDir, script: `/x/launch-${kind}.mjs`, arg: name, checks: [], unsupported: false }; };
    const fleet = [mk("codex", "cx"), mk("secretary", "sec")];
    let time = T0;
    let pid = 5000;
    const alive = new Map();
    const processes = {
      identity: (p) => alive.get(p) ?? null, exists: (p) => alive.has(p),
      signal: (p) => { alive.delete(Math.abs(p)); },
      kill: (target) => killAgent(target, { platform: "linux", signal: (...args) => processes.signal(...args) }),
      start: async (a) => { const p = pid++; alive.set(p, { stamp: `s${p}`, commandLine: `node ${a.script} ${a.arg}` }); return p; },
    };
    const service = createService({ timers: { ...realTimers, ensureDaemon: () => {} }, env, processes, fleet: () => fleet, now: () => time, log: () => {},
      tokenReady: () => true, blocked: () => false, unisolated: () => false, stopMs: 2000, pause: async (ms) => { time += ms; },
      activity: () => ({ state: "idle", chats: null, lastActivity: null }), background: () => false });
    const tick = async () => { time += 6000; await Promise.all(service.tick()); await new Promise((r) => setTimeout(r, 20)); };
    const command = async (action, target) => { const id = enqueueCommand(env, { action, target }, { now: new Date(time) }); await tick(); return readCommandResult(env, id); };
    await tick();
    assert.equal((await command("start", "codex:cx")).ok, true);
    for (let i = 0; i < 3; i++) await tick();
    alive.clear();
    for (let i = 0; i < 3; i++) await tick();
    const states = readEvents("cx", { env, limit: 200 }).entries.reverse().map((e) => e.params.state);
    assert.equal(states[0], "stopped", "до запуска — закрыт");
    assert.ok(states.includes("running"), states.join(","));
    assert.ok(states.includes("crashed"), states.join(","));
    assert.ok(!existsSync(historyFile("sec", env)), "у секретаря карточки и истории нет");
    await service.finish();
  } finally { done(); }
});

// --- супервизор Windows: тот же журнал, тот же формат ------------------------------------

test("PowerShell: супервизор пишет смену состояния тем же форматом, ротация, перезапуск не повторяет", { skip: process.platform !== "win32" && "только Windows: PowerShell 5.1" }, () => {
  const { dir, env, done } = sandbox();
  try {
    const script = join(dir, "probe.ps1");
    const q = (p) => p.replace(/'/g, "''");
    writeFileSync(script, `\uFEFF$ErrorActionPreference = 'Stop'
. '${q(join(root, "panel", "agent-config.ps1"))}'
. '${q(join(root, "panel", "agent-status.ps1"))}'
$row = { param($kind, $id, $state, $until) [pscustomobject]@{ Kind = $kind; Key = ('{0}:{1}' -f $kind, $id); StateCode = $state; LimitUntil = $until } }
$now = [datetime]'2026-12-01T09:00:00'
$mem = @{}
foreach ($s in @('closed', 'starting', 'idle', 'working', 'sleeping', 'idle', 'limit', 'idle', 'crashed')) {
    $now = $now.AddSeconds(5)
    $until = $(if ($s -eq 'limit') { '2026-12-01T12:00:00.000Z' } else { $null })
    Update-AgentHistoryStates $mem @((& $row 'claude' 'helper' $s $until), (& $row 'secretary' 'sec' 'online' $null), (& $row 'codex' 'cx' 'idle' $null)) $now
}
$again = @{}
Update-AgentHistoryStates $again @((& $row 'claude' 'helper' 'crashed' $null)) $now.AddSeconds(5)
$script:agentHistoryMaxBytes = 300
for ($i = 0; $i -lt 12; $i++) { [void](Add-AgentHistoryEvent 'rot' 'token' $null $now.AddSeconds($i)) }
[void](Add-AgentHistoryEvent 'Bad/Id' 'token' $null $now)
'ok'
`, "utf8");
    const out = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
      encoding: "utf8", env: windowsPowerShellEnv({ ...env, AGENT_CONSOLE_LANG: "en" }), windowsHide: true,
    });
    assert.match(out, /ok/);
    const entries = readEvents("helper", { env, limit: 200 }).entries.reverse();
    assert.deepEqual(entries.map((e) => [e.params.state, e.params.from ?? null]), [
      ["stopped", null], ["running", "stopped"], ["sleeping", "running"], ["running", "sleeping"], ["limit", "running"], ["running", "limit"], ["crashed", "running"],
    ]);
    const limit = entries.find((e) => e.params.state === "limit");
    assert.deepEqual([limit.params.engine, limit.params.until], ["claude", "2026-12-01T12:00:00.000Z"]);
    assert.equal(entries[0].time, new Date(2026, 11, 1, 9, 0, 5).toISOString(), "время — UTC ISO, как у Node");
    assert.equal(describeEvent(entries[3], en).text, en("history.state.running.woke"), "строку PowerShell читает тот же разбор");
    assert.deepEqual(readEvents("cx", { env }).entries.map((e) => e.params.state), ["running"], "Codex — тоже");
    assert.ok(!existsSync(historyFile("sec", env)), "секретарь — нет");
    const file = historyFile("rot", env);
    assert.ok(existsSync(`${file}.1`) && !existsSync(`${file}.2`), "ротация, как у Node");
    const rot = readEvents("rot", { env, limit: 200 });
    assert.ok(rot.entries.length > 0 && rot.entries.length < 12);
    assert.ok(readFileSync(file, "utf8").split("\n")[0].charCodeAt(0) === 123, "без BOM");
  } finally { done(); }
});

// --- маршрут настоящего сервера ------------------------------------------------------------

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

test("сервер: история за входом, ровно по договору; правки панели пишутся; «показать ещё»; чужое — отказ", async () => {
  const { dir, env, done } = sandbox();
  const { server, port } = await startServer({ env, port: 0, secret: SECRET, ...cleanPanelOptions() });
  try {
    const s = await login(port);
    assert.equal((await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir: join(dir, "w") })).status, 200);
    assert.equal((await s.send("POST", "/api/agents", { id: "helper", project: "home", purpose: "Помощник", token: TOKEN })).status, 200);
    assert.equal((await s.send("PATCH", "/api/agents/helper", { role: "пишет письма", purpose: "Помощник по почте" })).status, 200);
    assert.equal((await s.send("PATCH", "/api/agents/helper", { role: "пишет письма" })).status, 200, "без изменений — без записи");
    assert.equal((await s.send("PUT", "/api/agents/helper/token", { token: TOKEN })).status, 200);

    assert.equal((await call(port, "GET", "/api/agents/helper/history")).status, 401, "без входа — закрыто");
    const page = await s.get("/api/agents/helper/history");
    assert.equal(page.status, 200, page.text);
    assert.deepEqual(Object.keys(page.json).sort(), ["entries", "more"]);
    assert.equal(page.json.more, false);
    assert.deepEqual(page.json.entries.map((e) => e.kind), ["token", "settings", "created"], "новые сверху");
    for (const e of page.json.entries) {
      for (const k of ["id", "time", "kind", "key", "params", "text"]) assert.ok(k in e, `${e.kind}: нет ${k}`);
      assert.ok(!Object.keys(e).some((k) => !["id", "time", "kind", "key", "params", "text", "detail", "tone"].includes(k)), Object.keys(e).join(","));
    }
    const tr = panelTranslator(env);
    assert.equal(page.json.entries[1].detail, `${tr("history.field.purpose")}, ${tr("history.field.role")}`, "названия полей, а не значения");
    assert.ok(!page.text.includes("пишет письма") && !page.text.includes(TOKEN), "ни значений, ни токена");

    for (let i = 0; i < 5; i++) recordEvent("helper", "prompt", {}, { env, now: new Date(Date.now() + i * 1000) });
    const first = await s.get("/api/agents/helper/history?limit=4");
    assert.deepEqual([first.json.entries.length, first.json.more], [4, true]);
    const rest = await s.get(`/api/agents/helper/history?limit=4&before=${first.json.entries.at(-1).id}`);
    assert.deepEqual([rest.json.entries.length, rest.json.more], [4, false]);
    assert.ok(!rest.json.entries.some((e) => first.json.entries.some((x) => x.id === e.id)), "страницы не повторяются");

    assert.equal((await s.get("/api/agents/helper/history?before=..%2F..")).status, 400);
    assert.equal((await s.get("/api/agents/nobody/history")).status, 404);
    assert.equal((await s.get("/api/agents/..%2Fhelper/history")).status, 404);
    assert.equal((await s.send("POST", "/api/agents/helper/history", {})).status, 404, "только чтение");
  } finally { server.close(); done(); }
});

test("история таймеров: сохранение формы без изменений — не «изменён»; разбор строк PowerShell — без культуры", async () => {
  const { readFileSync } = await import("node:fs");
  const timers = readFileSync(new URL("../console-core/timers-ops.mjs", import.meta.url), "utf8");
  assert.match(timers, /const other = editable\(updated\) !== before;/);
  const ps = readFileSync(new URL("../panel/agent-status.ps1", import.meta.url), "utf8");
  assert.match(ps, /\[Globalization\.CultureInfo\]::InvariantCulture\)/, "время в истории и снимке — не в формате культуры");
  assert.match(ps, /-notlike '\*"kind":"state"\*'/, "первый проход не разбирает каждую строку");
  assert.match(ps, /Add-LogText \$path .*\$script:agentHistoryMaxBytes/, "предел журнала — общей ротацией");
});
