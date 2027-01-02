// Служба агентов для Linux и macOS (console-core/service/). Решения — на данных, служба —
// с подменёнными процессами и часами на настоящих файлах, в конце — настоящие процессы.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { PANEL_ACTIONS, commandsDir, enqueueCommand, readCommandResult, readFleetStatus, statusPath } from "../console-core/agent-status.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { loadConfig } from "../console-core/config.mjs";
import { CONSOLE_READY_MS } from "../console-core/durable-schedule.mjs";
import { processIdentity, processMemoryMb, treeMemory } from "../console-core/platform/processes.mjs";
import { accessBlocked, activityOf, isolationBlocked, listFleet, secretaryLastActivity } from "../console-core/service/fleet.mjs";
import { LOCK_WAIT_MS } from "../console-core/agent-reap.mjs";
import { CONFIRM_MS } from "../console-core/service/lock-watch.mjs";
import { decideRestart, newRestartState, noteRestartAttempt } from "../console-core/service/restart-policy.mjs";
import { agentEnv } from "../console-core/platform/agent-env.mjs";
import { killAgent } from "../console-core/platform/agent-stop.mjs";
import { realProcesses, realTimers } from "../console-core/service/real.mjs";
import { createService, runService, trimLogs } from "../console-core/service/service.mjs";
import { STARTUP_LIMIT, START_BURST } from "../console-core/service/supervise-plan.mjs";
import { NOTICE_MS } from "../console-core/service/notice.mjs";
import { isAgentProcess } from "../console-core/service/agent-process.mjs";
import { addTimer, fireNow, listStartRequests, loadTimers, readInbox, takeEvents } from "../console-core/timers.mjs";

const MIN = 60_000;

test("подъёмы: 1, 5, 15 минут, три за час; сдавшийся — через 1, 2, 4 и по 6 часов, новое сообщение — через 15 минут; проработал 15 минут — счёт с начала", () => {
  const state = newRestartState();
  const at = (minutes, extra) => decideRestart(state, { alive: false, now: minutes * MIN, ...extra });
  assert.equal(at(0), "wait");
  assert.equal(at(0.9), "wait");
  assert.equal(at(1), "restart");
  noteRestartAttempt(state, 1 * MIN);
  assert.equal(at(2), "wait", "не ожил — отсчёт с момента, когда это замечено");
  assert.equal(at(6.9), "wait");
  assert.equal(at(7), "restart");
  noteRestartAttempt(state, 7 * MIN);
  assert.equal(decideRestart(state, { alive: true, now: 8 * MIN }), "alive");
  assert.equal(at(10), "wait");
  assert.equal(at(25), "restart");
  noteRestartAttempt(state, 25 * MIN);
  assert.equal(at(26), "gave-up");
  // Редкие попытки: срок — от падения, замеченного через минуту после прежней.
  let fell = 26;
  for (const hours of [1, 2, 4, 6, 6]) {
    const due = fell + hours * 60;
    assert.deepEqual([at(due - 1), at(due)], ["gave-up", "restart"], `через ${hours} ч`);
    noteRestartAttempt(state, due * MIN);
    fell = due + 1;
    assert.equal(at(fell), "gave-up");
  }
  assert.deepEqual([at(fell + 14, { message: true }), at(fell + 15, { message: true })], ["gave-up", "restart"], "новое сообщение — раньше, но с выдержкой");
  noteRestartAttempt(state, (fell + 15) * MIN);
  const alive = (minutes) => { assert.equal(decideRestart(state, { alive: true, now: minutes * MIN }), "alive"); return state.gaveUpAt; };
  const up = fell + 16;
  assert.ok(alive(up) && alive(up + 14), "ожил — ещё не починился");
  assert.equal(at(up + 15), "gave-up", "упал раньше срока — по-прежнему «падает»");
  assert.ok(alive(up + 20));
  assert.equal(alive(up + 35), null, "проработал положенное");
  assert.deepEqual([at(up + 100), at(up + 101)], ["wait", "restart"], "счёт новый");
});

test("пока держат — попытка не тратится и отсчёт не начинается", () => {
  const state = newRestartState();
  assert.equal(decideRestart(state, { alive: false, hold: true, now: 5 * MIN }), "hold");
  assert.deepEqual(state, newRestartState());
});

test("окружение агента: чужого нет, пути консоли и вход остаются", () => {
  assert.deepEqual(agentEnv({
    PATH: "p", AGENT_CONSOLE_HOME: "h", AGENT_CONSOLE_CODEX_CHANNELS: "c", CODEX_HOME: "x", CLAUDE_CODE_OAUTH_TOKEN: "вход",
    TELEGRAM_BOT_TOKEN: "t", CODEX_TELEGRAM_MODEL: "m", AGENT_CONSOLE_AGENT_ID: "a", AGENT_PROJECT_DIR: "d", CHAT_SESSION_SECRET: "s", CLAUDECODE: "1",
  }), { PATH: "p", AGENT_CONSOLE_HOME: "h", AGENT_CONSOLE_CODEX_CHANNELS: "c", CODEX_HOME: "x", CLAUDE_CODE_OAUTH_TOKEN: "вход" });
});

test("процесс узнаётся по отметке старта, скрипту и агенту", () => {
  const agent = { script: "/путь/launch-codex.mjs", arg: "a-cx" };
  const info = { stamp: "boot:5", commandLine: "node /????/launch-codex.mjs a-cx" };
  assert.ok(isAgentProcess(info, agent, "boot:5"), "кириллицу в пути ps мог исказить");
  for (const other of [null, { ...info, stamp: "boot:6" }, { ...info, stamp: undefined }, { ...info, commandLine: "node /x/launch-codex.mjs a-cx2" }, { ...info, commandLine: "node other.mjs a-cx" }]) {
    assert.equal(isAgentProcess(other, agent, "boot:5"), false, JSON.stringify(other));
  }
  assert.equal(isAgentProcess({ ...info, stamp: undefined }, agent, undefined), false, "нет отметки — не опознан");
  assert.ok(isAgentProcess({ stamp: "1", commandLine: "node launch-codex.mjs /??????" }, { ...agent, arg: "/данные" }, "1"));
  const claude = { script: "/r/launch-claude-shared.mjs", scripts: ["/r/launch-claude-chats.mjs", "/r/launch-claude-shared.mjs"], arg: "b" };
  assert.ok(isAgentProcess({ stamp: "1", commandLine: "node /r/launch-claude-chats.mjs b" }, claude, "1"), "режим переключили на ходу — лаунчер всё равно свой");
  assert.equal(isAgentProcess({ stamp: "1", commandLine: "node /r/launch-codex.mjs b" }, claude, "1"), false);
});

function withWorld(run) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "service-")));
  const env = {
    AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(root, "secretary"), USERPROFILE: root,
  };
  mkdirSync(env.AGENT_CONSOLE_HOME);
  const agent = (kind, name, extra = {}) => {
    const stateDir = join(root, kind, name);
    mkdirSync(stateDir, { recursive: true });
    return { key: `${kind}:${name}`, kind, name, role: "", model: "m", project: null, enabled: true, stateDir, script: `/x/launch-${kind}.mjs`, arg: name, checks: [], unsupported: false, ...extra };
  };
  const t = {
    root, env, time: Date.parse("2026-11-30T12:00:00Z"), alive: new Map(), signals: [], started: [], logs: [], stubborn: new Set(), psBroken: false, nextPid: 5000,
    fleet: [agent("codex", "cx"), agent("claude", "chat"), agent("secretary", "sec")], agent,
  };
  t.processes = {
    identity: (pid) => (t.psBroken ? null : t.alive.get(pid) ?? null),
    exists: (pid) => t.alive.has(pid),
    signal: (pid, signal) => {
      t.signals.push([pid, signal]);
      if (signal === "SIGKILL" || !t.stubborn.has(pid)) t.alive.delete(Math.abs(pid));
    },
    kill: (target) => killAgent(target, { platform: "linux", signal: (...args) => t.processes.signal(...args) }),
    start: async (a) => {
      t.started.push(a.key);
      if (t.failStart) throw new Error("не запускается");
      const pid = t.nextPid++;
      if (!t.diesAtOnce) t.alive.set(pid, { stamp: `s${pid}`, commandLine: `node ${a.script} ${a.arg}` });
      return pid;
    },
  };
  // Настоящие файлы таймеров, но без процесса планировщика.
  t.daemons = 0;
  t.timers = { ...realTimers, ensureDaemon: () => { t.daemons++; } };
  t.make = (extra = {}) => createService({
    timers: t.timers,
    env, processes: t.processes, fleet: () => t.fleet, now: () => t.time, log: (text) => t.logs.push(text), tokenReady: () => true, blocked: () => false, unisolated: () => false,
    stopMs: 2000, pause: async (ms) => { t.time += ms; }, ...extra,
  });
  t.command = async (service, action, target, value) => {
    const id = enqueueCommand(env, { action, target, value }, { now: new Date(t.time) });
    t.time += 5000;
    await Promise.all(service.tick());
    return readCommandResult(env, id);
  };
  t.settle = async (service) => { const rows = service.supervise(); await new Promise((done) => setTimeout(done, 20)); return Object.fromEntries(rows.map((r) => [r.agent.key, r.state])); };
  return Promise.resolve(run(t)).finally(() => removeTestDir(root));
}

test("сам поднимается только тот, кого решено держать: секретарь — да, агенты реестра — по команде", () => withWorld(async (t) => {
  const service = t.make();
  assert.deepEqual(await t.settle(service), { "codex:cx": "closed", "claude:chat": "closed", "secretary:sec": "starting" });
  assert.deepEqual(t.started, ["secretary:sec"]);
  assert.equal((await t.command(service, "start", "codex:cx")).ok, true);
  assert.equal((await t.command(service, "start", "codex:cx")).ok, false, "уже работает");
  assert.deepEqual(t.started, ["secretary:sec", "codex:cx"]);
}));

// Та же строка, что у супервизора Windows (Test-AgentModelOn спрашивает то же ядро — agentModelOn).
test("«Запустить» агента с выключенной моделью — запускает и сразу говорит, что модель выключена", () => withWorld(async (t) => {
  const tr = panelTranslator(t.env);
  t.fleet.push(t.agent("local", "loc"), t.agent("deepseek", "ds"));
  const service = t.make();
  await t.settle(service);
  const local = await t.command(service, "start", "local:loc");
  assert.deepEqual([local.ok, local.message], [true, tr("ps.action.starting_local_off", { name: "local:loc" })]);
  const cloud = await t.command(service, "start", "deepseek:ds");
  assert.deepEqual([cloud.ok, cloud.message], [true, tr("ps.action.starting_deepseek_off", { name: "deepseek:ds" })]);
  const codex = await t.command(service, "start", "codex:cx");
  assert.deepEqual([codex.ok, codex.message], [true, tr("registry.service.starting", { name: "codex:cx" })], "движок без сервера моделей — без предупреждения");
  mkdirSync(join(t.env.AGENT_CONSOLE_HOME, "model-server"), { recursive: true });
  writeFileSync(join(t.env.AGENT_CONSOLE_HOME, "model-server", "config.json"), JSON.stringify({ enabled: true, deepseek: { enabled: true, consents: { ds: "2026-12-27T00:00:00Z" } } }));
  await t.command(service, "stop", "local:loc");
  await t.command(service, "stop", "deepseek:ds");
  assert.equal((await t.command(service, "start", "local:loc")).message, tr("registry.service.starting", { name: "local:loc" }));
  assert.equal((await t.command(service, "start", "deepseek:ds")).message, tr("registry.service.starting", { name: "deepseek:ds" }));
}));

// Агент без каталога (негодный проект в реестре, listFleet → problem): служба его не трогает
// и не падает, остальные работают, команды и таймер отвечают причиной.
test("агент без каталога: «закрыт», команды — с причиной, остальных не задевает", () => withWorld(async (t) => {
  const problem = { key: "registry.agent.bad_project", params: { name: "bad", project: JSON.stringify("../x") } };
  t.fleet.push({ ...t.agent("claude", "bad"), stateDir: null, problem });
  const service = t.make();
  assert.deepEqual(await t.settle(service), { "codex:cx": "closed", "claude:chat": "closed", "secretary:sec": "starting", "claude:bad": "closed" });
  const reason = panelTranslator(t.env)(problem.key, problem.params);
  for (const action of ["start", "restart", "stop"]) {
    const result = await t.command(service, action, "claude:bad");
    assert.deepEqual([result.ok, result.message], [false, reason], action);
  }
  assert.equal((await t.command(service, "start", "codex:cx")).ok, true, "остальные работают");
  assert.equal((await t.command(service, "stop-all")).ok, true, "общая остановка его не ждёт");
  assert.ok(!t.started.includes("claude:bad"));
  const row = readFleetStatus(t.env).agents.find((a) => a.key === "claude:bad");
  assert.equal(row.state, "closed");
}));

// Агента запустили мимо панели: процесса по файлам не видно, а замок экземпляра занят.
test("запущенный вручную: не «закрыт», «остановить всех» его не прячет, второй не поднимается", () => withWorld(async (t) => {
  const tr = panelTranslator(t.env);
  let heldDir = t.fleet[0].stateDir;
  t.processes.agentLocked = async (stateDir) => stateDir === heldDir;
  const service = t.make();
  assert.equal((await t.settle(service))["codex:cx"], "closed", "миг подъёма или уборки — ещё не «вручную»");
  const early = await t.command(service, "stop-all");
  assert.equal(early.ok, false, "замок занят сейчас — «остановлены все» было бы неправдой");
  t.time += CONFIRM_MS;
  assert.equal((await t.settle(service))["codex:cx"], "manual");
  const reason = tr("registry.service.locked_elsewhere", { name: "codex:cx" });
  for (const action of ["start", "stop"]) {
    const answer = await t.command(service, action, "codex:cx");
    assert.deepEqual([answer.ok, answer.message], [false, reason], action);
  }
  const all = await t.command(service, "stop-all");
  assert.ok(!all.ok && all.message.includes(reason), all.message);
  assert.equal(CONFIRM_MS, LOCK_WAIT_MS, "срок — тот же, что у ожидания замка");
  assert.ok(!t.started.includes("codex:cx"));
  heldDir = "";
  t.time += 10_000;
  await t.settle(service);
  t.time += 10_000;
  assert.equal((await t.settle(service))["codex:cx"], "closed", "замок отпустили, а решение владельца — «остановить»");
}));

test("«В резерв» — только секретарю: живой гасится, упавший только отмечается; служба его не поднимает, «Запустить» возвращает", () => withWorld(async (t) => {
  const tr = panelTranslator(t.env);
  const sec = t.fleet[2];
  const marker = join(sec.stateDir, "operator-stop.json");
  const service = t.make();
  assert.equal((await t.settle(service))["secretary:sec"], "starting", "секретарь поднимается сам");
  const done = await t.command(service, "reserve", "secretary:sec");
  assert.deepEqual([done.ok, done.message], [true, tr("ps.action.reserve_done", { name: "secretary:sec" })]);
  assert.equal(service.pidOf(sec), 0, "живой погашен");
  assert.ok(existsSync(marker), "решение — та же отметка, что у «Остановить»");
  t.started.length = 0;
  for (let i = 0; i < 3; i++) { t.time += 20 * 60_000; assert.equal((await t.settle(service))["secretary:sec"], "reserve"); }
  assert.deepEqual(t.started, [], "резерв — не падение: правила перезапуска его не поднимают");
  const again = await t.command(service, "reserve", "secretary:sec");
  assert.deepEqual([again.ok, again.message], [false, tr("ps.action.reserve_already", { name: "secretary:sec" })]);
  const claude = await t.command(service, "reserve", "claude:chat");
  assert.deepEqual([claude.ok, claude.message], [false, tr("ps.action.reserve_secretary_only")]);
  assert.equal((await t.command(service, "start", "secretary:sec")).ok, true, "«Вернуть из резерва» — это «Запустить»");
  assert.ok(!existsSync(marker), "запуск снимает отметку");
  // Упавший секретарь: в резерв без подъёма — отметка есть, процесса не было и нет.
  t.alive.clear();
  assert.equal((await t.settle(service))["secretary:sec"], "crashed");
  t.started.length = 0;
  assert.equal((await t.command(service, "reserve", "secretary:sec")).ok, true);
  assert.ok(existsSync(marker));
  t.time += 20 * 60_000;
  assert.equal((await t.settle(service))["secretary:sec"], "reserve");
  assert.deepEqual(t.started, [], "упавшего в резерве не поднимают");
}));

test("последнее сообщение секретаря — по его переписке, а не по запуску службы", () => withWorld(async (t) => {
  const sec = t.fleet[2];
  assert.equal(secretaryLastActivity(sec.stateDir), null, "переписки нет — нет и времени");
  writeFileSync(join(sec.stateDir, "bridge.pid"), "1");
  mkdirSync(join(sec.stateDir, "conversations"));
  const chat = join(sec.stateDir, "conversations", "42.json");
  writeFileSync(chat, "{}");
  const at = new Date("2026-11-29T08:00:00Z");
  utimesSync(chat, at, at);
  writeFileSync(join(sec.stateDir, "operator-dialogue.json"), "{}");
  const older = new Date("2026-11-28T08:00:00Z");
  utimesSync(join(sec.stateDir, "operator-dialogue.json"), older, older);
  assert.equal(secretaryLastActivity(sec.stateDir), at.toISOString(), "самая свежая запись; bridge.pid не в счёт");
  writeFileSync(join(sec.stateDir, "operator-stop.json"), "{}");
  const rows = t.make().supervise();
  const row = rows.find((r) => r.agent.key === "secretary:sec");
  assert.deepEqual([row.state, row.lastActivity], ["reserve", at.toISOString()], "и у секретаря в резерве");
}));

test("служба перезапущена — агенты те же, второй копии нет; машина перезагружена — со сном спят, без сна поднимаются те же", () => withWorld(async (t) => {
  const first = t.make();
  await t.settle(first);
  await t.command(first, "start", "codex:cx");
  await t.command(first, "stop", "secretary:sec");
  await first.finish();
  assert.ok(first.pidOf(t.fleet[0]) > 0, "остановка службы агентов не трогает");
  t.started.length = 0;
  const second = t.make();
  assert.equal((await t.settle(second))["codex:cx"], "starting");
  assert.deepEqual(t.started, [], "копий нет");
  t.alive.clear();
  // Номер после перезагрузки достался чужому процессу — он не наш и сигнала не получит.
  const reused = t.nextPid - 1;
  for (let pid = 5000; pid <= reused; pid++) t.alive.set(pid, { stamp: "чужой", commandLine: "node /x/launch-codex.mjs cx" });
  t.signals.length = 0;
  const quiet = { probe: async () => 0, token: () => "x" };
  const third = t.make(quiet);
  const afterBoot = await t.settle(third);
  assert.equal(afterBoot["secretary:sec"], "reserve", "остановленный владельцем — в резерве и не поднимается");
  assert.equal(afterBoot["codex:cx"], "sleeping", "со сном после загрузки агент спит, а не поднимается");
  assert.deepEqual(t.started, []);
  assert.deepEqual(t.signals, []);
  assert.equal((await t.command(third, "sleep", "", "off")).ok, true);
  assert.equal((await t.settle(third))["codex:cx"], "closed", "сон выключили — спящий «закрыт», как на Windows");
  assert.deepEqual(t.started, []);
  assert.equal((await t.command(third, "start", "codex:cx")).ok, true);
  assert.deepEqual(t.started, ["codex:cx"]);
  t.alive.clear();
  t.started.length = 0;
  const fourth = t.make(quiet);
  await t.settle(fourth);
  assert.deepEqual(t.started, ["codex:cx"], "без сна поднимаются те же");
}));

test("без сна после запуска службы поднимается не больше STARTUP_LIMIT, остальных — человек", () => withWorld(async (t) => {
  t.fleet = Array.from({ length: STARTUP_LIMIT + 2 }, (_, i) => t.agent("codex", `c${i}`));
  writeFileSync(join(t.env.AGENT_CONSOLE_HOME, "service.json"), JSON.stringify({ version: 1, wanted: t.fleet.map((a) => a.key), sleeping: [], sleepEnabled: false }));
  const service = t.make();
  for (let i = 0; i < 6; i++) await t.settle(service);
  assert.equal(t.started.length, STARTUP_LIMIT);
  const saved = JSON.parse(readFileSync(join(t.env.AGENT_CONSOLE_HOME, "service.json"), "utf8"));
  assert.equal(saved.wanted.length, STARTUP_LIMIT, "лишние сняты с «держать запущенным»");
  assert.equal((await t.command(service, "start", t.fleet.at(-1).key)).ok, true, "человек поднимает сам");
}));

test("ps не ответил — агент не считается упавшим: ни второй копии, ни сигнала", () => withWorld(async (t) => {
  const service = t.make();
  await t.command(service, "start", "codex:cx");
  t.started.length = 0;
  t.signals.length = 0;
  t.psBroken = true;
  for (let i = 0; i < 5; i++) { t.time += 20 * MIN; assert.equal((await t.settle(service))["codex:cx"], "unknown"); }
  assert.equal((await t.command(service, "stop", "codex:cx")).ok, false);
  assert.equal((await t.command(service, "restart", "codex:cx")).ok, false);
  assert.deepEqual([t.started.filter((key) => key === "codex:cx"), t.signals], [[], []]);
  // При запуске опознать нельзя — процесс снимается: неуправляемых не оставляем.
  t.fleet = [t.agent("claude", "new")];
  assert.equal((await t.command(service, "start", "claude:new")).ok, false);
  assert.equal(t.signals.at(-1)[1], "SIGKILL");
}));

test("падения: подъёмы по правилам, потом «падает»; «запустить» начинает счёт заново", () => withWorld(async (t) => {
  t.fleet = [t.fleet[0]];
  const service = t.make();
  await t.command(service, "start", "codex:cx");
  t.diesAtOnce = true;
  t.alive.clear();
  t.started.length = 0;
  let state;
  for (let i = 0; i < 60 && state !== "crash-loop"; i++) { t.time += MIN; state = (await t.settle(service))["codex:cx"]; }
  assert.equal(state, "crash-loop");
  assert.equal(t.started.length, 3);
  t.time += 600 * MIN;
  assert.equal((await t.settle(service))["codex:cx"], "crash-loop");
  assert.equal(t.started.length, 4, "спустя часы — одна редкая попытка");
  assert.equal((await t.settle(service))["codex:cx"], "crash-loop");
  assert.equal(t.started.length, 4);
  t.diesAtOnce = false;
  assert.equal((await t.command(service, "start", "codex:cx")).ok, true);
  assert.equal((await t.settle(service))["codex:cx"], "starting");
}));

test("нельзя поднять — не поднимает и говорит почему", () => withWorld(async (t) => {
  t.fleet = [t.agent("claude", "shared", { unsupported: true }), t.agent("codex", "off", { enabled: false }), t.agent("codex", "cx")];
  let token = false;
  let blocked = false;
  const service = t.make({ tokenReady: () => token, blocked: () => blocked });
  for (const key of ["claude:shared", "codex:off", "codex:cx"]) assert.equal((await t.command(service, "start", key)).ok, false, key);
  assert.equal((await t.settle(service))["codex:cx"], "need-token");
  token = true;
  await t.command(service, "start", "codex:cx");
  t.alive.clear();
  blocked = true;
  t.started.length = 0;
  for (let i = 0; i < 5; i++) { t.time += 20 * MIN; assert.equal((await t.settle(service))["codex:cx"], "access-blocked"); }
  assert.deepEqual(t.started, []);
  assert.equal((await t.settle(service))["codex:off"], "disabled");
}));

test("агента Codex нечем изолировать — «НЕТ ИЗОЛЯЦИИ» без подъёмов по кругу, «запустить» объясняет", () => withWorld(async (t) => {
  t.fleet = [t.agent("codex", "cx")];
  let unisolated = true;
  const service = t.make({ unisolated: (agent) => unisolated && agent.kind === "codex" });
  const started = await t.command(service, "start", "codex:cx");
  assert.equal(started.ok, false);
  assert.match(started.message, /изолировать|isolate/);
  unisolated = false;
  assert.equal((await t.command(service, "start", "codex:cx")).ok, true);
  t.alive.clear();
  unisolated = true;
  t.started.length = 0;
  for (let i = 0; i < 5; i++) { t.time += 20 * MIN; assert.equal((await t.settle(service))["codex:cx"], "isolation-blocked"); }
  assert.deepEqual(t.started, []);
}));

test("изоляция: решает реестр; разрешение работать без неё и агент вне реестра не блокируют", () => withWorld((t) => {
  writeFileSync(join(t.env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1, projects: [{ id: "p", name: "P", workDir: join(t.root, "w") }],
    agents: [{ id: "cx", engine: "codex", project: "p", purpose: "Т" }, { id: "free", engine: "codex", project: "p", purpose: "Т", allowNoIsolation: true }],
  }));
  const bad = () => ({ problems: ["нечем"] });
  assert.equal(isolationBlocked(t.agent("codex", "cx"), { env: t.env, plan: bad }), true);
  assert.equal(isolationBlocked(t.agent("codex", "cx"), { env: t.env, plan: () => ({ problems: [] }) }), false);
  assert.equal(isolationBlocked(t.agent("codex", "free"), { env: t.env, plan: bad }), false, "разрешено без изоляции");
  assert.equal(isolationBlocked(t.agent("codex", "old"), { env: t.env, plan: bad }), false, "вне реестра");
  assert.equal(isolationBlocked(t.agent("claude", "cx"), { env: t.env, plan: bad }), false, "только Codex");
}));

test("строка уведомлений: попытка будильника общего режима — со временем, гаснет через срок; старая при старте службы — нет", () => withWorld(async (t) => {
  t.fleet = [t.agent("claude", "sh", { shared: true })];
  let wake = { attempt: 1, max: 3, at: new Date(t.time - NOTICE_MS - 1000).toISOString() };
  const service = t.make({ activity: () => ({ state: "api-stall", chats: null, lastActivity: null, wake }) });
  const notice = async () => { t.time += 10_000; await Promise.all(service.tick()); return readFleetStatus(t.env, { now: t.time, isAlive: () => true }).notice; };
  assert.equal((await t.command(service, "start", "claude:sh")).ok, true);
  assert.equal(await notice(), null, "давняя попытка до старта службы — не новость");
  wake = { attempt: 2, max: 3, at: new Date(t.time).toISOString() };
  const text = panelTranslator(t.env)("ps.notice.wake.sent", { bot: "sh", attempt: 2, max: 3 });
  const shown = await notice();
  assert.match(shown, /^\d\d:\d\d /, "со временем");
  assert.ok(shown.endsWith(` ${text}`), shown);
  t.time += NOTICE_MS + 1000;
  assert.equal(await notice(), null, "погасла");
}));

test("уведомления о падениях: подъём, ожил (когда упал и когда поднят), сдался; подъём после запуска службы — тихо", () => withWorld(async (t) => {
  t.fleet = [t.agent("secretary", "sec")];
  const service = t.make();
  const t9 = panelTranslator(t.env);
  const seen = [];
  const pass = async (ms) => {
    t.time += ms;
    await t.settle(service);
    t.time += 10_000;
    await Promise.all(service.tick());
    const n = readFleetStatus(t.env, { now: t.time, isAlive: () => true }).notice;
    if (n && seen.at(-1) !== n) seen.push(n);
  };
  await pass(0);
  assert.deepEqual(seen, [], "первый подъём после запуска службы — не новость");
  t.alive.clear();
  await pass(10_000);
  await pass(6 * MIN); // подъём после запуска службы тоже в счёте: следующая выдержка — 5 минут
  await pass(10_000);
  // «Поднимаю» сразу сменяется «поднят» — в строке остаётся последнее.
  assert.ok(seen.some((n) => /sec/.test(n) && n.includes(t9("registry.service.notice.recovered", { name: "sec", down: "§", up: "§" }).split("§")[0])), JSON.stringify(seen));
  t.failStart = true;
  for (let i = 0; i < 8; i++) { t.alive.clear(); await pass(16 * MIN); }
  assert.ok(seen.at(-1).endsWith(t9("registry.service.notice.gave_up", { name: "sec", count: 3 })), JSON.stringify(seen));
}));

test("самопроверка изоляции моста Codex не прошла — «НЕТ ИЗОЛЯЦИИ» без подъёмов; «запустить» пробует снова", () => withWorld(async (t) => {
  t.fleet = [t.agent("codex", "cx")];
  let failed = true;
  const service = t.make({ selfCheckFailed: () => failed });
  assert.equal((await t.command(service, "start", "codex:cx")).ok, true, "человек может попробовать снова");
  t.alive.clear();
  t.started.length = 0;
  for (let i = 0; i < 4; i++) { t.time += 20 * MIN; assert.equal((await t.settle(service))["codex:cx"], "isolation-blocked"); }
  assert.deepEqual(t.started, []);
  failed = false;
  for (let i = 0; i < 3; i++) { t.time += 20 * MIN; await t.settle(service); }
  assert.deepEqual(t.started, ["codex:cx"]);
}));

test("журналы, которые держит вывод службы и агентов: больше 1 МБ — копия в .1, сам обрезан", () => withWorld((t) => {
  const log = (message) => assert.fail(message);
  trimLogs(t.env, { log }); // журналов ещё нет — нечего делать
  const secretary = join(t.env.AGENT_CONSOLE_SECRETARY_HOME, "sec");
  mkdirSync(secretary, { recursive: true });
  writeFileSync(join(secretary, "secretary.json"), "{}");
  const big = "y".repeat(1024 * 1024 + 1);
  const files = [join(t.env.AGENT_CONSOLE_HOME, "service.log"), join(secretary, "bridge.log")];
  for (const file of files) writeFileSync(file, big);
  writeFileSync(join(secretary, "launch.log"), "мало");
  trimLogs(t.env, { log });
  for (const file of files) assert.deepEqual([readFileSync(file, "utf8"), readFileSync(`${file}.1`, "utf8") === big], ["", true], file);
  assert.equal(readFileSync(join(secretary, "launch.log"), "utf8"), "мало");
  assert.ok(!existsSync(join(secretary, "launch.log.1")));
}));

test("память агента общего режима — вместе с деревом консоли", () => withWorld(async (t) => {
  t.fleet = [t.agent("claude", "sh", { shared: true })];
  const service = t.make({
    activity: () => ({ state: "idle", chats: null, lastActivity: null, consolePid: 900 }),
    memory: (pids) => new Map(pids.map((pid) => [pid, pid === 900 ? 600 : 50])),
  });
  await t.command(service, "start", "claude:sh");
  t.time += 10_000;
  await Promise.all(service.tick());
  const [row] = readFleetStatus(t.env, { now: t.time, isAlive: () => true }).agents;
  assert.equal(row.memoryMb, 650);
  // Корни дерева для живой памяти веба (console-core/agent-memory.mjs): лаунчер и консоль tmux.
  assert.equal(row.rootPids.length, 2);
  assert.ok(row.rootPids.includes(900) && row.rootPids.includes(row.pid), JSON.stringify(row.rootPids));
}));

test("копия, запущенная вручную мимо службы, берётся под присмотр: не «упал», не второй подъём, останавливается", () => withWorld(async (t) => {
  const cx = t.agent("codex", "cx");
  t.fleet = [cx];
  writeFileSync(join(t.env.AGENT_CONSOLE_HOME, "service.json"), JSON.stringify({ version: 1, wanted: ["codex:cx"], sleeping: [], sleepEnabled: false }));
  mkdirSync(join(cx.stateDir, "state"), { recursive: true });
  writeFileSync(join(cx.stateDir, "state", "bridge.pid"), "777");
  t.alive.set(777, { stamp: "s777", commandLine: "node /x/launch-codex.mjs cx" });
  const service = t.make();
  for (let i = 0; i < 3; i++) { t.time += 20 * MIN; assert.notEqual((await t.settle(service))["codex:cx"], "crashed"); }
  assert.deepEqual(t.started, [], "второй копии нет");
  assert.ok(t.logs.some((l) => /мимо службы, pid 777/.test(l)));
  assert.equal((await t.command(service, "stop", "codex:cx")).ok, true);
  assert.deepEqual(t.signals[0], [777, "SIGTERM"]);
}));

test("усыновляется только точная командная строка: лаунчер другого секретаря с кириллическим путём — нет", () => withWorld(async (t) => {
  const a = { ...t.agent("secretary", "a"), arg: "/home/мой/sec/a" };
  t.fleet = [a];
  writeFileSync(join(a.stateDir, "bridge.pid"), "779");
  t.alive.set(779, { stamp: "s779", commandLine: `node ${a.script} /home/мой/sec/b` });
  const service = t.make();
  assert.equal(service.pidOf(a), 0);
}));

test("чужой процесс под номером из файла агента не усыновляется", () => withWorld(async (t) => {
  const cx = t.agent("codex", "cx");
  t.fleet = [cx];
  mkdirSync(join(cx.stateDir, "state"), { recursive: true });
  writeFileSync(join(cx.stateDir, "state", "bridge.pid"), "778");
  t.alive.set(778, { stamp: "s778", commandLine: "node /x/launch-codex.mjs другой" });
  const service = t.make();
  assert.equal((await t.settle(service))["codex:cx"], "closed");
  assert.equal(service.pidOf(cx), 0);
}));

test("долговечное расписание: спящего общего режима служба поднимает к сроку и набирает задание в консоль; запуск отмечен на диске", () => withWorld(async (t) => {
  const shared = t.agent("claude", "sh", { shared: true });
  t.fleet = [shared];
  const file = join(t.root, "transcript.jsonl");
  const typed = [];
  const service = t.make({
    activity: () => ({ state: "idle", chats: null, lastActivity: null }),
    typeInto: (name, text) => typed.push([name, text]), transcriptOf: () => file, scheduleTimeZone: "UTC",
  });
  await t.command(service, "start", "claude:sh");
  await t.command(service, "stop", "claude:sh");
  assert.equal((await t.settle(service))["claude:sh"], "sleeping");
  t.started.length = 0;
  // Задание завела прошлая сессия два часа назад; запись — та же, что пишет Claude Code.
  const at = (ms) => new Date(t.time - ms).toISOString();
  writeFileSync(file, [
    JSON.stringify({ type: "assistant", timestamp: at(2 * 3600_000), message: { content: [{ type: "tool_use", id: "toolu_S1", name: "CronCreate", input: { cron: "7 * * * *", prompt: "Сводка очереди", recurring: true } }] } }),
    JSON.stringify({ type: "user", timestamp: at(2 * 3600_000 - 1000), message: { content: [{ type: "tool_result", tool_use_id: "toolu_S1", content: "Scheduled recurring task 5e5e5e5e (7 * * * *)." }] } }),
  ].join("\n") + "\n");

  t.time += 61_000;
  await Promise.all(service.tick());
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(t.started, ["claude:sh"], "спящий поднят к сроку");
  assert.deepEqual(typed, [], "экран claude ещё не готов");
  const pid = service.pidOf(shared);
  t.alive.get(pid).created = t.time;

  t.time += 61_000;
  await Promise.all(service.tick());
  assert.deepEqual(typed, [["agent-sh", "Сводка очереди"]]);
  const store = JSON.parse(readFileSync(join(shared.stateDir, "panel-schedule.json"), "utf8"));
  assert.ok(store.jobs[0].LastRunAt, "отметка о запуске — в том же файле, что у панели Windows");
  assert.ok(store.scanOffset > 0);

  t.time += 61_000;
  await Promise.all(service.tick());
  assert.equal(typed.length, 1, "второй раз то же срабатывание не шлётся");
}));

test("недоставленное событие таймера — вводом в консоль общего режима, только простаивающему", () => withWorld(async (t) => {
  t.fleet = [t.agent("claude", "sh", { shared: true }), t.agent("claude", "chat")];
  let state = "working";
  const typed = [];
  const delivered = [];
  const stale = [{ agent: "sh", eventIds: ["e1"], prompt: "[Таймер панели агентов] Почта" }, { agent: "chat", eventIds: ["e2"], prompt: "x" }];
  const service = t.make({
    activity: () => ({ state, chats: null, lastActivity: null }),
    typeInto: (name, text) => typed.push([name, text]),
    timers: { ...t.timers, stale: () => stale, delivered: (id, ids) => delivered.push([id, ids]), claim: () => true, typed: () => {}, release: () => {} },
  });
  await t.command(service, "start", "claude:sh");
  await t.command(service, "start", "claude:chat");
  assert.deepEqual(typed, [], "занят — не вводим");
  // Разбужен этим же таймером: экран claude ещё встаёт — набранное в него пропало бы, а
  // событие уже считалось бы доставленным.
  t.alive.get(service.pidOf(t.fleet[0])).created = t.time;
  state = "idle";
  t.time += 10_000;
  await Promise.all(service.tick());
  assert.deepEqual([typed, delivered], [[], []], "только что поднятому — не вводим и не отмечаем");
  t.time += CONSOLE_READY_MS;
  await Promise.all(service.tick());
  assert.deepEqual(typed, [["agent-sh", "[Таймер панели агентов] Почта"]], "по чатам — у роутера своя доставка");
  assert.deepEqual(delivered, [["sh", ["e1"]]]);
}));

test("снимок: режим секретаря вместо модели, проект по папке знаний; «СБОЙ API» со счётом попыток", () => withWorld(async (t) => {
  mkdirSync(join(t.root, "work", "kb"), { recursive: true });
  writeFileSync(join(t.env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({ version: 1, projects: [{ id: "p", workDir: join(t.root, "work") }], agents: [] }));
  writeFileSync(join(t.root, "secretary", "sec", "secretary.json"), JSON.stringify({ draftMode: false, knowledgeDir: join(t.root, "work", "kb") }));
  const [sec] = listFleet({ env: t.env, consoles: () => true });
  assert.equal(sec.autoReply, true);
  assert.equal(sec.project, "p");
  t.fleet = [sec, t.agent("claude", "sh", { shared: true })];
  const service = t.make({ activity: (agent) => (agent.kind === "claude" ? { state: "api-stall", chats: null, lastActivity: null, wake: { attempt: 2, max: 3, at: new Date(t.time).toISOString() } } : { state: "online", chats: null, lastActivity: null }) });
  await t.command(service, "start", "claude:sh");
  t.time += 10_000;
  await Promise.all(service.tick());
  const rows = readFleetStatus(t.env, { now: t.time, isAlive: () => true }).agents;
  const t9 = panelTranslator(t.env);
  assert.equal(rows.find((r) => r.kind === "secretary").model, t9("ps.secretary.mode.auto"));
  assert.equal(rows.find((r) => r.key === "claude:sh").label, `${t9("state.api-stall.label")} 2/3`);
}));

test("кнопка «разбудить»: только живому Claude в общем режиме — просьба лаунчеру", () => withWorld(async (t) => {
  t.fleet = [t.agent("claude", "sh", { shared: true }), t.agent("claude", "chat"), t.agent("codex", "cx")];
  const service = t.make();
  const request = join(t.fleet[0].stateDir, "shared", "wake.request");
  assert.equal((await t.command(service, "wake", "claude:sh")).ok, false, "не запущен");
  assert.equal(existsSync(request), false);
  await t.command(service, "start", "claude:sh");
  const sent = await t.command(service, "wake", "claude:sh");
  assert.equal(sent.ok, true);
  assert.ok(existsSync(request));
  assert.equal((await t.command(service, "wake", "claude:chat")).ok, false, "по чатам будить нечего");
  assert.equal((await t.command(service, "wake", "codex:cx")).ok, false, "только Claude");
}));

test("«разбудить» запущенного вручную — отказ с причиной, просьбы нет", () => withWorld(async (t) => {
  t.fleet = [t.agent("claude", "sh", { shared: true })];
  t.processes.agentLocked = async () => true;
  const service = t.make();
  await t.settle(service);
  t.time += CONFIRM_MS;
  assert.equal((await t.settle(service))["claude:sh"], "manual");
  const answer = await t.command(service, "wake", "claude:sh");
  assert.deepEqual([answer.ok, answer.message], [false, panelTranslator(t.env)("ps.action.wake_manual", { name: "claude:sh" })]);
  assert.equal(existsSync(join(t.fleet[0].stateDir, "shared", "wake.request")), false);
}));

test("после загрузки агенты поднимаются порциями, попытка сверх порции не тратится", () => withWorld(async (t) => {
  t.fleet = Array.from({ length: START_BURST * 2 + 1 }, (_, i) => t.agent("secretary", `s${i}`));
  const service = t.make();
  await t.settle(service);
  assert.equal(t.started.length, START_BURST);
  await t.settle(service);
  assert.equal(t.started.length, START_BURST * 2);
  await t.settle(service);
  assert.equal(t.started.length, START_BURST * 2 + 1);
  assert.equal(new Set(t.started).size, t.started.length, "каждый один раз");
}));

test("остановка: мягко, потом вся группа; решение сохранено до остановки; сбой одного других не касается", () => withWorld(async (t) => {
  const service = t.make();
  await t.command(service, "start", "codex:cx");
  const pid = service.pidOf(t.fleet[0]);
  t.stubborn.add(pid);
  const signal = t.processes.signal;
  t.processes.signal = (...args) => {
    assert.deepEqual(JSON.parse(readFileSync(join(t.env.AGENT_CONSOLE_HOME, "service.json"), "utf8")).sleeping, ["codex:cx"]);
    signal(...args);
  };
  assert.equal((await t.command(service, "stop", "codex:cx")).ok, true);
  assert.deepEqual(t.signals.filter(([p]) => Math.abs(p) === pid), [[pid, "SIGTERM"], [-pid, "SIGKILL"]]);
  t.processes.signal = signal;
  await t.command(service, "start", "codex:cx");
  await t.command(service, "start", "claude:chat");
  const bad = service.pidOf(t.fleet[0]);
  t.processes.signal = (p, s) => { if (Math.abs(p) === bad) throw new Error("нет прав"); signal(p, s); };
  const result = await t.command(service, "stop-all");
  assert.equal(result.ok, false);
  assert.match(result.message, /codex:cx/);
  assert.equal(service.pidOf(t.fleet[1]), 0, "остальные остановлены");
}));

test("подъём, ждавший очереди, отменяется остановкой", () => withWorld(async (t) => {
  t.fleet = [t.agent("secretary", "sec")];
  const service = t.make();
  let release;
  const slow = t.processes.start;
  t.processes.start = async (a) => { await new Promise((done) => { release = done; }); return slow(a); };
  service.supervise();
  await new Promise((done) => setTimeout(done, 10));
  const id = enqueueCommand(t.env, { action: "stop", target: "secretary:sec" }, { now: new Date(t.time) });
  const stopping = Promise.all(service.tick());
  release();
  await stopping;
  assert.equal(readCommandResult(t.env, id).ok, true);
  assert.equal(service.pidOf(t.fleet[0]), 0);
  assert.equal((await t.settle(service))["secretary:sec"], "reserve");
}));

test("команды: старые, испорченные и чужие не исполняются, каждая — один раз", () => withWorld(async (t) => {
  const service = t.make();
  const old = enqueueCommand(t.env, { action: "start", target: "codex:cx" }, { now: new Date(t.time - 10 * MIN) });
  const put = (name, body) => writeFileSync(join(commandsDir(t.env), name), body);
  put("brokenjson.json", "{");
  put("nodatecmd.json", JSON.stringify({ action: "start", target: "codex:cx" }));
  put("badaction1.json", JSON.stringify({ action: "format", issuedAt: new Date(t.time).toISOString() }));
  put("../x.json".replace("../", ""), "{}");
  put("half-written.tmp", "{}");
  await Promise.all(service.tick());
  for (const id of [old, "brokenjson", "nodatecmd", "badaction1"]) assert.equal(readCommandResult(t.env, id)?.ok, false, id);
  assert.deepEqual(t.started.filter((key) => key === "codex:cx"), []);
  assert.deepEqual(readdirSync(commandsDir(t.env)).sort(), ["half-written.tmp", "x.json"], "чужие файлы не тронуты");
  assert.equal(service.tick().length, 0);
  // liver начинает настоящий отдельный процесс: весь его путь — в tests/test-liver-job.mjs.
  for (const action of PANEL_ACTIONS.filter((a) => !["quit", "liver"].includes(a.id))) {
    const value = action.scope === "chat" ? "dm-1" : action.id === "model" ? "claude-opus-5-5" : "";
    const result = await t.command(service, action.id, action.scope === "agent" ? "codex:cx" : action.scope === "chat" ? "claude:chat" : "", value);
    assert.ok(result && result.message && !/^registry\./.test(result.message), `${action.id}: понятный ответ`);
  }
  assert.equal((await t.command(service, "start", "codex:нет")).ok, false);
  assert.equal((await t.command(service, "quit")).ok, true);
  assert.equal(service.quitting, true);
}));

test("команда чату — файлом роутеру и только в существующий чат", () => withWorld(async (t) => {
  const service = t.make();
  assert.equal((await t.command(service, "chat-stop", "claude:chat", "dm-7")).ok, false);
  const chat = join(t.root, "claude", "chat", "chats", "dm-7");
  mkdirSync(chat, { recursive: true });
  assert.equal((await t.command(service, "chat-reset-context", "claude:chat", "dm-7")).ok, true);
  const [file] = readdirSync(join(chat, "control"));
  assert.equal(JSON.parse(readFileSync(join(chat, "control", file), "utf8")).action, "reset-context");
}));

test("снимок читает веб-панель; сбой одного агента других не прячет; испорченный service.json — не пустой", () => withWorld(async (t) => {
  t.fleet.push(t.agent("codex", "bad"));
  const service = t.make({ tokenReady: (a) => { if (a.name === "bad") throw new Error("сбой"); return true; } });
  service.tick();
  const read = () => readFleetStatus(t.env, { now: t.time, isAlive: () => true });
  assert.equal(read().running, true);
  assert.deepEqual(read().agents.map((a) => [a.key, a.state]), [["codex:cx", "closed"], ["claude:chat", "closed"], ["secretary:sec", "starting"], ["codex:bad", "unknown"]]);
  assert.equal(read().agents[0].label, panelTranslator(t.env)("state.closed.label"));
  const { since } = read().agents[0];
  t.time += 6000;
  service.tick();
  assert.equal(read().agents[0].since, since, "время состояния не сбивается");
  writeFileSync(join(t.env.AGENT_CONSOLE_HOME, "service.json"), "{broken");
  assert.throws(() => service.supervise());
  assert.equal((await t.command(t.make({ fleet: () => [] }), "refresh").catch(() => ({ ok: false }))).ok, false);
}));

test("список: агенты реестра и секретари; активность — только от своего живого процесса", () => withWorld((t) => {
  mkdirSync(join(t.root, "work"));
  writeFileSync(join(t.env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({ version: 1, projects: [{ id: "p", workDir: join(t.root, "work") }], agents: [
    { id: "cx", engine: "codex", project: "p" }, { id: "chat", project: "p", chatRouting: { mode: "per-chat" } }, { id: "shared", project: "p" },
  ] }));
  mkdirSync(join(t.root, "secretary", "пусто"));
  writeFileSync(join(t.root, "secretary", "sec", "secretary.json"), "{}");
  const fleet = listFleet({ env: t.env, consoles: () => true });
  assert.deepEqual(fleet.map((a) => [a.key, a.shared, a.unsupported]), [["codex:cx", false, false], ["claude:chat", false, false], ["claude:shared", true, false], ["secretary:sec", false, false]]);
  assert.match(fleet[2].script, /launch-claude-shared\.mjs$/);
  assert.deepEqual(fleet[2].checks.map((c) => c.kind), ["claude"], "профилей чатов в общем режиме нет");
  assert.deepEqual(listFleet({ env: t.env, consoles: () => false }).map((a) => a.unsupported), [false, false, true, false], "без tmux общий режим не запускается");
  for (const agent of fleet) assert.ok(existsSync(agent.script), agent.script);
  assert.deepEqual(fleet[1].checks.map((c) => c.kind), ["claude", "claude-chats"]);
  for (const state of ["unapproved", "tampered", "error"]) assert.equal(accessBlocked(fleet[1], { status: (kind) => ({ state: kind === "claude-chats" ? state : "approved" }) }), true);
  assert.equal(accessBlocked(fleet[1], { status: () => ({ state: "drift" }) }), false, "расширенный список лаунчер вернёт сам");
  const stores = [];
  for (let i = 0; i < 2; i++) accessBlocked(fleet[1], { status: (_kind, _id, { store }) => { stores.push(store); return { state: "approved" }; } });
  assert.ok(stores[0] && stores[0] === stores[1] && stores[2] === stores[3] && stores[1] !== stores[2], "одобрения читаются один раз на агента и заново при следующем вопросе");

  const [cx, chat, , sec] = fleet;
  const put = (agent, name, body) => { mkdirSync(join(agent.stateDir, name, ".."), { recursive: true }); writeFileSync(join(agent.stateDir, name), body); };
  for (const agent of [cx, chat, sec]) assert.equal(activityOf(agent, 7).state, "starting");
  put(cx, "state/bridge.pid", "7");
  assert.equal(activityOf(cx, 7).state, "idle");
  assert.equal(activityOf(cx, 8).state, "starting", "файл прошлого запуска");
  put(cx, "state/state.json", JSON.stringify({ activeTurnId: "t" }));
  assert.equal(activityOf(cx, 7).state, "working");
  put(sec, "bridge.pid", "7");
  assert.equal(activityOf(sec, 7).state, "online");
  const now = Date.now();
  const router = (chats, at = now, pid = 7) => put(chat, "router/status.json", JSON.stringify({ pid, updatedAt: new Date(at).toISOString(), chats }));
  router([{ state: "idle" }, { state: "queued" }]);
  assert.equal(activityOf(chat, 7, { now }).state, "queued", "ждёт сообщение — не простаивает");
  router([{ state: "idle" }, { state: "working" }, { state: "permission-wait" }]);
  assert.equal(activityOf(chat, 7, { now }).state, "permission-wait", "важнее то, что ждёт человека");
  router([], now - 60_000);
  assert.equal(activityOf(chat, 7, { now }).state, "starting");
  router([], now, 8);
  assert.equal(activityOf(chat, 7, { now }).state, "starting");

  const shared = fleet[2];
  const status = (state, at = now, pid = 7) => put(shared, "shared/status.json", JSON.stringify({ pid, updatedAt: new Date(at).toISOString(), state, lastActivity: "2026-12-01T00:00:00.000Z" }));
  assert.equal(activityOf(shared, 7, { now }).state, "starting");
  status("api-stall");
  assert.deepEqual(activityOf(shared, 7, { now }), { state: "api-stall", channel: null, chats: null, lastActivity: "2026-12-01T00:00:00.000Z", wake: null, consolePid: null, helpers: false, limit: null });
  status("idle", now - 60_000);
  assert.equal(activityOf(shared, 7, { now }).state, "starting", "лаунчер не обновляет — не верим");
  status("idle", now, 8);
  assert.equal(activityOf(shared, 7, { now }).state, "starting", "файл чужого лаунчера");
}));

const posix = { skip: process.platform === "win32" && "только Linux и macOS", timeout: 60_000 };

test("таймер с offline=start поднимает агента, а сбой запуска виден в таймере", () => withWorld(async (t) => {
  writeFileSync(join(t.env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1, projects: [{ id: "p", name: "P", workDir: join(t.root, "w") }],
    agents: [{ id: "chat", engine: "claude", project: "p", purpose: "Т" }],
  }));
  const operator = { env: t.env, caller: { kind: "operator" } };
  const timer = addTimer({ agent: "chat", schedule: { kind: "interval", everyMinutes: 60 }, prompt: "Задание", whenOffline: "start" }, operator);
  const last = () => loadTimers(t.env).timers.find((x) => x.id === timer.id).lastResult;
  const fire = () => { for (const e of readInbox("chat", t.env)) rmSync(e.path); fireNow(timer.id, operator); assert.equal(listStartRequests(t.env).length, 1); };
  const sync = async (service) => {
    service.syncTimers();
    service.syncTimers(); // вторая сверка, пока идёт первый подъём
    await new Promise((done) => setTimeout(done, 50));
  };
  const reset = () => { t.alive.clear(); t.started.length = 0; };

  let service = t.make();
  fire();
  await sync(service);
  assert.deepEqual(t.started, ["claude:chat"], "поднят один раз");
  assert.deepEqual(listStartRequests(t.env), [], "просьба снята");
  assert.equal(readInbox("chat", t.env).length, 1, "задание ждёт роутер");
  assert.ok(t.daemons >= 1, "планировщик проверен");

  // Уже работает — второй копии нет.
  fire();
  await sync(service);
  assert.deepEqual([t.started.length, listStartRequests(t.env).length], [1, 0]);

  // Упавшего поднимают правила, а не таймер.
  reset();
  fire();
  await sync(service);
  assert.deepEqual([t.started, listStartRequests(t.env)], [[], []]);
  assert.equal(readInbox("chat", t.env).length, 1);

  // Остановлен владельцем (спит), но запускать нельзя: доступ, сбой запуска. Причина — в таймере.
  for (const [extra, failStart, reason] of [[{ blocked: () => true }, false, /не одобрен|not approved/], [{}, true, /не запускается/]]) {
    reset();
    service = t.make(extra);
    await t.command(service, "stop", "claude:chat");
    assert.ok(JSON.parse(readFileSync(join(t.env.AGENT_CONSOLE_HOME, "service.json"), "utf8")).sleeping.includes("claude:chat"));
    t.failStart = failStart;
    fire();
    await sync(service);
    t.failStart = false;
    assert.equal(last().status, "failed");
    assert.match(last().detail, reason);
    assert.deepEqual([listStartRequests(t.env), readInbox("chat", t.env)], [[], []]);
  }

  // Задания уже нет — поднимать не для чего.
  service = t.make();
  await t.command(service, "stop", "claude:chat");
  reset();
  fire();
  for (const e of readInbox("chat", t.env)) rmSync(e.path);
  await sync(service);
  assert.deepEqual([t.started, listStartRequests(t.env)], [[], []]);

  // Служба останавливается — просьба остаётся следующей.
  fire();
  await service.finish();
  await sync(service);
  assert.deepEqual([t.started, listStartRequests(t.env).length], [[], 1]);
}));

test("смена модели: реестр, перезапуск только работающего; остановленный и спящий не запускаются", () => withWorld(async (t) => {
  const config = join(t.env.AGENT_CONSOLE_HOME, "config.json");
  mkdirSync(join(t.root, "w"));
  writeFileSync(config, JSON.stringify({
    version: 1, projects: [{ id: "p", name: "P", workDir: join(t.root, "w") }],
    agents: [{ id: "chat", engine: "claude", project: "p", purpose: "Т", defaultModel: "claude-opus-5-5" }],
  }));
  const saved = () => loadConfig(config).agents[0].defaultModel;
  const list = t.fleet;
  const service = t.make({ fleet: () => list.map((a) => (a.kind === "claude" ? { ...a, model: saved() } : a)) });

  assert.equal((await t.command(service, "model", "claude:chat", "claude-sonnet-5-5")).ok, true);
  assert.deepEqual([saved(), t.started.filter((key) => key === "claude:chat")], ["claude-sonnet-5-5", []], "остановленный не запущен");

  await t.command(service, "start", "claude:chat");
  const before = service.pidOf(list[1]);
  assert.equal((await t.command(service, "model", "claude:chat", "claude-sonnet-5-5")).ok, true);
  assert.equal(service.pidOf(list[1]), before, "та же модель — без перезапуска");
  assert.equal((await t.command(service, "model", "claude:chat", "claude-opus-5-5")).ok, true);
  assert.equal(saved(), "claude-opus-5-5");
  assert.ok(service.pidOf(list[1]) && service.pidOf(list[1]) !== before, "перезапущен");

  assert.equal((await t.command(service, "model", "codex:cx", "claude-opus-5-5")).ok, false);
  await assert.rejects(t.command(service, "model", "claude:chat", "чужая"), "неизвестная модель до службы не доходит");
  assert.equal(saved(), "claude-opus-5-5");

  const file = join(t.env.AGENT_CONSOLE_HOME, "service.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), sleeping: ["claude:chat"] }));
  t.alive.clear();
  t.started.length = 0;
  const asleep = t.make({ fleet: () => list.map((a) => (a.kind === "claude" ? { ...a, model: saved() } : a)), probe: async () => 0, token: () => "t", pending: () => false });
  assert.equal((await t.command(asleep, "model", "claude:chat", "claude-sonnet-5-5")).ok, true);
  assert.deepEqual([saved(), t.started.filter((key) => key === "claude:chat")], ["claude-sonnet-5-5", []], "спящий не разбужен");
}));

test("память агента — с потомками; сбой ps снимок не ломает", () => withWorld(async (t) => {
  const ps = "  10 1 1000\n 11 10 2048\n 12 11 24\n 20 1 5000\n 30 31 1\n 31 30 2\nмусор\n";
  assert.deepEqual([...treeMemory(ps, [10, 30, 99])], [[10, 3072], [30, 3], [99, 0]]);
  assert.deepEqual([...processMemoryMb([])], []);
  const own = processMemoryMb([process.pid]).get(process.pid);
  if (process.platform === "win32") assert.equal(own, undefined, "/bin/ps нет");
  else assert.ok(own > 5 && own < 10_000, `своя память: ${own} МБ`);

  const service = t.make({ memory: (pids) => new Map(pids.map((pid) => [pid, 77])) });
  await t.command(service, "start", "codex:cx");
  t.time += 5000;
  service.tick();
  const agents = JSON.parse(readFileSync(statusPath(t.env), "utf8")).agents;
  assert.deepEqual([agents.find((a) => a.key === "codex:cx").memoryMb, agents.find((a) => a.key === "claude:chat").memoryMb], [77, 0]);
}));

test("таймер с offline=start поднимает и выключенного агента Codex", () => withWorld(async (t) => {
  writeFileSync(join(t.env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1, projects: [{ id: "p", name: "P", workDir: join(t.root, "w") }],
    agents: [{ id: "cx", engine: "codex", project: "p", purpose: "Т" }],
  }));
  const operator = { env: t.env, caller: { kind: "operator" } };
  const timer = addTimer({ agent: "cx", schedule: { kind: "interval", everyMinutes: 60 }, prompt: "Задание", whenOffline: "start" }, operator);
  const service = t.make();
  assert.equal((await t.command(service, "stop", "codex:cx")).ok, false, "не запущенного «Остановить» не трогает");
  fireNow(timer.id, operator);
  assert.deepEqual(listStartRequests(t.env).map((r) => r.agent), ["cx"], "просьба поднять есть и у Codex");
  service.syncTimers();
  await new Promise((done) => setTimeout(done, 50));
  assert.deepEqual(t.started.filter((k) => k === "codex:cx"), ["codex:cx"], "мост поднят один раз, хотя он закрыт");
  assert.deepEqual(listStartRequests(t.env), [], "просьба снята");
  const schedule = JSON.parse(readFileSync(join(t.root, "codex", "cx", "state", "schedule.json"), "utf8"));
  assert.equal(schedule.wakeups.length, 1, "задание ждёт в расписании моста");
  // «Таймеры» из веб-панели — обработать сейчас; секретарю таймеры не положены.
  const now = await t.command(service, "timers", "codex:cx", "sync");
  assert.equal(now.ok, true, now.message);
  assert.match(now.message, /codex:cx.*1/);
  assert.equal((await t.command(service, "timers", "secretary:sec", "sync")).ok, false);
}));

test("сбой таймеров не мешает снимку и командам", () => withWorld(async (t) => {
  const broken = () => { throw new Error("таймеры сломаны"); };
  const service = t.make({ timers: { ...t.timers, ensureDaemon: broken, requests: broken } });
  assert.equal((await t.command(service, "start", "codex:cx")).ok, true);
  assert.ok(existsSync(statusPath(t.env)));
  assert.ok(t.logs.some((line) => line.includes("таймеры сломаны")));
}));

test("настоящие процессы: запуск, опознание новой службой, мягкая и принудительная остановка", posix, () => withWorld(async (t) => {
  const script = join(t.root, "launch-папка.mjs");
  const ascii = join(t.root, "launch-test.mjs");
  for (const file of [script, ascii]) writeFileSync(file, `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
    if (process.argv[2] === "stubborn") { process.on("SIGTERM", () => {}); const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true }); writeFileSync(${JSON.stringify(join(t.root, "child"))}, String(c.pid)); }
    console.log("token=" + (process.env.TELEGRAM_BOT_TOKEN ?? "нет")); setInterval(() => {}, 1000);`);
  t.fleet = [t.agent("codex", "soft", { script: ascii, arg: "soft" }), t.agent("codex", "stubborn", { script: ascii, arg: "stubborn" })];
  const make = () => createService({ env: { ...process.env, ...t.env, TELEGRAM_BOT_TOKEN: "чужой" }, fleet: () => t.fleet, tokenReady: () => true, blocked: () => false, log: () => {}, stopMs: 1500 });
  const run = async (service, action, target) => { const id = enqueueCommand(t.env, { action, target }); await Promise.all(service.tick()); return readCommandResult(t.env, id); };
  const gone = async (pid) => { for (let i = 0; i < 100; i++) { try { process.kill(pid, 0); } catch { return true; } await new Promise((done) => setTimeout(done, 50)); } return false; };
  const first = make();
  const pids = [];
  try {
    for (const agent of t.fleet) {
      const result = await run(first, "start", agent.key);
      assert.equal(result.ok, true, result.message);
      pids.push(first.pidOf(agent));
      assert.ok(pids.at(-1) > 0);
    }
    while (!existsSync(join(t.root, "child"))) await new Promise((done) => setTimeout(done, 50));
    const grandchild = Number(readFileSync(join(t.root, "child"), "utf8"));
    await first.finish();
    const second = make();
    assert.deepEqual(t.fleet.map((agent) => second.pidOf(agent)), pids, "новая служба узнала те же процессы");
    for (const agent of t.fleet) assert.equal((await run(second, "stop", agent.key)).ok, true);
    for (const pid of [...pids, grandchild]) assert.ok(await gone(pid), String(pid));
    assert.match(readFileSync(join(t.fleet[0].stateDir, "bridge.log"), "utf8"), /token=нет/);
  } finally { for (const pid of pids) try { process.kill(-pid, "SIGKILL"); } catch { /* уже нет */ } }
}));

test("отметка старта: у процесса постоянная, у разных процессов разная", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  const exited = new Promise((done) => child.once("exit", done));
  await new Promise((done) => child.once("spawn", done));
  try {
    const { stamp } = processIdentity(child.pid);
    assert.ok(stamp);
    await new Promise((done) => setTimeout(done, 1500));
    assert.equal(processIdentity(child.pid).stamp, stamp);
    assert.notEqual(processIdentity(process.pid).stamp, stamp);
    assert.equal(realProcesses.exists(child.pid), true);
  } finally { child.kill("SIGKILL"); await exited; }
  assert.equal(realProcesses.exists(child.pid), false);
});

test("служба целиком: одна на каталог, снимок есть, после остановки его нет", posix, () => withWorld(async (t) => {
  const runDir = mkdtempSync(join(process.env.HOME, ".sv-"));
  t.env.AGENT_CONSOLE_SECRETARY_HOME = join(t.root, "нет");
  try {
    const logs = [];
    let stop;
    const running = runService({ env: t.env, runDir, timers: t.timers, log: (x) => logs.push(x), wait: (onStop) => new Promise((done, fail) => { stop = () => onStop().then(done, fail); }) });
    while (!existsSync(statusPath(t.env))) await new Promise((done) => setTimeout(done, 50));
    assert.equal(readFleetStatus(t.env).running, true);
    assert.ok(t.daemons >= 1, "служба следит за планировщиком");
    await runService({ env: t.env, runDir, log: (x) => logs.push(x), wait: () => assert.fail("вторая служба работает") });
    assert.ok(logs.includes("служба уже запущена"));
    stop();
    await running;
    assert.equal(existsSync(statusPath(t.env)), false);
    await assert.rejects(runService({ env: t.env, platform: "win32" }), /launch-all\.ps1/);
  } finally { removeTestDir(runDir); }
}));

test("quit agents отвечает всегда и вовремя: агент, чья очередь занята, не держит ответ — кто остановлен, кто нет и почему", () => withWorld(async (t) => {
  t.fleet = [t.agent("codex", "cx"), t.agent("claude", "chat")];
  const service = t.make({ stopLimitMs: 300 });
  await t.command(service, "start", "codex:cx");
  // Подъём агента chat повис посреди команды (его очередь занята навсегда).
  const start = t.processes.start;
  t.processes.start = (a) => (a.key === "claude:chat" ? new Promise(() => {}) : start(a));
  enqueueCommand(t.env, { action: "start", target: "claude:chat" }, { now: new Date(t.time) });
  service.tick();
  const began = Date.now();
  const result = await t.command(service, "quit", "", "agents");
  assert.ok(Date.now() - began < 5000, "ответ — за предел на агента, а не никогда");
  assert.equal(result.ok, false);
  assert.match(result.message, /остановлены: codex:cx; не остановились: claude:chat \(не остановился за 1 с\)|stopped: codex:cx; not stopped: claude:chat/);
  assert.equal(service.pidOf(t.fleet[0]), 0, "свободный остановлен");
}));

test("имена лаунчеров — латиницей: по имени файла узнаётся процесс", () => {
  for (const file of readdirSync(new URL("../console-core/", import.meta.url)).filter((name) => name.startsWith("launch-"))) assert.match(basename(file), /^[\x21-\x7e]+$/);
});

test("quit agents («Остановить → Всё»): служба гасит агентов и выходит одной командой, присмотр больше никого не поднимает", () => withWorld(async (t) => {
  t.fleet = [t.agent("codex", "cx"), t.agent("secretary", "sec"), t.agent("claude", "chat")];
  const service = t.make();
  await t.command(service, "start", "codex:cx");
  await t.command(service, "start", "secretary:sec");
  const daemons = t.daemons;
  const result = await t.command(service, "quit", "", "agents");
  assert.equal(result.ok, true);
  assert.equal(service.quitting, true);
  assert.equal(t.daemons, daemons, "планировщик таймеров, погашенный «Всё», служба в том же проходе не поднимает");
  assert.deepEqual(t.fleet.map((a) => service.pidOf(a)), [0, 0, 0]);
  await Promise.all(service.supervise() ?? []);
  service.syncTimers();
  assert.equal(t.daemons, daemons);
  assert.deepEqual(t.fleet.map((a) => service.pidOf(a)), [0, 0, 0], "после выхода присмотр не поднимает");
  assert.throws(() => enqueueCommand(t.env, { action: "quit", value: "всё" }), /agents/);
  // Следующий запуск: остановленный агент спит (проснётся на сообщение), не тронутый — закрыт,
  // секретарь остановлен оператором.
  t.started.length = 0;
  const next = t.make({ probe: async () => 0, token: () => "x" });
  assert.deepEqual(await t.settle(next), { "codex:cx": "sleeping", "secretary:sec": "reserve", "claude:chat": "closed" });
  assert.deepEqual(t.started, []);
}));

// Настоящие файлы таймеров: агент общего режима «sh» в реестре, события — в его ящике.
function sharedTimerWorld(t) {
  writeFileSync(join(t.env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1, projects: [{ id: "p", name: "P", workDir: join(t.root, "w") }],
    agents: [{ id: "sh", engine: "claude", project: "p", purpose: "Т" }],
  }));
  t.fleet = [t.agent("claude", "sh", { shared: true })];
  const operator = { env: t.env, caller: { kind: "operator" } };
  const add = (prompt) => addTimer({ agent: "sh", schedule: { kind: "interval", everyMinutes: 60 }, prompt, title: prompt, whenOffline: "start" }, operator);
  const fire = (timer) => fireNow(timer.id, { ...operator, now: new Date(t.time) });
  return { add, fire };
}

test("событие таймера набрано, а отметка не записалась — и после перезапуска службы с новым событием набранное второй раз не набирается", () => withWorld(async (t) => {
  const { add, fire } = sharedTimerWorld(t);
  const mail = add("Проверь почту");
  const report = add("Сводка дня");
  const typed = [];
  let markFails = true;
  const timers = { ...t.timers, requests: () => [], delivered: (id, ids, env) => { if (markFails) throw new Error("диск занят"); return t.timers.delivered(id, ids, env); } };
  const make = () => t.make({ activity: () => ({ state: "idle", chats: null, lastActivity: null }), typeInto: (name, text) => typed.push(text), timers });
  let service = make();
  await t.command(service, "start", "claude:sh");
  t.alive.get(service.pidOf(t.fleet[0])).created = t.time - CONSOLE_READY_MS;
  fire(mail);
  t.time += 61_000;
  await Promise.all(service.tick());
  t.time += 5_000;
  await Promise.all(service.tick());
  assert.equal(typed.length, 1, "набрано один раз, хотя отметка не записалась");
  assert.match(typed[0], /Проверь почту/);
  assert.equal(readInbox("sh", t.env).length, 1, "не отмечено — событие в ящике");

  // Служба перезапустилась (память пуста), пришло новое событие: строка ящика — новый набор.
  const pid = service.pidOf(t.fleet[0]);
  markFails = false;
  service = make();
  t.alive.get(pid).created = t.time - CONSOLE_READY_MS;
  await t.command(service, "start", "claude:sh");
  fire(report);
  t.time += 61_000;
  await Promise.all(service.tick());
  t.time += 5_000;
  await Promise.all(service.tick());
  assert.equal(typed.length, 2, `набрано: ${typed.length}`);
  assert.match(typed[1], /Сводка дня/);
  assert.doesNotMatch(typed[1], /Проверь почту/, "набранное прежде событие во втором наборе не повторяется");
  assert.deepEqual(readInbox("sh", t.env), [], "оба отмечены доставленными");
  assert.deepEqual(loadTimers(t.env).timers.map((x) => [x.title, x.lastResult.status, x.lastResult.via]), [["Проверь почту", "delivered", "console"], ["Сводка дня", "delivered", "console"]]);
}));

test("набрано, а квитанция в событии и отметка не записались (хранилище занято) — после срока захвата не набирается второй раз", () => withWorld(async (t) => {
  const { add, fire } = sharedTimerWorld(t);
  const mail = add("Проверь почту");
  const typed = [];
  let busy = true;
  const timers = { ...t.timers, requests: () => [],
    typed: (...args) => { if (busy) throw new Error("хранилище занято"); return t.timers.typed(...args); },
    delivered: (...args) => { if (busy) throw new Error("хранилище занято"); return t.timers.delivered(...args); } };
  const service = t.make({ activity: () => ({ state: "idle", chats: null, lastActivity: null }), typeInto: (name, text) => typed.push(text), timers });
  await t.command(service, "start", "claude:sh");
  t.alive.get(service.pidOf(t.fleet[0])).created = t.time - CONSOLE_READY_MS;
  fire(mail);
  t.time += 61_000;
  await Promise.all(service.tick());
  t.time += 6 * MIN;   // захват протух: в ящике событие снова «свободно»
  await Promise.all(service.tick());
  assert.equal(typed.length, 1, "набранное помнится до записи квитанции");
  busy = false;
  // Отметка не записалась дважды подряд — следующая попытка через вторую паузу (20 с).
  t.time += 5_000;
  await Promise.all(service.tick());
  assert.equal(readInbox("sh", t.env).length, 1, "до конца паузы отметка не повторяется");
  t.time += 20_000;
  await Promise.all(service.tick());
  assert.equal(typed.length, 1);
  assert.deepEqual(readInbox("sh", t.env), [], "квитанция и отметка записались");
  const marks = t.logs.filter((line) => line.includes("отметка о доставке не записалась"));
  assert.equal(marks.length, 1, `одна неудача отметки — одна строка журнала: ${marks.join(" | ")}`);
}));

test("ввод события таймера не удаётся — в журнал один раз, повтор с растущей паузой, как у Windows", () => withWorld(async (t) => {
  const { add, fire } = sharedTimerWorld(t);
  const mail = add("Проверь почту");
  const attempts = [];
  let broken = true;
  let state = "idle";
  const service = t.make({
    activity: () => ({ state, chats: null, lastActivity: null }),
    typeInto: (name, text) => { attempts.push(t.time); if (broken) throw new Error("tmux занят"); },
    timers: { ...t.timers, requests: () => [] },
  });
  await t.command(service, "start", "claude:sh");
  t.alive.get(service.pidOf(t.fleet[0])).created = t.time - CONSOLE_READY_MS;
  fire(mail);
  t.time += 61_000;
  const first = t.time;
  await Promise.all(service.tick());
  assert.equal(attempts.length, 1);
  // Служба проходит раз в 5 с; повтор — через 10 с, потом через 20 с.
  for (let i = 0; i < 12; i++) { t.time += 5_000; await Promise.all(service.tick()); }
  assert.deepEqual(attempts.map((at) => at - first), [0, 10_000, 30_000], "пауза 10 с, затем 20 с, а не каждый проход");
  const failures = t.logs.filter((line) => line.includes("строка не напечатана"));
  assert.equal(failures.length, 1, `одна неудача — одна строка журнала: ${failures.join(" | ")}`);
  assert.match(failures[0], /tmux занят/, "причина — в строке");
  assert.equal(readInbox("sh", t.env).length, 1, "событие не потеряно: ждёт в ящике");
  // Проход, на котором агент занят, не сбрасывает ни паузу, ни строку журнала.
  state = "working";
  t.time += 5_000; await Promise.all(service.tick());
  state = "idle";
  t.time += 45_000; await Promise.all(service.tick());
  assert.equal(attempts.length, 4, "после занятого прохода — следующая попытка по паузе");
  assert.equal(t.logs.filter((line) => line.includes("строка не напечатана")).length, 1, "занятый проход не повторил строку журнала");
  broken = false;
  t.time += 80_000;   // четвёртая неудача — пауза 80 с
  await Promise.all(service.tick());
  assert.deepEqual(readInbox("sh", t.env), [], "после паузы набрано и отмечено");
  assert.equal(loadTimers(t.env).timers[0].lastResult.via, "console");
}));

test("ядро не отвечает на захват событий — одна строка журнала и пауза, а не попытка каждый проход", () => withWorld(async (t) => {
  const { add, fire } = sharedTimerWorld(t);
  const mail = add("Проверь почту");
  let claims = 0;
  const service = t.make({
    activity: () => ({ state: "idle", chats: null, lastActivity: null }),
    typeInto: () => assert.fail("без захвата не набирают"),
    timers: { ...t.timers, requests: () => [], claim: () => { claims++; throw new Error("хранилище занято"); } },
  });
  await t.command(service, "start", "claude:sh");
  t.alive.get(service.pidOf(t.fleet[0])).created = t.time - CONSOLE_READY_MS;
  fire(mail);
  t.time += 61_000;
  await Promise.all(service.tick());
  for (let i = 0; i < 5; i++) { t.time += 5_000; await Promise.all(service.tick()); }
  assert.equal(claims, 2, `попыток захвата за 25 с (пауза 10 с, затем 20 с): ${claims}`);
  assert.equal(t.logs.filter((line) => line.includes("не захвачены")).length, 1, t.logs.join(" | "));
}));

test("испорченный реестр: агенты — по прежнему списку, причина — в журнал один раз и в строку уведомлений; исправили — строка снята", () => withWorld(async (t) => {
  const config = join(t.env.AGENT_CONSOLE_HOME, "config.json");
  writeFileSync(config, JSON.stringify({ version: 1, projects: [{ id: "p", name: "P", workDir: join(t.root, "w") }], agents: [{ id: "cx", engine: "codex", project: "p", purpose: "Т" }] }));
  const service = t.make({ fleet: () => listFleet({ env: t.env }), unisolated: (agent) => isolationBlocked(agent, { env: t.env }) });
  const keys = () => readFleetStatus(t.env).agents.map((a) => a.key);
  t.time += 5_000;
  await Promise.all(service.tick());
  assert.ok(keys().includes("codex:cx"));
  writeFileSync(config, "{\"agents\": [");
  for (let i = 0; i < 5; i++) { t.time += 5_000; await Promise.all(service.tick()); }
  assert.ok(keys().includes("codex:cx"), "агент не пропал из снимка");
  const lines = t.logs.filter((line) => line.includes("реестр"));
  assert.equal(lines.length, 1, `одна строка за пять проходов: ${t.logs.join(" | ")}`);
  assert.match(lines[0], /config\.json/, "в журнале — какой файл");
  const shown = readFleetStatus(t.env).notice ?? "";
  assert.ok(shown.endsWith(panelTranslator(t.env)("ps.notice.registry_unreadable")), `строка уведомлений: ${shown}`);
  assert.ok(!shown.includes(t.env.AGENT_CONSOLE_HOME), "в строке уведомлений — без пути");
  writeFileSync(config, JSON.stringify({ version: 1, projects: [{ id: "p", name: "P", workDir: join(t.root, "w") }], agents: [{ id: "cx", engine: "codex", project: "p", purpose: "Т" }, { id: "cy", engine: "codex", project: "p", purpose: "Т" }] }));
  t.time += 5_000;
  await Promise.all(service.tick());
  assert.ok(keys().includes("codex:cy"), "исправленный реестр читается");
  assert.equal(readFleetStatus(t.env).notice, null, "строка о нечитаемом реестре снята");
  // Удалённый на ходу реестр — как у Windows: список прежний, агенты не пропадают.
  rmSync(config);
  t.time += 5_000;
  await Promise.all(service.tick());
  assert.ok(keys().includes("codex:cy"), "удалённый реестр не гасит флот");
}));

test("слушатель ожил, пока событие набирается в консоль, — событие доставляется одним путём", () => withWorld(async (t) => {
  const { add, fire } = sharedTimerWorld(t);
  const mail = add("Проверь почту");
  const typed = [];
  const byListener = [];
  const service = t.make({
    activity: () => ({ state: "idle", chats: null, lastActivity: null }),
    // Посреди ввода слушатель сессии ожил и забирает ящик — как timer-listener.mjs.
    typeInto: (name, text) => { byListener.push(...takeEvents("sh", readInbox("sh", t.env), { env: t.env, now: new Date(t.time) })); typed.push(text); },
    timers: { ...t.timers, requests: () => [] },
  });
  await t.command(service, "start", "claude:sh");
  t.alive.get(service.pidOf(t.fleet[0])).created = t.time - CONSOLE_READY_MS;
  fire(mail);
  t.time += 61_000;
  await Promise.all(service.tick());
  assert.equal(typed.length, 1);
  assert.deepEqual(byListener, [], "набираемое в консоль слушатель не берёт");
  assert.equal(loadTimers(t.env).timers[0].lastResult.via, "console");
  // Ввод не удался — событие снова свободно, и его берёт слушатель.
  const other = add("Сводка дня");
  const failing = t.make({ activity: () => ({ state: "idle", chats: null, lastActivity: null }), typeInto: () => { throw new Error("tmux нет"); }, timers: { ...t.timers, requests: () => [] } });
  await t.command(failing, "start", "claude:sh");
  fire(other);
  t.time += 61_000;
  await Promise.all(failing.tick());
  assert.deepEqual(takeEvents("sh", readInbox("sh", t.env), { env: t.env, now: new Date(t.time) }).map((e) => e.timerId), [other.id], "неудачный ввод снял захват");
}));
