// Решения присмотра службы Linux и macOS без процессов и диска (console-core/service/supervise-plan.mjs)
// и чистые половины fleet.mjs (fleetFrom, activityFrom): лестница состояния, сон, подъёмы упавших,
// первый проход службы. Служба целиком — tests/test-service.mjs и tests/test-service-sleep.mjs.
import test from "node:test";
import assert from "node:assert/strict";

import { BACKOFF_MINUTES, MAX_RESTARTS } from "../console-core/service/restart-policy.mjs";
import { IDLE_MS } from "../console-core/service/sleep.mjs";
import { OUTDATED_IDLE_MINUTES } from "../console-core/agent-code.mjs";
import { activityFrom, fleetFrom } from "../console-core/service/fleet.mjs";
import { CONFIRM_MS, createLockWatch } from "../console-core/service/lock-watch.mjs";
import { START_BURST, STARTUP_LIMIT, planRestarts, planSleep, planStartup, rowState } from "../console-core/service/supervise-plan.mjs";
import { SUPERVISOR_POLICY } from "../console-core/supervisor-policy.mjs";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-30T12:00:00Z");
const agent = (name, extra = {}) => ({ key: `codex:${name}`, kind: "codex", name, enabled: true, unsupported: false, ...extra });
/** Лежащий агент, которого держат запущенным: дальше лестницы — правила перезапуска. */
const down = (extra = {}) => ({ alive: false, kind: "codex", enabled: true, unsupported: false, accessBlocked: false, isolationBlocked: false, tokenReady: true,
  lockHeld: false, wanted: true, busy: false, paused: false, sleeping: false, sleepEnabled: true, pendingWork: false, probe: "sleep", quitting: false, ...extra });

test("rowState: ступени лестницы по порядку", () => {
  const cases = [
    [{ problem: { key: "x" } }, "closed"],
    [{ alive: true, activity: { state: "working" } }, "working"],
    [{ alive: true, lockHeld: true, activity: { state: "idle" } }, "idle"],
    [down({ lockHeld: true, enabled: false, sleeping: true }), "manual"],
    [down({ lockHeld: true, busy: true }), "starting"],
    [down({ enabled: false, accessBlocked: true }), "disabled"],
    [down({ accessBlocked: true, isolationBlocked: true, tokenReady: false }), "access-blocked"],
    [down({ isolationBlocked: true, tokenReady: false }), "isolation-blocked"],
    [down({ tokenReady: false, wanted: false }), "need-token"],
    [down({ wanted: false }), "closed"],
    [down({ wanted: false, kind: "secretary" }), "reserve"],
    [down({ wanted: false, kind: "secretary", tokenReady: false }), "reserve"],
    [down({ kind: "secretary", tokenReady: false }), "need-token"],
    [down({ unsupported: true }), "closed"],
    [down({ busy: true, sleeping: true }), "starting"],
    [down({ paused: true, sleeping: true }), "sleeping"],
    [down({ paused: true, sleeping: true, sleepEnabled: false }), "closed"],
    [down({ paused: true }), "closed"],
    [down({ sleeping: true }), "sleeping"],
    [down({ sleeping: true, probe: "failed" }), "sleep-probe-failed"],
    [down({ sleeping: true, sleepEnabled: false }), "closed"],
    [down({ sleeping: true, probe: "wake", quitting: true }), "sleeping"],
    [down(), "down"],
  ];
  for (const [facts, state] of cases) assert.equal(rowState(facts).state, state, JSON.stringify(facts));
  // Спящего пора будить: сообщением или принятой работой (и при выключенном сне — работой).
  assert.deepEqual(rowState(down({ sleeping: true, probe: "wake" })), { state: "down", wake: "message" });
  assert.deepEqual(rowState(down({ sleeping: true, pendingWork: true, probe: "sleep" })), { state: "down", wake: "work" });
  assert.deepEqual(rowState(down({ sleeping: true, sleepEnabled: false, pendingWork: true })), { state: "down", wake: "work" });
  assert.equal(rowState(down()).wake, undefined, "не спал — будить нечего");
});

test("rowState: факты читаются только до ступени, на которой решено", () => {
  const read = [];
  const lazy = (values) => Object.fromEntries(Object.keys(values).map((key) => [key, { enumerable: true, get: () => { read.push(key); return values[key]; } }]));
  const facts = (values) => Object.defineProperties({}, lazy(values));
  rowState(facts(down({ enabled: false })));
  assert.deepEqual(read, ["alive", "lockHeld", "enabled"], "выключенного не проверяют на доступ, токен и пробу");
  read.length = 0;
  rowState(facts(down({ sleeping: true, pendingWork: true })));
  assert.ok(!read.includes("probe"), "принятая работа будит без пробы Telegram");
  read.length = 0;
  rowState(facts(down({ sleeping: true })));
  assert.equal(read.filter((key) => key === "probe").length, 1, "проба — один раз за проход");
});

test("запущенный вручную: не лежит — правила перезапуска второго не поднимают", () => {
  const plans = planRestarts([{ agent: agent("m"), pid: 0, state: "manual" }], new Map(), { now: NOW, quitting: false });
  assert.ok(!plans.get("codex:m")?.start);
});

test("замок без процесса: «вручную» — только когда его держат подряд дольше выдержки", async () => {
  let clock = NOW;
  let answer = true;
  const errors = [];
  const locks = createLockWatch({ held: async () => { if (answer instanceof Error) throw answer; return answer; }, now: () => clock, onError: (error) => errors.push(error.message) });
  const one = agent("m", { stateDir: "/m" });
  const pass = async (ms) => { clock += ms; const seen = locks.check(one); await new Promise(setImmediate); return seen; };
  assert.deepEqual([await pass(0), await pass(CONFIRM_MS - 1), await pass(1)], [false, false, true]);
  answer = false;
  await pass(10_000);
  assert.equal(await pass(10_000), false, "замок отпустили");
  answer = true;
  await pass(10_000);
  assert.equal(await pass(CONFIRM_MS), true);
  locks.forget(one);
  assert.equal(await pass(0), false, "процесс находился — отсчёт заново");
  answer = new Error("помощник");
  await pass(10_000);
  assert.deepEqual(errors, ["помощник"], "сбой опроса не роняет проход и не скрыт");
  assert.equal(createLockWatch({ held: null }).check(one), false, "спросить не у кого — не занят");
});

test("planRestarts: первый подъём после запуска службы — сразу и молча, порцией START_BURST", () => {
  const memory = new Map();
  const rows = Array.from({ length: START_BURST + 1 }, (_, i) => ({ agent: agent(`a${i}`), pid: 0, state: "down" }));
  const plans = planRestarts(rows, memory, { now: NOW, quitting: false });
  const picked = rows.filter((row) => plans.get(row.agent.key).start).map((row) => row.agent.key);
  assert.deepEqual(picked, rows.slice(0, START_BURST).map((row) => row.agent.key));
  for (const row of rows) {
    const plan = plans.get(row.agent.key);
    assert.equal(plan.state, "starting");
    assert.deepEqual([...plan.first, ...plan.notices], [], "подъём после запуска службы — не новость");
  }
  const late = memory.get(rows.at(-1).agent.key);
  assert.deepEqual(late.attempts, [], "сверх порции — попытка не тратится");
  assert.equal(planRestarts([rows.at(-1)], memory, { now: NOW + 1000, quitting: false }).get(rows.at(-1).agent.key).start, true, "на следующем проходе — поднят");
});

test("planRestarts: упал снова — выдержка, уведомление о подъёме, «ожил», затем «падает»", () => {
  const memory = new Map();
  const row = { agent: agent("cx"), pid: 0, state: "down" };
  const plan = (now, r = row) => planRestarts([r], memory, { now, quitting: false }).get(r.agent.key);
  assert.equal(plan(NOW).start, true, "первый — сразу после запуска службы");
  let at = NOW + 1000;
  const waiting = plan(at);
  assert.deepEqual([waiting.state, waiting.start], ["crashed", false], "не ожил — выдержка");
  at += BACKOFF_MINUTES[1] * MINUTE;
  const reviving = plan(at);
  assert.deepEqual([reviving.state, reviving.start, reviving.notices.map((n) => n.key)], ["starting", true, ["registry.service.notice.reviving"]]);
  assert.deepEqual(reviving.notices[0].params, { name: "cx", attempt: 2, max: MAX_RESTARTS });
  const up = plan(at + 1000, { ...row, pid: 77, state: "idle" });
  assert.deepEqual([up.first.map((n) => n.key), up.start, up.state], [["registry.service.notice.recovered"], false, undefined]);
  assert.match(up.first[0].params.down, /^\d\d:\d\d$/);
  assert.deepEqual(plan(at + 2000, { ...row, pid: 77, state: "idle" }).first, [], "«ожил» — один раз");
  // Падает раз за разом: третий подъём за час — последний частый, дальше «падает» и редкие попытки.
  at += 3000;
  assert.equal(plan(at).state, "crashed", "упал снова — выдержка длиннее");
  at += BACKOFF_MINUTES[2] * MINUTE;
  assert.equal(plan(at).start, true, "третий подъём");
  at += 1000;
  const gaveUp = plan(at);
  assert.deepEqual([gaveUp.state, gaveUp.start, gaveUp.notices.map((n) => n.key)], ["crash-loop", false, ["registry.service.notice.gave_up"]]);
  assert.deepEqual(plan(at + BACKOFF_MINUTES.at(-1) * MINUTE).notices, [], "«падает» — одно уведомление");
  assert.equal(plan(at + BACKOFF_MINUTES.at(-1) * MINUTE, { ...row, message: true }).start, true, "его ждёт новое сообщение");
  at += BACKOFF_MINUTES.at(-1) * MINUTE + 1000;
  plan(at);
  at += SUPERVISOR_POLICY.restart.retryHours[1] * 60 * MINUTE;
  const rare = plan(at);
  assert.deepEqual([rare.state, rare.start, rare.notices], ["crash-loop", true, []], "редкая попытка — молча, строка прежняя");
  const live = { ...row, pid: 78, state: "idle" };
  assert.deepEqual(plan(at + 1000, live).first, [], "ожил — ещё не починился");
  const steadyAt = at + 1000 + SUPERVISOR_POLICY.restart.steadyMinutes * MINUTE;
  assert.deepEqual(plan(steadyAt, live).first.map((n) => n.key), ["registry.service.notice.recovered"], "проработал положенное");
  assert.deepEqual(plan(steadyAt + 1000, live).first, [], "и это — один раз");
});

test("planRestarts: служба выходит — никого не поднимает; не «down» и не живых не трогает", () => {
  const memory = new Map();
  const plans = planRestarts([{ agent: agent("cx"), pid: 0, state: "down" }, { agent: agent("off"), pid: 0, state: "disabled" }], memory, { now: NOW, quitting: true });
  assert.deepEqual([plans.get("codex:cx").state, plans.get("codex:cx").start], ["crashed", false]);
  assert.equal(plans.has("codex:off"), false);
  assert.deepEqual([...memory.keys()], ["codex:cx"]);
  planRestarts([{ agent: agent("live"), pid: 5, state: "idle" }], memory, { now: NOW, quitting: false });
  assert.equal(memory.has("codex:live"), false, "живой без памяти — память не заводится");
});

test("planSleep: кого усыпить и кому отсчёт простоя сбросить", () => {
  const calls = [];
  const memory = { idleLongEnough: (key, idle, limitMs) => { calls.push([key, idle, limitMs]); return idle; } };
  const row = (name, extra = {}) => ({ agent: agent(name, extra.agent), pid: 10, state: "idle", startedAt: NOW - 60 * MINUTE, lastActivity: null, ...extra.row });
  const rows = [row("a"), row("busy"), row("asleep"), row("unwanted"), row("work", { row: { state: "working" } }), row("sec", { agent: { kind: "secretary", key: "secretary:sec" } }),
    row("odd", { row: { state: "unknown" } }), row("old", { row: { startedAt: NOW - 2 * 60 * MINUTE } })];
  const decisions = { wanted: new Set(["codex:a", "codex:busy", "codex:asleep", "codex:work", "codex:old", "secretary:sec"]), sleeping: new Set(["codex:asleep"]), sleepEnabled: true };
  const changed = new Date(NOW - 90 * MINUTE).toISOString();
  const picked = planSleep(rows, memory, { decisions, busy: (key) => key === "codex:busy", quitting: false, codeChangedAt: changed });
  assert.deepEqual(picked.map((r) => r.agent.name), ["a", "old"]);
  assert.deepEqual(calls.map(([key]) => key), ["codex:a", "codex:busy", "codex:asleep", "codex:unwanted", "codex:work", "secretary:sec", "codex:odd", "codex:old"], "отсчёт — у каждого живого, и непростой сбрасывает его");
  assert.equal(calls.find(([key]) => key === "codex:odd")[1], false, "непонятное состояние — не простой");
  assert.deepEqual(calls.find(([key]) => key === "codex:old")[2], OUTDATED_IDLE_MINUTES * MINUTE, "поднят до смены кода — короткий простой");
  assert.equal(calls[0][2], IDLE_MS);
  calls.length = 0;
  assert.deepEqual(planSleep(rows, memory, { decisions, busy: () => false, quitting: true, codeChangedAt: null }), [], "служба выходит — никого");
  assert.ok(calls.length > 0, "отсчёт идёт и при выходе");
  assert.deepEqual(planSleep(rows, memory, { decisions: { ...decisions, sleepEnabled: false }, busy: () => false, quitting: false, codeChangedAt: null }), [], "сон выключен");
});

test("planStartup: со сном лежащие засыпают, без сна встают и уснувшие, кроме удержанных, — не больше STARTUP_LIMIT; решения не меняются на месте", () => {
  const asked = [];
  const running = (a) => { asked.push(a.key); return a.name === "live"; };
  const agents = [agent("a"), agent("live"), agent("off", { enabled: false }), agent("tmux", { unsupported: true }), agent("asleep"), agent("free"),
    { ...agent("sec"), kind: "secretary", key: "secretary:sec" }];
  const decisions = { wanted: new Set(["codex:a", "codex:live", "codex:off", "codex:tmux", "codex:asleep", "secretary:sec"]), sleeping: new Set(["codex:asleep"]), sleepEnabled: true };
  const held = () => false;
  const plan = planStartup(agents, decisions, { running, held });
  assert.deepEqual([...plan.decisions.sleeping].sort(), ["codex:a", "codex:asleep"]);
  assert.deepEqual(plan.notice, { key: "ps.startup.sleep_on", params: { count: 1 } });
  assert.deepEqual(asked, ["codex:a", "codex:live"], "процесс спрашивается только у тех, кого это касается");
  assert.deepEqual([...decisions.sleeping], ["codex:asleep"], "вход не изменён");

  const awake = { ...decisions, sleepEnabled: false };
  assert.equal(planStartup(agents, awake, { running, held: () => true }), null, "без сна: удержанный лежит, остальные в пределе — менять нечего");
  const woken = planStartup(agents, awake, { running, held });
  assert.deepEqual([[...woken.decisions.sleeping], woken.notice], [[], null], "без сна уснувшего разбудить некому — встаёт");
  assert.deepEqual([...woken.decisions.wanted], [...decisions.wanted]);
  const many = Array.from({ length: STARTUP_LIMIT + 2 }, (_, i) => agent(`m${i}`));
  const limited = planStartup(many, { wanted: new Set(many.map((a) => a.key)), sleeping: new Set(["codex:m0"]), sleepEnabled: false }, { running: () => false, held });
  assert.deepEqual([...limited.decisions.sleeping], many.slice(STARTUP_LIMIT).map((a) => a.key), "лишние лежат");
  assert.equal(limited.decisions.wanted.size, many.length, "и проснутся, когда включат сон");
  assert.deepEqual(limited.notice, { key: "registry.service.boot_limit", params: { raised: STARTUP_LIMIT, total: STARTUP_LIMIT + 2 } });
  assert.equal(planStartup([], decisions, { running, held }), null);
});

test("fleetFrom и activityFrom: по прочитанному, без диска", () => {
  const config = { agents: [{ id: "cx", engine: "codex", enabled: true, role: "r" }, { id: "bad", engine: "будущий", enabled: true }], projects: [] };
  const env = { AGENT_CONSOLE_HOME: "/nonexistent/home", AGENT_CONSOLE_CODEX_CHANNELS: "/nonexistent/codex", AGENT_CONSOLE_CLAUDE_CHANNELS: "/nonexistent/claude" };
  const fleet = fleetFrom({ config, secretaries: [{ name: "sec", stateDir: "/nonexistent/sec", settings: { draftMode: false, model: "m" } }], consoles: () => false, env });
  assert.deepEqual(fleet.map((a) => a.key), ["codex:cx", "secretary:sec"], "незнакомый движок не поднимается");
  assert.equal(fleet[1].autoReply, true);
  assert.deepEqual(fleetFrom({ config: null, secretaries: [], consoles: () => true, env }), []);

  const cx = fleet[0];
  const now = NOW;
  const fresh = new Date(now - 5000).toISOString();
  assert.equal(activityFrom(cx, 9, { bridgePid: 8, state: { activeTurnId: "t" } }, { now }).state, "starting", "чужой bridge.pid");
  assert.equal(activityFrom(cx, 9, { bridgePid: 9, state: { activeTurnId: "t" } }, { now }).state, "working");
  assert.equal(activityFrom(cx, 9, { bridgePid: 9, state: { authFailure: true } }, { now }).state, "need-login");
  assert.equal(activityFrom(cx, 9, { bridgePid: 9, state: null }, { now }).state, "idle");
  const secretary = activityFrom(fleet[1], 9, { bridgePid: 9, secretaryLastActivity: fresh }, { now });
  assert.deepEqual([secretary.state, secretary.lastActivity], ["online", fresh]);
  const shared = { ...cx, kind: "claude", shared: true };
  assert.equal(activityFrom(shared, 9, { shared: { pid: 9, updatedAt: new Date(now - 10 * MINUTE).toISOString(), state: "working" } }, { now }).state, "starting", "статус устарел");
  assert.equal(activityFrom(shared, 9, { shared: { pid: 9, updatedAt: fresh, state: "working", consolePid: 12 } }, { now }).consolePid, 12);
  const router = { pid: 9, updatedAt: fresh, chats: [{ state: "idle" }, { state: "working", lastActivity: fresh }] };
  assert.equal(activityFrom({ ...cx, kind: "claude", shared: false }, 9, { router }, { now }).state, "working", "худшее из чатов");
});
