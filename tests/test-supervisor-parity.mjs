// Равенство двух служб агентов: служба Linux и macOS (console-core/service/) и супервизор
// Windows (panel/launch-all.ps1) считают по одним и тем же файлам агента одни и те же строки.
// Золотые наборы — tests/fixtures/supervisor-parity/<случай>/:
//   case.json     — факты, которые каждая система хранит по-своему: токен есть, доступ не одобрен,
//                   решение «держать запущенным» и «спит», включён ли сон, номер живого процесса и
//                   сколько минут назад он запущен (startedMinutesAgo, без него — 5: простой не
//                   раньше запуска, и живой простаивающий не засыпает в том же проходе);
//                   locked — замок экземпляра держат давно, а процесса агента не видно;
//                   shared — живой сеанс общего режима Claude (без роутера), channelLost — его канал
//                   Telegram молчит дольше выдержки;
//                   running — агенты такие посреди работы службы, а не при её запуске (без сна он поднимает
//                   и спавших);
//                   late — файлы, которые появляются, когда служба уже работает;
//   files/        — файлы агента как есть (реестр в home/config.json, state.json моста, status.json
//                   роутера, bridge.pid, очередь чата…); {{now-45s}} — время относительно «сейчас»,
//                   {{root}} — корень временного мира;
//   expected.json — строки (key, state, pid), решения сна (sleep) и кого служба поднимает (wake: лежал с
//                   принятой работой на диске — в строке уже «запускается»). drift — нынешнее расхождение: «windows» или
//                   «node» пока даёт это значение вместо нормы; сведённое расхождение пометку теряет.
// Строку каждая сторона Node считает дважды: службой целиком (createService) и лестницей
// supervise-plan.mjs (planStartup → rowState → planRestarts) по фактам набора — без службы.
// Тот же expected.json сверяет tests/Test-SupervisorParity.ps1 функциями супервизора Windows: две
// среды в одной задаче CI не нужны. Процесс каждая сторона строит своей системы: здесь — номер с
// командной строкой лаунчера (как его видит ps), там — снимок Win32_Process.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { OUTDATED_IDLE_MINUTES } from "../console-core/agent-code.mjs";
import { CHANNEL_LOSS_MS, createClaudeFacts } from "../console-core/claude-shared-facts.mjs";
import { CONSOLE_READY_MS, GIVE_UP_MS, RELAUNCH_MS, SWEEP_MS } from "../console-core/durable-schedule.mjs";
import { routerDirOf } from "../console-core/engines.mjs";
import { readJsonRequired } from "../console-core/fsutil.mjs";
import { sharedStatus, statusFile } from "../console-core/launch-claude-shared.mjs";
import { BACKOFF_MINUTES, MAX_RESTARTS, WINDOW_MINUTES } from "../console-core/service/restart-policy.mjs";
import { realTimers } from "../console-core/service/real.mjs";
import { createService } from "../console-core/service/service.mjs";
import { activityOf, claimedPid, isolationBlocked, isolationSelfCheckFailed, listFleet, pathEngineOf } from "../console-core/service/fleet.mjs";
import { wakingWork } from "../console-core/service/agent-work.mjs";
import { CONFIRM_MS } from "../console-core/service/lock-watch.mjs";
import { createAgentProcesses } from "../console-core/service/agent-process.mjs";
import { createDecisions } from "../console-core/service/decisions.mjs";
import { planRestarts, planStartup, rowState } from "../console-core/service/supervise-plan.mjs";
import { workAnswers } from "../console-core/service/pending-work.mjs";
import { HELPER_QUIET_MS } from "../console-core/session-helpers.mjs";
import { FAIL_GRACE_MS, FLOOD_MS, IDLE_MS, MAX_PROBES, PROBE_MS, PROBE_TIMEOUT_MS } from "../console-core/service/sleep.mjs";
import { SUPERVISOR_POLICY } from "../console-core/supervisor-policy.mjs";
import { UNKNOWN_LIMIT_MS } from "../console-core/usage-limit.mjs";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "supervisor-parity");
const SIDE = "node";
const UNITS = { s: 1000, m: 60_000, h: 3600_000 };
// Каталоги мира: верхняя папка files/ → переменная окружения пути.
const ROOTS = { home: "AGENT_CONSOLE_HOME", claude: "AGENT_CONSOLE_CLAUDE_CHANNELS", codex: "AGENT_CONSOLE_CODEX_CHANNELS", secretary: "AGENT_CONSOLE_SECRETARY_HOME" };

const cases = readdirSync(FIXTURES).filter((name) => statSync(join(FIXTURES, name)).isDirectory()).sort();

/** Шаблоны файлов набора: {{now}}, {{now-45s}}, {{root}} (в JSON — с экранированием). */
export function expand(text, { now, root }) {
  return text
    .replace(/\{\{now(?:-(\d+)([smh]))?\}\}/g, (_, count, unit) => new Date(now - (count ? Number(count) * UNITS[unit] : 0)).toISOString())
    .replace(/\{\{root\}\}/g, JSON.stringify(root).slice(1, -1));
}

/** Файлы набора в мир; take(путь от корня набора) — какие из них. */
function copyTree(from, to, context, take, base = "") {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    const path = `${base}${entry.name}`;
    if (entry.isDirectory()) copyTree(source, target, context, take, `${path}/`);
    else if (take(path)) { mkdirSync(to, { recursive: true }); writeFileSync(target, expand(readFileSync(source, "utf8"), context)); }
  }
}

/**
 * Строки первого прохода лестницей supervise-plan.mjs, без службы: факты — из файлов набора и
 * case.json (токен и доступ), как их передаёт служба. Проба Telegram первого прохода — «спит»
 * (ответ ещё не пришёл), очередей и паузы нет. Свои отметки процессов лестница пишет в отдельный
 * каталог консоли: служба после неё должна застать набор как есть и опознать агента сама.
 */
function ladderRows({ env, now, fleet, facts, processes, running }) {
  const { readDecisions, isWanted } = createDecisions({ wantedFile: join(env.AGENT_CONSOLE_HOME, "service.json"), now: () => now, watch: null, log: () => {} });
  const own = { ...env, AGENT_CONSOLE_HOME: join(dirname(env.AGENT_CONSOLE_HOME), "ladder-home") };
  const { pidOf } = createAgentProcesses({ env: own, processes, claimed: claimedPid, log: () => {}, now: () => now, stopMs: 0, pause: async () => {}, reap: () => null });
  const agents = fleet();
  const startup = running ? null : planStartup(agents.filter((a) => !a.problem), readDecisions(), { running: (a) => pidOf(a) > 0, held: () => false });
  const decisions = startup?.decisions ?? readDecisions();
  const rows = agents.map((agent) => {
    if (agent.problem) return { agent, pid: 0, state: rowState({ problem: agent.problem }).state };
    const pid = pidOf(agent);
    const { state } = rowState({
      alive: pid > 0, lockHeld: facts(agent).locked === true, activity: pid ? activityOf(agent, pid, { now }) : null,
      kind: agent.kind, enabled: agent.enabled, unsupported: agent.unsupported,
      accessBlocked: facts(agent).accessBlocked === true, isolationBlocked: isolationBlocked(agent, { env }) || isolationSelfCheckFailed(agent),
      tokenReady: facts(agent).token === true, wanted: isWanted(agent, decisions.wanted), busy: false, paused: false,
      sleeping: decisions.sleeping.has(agent.key), sleepEnabled: decisions.sleepEnabled, pendingWork: ["work", "due"].includes(wakingWork(agent, { env, now })), probe: "sleep", quitting: false,
    });
    return { agent, pid, state };
  });
  const plans = planRestarts(rows, new Map(), { now, quitting: false });
  return rows.map((row) => ({ ...row, state: plans.get(row.agent.key)?.state ?? row.state }));
}

const startedAtOf = ({ startedMinutesAgo = 5 }, now) => now - startedMinutesAgo * 60_000;

/** Статусы общего режима — как их пишет лаунчер: по фактам claude-shared-facts.mjs о файлах набора. */
function writeSharedStatuses({ env, now, fleet, facts }) {
  let clock = now - CHANNEL_LOSS_MS;
  const claude = createClaudeFacts({ env, now: () => clock });
  const look = (agent) => claude.look({ agentId: agent.name, sessionId: readFileSync(join(agent.stateDir, "session.id"), "utf8").trim(), startedAt: startedAtOf(facts(agent), now), channel: !facts(agent).channelLost });
  const agents = fleet().filter((agent) => facts(agent).shared);
  for (const agent of agents) if (facts(agent).channelLost) assert.ok(!["no-channel", "trust-prompt"].includes(look(agent).state), `${agent.key}: канал пропал только что — не тревога`);
  clock = now;
  for (const agent of agents) {
    mkdirSync(dirname(statusFile(agent.stateDir)), { recursive: true });
    writeFileSync(statusFile(agent.stateDir), JSON.stringify(sharedStatus(look(agent), { pid: facts(agent).pid, channel: !facts(agent).channelLost, now, sessionId: "" })));
  }
}

/** Что должна дать эта сторона: норма или пометка нынешнего расхождения. */
const expectedFor = (item, field) => (item.drift && Object.hasOwn(item.drift, SIDE) ? item.drift[SIDE] : item[field]);

test("числа служб — из console-core/supervisor-policy.json", () => {
  const { sleep, restart, schedule, usageLimit } = SUPERVISOR_POLICY;
  assert.deepEqual([IDLE_MS, PROBE_MS, MAX_PROBES, FLOOD_MS, FAIL_GRACE_MS, PROBE_TIMEOUT_MS, OUTDATED_IDLE_MINUTES],
    [sleep.idleMinutes * 60_000, sleep.probeSeconds * 1000, sleep.maxProbes, sleep.floodBackoffSeconds * 1000, sleep.failGraceSeconds * 1000, sleep.probeTimeoutSeconds * 1000, sleep.outdatedIdleMinutes]);
  assert.deepEqual([BACKOFF_MINUTES, MAX_RESTARTS, WINDOW_MINUTES], [restart.backoffMinutes, restart.maxRestarts, restart.windowMinutes]);
  assert.deepEqual([SWEEP_MS, GIVE_UP_MS, RELAUNCH_MS, CONSOLE_READY_MS], [schedule.sweepSeconds * 1000, schedule.giveUpMinutes * 60_000, schedule.relaunchSeconds * 1000, schedule.consoleReadySeconds * 1000]);
  assert.equal(HELPER_QUIET_MS, sleep.helperQuietMinutes * 60_000);
  assert.equal(UNKNOWN_LIMIT_MS, usageLimit.unknownHours * 3600_000);
  assert.ok(Object.isFrozen(SUPERVISOR_POLICY.restart.backoffMinutes), "таблица только для чтения");
});

// Супервизор Windows спрашивает принятую работу этой командой (Get-AgentsPendingWork).
test("pending-work.mjs: без агентов — «не прочиталось» (не усыплять и не будить), пустой каталог — нет, об агентах сразу — ответ каждому", () => {
  assert.deepEqual([workAnswers("sleep"), workAnswers("wake")], [[true], ["unknown"]]);
  assert.throws(() => workAnswers("claude", ["a", "b"]), "вопрос не назван");
  const dir = mkdtempSync(join(tmpdir(), "pending-"));
  try {
    const env = { AGENT_CONSOLE_HOME: join(dir, "home") };
    const a = ["claude", "a", join(dir, "a")];
    assert.deepEqual([workAnswers("sleep", a, env), workAnswers("wake", a, env)], [[false], ["none"]]);
    mkdirSync(join(dir, "a", "chats", "dm-1", "queue"), { recursive: true });
    writeFileSync(join(dir, "a", "chats", "dm-1", "queue", "20261229120000.json"), "{}");
    assert.deepEqual([workAnswers("sleep", a, env), workAnswers("wake", a, env)], [[true], ["work"]], "сообщение в очереди чата");
    const three = ["claude", "b", join(dir, "b"), ...a, "codex", "c"];
    assert.deepEqual([workAnswers("sleep", three, env), workAnswers("wake", three, env)], [[false, true, true], ["none", "work", "unknown"]], "по порядку; неполная тройка — «не прочиталось»");
  } finally { removeTestDir(dir); }
});

test("золотые наборы прочитаны", () => {
  assert.ok(cases.length >= 15, `наборов: ${cases.length}`);
  for (const name of cases) for (const file of ["case.json", "expected.json", "files/home/config.json"]) assert.ok(existsSync(join(FIXTURES, name, file)), `${name}/${file}`);
  assert.equal(expand("{{now-45s}}|{{now-2h}}|{{root}}", { now: Date.parse("2026-12-29T12:00:00Z"), root: "C:\\t" }), "2026-12-29T11:59:15.000Z|2026-12-29T10:00:00.000Z|C:\\\\t");
});

for (const name of cases) {
  test(`равенство служб: ${name}`, async () => {
    const dir = join(FIXTURES, name);
    const spec = readJsonRequired(join(dir, "case.json"));
    const expected = readJsonRequired(join(dir, "expected.json"));
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "parity-")));
    try {
      const now = Date.now();
      const env = { USERPROFILE: root, HOME: root };
      for (const [top, variable] of Object.entries(ROOTS)) { env[variable] = join(root, top); mkdirSync(env[variable], { recursive: true }); }
      const isLate = (path) => (spec.late ?? []).some((part) => path === part || path.startsWith(`${part}/`));
      copyTree(join(dir, "files"), root, { now, root }, (path) => !isLate(path));
      const facts = (agent) => spec.agents?.[agent.key] ?? {};
      const keysWith = (flag) => Object.entries(spec.agents ?? {}).filter(([, f]) => f[flag]).map(([key]) => key);
      writeFileSync(join(env.AGENT_CONSOLE_HOME, "service.json"), JSON.stringify({ version: 1, wanted: keysWith("wanted"), sleeping: keysWith("sleeping"), sleepEnabled: spec.sleepEnabled !== false }));

      const fleet = () => listFleet({ env, consoles: () => true });
      writeSharedStatuses({ env, now, fleet, facts });
      const raised = [];
      // Живые процессы — как их видит ps: номер, отметка старта, командная строка лаунчера агента.
      const alive = new Map();
      const startAgents = () => {
        for (const agent of fleet()) {
          const pid = facts(agent).pid;
          if (pid) alive.set(pid, { stamp: `s${pid}`, commandLine: `node /x/${basename(agent.script)} ${agent.arg}`, created: startedAtOf(facts(agent), now) });
        }
      };
      startAgents();
      const processes = {
        identity: (pid) => alive.get(pid) ?? null, exists: (pid) => alive.has(pid), signal: () => {},
        ...(keysWith("locked").length ? { agentLocked: async (dir) => fleet().some((agent) => agent.stateDir === dir && facts(agent).locked) } : {}),
        start: async (agent) => { raised.push(agent.key); return 0; },
      };
      let clock = now;
      let started = !spec.running; // первый проход службы такого набора агентов ещё не видит
      const service = createService({
        env, fleet: () => (started ? fleet() : []), now: () => clock, log: () => {}, processes,
        tokenReady: (agent) => facts(agent).token === true, blocked: (agent) => facts(agent).accessBlocked === true,
        probe: async () => 0, token: () => "123456:parity", memory: () => 0, background: () => false,
        timers: { ...realTimers, ensureDaemon: () => {} }, codeChanged: () => null, registry: () => null,
      });
      if (!started) { service.supervise(); started = true; }
      if (spec.late) {
        // Заведённого, пока служба работает, она видит на следующем проходе, без перезапуска.
        const before = service.supervise().map((row) => row.agent.key);
        copyTree(join(dir, "files"), root, { now, root }, isLate);
        startAgents();
        const added = fleet().map((agent) => agent.key).filter((key) => !before.includes(key));
        assert.ok(added.length > 0, "до появления файлов агента в строках не было");
      }
      // Лестница — до прохода службы: та пишет решения и просьбы сна, а лестнице нужен набор как есть.
      const ladder = ladderRows({ env, now, fleet, facts, processes, running: spec.running });
      let rows = service.supervise();
      if (processes.agentLocked) {
        // «Запущен вручную» — замок, который держат дольше выдержки, а не миг подъёма или уборки.
        assert.ok(rows.every((row) => row.state !== "manual"), "первый проход ещё не знает");
        await new Promise((done) => setTimeout(done, 20));
        clock += CONFIRM_MS;
        rows = service.supervise();
      }
      // Сон решается в очереди агента (putToSleep): дать ей пройти.
      await new Promise((done) => setTimeout(done, 50));

      for (const item of expected.rows) {
        const row = rows.find((r) => r.agent.key === item.key);
        const want = expectedFor(item, "state");
        if (want === "missing") { assert.equal(row, undefined, `${item.key}: строки нет`); continue; }
        assert.ok(row, `${item.key}: строка есть`);
        assert.deepEqual({ key: item.key, state: row.state, pid: row.pid }, { key: item.key, state: want, pid: item.pid });
        if ("channel" in item) assert.equal(row.channel, item.channel, `${item.key}: слышит ли Telegram`);
        const planned = ladder.find((r) => r.agent.key === item.key);
        assert.deepEqual({ key: item.key, state: planned.state, pid: planned.pid }, { key: item.key, state: want, pid: item.pid }, "лестница rowState");
      }
      assert.deepEqual(raised, (expected.wake ?? []).map((item) => item.key), "подняты только те, кого ждёт принятая работа");
      for (const item of expected.sleep ?? []) {
        const agent = fleet().find((a) => a.key === item.key);
        // Просьба — лаунчеру общего режима или роутеру (stop-request.mjs).
        const asked = existsSync(join(agent.shared ? join(agent.stateDir, "shared") : routerDirOf(agent.stateDir, pathEngineOf(agent)), "stop.request"));
        assert.equal(asked ? "sleep" : "refuse", expectedFor(item, "decision"), `${item.key}: решение сна`);
      }
    } finally {
      removeTestDir(root);
    }
  });
}
