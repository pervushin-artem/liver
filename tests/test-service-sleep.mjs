// Сон агентов в службе Linux и macOS (console-core/service/sleep.mjs, service.mjs):
// подменённые процессы, часы и Telegram, настоящие файлы.
import test from "node:test";
import { panelTranslator, translator } from "../console-core/i18n.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { enqueueCommand, readCommandResult, readFleetStatus } from "../console-core/agent-status.mjs";
import { hasBackgroundWork, hasWorkingDescendants } from "../console-core/platform/processes.mjs";
import { killAgent } from "../console-core/platform/agent-stop.mjs";
import { pendingWork, wakingWork } from "../console-core/service/agent-work.mjs";
import { workAnswers } from "../console-core/service/pending-work.mjs";
import { createService } from "../console-core/service/service.mjs";
import { SUPERVISOR_POLICY } from "../console-core/supervisor-policy.mjs";
import { FLOOD_MS, IDLE_MS, createSleepWatch, hideToken, pendingUpdates } from "../console-core/service/sleep.mjs";

const TOKEN = "123456:TEST_TOKEN_NOT_REAL_000000";
const soon = () => new Promise((done) => setTimeout(done, 10));

test("проба: только getWebhookInfo; отказ и непонятный ответ — исключение без токена, а не ноль", async () => {
  const urls = [];
  const reply = (status, body) => async (url) => { urls.push(url); return { ok: status === 200, status, json: async () => { if (body === undefined) throw new Error("не JSON"); return body; } }; };
  const ask = (status, body) => pendingUpdates(TOKEN, { base: "https://api.telegram.org", fetchImpl: reply(status, body) });
  assert.equal(await ask(200, { ok: true, result: { pending_update_count: 2 } }), 2);
  assert.deepEqual(urls, [`https://api.telegram.org/bot${TOKEN}/getWebhookInfo`, `https://api.telegram.org/bot${TOKEN}/getUpdates?timeout=0&limit=100`], "offset подтвердил бы очередь и съел сообщение");
  for (const [status, body] of [[200, undefined], [200, { ok: true, result: {} }], [200, { ok: false }], [401, { ok: false, description: `Unauthorized bot${TOKEN}` }]]) {
    await assert.rejects(ask(status, body), (error) => !error.message.includes(TOKEN) && !error.flood);
  }
  await assert.rejects(ask(429, { ok: false, description: "Too Many Requests" }), (error) => error.flood === true);
  assert.equal(hideToken(`GET https://x/bot${TOKEN}/y`), "GET https://x/bot<токен скрыт>/y");
});

test("реакции и правки спящего не будят; сообщение среди них и любая неясность — будят", async () => {
  const ask = (peek, status = 200) => pendingUpdates(TOKEN, { base: "https://x", fetchImpl: async (url) => ({
    ok: url.includes("getWebhookInfo") || status === 200, status,
    json: async () => (url.includes("getWebhookInfo") ? { ok: true, result: { pending_update_count: 2 } } : peek),
  }) });
  const like = { update_id: 1, message_reaction: {} };
  assert.equal(await ask({ ok: true, result: [like, { update_id: 2, edited_message: {} }] }), 0);
  assert.equal(await ask({ ok: true, result: [like, { update_id: 2, message: {} }] }), 2);
  assert.equal(await ask({ ok: true, result: [] }), 2);
  assert.equal(await ask({ ok: true, result: Array(100).fill(like) }), 2, "дальше может ждать сообщение");
  assert.equal(await ask({ ok: false }, 409), 2);
  assert.equal(await ask(undefined), 2);
});

test("пробы: не чаще срока, после 429 — пауза, сбой виден не сразу и проходит сам", async () => {
  let time = 1_000_000;
  let next = async () => 0;
  let calls = 0;
  const watch = createSleepWatch({ now: () => time, probe: () => { calls++; return next(); } });
  const check = async () => { watch.check("a", () => TOKEN); await soon(); return watch.check("a", () => TOKEN); };
  assert.equal(await check(), "sleep");
  assert.equal(await check(), "sleep");
  assert.equal(calls, 1, "второй раз — через 10 с");
  time += 10_000;
  next = async () => { throw Object.assign(new Error("429"), { flood: true }); };
  assert.equal(await check(), "sleep");
  time += FLOOD_MS - 1;
  assert.equal(await check(), "failed", "полминуты прошло, а ответа нет");
  assert.equal(calls, 2, "раньше паузы не спрашиваем");
  time += 1;
  next = async () => 0;
  assert.equal(await check(), "sleep");
  time += 10_000;
  next = async () => 1;
  assert.equal(await check(), "wake");
  watch.idleLongEnough("a", true); // поднялся: прежний ответ больше не действует
  next = async () => 0;
  assert.equal(await check(), "sleep");
  // Токен не прочитался — сбой одного агента, а не исключение наружу.
  assert.equal(watch.check("b", () => { throw new Error("нет токена"); }), "sleep");
  await soon();
});

test("фоновая работа: оболочки, python и ffmpeg на любой глубине; служебные — нет", () => {
  const ps = (...rows) => rows.map(([pid, ppid, name]) => `  ${pid}  ${ppid} ${name}`).join("\n");
  assert.equal(hasWorkingDescendants(ps([10, 1, "node"], [11, 10, "claude"], [12, 11, "node"]), 10), false);
  for (const name of ["bash", "-zsh", "/bin/sh", "python3.12", "/opt/homebrew/bin/ffmpeg"]) {
    assert.equal(hasWorkingDescendants(ps([10, 1, "node"], [11, 10, "claude"], [12, 11, name]), 10), true, name);
  }
  assert.equal(hasWorkingDescendants(ps([20, 1, "bash"], [10, 20, "node"]), 10), false, "родитель и чужие не считаются");
  assert.equal(hasWorkingDescendants(ps([10, 11, "node"], [11, 10, "node"]), 10), false, "петля не зацикливает");
  // Слушатель таймеров (хук asyncRewake через sh) — служба всей сессии, а не работа.
  assert.equal(hasWorkingDescendants(ps([10, 1, "node"], [11, 10, "claude"], [12, 11, '/bin/sh -c node "/repo/console-core/timer-listener.mjs" --agent a'], [13, 12, "node /repo/console-core/timer-listener.mjs --agent a"]), 10), false, "слушатель таймеров");
  assert.equal(hasWorkingDescendants(ps([10, 1, "node"], [11, 10, "claude"], [12, 11, "/bin/bash -c sleep 600"]), 10), true, "команда с аргументами — работа");
  // Сервер управления компьютером держит своего помощника всю сессию — служба, не работа.
  assert.equal(hasWorkingDescendants(ps([10, 1, "node"], [11, 10, "claude"], [12, 11, "node /repo/claude-router/computer-mcp.mjs"], [13, 12, "/bin/sh /repo/claude-router/computer-linux.sh"]), 10), false, "сервер управления компьютером");
  assert.equal(hasWorkingDescendants(ps([10, 1, "node"], [11, 10, "claude"], [12, 11, "node /repo/claude-router/computer-mcp.mjs"], [14, 11, "/bin/bash -c sleep 600"]), 10), true, "рядом с ним команда агента — работа");
});

test("фоновая работа: настоящий ps; не ответил — «работает»", () => {
  if (process.platform === "win32") assert.equal(hasBackgroundWork(process.pid), true, "/bin/ps нет");
  else assert.equal(typeof hasBackgroundWork(process.pid), "boolean");
});

function withWorld(run) {
  const root = mkdtempSync(join(tmpdir(), "service-sleep-"));
  const env = {
    AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(root, "secretary"), USERPROFILE: root,
  };
  mkdirSync(env.AGENT_CONSOLE_HOME);
  const agent = (kind, name, extra = {}) => {
    const stateDir = join(root, kind, name);
    for (const dir of ["state", "router", "shared"]) mkdirSync(join(stateDir, dir), { recursive: true });
    return { key: `${kind}:${name}`, kind, name, role: "", model: "m", project: null, enabled: true, stateDir, script: `/x/launch-${kind}.mjs`, arg: name, checks: [], unsupported: false, ...extra };
  };
  const t = {
    env, root, time: Date.parse("2026-12-01T12:00:00Z"), alive: new Map(), started: [], signals: [], logs: [], nextPid: 5000,
    fleet: [agent("codex", "cx"), agent("claude", "chat"), agent("secretary", "sec")],
    activity: "idle", count: 0, probes: 0, background: false, sleepers: null, blocked: false,
  };
  [t.cx, t.chat, t.sec] = t.fleet;
  t.agent = agent;
  const processes = {
    identity: (pid) => t.alive.get(pid) ?? null, exists: (pid) => t.alive.has(pid),
    signal: (pid, signal) => { t.signals.push(signal); t.alive.delete(Math.abs(pid)); },
    kill: (target) => killAgent(target, { platform: "linux", signal: (...args) => processes.signal(...args) }),
    start: async (a) => { t.started.push(a.key); const pid = t.nextPid++; t.alive.set(pid, { stamp: `s${pid}`, commandLine: `node ${a.script} ${a.arg}`, created: t.time }); return pid; },
  };
  t.make = (extra = {}) => createService({
    env, processes, fleet: () => t.fleet, now: () => t.time, log: (x) => t.logs.push(x), tokenReady: () => true, blocked: () => t.blocked,
    stopMs: 2000, pause: async (ms) => { t.time += ms; },
    timers: { ensureDaemon() {}, requests: () => [], waiting: () => false, clear() {}, fail() {}, reportSleeping: (ids) => { t.sleepers = ids; } },
    activity: () => ({ state: t.activity, chats: null, lastActivity: null }), background: () => t.background,
    probe: async () => { t.probes++; return t.count; }, token: () => TOKEN, codeChanged: () => t.codeChangedAt ?? null, ...extra,
  });
  t.command = async (service, action, target, value) => {
    const id = enqueueCommand(env, { action, target, value }, { now: new Date(t.time) });
    t.time += 5000;
    await Promise.all(service.tick());
    return readCommandResult(env, id);
  };
  t.step = async (service, ms = 5000) => { t.time += ms; service.tick(); await soon(); return Object.fromEntries(readFleetStatus(env, { now: new Date(t.time) }).agents.map((a) => [a.key, a.state])); };
  t.request = (a) => join(a.stateDir, a.kind === "codex" ? "state" : a.shared ? "shared" : "router", "stop.request");
  /** Агент исполнил мягкую остановку. */
  t.exit = (service, a) => { rmSync(t.request(a), { force: true }); t.alive.delete(service.pidOf(a)); };
  t.saved = () => JSON.parse(readFileSync(join(env.AGENT_CONSOLE_HOME, "service.json"), "utf8"));
  return Promise.resolve(run(t)).finally(() => removeTestDir(root));
}

/** Поднять Codex и Claude и довести до сна. */
async function asleep(t, service) {
  for (const a of [t.cx, t.chat]) if (!service.pidOf(a)) assert.equal((await t.command(service, "start", a.key)).ok, true);
  await t.step(service);
  await t.step(service, IDLE_MS);
  for (const a of [t.cx, t.chat]) {
    assert.match(readFileSync(t.request(a), "utf8"), /^drain /, a.key);
    t.exit(service, a);
  }
  t.started.length = 0;
}

test("отметка о коде обновляется и когда живых агентов нет — раньше, чем по ней сверяют демона таймеров; не чаще раза в минуту", () => withWorld(async (t) => {
  const seen = [];
  t.fleet = [];
  const timers = { ensureDaemon() { seen.push("демон"); }, requests: () => [], waiting: () => false, clear() {}, fail() {}, reportSleeping() {} };
  const service = t.make({ codeChanged: () => { seen.push("отметка"); return null; }, timers });
  await t.step(service);
  await t.step(service);
  assert.deepEqual(seen, ["отметка", "демон", "демон"]);
  await t.step(service, 60_000);
  assert.deepEqual(seen.slice(3), ["отметка", "демон"]);
}));

test("устаревший агент (поднят до смены кода) засыпает после 5 минут простоя, свежий — после 30", () => withWorld(async (t) => {
  const service = t.make();
  for (const a of [t.cx, t.chat]) assert.equal((await t.command(service, "start", a.key)).ok, true);
  t.time += 60_000;
  t.codeChangedAt = new Date(t.time).toISOString(); // код сменился после их запуска
  for (const a of [t.cx]) { // Codex перезапущен уже с новым кодом
    await t.command(service, "restart", a.key);
  }
  await t.step(service);
  await t.step(service, 6 * 60_000);
  assert.match(readFileSync(t.request(t.chat), "utf8"), /^drain /, "устаревший уснул");
  assert.equal(existsSync(t.request(t.cx)), false, "свежий не тронут");
}));

test("простой → мягкая остановка → «спит»; сообщение поднимает один раз; секретарь не спит", () => withWorld(async (t) => {
  const service = t.make();
  await asleep(t, service);
  assert.deepEqual(t.signals, [], "начатый ход не прерван сигналом");
  assert.equal(existsSync(t.request(t.sec)), false);
  let states = await t.step(service);
  assert.deepEqual([states["codex:cx"], states["claude:chat"]], ["sleeping", "sleeping"], "сон — не падение");
  assert.deepEqual(t.saved().sleeping, ["claude:chat", "codex:cx"]);
  assert.deepEqual([...t.sleepers].sort(), ["chat", "cx"], "таймеры знают, кто спит, и Codex тоже: письмо коллеги его будит");
  for (let i = 0; i < 5; i++) states = await t.step(service, 10_000);
  assert.deepEqual([states["codex:cx"], t.started], ["sleeping", []]);
  t.count = 1;
  for (let i = 0; i < 4; i++) await t.step(service, 10_000);
  assert.deepEqual([...t.started].sort(), ["claude:chat", "codex:cx"]);
  assert.deepEqual([t.saved().sleeping, t.saved().wanted], [[], ["claude:chat", "codex:cx"]]);
  const probes = t.probes;
  for (let i = 0; i < 3; i++) await t.step(service, 10_000);
  assert.equal(t.probes, probes, "о живом Telegram не спрашиваем");
}));

test("Claude в общем режиме засыпает просьбой своему лаунчеру (shared/stop.request)", () => withWorld(async (t) => {
  const shared = t.agent("claude", "sh", { shared: true });
  t.fleet = [shared];
  const service = t.make();
  assert.equal((await t.command(service, "start", shared.key)).ok, true);
  await t.step(service);
  await t.step(service, IDLE_MS);
  assert.match(readFileSync(join(shared.stateDir, "shared", "stop.request"), "utf8"), /^drain /);
  assert.equal(existsSync(join(shared.stateDir, "router", "stop.request")), false);
  t.exit(service, shared);
  assert.equal((await t.step(service))[shared.key], "sleeping");
  assert.ok(readFleetStatus(t.env, { now: new Date(t.time) }).notice.endsWith(panelTranslator(t.env)("ps.notice.sleep.asleep", { bot: "sh", minutes: IDLE_MS / 60_000 })), "строка уведомлений");
}));

test("общий режим: фоновая работа ищется и в дереве консоли (claude живёт под tmux, не под лаунчером)", () => withWorld(async (t) => {
  const shared = t.agent("claude", "sh", { shared: true });
  t.fleet = [shared];
  const service = t.make({
    activity: () => ({ state: "idle", chats: null, lastActivity: null, consolePid: 777 }),
    background: (pid) => pid === 777,
  });
  assert.equal((await t.command(service, "start", shared.key)).ok, true);
  await t.step(service);
  await t.step(service, IDLE_MS);
  await t.step(service, IDLE_MS);
  assert.equal(existsSync(t.request(shared)), false, "в консоли идёт фоновая работа — не усыплять");
}));

test("не засыпает: занят, работа на диске, фоновая работа, сон выключен", () => withWorld(async (t) => {
  const service = t.make();
  for (const a of [t.cx, t.chat]) await t.command(service, "start", a.key);
  const never = async (label) => {
    await t.step(service);
    await t.step(service, IDLE_MS);
    await t.step(service);
    assert.deepEqual([existsSync(t.request(t.cx)), existsSync(t.request(t.chat))], [false, false], label);
  };
  t.activity = "working";
  await never("занят");
  t.activity = "idle";
  t.background = true;
  await never("фоновая работа");
  t.background = false;
  writeFileSync(join(t.cx.stateDir, "state", "state.json"), JSON.stringify({ queuedInputs: [{}] }));
  mkdirSync(join(t.chat.stateDir, "router", "unsaved"));
  writeFileSync(join(t.chat.stateDir, "router", "unsaved", "00000000000001.json"), "{}");
  await never("работа на диске");
  rmSync(join(t.cx.stateDir, "state", "state.json"));
  rmSync(join(t.chat.stateDir, "router", "unsaved"), { recursive: true });
  assert.equal((await t.command(service, "sleep", null, "off")).ok, true);
  assert.equal(readFleetStatus(t.env, { now: new Date(t.time) }).sleepEnabled, false);
  await never("сон выключен");
  assert.equal((await t.command(service, "sleep", null, "on")).ok, true);
  await t.step(service);
  await t.step(service, IDLE_MS);
  assert.ok(existsSync(t.request(t.cx)), "контроль: без помех засыпает");
}));

test("сообщение, принятое перед самым сном, поднимает агента, хотя Telegram о нём молчит", () => withWorld(async (t) => {
  const service = t.make();
  await asleep(t, service);
  const queue = join(t.chat.stateDir, "chats", "dm-1", "queue");
  mkdirSync(queue, { recursive: true });
  writeFileSync(join(queue, "00000000000007.json"), JSON.stringify({ updateId: 7, contextOnly: true }));
  await t.step(service);
  assert.deepEqual(t.started, [], "контекст группы не будит");
  writeFileSync(join(queue, "00000000000008.json"), JSON.stringify({ updateId: 8, contextOnly: false }));
  await t.step(service);
  assert.deepEqual(t.started, ["claude:chat"]);
}));

/** Работа, принятая агентами до остановки или сна: сообщение в очереди чата и очередь моста Codex. */
function acceptWork(t) {
  const queue = join(t.chat.stateDir, "chats", "dm-1", "queue");
  mkdirSync(queue, { recursive: true });
  writeFileSync(join(queue, "00000000000008.json"), JSON.stringify({ updateId: 8 }));
  writeFileSync(join(t.cx.stateDir, "state", "state.json"), JSON.stringify({ queuedInputs: [{}] }));
}
const marked = (t) => [t.cx, t.chat].map((a) => existsSync(join(a.stateDir, "operator-stop.json")));

test("остановленного принятая раньше работа не поднимает — и после перезапуска службы; новое сообщение поднимает и снимает отметку", () => withWorld(async (t) => {
  let service = t.make();
  for (const a of [t.cx, t.chat]) assert.equal((await t.command(service, "start", a.key)).ok, true);
  await t.step(service);
  acceptWork(t);
  for (const a of [t.cx, t.chat]) assert.equal((await t.command(service, "stop", a.key)).ok, true);
  assert.deepEqual(marked(t), [true, true]);
  t.started.length = 0;
  let states;
  for (let i = 0; i < 3; i++) states = await t.step(service, 60_000);
  assert.deepEqual([states["codex:cx"], states["claude:chat"], t.started], ["sleeping", "sleeping", []], "лежат");
  await service.finish();
  service = t.make();
  for (let i = 0; i < 3; i++) await t.step(service, 60_000);
  assert.deepEqual(t.started, [], "и новая служба решение человека помнит");
  t.count = 1;
  for (let i = 0; i < 4; i++) await t.step(service, 10_000);
  assert.deepEqual([[...t.started].sort(), marked(t)], [["claude:chat", "codex:cx"], [false, false]], "новое сообщение — подняты, работа ждёт их на диске");
}));

test("уснувшего с принятой работой поднимают; отметку сон не ставит, а прежнюю снимает запуск", () => withWorld(async (t) => {
  const service = t.make();
  await asleep(t, service);
  assert.deepEqual(marked(t), [false, false], "сон — не решение человека");
  acceptWork(t);
  await t.step(service);
  assert.deepEqual([...t.started].sort(), ["claude:chat", "codex:cx"]);
  assert.equal((await t.command(service, "stop", "codex:cx")).ok, true);
  assert.equal((await t.command(service, "start", "codex:cx")).ok, true);
  assert.deepEqual(marked(t), [false, false], "«Запустить» снимает");
}));

test("«Остановить» спящего и «Остановить всех» удерживают лежащих: принятая работа и правила упавших их не поднимают", () => withWorld(async (t) => {
  const service = t.make();
  await asleep(t, service);
  assert.equal((await t.command(service, "stop", "codex:cx")).ok, false, "гасить нечего");
  assert.deepEqual(marked(t), [true, false], "но решение принято");
  assert.equal((await t.command(service, "start", "claude:chat")).ok, true);
  await t.step(service);
  t.alive.delete(service.pidOf(t.chat)); // упал: правила перезапуска подняли бы
  assert.equal((await t.step(service))["claude:chat"], "crashed");
  await t.command(service, "stop-all");
  assert.deepEqual(marked(t), [true, true]);
  acceptWork(t);
  t.started.length = 0;
  let states;
  for (let i = 0; i < 4; i++) states = await t.step(service, 10 * 60_000);
  assert.deepEqual([states["codex:cx"], states["claude:chat"], t.started.filter((key) => key !== "secretary:sec")], ["sleeping", "sleeping", []]);
}));

test("работа лежащего не читается: его не поднимают, причина — в журнале один раз; исправилась — поднимают", () => withWorld(async (t) => {
  const service = t.make();
  await asleep(t, service);
  const file = join(t.cx.stateDir, "state", "state.json");
  writeFileSync(file, "{сломан");
  t.logs.length = 0;
  for (let i = 0; i < 3; i++) await t.step(service, 60_000);
  const said = t.logs.filter((line) => line.includes(translator("ru")("ps.log.agent_work_unread", { bot: "cx" })));
  assert.deepEqual([t.started, said.length], [[], 1], t.logs.join(" | "));
  writeFileSync(file, JSON.stringify({ queuedInputs: [{}] }));
  await t.step(service);
  assert.deepEqual(t.started, ["codex:cx"]);
}));

/** Минута, в которую агенты падают на старте; состояние и подъёмы Codex. */
async function brokenMinute(t, service) {
  for (const a of [t.cx, t.chat]) if (service.pidOf(a)) t.alive.delete(service.pidOf(a));
  return (await t.step(service, 60_000))["codex:cx"];
}
const noticeOf = (t) => readFleetStatus(t.env, { now: new Date(t.time) }).notice ?? "";
const raisedCodex = (t) => t.started.filter((key) => key === "codex:cx").length;

test("сбой на 2 часа: подъёмы по выдержке, «ПАДАЕТ», дальше редко; сбой прошёл — поднялся сам и задание выполнил", () => withWorld(async (t) => {
  const service = t.make();
  await asleep(t, service);
  acceptWork(t);
  rmSync(join(t.chat.stateDir, "chats"), { recursive: true }); // строка уведомлений одна — говорит только Codex
  const states = new Set();
  const shown = new Set();
  const look = () => shown.add(noticeOf(t));
  for (let i = 0; i < 120; i++) { states.add(await brokenMinute(t, service)); look(); }
  const during = raisedCodex(t);
  assert.ok(during >= 2 && during <= 2 + SUPERVISOR_POLICY.restart.maxRestarts, `подъёмов за два часа: ${during}`);
  assert.ok(states.has("crash-loop"), [...states].join(", "));
  // Связь вернулась: следующая попытка удаётся, агент берёт задание.
  let state;
  for (let i = 0; i < 240 && !service.pidOf(t.cx); i++) state = (await t.step(service, 60_000))["codex:cx"];
  assert.equal(raisedCodex(t), during + 1, "без человека, одной попыткой");
  rmSync(join(t.cx.stateDir, "state", "state.json"));
  for (let i = 0; i <= SUPERVISOR_POLICY.restart.steadyMinutes + 1; i++) { state = (await t.step(service, 60_000))["codex:cx"]; look(); }
  assert.equal(state, "idle");
  const said = (key) => [...shown].filter((line) => line.includes(panelTranslator(t.env)(key, { name: "cx", count: 3, down: "§", up: "§" }).split("§")[0])).length;
  assert.deepEqual([said("registry.service.notice.gave_up"), said("registry.service.notice.recovered")], [1, 1], [...shown].join("\n"));
}));

test("сдавшегося поднимает новое сообщение — не раньше 15 минут после падения", () => withWorld(async (t) => {
  const service = t.make();
  await asleep(t, service);
  acceptWork(t);
  for (let i = 0; i < 60 && (await brokenMinute(t, service)) !== "crash-loop"; i++);
  t.started.length = 0;
  t.count = 1;
  for (let i = 0; i < 13; i++) await brokenMinute(t, service);
  assert.equal(raisedCodex(t), 0, "рано");
  for (let i = 0; i < 5; i++) await brokenMinute(t, service);
  assert.equal(raisedCodex(t), 1, "выдержка вышла, а до редкой попытки ещё далеко");
}));

test("«Остановить» → «Всё» — не решение о каждом: агентов не отмечает, принятая до него работа при следующем запуске поднимает", () => withWorld(async (t) => {
  let service = t.make();
  for (const a of [t.cx, t.chat]) assert.equal((await t.command(service, "start", a.key)).ok, true);
  await t.step(service);
  acceptWork(t);
  assert.equal((await t.command(service, "quit", "", "agents")).ok, true);
  assert.deepEqual([marked(t), service.pidOf(t.cx), service.pidOf(t.chat)], [[false, false], 0, 0]);
  await service.finish();
  t.started.length = 0;
  service = t.make();
  for (let i = 0; i < 3; i++) await t.step(service, 10_000);
  assert.deepEqual([...t.started].sort(), ["claude:chat", "codex:cx"]);
}));

test("сон выключен: после «Всё» следующий запуск поднимает агентов, остановленного кнопкой — нет; пауза держит всех", () => withWorld(async (t) => {
  let service = t.make();
  assert.equal((await t.command(service, "sleep", null, "off")).ok, true);
  for (const a of [t.cx, t.chat]) assert.equal((await t.command(service, "start", a.key)).ok, true);
  await t.step(service);
  assert.equal((await t.command(service, "stop", "codex:cx")).ok, true);
  assert.equal((await t.command(service, "quit", "", "agents")).ok, true);
  await service.finish();
  const next = async () => {
    t.started.length = 0;
    service = t.make();
    let states;
    for (let i = 0; i < 3; i++) states = await t.step(service, 10_000);
    return [t.started.filter((key) => !key.startsWith("secretary:")), states["codex:cx"], states["claude:chat"]];
  };
  assert.deepEqual(await next(), [["claude:chat"], "closed", "idle"]);
  assert.equal((await t.command(service, "pause", "", "on")).ok, true);
  await t.step(service);
  await service.finish();
  assert.deepEqual(await next(), [[], "closed", "closed"]);
}));

test("срок таймера у упавшего: поднимают правила перезапуска — «запускаю» не говорится", () => withWorld(async (t) => {
  let asked = [];
  const service = t.make({ timers: { ensureDaemon() {}, requests: () => asked, waiting: () => true, clear() { asked = []; }, fail() {}, reportSleeping() {} } });
  assert.equal((await t.command(service, "start", "claude:chat")).ok, true);
  await t.step(service);
  t.alive.delete(service.pidOf(t.chat));
  assert.equal((await t.step(service))["claude:chat"], "crashed");
  t.started.length = 0;
  asked = [{ agent: "chat" }];
  service.syncTimers();
  await soon();
  const log = t.logs.join("\n");
  assert.ok(log.includes(panelTranslator(t.env)("registry.service.raise_by_rules", { name: "claude:chat" })), log);
  assert.deepEqual([t.started, asked], [[], []], "просьба снята, второго подъёма нет");
  await t.step(service);
  assert.ok(!noticeOf(t).includes(panelTranslator(t.env)("ps.notice.timers.starting", { bot: "chat" })), noticeOf(t));
}));

test("сон переживает перезапуск службы; «Остановить» усыпляет, как на Windows; сон выключен — «закрыт»", () => withWorld(async (t) => {
  await asleep(t, t.make());
  const service = t.make();
  let states = await t.step(service);
  assert.deepEqual([states["codex:cx"], t.started], ["sleeping", []], "новая служба не приняла сон за падение");

  assert.equal((await t.command(service, "stop", "codex:cx")).ok, false, "спящего «Остановить» не трогает");
  assert.deepEqual(t.saved().sleeping, ["claude:chat", "codex:cx"]);

  assert.equal((await t.command(service, "start", "codex:cx")).ok, true);
  assert.equal((await t.command(service, "stop", "codex:cx")).ok, true);
  assert.deepEqual([t.saved().sleeping, t.saved().wanted], [["claude:chat", "codex:cx"], ["claude:chat", "codex:cx"]], "остановленный спит, а не закрыт");
  states = await t.step(service);
  assert.equal(states["codex:cx"], "sleeping");
  t.started.length = 0;
  t.count = 1;
  for (let i = 0; i < 4; i++) await t.step(service, 10_000);
  assert.deepEqual([...t.started].sort(), ["claude:chat", "codex:cx"], "остановленный кнопкой просыпается на новое сообщение");

  t.count = 0;
  await asleep(t, service);
  assert.equal((await t.command(service, "sleep", null, "off")).ok, true);
  const probes = t.probes;
  t.count = 1;
  for (let i = 0; i < 4; i++) states = await t.step(service, 10_000);
  assert.deepEqual([states["codex:cx"], states["claude:chat"], t.started, t.probes], ["closed", "closed", [], probes], "сон выключили — спящие «закрыт»: не подняты, Telegram не спрашивают");
  assert.equal((await t.command(service, "sleep", null, "on")).ok, true);
  for (let i = 0; i < 4; i++) await t.step(service, 10_000);
  assert.deepEqual([...t.started].sort(), ["claude:chat", "codex:cx"], "сон включили — снова спят и просыпаются на сообщение");
}));

test("«Остановить всех»: гасит только живых; спящие спят дальше, остановленные просыпаются на сообщение; не запущенный секретарь не отмечается", () => withWorld(async (t) => {
  const off = t.agent("secretary", "off", { enabled: false });
  t.fleet.push(off);
  const service = t.make();
  await asleep(t, service);
  assert.equal((await t.command(service, "start", "codex:cx")).ok, true);
  await t.step(service);
  t.started.length = 0;
  const secretaryPid = service.pidOf(t.sec);
  assert.ok(secretaryPid > 0);
  const result = await t.command(service, "stop-all");
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /Сон включён|Sleep is on/, "как на Windows: сказано, что проснутся");
  assert.deepEqual([service.pidOf(t.cx), service.pidOf(t.sec)], [0, 0]);
  assert.deepEqual([t.saved().sleeping, t.saved().wanted], [["claude:chat", "codex:cx"], ["claude:chat", "codex:cx"]], "никого не «закрыли»");
  assert.equal(existsSync(join(t.sec.stateDir, "operator-stop.json")), true, "живой секретарь остановлен оператором");
  assert.equal(existsSync(join(off.stateDir, "operator-stop.json")), false, "не запущенный — не тронут");
  let states = await t.step(service);
  assert.deepEqual([states["codex:cx"], states["claude:chat"], states["secretary:sec"]], ["sleeping", "sleeping", "reserve"]);
  t.count = 1;
  for (let i = 0; i < 4; i++) states = await t.step(service, 10_000);
  assert.deepEqual([...t.started].sort(), ["claude:chat", "codex:cx"], "на новое сообщение просыпаются");
  assert.equal(states["secretary:sec"], "reserve");
}));

test("общий режим: лаунчер отложил сон (агент занят) — отметка «спит» снимается, позже засыпает снова", () => withWorld(async (t) => {
  const shared = t.agent("claude", "sh", { shared: true });
  t.fleet = [shared];
  const service = t.make();
  assert.equal((await t.command(service, "start", shared.key)).ok, true);
  await t.step(service);
  await t.step(service, IDLE_MS);
  assert.deepEqual(t.saved().sleeping, ["claude:sh"]);
  // Лаунчер: агент занят — просьбу снял, ответил stop.deferred, работает дальше.
  rmSync(t.request(shared), { force: true });
  writeFileSync(join(shared.stateDir, "shared", "stop.deferred"), "x");
  let states = await t.step(service);
  assert.deepEqual([t.saved().sleeping, states[shared.key]], [[], "idle"], "работающий не числится спящим");
  assert.equal(existsSync(join(shared.stateDir, "shared", "stop.deferred")), false, "ответ принят");
  await t.step(service, IDLE_MS);
  assert.match(readFileSync(t.request(shared), "utf8"), /^drain /, "после нового простоя — снова просьба уснуть");
  assert.deepEqual(t.saved().sleeping, ["claude:sh"]);
}));

test("доступ закрыт — пробуждение не поднимает агента в обход проверки", () => withWorld(async (t) => {
  const service = t.make();
  await asleep(t, service);
  t.blocked = true;
  t.count = 1;
  let states;
  for (let i = 0; i < 4; i++) states = await t.step(service, 10_000);
  assert.deepEqual([states["claude:chat"], t.started], ["access-blocked", []]);
}));

test("поднимать ли лежащего: принятое — да, срок — «due», не прочиталось — «unknown»; остановленного — только срок после остановки", () => withWorld(async ({ cx, chat, env, time }) => {
  const check = (agent) => wakingWork(agent, { env, now: time });
  const put = (agent, name, value) => writeFileSync(join(agent.stateDir, name), typeof value === "string" ? value : JSON.stringify(value));
  const iso = (ms) => new Date(time + ms).toISOString();
  assert.deepEqual([check(cx), check(chat)], ["none", "none"]);
  put(cx, "state/state.json", "{сломан");
  assert.equal(check(cx), "unknown");
  put(cx, "state/schedule.json", { wakeups: [{ runAt: iso(60_000) }] });
  assert.equal(check(cx), "due", "нечитаемое соседнее сроку не мешает");
  put(cx, "state/state.json", { queuedInputs: [{}] });
  assert.equal(check(cx), "work");
  put(cx, "operator-stop.json", { stoppedAt: iso(0) });
  assert.equal(check(cx), "due", "срок после остановки");
  put(cx, "operator-stop.json", { stoppedAt: iso(120_000) });
  assert.equal(check(cx), "none", "срок, прошедший к остановке, — прежняя работа");
  // Повторяющееся задание, просроченное ещё до остановки: nextRunAt стоит, но следующий срок по расписанию наступит.
  const overdue = (expression) => put(cx, "state/schedule.json", { crons: [{ expression, timezone: "UTC", nextRunAt: iso(-3600_000) }] });
  put(cx, "operator-stop.json", { stoppedAt: iso(-5 * 60_000) });
  overdue("30 * * * *");
  assert.equal(check(cx), "none", "после остановки срока ещё не было");
  overdue("58 * * * *");
  assert.equal(check(cx), "due", "после остановки наступил следующий срок");
  overdue("не cron");
  assert.equal(check(cx), "unknown");
  put(cx, "state/schedule.json", "{сломан");
  assert.equal(check(cx), "unknown");
  put(cx, "state/schedule.json", {});
  put(cx, "operator-stop.json", "не json");
  assert.equal(check(cx), "none", "испорченная отметка — тоже отметка");
}));

test("отметка «остановлен человеком» не читается у одного — ответ о нём «unknown», об остальных — как есть", () => withWorld(({ cx, env }) => {
  const inbox = join(env.AGENT_CONSOLE_HOME, "timers", "inbox", "chat");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, "1.json"), JSON.stringify({ id: "e1", agent: "chat", prompt: "x" })); // работа есть, а каталог — нет
  writeFileSync(join(cx.stateDir, "state", "state.json"), JSON.stringify({ queuedInputs: [{}] }));
  assert.deepEqual(workAnswers("wake", ["claude", "chat", "негодный\0путь", "codex", "cx", cx.stateDir], env), ["unknown", "work"]);
}));

test("работа на диске: Codex и Claude; не прочиталось — «есть», пусто — «нет»", () => withWorld(async ({ cx, chat, env, time }) => {
  const check = (agent) => pendingWork(agent, { env, now: time });
  assert.deepEqual([check(cx), check(chat)], [false, false]);
  const put = (name, value) => writeFileSync(join(cx.stateDir, "state", name), typeof value === "string" ? value : JSON.stringify(value));
  put("state.json", { queuedInputs: [], startingInput: null });
  assert.equal(check(cx), false);
  for (const state of [{ startingInput: {} }, { queuedInputs: [{}] }, "{сломан"]) { put("state.json", state); assert.equal(check(cx), true); }
  put("state.json", {});
  const iso = (ms) => new Date(time + ms).toISOString();
  for (const [schedule, expected] of [
    [{ wakeups: [{ runAt: iso(10 * 60_000) }] }, false], [{ wakeups: [{ runAt: iso(60_000) }] }, true],
    [{ crons: [{ nextRunAt: iso(60_000) }] }, true], [{ crons: [{ nextRunAt: iso(-1), expiresAt: iso(-1) }] }, false],
  ]) { put("schedule.json", schedule); assert.equal(check(cx), expected, JSON.stringify(schedule)); }
  mkdirSync(join(chat.stateDir, "chats", "dm-1"), { recursive: true });
  writeFileSync(join(chat.stateDir, "chats", "dm-1", "queue"), "не папка");
  assert.equal(check(chat), true);
}));

test("после перезапуска службы простой — с последнего хода: давно молчащий засыпает сразу, только разбуженный — нет", () => withWorld(async (t) => {
  t.fleet = [t.chat, t.cx];
  const first = t.make();
  for (const a of [t.chat, t.cx]) assert.equal((await t.command(first, "start", a.key)).ok, true);
  t.time += 3 * 3600_000; // агенты живут три часа, служба перезапускается
  let lastActivity = new Date(t.time - 2 * 3600_000).toISOString(); // последний ход — два часа назад
  const service = t.make({ activity: () => ({ state: "idle", chats: null, lastActivity }) });
  await t.step(service);
  assert.match(readFileSync(t.request(t.chat), "utf8"), /^drain /, "роутер, молчащий два часа, уснул на первом же проходе");
  assert.match(readFileSync(t.request(t.cx), "utf8"), /^drain /, "и мост Codex");
  const seen = readFleetStatus(t.env, { now: new Date(t.time) }).agents.find((a) => a.key === t.chat.key);
  assert.deepEqual([seen.since, seen.sinceApprox], [lastActivity, false], "«простаивает с» — время последнего хода, а не перезапуска");

  // Разбуженный: процесс новый, а последний ход — давний. Простой — с подъёма, не с хода.
  for (const a of [t.chat, t.cx]) t.exit(service, a);
  const woken = t.make({ activity: () => ({ state: "idle", chats: null, lastActivity }) });
  for (const a of [t.chat, t.cx]) await t.command(woken, "start", a.key);
  await t.step(woken);
  await t.step(woken, IDLE_MS - 20_000);
  assert.deepEqual([existsSync(t.request(t.chat)), existsSync(t.request(t.cx))], [false, false], "до получаса после подъёма не спит");
  await t.step(woken, 30_000);
  assert.match(readFileSync(t.request(t.chat), "utf8"), /^drain /, "после получаса с подъёма — спит");

  // Последний ход неизвестен — прежний отсчёт от первого взгляда, а на странице «с ?».
  lastActivity = null;
  for (const a of [t.chat, t.cx]) t.exit(woken, a);
  const blind = t.make({ activity: () => ({ state: "idle", chats: null, lastActivity }) });
  for (const a of [t.chat, t.cx]) await t.command(blind, "start", a.key);
  t.time += 3600_000;
  const later = t.make({ activity: () => ({ state: "idle", chats: null, lastActivity }) });
  await t.step(later);
  assert.equal(existsSync(t.request(t.chat)), false, "без последнего хода — не спит сразу");
  assert.equal(readFleetStatus(t.env, { now: new Date(t.time) }).agents.find((a) => a.key === t.chat.key).since, null, "начало неизвестно — так и сказано, без времени перезапуска");
  await t.step(later, IDLE_MS);
  assert.match(readFileSync(t.request(t.chat), "utf8"), /^drain /, "через полчаса после первого взгляда — спит");
}));

test("общий режим: отложенный сон и давний последний ход — новая просьба только через полчаса, а не на каждом тике", () => withWorld(async (t) => {
  const shared = t.agent("claude", "sh", { shared: true });
  t.fleet = [shared];
  const lastActivity = new Date(t.time - 3600_000).toISOString();
  const service = t.make({ activity: () => ({ state: "idle", chats: null, lastActivity }) });
  assert.equal((await t.command(service, "start", shared.key)).ok, true);
  t.time += 2 * 3600_000; // процесс давний, ход тоже
  await t.step(service);
  assert.ok(existsSync(t.request(shared)), "давно молчащий — просьба уснуть сразу");
  const notices = () => t.logs.filter((x) => x.includes("засыпает")).length;
  rmSync(t.request(shared), { force: true });
  writeFileSync(join(shared.stateDir, "shared", "stop.deferred"), "x");
  for (let i = 0; i < 4; i++) await t.step(service);
  assert.deepEqual([existsSync(t.request(shared)), notices()], [false, 1], "лаунчер отложил — не просим снова на каждом тике");
  await t.step(service, IDLE_MS);
  assert.ok(existsSync(t.request(shared)), "через полчаса — снова");
}));

test("сессии роутера не заводят своего расписания: на этом держится сон роутера на Windows (Get-ChatRouterTimerCount)", async () => {
  const { DENIED_TOOLS_ALL } = await import("../claude-router/session-runner.mjs");
  const { SCHEDULE_TOOLS } = await import("../console-core/schedule-origin.mjs");
  for (const tool of [...SCHEDULE_TOOLS, "CronDelete", "CronList"]) assert.ok(DENIED_TOOLS_ALL.includes(tool), tool);
});
