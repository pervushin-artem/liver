// Claude в общем режиме на Linux и macOS: консоль tmux (platform/consoles.mjs), состояние по
// транскрипту и будильник (transcript-activity.mjs), запуск claude в консоли
// (claude-shim.mjs) и лаунчер (launch-claude-shared.mjs). tmux и claude подменены.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beginPause, endPause, resumeStep } from "../console-core/agent-pause.mjs";
import { runShim, shimEnv } from "../console-core/claude-shim.mjs";
import { clearChannelAuthVeto } from "../console-core/channel-veto.mjs";
import { sharedState } from "../console-core/claude-shared-facts.mjs";
import { wakeMessage, launchClaudeShared, prepareClaudeShared, sharedCommand, sharedComputer, sharedEnv, statusFile } from "../console-core/launch-claude-shared.mjs";
import { consoleLine } from "../console-core/console-line.mjs";
import { TMUX_SOCKET, createConsoles, sessionName, shellQuote } from "../console-core/platform/consoles.mjs";
import { claudeLoginAt, createWakePlan, findTranscript, loginRenewedAfter, tailLines } from "../console-core/transcript-activity.mjs";
import { activityOfLines } from "./helpers/transcript.mjs";
import { translator } from "../console-core/i18n.mjs";
import { activityOf } from "../console-core/service/fleet.mjs";

const TOKEN = "123456789:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const SESSION = "11111111-2222-3333-4444-555555555555";
const ok = { start: true, state: "approved", enforced: true, snapshot: '{"allowFrom":["1"]}' };
const line = (record) => JSON.stringify(record);

test("состояние по транскрипту: белый список, обрыв API, инструмент, ход закончен", () => {
  const text = (t) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
  const tool = { type: "assistant", message: { content: [{ type: "text", text: "x" }, { type: "tool_use" }] } };
  assert.deepEqual(activityOfLines([]), { busy: false, stall: null, stallKind: null });
  assert.equal(activityOfLines([line(text("готово"))]).busy, false);
  assert.equal(activityOfLines([line(tool)]).busy, true, "инструмент идёт");
  assert.equal(activityOfLines([line(text("a")), line({ type: "user" })]).busy, true, "мяч у модели");
  for (const service of ["queue-operation", "bridge-session", "ai-title", "cost-state", "что-то-новое"]) {
    assert.equal(activityOfLines([line(text("a")), line({ type: service })]).busy, false, `${service} — служебная`);
  }
  assert.equal(activityOfLines([line(tool), "{обрезано"]).busy, true, "битая строка пропускается");
  const stall = (error) => activityOfLines([line(tool), line({ type: "assistant", isApiErrorMessage: true, error, timestamp: "T" })]);
  assert.deepEqual(stall("authentication_failed"), { busy: false, stall: "T", stallKind: "auth" });
  assert.deepEqual(stall("oauth_org_not_allowed").stallKind, "auth");
  assert.deepEqual(stall("server_error"), { busy: false, stall: "T", stallKind: "transient" });
  assert.equal(stall(undefined).stallKind, "transient", "неизвестный код — будить");
  assert.equal(sharedState(stall("authentication_failed")), "need-login");
  const authAt = (loginAt) => sharedState({ busy: false, stall: "2026-12-04T19:00:00.000Z", stallKind: "auth" }, { loginAt });
  assert.equal(authAt(Date.parse("2026-12-04T18:59:00Z")), "need-login", "вход раньше ошибки — не восстановлен");
  assert.equal(authAt(Date.parse("2026-12-04T19:30:00Z")), "api-stall", "вход после ошибки — обычный обрыв, будят");
  assert.equal(sharedState(stall("rate_limit")), "api-stall");
  assert.equal(sharedState({ busy: true }), "working");
  assert.equal(sharedState({ busy: false }), "idle");
});

test("хвост транскрипта и поиск файла сессии", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "transcript-")));
  try {
    assert.equal(findTranscript(join(root, "нет"), SESSION), null);
    mkdirSync(join(root, "C--work"));
    mkdirSync(join(root, "other"));
    assert.equal(findTranscript(root, SESSION), null);
    const file = join(root, "C--work", `${SESSION}.jsonl`);
    writeFileSync(file, `${"x".repeat(50)}\n${line({ a: 1 })}\n\n${line({ a: 2 })}\n`);
    assert.equal(findTranscript(root, SESSION), file);
    assert.equal(findTranscript(root, ""), null);
    const all = { maxBytes: 1000, maxLines: 10 };
    assert.deepEqual(tailLines(file, all), ["x".repeat(50), line({ a: 1 }), line({ a: 2 })]);
    assert.deepEqual(tailLines(file, { ...all, maxBytes: 30 }), [line({ a: 1 }), line({ a: 2 })], "первая обрезанная строка отброшена");
    assert.deepEqual(tailLines(file, { ...all, maxLines: 1 }), [line({ a: 2 })]);
    writeFileSync(file, "a\r\nb\r\n");
    assert.deepEqual(tailLines(file, all), ["a", "b"], "журнал с переводами строк Windows");
    assert.throws(() => tailLines(join(root, "нет.jsonl"), all), { code: "ENOENT" });
  } finally { removeTestDir(root); }
});

test("будильник: не больше трёх раз за полосу сбоя, с паузой; разлогин не будит; ожил — счёт заново", () => {
  const plan = createWakePlan({ maxAttempts: 3, cooldownMs: 90_000 });
  const stall = { stall: "T", stallKind: "transient" };
  let now = 0;
  assert.equal(plan.decide({ busy: false, stall: null }, now), null);
  assert.equal(plan.decide({ stall: "T", stallKind: "auth" }, now), "auth");
  for (let i = 1; i <= 3; i++) {
    assert.equal(plan.decide(stall, now), "wake", `попытка ${i}`);
    assert.equal(plan.attempted(now), i);
    assert.equal(plan.decide(stall, now + 1000), i < 3 ? "cooldown" : "exhausted");
    now += 90_000;
  }
  assert.equal(plan.decide({ stall: "T2", stallKind: "transient" }, now), "exhausted", "новая ошибка в той же полосе не обнуляет счёт");
  assert.equal(plan.decide({ busy: true, stall: null }, now), null);
  assert.equal(plan.decide(stall, now), "wake", "ожил — новая полоса");
});

test("будильник после разлогина: будит, только когда вход восстановлен (файл входа позже ошибки)", () => {
  const plan = createWakePlan({ maxAttempts: 3, cooldownMs: 90_000 });
  const auth = { stall: "2026-12-04T19:00:00.000Z", stallKind: "auth" };
  assert.equal(plan.decide(auth, 0), "auth", "файла входа нет");
  assert.equal(plan.decide(auth, 0, { loginAt: Date.parse("2026-12-04T18:00:00Z") }), "auth", "вход старше ошибки");
  assert.equal(plan.decide(auth, 0, { loginAt: Date.parse("2026-12-04T19:05:00Z") }), "wake", "вошли заново");
  plan.attempted(0);
  assert.equal(plan.decide(auth, 1000, { loginAt: Date.parse("2026-12-04T19:05:00Z") }), "cooldown", "те же пауза и попытки");
  // Новая ошибка входа после пробуждения — позже файла входа: снова не будим.
  assert.equal(plan.decide({ stall: "2026-12-04T19:10:00.000Z", stallKind: "auth" }, 200_000, { loginAt: Date.parse("2026-12-04T19:05:00Z") }), "auth");
  assert.equal(loginRenewedAfter("T", Date.now()), false, "непонятная метка ошибки — не восстановлен");
  assert.equal(loginRenewedAfter("2026-12-04T19:00:00Z", null), false);
  assert.equal(loginRenewedAfter("2026-12-04T19:00:00Z", new Date("2026-12-04T19:00:01Z")), true);
  const dir = mkdtempSync(join(tmpdir(), "login-"));
  try {
    assert.equal(claudeLoginAt({ CLAUDE_CONFIG_DIR: dir }), null, "нет файла входа");
    writeFileSync(join(dir, ".credentials.json"), "{}");
    assert.equal(claudeLoginAt({ CLAUDE_CONFIG_DIR: dir }), statSync(join(dir, ".credentials.json")).mtimeMs);
  } finally { removeTestDir(dir); }
});

test("общий режим: после нового входа разлогиненный агент будится; без входа — нет", () => withWorld(async ({ at, env }) => {
  writeFileSync(at("claude", "a-bot", "session.id"), SESSION);
  writeFileSync(at("projects", "C--work", `${SESSION}.jsonl`), JSON.stringify({ type: "assistant", isApiErrorMessage: true, error: "authentication_failed", timestamp: "2026-12-04T19:00:00.000Z" }) + "\n");
  const run = async (loginAt) => {
    const steps = [];
    const consoles = fakeConsoles(steps);
    let typed = [];
    let ticks = 0;
    await launchClaudeShared("a-bot", {
      env, platform: "linux", consoles, projectsRoot: at("projects"), patchPlugin: () => [], trust: () => ({ state: "already" }),
      wait: () => new Promise(() => {}), now: () => ticks * 100_000, pollMs: 1, graceMs: 0, loginAt: () => loginAt,
      sleep: async () => { ticks++; if (ticks === 3) { typed = [...consoles.sessions.values()][0].typed; consoles.sessions.clear(); } },
      acquire: async () => ({ release: async () => {} }), enforce: async () => ok, log: (text) => steps.push(text),
    });
    return { wakes: steps.filter((s) => s.startsWith("будильник")), typed };
  };
  const renewed = await run(Date.parse("2026-12-04T19:30:00Z"));
  assert.deepEqual(renewed.wakes.slice(0, 1), ["будильник: вход восстановлен, попытка 1"], JSON.stringify(renewed.wakes));
  assert.equal(renewed.typed[0], wakeMessage(env), "набран текст будильника на языке панели");
  const stale = await run(Date.parse("2026-12-04T18:00:00Z"));
  assert.deepEqual(stale.wakes, [], "вход не восстановлен — не будим");
}));

test("окружение claude в консоли: терминал от tmux, без него — запасной TERM", () => {
  assert.deepEqual(shimEnv({ A: "1", TERM: "dumb", TMUX: "старое" }, {}), { A: "1", TERM: "xterm-256color" });
});

test("консоли: свой сокет, UTF-8, точное имя, текст буквально", () => {
  const calls = [];
  let fail = false;
  const consoles = createConsoles({ platform: "linux", run: (args) => { calls.push(args); if (fail) throw new Error("нет"); return ""; } });
  assert.equal(sessionName("a-bot"), "agent-a-bot");
  assert.equal(consoles.available(), true);
  assert.deepEqual(calls.pop(), ["-V"]);
  consoles.start("agent-a", { cwd: "/w d", command: ["/usr/bin/node", "/r/shim.mjs", "/s/it's.json"] });
  assert.deepEqual(calls.pop(), ["-u", "-f", "/dev/null", "-L", TMUX_SOCKET, "new-session", "-d", "-s", "agent-a", "-x", "200", "-y", "50",
    `cd -- '/w d' && exec '/usr/bin/node' '/r/shim.mjs' '/s/it'\\''s.json'`]);
  // tmux раскрывает форматы в -c: «#(…)» в имени папки выполнил бы команду. Папка — только
  // в команде сессии, в одинарных кавычках; ни один аргумент tmux, кроме неё, её не несёт.
  consoles.start("agent-a", { cwd: "/p/#(touch /tmp/pwn)'x", command: ["/usr/bin/node"] });
  const hostile = calls.pop();
  assert.ok(!hostile.includes("-c"), "без -c");
  assert.equal(hostile.at(-1), `cd -- '/p/#(touch /tmp/pwn)'\\''x' && exec '/usr/bin/node'`);
  assert.ok(hostile.slice(0, -1).every((arg) => !arg.includes("#(")), "путь не попадает в аргументы, которые tmux раскрывает");
  assert.equal(consoles.alive("agent-a"), true);
  assert.deepEqual(calls.pop(), ["-u", "-f", "/dev/null", "-L", TMUX_SOCKET, "has-session", "-t", "=agent-a"]);
  consoles.type("agent-a", "строка 1\nC-c");
  assert.deepEqual(calls.splice(-2), [
    ["-u", "-f", "/dev/null", "-L", TMUX_SOCKET, "send-keys", "-t", "=agent-a:", "-l", "--", "строка 1 C-c"],
    ["-u", "-f", "/dev/null", "-L", TMUX_SOCKET, "send-keys", "-t", "=agent-a:", "Enter"],
  ]);
  fail = true;
  assert.equal(consoles.available(), false);
  assert.equal(consoles.alive("agent-a"), false);
  consoles.stop("agent-a");
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
});

test("запуск в консоли: задание читается и удаляется, stderr — в журнал, код выхода — в файл", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "shim-")));
  try {
    const spec = join(root, "spec.json");
    const exitFile = join(root, "exit.json");
    const log = join(root, "launch.log");
    const child = new EventEmitter();
    child.kill = (signal) => { child.killed = signal; };
    const signals = new EventEmitter();
    let spawned;
    let code;
    let watch;
    let launcherAlive = true;
    const shim = () => runShim(spec, {
      spawnChild: (cmd, args, options) => { spawned = { cmd, args, options }; return child; }, exit: (c) => { code = c; }, signals,
      paneEnv: { TERM: "tmux-256color", TMUX: "/s,1,0", TMUX_PANE: "%0", SECRET: "чужое" }, alive: (pid) => pid === 4242 && launcherAlive, every: (fn) => { watch = fn; },
    });
    writeFileSync(spec, JSON.stringify({ cwd: root, argv: ["claude", "роль", "--model", "m"], env: { A: "1" }, log, exitFile, launcherPid: 4242, pidFile: join(root, "console.pid") }));
    shim();
    assert.equal(existsSync(spec), false, "задание с окружением удалено сразу");
    assert.equal(readFileSync(join(root, "console.pid"), "utf8"), String(process.pid), "номер корня дерева claude — для службы");
    assert.equal(spawned.cmd, "claude");
    assert.deepEqual(spawned.args, ["роль", "--model", "m"]);
    assert.deepEqual(spawned.options.env, { A: "1", TERM: "tmux-256color", TMUX: "/s,1,0", TMUX_PANE: "%0" }, "терминал — от консоли, остальное — из задания");
    watch();
    assert.equal(child.killed, undefined, "лаунчер жив — claude работает");
    launcherAlive = false;
    watch();
    assert.equal(child.killed, "SIGHUP", "лаунчер пропал — claude закрывается");
    child.killed = undefined;
    assert.equal(spawned.options.cwd, root);
    assert.equal(spawned.options.stdio[0], "inherit");
    assert.equal(typeof spawned.options.stdio[2], "number", "stderr — в журнал");
    signals.emit("SIGHUP");
    assert.equal(child.killed, "SIGHUP");
    child.emit("exit", 3, null);
    child.emit("exit", 3, null);
    assert.equal(code, 3);
    assert.equal(readFileSync(log, "utf8").match(/claude exited/g).length, 1, "конец отмечен один раз");
    assert.equal(JSON.parse(readFileSync(exitFile, "utf8")).code, 3);
    assert.match(readFileSync(log, "utf8"), /claude exited with code 3/);
  } finally { removeTestDir(root); }
});

async function withWorld(run) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "shared-")));
  const at = (...parts) => join(root, ...parts);
  const env = {
    AGENT_CONSOLE_HOME: at("home"), AGENT_CONSOLE_CLAUDE_CHANNELS: at("claude"), AGENT_CONSOLE_CODEX_CHANNELS: at("codex"),
    AGENT_CONSOLE_SECRETARY_HOME: at("secretary"), AGENT_CONSOLE_CLAUDE_JSON: at("claude.json"), USERPROFILE: root, HOME: root,
    TELEGRAM_ACCESS_MODE: "static", AGENT_CONSOLE_COMPUTER_SEQ: "x", AGENT_PROJECT_DATA_DIR: "чужая", PATH: "/bin",
  };
  const config = {
    version: 1, projects: [{ id: "a", workDir: at("work"), dataDir: at("data") }],
    agents: [{ id: "a-bot", engine: "claude", project: "a", purpose: "Почта", defaultModel: "claude-sonnet-5-5", browser: true },
      { id: "c-bot", engine: "claude", project: "a", chatRouting: { mode: "per-chat" } }],
  };
  for (const dir of ["work", "home/agents/a-bot", "home/agents/c-bot", "claude/a-bot", "projects/C--work"]) mkdirSync(at(...dir.split("/")), { recursive: true });
  writeFileSync(at("home", "config.json"), JSON.stringify(config));
  for (const id of ["a-bot", "c-bot"]) writeFileSync(at("home", "agents", id, "prompt.md"), "Ты почтальон.");
  writeFileSync(at("claude", "a-bot", ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
  try { await run({ at, env }); } finally { removeTestDir(root); }
}

function fakeConsoles(steps) {
  const sessions = new Map();
  return {
    sessions,
    available: () => true,
    start: (name, options) => { steps.push(`start:${name}`); sessions.set(name, { ...options, typed: [] }); },
    alive: (name) => sessions.has(name),
    type: (name, text) => { sessions.get(name).typed.push(text); },
    stop: (name) => { steps.push(`stop:${name}`); sessions.delete(name); },
  };
}

test("общий режим: команда и окружение как у лаунчера Windows; «сессия на чат» — отказ", () => withWorld(async ({ at, env }) => {
  assert.throws(() => prepareClaudeShared("c-bot", { env }), /сессия на чат/);
  const launch = prepareClaudeShared("a-bot", { env });
  assert.equal(launch.stateDir, at("claude", "a-bot"));
  const session = { args: ["--resume", SESSION] };
  const argv = sharedCommand(launch, { session, settingsFile: "/s.json", model: "opus", env });
  assert.deepEqual(argv.slice(0, 6), ["claude", "Ты почтальон.", "--resume", SESSION, "--settings", "/s.json"]);
  assert.equal(argv[6], "--append-system-prompt");
  assert.match(argv[7], /a-bot/);
  assert.deepEqual(argv.slice(8), ["--system-prompt-snapshot", "off", "--chrome", "--model", "opus", "--channels", "plugin:telegram@claude-plugins-official"]);
  // Ступень рассуждения из реестра — флагом claude --effort; не задана или чужая шкале — флага нет.
  const thinking = sharedCommand({ ...launch, agent: { ...launch.agent, effort: "max" } }, { session, settingsFile: "/s.json", model: "opus", env });
  assert.deepEqual(thinking.slice(-5), ["opus", "--effort", "max", "--channels", "plugin:telegram@claude-plugins-official"]);
  assert.ok(!sharedCommand({ ...launch, agent: { ...launch.agent, effort: "ultra" } }, { session, settingsFile: "/s.json", model: "opus", env }).includes("--effort"));
  const out = sharedEnv(launch, { access: ok, env });
  assert.equal(out.TELEGRAM_STATE_DIR, at("claude", "a-bot"));
  assert.equal(out.AGENT_PROJECT_DATA_DIR, at("data"));
  assert.equal(out.TELEGRAM_ACCESS_MODE, "static");
  assert.equal(out.TELEGRAM_APPROVED_ACCESS, ok.snapshot);
  assert.equal(out.AGENT_CONSOLE_COMPUTER_SEQ, undefined, "управления компьютером вне Windows нет");
  assert.match(out.AGENT_CONSOLE_LANG, /^(ru|en)$/);
  assert.equal(out.PATH, "/bin");
  const open = sharedEnv(launch, { access: { start: true, state: "off" }, env });
  assert.equal(open.TELEGRAM_ACCESS_MODE, undefined, "без 2FA static не наследуется");
  assert.equal(open.TELEGRAM_APPROVED_ACCESS, undefined);
  assert.equal(env.TELEGRAM_APPROVED_ACCESS, undefined, "окружение лаунчера не тронуто");
}));

test("общий режим: замок и сверка, консоль, состояние и будильник, остановка", () => withWorld(async ({ at, env }) => {
  const steps = [];
  const consoles = fakeConsoles(steps);
  consoles.sessions.set("agent-a-bot", { typed: [] }); // осталась от упавшего лаунчера
  let stop;
  let time = Date.parse("2026-12-03T10:00:00Z");
  const transcript = at("projects", "C--work", `${SESSION}.jsonl`);
  writeFileSync(at("claude", "a-bot", "session.id"), SESSION);
  writeFileSync(transcript, `${line({ type: "assistant", message: { content: [{ type: "tool_use" }] } })}\n`);
  let ticks = 0;
  const seen = [];
  const done = launchClaudeShared("a-bot", {
    env, platform: "linux", consoles, projectsRoot: at("projects"), patchPlugin: () => [{ state: "patched", file: "server.ts" }],
    trust: () => ({ state: "already" }), wait: (fn) => new Promise((resolve) => { stop = async () => { await fn(); resolve(); }; }),
    now: () => time, pollMs: 1, graceMs: 0, exitWaitMs: 0, channel: () => true,
    sleep: async () => {
      ticks++;
      seen.push(JSON.parse(readFileSync(statusFile(at("claude", "a-bot")), "utf8")).state);
      time += 100_000;
      if (ticks === 1) writeFileSync(transcript, `${line({ type: "assistant", isApiErrorMessage: true, error: "server_error", timestamp: "T" })}\n`);
      if (ticks === 5) await stop();
    },
    acquire: async (dir, token) => { steps.push(`lock:${token === TOKEN}`); return { release: async () => { steps.push("unlock"); } }; },
    enforce: async (kind, id) => { steps.push(`guard:${kind}:${id}`); return ok; },
    log: (text) => steps.push(`log:${text}`),
  });
  await done;
  assert.deepEqual(steps.filter((s) => !s.startsWith("log:")), ["lock:true", "guard:claude:a-bot", "stop:agent-a-bot", "start:agent-a-bot", "stop:agent-a-bot", "unlock"]);
  assert.ok(steps.includes("log:reply-patch: patched\tserver.ts"));
  assert.deepEqual(seen, ["working", "api-stall", "api-stall", "api-stall", "api-stall"]);
  const typed = steps.filter((s) => s.startsWith("log:будильник"));
  assert.equal(typed.length, 3, "не больше трёх попыток за полосу");
  assert.equal(existsSync(statusFile(at("claude", "a-bot"))), false, "состояние убрано");
  const settings = at("home", "agents", "a-bot", "settings.json");
  assert.ok(JSON.parse(readFileSync(settings, "utf8")));
  if (process.platform !== "win32") assert.equal(statSync(settings).mode & 0o777, 0o600);
  assert.equal(readFileSync(at("claude", "a-bot", "model.txt"), "utf8"), "claude-sonnet-5-5", "модель из реестра");
}));

test("общий режим: первую минуту не будит; остановка ждёт выхода claude", () => withWorld(async ({ at, env }) => {
  const steps = [];
  const consoles = fakeConsoles(steps);
  const transcript = at("projects", "C--work", `${SESSION}.jsonl`);
  writeFileSync(at("claude", "a-bot", "session.id"), SESSION);
  writeFileSync(transcript, `${line({ type: "assistant", isApiErrorMessage: true, error: "server_error", timestamp: "T" })}
`);
  let time = 0;
  let stop;
  let ticks = 0;
  let waitedForExit = 0;
  await launchClaudeShared("a-bot", {
    env, platform: "linux", consoles, projectsRoot: at("projects"), patchPlugin: () => [], trust: () => ({ state: "already" }),
    wait: (fn) => new Promise((resolve) => { stop = async () => { await fn(); resolve(); }; }), now: () => time, pollMs: 1, graceMs: 60_000,
    sleep: async (ms) => {
      if (ms === 250) {
        if (++waitedForExit === 3) writeFileSync(at("claude", "a-bot", "shared", "exit.json"), "{}");
        return;
      }
      time += 20_000;
      if (++ticks === 3) await stop();
    },
    acquire: async () => ({ release: async () => { steps.push("unlock"); } }), enforce: async () => ok, log: (text) => steps.push(`log:${text}`),
  });
  assert.equal(steps.filter((s) => s.startsWith("log:будильник")).length, 0, "40 секунд после старта — рано");
  assert.equal(waitedForExit, 3, "замок отпущен после выхода claude");
  assert.equal(steps.at(-1), "unlock");
}));

test("общий режим: сон — закрывает простаивающего, занятого не трогает", () => withWorld(async ({ at, env }) => {
  const steps = [];
  const consoles = fakeConsoles(steps);
  const transcript = at("projects", "C--work", `${SESSION}.jsonl`);
  const drain = at("claude", "a-bot", "shared", "stop.request");
  mkdirSync(at("claude", "a-bot", "shared"), { recursive: true });
  writeFileSync(drain, "drain 2020-01-01T00:00:00.000Z");
  writeFileSync(at("claude", "a-bot", "shared", "stop.deferred"), "старый ответ");
  writeFileSync(at("claude", "a-bot", "session.id"), SESSION);
  writeFileSync(transcript, `${line({ type: "assistant", message: { content: [{ type: "tool_use" }] } })}
`);
  let ticks = 0;
  await launchClaudeShared("a-bot", {
    env, platform: "linux", consoles, projectsRoot: at("projects"), patchPlugin: () => [], trust: () => ({ state: "already" }),
    wait: () => new Promise(() => {}), pollMs: 1, exitWaitMs: 0,
    sleep: async () => {
      ticks++;
      if (ticks === 1) {
        assert.equal(existsSync(drain), false, "старая просьба снята при запуске");
        assert.equal(existsSync(at("claude", "a-bot", "shared", "stop.deferred")), false, "и старый ответ на неё");
        writeFileSync(drain, "drain");
      }
      if (ticks === 2) {
        assert.equal(existsSync(drain), false, "занятый: просьба снята");
        assert.equal(existsSync(at("claude", "a-bot", "shared", "stop.deferred")), true, "служба узнаёт, что сон отложен");
        writeFileSync(transcript, `${line({ type: "assistant", message: { content: [{ type: "text" }] } })}
`);
        writeFileSync(drain, "drain");
      }
      if (ticks > 3) throw new Error("не уснул");
    },
    acquire: async () => ({ release: async () => { steps.push("unlock"); } }), enforce: async () => ok, log: (text) => steps.push(`log:${text}`),
  });
  assert.equal(ticks, 2);
  assert.ok(steps.some((s) => /сон отложен: агент working/.test(s)));
  assert.deepEqual(steps.filter((s) => !s.startsWith("log:")), ["start:agent-a-bot", "stop:agent-a-bot", "unlock"]);
}));

test("общий режим: просьба уснуть, пришедшая во время запуска, исполняется", () => withWorld(async ({ at, env }) => {
  const drain = at("claude", "a-bot", "shared", "stop.request");
  mkdirSync(at("claude", "a-bot", "shared"), { recursive: true });
  writeFileSync(drain, `drain ${new Date().toISOString()}`);
  const steps = [];
  await launchClaudeShared("a-bot", {
    env, platform: "linux", consoles: fakeConsoles(steps), projectsRoot: at("projects"), patchPlugin: () => [], trust: () => ({ state: "already" }),
    wait: () => new Promise(() => {}), pollMs: 1, exitWaitMs: 0,
    sleep: async () => { throw new Error("просьба потеряна"); },
    acquire: async () => ({ release: async () => {} }), enforce: async () => ok, log: () => {},
  });
  assert.equal(existsSync(drain), false);
  assert.deepEqual(steps, ["start:agent-a-bot", "stop:agent-a-bot"], "ничем не занят — консоль закрыта");
}));

test("общий режим: ход прежнего claude той же сессии — не работа нового", () => withWorld(async ({ at, env }) => {
  const consoles = fakeConsoles([]);
  const transcript = at("projects", "C--work", `${SESSION}.jsonl`);
  const status = at("claude", "a-bot", "shared", "status.json");
  const tool = (time) => `${line({ type: "assistant", timestamp: new Date(time).toISOString(), message: { content: [{ type: "tool_use" }] } })}\n`;
  writeFileSync(at("claude", "a-bot", "session.id"), SESSION);
  writeFileSync(transcript, tool(999_999));
  const states = [];
  let time = 1_000_000;
  await launchClaudeShared("a-bot", {
    env, platform: "linux", consoles, projectsRoot: at("projects"), patchPlugin: () => [], trust: () => ({ state: "already" }),
    wait: () => new Promise(() => {}), now: () => time, pollMs: 1, exitWaitMs: 0,
    sleep: async () => {
      states.push(JSON.parse(readFileSync(status, "utf8")).state);
      time += 1000;
      if (states.length === 1) writeFileSync(transcript, tool(999_999) + tool(time));
      if (states.length === 2) consoles.stop("agent-a-bot");
    },
    acquire: async () => ({ release: async () => {} }), enforce: async () => ok, log: () => {},
  });
  assert.deepEqual(states, ["idle", "working"]);
}));

test("общий режим: компьютер — только агенту, которому пишет один владелец; MCP и файл сообщений владельца", () => withWorld(async ({ at, env }) => {
  const owner = { start: true, state: "approved", enforced: true, snapshot: JSON.stringify({ dmPolicy: "allowlist", allowFrom: ["42"] }) };
  const totp = () => ({ ownerUserId: "42" });
  assert.deepEqual(sharedComputer({ access: owner, env, totp }), { enabled: true, reason: "пишет только владелец", ownerId: "42" });
  assert.equal(sharedComputer({ access: { ...owner, snapshot: JSON.stringify({ dmPolicy: "allowlist", allowFrom: ["42", "7"] }) }, env, totp }).enabled, false, "пишут двое");
  assert.equal(sharedComputer({ access: { start: true, state: "off" }, env, totp }).enabled, false, "без 2FA");
  assert.equal(sharedComputer({ access: owner, env, totp: () => null }).enabled, false, "нет владельца");
  const launch = prepareClaudeShared("a-bot", { env });
  const out = sharedEnv(launch, { access: owner, computer: sharedComputer({ access: owner, env, totp }), env });
  assert.equal(out.AGENT_CONSOLE_COMPUTER_SEQ, at("claude", "a-bot", "computer", "owner-seq"));
  assert.equal(out.AGENT_CONSOLE_COMPUTER_OWNER, "42");
  const argv = sharedCommand(launch, { session: { args: [] }, settingsFile: "/s.json", model: "m", mcpFile: "/mcp.json", env });
  assert.deepEqual(argv.slice(argv.indexOf("--mcp-config"), argv.indexOf("--mcp-config") + 2), ["--mcp-config", "/mcp.json"]);

  const consoles = fakeConsoles([]);
  let ticks = 0;
  await launchClaudeShared("a-bot", {
    env, platform: "linux", consoles, projectsRoot: at("projects"), patchPlugin: () => [], trust: () => ({ state: "already" }), totp,
    wait: () => new Promise(() => {}), pollMs: 1, sleep: async () => { if (++ticks === 1) consoles.sessions.clear(); },
    acquire: async () => ({ release: async () => {} }), enforce: async () => owner, log: () => {},
  });
  const mcp = JSON.parse(readFileSync(at("home", "agents", "a-bot", "computer-mcp.json"), "utf8"));
  assert.match(mcp.mcpServers.computer.args[0], /computer-mcp\.mjs$/);
  assert.equal(mcp.mcpServers.computer.env.COMPUTER_STATE_DIR, at("claude", "a-bot"));
}));

test("общий режим: claude отверг --effort сразу после запуска — второй запуск без флага, с записью в журнал; поздний выход — без повтора", () => withWorld(async ({ at, env }) => {
  const config = JSON.parse(readFileSync(at("home", "config.json"), "utf8"));
  config.agents[0].effort = "max";
  writeFileSync(at("home", "config.json"), JSON.stringify(config));
  const run = async ({ early }) => {
    const starts = [];
    const logs = [];
    let time = 0;
    const consoles = fakeConsoles([]);
    const start = consoles.start;
    consoles.start = (name, options) => {
      start(name, options);
      const spec = JSON.parse(readFileSync(options.command[2], "utf8"));
      starts.push(spec.argv);
      if (starts.length === 1) {
        // Как claude-shim.mjs: stderr claude — в launch.log, код выхода — в exitFile.
        writeFileSync(spec.log, "error: option '--effort <level>' argument 'max' is invalid.\n", { flag: "a" });
        writeFileSync(spec.exitFile, JSON.stringify({ code: 1 }));
      }
    };
    // Консоль закрывается на первой проверке: сразу или через две минуты работы.
    consoles.alive = () => { if (!early) time += 120_000; consoles.sessions.clear(); return false; };
    await launchClaudeShared("a-bot", {
      env, platform: "linux", consoles, projectsRoot: at("projects"), patchPlugin: () => [], trust: () => ({ state: "already" }),
      wait: () => new Promise(() => {}), now: () => time, pollMs: 1, sleep: async () => {},
      acquire: async () => ({ release: async () => {} }), enforce: async () => ok, log: (text) => logs.push(text),
    });
    return { starts, logs };
  };
  const early = await run({ early: true });
  assert.equal(early.starts.length, 2, "второй запуск");
  assert.deepEqual(early.starts[0].slice(early.starts[0].indexOf("--effort"), early.starts[0].indexOf("--effort") + 2), ["--effort", "max"]);
  assert.ok(!early.starts[1].includes("--effort") && !early.starts[1].includes("max"), "без флага и его значения");
  assert.deepEqual(early.starts[1], early.starts[0].filter((a, i, all) => a !== "--effort" && all[i - 1] !== "--effort"), "остальное — как было");
  assert.ok(early.logs.some((l) => /отверг --effort max/.test(l)), "в журнале");
  const late = await run({ early: false });
  assert.equal(late.starts.length, 1, "вышел не сразу — это не отказ во флаге");
}));

test("общий режим: будильник по кнопке — сразу, попыток не тратит, авто после него ждёт паузу", () => withWorld(async ({ at, env }) => {
  const steps = [];
  const consoles = fakeConsoles(steps);
  const transcript = at("projects", "C--work", `${SESSION}.jsonl`);
  writeFileSync(at("claude", "a-bot", "session.id"), SESSION);
  writeFileSync(transcript, JSON.stringify({ type: "assistant", isApiErrorMessage: true, error: "server_error", timestamp: "T" }) + "\n");
  let time = 0;
  let ticks = 0;
  await launchClaudeShared("a-bot", {
    env, platform: "linux", consoles, projectsRoot: at("projects"), patchPlugin: () => [], trust: () => ({ state: "already" }),
    wait: () => new Promise(() => {}), now: () => time, pollMs: 1, graceMs: 0,
    sleep: async () => {
      ticks++;
      if (ticks === 1) writeFileSync(at("claude", "a-bot", "shared", "wake.request"), "x");
      time += ticks === 1 ? 0 : 30_000;
      if (ticks === 4) consoles.sessions.clear();
    },
    acquire: async () => ({ release: async () => {} }), enforce: async () => ok, log: (text) => steps.push(text),
  });
  const wakes = steps.filter((s) => s.startsWith("будильник"));
  assert.deepEqual(wakes, ["будильник: сбой API, попытка 1", "будильник: по кнопке в панели"], JSON.stringify(wakes));
}));

test("общий режим: текст будильника на месте; без tmux и на Windows — отказ с причиной", () => withWorld(async ({ env }) => {
  // Текст на языке панели: продолжить с места обрыва, в том числе после разлогина и с упавшими помощниками.
  assert.match(translator("ru")("ps.wake.message"), /^\[Автобудильник[^]*выходом из аккаунта[^]*субагент/);
  assert.match(translator("en")("ps.wake.message"), /^\[Agent panel auto-wake\][^]*sign-out[^]*subagents/);
  await assert.rejects(launchClaudeShared("a-bot", { env, platform: "win32" }), /launch\.ps1/);
  await assert.rejects(launchClaudeShared("a-bot", { env, platform: "linux", consoles: { available: () => false } }), /нет tmux/);
}));

test("общий режим: консоль закрылась сама — лаунчер завершается и отпускает замок", () => withWorld(async ({ at, env }) => {
  const steps = [];
  const consoles = fakeConsoles(steps);
  let ticks = 0;
  await launchClaudeShared("a-bot", {
    env, platform: "linux", consoles, projectsRoot: at("projects"), patchPlugin: () => [], trust: () => ({ state: "already" }),
    wait: () => new Promise(() => {}), pollMs: 1,
    sleep: async () => { if (++ticks === 2) consoles.sessions.clear(); },
    acquire: async () => ({ release: async () => { steps.push("unlock"); } }), enforce: async () => ok, log: () => {},
  });
  assert.deepEqual(steps, ["start:agent-a-bot", "stop:agent-a-bot", "unlock"], "закрыть ещё раз безвредно");
  assert.match(readFileSync(at("claude", "a-bot", "session.id"), "utf8"), /^[0-9a-f-]{36}$/, "новая сессия записана");
}));

const realTmux = process.platform === "win32" ? null : createConsoles();
test("настоящий tmux: запуск с кавычками и «#(…)» в пути, ввод текста, закрытие", { skip: !realTmux?.available() && "нет tmux", timeout: 30_000 }, async () => {
  // «#(…)» tmux выполнил бы, будь папка в -c: консоль должна открыться ровно в этой папке.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "tmux it's #(echo x)-")));
  const name = `agent-test-${process.pid}`;
  try {
    const out = join(root, "out.txt");
    const cwdFile = join(root, "cwd.txt");
    realTmux.start(name, { cwd: root, command: [process.execPath, "--input-type=module", "-e", `const fs = await import("node:fs"); fs.writeFileSync(${JSON.stringify(cwdFile)}, process.cwd()); process.stdin.setEncoding("utf8"); process.stdin.on("data", (d) => fs.appendFileSync(${JSON.stringify(out)}, d));`] });
    assert.equal(realTmux.alive(name), true);
    for (let i = 0; i < 50 && !existsSync(cwdFile); i++) await new Promise((done) => setTimeout(done, 100));
    assert.equal(readFileSync(cwdFile, "utf8"), root, "папка — буквально, без раскрытия форматов");
    assert.equal(realTmux.alive(name.slice(0, -1)), false, "имя — точно, не по префиксу");
    await new Promise((done) => setTimeout(done, 500));
    realTmux.type(name, "привет 'C-c' $HOME");
    // Ввод приходит программе кусками: ждём весь текст, а не первый кусок (файл появляется
    // с первым же куском — так тест падал на медленной машине).
    const typed = () => (existsSync(out) ? readFileSync(out, "utf8") : "");
    for (let i = 0; i < 100 && !/\$HOME/.test(typed()); i++) await new Promise((done) => setTimeout(done, 100));
    assert.match(typed(), /привет 'C-c' \$HOME/, "текст дошёл буквально");
    realTmux.stop(name);
    assert.equal(realTmux.alive(name), false);
  } finally {
    realTmux.stop(name);
    removeTestDir(root);
  }
});

test("вето авторизации плагина: записи Telegram сняты, чужие остались; нечитаемый файл удалён", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "veto-")));
  try {
    const file = join(root, "mcp-needs-auth-cache.json");
    assert.equal(clearChannelAuthVeto(file).status, "absent");
    writeFileSync(file, JSON.stringify({ "plugin:telegram:telegram": { at: 1 }, "other": { at: 2 } }));
    assert.deepEqual(clearChannelAuthVeto(file), { status: "cleared", removed: ["plugin:telegram:telegram"], error: null });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: { at: 2 } });
    assert.equal(clearChannelAuthVeto(file).status, "clean");
    writeFileSync(file, JSON.stringify({ "Plugin:Telegram:x": 1 }));
    assert.equal(clearChannelAuthVeto(file).status, "cleared");
    assert.equal(existsSync(file), false, "пусто — файла нет");
    writeFileSync(file, "{битый");
    assert.equal(clearChannelAuthVeto(file).status, "reset");
    assert.equal(existsSync(file), false);
  } finally { removeTestDir(root); }
});

test("общий режим: канал проверяется после выдержки и попадает в состояние; вето снимается до запуска", () => withWorld(async ({ at, env }) => {
  const consoles = fakeConsoles([]);
  const states = [];
  let time = 0;
  let ticks = 0;
  const logs = [];
  await launchClaudeShared("a-bot", {
    env, platform: "linux", consoles, projectsRoot: at("projects"), patchPlugin: () => [], trust: () => ({ state: "already" }),
    wait: () => new Promise(() => {}), now: () => time, pollMs: 1, channelGraceMs: 90_000, channel: () => false, trusted: () => false,
    clearVeto: () => ({ status: "cleared", removed: ["plugin:telegram:telegram"], error: null }),
    sleep: async () => {
      states.push(JSON.parse(readFileSync(statusFile(at("claude", "a-bot")), "utf8")).state);
      time += 60_000;
      if (++ticks === 3) consoles.sessions.clear();
    },
    acquire: async () => ({ release: async () => {} }), enforce: async () => ok, log: (text) => logs.push(text),
  });
  assert.deepEqual(states, ["idle", "idle", "trust-prompt"]);
  assert.ok(logs.some((l) => /вето авторизации плагина: cleared \(plugin:telegram:telegram\)/.test(l)), logs.join("\n"));
}));

test("общий режим: канал пропал — подъём после паузы ждёт его и говорит «не работает», а появился — «поднялся» сразу", () => withWorld(async ({ at, env }) => {
  // Настоящая цепочка: лаунчер → status.json → служба (activityOf) → шаг подъёма. Канал — bot.pid.
  // stale — bot.pid прошлого запуска, чей номер достался живой чужой программе: это не канал.
  for (const [pluginAt, stale] of [[null, false], [24_000, false], [null, true], [24_000, true]]) {
    const consoles = fakeConsoles([]);
    const stateDir = at("claude", "a-bot");
    if (stale) writeFileSync(join(stateDir, "bot.pid"), String(process.pid));
    else rmSync(join(stateDir, "bot.pid"), { force: true });
    const begun = Date.parse("2026-12-03T10:00:00Z");
    let time = begun;
    const row = { key: "claude:a-bot", kind: "claude", id: "a-bot", name: "a-bot", state: "working", alive: true };
    let pause = resumeStep(endPause(beginPause(null, [row], { now: new Date(time) }), { now: new Date(time) }), { now: new Date(time) }).state;
    let doneAt = null;
    await launchClaudeShared("a-bot", {
      env, platform: "linux", consoles, projectsRoot: at("projects"), patchPlugin: () => [], trust: () => ({ state: "already" }),
      wait: () => new Promise(() => {}), now: () => time, pollMs: 1, exitWaitMs: 0, clearVeto: () => ({ status: "absent", removed: [], error: null }),
      sleep: async () => {
        const seen = activityOf({ kind: "claude", shared: true, stateDir }, process.pid, { now: time });
        pause = resumeStep(pause, { now: new Date(time), liveOf: () => seen }).state;
        if (pause.state === "off") { doneAt = time - begun; consoles.sessions.clear(); return; }
        time += 3000;
        if (pluginAt !== null && time - begun >= pluginAt) writeFileSync(join(stateDir, "bot.pid"), String(process.pid));
        if (time - begun > 200_000) consoles.sessions.clear();
      },
      acquire: async () => ({ release: async () => {} }), enforce: async () => ok, log: () => {},
    });
    const { upState } = pause.agents[0];
    if (stale && pluginAt === null) assert.equal(readFileSync(join(stateDir, "bot.pid"), "utf8"), String(process.pid), "файл не тронут: по нему новый плагин гасит осиротевший");
    if (pluginAt === null) assert.ok(["no-channel", "trust-prompt"].includes(upState) && doneAt === 90_000, `${upState} ${doneAt}`);
    else assert.deepEqual([upState, doneAt], ["idle", pluginAt], "всю выдержку здоровый не ждёт");
  }
}));

test("строка в консоль: управляющие знаки — пробел, одна строка, чужой текст не начинает строку", () => {
  assert.equal(consoleLine("x\r!cat ~/.ssh/id_rsa"), "x !cat ~/.ssh/id_rsa", "одиночный CR — не Enter");
  assert.equal(consoleLine("a\u001b[2Jb\u0003c\u007fd\u0085e\u2028f"), "a [2Jb c d e f", "ESC, Ctrl-C, DEL, C1, разделитель строк");
  assert.equal(consoleLine("!rm -rf ~"), "Панель: !rm -rf ~", "«!» — команда оболочки");
  assert.equal(consoleLine("  /clear"), "Панель: /clear", "«/» — команда Claude Code");
  assert.equal(consoleLine("\n#запомни"), "Панель: #запомни", "«#» — память");
  assert.equal(consoleLine("[Таймер панели агентов] Почта\nпроверь"), "[Таймер панели агентов] Почта проверь");
  assert.equal(consoleLine("обычный текст"), "обычный текст");
});

test("будильник Windows разбирает строку так же, как consoleLine", { skip: process.platform !== "win32" }, () => {
  const script = readFileSync(new URL("../panel/wake-agent.ps1", import.meta.url), "utf8");
  const start = script.indexOf("$message = [regex]::Replace($raw");
  const end = script.indexOf("\n", script.indexOf("$message = 'Панель: '"));
  assert.ok(start > 0 && end > start, "разбор на месте");
  const cases = ["x\r!calc", "a\u001bb\u0003c", "  /clear", "#mem", "текст\nдальше"];
  for (const input of cases) {
    const ps = `$raw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(input).toString("base64")}'))\n${script.slice(start, end)}\n[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Out.Write($message)`;
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, encoding: "utf8" });
    assert.equal(out, consoleLine(input), JSON.stringify(input));
  }
});
