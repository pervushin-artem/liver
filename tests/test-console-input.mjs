// Ввод строк в консоли агентов из Node: порядок одного ввода и его итог (console-core/console-line.mjs),
// учёт до квитанции (console-input.mjs), консоли Windows — держатель или помощник wake-agent.ps1
// (platform/consoles-win.mjs). Имена файлов и паузы — те же, что у супервизора PowerShell. На Windows
// помощник печатает по-настоящему — в скрытую консоль отдельного процесса; на Linux и macOS — в свой tmux.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { HOLDER_STATUS_FILE, holderDir } from "../console-core/agent-launchers.mjs";
import { IN_FLIGHT_MS, RECEIPT_FRESH_MS, createConsoleInputs } from "../console-core/console-input.mjs";
import { CLEAR_DELAY_MS, ENTER_DELAY_MS, READY_MS, inputFiles, isReceiptPath, refusalOf, typeOnce } from "../console-core/console-line.mjs";
import { PROTOCOL } from "../console-core/holder-protocol.mjs";
import { createConsoles } from "../console-core/platform/consoles.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { startApart } from "../console-core/platform/start-process.mjs";
import { turnByKey } from "../console-core/queues.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { pidGone, removeTestDir } from "./helpers/cleanup.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const WINDOWS = process.platform === "win32";
const KEYS = ["schedule|a-bot|Утро", "timer|a-bot|e1,e2", "wake|a-bot|2026-01-01T00:00:00.000Z"];

async function withDir(fn) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-input-")));
  try { return await fn(dir); } finally { removeTestDir(dir); }
}
const age = (file, ms) => { const at = new Date(Date.now() - ms); utimesSync(file, at, at); };
const quick = { pause: async () => {} };

test("файл ввода и квитанция: имя — из хэша ключа, квитанция узнаётся, чужой путь — нет", () => {
  const { file, receipt } = inputFiles(tmpdir(), KEYS[0]);
  assert.equal(file, join(tmpdir(), "panel-prompt-f7c246e9af46365e4c679edc.txt"));
  assert.equal(receipt, `${file}.sent`);
  assert.equal(isReceiptPath(receipt), true);
  for (const bad of ["", null, file, `${receipt}x`, "\\\\server\\share\\panel-prompt-000000000000000000000000.txt.sent", "panel-prompt-000000000000000000000000.txt.sent", join(tmpdir(), "notes.txt.sent")]) {
    assert.equal(isReceiptPath(bad), false, String(bad));
  }
});

test("супервизор PowerShell называет файлы так же (исполнением)", { skip: !WINDOWS && "только Windows" }, () => {
  const script = [
    "$ErrorActionPreference = 'Stop'", "[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false",
    `. '${join(REPO, "panel", "console-input.ps1").replaceAll("'", "''")}'`,
    ...KEYS.map((key) => `(Get-ConsoleInputPaths 'C:\\a' ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(key).toString("base64")}')))).Receipt`),
  ].join("\n");
  const out = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8", env: windowsPowerShellEnv(process.env), windowsHide: true, timeout: 120_000,
  });
  assert.deepEqual(out.trim().split(/\r?\n/), KEYS.map((key) => inputFiles("C:\\a", key).receipt));
});

test("паузы ввода и давность квитанции — те же, что у PowerShell", () => {
  const wake = readFileSync(join(REPO, "panel", "wake-agent.ps1"), "utf8");
  assert.ok(wake.includes(`::Send($ProcessId, $message, ${ENTER_DELAY_MS})`), "пауза перед Enter");
  assert.ok(wake.includes(`Thread.Sleep(${CLEAR_DELAY_MS});`), "пауза после стирания строки");
  assert.match(wake, new RegExp(`\\$wait = ${READY_MS}\\b[^]*?if \\(\\$NotAfter\\) \\{ \\$wait = [^\\n]*Get-WakeDeadline \\$NotAfter[^]*?\\$line\\.Wait\\(\\$wait\\)`), "ожидание ответа, простаивает ли агент, — не дольше срока ввода");
  const queue = readFileSync(join(REPO, "panel", "console-input.ps1"), "utf8");
  assert.match(queue, new RegExp(`consoleInputReceiptHours = ${RECEIPT_FRESH_MS / 3600_000}\\b`));
  assert.match(queue, new RegExp(`consoleInputInFlightSeconds = ${IN_FLIGHT_MS / 1000}\\b`));
  const lockSeconds = Number(/\[int\]\$LockWaitSeconds = (\d+)/.exec(wake)[1]);
  assert.ok(IN_FLIGHT_MS > (lockSeconds + 60) * 1000, "чужой ввод ждут дольше, чем помощник — замок консоли");
});

/** Клавиши с журналом; fail — на каком шаге и чем ответить. */
function keys(fail = {}) {
  const log = [];
  const step = (name) => (value) => { if (fail[name]) throw fail[name]; log.push(value === undefined ? name : `${name}:${value}`); };
  return { log, refusal: () => fail.refusal?.(log) ?? "", clear: step("clear"), text: step("text"), enter: step("enter") };
}

test("один ввод: стереть, текст, Enter, квитанция; без Enter — «не вышло», неясный Enter — «неизвестно»", () => withDir(async (dir) => {
  const receipt = join(dir, "r");
  const type = (k, options) => typeOnce(k, { text: "строка\n1", ...options }, quick);
  const good = keys();
  assert.deepEqual(await type(good, { receipt }), { result: "typed", problem: "" });
  assert.deepEqual(good.log, ["clear", "text:строка 1", "enter"]);
  assert.ok(existsSync(receipt));
  const again = keys();
  assert.equal((await type(again, { receipt })).result, "typed");
  assert.deepEqual(again.log, [], "квитанция есть — второй раз не печатается");
  const at = async (options, fail) => { const k = keys(fail); const { result } = await type(k, options); return [result, k.log.includes("enter")]; };
  assert.deepEqual(await at({ notAfter: new Date(Date.now() - 1000).toISOString() }), ["failed", false], "поздно");
  assert.deepEqual(await at({ notAfter: "не время" }), ["failed", false]);
  assert.deepEqual(await at({ notAfter: new Date(Date.now() + 60_000).toISOString() }), ["typed", true]);
  assert.deepEqual(await at({ text: " \u0000 " }), ["failed", false], "пустая строка");
  assert.deepEqual(await at({}, { refusal: () => "нет агента" }), ["failed", false]);
  assert.deepEqual(await at({}, { refusal: (log) => (log.includes("text:строка 1") ? "агент вышел" : "") }), ["failed", false], "вышел, пока печатали, — Enter не нажат");
  assert.deepEqual(await at({}, { text: new Error("нет") }), ["failed", false]);
  assert.deepEqual(await at({}, { enter: Object.assign(new Error("нет"), { refused: true }) }), ["failed", false]);
  assert.deepEqual(await at({}, { enter: new Error("срок") }), ["unknown", false]);
}));

test("один ввод: простаивает ли агент, спрашивают прямо перед печатью; срок сверяется и после ответа", async () => {
  const idle = keys();
  idle.ready = async () => { idle.log.push("ready"); return ""; };
  assert.equal((await typeOnce(idle, { text: "x" }, quick)).result, "typed");
  assert.deepEqual(idle.log, ["ready", "clear", "text:x", "enter"]);
  const busy = keys();
  busy.ready = async () => "занят";
  assert.deepEqual(await typeOnce(busy, { text: "x" }, quick), { result: "failed", problem: "занят" });
  const slow = keys();
  let time = 1000;
  slow.ready = async () => { time = 3000; return ""; };
  assert.equal((await typeOnce(slow, { text: "x", notAfter: new Date(2000).toISOString() }, { ...quick, now: () => time })).result, "failed", "ответ пришёл после срока");
  // Срок один на всё до печати: молчащего ready после него не ждут — просящий счёл бы исход неясным.
  const mute = keys();
  mute.ready = () => new Promise(() => {});
  const since = Date.now();
  assert.match((await typeOnce(mute, { text: "x", notAfter: new Date(since + 50).toISOString() }, quick)).problem, /too late/);
  assert.ok(Date.now() - since < READY_MS / 2);
  assert.deepEqual([busy.log, slow.log, mute.log], [[], [], []]);
  assert.match(await refusalOf(() => new Promise(() => {}), { ms: 20 }), /no answer/, "источник молчит — очередь консоли не стоит вечно");
});

test("очередь по ключу: один ключ — по порядку, разные — разом; пустой ключ забыт", async () => {
  const inTurn = turnByKey();
  const log = [];
  const job = (key, name, ms) => inTurn(key, async () => { log.push(`+${name}`); await sleep(ms); log.push(`-${name}`); return name; });
  const failing = inTurn("a", async () => { throw new Error("сбой"); });
  assert.deepEqual(await Promise.all([failing.catch((e) => e.message), job("a", "a1", 60), job("a", "a2", 1), job("b", "b1", 1)]), ["сбой", "a1", "a2", "b1"]);
  assert.ok(log.indexOf("+a2") > log.indexOf("-a1"), log.join(" "));
  assert.ok(log.indexOf("-b1") < log.indexOf("-a1"), log.join(" "));
});

// --- учёт до квитанции ------------------------------------------------------------------------

/** Учёт с подставленными консолями: answers — ответы input по очереди; часы — t.now. */
function tracked(answers) {
  const t = { now: Date.now(), calls: [], log: [] };
  t.consoles = { async input(agent, text, options) { t.calls.push({ agent, text, ...options }); const a = answers.shift(); if (a instanceof Error) throw a; return typeof a === "function" ? a(options) : a; } };
  t.make = () => createConsoleInputs({ consoles: t.consoles, now: () => t.now, log: (line) => t.log.push(line) });
  t.inputs = t.make();
  return t;
}
const TYPED = ({ dir, key }) => { writeFileSync(inputFiles(dir, key).receipt, "x"); return { result: "typed", problem: "" }; };
const FAILED = { result: "failed", problem: "занято" };

test("ввод: печатается → напечатан → подтверждён; пока идёт — второй попытки нет", () => withDir(async (dir) => {
  const t = tracked([TYPED]);
  const agent = { id: "a-bot" };
  assert.equal(t.inputs.state("k"), "none");
  assert.equal(t.inputs.start("k", agent, dir, "текст", { notAfter: "2030-01-01T00:00:00Z" }), "pending");
  assert.equal(t.inputs.start("k", agent, dir, "текст"), "pending");
  assert.equal(t.inputs.state("k"), "pending");
  await t.inputs.settled();
  assert.deepEqual(t.calls, [{ agent, text: "текст", dir, key: "k", notAfter: "2030-01-01T00:00:00Z", ready: null }]);
  assert.equal(t.inputs.state("k"), "sent");
  assert.equal(t.inputs.state("k"), "none");
  assert.equal(t.inputs.start("k", agent, dir, "текст"), "sent", "отметка источника не записалась — квитанция держит ответ");
  assert.equal(t.make().start("k", agent, dir, "текст"), "sent", "и после перезапуска службы");
  t.inputs.confirm("k", dir);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(t.calls.length, 1);
}));

test("неудача: пауза 10 с, 20 с…, текст — прежний, причина видна", () => withDir(async (dir) => {
  const t = tracked([FAILED, FAILED, TYPED]);
  t.inputs.start("k", {}, dir, "первый");
  await t.inputs.settled();
  assert.equal(t.inputs.state("k"), "failed");
  assert.equal(t.inputs.problem("k"), "занято");
  assert.equal(t.inputs.state("k"), "waiting");
  t.now += 9_999;
  assert.equal(t.inputs.start("k", {}, dir, "второй"), "waiting");
  t.now += 1;
  assert.equal(t.inputs.state("k"), "ready");
  t.inputs.pass();
  assert.equal(t.inputs.start("k", {}, dir, "второй"), "pending");
  await t.inputs.settled();
  assert.equal(t.inputs.state("k"), "failed");
  t.now += 19_999;
  assert.equal(t.inputs.state("k"), "waiting");
  t.now += 1;
  t.inputs.pass();
  t.inputs.start("k", {}, dir, "третий");
  await t.inputs.settled();
  assert.equal(t.inputs.state("k"), "sent");
  assert.deepEqual(t.calls.map((c) => c.text), ["первый", "первый", "первый"]);
}));

test("исход неясен: сам не повторяется — ни позже, ни после перезапуска; решает источник", () => withDir(async (dir) => {
  const t = tracked([{ result: "unknown", problem: "нет ответа" }, TYPED, new Error("сломалось")]);
  t.inputs.start("k", {}, dir, "текст");
  await t.inputs.settled();
  assert.equal(t.inputs.state("k"), "unknown");
  t.now += 3600_000;
  assert.equal(t.inputs.start("k", {}, dir, "текст"), "unknown");
  const next = t.make();
  t.now = Date.now();
  assert.equal(next.start("k", {}, dir, "текст"), "unknown");
  assert.equal(next.state("k"), "unknown");
  assert.equal(next.problem("k"), "нет ответа", "причина — из пометки");
  assert.equal(t.calls.length, 1);
  next.drop("k");
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(next.start("k", {}, dir, "текст"), "pending", "источник отказался — новый ввод");
  await next.settled();
  assert.equal(next.state("k"), "sent");
  next.pass();
  next.start("other", {}, dir, "текст");
  await next.settled();
  assert.equal(next.state("other"), "unknown", "консоль бросила исключение — где, неизвестно");
}));

test("прежняя служба: её помощник ещё печатает — ждём; старая квитанция и мусор — не ответ", () => withDir(async (dir) => {
  const t = tracked([TYPED, TYPED]);
  const { file, receipt } = inputFiles(dir, "k");
  writeFileSync(file, "текст");
  assert.equal(t.inputs.start("k", {}, dir, "текст"), "pending");
  assert.equal(t.calls.length, 0);
  age(file, IN_FLIGHT_MS + 5_000);
  writeFileSync(receipt, "x");
  age(receipt, RECEIPT_FRESH_MS + 60_000);
  const [old, fresh, foreign] = ["panel-prompt-old.txt", "panel-prompt-fresh.txt", "notes.txt"].map((name) => join(dir, name));
  for (const name of [old, fresh, foreign]) writeFileSync(name, "");
  for (const name of [old, foreign]) age(name, 25 * 3600_000);
  assert.equal(t.inputs.start("k", {}, dir, "текст"), "pending");
  await t.inputs.settled();
  assert.equal(t.calls.length, 1);
  assert.deepEqual([existsSync(old), existsSync(fresh), existsSync(foreign)], [false, true, true]);
}));

test("в агента печатают от имени прежней службы — ждут все ключи, пока та не кончит или не выйдет срок", () => withDir(async (dir) => {
  const names = [inputFiles(dir, "чужой ключ").file, join(dir, `panel-prompt-${"0".repeat(32)}.txt`)];
  for (const [i, file] of names.entries()) {
    const t = tracked([TYPED, TYPED]);
    const start = (key) => { t.inputs.pass(); return t.inputs.start(key, {}, dir, "текст"); };
    writeFileSync(file, "чужое");
    assert.equal(start(`a${i}`), "waiting");
    assert.equal(t.calls.length, 0);
    writeFileSync(`${file}.sent`, "x");
    assert.equal(start(`a${i}`), "pending", "напечатано — можно");
    await t.inputs.settled();
    removeTestDir(`${file}.sent`);
    assert.equal(start(`b${i}`), "waiting");
    age(file, IN_FLIGHT_MS + 5_000);
    assert.equal(start(`b${i}`), "pending", "столько ввод не идёт");
    await t.inputs.settled();
  }
}));

test("на агента — один новый ввод за проход и не раньше конца прежнего; другому агенту не мешает", () => withDir(async (dir) => {
  const [one, two] = ["a", "b"].map((name) => join(dir, name));
  for (const at of [one, two]) mkdirSync(at);
  let finish;
  const t = tracked([(options) => new Promise((done) => { finish = () => done(TYPED(options)); }), TYPED, TYPED]);
  assert.equal(t.inputs.start("k1", {}, one, "x"), "pending");
  assert.equal(t.inputs.start("k2", {}, one, "x"), "waiting");
  assert.equal(t.inputs.start("k3", {}, two, "x"), "pending");
  t.inputs.pass();
  assert.equal(t.inputs.start("k2", {}, one, "x"), "waiting", "первый ещё печатается");
  finish();
  await t.inputs.settled();
  assert.equal(t.inputs.start("k2", {}, one, "x"), "pending");
  await t.inputs.settled();
  assert.deepEqual(t.calls.map((c) => c.key), ["k1", "k3", "k2"]);
}));

test("источник отказался посреди печати: файлы убраны, когда попытка кончилась", () => withDir(async (dir) => {
  let finish;
  const t = tracked([(options) => new Promise((done) => { finish = () => done(TYPED(options)); })]);
  t.inputs.start("k", {}, dir, "текст");
  t.inputs.drop("k");
  assert.equal(t.inputs.state("k"), "pending");
  finish();
  await t.inputs.settled();
  assert.equal(t.inputs.state("k"), "none");
  assert.deepEqual(readdirSync(dir), []);
}));

// --- консоли Windows ---------------------------------------------------------------------------

const AGENT = { kind: "claude", id: "a-bot", process: { pid: 501, created: 1_700_000_000_123.4 }, launcher: { pid: 500 }, inLiver: false };
/** Консоли Windows с подставленным помощником: answer(аргументы) → { status, stdout, error }. */
function windows(dir, answer, options = {}) {
  const calls = [];
  const env = { AGENT_CONSOLE_HOME: join(dir, "home") };
  const run = async (program, args, given) => {
    const value = (name) => args[args.indexOf(name) + 1];
    calls.push({ program, args, given, text: readFileSync(value("-MessagePath"), "utf8") });
    return { status: 1, stdout: "", error: null, ...answer({ receipt: value("-ReceiptPath") }) };
  };
  return { calls, env, consoles: createConsoles({ platform: "win32", env, run, alive: () => true, ...options }) };
}

test("Windows, вкладка: помощник получает номер и время процесса, свой файл и срок; файл убран", () => withDir(async (dir) => {
  const { consoles, calls, env } = windows(dir, () => ({ status: 0 }));
  assert.equal(consoles.available(), true);
  const { file, receipt } = inputFiles(dir, "k");
  assert.deepEqual(await consoles.input(AGENT, "привет\nмир", { dir, key: "k" }), { result: "typed", problem: "" });
  const [{ args, text, given }] = calls;
  assert.equal(text, "привет\nмир", "строку разбирает помощник");
  for (const [name, value] of [["-ProcessId", "501"], ["-StartedAt", "1700000000123"], ["-MessagePath", file], ["-ReceiptPath", receipt], ["-LogPath", join(env.AGENT_CONSOLE_HOME, "wake.log")]]) {
    assert.equal(args[args.indexOf(name) + 1], value, name);
  }
  const limit = Date.parse(args[args.indexOf("-NotAfter") + 1]) - Date.now();
  assert.ok(limit > 0 && limit <= given.timeout, "после срока помощника не печатает и он");
  assert.equal(existsSync(file), false);
  const soon = new Date(Date.now() + 5000).toISOString();
  await consoles.input(AGENT, "x", { dir, key: "k2", notAfter: soon });
  assert.equal(calls[1].args[calls[1].args.indexOf("-NotAfter") + 1], soon, "срок источника раньше — действует он");
}));

test("Windows, вкладка: отказ помощника — «не вышло», замолчал посреди печати — «неизвестно», квитанция — напечатано", () => withDir(async (dir) => {
  const killed = Object.assign(new Error("Command failed"), { killed: true });
  const cases = [
    [{ status: 1 }, "failed"], [{ status: 1, stdout: "typing\r\nfailed\r\n" }, "failed"],
    [{ status: null, error: killed }, "failed"], [{ status: null, error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) }, "failed"],
    [{ status: null, error: killed, stdout: "typing\r\n" }, "unknown"], [{ status: 1, stdout: "typing\r\n" }, "unknown"],
  ];
  for (const [i, [answer, result]] of cases.entries()) {
    const got = await windows(dir, () => answer).consoles.input(AGENT, "x", { dir, key: `k${i}` });
    assert.equal(got.result, result, JSON.stringify(answer));
    assert.match(got.problem, /wake-agent\.ps1/);
  }
  const wrote = windows(dir, ({ receipt }) => { writeFileSync(receipt, "x"); return { status: null, error: killed, stdout: "typing\r\n" }; });
  assert.equal((await wrote.consoles.input(AGENT, "x", { dir, key: "r" })).result, "typed");
  assert.equal((await wrote.consoles.input(AGENT, "x", { dir, key: "r" })).result, "typed");
  assert.equal(wrote.calls.length, 1, "квитанция есть — помощник не нужен");
}));

test("Windows, вкладка: помощник перед печатью спрашивает, простаивает ли агент", () => withDir(async (dir) => {
  const cases = [[() => true, "go\n", "typed"], [async () => false, "stop\n", "failed"], [() => { throw new Error("не узнать"); }, "stop\n", "failed"]];
  for (const [i, [ready, said, result]] of cases.entries()) {
    const heard = [];
    const run = async (program, args, { started }) => {
      assert.ok(args.includes("-Ask"));
      const stdout = new EventEmitter();
      const answered = new Promise((done) => { started({ stdout, stdin: { on() {}, end(line) { heard.push(line); done(line); } } }); });
      stdout.emit("data", "rea");
      stdout.emit("data", "dy\r\n");
      return { status: await answered === "go\n" ? 0 : 1, stdout: "ready\r\n", error: null };
    };
    const got = await windows(dir, null, { run }).consoles.input(AGENT, "x", { dir, key: `k${i}`, ready });
    assert.deepEqual([heard, got.result], [[said], result], got.problem);
    if (result === "failed") assert.match(got.problem, /not idle|не узнать/);
  }
}));

test("Windows: срок идёт с постановки в очередь — не дождавшийся ввод помощника не запускает", () => withDir(async (dir) => {
  let free;
  const run = [];
  const { consoles } = windows(dir, null, { helperMs: 300, run: (program, args) => { run.push(args); return new Promise((done) => { free = () => done({ status: 0, stdout: "", error: null }); }); } });
  const first = consoles.input(AGENT, "x", { dir, key: "k1" });
  const second = consoles.input(AGENT, "x", { dir, key: "k2" });
  await sleep(400);
  free();
  assert.equal((await first).result, "typed");
  const late = await second;
  assert.equal(late.result, "failed");
  assert.match(late.problem, /too late/);
  assert.equal(run.length, 1);
}));

test("Windows: агента в консоли нет — ничего не печатается", () => withDir(async (dir) => {
  for (const [agent, options] of [[{ ...AGENT, process: null }, {}], [{ ...AGENT, launcher: null }, {}], [AGENT, { alive: () => false }]]) {
    const { consoles, calls } = windows(dir, () => ({ status: 0 }), options);
    assert.equal((await consoles.input(agent, "x", { dir, key: "k" })).result, "failed");
    assert.equal(calls.length, 0);
  }
}));

test("Windows, консоль Liver: печатает держатель; прежний, чужой или молчащий — помощник; спросили держателя — помощник не повторяет", () => withDir(async (dir) => {
  const inLiver = { ...AGENT, inLiver: true };
  const idle = () => true;
  async function ask({ childPid = 500, typing = true, answer = { result: "typed", problem: "" }, refuse = false } = {}) {
    const asked = [];
    let closed = 0;
    const connect = async () => {
      if (refuse) throw new Error("нет ответа");
      return { info: { typing }, async type(input, limits) { asked.push({ input, limits, file: existsSync(inputFiles(dir, "k").file) }); return answer; }, close() { closed++; } };
    };
    const { consoles, calls, env } = windows(dir, () => ({ status: 0 }), { connect });
    const at = holderDir("claude", "a-bot", env);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, HOLDER_STATUS_FILE), JSON.stringify({ protocol: PROTOCOL, pid: 499, childPid, pipe: "p", key: "k" }));
    const { result } = await consoles.input(inLiver, "текст", { dir, key: "k", ready: idle });
    assert.equal(existsSync(inputFiles(dir, "k").file), false);
    return { result, asked, helpers: calls.length, closed };
  }
  const good = await ask();
  assert.deepEqual([good.result, good.helpers, good.closed], ["typed", 0, 1]);
  const { input, limits, file } = good.asked[0];
  assert.deepEqual([input.pid, input.startedAt, input.text, input.receipt, limits.ready], [501, 1_700_000_000_123, "текст", inputFiles(dir, "k").receipt, idle]);
  assert.equal(file, true, "файл ввода лежит, пока печатает держатель: упади служба, сменившая её подождёт");
  assert.ok(Date.parse(input.notAfter) < Date.now() + limits.timeoutMs, "ответа ждут дольше, чем держателю можно печатать");
  for (const old of [{ typing: false }, { childPid: 7 }, { refuse: true }]) {
    const { result, asked, helpers } = await ask(old);
    assert.deepEqual([result, asked.length, helpers], ["typed", 0, 1], JSON.stringify(old));
  }
  for (const result of ["failed", "unknown"]) {
    const got = await ask({ answer: { result, problem: "?" } });
    assert.deepEqual([got.result, got.helpers], [result, 0]);
  }
}));

// --- настоящая печать --------------------------------------------------------------------------

const READER = `
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => appendFileSync(join(dir, "out.txt"), chunk));
writeFileSync(join(dir, "ready.json"), JSON.stringify({ pid: process.pid, created: Date.now() - process.uptime() * 1000 }));
setTimeout(() => process.exit(0), 120_000);
`;
const until = async (ready, what) => {
  for (const limit = Date.now() + 60_000; Date.now() < limit; await sleep(100)) if (ready()) return;
  assert.fail(`не дождались: ${what}`);
};

test("Windows: помощник печатает в консоль другого процесса — ровно одну строку, по-русски; чужому номеру — нет", { skip: !WINDOWS && "только Windows", timeout: 240_000 }, () => withDir(async (dir) => {
  const script = join(dir, "reader.mjs");
  writeFileSync(script, READER);
  const apart = startApart(process.execPath, `"${script}" "${dir}"`, { cwd: dir });
  const ready = join(dir, "ready.json");
  let pid = 0;
  try {
    await until(() => existsSync(ready) && readFileSync(ready, "utf8"), `программа с консолью: ${apart.problem ?? ""}`);
    const target = JSON.parse(readFileSync(ready, "utf8"));
    pid = target.pid;
    const consoles = createConsoles({ env: { ...process.env, AGENT_CONSOLE_HOME: join(dir, "home") } });
    const agent = { kind: "claude", id: "a-bot", process: target, launcher: { pid }, inLiver: false };
    const wakeLog = () => readFileSync(join(dir, "home", "wake.log"), "utf8");
    mkdirSync(join(dir, "home"));
    const other = await consoles.input({ ...agent, process: { pid, created: target.created - 3600_000 } }, "чужое", { dir, key: "k0" });
    assert.equal(other.result, "failed", other.problem);
    const busy = await consoles.input(agent, "занятому", { dir, key: "k0", ready: () => false });
    assert.deepEqual(busy, { result: "failed", problem: "the agent is not idle any more" }, wakeLog());
    const typed = () => (existsSync(join(dir, "out.txt")) ? readFileSync(join(dir, "out.txt"), "utf8") : "");
    const both = await Promise.all([consoles.input(agent, "привет,\nмир", { dir, key: "k1" }), consoles.input(agent, "/clear", { dir, key: "k2", ready: async () => true }), consoles.input(agent, "привет,\nмир", { dir, key: "k1" })]);
    assert.deepEqual(both.map((answer) => answer.result), ["typed", "typed", "typed"], wakeLog());
    await until(() => typed().split("\r").length === 3, "обе строки");
    assert.equal(typed(), "\u0015привет, мир\r\u0015Панель: /clear\r");
    assert.ok(existsSync(inputFiles(dir, "k1").receipt));
  } finally {
    apart.stop();
    if (pid) { process.kill(pid); await pidGone(pid); }
  }
}));

const realTmux = WINDOWS ? null : createConsoles();
test("tmux: та же просьба печатает строку, «;» в конце и «-» в начале целы, повтор по квитанции — нет", { skip: !realTmux?.available() && "нет tmux", timeout: 60_000 }, () => withDir(async (dir) => {
  const id = `input-${process.pid}`;
  const script = join(dir, "reader.mjs");
  writeFileSync(script, READER);
  assert.equal((await realTmux.input({ id }, "никому", { dir, key: "k0" })).result, "failed", "консоли нет");
  try {
    realTmux.start(`agent-${id}`, { cwd: dir, command: [process.execPath, script, dir] });
    await until(() => existsSync(join(dir, "ready.json")), "программа в tmux");
    assert.equal((await realTmux.input({ id }, "занятому", { dir, key: "k0", ready: () => false })).result, "failed");
    const answers = await Promise.all([realTmux.input({ id }, "- раз; два;", { dir, key: "k1" }), realTmux.input({ id }, "C-c", { dir, key: "k2", ready: async () => true }), realTmux.input({ id }, "- раз; два;", { dir, key: "k1" })]);
    assert.deepEqual(answers.map((answer) => answer.result), ["typed", "typed", "typed"], JSON.stringify(answers));
    const typed = () => (existsSync(join(dir, "out.txt")) ? readFileSync(join(dir, "out.txt"), "utf8") : "");
    await until(() => typed().split("\r").length === 3, "обе строки");
    assert.equal(typed(), "\u0015- раз; два;\r\u0015C-c\r");
  } finally { realTmux.stop(`agent-${id}`); }
}));
