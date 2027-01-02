// Один компьютер на всех агентов (console-core/computer-lease.mjs): второй агент получает
// отказ с тем, кто держит и как его спросить; аренда отдаётся по computer_done, простою,
// смерти держателя и когда владелец забирает управление; ждущие получают письмо панели;
// computer_status; двое одновременно не выигрывают; MCP-сервер Claude и инструменты моста
// Codex делят одну аренду. Всё — во временном каталоге консоли и с поддельным драйвером.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { createComputer, ownerGuard, ownerIdleReader, processDriver } from "../claude-router/computer.mjs";
import { createComputerTools } from "../codex-bridge/computer-tools.mjs";
import { takeApprovedAccess } from "../codex-bridge/child-env.mjs";
import {
  LEASE_IDLE_MS, OWNER_FALLBACK_MS, OWNER_IDLE_MS, cleanTask, computerLease, createLease, readLeaseFile,
} from "../console-core/computer-lease.mjs";
import { leaseFile } from "../console-core/computer-lease-file.mjs";
import { formatPrompt, listStartRequests, readInbox, writePanelState } from "../console-core/timers.mjs";
import { computerForPage } from "../web-panel/server-state.mjs";
import { computerStatus } from "../console-core/computer-status.mjs";
import { cleanEnv } from "./helpers/clean-machine.mjs";

const SERVER = fileURLToPath(new URL("../claude-router/computer-mcp.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("./fixtures/fake-computer.mjs", import.meta.url));
const STATUS_CLI = fileURLToPath(new URL("../console-core/computer-status.mjs", import.meta.url));
const statusCli = (env, agent, ...extra) => spawnSync(process.execPath, [STATUS_CLI, "--home", env.AGENT_CONSOLE_HOME, "--agent", agent, ...extra], { windowsHide: true, encoding: "utf8", env: { ...cleanEnv(env.USERPROFILE), AGENT_CONSOLE_HOME: "" } });
const LEASE_MODULE = pathToFileURL(fileURLToPath(new URL("../console-core/computer-lease.mjs", import.meta.url))).href;
// Подставные часы — от настоящего «сейчас», а не от числа: машина CI загружена минуты назад,
// и аренда «с 10:00 сегодня» для неё взята до загрузки — считалась бы брошенной (27.12.2026).
const T0 = Math.floor(Date.now() / 60_000) * 60_000;

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "ac-lease-"));
  // Чистая машина: профиль — внутри dir, переменные сессии агента (AGENT_CONSOLE_AGENT_ID и др.) сняты.
  const env = {
    ...cleanEnv(dir),
    AGENT_CONSOLE_TEST: "1",
    AGENT_CONSOLE_LANG: "ru",
    AGENT_CONSOLE_HOME: join(dir, "home"),
    AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "channels"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"),
    LIVER_DATA_DIR: join(dir, "data"),
  };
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
  return { dir, env, done: () => removeTestDir(dir) };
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
      assert.match(error.message, /timers\.mjs["'] --home (["'])[^"']+\1 send --to alpha --text "/, "агенту Claude — команда таймеров");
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

test("изоляция проектов: агент другого проекта видит только «занят» — ни имени, ни движка, ни задачи, ни имён в очереди", () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: T0 };
    const mail = [];
    const a = leaseFor(env, selfOf("alpha", "claude", "Альфа", 101), { clock, mail });
    const b = leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock, mail });
    const h = leaseFor(env, selfOf("hidden", "claude", "Тайный", 104, "secret"), { clock, mail });
    a.acquire({ task: "сверяю отчёт" });
    a.reserve(30);
    clock.now += 7000;
    const absent = (text, ...words) => { for (const w of words) assert.ok(!text.includes(w), `«${w}» не должно быть видно: ${text}`); };
    // Открытый случай: имя, движок и задача видны.
    assert.throws(() => b.acquire(), /агент «Альфа» \(Claude\)[^]*задача: сверяю отчёт/);
    // Изолированный: только «занят», с какого времени, последнее действие, резерв.
    assert.throws(() => h.acquire(), (error) => {
      assert.match(error.message, /^Компьютер сейчас занят: другой агент \(другой проект\), с \d\d:\d\d, последнее действие 7 с назад\.[^]*разделены изоляцией[^]*computer_wait[^]*Зарезервирован до \d\d:\d\d\./);
      absent(error.message, "Альфа", "alpha", "Claude", "сверяю отчёт");
      return true;
    });
    b.wait();
    const queued = h.wait();
    absent(queued, "Альфа", "alpha");
    const seen = h.status();
    assert.match(seen, /^Компьютером управляет другой агент \(другой проект\) с \d\d:\d\d[^]*Зарезервирован до/);
    absent(seen, "Альфа", "alpha", "Claude", "сверяю отчёт", "Бета");
    // Держатель видит ждущих: своего проекта — по имени, изолированного — без имени.
    const own = a.status();
    assert.match(own, /Ждут: «Бета», другой агент \(другой проект\)\./);
    absent(own, "Тайный");
    // Держатель из изолированного проекта скрыт и от открытого агента.
    a.release("done");
    assert.deepEqual(mail.map((m) => m.to), ["beta", "hidden"]);
    assert.match(mail[0].text, /агент «Альфа» закончил/, "своему проекту — по имени");
    assert.match(mail[1].text, /^\[Панель\] Компьютер освободился\./);
    absent(mail[1].text, "Альфа", "alpha");
    h.acquire({ task: "тайная задача" });
    assert.throws(() => b.acquire(), (error) => { absent(error.message, "Тайный", "hidden", "тайная задача"); return /другой агент \(другой проект\)/.test(error.message); });
    // Команда для скриптов не называет чужого держателя.
    assert.deepEqual(computerStatus("beta", { env, now: clock.now, alive: () => true }), { code: 3, state: "other" });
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
    await a.resume({ after: Date.now() + 1 });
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
    const plain = createComputer({ ownerIdle: async () => 0, driver: drv(), env, dir: join(dir, "shots-c"), wait: async () => {} });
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
  const script = fileURLToPath(new URL("../claude-router/computer-win-native.ps1", import.meta.url)); // код на C# помощника
  const probe = [
    "$ErrorActionPreference = 'Stop'",
    `$text = [IO.File]::ReadAllText('${script.replaceAll("'", "''")}')`,
    "$start = $text.IndexOf(\"-TypeDefinition @'\") + 18; $end = $text.IndexOf(\"'@\", $start)",
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
    "Add-Type -Language CSharp -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition $text.Substring($start, $end - $start)",
    "Write-Output ([LiverDesk]::IdleMs())",
  ].join("; ");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe], { windowsHide: true, encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Number(r.stdout.trim()) >= 0, r.stdout);
  // Команда idle не требует свободного рабочего стола и не включает перехват (разбор команд — computer-win.ps1).
  const ps = readFileSync(fileURLToPath(new URL("../claude-router/computer-win.ps1", import.meta.url)), "utf8");
  assert.match(ps, /@\('release', 'up', 'unstick', 'idle', 'stop', 'rest'\) -notcontains/);
  assert.doesNotMatch(ps.match(/@\('screenshot'[^)]*\)/)[0], /idle/);
});

test("резерв: держится дольше 30 с и 3 минут без действий, продлевается, кончается сроком — ждущим письмо", () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: T0 };
    const mail = [];
    const a = leaseFor(env, selfOf("alpha", "claude", "Альфа", process.pid), { clock, mail });
    const b = leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock, mail });
    const until = a.reserve(10, { task: "долгая запись" }).holder.reservedUntil;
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
    assert.equal(spawnSync(process.execPath, [STATUS_CLI, "status", "--home", env.AGENT_CONSOLE_HOME], { windowsHide: true, encoding: "utf8" }).status, 2, "без --agent — ошибка");
    assert.equal(readFileSync(leaseFile(env), "utf8"), before, "только чтение");
    a.ownerTook();
    assert.deepEqual([statusCli(env, "alpha").status, statusCli(env, "alpha").stdout.trim()], [3, "owner"]);
    // Файл не прочесть (нет прав, не файл) — пауза с другой причиной: 4, а не «свободно».
    const odd = sandbox();
    try {
      mkdirSync(join(odd.env.AGENT_CONSOLE_HOME, "computer", "lease.json"), { recursive: true });
      assert.deepEqual([statusCli(odd.env, "alpha").status, statusCli(odd.env, "alpha").stdout.trim()], [4, "unreadable"]);
    } finally { odd.done(); }
    assert.match(a.statusCommand(), /computer-status\.mjs["']? --home ["']?[^ ]+["']? --agent ["']?alpha["']?$/);
  } finally { done(); }
});

test("computer_reserve: напоминания драйверу держат плашку; Ctrl+Esc — аренда владельцу, скрипту код 3, обёртке остановка", async () => {
  const { dir, env, done } = sandbox();
  const log = join(dir, "ops.log");
  const stop = join(dir, "stop");
  const stopped = [];
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
  const c = createComputer({ ownerIdle: async () => 0, driver: processDriver([process.execPath, FAKE], { env: { ...env, FAKE_COMPUTER_LOG: log, FAKE_COMPUTER_STOP_FILE: stop } }), env, lease, keepMs: 30, onStopped: () => { stopped.push(1); }, dir: join(dir, "shots"), wait: async () => {} });
  try {
    await assert.rejects(c.call("computer_reserve", { minutes: 0 }), /minutes — от 1 до 240/);
    await assert.rejects(c.call("computer_reserve", { minutes: 241 }), /minutes — от 1 до 240/);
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
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, id], { windowsHide: true, env, stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (c) => { out += c; });
      child.on("exit", () => resolve(out.trim()));
    })));
    assert.equal(results.filter((r) => r === "won").length, 1, results.join(", "));
    assert.equal(results.filter((r) => r === "busy").length, ids.length - 1, results.join(", "));
  } finally { done(); }
});

function startServer(env) {
  const child = spawn(process.execPath, [SERVER], { windowsHide: true, env, stdio: ["pipe", "pipe", "inherit"] });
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
    create: (opts) => createComputer({ ownerIdle: async () => 0, ...opts, env: codexEnv, driver: processDriver([process.execPath, FAKE]), dir: join(dir, "shots-codex"), wait: async () => {} }),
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
    assert.match(back.content.at(-1).text, /агент «Бета» \(Codex\)[^]*задача: моя очередь[^]*timers\.mjs["'] --home (["'])[^"']+\1 send --to beta/);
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

// ── Владелец первым: остановка доходит сразу, без вызова агента ──

const until = async (check, ms = 3000) => { for (let i = 0; i < ms / 10 && !check(); i++) await new Promise((r) => setTimeout(r, 10)); return check(); };

function fakeComputer(dir, env, lease, extra = {}, opts = {}) {
  const push = join(dir, "push-stop");
  const stopped = [];
  const c = createComputer({ driver: processDriver([process.execPath, FAKE], { env: { ...env, FAKE_COMPUTER_PUSH_STOP: push, ...extra } }), env, lease, keepMs: 30, retryMs: 20, onStopped: () => { stopped.push(1); }, dir: join(dir, "shots"), wait: async () => {},
    // Простой ввода — свой, не машины: на чистой машине CI простой огромен, и аренда владельца
    // снималась бы сразу (macOS CI, 28.12).
    ownerIdle: async () => 0, ...opts });
  return { c, push, stopped };
}

test("Ctrl+Esc и computer_done: аренда — владельцу, а не следующему в очереди; ждущим письма нет", async () => {
  const { dir, env, done } = sandbox();
  const mail = [];
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: (to) => mail.push(to) });
  const waiter = leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock: { now: Date.now() } });
  const { c, push, stopped } = fakeComputer(dir, env, lease);
  try {
    await c.call("computer_screenshot", { task: "форма" });
    waiter.wait();
    writeFileSync(push, "1");
    assert.ok(await until(() => readLeaseFile(env).holder?.owner === true), "событие помощника — аренда владельцу сразу");
    assert.equal(stopped.length, 1);
    const r = await c.call("computer_done");
    assert.match(r.text, /^Готово/);
    assert.equal(r.stopped, undefined, "служебное поле агенту не уходит");
    assert.equal(readLeaseFile(env).holder.owner, true, "done после остановки не отдаёт компьютер следующему");
    assert.deepEqual(mail, [], "письма — когда владелец закончит");
    await assert.rejects(c.call("computer_click", { x: 1, y: 1 }), (e) => e.stopped === true, "до нового сообщения — остановлен");
  } finally { c.close(); done(); }
});

// Метка «владелец забрал управление» и память обёртки держат остановку после перезапуска:
// не записались — строка в журнал, а аренда всё равно уходит владельцу.
test("Ctrl+Esc: метка остановки и память обёртки не записались — не молча, аренда всё равно владельцу", async () => {
  const { dir, env, done } = sandbox();
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
  const warned = [];
  const broken = { ...lease, markStopped() { throw new Error("EACCES метка"); } };
  const { c, push } = fakeComputer(dir, env, broken, {}, { warn: (text) => warned.push(text), onStopped: async () => { throw new Error("ENOSPC state.json"); } });
  try {
    await c.call("computer_screenshot");
    writeFileSync(push, "1");
    assert.ok(await until(() => readLeaseFile(env).holder?.owner === true), "аренда владельцу и при сбое метки");
    assert.ok(await until(() => warned.length >= 2));
    assert.ok(warned.some((text) => text.includes("EACCES метка")), "сбой метки — в журнал");
    assert.ok(warned.some((text) => text.includes("ENOSPC state.json")), "сбой обёртки — в журнал");
  } finally { c.close(); done(); }
  // Сама метка: каталог аренды недоступен — исключение, а не тихий пропуск.
  const other = sandbox();
  try {
    const self = createLease({ env: other.env, self: selfOf("gamma", "claude", "Гамма", process.pid), notify: () => {} });
    const lockDir = dirname(leaseFile(other.env));
    removeTestDir(lockDir);
    mkdirSync(dirname(lockDir), { recursive: true });
    writeFileSync(lockDir, "не каталог");
    assert.throws(() => self.markStopped());
  } finally { other.done(); }
});

test("Ctrl+Esc без дальнейших вызовов: аренда владельцу сразу, а не через 3 минуты простоя", async () => {
  const { dir, env, done } = sandbox();
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
  const { c, push } = fakeComputer(dir, env, lease);
  try {
    await c.call("computer_screenshot");
    writeFileSync(push, "1");
    assert.ok(await until(() => readLeaseFile(env).holder?.owner === true));
    assert.equal(readLeaseFile(env).holder.from, "alpha");
  } finally { c.close(); done(); }
});

test("done без события, но помощник ответил stopped: тоже аренда владельцу", async () => {
  const { env, done } = sandbox();
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
  const driver = { call: async (op) => (op.op === "release" ? { stopped: true } : op.op === "screens" ? { screens: [{ x: 0, y: 0, w: 100, h: 100, primary: true }] } : {}), close() {} };
  const c = createComputer({ ownerIdle: async () => 0, driver, env, lease, wait: async () => {} });
  try {
    await c.call("computer_windows");
    await c.call("computer_done");
    assert.equal(readLeaseFile(env).holder.owner, true);
  } finally { c.close(); done(); }
});

test("резерв и Ctrl+Esc при занятом замке: метка сразу (скрипту код 3), аренда владельцу — повтором, как только замок свободен", async () => {
  const { dir, env, done } = sandbox();
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
  const { c, push, stopped } = fakeComputer(dir, env, lease);
  const lock = join(env.AGENT_CONSOLE_HOME, "computer", "lease.lock");
  try {
    await c.call("computer_reserve", { minutes: 60, task: "скрипт" });
    assert.equal(statusCli(env, "alpha").status, 0);
    // Замок держит живой процесс (этот) — ownerTook не проходит.
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "чужой" }));
    writeFileSync(push, "1");
    assert.ok(await until(() => stopped.length === 1));
    assert.equal(readLeaseFile(env).holder.agentId, "alpha", "аренду ещё не переписать");
    assert.deepEqual([statusCli(env, "alpha").status, statusCli(env, "alpha").stdout.trim()], [3, "owner"], "а скрипт уже на паузе");
    rmSync(lock);
    assert.ok(await until(() => readLeaseFile(env).holder?.owner === true), "повтор дошёл");
    assert.equal(statusCli(env, "alpha").status, 3);
  } finally { c.close(); done(); }
});

test("резерв: первое напоминание не прошло (не остановка) — резерв откатан, аренды нет", async () => {
  const { dir, env, done } = sandbox();
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
  const { c } = fakeComputer(dir, env, lease, { FAKE_COMPUTER_FAIL_ON: "keep" });
  try {
    await assert.rejects(c.call("computer_reserve", { minutes: 60 }), /драйвер не смог/);
    assert.equal(readLeaseFile(env).holder, null, "аренды не было — и нет");
    await c.call("computer_windows");
    await assert.rejects(c.call("computer_reserve", { minutes: 60 }), /драйвер не смог/);
    const h = readLeaseFile(env).holder;
    assert.equal(h.agentId, "alpha", "аренда была — осталась");
    assert.equal(h.reservedUntil, undefined, "а резерва нет");
  } finally { c.close(); done(); }
});

test("ownerGuard: резерв keys — мышь владельца замечается и без вызовов (событие); mouse — мышь скриптов не останавливает, Ctrl+Esc плашки — да; без плашки mouse не принимается", async () => {
  let t = 0;
  let cursorAt = { x: 100, y: 100 };
  let ticks = [];
  let stopOverlay = () => {};
  const modes = [];
  const overlay = { show() {}, hide() {}, point() {}, onStop(fn) { stopOverlay = fn; }, onGone() {}, mode: (m) => modes.push(m), stopKey: async () => null, visible: () => true, failed: () => false, close() {} };
  const driver = { call: async (op) => (op.op === "screens" ? { cx: cursorAt.x, cy: cursorAt.y, screens: [] } : {}), close() {} };
  const timers = { set: (fn) => { ticks.push(fn); return ticks.length; }, clear: () => { ticks = []; } };
  const later = { set: () => 1, clear: () => {} };
  const g = ownerGuard(driver, { overlay, now: () => t, timers, later });
  const events = [];
  g.onEvent((e) => events.push(e.event));
  await g.call({ op: "keep", input: "keys" });
  assert.ok(ticks.length, "сверка идёт и между напоминаниями");
  cursorAt = { x: 300, y: 100 };
  t = 1000;
  ticks[0]();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ["STOPPED"], "мышь владельца — событие сразу");
  await assert.rejects(g.call({ op: "keep", input: "keys" }), (e) => e.stopped);
  await g.call({ op: "resume" });
  // mouse: скрипт водит мышью — не остановка.
  await g.call({ op: "keep", input: "mouse" });
  cursorAt = { x: 900, y: 700 };
  t = 2000;
  await g.call({ op: "keep", input: "mouse" });
  await g.call({ op: "click", x: 5, y: 5 });
  cursorAt = { x: 50, y: 50 };
  await g.call({ op: "keep", input: "mouse" });
  assert.equal(events.length, 1);
  stopOverlay();
  assert.deepEqual(events, ["STOPPED", "STOPPED"], "Ctrl+Esc плашки — событие");
  await assert.rejects(g.call({ op: "keep", input: "mouse" }), (e) => e.stopped);
  const bare = ownerGuard(driver, { overlay: null, now: () => t, timers, later });
  await assert.rejects(bare.call({ op: "keep", input: "mouse" }), (e) => e.noStopKey === "none");
});

test("computer_reserve input mouse без плашки: отказ с объяснением, резерв откатан; неверный input — ошибка", async () => {
  const { env, done } = sandbox();
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
  const driver = ownerGuard({ call: async (op) => (op.op === "screens" ? { cx: 1, cy: 1, screens: [] } : {}), close() {} }, { overlay: null });
  const c = createComputer({ ownerIdle: async () => 0, driver, env, lease, wait: async () => {} });
  try {
    await assert.rejects(c.call("computer_reserve", { minutes: 5, input: "mouse" }), /нет плашки с Ctrl\+Esc[^]*input: "keys"/);
    assert.equal(readLeaseFile(env).holder, null);
    await assert.rejects(c.call("computer_reserve", { minutes: 5, input: "всё" }), /input — "keys"/);
    const ok = await c.call("computer_reserve", { minutes: 5, input: "keys" });
    assert.match(ok.text, /зарезервирован/);
    assert.equal(readLeaseFile(env).holder.input, "keys");
  } finally { c.close(); done(); }
});

test("ответ резерва агенту Codex: команда из песочницы ответит 4 — как работать иначе; агенту Claude — без этого", () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: T0 };
    const codex = leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock });
    const claude = leaseFor(env, selfOf("alpha", "claude", "Альфа", 101), { clock });
    assert.match(codex.reservedText(new Date(T0), 5), /песочнице Codex[^]*кодом 4[^]*computer_sequence/);
    assert.doesNotMatch(claude.reservedText(new Date(T0), 5), /песочниц/);
    const en = leaseFor({ ...env, AGENT_CONSOLE_LANG: "en" }, selfOf("beta", "codex", "Бета", 102), { clock });
    assert.match(en.reservedText(new Date(T0), 5), /Codex sandbox[^]*exit code 4/);
  } finally { done(); }
});

test("номер процесса достался другой программе: держатель без пульса — мёртв; с пульсом — жив", async () => {
  const { staleReason, beatFile, BEAT_STALE_MS } = await import("../console-core/computer-lease-file.mjs");
  const holder = { agentId: "alpha", pid: 4242, beat: true, since: new Date().toISOString(), lastActivity: new Date().toISOString() };
  assert.equal(staleReason(holder, { alive: () => true }), "dead", "пульса нет — номер чужой");
  assert.equal(staleReason(holder, { alive: () => true, beat: 1000 }), null);
  assert.equal(staleReason(holder, { alive: () => true, beat: BEAT_STALE_MS + 1 }), "dead");
  assert.equal(staleReason({ ...holder, beat: undefined }, { alive: () => true }), null, "старая аренда без пульса — по номеру, как раньше");
  const { env, done } = sandbox();
  try {
    const a = leaseFor(env, selfOf("alpha", "claude", "Альфа", 4242), { clock: { now: Date.now() } });
    a.acquire();
    assert.ok(existsSync(beatFile(env, "alpha", 4242)), "взял — пульс есть");
    assert.equal(a.mine(), true);
    rmSync(beatFile(env, "alpha", 4242));
    assert.equal(a.mine(), false, "пульс пропал — аренда ничья");
    assert.equal(computerForPage(env), null);
  } finally { done(); }
});

test("release и close отдают только аренду того же агента и того же процесса", () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: T0 };
    const a = leaseFor(env, selfOf("alpha", "claude", "Альфа", 101), { clock });
    const old = leaseFor(env, selfOf("alpha", "claude", "Альфа", 202), { clock });
    a.acquire();
    assert.equal(old.release("done"), false, "прежний процесс того же агента чужую аренду не отдаёт");
    old.close();
    assert.equal(readLeaseFile(env).holder.pid, 101);
    assert.equal(a.release("done"), true);
  } finally { done(); }
});

test("замок аренды: брошенный снимается, свой чужой не снимает; ждать дольше срока — текст по языку", async () => {
  const { withLeaseLock } = await import("../console-core/computer-lease.mjs");
  const { env, done } = sandbox();
  const lock = join(env.AGENT_CONSOLE_HOME, "computer", "lease.lock");
  try {
    mkdirSync(join(env.AGENT_CONSOLE_HOME, "computer"), { recursive: true });
    // Брошенный: процесс умер.
    writeFileSync(lock, JSON.stringify({ pid: 999999, token: "мёртвый" }));
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(withLeaseLock(env, () => 7, { alive: () => false }), 7);
    assert.equal(existsSync(lock), false);
    // Пока мы работали, наш замок сочли брошенным и взяли — чужой замок мы не снимаем.
    withLeaseLock(env, () => { writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "другой" })); });
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, "другой");
    assert.throws(() => withLeaseLock(env, () => 1, { timeoutMs: 50 }), /^Error: Аренда компьютера: замок занят/);
    assert.throws(() => withLeaseLock({ ...env, AGENT_CONSOLE_LANG: "en" }, () => 1, { timeoutMs: 50 }), /Computer lease: the lock/);
    rmSync(lock);
  } finally { done(); }
});

test("сообщение владельца, пришедшее ДО Ctrl+Esc, остановку не снимает; пришедшее после — снимает", async () => {
  const { dir, env, done } = sandbox();
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
  let ownerAt = null;
  const { c, push } = fakeComputer(dir, env, lease, {}, { ownerAt: () => ownerAt });
  try {
    await c.call("computer_screenshot");
    const before = Date.now();
    await new Promise((r) => setTimeout(r, 5));
    writeFileSync(push, "1");
    assert.ok(await until(() => readLeaseFile(env).holder?.owner === true));
    assert.equal(await c.resume({ after: before }), false, "старое сообщение");
    await assert.rejects(c.call("computer_windows"), (e) => e.stopped === true);
    await new Promise((r) => setTimeout(r, 5));
    ownerAt = Date.now();
    assert.equal(await c.resume({ after: ownerAt }), true);
    await c.call("computer_windows");
    assert.equal(readLeaseFile(env).holder.agentId, "alpha", "новое сообщение пропустило этого агента");
    assert.equal(statusCli(env, "alpha").status, 0, "метка остановки снята");
  } finally { c.close(); done(); }
});

test("команда для скриптов: чужого держателя не называет", () => {
  const { env, done } = sandbox();
  try {
    leaseFor(env, selfOf("alpha", "claude", "Альфа", process.pid), { clock: { now: Date.now() } }).acquire();
    const r = statusCli(env, "beta", "--json");
    assert.deepEqual(JSON.parse(r.stdout), { code: 3, state: "other" });
    assert.ok(!r.stdout.includes("alpha"));
  } finally { done(); }
});

test("помощник Windows: Ctrl+Esc сразу пишет событие STOPPED; release говорит, была ли остановка", () => {
  // Помощник — C# (computer-win-native.ps1) и разбор команд (computer-win.ps1), в порядке подключения.
  const ps = ["computer-win-native.ps1", "computer-win.ps1"].map((name) => readFileSync(fileURLToPath(new URL(`../claude-router/${name}`, import.meta.url)), "utf8")).join("\n");
  const took = ps.slice(ps.indexOf("static void OwnerTookOver()"), ps.indexOf("static float Scale()"));
  assert.match(took, /StopRequested = true;[^]*Console\.Out\.WriteLine\("\{\\"event\\":\\"STOPPED\\"\}"\); Console\.Out\.Flush\(\);/);
  assert.match(ps, /'release' \{ \[LiverOverlay\]::Release\(\); return @\{ stopped = \[LiverOverlay\]::StopRequested \} \}/);
});

// ── Вторая проверка 094ce45 ──

test("резерв не начался — аренда владельца возвращается целиком, с очередью, без писем", async () => {
  const { dir, env, done } = sandbox();
  const mail = [];
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: (to, text) => mail.push({ to, text }) });
  const waiter = leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock: { now: Date.now() } });
  let ownerAt = null;
  const { c } = fakeComputer(dir, env, lease, { FAKE_COMPUTER_FAIL_ON: "keep" }, { ownerAt: () => ownerAt });
  try {
    await c.call("computer_windows");
    lease.ownerTook();
    waiter.wait();
    const hold = readLeaseFile(env).holder;
    await new Promise((r) => setTimeout(r, 5));
    ownerAt = Date.now(); // владелец написал Альфе — она проходит через его аренду
    await assert.rejects(c.call("computer_reserve", { minutes: 30 }), /драйвер не смог/);
    assert.deepEqual(readLeaseFile(env).holder, hold, "аренда владельца на месте");
    assert.deepEqual(readLeaseFile(env).waiters.map((w) => w.agentId), ["beta"]);
    assert.deepEqual(mail, []);
  } finally { c.close(); done(); }
});

test("резерв не начался и вернуть некого — свободно, ждущим письмо", async () => {
  const { dir, env, done } = sandbox();
  const mail = [];
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: (to, text) => mail.push({ to, text }) });
  const waiter = leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock: { now: Date.now() } });
  const { c } = fakeComputer(dir, env, lease, { FAKE_COMPUTER_FAIL_ON: "keep" });
  try {
    // Держатель — мёртвый процесс: Альфа берёт поверх, Бета ждала его.
    mkdirSync(join(env.AGENT_CONSOLE_HOME, "computer"), { recursive: true });
    writeFileSync(leaseFile(env), JSON.stringify({ holder: { agentId: "gamma", name: "Гамма", engine: "claude", project: "life", pid: 999999, since: new Date().toISOString(), lastActivity: new Date().toISOString(), task: "" }, waiters: [{ agentId: "beta", name: "Бета", engine: "codex", project: "life", since: new Date().toISOString() }] }));
    void waiter;
    await assert.rejects(c.call("computer_reserve", { minutes: 30 }), /драйвер не смог/);
    assert.equal(readLeaseFile(env).holder, null);
    assert.deepEqual(mail.map((m) => m.to), ["beta"]);
    assert.match(mail[0].text, /^\[Панель\] Компьютер освободился: агент «Альфа» не смог начать резерв\./);
  } finally { c.close(); done(); }
});

function fakeOverlayProcess({ shortcut = true, ready = true } = {}) {
  const sent = [];
  let child = null;
  const spawnImpl = () => {
    const handlers = {};
    child = {
      connected: true, sent,
      on(ev, fn) { handlers[ev] = fn; },
      send(m, cb) { sent.push(m); cb?.(); },
      kill() { handlers.exit?.(); }, disconnect() {},
      emit(ev, arg) { handlers[ev]?.(arg); },
    };
    if (ready) setTimeout(() => child.emit("message", { ready: true, shortcut }), 5);
    return child;
  };
  return { spawnImpl, sent, child: () => child };
}

test("плашка (macOS, Linux): ready сообщает, занят ли Ctrl+Esc; stopKey ждёт ready; ушла — onGone", async () => {
  const { overlayProcess } = await import("../claude-router/computer.mjs");
  const make = (opts) => { const f = fakeOverlayProcess(opts); return { f, o: overlayProcess({ electron: "electron", exists: () => true, spawnImpl: f.spawnImpl, texts: {} }) }; };
  const ok = make({ shortcut: true });
  assert.equal(await ok.o.stopKey(1000), null);
  const taken = make({ shortcut: false });
  assert.equal(await taken.o.stopKey(1000), "shortcut", "Wayland, сочетание занято");
  const silent = make({ ready: false });
  assert.equal(await silent.o.stopKey(30), "start", "не поднялась");
  let gone = 0;
  ok.o.onGone(() => { gone++; });
  ok.o.mode(true);
  assert.deepEqual(ok.f.sent.at(-1), { cmd: "mode", mouse: true });
  ok.f.child().emit("exit");
  assert.equal(gone, 1);
  // Сам процесс плашки: результат регистрации — в ready, подсказка меняется по режиму.
  const src = readFileSync(fileURLToPath(new URL("../claude-router/computer-overlay.mjs", import.meta.url)), "utf8");
  assert.match(src, /shortcut = globalShortcut\.register\("Control\+Escape"[^]*isRegistered\("Control\+Escape"\)/);
  assert.match(src, /send\(\{ ready: true, shortcut \}\)/);
  assert.match(src, /message\.cmd === "mode"[^]*ui\.hintStop : ui\.hint/);
  const { uiTexts } = await import("../claude-router/computer.mjs");
  const t = uiTexts({ AGENT_CONSOLE_LANG: "ru" }, "", { moveHint: true });
  assert.match(t.hint, /мыши/);
  assert.doesNotMatch(t.hintStop, /мыш/, "при резерве mouse — без «движения мыши»");
});

test("ownerGuard: mouse — только с плашкой, занявшей Ctrl+Esc; ушла посреди резерва — сразу сверка мыши", async () => {
  let cursorAt = { x: 10, y: 10 };
  let ticks = [];
  const timers = { set: (fn) => { ticks.push(fn); return ticks.length; }, clear: () => { ticks = []; } };
  const driver = { call: async (op) => (op.op === "screens" ? { cx: cursorAt.x, cy: cursorAt.y, screens: [] } : {}), close() {} };
  const overlayWith = (stopKey) => {
    const o = { modes: [], show() {}, hide() {}, point() {}, onStop() {}, onGone(fn) { o.gone = fn; }, mode: (m) => o.modes.push(m), stopKey: async () => stopKey, visible: () => true, failed: () => false, close() {} };
    return o;
  };
  const refused = ownerGuard(driver, { overlay: overlayWith("shortcut"), timers, later: { set: () => 1, clear() {} } });
  await assert.rejects(refused.call({ op: "keep", input: "mouse" }), (e) => e.noStopKey === "shortcut");
  const o = overlayWith(null);
  const g = ownerGuard(driver, { overlay: o, timers, later: { set: () => 1, clear() {} } });
  const events = [];
  g.onEvent((e) => events.push(e.event));
  await g.call({ op: "keep", input: "mouse" });
  assert.deepEqual(o.modes, [true], "подсказка плашки — без мыши");
  cursorAt = { x: 500, y: 500 }; // скрипт водит мышью — не остановка
  await g.call({ op: "keep", input: "mouse" });
  assert.deepEqual(events, []);
  o.gone(); // плашка упала — у владельца нет Ctrl+Esc
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(ticks.length, "сверка включилась сразу");
  cursorAt = { x: 900, y: 100 };
  ticks.at(-1)();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ["STOPPED"], "теперь мышь — остановка");
});

test("computer_reserve mouse при занятом Ctrl+Esc — отказ с причиной (ru, en)", async () => {
  for (const [lang, re] of [["ru", /Ctrl\+Esc \(сочетание занято системой/], ["en", /could not take Ctrl\+Esc/]]) {
    const { env, done } = sandbox();
    const e = { ...env, AGENT_CONSOLE_LANG: lang };
    const lease = createLease({ env: e, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
    const overlay = { show() {}, hide() {}, point() {}, onStop() {}, onGone() {}, mode() {}, stopKey: async () => "shortcut", visible: () => true, failed: () => false, close() {} };
    const driver = ownerGuard({ call: async (op) => (op.op === "screens" ? { cx: 1, cy: 1, screens: [] } : {}), close() {} }, { overlay });
    const c = createComputer({ ownerIdle: async () => 0, driver, env: e, lease, wait: async () => {} });
    try {
      await assert.rejects(c.call("computer_reserve", { minutes: 5, input: "mouse" }), re);
      assert.equal(readLeaseFile(e).holder, null);
    } finally { c.close(); done(); }
  }
});

test("роутер: ownerAt — время получения сообщения, а не доставки; снимает остановку только полученное после неё", async () => {
  const { noteOwnerDelivered, computerGateStep } = await import("../claude-router/router-computer.mjs");
  const st = { ownerSeq: 0, ownerAt: null, stoppedAt: null, stopTime: null, resumedAt: null };
  assert.equal(computerGateStep(st, "computer_gate", 1000).text, "fresh");
  // Владелец написал в 1500, Ctrl+Esc в 2000, доставлено агенту в 3000.
  computerGateStep(st, "computer_stopped", 2000);
  noteOwnerDelivered(st, [{ fromOwner: true, receivedAt: 1500, text: "до" }, { fromOwner: false, receivedAt: 2500 }, { fromOwner: true, contextOnly: true, receivedAt: 2600 }]);
  assert.equal(st.ownerAt, 1500, "время получения, только доставленные сообщения владельца");
  assert.ok(computerGateStep(st, "computer_gate", 3000).error, "написанное до Ctrl+Esc остановку не снимает");
  noteOwnerDelivered(st, [{ fromOwner: true, receivedAt: 2100 }]);
  const open = computerGateStep(st, "computer_gate", 3100);
  assert.deepEqual(open, { text: "fresh", ownerAt: 2100 });
});

test("resume без времени сообщения не снимает; остановка переживает перезапуск (метка); resume гасит повтор аренды владельцу", async () => {
  const { dir, env, done } = sandbox();
  const lease = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
  const first = fakeComputer(dir, env, lease);
  try {
    await first.c.call("computer_screenshot");
    writeFileSync(first.push, "1");
    assert.ok(await until(() => readLeaseFile(env).holder?.owner === true));
    assert.equal(await first.c.resume({ after: null }), false, "null — не снимает");
    assert.equal(await first.c.resume(), false);
  } finally { first.c.close(); }
  // Перезапуск: новый процесс, новая аренда, помощник без памяти — остановку помнит метка.
  const lease2 = createLease({ env, self: selfOf("alpha", "claude", "Альфа", process.pid), notify: () => {} });
  const second = fakeComputer(dir, env, lease2);
  try {
    await assert.rejects(second.c.call("computer_windows"), (e) => e.stopped === true);
    assert.equal(await second.c.resume({ after: Date.now() - 60_000 }), false, "сообщение старше остановки");
    assert.equal(await second.c.resume({ after: Date.now() + 1 }), true);
  } finally { second.c.close(); }
  // Повтор аренды владельцу гаснет на resume: замок занят, владелец написал — аренду не трогать.
  const lease3 = createLease({ env, self: selfOf("delta", "claude", "Дельта", process.pid), notify: () => {} });
  const third = fakeComputer(dir, env, lease3);
  const lock = join(env.AGENT_CONSOLE_HOME, "computer", "lease.lock");
  try {
    writeFileSync(leaseFile(env), JSON.stringify({ holder: null, waiters: [] }));
    await third.c.call("computer_windows");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "занят" }));
    writeFileSync(third.push, "1");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(await third.c.resume({ after: Date.now() + 1 }), true);
    rmSync(lock);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(readLeaseFile(env).holder.agentId, "delta", "повтор погашен — аренда не стала владельца");
  } finally { third.c.close(); done(); }
});

test("изоляция: реестр не прочесть — считается закрытым", () => {
  const { env, done } = sandbox();
  try {
    const clock = { now: T0 };
    leaseFor(env, selfOf("alpha", "claude", "Альфа", 101), { clock }).acquire({ task: "задача" });
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), "{ испорчен");
    assert.throws(() => leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock }).acquire(), (e) => !e.message.includes("Альфа") && !e.message.includes("задача") && /другой агент/.test(e.message));
  } finally { done(); }
});

test("замок аренды: брошенный ломают по одному (замок на замок), чужой не трогают; живой и свежий — не брошенный", async () => {
  const { withLeaseLock } = await import("../console-core/computer-lease.mjs");
  const { utimesSync } = await import("node:fs");
  const { env, done } = sandbox();
  const lock = join(env.AGENT_CONSOLE_HOME, "computer", "lease.lock");
  try {
    mkdirSync(join(env.AGENT_CONSOLE_HOME, "computer"), { recursive: true });
    // Умер, но замок только что сменился — ещё не брошенный.
    writeFileSync(lock, JSON.stringify({ pid: 999999, token: "t1" }));
    assert.throws(() => withLeaseLock(env, () => 1, { timeoutMs: 0, alive: () => false }), /замок занят/);
    // Умер, и замок постарше — брошенный.
    const old = (Date.now() - 5000) / 1000;
    utimesSync(lock, old, old);
    assert.equal(withLeaseLock(env, () => 2, { alive: () => false }), 2);
    assert.equal(existsSync(lock), false);
    // Брошенный уже ломает другой (его замок на замок есть) — не ломаем второй раз.
    writeFileSync(lock, JSON.stringify({ pid: 999999, token: "t2" }));
    utimesSync(lock, old, old);
    writeFileSync(`${lock}.break-t2`, "");
    assert.throws(() => withLeaseLock(env, () => 3, { timeoutMs: 50, alive: () => false }), /замок занят/);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, "t2");
    // Ломавший упал давно — его замок на замок убирается, и брошенный снимается.
    const older = (Date.now() - 60_000) / 1000;
    utimesSync(`${lock}.break-t2`, older, older);
    assert.equal(withLeaseLock(env, () => 4, { alive: () => false }), 4);
    assert.equal(existsSync(`${lock}.break-t2`), false);
    // Живой держатель, свежий замок — ждём, не ломаем.
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "live" }));
    assert.throws(() => withLeaseLock(env, () => 5, { timeoutMs: 50 }), /замок занят/);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, "live");
    rmSync(lock);
    const src = readFileSync(fileURLToPath(new URL("../console-core/computer-lease.mjs", import.meta.url)), "utf8");
    assert.doesNotMatch(src, /renameSync/, "чужие замки не переименовываются");
  } finally { done(); }
});

test("помощник Windows: печать, путь мыши, сдвиг и перетаскивание бросают дело сразу после Ctrl+Esc", { skip: process.platform !== "win32" }, () => {
  const script = fileURLToPath(new URL("../claude-router/computer-win-native.ps1", import.meta.url)); // код на C# помощника
  const ps = readFileSync(script, "utf8");
  for (const fn of ["Type(string text)", "MoveBy(int[] steps, int stepMs)", "Glide(int[] xy, int stepMs)", "DragPath(int x", "Drag(int x, int y, int toX, int toY)"]) {
    const body = ps.slice(ps.indexOf(`public static void ${fn}`), ps.indexOf(`public static void ${fn}`) + 700);
    assert.match(body, /CheckStop\(\)/, fn);
  }
  assert.match(readFileSync(fileURLToPath(new URL("../claude-router/computer-win.ps1", import.meta.url)), "utf8"), /@\('STOPPED', 'NOPLACE'\) -contains \$inner\.Message/);
  // Исполнением: StopRequested — и ни одного нажатия: бросает до первого шага.
  const probe = [
    "$ErrorActionPreference = 'Stop'",
    `$text = [IO.File]::ReadAllText('${script.replaceAll("'", "''")}')`,
    "$start = $text.IndexOf(\"-TypeDefinition @'\") + 18; $end = $text.IndexOf(\"'@\", $start)",
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
    "Add-Type -Language CSharp -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition $text.Substring($start, $end - $start)",
    "[LiverOverlay]::StopRequested = $true",
    "$out = @()",
    "foreach ($call in @({ [LiverDesk]::Type('x') }, { [LiverDesk]::MoveBy([int[]]@(5, 5), 0) }, { [LiverDesk]::Glide([int[]]@(1, 1), 0) })) { try { & $call; $out += 'ran' } catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; $out += $e.Message } }",
    "Write-Output ($out -join ',')",
  ].join("; ");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe], { windowsHide: true, encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "STOPPED,STOPPED,STOPPED");
});

test("замок без token: свежий — ждут, брошенный (упал между open и write) — снимается, а не держит всех вечно", async () => {
  const { utimesSync } = await import("node:fs");
  const { withLeaseLock } = await import("../console-core/computer-lease.mjs");
  const { dir, env, done } = sandbox();
  try {
    const lock = join(dirname(leaseFile(env)), "lease.lock");
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, "");
    assert.throws(() => withLeaseLock(env, () => "x", { timeoutMs: 200 }), "свежий пустой замок не ломают");
    const old = (Date.now() - 3600_000) / 1000;
    utimesSync(lock, old, old);
    assert.equal(withLeaseLock(env, () => "взят", { timeoutMs: 2000 }), "взят");
    assert.equal(existsSync(lock), false, "свой замок снят");
    assert.equal(existsSync(dir), true);
  } finally { done(); }
});

test("роутер: повторный computer_stopped не отодвигает время остановки; снятие остановки — fresh для драйвера", async () => {
  const { noteOwnerDelivered, computerGateStep } = await import("../claude-router/router-computer.mjs");
  // Роутер перезапущен: остановки не знает, метка аренды — с 1000; владелец написал в 1500.
  const st = { ownerSeq: 3, ownerAt: null, stoppedAt: null, stopTime: null, resumedAt: 3 };
  noteOwnerDelivered(st, [{ fromOwner: true, receivedAt: 1500 }]);
  computerGateStep(st, "computer_stopped", 2000, { at: 1000 });
  assert.equal(st.stopTime, 1000, "время — по метке, а не время вызова");
  computerGateStep(st, "computer_stopped", 2500, {});
  assert.equal(st.stopTime, 1000, "повтор не отодвигает");
  computerGateStep(st, "computer_stopped", 2600, { at: 9999 });
  assert.equal(st.stopTime, 1000, "время из будущего не принимается");
  st.resumedAt = st.ownerSeq; // сообщение уже засчитано раньше (перезапуск chat-mcp)
  assert.deepEqual(computerGateStep(st, "computer_gate", 3000), { text: "fresh", ownerAt: 1500 });
  assert.equal(computerGateStep(st, "computer_gate", 3100).text, "ok");
});
