// Один компьютер на всех агентов (console-core/computer-lease.mjs): второй агент получает
// отказ с тем, кто держит и как его спросить; аренда отдаётся по computer_done, простою,
// смерти держателя и когда владелец забирает управление; ждущие получают письмо панели;
// computer_status; двое одновременно не выигрывают; MCP-сервер Claude и инструменты моста
// Codex делят одну аренду. Всё — во временном каталоге консоли и с поддельным драйвером.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { createComputer, processDriver } from "../claude-router/computer.mjs";
import { createComputerTools } from "../codex-bridge/computer-tools.mjs";
import { takeApprovedAccess } from "../codex-bridge/child-env.mjs";
import { LEASE_IDLE_MS, cleanTask, computerLease, createLease, leaseFile, readLeaseFile } from "../console-core/computer-lease.mjs";
import { formatPrompt, listStartRequests, readInbox, writePanelState } from "../console-core/timers.mjs";
import { computerForPage } from "../web-panel/server.mjs";

const SERVER = fileURLToPath(new URL("../claude-router/computer-mcp.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("./fixtures/fake-computer.mjs", import.meta.url));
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

test("createComputer: занято — отказ до драйвера; владелец забрал управление и computer_done — аренда отдана", async () => {
  const { dir, env, done } = sandbox();
  const log = join(dir, "ops.log");
  const stop = join(dir, "stop");
  const mail = [];
  const clock = { now: T0 };
  const drv = () => processDriver([process.execPath, FAKE], { env: { ...env, FAKE_COMPUTER_LOG: log, FAKE_COMPUTER_STOP_FILE: stop } });
  const a = createComputer({ driver: drv(), env, dir: join(dir, "shots-a"), wait: async () => {}, lease: leaseFor(env, selfOf("alpha", "claude", "Альфа", 101), { clock, mail }) });
  const b = createComputer({ driver: drv(), env, dir: join(dir, "shots-b"), wait: async () => {}, lease: leaseFor(env, selfOf("beta", "codex", "Бета", 102), { clock, mail }) });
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
    assert.equal(readLeaseFile(env).holder, null, "Ctrl+Esc владельца освобождает компьютер");
    assert.match(mail.at(-1).text, /владелец забрал управление у агента «Альфа»/);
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
