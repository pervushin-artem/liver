// Замки экземпляров (console-core/platform/win-mutex.mjs): золотые имена мьютексов — одни у Node
// и у PowerShell (Get-PanelMutexName, Get-AgentInstanceMutexNames исполняются на Windows и дают
// ровно tests/fixtures/instance-mutex-names.json); просьбы к помощнику и его простой — на
// подставном; на Windows — настоящие мьютексы между Node и PowerShell, убитая служба отдаёт
// мьютекс и её помощник уходит; на Linux и macOS — те же имена функций над сокетами.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { acquireAgentLease } from "../console-core/agent-lease.mjs";
import { consoleHome, defaultConsoleHome } from "../console-core/paths.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { createWindowsHelper } from "../console-core/platform/process-memory.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import {
  agentInstanceMutexNames, createInstanceLocks, mutexAnswer, supervisorLeaseDigest, supervisorMutexName,
} from "../console-core/platform/win-mutex.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = join(root, "tests", "fixtures", "instance-mutex-names.json");
const golden = JSON.parse(readFileSync(fixturePath, "utf8"));
const windowsOnly = process.platform !== "win32" && "мьютексы и PowerShell есть только на Windows";
const posixOnly = process.platform === "win32" && "Unix-сокеты есть только на Linux/macOS";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function until(check, ms, what) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`не дождались: ${what}`);
    await sleep(100);
  }
}

test("золотые имена: каталог → имя супервизора, каталог и токен → имена агента", () => {
  for (const c of golden.supervisor) assert.equal(supervisorMutexName(c.home, "C:\\elsewhere\\panel"), c.name, c.home);
  assert.equal(supervisorMutexName("C:\\Users\\x\\Desktop\\Liver\\data\\Panel\\", "c:/users/x/desktop/liver/data/panel"), "Local\\AgentConsolePanel",
    "реестр по умолчанию — прежнее имя, его узнаёт панель старой версии");
  for (const c of golden.agent) assert.deepEqual(agentInstanceMutexNames(c.stateDir, c.token), c.names, `${c.stateDir} «${c.token}»`);
});

test("ответ помощника о мьютексе: четыре слова, «FAIL» и мусор — исключение", () => {
  assert.equal(mutexAnswer("END held\n"), "held");
  assert.equal(mutexAnswer("END free\r\n"), "free");
  assert.throws(() => mutexAnswer("FAIL нет доступа\n"), /нет доступа/);
  assert.throws(() => mutexAnswer("END private\n"), /unexpected reply/, "ответ снимка — не ответ о мьютексе");
});

/** Подставной помощник: answers(строка) → ответ; считает «не выходить по простою». */
function fakeHelper(answers) {
  const ends = new Set();
  const h = {
    sent: [], keeps: 0, closed: 0,
    async request(line) { h.sent.push(line); return answers(line); },
    keep() { h.keeps++; let done = false; return () => { if (!done) { done = true; h.keeps--; } }; },
    onEnd(fn) { ends.add(fn); return () => ends.delete(fn); },
    end(reason) { h.keeps = 0; for (const fn of [...ends]) fn(reason); },
    close() { h.closed++; },
  };
  return h;
}

test("Windows (подставной помощник): замок супервизора, занятый, потерянный; проба замка агента", async () => {
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(tmpdir(), "liver-mutex-fake", "panel") };
  const name = supervisorMutexName(consoleHome(env), defaultConsoleHome(env));
  let busy = false;
  const helper = fakeHelper((line) => {
    if (line.startsWith("HOLD ")) return busy ? "END busy\n" : "END held\n";
    if (line.startsWith("RELEASE ")) return "END released\n";
    if (line.startsWith("PROBE ")) return line.endsWith(agentInstanceMutexNames("C:\\a\\held")[0]) ? "END held\n" : "END free\n";
    return "FAIL unknown request\n";
  });
  const locks = createInstanceLocks({ platform: "win32", helper });
  const lease = await locks.holdSupervisor(env);
  assert.equal(lease.name, name);
  assert.deepEqual(helper.sent, [`HOLD ${name}`]);
  assert.equal(helper.keeps, 1, "пока держит — помощник не выходит по простою");
  await assert.rejects(locks.holdSupervisor(env), /already held/, "второй раз из того же процесса — ошибка, а не тихое «да»");
  await lease.release();
  const both = await Promise.allSettled([locks.holdSupervisor(env), locks.holdSupervisor(env)]);
  assert.deepEqual(both.map((r) => r.status), ["fulfilled", "rejected"], "две просьбы разом — один замок, а не два");
  await both[0].value.release();
  assert.deepEqual(helper.sent.slice(-1), [`RELEASE ${name}`]);
  assert.equal(helper.keeps, 0);

  busy = true;
  assert.equal(await locks.holdSupervisor(env), null, "держит другой супервизор");
  assert.equal(helper.keeps, 0, "занятый не держит помощника");
  busy = false;

  const again = await locks.holdSupervisor(env);
  helper.end(new Error("windows helper: exited"));
  assert.match((await again.lost).message, /exited/, "помощник ушёл — замок потерян, и это видно");
  const sent = helper.sent.length;
  await again.release();
  assert.equal(helper.sent.length, sent, "потерянный замок не отпускают");

  assert.equal(await locks.agentHeld("C:\\a\\held"), true);
  assert.equal(await locks.agentHeld("C:\\a\\free"), false);
  assert.deepEqual(helper.sent.slice(-2), [`PROBE ${agentInstanceMutexNames("C:\\a\\held")[0]}`, `PROBE ${agentInstanceMutexNames("C:\\a\\free")[0]}`]);
  const failing = createInstanceLocks({ platform: "win32", helper: fakeHelper(() => "FAIL доступ\n") });
  await assert.rejects(failing.agentHeld("C:\\a"), /доступ/);
  locks.close();
  assert.equal(helper.closed, 0, "общий помощник закрывает его хозяин");
});

/** Подставной powershell.exe помощника: отвечает на строки stdin, ответы склеены и разрезаны. */
function fakeRun(started) {
  return () => {
    const on = {};
    let out = "";
    const flush = () => { const text = out; out = ""; if (!text) return; const cut = Math.ceil(text.length / 2); on.data(text.slice(0, cut)); on.data(text.slice(cut)); };
    const child = {
      pid: 4242,
      stdout: { setEncoding() {}, on: (e, fn) => { on[e] = fn; }, ref() {}, unref() {} },
      stdin: {
        write(text) {
          const line = text.replace(/\n$/, "");
          out += line === "" ? "7\t1\t5\t1024\tx.exe\tx\nEND private\n" : line.startsWith("HOLD ") ? "END held\n" : line.startsWith("PROBE ") ? "END free\n" : "END released\n";
          setImmediate(flush);
        },
        on() {}, end() { child.ended = true; }, ref() {}, unref() {},
      },
      once: (e, fn) => { on[e] = fn; }, kill() { child.killed = true; }, ref() {}, unref() {},
    };
    started.push(child);
    return child;
  };
}

test("помощник: просьбы подряд — ответы по порядку; держит мьютекс — не выходит по простою", async () => {
  const started = [];
  // Простой — подставным таймером: «не вышел» проверяется тем, что таймер не взведён, а не паузой.
  const armed = [];
  const schedule = (fn) => { const t = { fn, unref() {} }; armed.push(t); return t; };
  const helper = createWindowsHelper({ run: fakeRun(started), idleMs: 30, schedule });
  // Подставной ребёнок процесс не держит: держит тест.
  const alive = setInterval(() => {}, 1000);
  try {
    const [snap, held, free] = await Promise.all([helper.take(), helper.request("HOLD Local\\AgentConsole-x"), helper.request("PROBE Local\\AgentConsole-y")]);
    assert.equal(snap.rows[0].name, "x.exe");
    assert.deepEqual([held, free], ["END held\n", "END free\n"], "ответы не перепутаны и не склеены");
    await assert.rejects(helper.request("HOLD a\nPROBE b"), /line break/, "перенос строки в просьбе — две просьбы, отказ");

    const idleAt = armed.length;
    const unkeep = helper.keep();
    await helper.request("PROBE Local\\AgentConsole-y");
    assert.equal(armed.length, idleAt, "держит — после ответа простой не взводится");
    const ended = new Promise((done) => helper.onEnd(done));
    unkeep();
    unkeep();
    assert.equal(armed.length, idleAt + 1, "отпустил — простой взведён (повторный вызов ничего не меняет)");
    armed.at(-1).fn();
    assert.match((await ended).message, /idle/, "отпустил — ушёл по простою");
    assert.equal(started[0].ended, true, "stdin закрыт: так помощник отпускает мьютексы");
    assert.equal(helper.running, false);

    const stale = helper.keep(); // поднимает новый помощник
    assert.equal(started.length, 2, "держат — помощник нужен: поднят новый");
    helper.close();
    const fresh = helper.keep();
    assert.equal(started.length, 3);
    stale();
    const before = armed.length;
    await helper.take();
    assert.equal(armed.length, before, "keep прежнего помощника не отпускает нынешний");
    fresh();
    helper.close();
  } finally {
    clearInterval(alive);
  }
});

// --- настоящие мьютексы Windows ------------------------------------------------------------

/** Скрипт PowerShell во временном файле (BOM: 5.1 читает не-ASCII в ANSI) → stdout. */
function runPowerShell(dir, body, env) {
  const script = join(dir, `probe-${Math.random().toString(16).slice(2)}.ps1`);
  const q = (p) => p.replace(/'/g, "''");
  writeFileSync(script, `\uFEFF$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
. '${q(join(root, "panel", "agent-config.ps1"))}'
. '${q(join(root, "panel", "agent-status.ps1"))}'
. '${q(join(root, "panel", "agent-instance.ps1"))}'
${body}
`, "utf8");
  return execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
    { encoding: "utf8", env: windowsPowerShellEnv(env), windowsHide: true, timeout: 60_000 });
}

test("PowerShell даёт ровно золотые имена и то же имя супервизора, что Node, по окружению", { skip: windowsOnly, timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-mutex-names-"));
  try {
    const home = join(dir, "реестр", "panel");
    const profile = join(dir, "profile");
    mkdirSync(profile);
    // Каталог реестра по умолчанию, как его видит Node: у нового профиля — папка Liver на рабочем
    // столе, у профиля с прежним каталогом панели — сам прежний каталог. PowerShell с ним как
    // AGENT_CONSOLE_HOME должен узнать «по умолчанию» и дать прежнее имя.
    const legacy = join(dir, "legacy");
    mkdirSync(join(legacy, ".agent-console"), { recursive: true });
    writeFileSync(join(legacy, ".agent-console", "config.json"), "{}");
    const defaults = [profile, legacy].map((p) => ({ profile: p, home: defaultConsoleHome({ ...process.env, USERPROFILE: p, AGENT_CONSOLE_HOME: "" }) }));
    assert.equal(defaults[1].home, join(legacy, ".agent-console"), "прежний каталог узнан");
    const q = (p) => p.replace(/'/g, "''");
    // Последняя строка: модули при загрузке могут что-то напечатать раньше.
    const out = JSON.parse(runPowerShell(dir, `
$f = [IO.File]::ReadAllText('${q(fixturePath)}', [Text.Encoding]::UTF8) | ConvertFrom-Json
$supervisor = @(foreach ($c in $f.supervisor) { $env:AGENT_CONSOLE_HOME = [string]$c.home; Get-PanelMutexName })
$agent = @(foreach ($c in $f.agent) { @(Get-AgentInstanceMutexNames ([string]$c.stateDir) ([string]$c.token)) -join '|' })
$env:AGENT_CONSOLE_HOME = '${q(home)}'
$own = Get-PanelMutexName
$byDefault = @(foreach ($c in ('${q(JSON.stringify(defaults))}' | ConvertFrom-Json)) { $env:USERPROFILE = [string]$c.profile; $env:AGENT_CONSOLE_HOME = [string]$c.home; Get-PanelMutexName })
ConvertTo-Json -InputObject ([ordered]@{ supervisor = $supervisor; agent = $agent; own = $own; byDefault = $byDefault }) -Depth 5 -Compress
`, { ...process.env, USERPROFILE: profile }).trim().split("\n").pop());
    assert.deepEqual(out.supervisor, golden.supervisor.map((c) => c.name), "Get-PanelMutexName — золотые имена");
    assert.deepEqual(out.agent.map((names) => names.split("|")), golden.agent.map((c) => c.names), "Get-AgentInstanceMutexNames — золотые имена");
    const env = { ...process.env, USERPROFILE: profile, AGENT_CONSOLE_HOME: home };
    assert.equal(out.own, supervisorMutexName(consoleHome(env), defaultConsoleHome(env)), "временный реестр — одно имя у Node и PowerShell");
    assert.deepEqual(out.byDefault, ["Local\\AgentConsolePanel", "Local\\AgentConsolePanel"], "каталог по умолчанию у Node — он же у PowerShell (Get-AgentDataDir)");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("Windows: мьютекс супервизора — один на реестр у Node и PowerShell; замок лаунчера PowerShell виден Node", { skip: windowsOnly, timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-mutex-"));
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(dir, "panel") };
  const first = createInstanceLocks();
  const second = createInstanceLocks();
  let holder = null;
  try {
    const lease = await first.holdSupervisor(env);
    assert.ok(lease, "свободный реестр — замок взят");
    assert.equal(await second.holdSupervisor(env), null, "второй процесс-помощник — не берёт");
    const taken = runPowerShell(dir, `
$m = New-Object Threading.Mutex($false, (Get-PanelMutexName))
$owned = $false
try { $owned = $m.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }
if ($owned) { $m.ReleaseMutex() }
$m.Dispose()
[string]$owned
`, env).trim().split("\n").pop().trim();
    assert.equal(taken, "False", "launch-all.ps1 того же реестра не встал бы");
    await lease.release();
    const next = await second.holdSupervisor(env);
    assert.ok(next, "отпустил — берёт другой");
    await next.release();

    const stateDir = join(dir, "agent");
    mkdirSync(stateDir);
    assert.equal(await first.agentHeld(stateDir), false, "лаунчера нет — свободен");
    const q = (p) => p.replace(/'/g, "''");
    const script = join(dir, "holder.ps1");
    writeFileSync(script, `\uFEFF$ErrorActionPreference = 'Stop'
. '${q(join(root, "panel", "agent-config.ps1"))}'
. '${q(join(root, "panel", "agent-instance.ps1"))}'
$lock = Enter-AgentInstanceLock '${q(stateDir)}' '123456:TEST-token' 5
[Console]::Out.WriteLine([string]$lock.Acquired)
[Console]::Out.Flush()
[void][Console]::In.ReadLine()
`, "utf8");
    holder = spawn(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: windowsPowerShellEnv(env) });
    const ready = await new Promise((done, fail) => {
      let text = "";
      holder.stdout.on("data", (chunk) => { text += chunk; if (text.includes("\n")) done(text.trim()); });
      holder.once("exit", () => fail(new Error(`лаунчер-заглушка вышел: ${text}`)));
    });
    assert.equal(ready, "True");
    assert.equal(await first.agentHeld(stateDir), true, "замок лаунчера PowerShell виден службе Node");
    assert.equal(await first.agentHeld(join(dir, "agent-2")), false, "соседний каталог — нет");
    const gone = new Promise((done) => holder.once("exit", done));
    holder.kill();
    await gone;
    holder = null;
    assert.equal(await first.agentHeld(stateDir), false, "убитый лаунчер (брошенный мьютекс) замок не держит");
  } finally {
    holder?.kill();
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("Windows: служба убита — её помощник уходит, мьютекс свободен; закрытый помощник отмечает замок потерянным", { skip: windowsOnly, timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-mutex-kill-"));
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(dir, "panel") };
  const locks = createInstanceLocks();
  let service = null;
  try {
    const mutex = pathToFileURL(join(root, "console-core", "platform", "win-mutex.mjs")).href;
    const memory = pathToFileURL(join(root, "console-core", "platform", "process-memory.mjs")).href;
    service = spawn(process.execPath, ["-e", `Promise.all([import(${JSON.stringify(mutex)}), import(${JSON.stringify(memory)})]).then(async ([{ createInstanceLocks }, { createWindowsHelper }]) => {
  const helper = createWindowsHelper();
  const lease = await createInstanceLocks({ helper }).holdSupervisor(process.env);
  console.log(JSON.stringify({ held: Boolean(lease), helper: helper.pid }));
  setInterval(() => {}, 1000);
});`], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true, env });
    const reply = await new Promise((done, fail) => {
      let text = "";
      service.stdout.on("data", (chunk) => { text += chunk; if (text.includes("\n")) done(JSON.parse(text)); });
      service.once("exit", (code) => fail(new Error(`служба вышла: ${code} ${text}`)));
    });
    assert.equal(reply.held, true);
    assert.equal(await locks.holdSupervisor(env), null, "пока служба жива — замок её");
    const gone = new Promise((done) => service.once("exit", done));
    service.kill("SIGKILL");
    await gone;
    service = null;
    await until(() => !pidAlive(reply.helper), 20_000, "помощник убитой службы ушёл (его stdin закрылся)");
    const lease = await locks.holdSupervisor(env);
    assert.ok(lease, "мьютекс убитой службы свободен");
    await lease.release();

    const own = createWindowsHelper();
    const ownLease = await createInstanceLocks({ helper: own }).holdSupervisor(env);
    assert.ok(ownLease);
    own.close();
    assert.match((await ownLease.lost).message, /closed/, "закрыт — замок потерян, и это видно");
    await until(async () => { const l = await locks.holdSupervisor(env); if (l) await l.release(); return Boolean(l); }, 20_000, "мьютекс закрытого помощника свободен");
  } finally {
    service?.kill("SIGKILL");
    locks.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// --- Linux и macOS -------------------------------------------------------------------------

test("Linux и macOS: те же имена функций над сокетами — супервизор один, замок лаунчера виден", { skip: posixOnly, timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lk-")); // коротко: путь сокета macOS — не длиннее 103 байт
  chmodSync(dir, 0o700);
  const runDir = join(dir, "run");
  mkdirSync(runDir, { mode: 0o700 });
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(dir, "panel") };
  try {
    const locks = createInstanceLocks({ runDir });
    const lease = await locks.holdSupervisor(env);
    assert.ok(lease);
    assert.ok(basename(lease.name).startsWith(`${supervisorLeaseDigest(env)}.`), "имя — то же, что у службы (service.mjs)");
    assert.equal(await createInstanceLocks({ runDir }).holdSupervisor(env), null, "второй — не берёт");
    await lease.release();
    const next = await createInstanceLocks({ runDir }).holdSupervisor(env);
    assert.ok(next, "отпустил — берёт другой");
    await next.release();

    const stateDir = join(dir, "agent");
    mkdirSync(stateDir);
    assert.equal(await locks.agentHeld(stateDir), false);
    const agent = await acquireAgentLease(stateDir, "123456:TEST-token", { runDir });
    assert.equal(await locks.agentHeld(stateDir), true, "замок лаунчера (agent-lease.mjs) виден");
    await agent.release();
    assert.equal(await locks.agentHeld(stateDir), false);
    assert.equal(await locks.agentHeld(join(dir, "нет такого")), false, "каталога нет — никто не держит");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
