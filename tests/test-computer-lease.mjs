// Один компьютер на всех агентов (console-core/computer-lease.mjs): второй агент получает
// отказ с тем, кто держит и как его спросить; аренда отдаётся по computer_done, простою,
// смерти держателя и когда владелец забирает управление; ждущие получают письмо панели;
// computer_status; двое одновременно не выигрывают; MCP-сервер Claude и инструменты моста
// Codex делят одну аренду. Всё — во временном каталоге консоли и с поддельным драйвером.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { createComputer, ownerGuard, ownerIdleReader, processDriver } from "../claude-router/computer.mjs";
import { createComputerTools } from "../codex-bridge/computer-tools.mjs";
import { takeApprovedAccess } from "../codex-bridge/child-env.mjs";
import { LEASE_IDLE_MS, OWNER_FALLBACK_MS, OWNER_IDLE_MS, cleanTask, computerLease, createLease, leaseFile, readLeaseFile } from "../console-core/computer-lease.mjs";
import { formatPrompt, listStartRequests, readInbox, writePanelState } from "../console-core/timers.mjs";
import { computerForPage } from "../web-panel/server.mjs";
import { computerStatus } from "../console-core/computer-status.mjs";

const SERVER = fileURLToPath(new URL("../claude-router/computer-mcp.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("./fixtures/fake-computer.mjs", import.meta.url));
const STATUS_CLI = fileURLToPath(new URL("../console-core/computer-status.mjs", import.meta.url));
const statusCli = (env, agent, ...extra) => spawnSync(process.execPath, [STATUS_CLI, "--home", env.AGENT_CONSOLE_HOME, "--agent", agent, ...extra], { encoding: "utf8", env: { ...process.env, AGENT_CONSOLE_HOME: "" } });
const LEASE_MODULE = pathToFileURL(fileURLToPath(new URL("../console-core/computer-lease.mjs", import.meta.url))).href;
const T0 = Date.parse("2026-12-27T10:00:00.000Z");

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "ac-lease-"));
  const env = {
    ...process.env,
    AGENT_CONSOLE_TEST: "1",
    AGENT_CONSOLE_LANG: "ru",
    AGENT_CONSOLE_HOME: join(dir, "home"),
    AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "channels"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"),
    LIVER_DATA_DIR: join(dir, "data"),
    USERPROFILE: dir,
  };
  for (const k of ["AGENT_CONSOLE_AGENT_ID", "AGENT_CONSOLE_CHAT_KEY", "AGENT_CONSOLE_CHAT_OWNER", "AGENT_CONSOLE_ENGINE"]) delete env[k];
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1,
    projects: [{ id: "life", name: "Дом", workDir: join(dir, "w", "life") }, { id: "secret", name: "Тайна", workDir: join(dir, "w", "secret"), isolated: true }],
    agents: [
      { id: "alpha", engine: "claude", project: "life", purpose: "Альфа" },
      { id: "beta", engine: "codex", project: "life", purpose: "Бета" },
      { id: "gamma", engine: "claude", project: "life", purpose: "Гамма" },
      { id: "hidden", engine: "claude", project: "secret", purpose: "Тайный" },
    ],
  }));
  return { dir, env, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const selfOf = (id, engine, name, pid, project = "life") => ({ agentId: id, name, engine, project, pid });

/** Аренда с подставными часами, живыми процессами и почтой; таймеры не заводятся. */
function leaseFor(env, self, { clock, alive = () => true, mail = [] } = {}) {
  const noTimers = { set: () => null, clear: () => {}, every: () => null, stop: () => {} };
  return createLease({ env, self, now: () => clock.now, alive, timers: noTimers, notify: (to, text) => { mail.push({ to, text }); } });
}

test("второй агент получает отказ: кто держит, с какого времени, задача и как спросить — по движку", () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: T0 };
    const a = leaseFor(env, selfOf("alpha", "claude", "Альфа", 101), { clock });
    const b = leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock });
    const g = leaseFor(env, selfOf("gamma", "claude", "Гамма", 103), { clock });
    a.acquire({ task: "Заполняю\nформу\tв браузере" });
    assert.equal(readLeaseFile(env).holder.task, "Заполняю форму в браузере", "задача — одной строкой");
    clock.now += 42_000;
    assert.throws(() => b.acquire(), (error) => {
      assert.equal(error.busy, true);
      assert.match(error.message, /^Компьютер сейчас занят: агент «Альфа» \(Claude\), с \d\d:\d\d, последнее действие 42 с назад, задача: Заполняю форму в браузере\. Не перехватывай\./);
      assert.match(error.message, /AgentMessage \(action send, to alpha/, "агенту Codex — его инструмент");
      assert.match(error.message, /computer_wait/);
      return true;
    });
    assert.throws(() => g.acquire(), (error) => {
      assert.match(error.message, /timers\.mjs" --home "[^"]+" send --to alpha --text "/, "агенту Claude — команда таймеров");
      return true;
    });
    // Тот же агент — без отказа, «с» не меняется, последнее действие — сейчас.
    const again = a.acquire();
    assert.equal(again.since, new Date(T0).toISOString());
    assert.equal(again.lastActivity, new Date(clock.now).toISOString());
    assert.equal(again.task, "Заполняю форму в браузере", "без task задача остаётся");
    assert.equal(a.mine(), true);
    assert.equal(b.other(), true);
    assert.equal(cleanTask("x".repeat(500)).length, 120);
  } finally { done(); }
});

test("агент изолированного проекта: спросить нельзя — так и сказано, очередь остаётся", () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: T0 };
    leaseFor(env, selfOf("alpha", "claude", "Альфа", 101), { clock }).acquire();
    const h = leaseFor(env, selfOf("hidden", "claude", "Тайный", 104, "secret"), { clock });
    assert.throws(() => h.acquire(), /написать ему нельзя — ваши проекты разделены изоляцией[^]*computer_wait/);
  } finally { done(); }
});

test("computer_done отдаёт аренду, ждущие получают письмо панели; computer_status и computer_wait", () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: T0 };
    const mail = [];
    const a = leaseFor(env, selfOf("alpha", "claude", "Альфа", 101), { clock, mail });
    const b = leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock, mail });
    const g = leaseFor(env, selfOf("gamma", "claude", "Гамма", 103), { clock, mail });
    assert.match(b.status(), /^Компьютер свободен/);
    assert.match(b.wait(), /свободен — можно начинать/);
    a.acquire({ task: "таблица" });
    assert.match(a.wait(), /и так у тебя/);
    assert.match(b.wait(), /Ты в очереди \(1-й\)\. Когда агент «Альфа» освободит/);
    assert.match(b.wait(), /\(1-й\)/, "повтор не ставит второй раз");
    assert.match(g.wait(), /\(2-й\)/);
    clock.now += 5000;
    assert.match(g.status(), /^Компьютером управляет агент «Альфа» \(Claude\) с \d\d:\d\d, последнее действие 5 с назад, задача: таблица\. Ждут: «Бета», «Гамма»\./);
    assert.match(a.status(), /^Компьютер у тебя с/);
    assert.equal(a.release("done"), true);
    assert.deepEqual(mail.map((m) => m.to), ["beta", "gamma"]);
    assert.match(mail[0].text, /^\[Панель\] Компьютер освободился: агент «Альфа» закончил \(computer_done\)\./);
    assert.deepEqual(readLeaseFile(env), { holder: null, waiters: [] });
    assert.equal(b.release("done"), false, "чужую аренду не отдать");
    // Взял из очереди — из очереди убран.
    a.acquire();
    b.wait();
    b.release();
    assert.equal(readLeaseFile(env).waiters.length, 1);
    clock.now += 1000;
    a.release();
    b.acquire();
    assert.deepEqual(readLeaseFile(env).waiters, []);
  } finally { done(); }
});

test("простой и смерть держателя: аренда ничья, ждущим — письмо с причиной", () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: T0 };
    const mail = [];
    const dead = new Set();
    const alive = (pid) => !dead.has(pid);
    const a = leaseFor(env, selfOf("alpha", "claude", "Альфа", 101), { clock, mail, alive });
    const b = leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock, mail, alive });
    a.acquire();
    b.wait();
    clock.now += LEASE_IDLE_MS - 1000;
    assert.equal(b.sweep(), false, "ещё не простой");
    clock.now += 2000;
    assert.equal(b.sweep(), true);
    assert.match(mail.at(-1).text, /агент «Альфа» ничего не делал за ним 3 мин/);
    assert.equal(readLeaseFile(env).holder, null);
    // Держатель умер: забирает следующий, письмо — оставшимся ждущим.
    a.acquire();
    b.wait();
    dead.add(101);
    const g = leaseFor(env, selfOf("gamma", "claude", "Гамма", 103), { clock, mail, alive });
    assert.match(g.status(), /^Компьютер свободен/);
    assert.match(mail.at(-1).text, /сессия агента «Альфа» закончилась/);
    assert.equal(mail.at(-1).to, "beta");
    // Аренда до загрузки машины — тоже ничья (номер процесса мог достаться другому).
    writeFileSync(leaseFile(env), JSON.stringify({ holder: { agentId: "alpha", name: "Альфа", engine: "claude", pid: 101, since: "2000-01-01T00:00:00.000Z", lastActivity: new Date(clock.now).toISOString() }, waiters: [] }));
    dead.clear();
    assert.doesNotThrow(() => g.acquire());
  } finally { done(); }
});

test("createComputer: занято — отказ до драйвера; Ctrl+Esc — компьютер у владельца до его простоя; computer_done — аренда отдана", async () => {
  const { dir, env, done } = sandbox();
  const log = join(dir, "ops.log");
  const stop = join(dir, "stop");
  const mail = [];
  const clock = { now: T0 };
  const drv = () => processDriver([process.execPath, FAKE], { env: { ...env, FAKE_COMPUTER_LOG: log, FAKE_COMPUTER_STOP_FILE: stop } });
  const idle = { a: null, b: null };
  const wrote = { a: null, b: null };
  const a = createComputer({ driver: drv(), env, dir: join(dir, "shots-a"), wait: async () => {}, ownerIdle: async () => idle.a, ownerAt: () => wrote.a, lease: leaseFor(env, selfOf("alpha", "claude", "Альфа", 101), { clock, mail }) });
  const b = createComputer({ driver: drv(), env, dir: join(dir, "shots-b"), wait: async () => {}, ownerIdle: async () => idle.b, ownerAt: () => wrote.b, lease: leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock, mail }) });
  try {
    await a.call("computer_screenshot", { task: "письмо" });
    const before = readFileSync(log, "utf8");
    await assert.rejects(b.call("computer_screenshot"), /Компьютер сейчас занят: агент «Альфа»[^]*задача: письмо/);
    await assert.rejects(b.call("computer_windows"), /занят/);
    assert.equal(readFileSync(log, "utf8"), before, "отказ — без обращения к драйверу");
    assert.match((await b.call("computer_done")).text, /не у тебя/, "чужой computer_done ввод держателя не трогает");
    assert.equal(readFileSync(log, "utf8"), before);
    assert.match((await b.call("computer_wait")).text, /в очереди/);
    assert.match((await b.call("computer_status")).text, /Ждут: «Бета»/);
    writeFileSync(stop, "1");
    await assert.rejects(a.call("computer_click", { x: 10, y: 10 }), (error) => error.stopped === true);
    // Ctrl+Esc: компьютер не свободен, а у владельца — иначе Бета тут же снова перехватила бы ввод.
    assert.deepEqual([readLeaseFile(env).holder.owner, readLeaseFile(env).holder.from], [true, "alpha"]);
    assert.equal(mail.length, 0, "ждущим пока ничего");
    const ownerText = /Компьютером сейчас пользуется владелец \(забрал управление в \d\d:\d\d\)\. Не начинай\. Встань в очередь computer_wait/;
    await assert.rejects(b.call("computer_screenshot"), ownerText);
    assert.match((await b.call("computer_status")).text, /пользуется владелец[^]*Ждут: «Бета»/);
    assert.match((await b.call("computer_wait")).text, /Компьютером пользуется владелец; когда он закончит/);
    // Владелец ещё за компьютером: 4 минуты простоя — мало.
    clock.now += 4 * 60_000;
    idle.b = 4 * 60_000;
    await assert.rejects(b.call("computer_screenshot"), ownerText);
    // Сообщение владельца другому агенту (до Ctrl+Esc) его не пропускает, а новое Альфе — пропускает Альфу.
    wrote.b = T0;
    await assert.rejects(b.call("computer_screenshot"), ownerText);
    wrote.a = clock.now;
    await a.resume();
    await a.call("computer_screenshot", { task: "доделываю" });
    assert.equal(readLeaseFile(env).holder.agentId, "alpha");
    assert.deepEqual(readLeaseFile(env).waiters.map((w) => w.agentId), ["beta"], "очередь ждёт дальше");
    await a.call("computer_done");
    assert.match(mail.at(-1).text, /агент «Альфа» закончил/);
    // Снова Ctrl+Esc — и владелец 5 минут не трогает ввод: свободно, ждущим письмо.
    await a.call("computer_screenshot");
    writeFileSync(stop, "1");
    await assert.rejects(a.call("computer_click", { x: 10, y: 10 }), (error) => error.stopped === true);
    await b.call("computer_wait");
    const before2 = mail.length;
    idle.b = 5 * 60_000;
    assert.match((await b.call("computer_status")).text, /^Компьютер свободен/);
    assert.equal(mail.length, before2 + 1);
    assert.deepEqual([mail.at(-1).to, mail.at(-1).text.split(" Ты просил")[0]], ["beta", "[Панель] Компьютер свободен: владелец закончил."]);
    await b.call("computer_screenshot", { task: "отчёт" });
    assert.equal(readLeaseFile(env).holder.agentId, "beta");
    await b.call("computer_wait");
    await b.call("computer_done");
    assert.equal(readLeaseFile(env).holder, null);
    assert.match(readFileSync(log, "utf8"), /"op":"release"/);
    // Без аренды (не агент панели) — честно сказано.
    const plain = createComputer({ driver: drv(), env, dir: join(dir, "shots-c"), wait: async () => {} });
    assert.match((await plain.call("computer_status")).text, /агент запущен не панелью/);
    plain.close();
  } finally {
    a.close(); b.close();
    done();
  }
});

test("аренда «владелец»: простой не узнать — 10 минут от Ctrl+Esc; читатель упал — так же; перезагрузка снимает", async () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: T0 };
    const mail = [];
    const a = leaseFor(env, selfOf("alpha", "claude", "Альфа", 101), { clock, mail });
    const b = leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock, mail });
    a.acquire();
    b.wait();
    assert.equal(a.ownerTook(), true);
    assert.equal(b.ownerTook(), false, "чужую аренду владельцу не отдать: забрал он у держателя");
    assert.throws(() => a.acquire(), /пользуется владелец/, "и у того, у кого забрал, — до нового сообщения ему");
    assert.throws(() => b.acquire({ ownerAt: T0 - 1 }), /пользуется владелец/, "сообщение до Ctrl+Esc не в счёт");
    b.useIdleReader(async () => null);
    clock.now = T0 + OWNER_FALLBACK_MS - 1000;
    assert.equal(await b.checkOwner(), false);
    clock.now = T0 + OWNER_FALLBACK_MS;
    assert.equal(await b.checkOwner(), true);
    assert.equal(mail.at(-1).to, "beta");
    assert.match(mail.at(-1).text, /^\[Панель\] Компьютер свободен: владелец закончил\./);
    // Читатель простоя упал — запасные 10 минут.
    a.acquire();
    a.ownerTook();
    a.useIdleReader(async () => { throw new Error("нет"); });
    clock.now += OWNER_IDLE_MS;
    assert.equal(await a.checkOwner(), false);
    clock.now += OWNER_FALLBACK_MS;
    assert.equal(await a.checkOwner(), true);
    // Аренда владельца до загрузки машины — ничья.
    writeFileSync(leaseFile(env), JSON.stringify({ holder: { owner: true, agentId: "", name: "владелец", since: "2000-01-01T00:00:00.000Z" }, waiters: [] }));
    assert.doesNotThrow(() => b.acquire());
  } finally { done(); }
});

test("простой ввода владельца на трёх системах и запасной путь", async () => {
  // Windows — через помощник (команда idle): поддельный отвечает FAKE_COMPUTER_IDLE_MS.
  const win = processDriver([process.execPath, FAKE], { env: { ...process.env, FAKE_COMPUTER_IDLE_MS: "123456" } });
  try { assert.equal(await ownerIdleReader({ platform: "win32", driver: win })(), 123456); } finally { win.close(); }
  const mute = processDriver([process.execPath, FAKE], { env: { ...process.env, FAKE_COMPUTER_IDLE_MS: "" } });
  try { assert.equal(await ownerIdleReader({ platform: "win32", driver: mute })(), null, "помощник не знает — null"); } finally { mute.close(); }
  assert.equal(await ownerIdleReader({ platform: "win32", driver: { call: async () => { throw new Error("упал"); } } })(), null);
  // macOS: HIDIdleTime в наносекундах.
  const calls = [];
  const mac = ownerIdleReader({ platform: "darwin", exec: async (bin, args) => { calls.push([bin, ...args]); return '  | |   "HIDIdleTime" = 301500000000\n'; } });
  assert.equal(await mac(), 301500);
  assert.deepEqual(calls, [["ioreg", "-c", "IOHIDSystem"]]);
  assert.equal(await ownerIdleReader({ platform: "darwin", exec: async () => "нет такого" })(), null);
  // Linux: xprintidle, нет его — xssstate -i, нет и его — null; окружение графического сеанса.
  const seen = [];
  const linux = (answers) => ownerIdleReader({ platform: "linux", env: { DISPLAY: ":0" }, session: () => ({ DISPLAY: ":1" }),
    exec: async (bin, args, opts) => { seen.push([bin, opts.env?.DISPLAY]); if (!(bin in answers)) throw new Error(`нет программы ${bin}`); return answers[bin]; } });
  assert.equal(await linux({ xprintidle: "4200\n" })(), 4200);
  assert.deepEqual(seen.splice(0), [["xprintidle", ":1"]]);
  assert.equal(await linux({ xssstate: "777\n" })(), 777);
  assert.deepEqual(seen.splice(0).map((s) => s[0]), ["xprintidle", "xssstate"]);
  assert.equal(await linux({})(), null);
  assert.equal(await linux({ xprintidle: "мусор", xssstate: "" })(), null);
});

test("Windows: GetLastInputInfo в помощнике компилируется и отвечает числом", { skip: process.platform !== "win32" }, () => {
  const script = fileURLToPath(new URL("../claude-router/computer-win.ps1", import.meta.url));
  const probe = [
    "$ErrorActionPreference = 'Stop'",
    `$text = [IO.File]::ReadAllText('${script.replaceAll("'", "''")}')`,
    "$start = $text.IndexOf(\"-TypeDefinition @'\") + 18; $end = $text.IndexOf(\"'@\", $start)",
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
    "Add-Type -Language CSharp -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition $text.Substring($start, $end - $start)",
    "Write-Output ([LiverDesk]::IdleMs())",
  ].join("; ");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe], { encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Number(r.stdout.trim()) >= 0, r.stdout);
  // Команда idle не требует свободного рабочего стола и не включает перехват.
  const ps = readFileSync(script, "utf8");
  assert.match(ps, /@\('release', 'up', 'unstick', 'idle'\) -notcontains/);
  assert.doesNotMatch(ps.match(/@\('screenshot'[^)]*\)/)[0], /idle/);
});

test("резерв: держится дольше 30 с и 3 минут без действий, продлевается, кончается сроком — ждущим письмо", () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: T0 };
    const mail = [];
    const a = leaseFor(env, selfOf("alpha", "claude", "Альфа", process.pid), { clock, mail });
    const b = leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock, mail });
    const until = a.reserve(10, { task: "долгая запись" }).reservedUntil;
    assert.equal(until, new Date(T0 + 10 * 60_000).toISOString());
    b.wait();
    clock.now += 9 * 60_000;
    assert.equal(b.sweep(), false, "9 минут без действий — резерв держится");
    assert.throws(() => b.acquire(), /агент «Альфа»[^]*задача: долгая запись[^]*Зарезервирован до \d\d:\d\d\./);
    assert.match(a.status(), /^Компьютер у тебя[^]*Зарезервирован до/);
    assert.deepEqual(computerStatus("alpha", { env, now: clock.now }), { code: 0, state: "mine", since: new Date(T0).toISOString(), reservedUntil: until });
    assert.equal(computerStatus("beta", { env, now: clock.now }).code, 3);
    // Действие во время резерва срок не сбрасывает; вызов снова — продлевает от сейчас.
    a.acquire();
    assert.equal(readLeaseFile(env).holder.reservedUntil, until);
    a.reserve(30);
    assert.equal(readLeaseFile(env).holder.reservedUntil, new Date(clock.now + 30 * 60_000).toISOString());
    assert.equal(readLeaseFile(env).holder.task, "долгая запись", "без task задача остаётся");
    clock.now += 30 * 60_000;
    assert.equal(computerStatus("alpha", { env, now: clock.now }).code, 3, "срок вышел — скрипту пауза");
    assert.equal(b.sweep(), true);
    assert.match(mail.at(-1).text, /^\[Панель\] Компьютер освободился: резерв агента «Альфа» кончился\./);
    assert.doesNotThrow(() => b.acquire());
  } finally { done(); }
});

test("команда для скриптов: код 0 — у этого агента, 3 — у другого, свободно, у владельца, 4 — не прочесть; файл аренды не меняет", () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: Date.now() };
    const a = leaseFor(env, selfOf("alpha", "claude", "Альфа", process.pid), { clock });
    assert.equal(statusCli(env, "alpha").status, 3, "свободно");
    a.reserve(5);
    const before = readFileSync(leaseFile(env), "utf8");
    const mine = statusCli(env, "alpha", "--json");
    assert.equal(mine.status, 0, mine.stderr);
    assert.equal(JSON.parse(mine.stdout).state, "mine");
    const other = statusCli(env, "beta");
    assert.deepEqual([other.status, other.stdout.trim()], [3, "other"]);
    assert.equal(spawnSync(process.execPath, [STATUS_CLI, "status", "--home", env.AGENT_CONSOLE_HOME], { encoding: "utf8" }).status, 2, "без --agent — ошибка");
    assert.equal(readFileSync(leaseFile(env), "utf8"), before, "только чтение");
    a.ownerTook();
    assert.deepEqual([statusCli(env, "alpha").status, statusCli(env, "alpha").stdout.trim()], [3, "owner"]);
    // Файл не прочесть (нет прав, не файл) — пауза с другой причиной: 4, а не «свободно».
    const odd = sandbox();
    try {
      mkdirSync(join(odd.env.AGENT_CONSOLE_HOME, "computer", "lease.json"), { recursive: true });
      assert.deepEqual([statusCli(odd.env, "alpha").status, statusCli(odd.env, "alpha").stdout.trim()], [4, "unreadable"]);
    } finally { odd.done(); }
    assert.match(a.statusCommand(), /computer-status\.mjs"? --home "?[^ ]+"? --agent "?alpha"?$/);
  } finally { done(); }
});

test("computer_reserve: напоминания драйверу держат плашку; Ctrl+Esc — аренда владельцу, скрипту код 3, обёртке остановка", async () => {
  const { dir, env, done } = sandbox();
  const log = join(dir, "ops.log");
  const stop = join(dir, "stop");
  const stopped = [];
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
  const c = createComputer({ driver: processDriver([process.execPath, FAKE], { env: { ...env, FAKE_COMPUTER_LOG: log, FAKE_COMPUTER_STOP_FILE: stop } }), env, lease, keepMs: 30, onStopped: () => { stopped.push(1); }, dir: join(dir, "shots"), wait: async () => {} });
  try {
    await assert.rejects(c.call("computer_reserve", { minutes: 0 }), /minutes: от 1 до 240/);
    await assert.rejects(c.call("computer_reserve", { minutes: 241 }), /minutes: от 1 до 240/);
    const r = await c.call("computer_reserve", { minutes: 60, task: "скрипт шлёт клавиши" });
    assert.match(r.text, /^Компьютер зарезервирован за тобой до \d\d:\d\d \(60 мин\)[^]*computer-status\.mjs[^]*--agent[^]*код 0[^]*код 3[^]*computer_done/);
    const keeps = async (n) => { for (let i = 0; i < 100 && (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.includes('"op":"keep"')).length : 0) < n; i++) await new Promise((res) => setTimeout(res, 20)); };
    await keeps(3);
    assert.ok(readFileSync(log, "utf8").split("\n").filter((l) => l.includes('"op":"keep"')).length >= 3, "напоминания идут без действий агента");
    assert.equal(statusCli(env, "alpha").status, 0);
    writeFileSync(stop, "1");
    for (let i = 0; i < 100 && !stopped.length; i++) await new Promise((res) => setTimeout(res, 20));
    assert.equal(stopped.length, 1, "обёртка узнала об остановке (файл stopped, state.json моста, роутер)");
    assert.equal(readLeaseFile(env).holder.owner, true, "владелец забрал — аренда ему");
    assert.deepEqual([statusCli(env, "alpha").status, statusCli(env, "alpha").stdout.trim()], [3, "owner"]);
    const count = readFileSync(log, "utf8").split("\n").filter((l) => l.includes('"op":"keep"')).length;
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(readFileSync(log, "utf8").split("\n").filter((l) => l.includes('"op":"keep"')).length, count, "после остановки напоминаний нет");
  } finally { c.close(); done(); }
});

test("ownerGuard (Linux, macOS): keep держит плашку дольше 30 с без действий и замечает мышь владельца", async () => {
  let t = 0;
  let cursorAt = { x: 100, y: 100 };
  const shown = [];
  const pending = [];
  const overlay = { show: () => shown.push("show"), hide: () => shown.push("hide"), point() {}, onStop() {}, visible: () => true, failed: () => false, close() {} };
  const driver = { call: async (op) => (op.op === "screens" ? { cx: cursorAt.x, cy: cursorAt.y, screens: [] } : {}), close() {} };
  const g = ownerGuard(driver, { overlay, now: () => t, later: { set: (fn, ms) => { pending.push({ fn, at: t + ms }); return pending.length; }, clear: () => {} } });
  await g.call({ op: "keep" });
  for (const step of [20_000, 40_000, 60_000]) { t = step; await g.call({ op: "keep" }); }
  assert.ok(!shown.includes("hide"), "плашка не гасла");
  cursorAt = { x: 400, y: 100 };
  t = 70_000;
  await assert.rejects(g.call({ op: "keep" }), (error) => error.stopped === true, "мышь владельца — остановка");
});

test("без подставного каталога консоли проверка аренды не берёт; без id агента — тоже", () => {
  assert.equal(computerLease({ env: { AGENT_CONSOLE_TEST: "1", AGENT_CONSOLE_AGENT_ID: "alpha" } }), null);
  const { env, done } = sandbox();
  try {
    assert.equal(computerLease({ env }), null);
    const lease = computerLease({ env: { ...env, AGENT_CONSOLE_AGENT_ID: "beta" } });
    assert.deepEqual([lease.self.agentId, lease.self.name, lease.self.engine], ["beta", "Бета", "codex"], "имя и движок — из реестра");
    lease.close();
  } finally { done(); }
});

test("двое одновременно: из восьми процессов аренду берёт ровно один", async () => {
  const { env, done } = sandbox();
  try {
    const go = Date.now() + 700;
    const script = `const m = await import(${JSON.stringify(LEASE_MODULE)});
      const lease = m.createLease({ self: { agentId: process.argv[1], name: process.argv[1], engine: "claude", project: "life", pid: process.pid } });
      while (Date.now() < ${go}) {}
      try { lease.acquire(); console.log("won"); } catch (e) { console.log(e.busy ? "busy" : "error " + e.message); }
      // Победитель жив, пока пробуют все: умерший держатель — законно ничья аренда.
      setTimeout(() => process.exit(0), ${go - Date.now()} + 3000);`;
    const ids = ["alpha", "beta", "gamma", "a4", "a5", "a6", "a7", "a8"];
    const results = await Promise.all(ids.map((id) => new Promise((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, id], { env, stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (c) => { out += c; });
      child.on("exit", () => resolve(out.trim()));
    })));
    assert.equal(results.filter((r) => r === "won").length, 1, results.join(", "));
    assert.equal(results.filter((r) => r === "busy").length, ids.length - 1, results.join(", "));
  } finally { done(); }
});

function startServer(env) {
  const child = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); });
  let id = 0;
  const rpc = (method, params = {}) => new Promise((resolve) => { id += 1; waiting.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
  const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return { call, close: async () => { child.stdin.end(); await exited; } };
}

test("MCP-сервер агента Claude и инструменты моста Codex делят одну аренду; ждущий Codex получает пробуждение", async () => {
  const { dir, env, done } = sandbox();
  const stateDir = join(dir, "alpha-state");
  const server = startServer({ ...env, AGENT_CONSOLE_AGENT_ID: "alpha", COMPUTER_STATE_DIR: stateDir, COMPUTER_DRIVER: JSON.stringify([process.execPath, FAKE]) });
  const codexEnv = { ...env, AGENT_CONSOLE_AGENT_ID: "beta" };
  const only = { dmPolicy: "allowlist", allowFrom: ["42"], groups: {} };
  const codex = createComputerTools({
    approved: takeApprovedAccess({ TELEGRAM_APPROVED_ACCESS: JSON.stringify(only) }), ownerId: "42", accessStatic: true,
    stopped: () => false, setStopped: async () => {},
    lease: computerLease({ env: codexEnv }),
    create: (opts) => createComputer({ ...opts, env: codexEnv, driver: processDriver([process.execPath, FAKE]), dir: join(dir, "shots-codex"), wait: async () => {} }),
  });
  try {
    assert.ok(codex.tools.some((t) => t.name === "computer_status") && codex.tools.some((t) => t.name === "computer_wait"));
    assert.equal(computerForPage(env), null, "карточка: компьютер свободен");
    const shot = await server.call("computer_screenshot", { task: "правлю презентацию" });
    assert.equal(shot.isError, undefined);
    assert.deepEqual({ ...computerForPage(env), since: "" }, { agentId: "alpha", since: "", task: "правлю презентацию" }, "карточка агента видит, кто за компьютером");
    const refused = await codex.call("computer_screenshot", {});
    assert.equal(refused.success, false);
    assert.match(refused.text, /^computer_screenshot: Компьютер сейчас занят: агент «Альфа» \(Claude\)[^]*задача: правлю презентацию[^]*AgentMessage/);
    assert.match((await codex.call("computer_status", {})).text, /управляет агент «Альфа»/);
    assert.match((await codex.call("computer_wait", {})).text, /в очереди \(1-й\)/);
    writePanelState({ sleeping: ["beta"] }, { env, now: new Date() });
    const status = await server.call("computer_status");
    assert.match(status.content.at(-1).text, /^Компьютер у тебя[^]*Ждут: «Бета»/);
    assert.match((await server.call("computer_done")).content.at(-1).text, /снова у владельца/);
    // Письмо панели — в расписание моста Codex (разовое пробуждение), спящего будят.
    const schedule = JSON.parse(readFileSync(join(env.AGENT_CONSOLE_CODEX_CHANNELS, "beta", "state", "schedule.json"), "utf8"));
    assert.match(JSON.stringify(schedule), /\[Панель\] Компьютер освободился: агент «Альфа» закончил/);
    assert.deepEqual(listStartRequests(env).map((r) => r.agent), ["beta"]);
    const mine = await codex.call("computer_screenshot", { task: "моя очередь" });
    assert.equal(mine.success, true, mine.text);
    const back = await server.call("computer_click", { x: 1, y: 1 });
    assert.equal(back.isError, true);
    assert.match(back.content.at(-1).text, /агент «Бета» \(Codex\)[^]*задача: моя очередь[^]*timers\.mjs" --home "[^"]+" send --to beta/);
    // Ждущий Claude получает письмо в свою очередь таймеров.
    await server.call("computer_wait");
    await codex.call("computer_done", {});
    const [event] = readInbox("alpha", env);
    assert.match(formatPrompt([event]), /^\[Панель\] Компьютер освободился: агент «Бета» закончил/);
    // Конец сессии держателя отдаёт аренду.
    await server.call("computer_screenshot");
    assert.equal(readLeaseFile(env).holder.agentId, "alpha");
    await server.close();
    assert.equal(readLeaseFile(env).holder, null, "MCP-процесс вышел — компьютер свободен");
    assert.ok(existsSync(leaseFile(env)));
  } finally {
    codex.close();
    await server.close().catch(() => {});
    done();
  }
});
