// Пауза агентов (console-core/agent-pause.mjs, pause-resume.mjs, service/pause.mjs): решения —
// на данных, файл паузы и таймеры — на настоящих временных каталогах, служба — с подменёнными
// процессами и часами. Живое состояние не трогается.
import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  RESUME_LIMIT, autoEnd, beginPause, endPause, isPaused, parsePauseValue, pauseFile, pauseView,
  pausedWithin, programMatches, readPause, dismissFromResume, holdsAgent, markFailed, markStopped,
  resumeMessage, resumeStep,
} from "../console-core/agent-pause.mjs";
import { enqueueCommand, readCommandResult, validateCommand } from "../console-core/agent-status.mjs";
import { translator } from "../console-core/i18n.mjs";
import { deliverResumeMessage, pauseAutoEnd, pauseDismiss, pauseOff, pauseOn, pauseStep } from "../console-core/pause-resume.mjs";
import { runPauseCommand } from "../console-core/pause-cli.mjs";
import { killAgent } from "../console-core/platform/agent-stop.mjs";
import { ScheduleStore } from "../console-core/schedule-store.mjs";
import { realTimers } from "../console-core/service/real.mjs";
import { createService } from "../console-core/service/service.mjs";
import { pauseRowOf } from "../console-core/service/pause.mjs";
import { addTimer, loadTimers, readInbox, tick } from "../console-core/timers.mjs";

const T0 = new Date("2026-12-29T10:00:00.000Z");
const at = (minutes) => new Date(T0.getTime() + minutes * 60_000);
const ru = translator("ru");
const en = translator("en");

function home() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "liver-pause-")));
  const env = { AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "claude"), AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"),
    AGENT_CONSOLE_SECRETARY_HOME: join(root, "secretary"), USERPROFILE: root };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  return { root, env, done: () => removeTestDir(root) };
}

const row = (key, state, extra = {}) => ({ key, kind: key.split(":")[0], id: key.split(":")[1], name: key.split(":")[1], state, alive: true, background: [], chats: [], ...extra });

/** Живой агент для шага подъёма: код состояния и слышит ли он Telegram. */
const live = (state, channel = true) => ({ state, channel });

test("значение команды: on, off, до времени (не в прошлом, не дальше недели), программа без пути", () => {
  assert.deepEqual(parsePauseValue("on", T0), { on: true, until: null, program: null });
  assert.deepEqual(parsePauseValue("", T0), { on: true, until: null, program: null });
  assert.deepEqual(parsePauseValue("off", T0), { on: false });
  assert.equal(parsePauseValue(`until:${at(90).toISOString()}`, T0).until, at(90).toISOString());
  for (const bad of [`until:${at(-1).toISOString()}`, `until:${at(8 * 24 * 60).toISOString()}`, "until:завтра"]) {
    assert.throws(() => parsePauseValue(bad, T0), (e) => e.key === "pause.error.bad_until", bad);
  }
  assert.equal(parsePauseValue("program:Game Launcher.exe", T0).program, "Game Launcher.exe");
  for (const bad of ["program:C:\\Games\\x.exe", "program:../x", "program:"]) assert.throws(() => parsePauseValue(bad, T0), (e) => e.key === "pause.error.bad_program", bad);
  assert.throws(() => parsePauseValue("pause please", T0), (e) => e.key === "pause.error.bad_value");
  // Команда пульта пропускает только эти формы — разбор целиком в ядре.
  assert.equal(validateCommand({ action: "pause", value: "program:game.exe" }).value, "program:game.exe");
  assert.throws(() => validateCommand({ action: "pause", value: "rm -rf" }), (e) => e.key === "registry.command.pause_value");
  assert.throws(() => validateCommand({ action: "pause", target: "claude:a" }), (e) => e.key === "registry.command.no_target");
});

test("что запомнить: ход, фоновая работа с командами, простой, секретарь; спящих нет в списке", () => {
  const state = beginPause(null, [
    row("claude:busy", "working"),
    row("codex:bg", "idle", { background: [`python render.py --token=${"sk-ant-"}oat01-SECRETSECRETSECRET1234567890`] }),
    row("claude:quiet", "idle"),
    row("claude:chats", "idle", { chats: [{ key: "dm-1", state: "working" }, { key: "dm-2", state: "idle" }] }),
    row("secretary:sec", "online"),
    row("claude:asleep", "sleeping", { alive: false }),
  ], { now: T0 });
  const by = Object.fromEntries(state.agents.map((a) => [a.key, a]));
  assert.deepEqual(Object.keys(by), ["claude:busy", "codex:bg", "claude:quiet", "claude:chats", "secretary:sec"], "лежащего не останавливали — его и не поднимать");
  assert.deepEqual(Object.values(by).map((a) => [a.was, a.resume]), [["working", true], ["background", true], ["idle", false], ["working", true], ["secretary", true]]);
  assert.deepEqual(by["claude:chats"].chats, ["dm-1"]);
  assert.doesNotMatch(by["codex:bg"].background[0], /SECRETSECRET/, "секрет из командной строки не попадает в файл паузы и сообщение");
  assert.equal(state.state, "paused");
  assert.throws(() => beginPause(state, [], { now: T0 }), (e) => e.key === "pause.error.already", "второй снимок не затирает первый");
});

test("снятие: порциями не больше 12 одновременно, поднявшийся и зависший освобождают место", () => {
  const rows = Array.from({ length: 30 }, (_, i) => row(`claude:a${i}`, "working"));
  let state = endPause(beginPause(null, rows, { now: T0 }), { now: at(60) });
  assert.equal(state.state, "resuming");
  const up = new Set();
  let step = resumeStep(state, { now: at(60), liveOf: (k) => (up.has(k) ? live("idle") : null) });
  assert.equal(step.start.length, RESUME_LIMIT);
  assert.equal(RESUME_LIMIT, 12);
  state = step.state;
  step = resumeStep(state, { now: at(60.1), liveOf: (k) => (up.has(k) ? live("idle") : null) });
  assert.equal(step.start.length, 0, "пока первые двенадцать поднимаются — новых нет");
  for (const a of state.agents.slice(0, 5)) up.add(a.key);
  step = resumeStep(step.state, { now: at(60.2), liveOf: (k) => (up.has(k) ? live("idle") : null) });
  assert.equal(step.start.length, 5, "поднялись пятеро — пятеро следующих");
  step = resumeStep(step.state, { now: at(63), liveOf: (k) => (up.has(k) ? live("idle") : null) });
  assert.equal(step.start.length, 12, "не поднявшийся за 2 минуты места не держит");
  assert.ok(step.start.some((e) => e.key === "claude:a5" && e.tries === 1), "и не потерян: его пробуют поднять снова");
  let rounds = 0;
  for (state = step.state; state.state === "resuming" && rounds < 10; rounds++) state = resumeStep(state, { now: at(70 + rounds * 3), liveOf: () => live("idle") }).state;
  assert.equal(state.state, "off", "все подняты — пауза закончена");
  assert.ok(state.agents.every((a) => a.status === "done"));
});

test("не поднялся за три попытки — failed, а не «поднят»; новая пауза посреди подъёма не теряет занятых", () => {
  let state = endPause(beginPause(null, [row("claude:x", "working")], { now: T0 }), { now: at(10) });
  for (let i = 0; i < 3; i++) state = resumeStep(state, { now: at(10 + i * 3), liveOf: () => null }).state;
  state = resumeStep(state, { now: at(20), liveOf: () => null }).state;
  assert.equal(state.agents[0].status, "failed");
  assert.equal(state.state, "off");

  const rows = [row("claude:up", "working"), row("claude:wait", "working"), row("claude:idle", "idle")];
  let first = endPause(beginPause(null, rows, { now: T0 }), { now: at(10) });
  first = resumeStep(first, { now: at(10), liveOf: () => null, limit: 1 }).state; // up — поднимается, wait — ждёт
  first = { ...first, agents: first.agents.map((a) => (a.key === "claude:wait" ? { ...a, messaged: true } : a)) };
  // Вторая пауза: «up» уже жив и простаивает, «wait» лежит.
  const second = beginPause(first, [row("claude:up", "idle")], { now: at(11) });
  const by = Object.fromEntries(second.agents.map((a) => [a.key, a]));
  assert.deepEqual([by["claude:up"].resume, by["claude:up"].was], [true, "working"], "поднятый порцией сейчас простаивает, но был занят до первой паузы");
  assert.deepEqual([by["claude:wait"].status, by["claude:wait"].messaged], ["waiting", false], "ждавший переходит в новую паузу, и сообщение о ней будет");
  assert.deepEqual([by["claude:idle"].resume, by["claude:idle"].status], [false, "done"], "простаивавшего вторая пауза помнит (сказать о её конце), но не поднимает");
});

test("поднялся — значит, проработал 10 с: упавший сразу, «запускается» и состояние при подъёме", () => {
  const seconds = (s) => new Date(at(10).getTime() + s * 1000);
  const begin = () => resumeStep(endPause(beginPause(null, [row("claude:x", "working")], { now: T0 }), { now: at(10) }), { now: at(10) }).state;
  const step = (state, s, code, channel = true) => resumeStep(state, { now: seconds(s), liveOf: () => code && live(code, channel) }).state;
  let state = step(begin(), 3, "working");
  assert.equal(state.agents[0].status, "starting", "только что появился — ещё не поднялся");
  state = step(state, 6, null);
  assert.equal(state.agents[0].upSince, null, "упал через три секунды — отсчёт заново");
  state = step(state, 9, "starting");
  assert.equal(state.agents[0].upSince, null, "«запускается» — ещё не работает");
  state = step(step(state, 12, "idle"), 22, "limit");
  assert.deepEqual([state.agents[0].status, state.agents[0].upState, state.state, state.finishedAt], ["done", "limit", "off", seconds(22).toISOString()]);
  // Процесс жив, но так и «запускается»: второй раз не запускается, состояние сохранено.
  const stuck = resumeStep(begin(), { now: seconds(121), liveOf: () => live("starting", false) });
  assert.deepEqual([stuck.start.length, stuck.state.agents[0].status, stuck.state.agents[0].upState], [0, "done", "starting"]);
});

test("без признака канала агент не поднят: ждём его, а канала нет дольше выдержки — «без канала»; негодное состояние ясно сразу", () => {
  const seconds = (s) => new Date(at(10).getTime() + s * 1000);
  const started = resumeStep(endPause(beginPause(null, [row("claude:x", "working")], { now: T0 }), { now: at(10) }), { now: at(10) }).state;
  const step = (state, s, code, channel) => resumeStep(state, { now: seconds(s), liveOf: () => live(code, channel) }).state;
  const waiting = step(step(started, 3, "idle", false), 60, "working", false);
  assert.equal(waiting.agents[0].status, "starting", "работает минуту, но Telegram не слышит");
  assert.equal(step(waiting, 63, "working", true).agents[0].upState, "working", "канал появился — поднят сразу");
  assert.equal(step(waiting, 95, "no-channel", false).agents[0].upState, "no-channel", "выдержка вышла");
  assert.equal(step(waiting, 20, "need-login", false).agents[0].upState, "need-login");
  assert.equal(step(waiting, 124, "idle", false).agents[0].upState, "no-channel", "канал мигает — предел ожидания");
  assert.equal(step(waiting, 100, "idle", null).agents[0].status, "starting");
  assert.equal(step(waiting, 124, "idle", null).agents[0].upState, "idle", "прошлая версия о канале не говорит — верим состоянию");
});

test("пауза держит ждущих порции и всех, пока стоит; запись прошлой версии остановленной не отмечается", () => {
  const paused = beginPause(null, [row("claude:a", "working"), row("claude:b", "working"), row("claude:c", "idle")], { now: T0 });
  assert.ok(holdsAgent(paused, "claude:other"));
  const { state } = resumeStep(endPause(paused, { now: at(1) }), { now: at(1), limit: 1 });
  assert.deepEqual(["claude:a", "claude:b", "claude:c"].map((key) => holdsAgent(state, key)), [false, true, false]);
  assert.equal(holdsAgent({ ...state, state: "off" }, "claude:b"), false);
  assert.equal(holdsAgent(null, "claude:b"), false);
  const old = { ...paused, agents: paused.agents.map(({ stopped: _stopped, ...a }) => a) };
  assert.equal(markStopped(old, () => false), old);
});

test("остановленные: отмечены только те, кто больше не работает; без изменений — то же состояние; вне паузы — ничего", () => {
  const state = beginPause(null, [row("claude:a", "working"), row("claude:b", "idle")], { now: T0 });
  const marked = markStopped(state, (key) => key === "claude:b");
  assert.deepEqual(marked.agents.map((a) => a.stopped), [true, false]);
  assert.equal(markStopped(marked, (key) => key === "claude:b"), marked);
  const lifted = endPause(state, { now: at(1) });
  assert.equal(markStopped(lifted, () => false), lifted);
});

test("сама кончается: по сроку; программа — только после того, как её видели открытой", () => {
  const timed = beginPause(null, [], { now: T0, until: at(30).toISOString() });
  assert.equal(autoEnd(timed, { now: at(29) }).end, null);
  assert.equal(autoEnd(timed, { now: at(30) }).end, "time");
  let game = beginPause(null, [], { now: T0, program: "game.exe" });
  assert.equal(autoEnd(game, { now: at(1), programRunning: false }).end, null, "ещё не открыта — ждём, а не снимаем сразу");
  game = autoEnd(game, { now: at(2), programRunning: true }).state;
  assert.equal(game.programSeen, true);
  assert.equal(autoEnd(game, { now: at(3), programRunning: null }).end, null, "не узнали — ничего не решаем");
  assert.equal(autoEnd(game, { now: at(4), programRunning: false }).end, "program");
  assert.ok(programMatches("C:\\Games\\GAME.EXE", "game.exe") && programMatches("/usr/bin/game", "Game") && !programMatches("gamer", "game"));
});

test("время паузы: прошлые и идущая — не идут в срок доставки", () => {
  const state = { state: "paused", since: at(100).toISOString(), spans: [{ from: at(10).toISOString(), to: at(40).toISOString() }] };
  assert.equal(pausedWithin(state, at(0).getTime(), at(50).getTime()), 30 * 60_000);
  assert.equal(pausedWithin(state, at(20).getTime(), at(110).getTime()), 30 * 60_000, "20..40 и 100..110");
  assert.equal(pausedWithin({ state: "off", spans: [] }, 0, at(500).getTime()), 0);
});

test("сообщение агенту после паузы: время, оборванные команды, чаты, просьба продолжить — ru и en, с пометкой панели", () => {
  const entry = { background: ["npm run build"], chats: ["dm-5"] };
  const since = new Date(2026, 11, 29, 14, 5).toISOString();
  const ended = new Date(2026, 11, 29, 16, 40).toISOString();
  const text = resumeMessage(entry, { since, endedAt: ended, reaped: ["ffmpeg -i a.mp4 b.mp4", "npm run build"] }, ru);
  assert.ok(text.startsWith("⚙️ Панель:"), text);
  assert.match(text, /с 14:05 до 16:40/);
  assert.match(text, /«npm run build»; «ffmpeg -i a\.mp4 b\.mp4»/, "команда не повторяется");
  assert.match(text, /dm-5/);
  assert.match(text, /продолжай/);
  const english = resumeMessage({ background: [], chats: [] }, { since, endedAt: ended }, en);
  assert.match(english, /from 14:05 to 16:40/);
  assert.match(english, /continue/);
  assert.doesNotMatch(english, /[а-я]/i, "английский текст без русских слов");
});

test("сообщение после паузы называет убранное за время паузы — у каждой команды своё время", () => {
  const h = home();
  try {
    writeFileSync(join(h.env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({ version: 1, projects: [{ id: "p", workDir: h.env.AGENT_CONSOLE_HOME }], agents: [{ id: "a", engine: "claude", project: "p", purpose: "x" }] }));
    const file = join(h.env.AGENT_CONSOLE_HOME, "runtime", "reaped", "a.json");
    mkdirSync(dirname(file), { recursive: true });
    const said = [];
    const send = (reaped) => {
      writeFileSync(file, JSON.stringify(reaped));
      deliverResumeMessage({ key: "claude:a", kind: "claude", id: "a", background: ["npm run build"], chats: [] }, { since: at(10).toISOString(), endedAt: at(40).toISOString() },
        { env: h.env, now: at(40), t: ru, adapterSet: { claude: { deliver: (_to, event) => said.push(event.prompt) } } });
      return said.at(-1);
    };
    const text = send({ at: at(11).toISOString(), killed: [{ command: "ffmpeg -i a b", at: at(11).toISOString() }, { command: "прежняя", at: at(9).toISOString() }] });
    assert.match(text, /«npm run build»; «ffmpeg -i a b»/);
    assert.doesNotMatch(text, /прежняя/, "убранное до паузы — не о ней");
    assert.match(send({ at: at(11).toISOString(), killed: [{ command: "sleep 9" }] }), /«sleep 9»/, "запись прежней версии — время одно на всех");
  } finally { h.done(); }
});

test("файл паузы переживает перезапуск; испорченный откладывается, а не роняет супервизор", () => {
  const h = home();
  try {
    assert.equal(readPause(h.env).state, "off");
    pauseOn(h.env, [row("claude:a", "working")], parsePauseValue("on", T0), { now: T0 });
    assert.equal(isPaused(readPause(h.env)), true, "новый процесс читает тот же файл");
    assert.equal(pauseView(readPause(h.env), at(75)).minutes, 75);
    assert.equal(pauseAutoEnd(h.env, { now: at(80) }), null, "ручная пауза сама не кончается");
    assert.ok(pauseOff(h.env, { now: at(90) }));
    assert.equal(pauseOff(h.env, { now: at(91) }), null, "снимать нечего");
    writeFileSync(pauseFile(h.env), "{ испорчен");
    const aside = [];
    assert.equal(readPause(h.env, { onCorrupt: (info) => aside.push(info) }).state, "off");
    assert.equal(aside.length, 1);
  } finally { h.done(); }
});

test("порция подъёма: сообщение — один раз и до подъёма; секретарю — нет", () => {
  const h = home();
  try {
    pauseOn(h.env, [row("claude:a", "working"), row("codex:b", "idle", { background: ["sleep 600"] }), row("secretary:s", "online"), row("claude:c", "idle")], { on: true }, { now: T0 });
    pauseOff(h.env, { now: at(30) });
    const sent = [];
    const deliver = (entry, state) => { sent.push([entry.key, resumeMessage(entry, { since: state.since, endedAt: state.endedAt }, ru)]); return true; };
    const first = pauseStep(h.env, { now: at(30), liveOf: () => null, deliver });
    assert.deepEqual(first.start.map((e) => e.key), ["claude:a", "codex:b", "secretary:s"], "простаивавший остаётся спать");
    assert.deepEqual(sent.map(([key]) => key), ["claude:a", "codex:b"]);
    assert.match(sent[1][1], /«sleep 600»/);
    const again = pauseStep(h.env, { now: at(30.5), liveOf: () => null, deliver });
    assert.equal(again.start.length, 0);
    assert.equal(sent.length, 2, "повтор шага второго письма не шлёт");
    assert.equal(pauseStep(h.env, { now: at(31), liveOf: () => live("idle"), deliver }).done, false, "поднялись только что");
    assert.equal(pauseStep(h.env, { now: at(31.5), liveOf: () => live("idle"), deliver }).done, true);
    assert.equal(readPause(h.env).state, "off");
  } finally { h.done(); }
});

test("команда супервизора Windows (pause-cli): включить, состояние, шаг", () => {
  const h = home();
  try {
    const on = runPauseCommand("on", { value: "on", rows: [row("claude:a", "working")] }, { env: h.env, now: T0, log: () => {} });
    assert.equal(on.view.active, true);
    assert.equal(runPauseCommand("auto", { programRunning: null }, { env: h.env, now: at(5) }).end, null);
    assert.equal(runPauseCommand("off", {}, { env: h.env, now: at(10) }).ended, true);
    const step = runPauseCommand("step", { up: [] }, { env: h.env, now: at(10), log: () => {} });
    assert.deepEqual(step.start.map((s) => s.key), ["claude:a"]);
    runPauseCommand("failed", { key: "claude:a" }, { env: h.env });
    assert.equal(readPause(h.env).state, "off", "единственный не поднялся — ждать некого");
  } finally { h.done(); }
});

test("владелец остановил посреди подъёма: ни порция, ни отказ запуска, ни новая пауза его не возвращают", () => {
  const rows = ["claude:a", "codex:b", "claude:c"].map((key) => row(key, "working"));
  const begun = resumeStep(endPause(beginPause(null, rows, { now: T0 }), { now: at(10) }), { now: at(10), limit: 1 }).state;
  assert.deepEqual(begun.agents.map((a) => a.status), ["starting", "waiting", "waiting"]);
  const { dismissed, state } = dismissFromResume(begun, ["claude:a", "codex:b", "claude:нет"], at(11));
  assert.deepEqual(dismissed.map((a) => a.key), ["claude:a", "codex:b"]);
  assert.deepEqual(["claude:a", "codex:b", "claude:c"].map((key) => holdsAgent(state, key)), [false, false, true]);
  const later = resumeStep(state, { now: at(20) });
  assert.deepEqual(later.start.map((a) => a.key), ["claude:c"], "и через две минуты отменённых не поднимают");
  assert.equal(markFailed(later.state, "claude:a").agents[0].status, "done", "отказ, пришедший после отмены, — не «не запустился»");
  const again = beginPause(later.state, [row("claude:a", "idle")], { now: at(21) });
  assert.deepEqual(again.agents.map((a) => [a.key, a.resume]), [["claude:a", false], ["claude:c", true]], "запущенный потом вручную — по своему состоянию");
  assert.equal(dismissFromResume(state, ["claude:c"], at(12)).state.state, "off", "ждать больше некого");
  const paused = beginPause(null, rows, { now: T0 });
  assert.equal(dismissFromResume(paused, ["claude:a"]).state, paused, "на самой паузе отменять нечего");
});

test("отмена подъёма забирает непрочитанное «продолжай»: ждущее письмо разбудило бы остановленного", () => {
  const h = home();
  try {
    writeFileSync(join(h.env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
      version: 1, projects: [{ id: "p", name: "P", workDir: join(h.root, "w") }],
      agents: [{ id: "mail", engine: "claude", project: "p", purpose: "a" }, { id: "cx", engine: "codex", project: "p", purpose: "b" }],
    }));
    mkdirSync(join(h.env.AGENT_CONSOLE_CLAUDE_CHANNELS, "mail"), { recursive: true });
    mkdirSync(join(h.env.AGENT_CONSOLE_CODEX_CHANNELS, "cx", "state"), { recursive: true });
    const wakeups = () => new ScheduleStore(join(h.env.AGENT_CONSOLE_CODEX_CHANNELS, "cx", "state")).listWakeups("panel-timers").length;
    pauseOn(h.env, [row("claude:mail", "working"), row("codex:cx", "working")], { on: true }, { now: T0 });
    pauseOff(h.env, { now: at(30) });
    pauseStep(h.env, { now: at(30) });
    assert.deepEqual([readInbox("mail", h.env).length, wakeups()], [1, 1]);
    assert.deepEqual(pauseDismiss(h.env, ["claude:mail"], { now: at(31) }), ["claude:mail"]);
    assert.deepEqual([readInbox("mail", h.env).length, wakeups()], [0, 1], "только у остановленного");
    assert.deepEqual(runPauseCommand("dismiss", { keys: ["codex:cx"] }, { env: h.env, now: at(31), log: () => {} }), { dismissed: ["codex:cx"] });
    assert.equal(wakeups(), 0);
    assert.equal(readPause(h.env).state, "off");
    assert.deepEqual(pauseDismiss(h.env, ["codex:cx"]), []);
  } finally { h.done(); }
});

// --- таймеры на паузе ---------------------------------------------------------------------------

function timersHome() {
  const h = home();
  writeFileSync(join(h.env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1, projects: [{ id: "p", name: "P", workDir: join(h.root, "w") }], agents: [{ id: "mail", engine: "claude", project: "p", purpose: "Почта" }],
  }));
  mkdirSync(join(h.env.AGENT_CONSOLE_CLAUDE_CHANNELS, "mail"), { recursive: true });
  return h;
}
// whenOffline=start: агента нет — событие ждёт в очереди, его просят поднять.
const hourly = { agent: "mail", schedule: { kind: "interval", everyMinutes: 60 }, prompt: "Проверь почту", title: "Почта", whenOffline: "start" };

test("таймеры на паузе ждут: срок прошёл — ничего не сработало; после снятия — один раз", () => {
  const h = timersHome();
  try {
    const timer = addTimer(hourly, { env: h.env, caller: { kind: "operator" }, now: T0 });
    const paused = beginPause(null, [], { now: at(30) });
    const held = tick({ env: h.env, now: at(200), pause: paused });
    assert.deepEqual(held.fired, []);
    assert.deepEqual(held.startRequests, [], "и спящего не поднимает");
    assert.equal(readInbox("mail", h.env).length, 0);
    const lifted = { ...endPause(paused, { now: at(250) }), state: "off" };
    const fired = tick({ env: h.env, now: at(251), pause: lifted });
    assert.deepEqual(fired.fired, [timer.id], "пропущенные сроки — одно срабатывание");
    assert.deepEqual(fired.startRequests, ["mail"]);
    assert.equal(readInbox("mail", h.env).length, 1);
  } finally { h.done(); }
});

test("срок доставки не считает паузу: событие, поставленное перед паузой, не сгорает", () => {
  for (const withPause of [true, false]) {
    const h = timersHome();
    try {
      addTimer(hourly, { env: h.env, caller: { kind: "operator" }, now: T0 });
      tick({ env: h.env, now: at(60), pause: { state: "off", spans: [] } }); // сессии нет — событие ждёт в очереди
      assert.equal(readInbox("mail", h.env).length, 1);
      const pause = withPause ? { state: "off", spans: [{ from: at(61).toISOString(), to: at(101).toISOString() }] } : { state: "off", spans: [] };
      tick({ env: h.env, now: at(105), pause });
      const status = loadTimers(h.env).timers[0].lastResult.status;
      if (withPause) {
        assert.equal(readInbox("mail", h.env).length, 1, "45 минут, из них 40 — пауза: событие живо");
        assert.equal(status, "queued");
      } else {
        assert.equal(readInbox("mail", h.env).length, 0, "негатив-контроль: без паузы событие за 45 минут сгорает");
        assert.equal(status, "failed");
      }
    } finally { h.done(); }
  }
});

// --- служба Linux и macOS ---------------------------------------------------------------------

function world() {
  const h = home();
  const agent = (kind, name) => {
    const stateDir = join(h.root, kind, name);
    mkdirSync(stateDir, { recursive: true });
    return { key: `${kind}:${name}`, kind, name, role: "", model: "m", project: null, enabled: true, stateDir, script: `/x/launch-${kind}.mjs`, arg: name, checks: [], unsupported: false };
  };
  const t = { ...h, time: T0.getTime(), alive: new Map(), started: [], logs: [], nextPid: 7000, states: {}, pending: new Set(), program: null, announced: [],
    fleet: [agent("codex", "cx"), agent("claude", "chat"), agent("secretary", "sec")] };
  t.processes = {
    identity: (pid) => t.alive.get(pid) ?? null,
    exists: (pid) => t.alive.has(pid),
    signal: (pid) => { t.alive.delete(Math.abs(pid)); },
    kill: (target) => killAgent(target, { platform: "linux", signal: (...args) => t.processes.signal(...args) }),
    start: async (a) => {
      t.started.push(a.key);
      const pid = t.nextPid++;
      t.alive.set(pid, { stamp: `s${pid}`, commandLine: `node ${a.script} ${a.arg}` });
      return pid;
    },
  };
  t.make = () => createService({
    env: t.env, processes: t.processes, fleet: () => t.fleet, now: () => t.time, log: (line) => t.logs.push(line), tokenReady: () => true, blocked: () => false,
    unisolated: () => false, selfCheckFailed: () => false, claimed: () => 0, stopMs: 2000, pause: async (ms) => { t.time += ms; },
    timers: { ...realTimers, ensureDaemon: () => {}, requests: () => [], stale: () => [] },
    models: { ensure: () => { t.logs.push("models.ensure"); } },
    activity: (a) => ({ state: t.states[a.key] ?? "idle", channel: true, chats: null, lastActivity: null }), pending: (a) => t.pending.has(a.key),
    memory: () => new Map(), background: () => false, probe: async () => ({ ok: true, count: 1 }), token: () => "t",
    transcriptOf: () => join(t.root, "none.jsonl"), codeChanged: () => null, registry: () => null, reap: async () => null,
    pauseDeps: { stopModels: async () => { if (t.modelsStuck) throw new Error("процесс 7 не завершился"); return false; }, announce: () => { t.announced.push(readPause(t.env)); }, commandsOf: () => [], programRunning: () => t.program },
  });
  t.command = async (service, action, target, value) => {
    const id = enqueueCommand(t.env, { action, target, value }, { now: new Date(t.time) });
    t.time += 5000;
    await Promise.all(service.tick());
    return readCommandResult(t.env, id);
  };
  t.round = async (service, ms = 5000) => {
    t.time += ms;
    await Promise.all(service.tick());
    await new Promise((done) => setTimeout(done, 20));
  };
  return t;
}

test("служба: сервер моделей не остановился — ответ паузы так и говорит", async () => {
  const t = world();
  try {
    t.modelsStuck = true;
    const answer = await t.command(t.make(), "pause", "", "on");
    assert.ok([ru, en].some((text) => answer.message.endsWith(text("pause.answer.models_not_stopped"))), answer.message);
    assert.ok(t.logs.some((line) => line.includes("процесс 7 не завершился")));
  } finally { t.done(); }
});

test("служба: пауза останавливает всех, на паузе никто не просыпается и после перезапуска службы; снятие поднимает занятых", async () => {
  const t = world();
  try {
    let service = t.make();
    assert.equal((await t.command(service, "start", "codex:cx")).ok, true);
    assert.equal((await t.command(service, "start", "claude:chat")).ok, true);
    await t.round(service);
    assert.deepEqual([...t.started].sort(), ["claude:chat", "codex:cx", "secretary:sec"]);
    t.states["codex:cx"] = "working";
    await t.round(service);

    const paused = await t.command(service, "pause", "", "on");
    assert.equal(paused.ok, true, paused.message);
    assert.equal(t.alive.size, 0, "все процессы агентов остановлены");
    const state = readPause(t.env);
    assert.equal(state.state, "paused");
    assert.deepEqual(state.agents.map((a) => [a.key, a.was, a.resume]), [["codex:cx", "working", true], ["claude:chat", "idle", false], ["secretary:sec", "secretary", true]]);

    // Каждый остановленный отмечен, и отправка сообщений людям запущена уже после отметки.
    await t.round(service);
    assert.deepEqual(readPause(t.env).agents.map((a) => a.stopped), [true, true, true]);
    assert.ok(t.announced.at(-1).agents.every((a) => a.stopped));

    // Пришло сообщение, наступил срок, прошли часы — никто не поднят, сервер моделей не трогается.
    const startedBefore = t.started.length;
    t.pending.add("claude:chat");
    t.logs.length = 0;
    for (let i = 0; i < 12; i++) await t.round(service, 10 * 60_000);
    assert.equal(t.started.length, startedBefore, `на паузе подъёмов нет: ${t.started.slice(startedBefore)}`);
    assert.ok(!t.logs.includes("models.ensure"), "сервер моделей на паузе не поднимается");

    // Служба перезапустилась (или машина) посреди паузы — пауза на месте, подъёмов нет.
    await service.finish();
    service = t.make();
    for (let i = 0; i < 3; i++) await t.round(service, 60_000);
    assert.equal(t.started.length, startedBefore, "после перезапуска службы пауза держится");
    assert.equal((await t.command(service, "pause", "", "on")).ok, false, "уже на паузе");

    // Служба упала посреди остановки: агент из списка паузы ещё жив — новая служба его
    // останавливает, а не оставляет работать всю паузу.
    const pid = t.nextPid++;
    t.alive.set(pid, { stamp: `s${pid}`, commandLine: "node /x/launch-codex.mjs cx" });
    const processFile = join(t.env.AGENT_CONSOLE_HOME, "runtime", "processes", `${createHash("sha256").update("codex:cx").digest("hex").slice(0, 24)}.json`);
    writeFileSync(processFile, JSON.stringify({ key: "codex:cx", pid, stamp: `s${pid}` }));
    await service.finish();
    service = t.make();
    for (let i = 0; i < 3; i++) await t.round(service, 60_000);
    assert.equal(t.alive.has(pid), false, "недоостановленный паузой — остановлен после перезапуска службы");
    assert.equal(t.started.length, startedBefore);

    t.pending.delete("claude:chat");
    const lifted = await t.command(service, "pause", "", "off");
    assert.equal(lifted.ok, true, lifted.message);
    for (let i = 0; i < 3; i++) await t.round(service, 4000);
    assert.deepEqual(t.started.slice(startedBefore).sort(), ["codex:cx", "secretary:sec"], "поднимаются занятый и секретарь; простаивавший спит");
    for (let i = 0; i < 3; i++) await t.round(service, 4000);
    assert.equal(readPause(t.env).state, "off");
    assert.deepEqual(t.announced.at(-1).agents.filter((a) => a.resume).map((a) => [a.status, a.upState]), [["done", "working"], ["done", "idle"]], "«продолжает» — после настоящего подъёма");
    assert.equal((await t.command(service, "pause", "", "off")).ok, false, "снимать нечего");
  } finally { t.done(); }
});

test("служба: подъём после паузы решает пауза одна; уже запущенный — удача, а не «не запустился»", async () => {
  const t = world();
  try {
    const service = t.make();
    await t.command(service, "start", "codex:cx");
    await t.command(service, "start", "claude:chat");
    t.states["codex:cx"] = t.states["claude:chat"] = "working";
    await t.round(service);
    assert.equal((await t.command(service, "pause", "", "on")).ok, true);
    await t.round(service);
    const before = t.started.length;
    // Принятая работа есть у обоих: присмотр поднял бы их сам в тот же проход, что и порция.
    t.pending.add("codex:cx").add("claude:chat");
    const start = t.processes.start;
    const gates = [];
    t.processes.start = async (a) => { await new Promise((go) => { gates.push(go); }); return start(a); };
    await t.command(service, "pause", "", "off");
    for (let i = 0; i < 3; i++) await t.round(service);
    assert.equal(gates.length, 1, "порция поднимает по очереди, и присмотр её не обгоняет");
    // Пока порция ждёт первого, следующего запускает человек.
    const manual = t.command(service, "start", "claude:chat");
    for (let i = 0; i < 100 && t.started.length < before + 3; i++) { gates.splice(0).forEach((go) => go()); await new Promise((done) => setTimeout(done, 10)); }
    await manual;
    for (let i = 0; i < 6; i++) await t.round(service);
    assert.deepEqual(t.started.slice(before).sort(), ["claude:chat", "codex:cx", "secretary:sec"], "каждый — один раз");
    const state = readPause(t.env);
    assert.deepEqual([state.state, state.agents.map((a) => a.status)], ["off", ["done", "done", "done"]], t.logs.join("\n"));
    assert.ok(!t.logs.some((l) => l.includes("не поднят")), t.logs.join("\n"));
  } finally { t.done(); }
});

test("служба: настоящий отказ запуска — «не запустился»", async () => {
  const t = world();
  try {
    const service = t.make();
    await t.command(service, "start", "codex:cx");
    t.states["codex:cx"] = "working";
    await t.round(service);
    await t.command(service, "pause", "", "on");
    await t.round(service);
    t.processes.start = async () => { throw new Error("нет программы"); };
    await t.command(service, "pause", "", "off");
    await t.round(service);
    assert.equal(readPause(t.env).agents.find((a) => a.key === "codex:cx").status, "failed");
  } finally { t.done(); }
});

test("служба: владелец остановил посреди подъёма — и ждущий, и поднимаемый остаются остановленными", async () => {
  for (const [action, target] of [["stop", null], ["stop-all", ""], ["quit", ""]]) {
    const t = world();
    try {
      let service = t.make();
      await t.command(service, "start", "codex:cx");
      await t.command(service, "start", "claude:chat");
      t.states["codex:cx"] = t.states["claude:chat"] = "working";
      await t.round(service);
      await t.command(service, "pause", "", "on");
      await t.round(service);
      const before = t.started.length;
      const start = t.processes.start;
      const gates = [];
      t.processes.start = async (a) => { await new Promise((go) => { gates.push(go); }); return start(a); };
      await t.command(service, "pause", "", "off");
      for (let i = 0; i < 3; i++) await t.round(service);
      assert.equal(gates.length, 1, "первый поднимается, остальные ждут");
      const stops = target === null
        ? [t.command(service, "stop", "codex:cx"), t.command(service, "stop", "claude:chat"), t.command(service, "reserve", "secretary:sec")]
        : [t.command(service, action, target, action === "quit" ? "agents" : undefined)];
      const all = Promise.all(stops);
      let done = false;
      all.then(() => { done = true; }, () => { done = true; });
      for (let i = 0; i < 200 && !done; i++) { gates.splice(0).forEach((go) => go()); await new Promise((next) => setTimeout(next, 10)); }
      for (const result of await all) assert.equal(result.ok, true, `${action}: ${result.message}`);
      t.processes.start = start;
      if (action === "quit") service = t.make(); // служба запущена заново: и тогда никого
      for (let i = 0; i < 30; i++) await t.round(service, 10_000);
      assert.ok(t.started.length - before <= 1, `${action}: ${t.started.slice(before)}`);
      assert.equal(t.alive.size, 0, `${action}: ${[...t.alive.values()].map((p) => p.commandLine)}`);
      const state = readPause(t.env);
      assert.deepEqual([state.state, state.agents.map((a) => a.status)], ["off", ["done", "done", "done"]], t.logs.join("\n"));
      assert.ok(state.agents.every((a) => a.dismissed), action);
    } finally { t.done(); }
  }
});

test("служба: пауза «пока открыта программа» снимается, когда программу закрыли", async () => {
  const t = world();
  try {
    const service = t.make();
    await t.round(service);
    assert.equal((await t.command(service, "pause", "", "program:game.exe")).ok, true);
    t.program = false;
    await t.round(service, 15_000);
    assert.equal(readPause(t.env).state, "paused", "ещё не открыта — пауза стоит");
    t.program = true;
    await t.round(service, 15_000);
    t.program = false;
    await t.round(service, 15_000);
    assert.notEqual(readPause(t.env).state, "paused", "закрыли — пауза снята");
    assert.equal(JSON.parse(readFileSync(pauseFile(t.env), "utf8")).endedBy, "program");
  } finally { t.done(); }
});

test("строка службы для паузы: фоновые команды — от лаунчера и консоли, чаты — ключами", () => {
  const commands = (pid) => (pid === 11 ? ["python a.py"] : pid === 12 ? ["ffmpeg"] : []);
  const r = pauseRowOf({ agent: { key: "claude:a", kind: "claude", name: "a" }, pid: 11, consolePid: 12, state: "idle", chats: [{ key: "dm-1", state: "working" }] }, commands);
  assert.deepEqual([r.alive, r.background, r.chats], [true, ["python a.py", "ffmpeg"], [{ key: "dm-1", state: "working" }]]);
  assert.deepEqual(pauseRowOf({ agent: { key: "claude:b", kind: "claude", name: "b" }, pid: 0, state: "sleeping" }, commands).background, []);
});
