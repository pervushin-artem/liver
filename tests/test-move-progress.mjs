// Переезд каталогов агентов по проектам глазами владельца: служба может
// не ответить на quit agents, пока агенты посреди хода, а страница, шапка и окно Liver обязаны
// показать ход переезда и не поднимать новые супервизоры и серверы. Здесь, во временных профилях,
// без настоящей службы:
//   - ход переезда (console-core/move-progress.mjs) для страницы;
//   - метка переезда «move» (console-core/panel-stop-mark.mjs) — одна на все переезды:
//     ensureSupervisor, open.mjs, служба Linux и macOS и шапка панели её уважают;
//   - остановка с заглушками агентов: кто посреди хода — видно по именам, без ответа службы
//     переезд называет, кто не остановился, а не «нет ответа»;
//   - ожидание занятых, откат с возвратом решений службы и запуском тех, кто работал;
//   - сбой остановки: новая служба — только после выхода прежней, взявшей quit; подъём
//     агентов поднимает службу снова, если она ушла или не отвечает;
//   - без явных шагов и без песочницы настоящие остановка и подъём отказываются;
//   - сервер панели: занятые до начала и в момент нажатия, ход во время, причина неудачи кодом.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { killAndWait, removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { commandsDir, resultsDir, statusPath } from "../console-core/agent-status.mjs";
import { saveConfig } from "../console-core/config.mjs";
import { busyAgents, moveActive, moveProgressPath, readMoveProgress, writeMoveProgress } from "../console-core/move-progress.mjs";
import { clearStopMark, moveHold, writeStopMark } from "../console-core/panel-stop-mark.mjs";
import { configPath } from "../console-core/paths.mjs";
import { listFleet } from "../console-core/service/fleet.mjs";
import { markStopped, stoppedAt } from "../console-core/service/operator-stop.mjs";
import { runService } from "../console-core/service/service.mjs";
import { ensureSupervisor } from "../console-core/supervisor.mjs";
import { MoveError, QUIT_WAIT_MS, refuseLiveUnderTest, restoreRunning, stopEverything, stopWebPanel } from "../install/move-to-liver.mjs";
import { waitForIdle, withStopped } from "../install/move-to-projects.mjs";
import { launchAuthorization } from "../web-panel/auth.mjs";
import { openPanel } from "../web-panel/open-panel.mjs";
import { startServer } from "../web-panel/server.mjs";
import { cleanEnv, cleanPanelOptions, cleanProfileEnv } from "./helpers/clean-machine.mjs";

const DEAD = 2 ** 30;

function sandbox() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "move-progress-")));
  const env = cleanEnv(root);
  mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime"), { recursive: true });
  // Порт панели — для метки переезда; сама метка — в своей временной папке, не в общей.
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "web-panel.json"), JSON.stringify({ port: 40000 + Math.floor(Math.random() * 20000), secret: "s" }));
  const marks = join(root, "marks");
  mkdirSync(marks);
  return { root, env, marks, port: JSON.parse(readFileSync(join(env.AGENT_CONSOLE_HOME, "web-panel.json"), "utf8")).port, done: () => removeTestDir(root) };
}
async function withSandbox(fn) { const s = sandbox(); try { await fn(s); } finally { s.done(); } }

/** Снимок службы: живая (pid — этот процесс или заглушка службы), свежий пульс. agents — [{name, state, pid}]. */
function publish(env, agents, { supervisor = process.pid } = {}) {
  writeFileSync(statusPath(env), JSON.stringify({
    version: 1, supervisor: { pid: supervisor, mode: "headless", startedAt: new Date().toISOString() }, writtenAt: new Date().toISOString(),
    agents: agents.map((a) => ({ key: `claude:${a.name}`, kind: "claude", name: a.name, state: a.state, pid: a.pid ?? null, chats: a.chats ?? null })),
  }));
}

/**
 * Подменная служба: забирает команды из каталога и решает, что с ними делать. Ответ может быть
 * обещанием: как настоящая служба, она отвечает, когда снятые агенты уже вышли.
 */
function fakeService(env, onCommand) {
  const timer = setInterval(() => {
    const dir = commandsDir(env);
    for (const name of existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")) : []) {
      let command;
      try { command = JSON.parse(readFileSync(join(dir, name), "utf8")); rmSync(join(dir, name)); } catch { continue; }
      Promise.resolve(onCommand(command)).then((answer) => {
        if (!answer) return;
        mkdirSync(resultsDir(env), { recursive: true });
        writeFileSync(join(resultsDir(env), `${command.id}.json`), JSON.stringify({ id: command.id, ...answer, at: new Date().toISOString() }));
      });
    }
  }, 50);
  return { stop: () => clearInterval(timer) };
}

/** Заглушки агентов — настоящие процессы, которые живут, пока их не снимут. */
function fakeAgents(names) {
  return names.map((name) => ({ name, child: spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true }) }));
}
const stopAgents = (agents) => Promise.all(agents.map((a) => killAndWait(a.child, { what: `заглушка «${a.name}»` })));
const ended = ({ child }) => child.exitCode !== null || child.signalCode !== null;
/** isAlive по самим заглушкам: номер вышедшего процесса система вправе отдать чужому. */
const aliveAmong = (agents) => (pid) => agents.some((a) => a.child.pid === pid && !ended(a));

test("ход переезда для страницы: шаги, «идёт» — только у живого процесса; занятые — посреди хода", () => withSandbox(({ env }) => {
  assert.equal(moveActive(env), false);
  writeMoveProgress(env, { step: "waiting", names: "Разработчик" });
  assert.equal(moveActive(env), true);
  for (const step of ["stopping", "moving", "starting", "restoring"]) { writeMoveProgress(env, { step }); assert.equal(moveActive(env), true, step); }
  for (const step of ["done", "failed"]) { writeMoveProgress(env, { step }); assert.equal(moveActive(env), false, step); }
  writeMoveProgress(env, { step: "stopping" }, { pid: DEAD });
  assert.equal(moveActive(env), false, "процесса переезда нет (убит, пропало питание)");
  assert.throws(() => writeMoveProgress(env, { step: "что-то" }), /неизвестный шаг/);
  assert.deepEqual(busyAgents({ running: true, agents: [
    { key: "claude:a", name: "a", state: "working" }, { key: "claude:b", name: "b", state: "idle" },
    { key: "claude:c", name: "c", state: "idle", chats: [{ key: "dm-1", state: "working" }] }, { key: "claude:d", name: "d", state: "permission-wait" },
  ] }).map((a) => a.name), ["a", "c", "d"]);
  assert.deepEqual(busyAgents({ running: false, agents: [{ key: "claude:a", name: "a", state: "working" }] }), [], "служба не работает — занятых не видно");
}));

test("одна метка переезда «move»: ensureSupervisor, open.mjs и служба Linux и macOS не поднимают ничего; «stop» и чужой процесс не держат", () => withSandbox(async ({ env, marks, port }) => {
  const hold = (e) => moveHold(e, { dir: marks });
  assert.equal(hold(env), null);
  writeStopMark(port, "stop", { dir: marks });
  assert.equal(hold(env), null, "«Остановить» — не переезд: службу поднимать можно");
  writeStopMark(port, "move", { dir: marks });
  assert.equal(hold(env)?.reason, "move");
  let spawned = 0;
  const spawnImpl = () => { spawned++; throw new Error("не должен запускаться"); };
  assert.equal(await ensureSupervisor({ env, status: { running: false }, spawnImpl, platform: "linux", hold }), "held");
  assert.equal(await ensureSupervisor({ env, status: { running: false }, spawnImpl, platform: "win32", hold }), "held");
  assert.equal(spawned, 0);
  let servers = 0;
  await assert.rejects(openPanel({ env, settings: { port, secret: "s" }, stopMarkDir: marks, fetchImpl: async () => { throw new Error("нет"); }, startServer: () => { servers++; }, openBrowser: false }), /переезд|being moved/);
  assert.equal(servers, 0, "сервер не поднят");
  const logs = [];
  await runService({ env, platform: "linux", log: (line) => logs.push(line), hold });
  assert.match(logs.join("\n"), /переезд/, "служба вышла, ничего не подняв");
  writeStopMark(port, "move", { dir: marks, pid: DEAD });
  assert.equal(hold(env), null, "процесса переезда нет (убит, пропало питание)");
  writeStopMark(port, "move", { dir: marks });
  // Переезд снял метку перед подъёмом — запуск снова идёт обычным путём.
  clearStopMark(port, { dir: marks, reason: "move" });
  await assert.rejects(ensureSupervisor({ env, status: { running: false }, spawnImpl, platform: "linux", hold }), /не должен/);
  assert.equal(spawned, 1);
}));

test("агенты посреди хода, служба не ответила: переезд называет, кто не остановился, ход «5 из 7 — ждём …» виден", () => withSandbox(async ({ env }) => {
  const names = ["Один", "Два", "Три", "Четыре", "Пять", "Разработчик", "Тестировщик"];
  const pidOf = (i) => 900_001 + i;
  // Кто жив, решает тест (isAlive), а не машина: «5 из 7» не зависит от того, как быстро система
  // снимает процессы и кому отдаёт их номера. Служба — номер этого процесса: её снимок свежий.
  const living = new Set([process.pid, ...names.map((_, i) => pidOf(i))]);
  publish(env, names.map((name, i) => ({ name, pid: pidOf(i), state: i >= 5 ? "working" : "idle" })));
  // Служба гасит свободных, а занятых и ответ — нет: остановку она взяла
  // и выйдет по ней — позже, чем переезд перестал ждать ответа.
  const service = fakeService(env, (command) => {
    if (command.action === "quit") for (let i = 0; i < 5; i++) living.delete(pidOf(i));
    return null;
  });
  const steps = [];
  const saved = {};
  const logs = [];
  const log = (line) => {
    logs.push(line);
    if (/жду, пока прежняя служба выйдет/.test(line)) setTimeout(() => living.delete(process.pid), 200);
  };
  try {
    await assert.rejects(stopEverything(env, log, saved, { stopPanel: false, quitWaitMs: 2000, exitWaitMs: 15_000, stepMs: 50, isAlive: (pid) => living.has(pid), progress: (p) => steps.push(p) }), (error) => {
      assert.ok(error instanceof MoveError);
      assert.equal(error.code, "quit-no-answer");
      assert.equal(error.params.names, "Разработчик, Тестировщик");
      assert.match(error.message, /не ответила на остановку за 2 с; не остановились: Разработчик, Тестировщик/);
      return true;
    });
  } finally { service.stop(); }
  assert.match(logs.join("\n"), /жду, пока прежняя служба выйдет/);
  assert.ok(!living.has(process.pid), "подниматься можно только после выхода прежней службы: иначе её примут за работающую, а она уйдёт");
  assert.equal(saved.supervisorPid, process.pid);
  assert.ok(steps.some((p) => p.done === 5 && p.total === 7 && p.waiting.join() === "Разработчик,Тестировщик"), JSON.stringify(steps.at(-1)));
  assert.deepEqual(saved.before.map((a) => [a.name, a.state]), names.map((n, i) => [n, i >= 5 ? "working" : "idle"]), "снимок до остановки сохранён — по нему поднимутся");
}));

test("служба не взяла остановку: команда отозвана, ждать выхода службы нечего — она работает дальше", () => withSandbox(async ({ env }) => {
  publish(env, [{ name: "Один", pid: process.pid, state: "idle" }]);
  const began = Date.now();
  await assert.rejects(stopEverything(env, () => {}, {}, { stopPanel: false, quitWaitMs: 600, exitWaitMs: 30_000, stepMs: 50 }), (error) => error.code === "quit-no-answer" && error.params.names === "Один");
  assert.ok(Date.now() - began < 10_000, `не ждал выхода службы: ${Date.now() - began} мс`);
  assert.deepEqual(readdirSync(commandsDir(env)).filter((n) => n.endsWith(".json")), [], "quit не остался в очереди: служба не выйдет потом сама");
  // Отзыв надёжен, только пока ожидание ответа не короче срока жизни команды у службы:
  // не взятая к отзыву команда уже просрочена, и служба её не исполнит.
  const root = join(import.meta.dirname, "..");
  const psMaxAge = Number(/function Read-PanelCommands\([^)]*\[int\]\$MaxAgeSeconds = (\d+)\)/.exec(readFileSync(join(root, "panel", "agent-status.ps1"), "utf8"))?.[1]);
  const nodeMaxAge = Number(/const COMMAND_MAX_AGE_MS = ([\d_]+);/.exec(readFileSync(join(root, "console-core", "service", "commands.mjs"), "utf8"))?.[1].replace(/_/g, ""));
  assert.ok(psMaxAge > 0 && nodeMaxAge > 0, "сроки команд найдены в коде");
  assert.ok(QUIT_WAIT_MS >= psMaxAge * 1000 && QUIT_WAIT_MS >= nodeMaxAge, `QUIT_WAIT_MS ${QUIT_WAIT_MS} ≥ срока команды (Windows ${psMaxAge} с, Linux и macOS ${nodeMaxAge} мс)`);
}));

test("служба ответила, но остановила не всех — причина её словами и кто работает", () => withSandbox(async ({ env }) => {
  const agents = fakeAgents(["Один", "Разработчик"]);
  const [supervisor] = fakeAgents(["служба"]);
  agents.push(supervisor);
  try {
    publish(env, agents.slice(0, 2).map((a) => ({ name: a.name, pid: a.child.pid, state: "idle" })), { supervisor: supervisor.child.pid });
    const service = fakeService(env, async (command) => {
      if (command.action !== "quit") return null;
      await killAndWait(agents[0].child, { what: "заглушка агента" });
      setTimeout(() => supervisor.child.kill(), 300);   // ответила и выходит — как настоящая
      return { ok: false, message: "Остановил не всех. Остановлены: Один. Не остановились: Разработчик (процесс 1 не завершился)" };
    });
    try {
      await assert.rejects(stopEverything(env, () => {}, {}, { stopPanel: false, quitWaitMs: 15_000, exitWaitMs: 15_000, stepMs: 50, isAlive: aliveAmong(agents) }), (error) => error.code === "quit-partial" && error.params.names === "Разработчик" && /Не остановились: Разработчик/.test(error.params.message));
    } finally { service.stop(); }
    assert.ok(ended(supervisor), "ответила «не всех» — новая служба поднимется после выхода прежней");
  } finally { await stopAgents(agents); }
}));

test("служба ответила и вышла — остановка удалась, снимок до неё сохранён", () => withSandbox(async ({ env }) => {
  const agents = fakeAgents(["Один"]);
  try {
    publish(env, [{ name: "Один", pid: agents[0].child.pid, state: "idle" }, { name: "Спящий", state: "sleeping" }]);
    const service = fakeService(env, async (command) => {
      if (command.action !== "quit") return null;
      await killAndWait(agents[0].child, { what: "заглушка агента" });
      setTimeout(() => rmSync(statusPath(env), { force: true }), 200);   // служба вышла — снимка нет
      return { ok: true, message: "Агенты остановлены, служба останавливается. Остановил 1." };
    });
    const saved = {};
    try { await stopEverything(env, () => {}, saved, { stopPanel: false, quitWaitMs: 15_000, stepMs: 50, settleMs: 0, isAlive: aliveAmong(agents) }); } finally { service.stop(); }
    assert.ok(ended(agents[0]));
    assert.deepEqual(saved.before.map((a) => [a.name, Boolean(a.pid)]), [["Один", true], ["Спящий", false]]);
  } finally { await stopAgents(agents); }
}));

test("остановка для переезда: отметок «остановлен человеком» не остаётся, а прежние — на месте; и когда служба ответила отказом", () => withSandbox(async ({ env, root }) => {
  saveConfig({ version: 1, projects: [{ id: "p", workDir: root }], agents: ["one", "held"].map((id) => ({ id, engine: "claude", project: "p", purpose: "t" })) }, configPath(env));
  const fleet = listFleet({ env, consoles: () => true });
  for (const agent of fleet) mkdirSync(agent.stateDir, { recursive: true });
  const [one, held] = ["one", "held"].map((name) => fleet.find((agent) => agent.name === name));
  markStopped(held, Date.now());
  for (const ok of [true, false]) {
    publish(env, [{ name: "one", state: "idle" }]);
    const service = fakeService(env, (command) => {
      if (command.action !== "quit") return null;
      markStopped(one, Date.now()); // так служба отмечает каждого, кого гасит
      setTimeout(() => rmSync(statusPath(env), { force: true }), 200);
      return { ok, message: "" };
    });
    try {
      const stopping = stopEverything(env, () => {}, {}, { stopPanel: false, quitWaitMs: 15_000, exitWaitMs: 300, stepMs: 50, settleMs: 0 });
      if (ok) await stopping; else await assert.rejects(stopping, MoveError);
    } finally { service.stop(); }
    assert.deepEqual([stoppedAt(one), stoppedAt(held) === null], [null, false], `ответ службы: ${ok}`);
  }
}));

test("после переезда работавшие снова работают, спавшие — спят: служба получает start только для тех, кто работал", () => withSandbox(async ({ env }) => {
  const before = [
    { key: "claude:worker", name: "worker", pid: 101, state: "working" }, { key: "claude:idle", name: "idle", pid: 102, state: "idle" },
    { key: "claude:sleeper", name: "sleeper", pid: null, state: "sleeping" }, { key: "claude:back", name: "back", pid: 104, state: "idle" },
  ];
  // Служба поднялась после переезда: работавшие лежат спящими, back уже поднялся сам.
  publish(env, [{ name: "worker", state: "sleeping" }, { name: "idle", state: "closed" }, { name: "sleeper", state: "sleeping" }, { name: "back", state: "idle", pid: process.pid }]);
  const started = [];
  const service = fakeService(env, (command) => { started.push(command.target); return { ok: command.target !== "claude:idle", message: command.target === "claude:idle" ? "нет токена" : "запускаю" }; });
  const logs = [];
  try {
    let ensured = 0;
    const result = await restoreRunning(env, before, (line) => logs.push(line), { waitMs: 2000, stepMs: 50, resultMs: 3000, ensure: async () => { ensured++; } });
    assert.equal(ensured, 0, "служба отвечает — поднимать её снова незачем");
    assert.deepEqual(started.sort(), ["claude:idle", "claude:worker"]);
    assert.deepEqual(result, { started: ["worker"], failed: ["idle (нет токена)"] });
    assert.match(logs.join("\n"), /не поднялись: idle \(нет токена\)/, "кто не поднялся и почему — в журнале");
  } finally { service.stop(); }
}));

test("прежняя служба ушла посреди подъёма (исполнила запоздалую остановку): служба поднимается снова, работавшие запущены", () => withSandbox(async ({ env }) => {
  const before = [{ key: "claude:worker", name: "worker", pid: 101, state: "working" }, { key: "claude:helper", name: "helper", pid: 102, state: "idle" }];
  const [old] = fakeAgents(["прежняя служба"]);
  try {
    publish(env, [{ name: "worker", state: "sleeping" }, { name: "helper", state: "closed" }], { supervisor: old.child.pid });
    // Прежняя служба на start не отвечает и выходит; новую поднимает ensure.
    let fresh = false;
    const starts = [];
    const service = fakeService(env, (command) => {
      if (command.action !== "start") return null;
      if (!fresh) { old.child.kill(); rmSync(statusPath(env), { force: true }); return null; }
      starts.push(command.target);
      return { ok: true, message: "запускаю" };
    });
    const ensured = [];
    const logs = [];
    try {
      const result = await restoreRunning(env, before, (line) => logs.push(line), {
        waitMs: 3000, stepMs: 50, resultMs: 800,
        ensure: async (e) => { ensured.push(e); fresh = true; publish(env, [{ name: "worker", state: "sleeping" }, { name: "helper", state: "closed" }]); return "started"; },
      });
      assert.equal(ensured.length, 1, "служба поднята снова — один раз");
      assert.deepEqual(starts.sort(), ["claude:helper", "claude:worker"], "работавшим start отправлен новой службе");
      assert.deepEqual(result, { started: ["worker", "helper"], failed: [] });
      assert.match(logs.join("\n"), /поднимаю службу снова/);
    } finally { service.stop(); }
  } finally { await stopAgents([old]); }

  // Служба так и не поднялась после переезда — тоже попытка поднять её, а не молча «не запущены».
  rmSync(statusPath(env), { force: true });
  let asked = 0;
  const result = await restoreRunning(env, before, () => {}, { waitMs: 200, stepMs: 50, resultMs: 200, ensure: async () => { asked++; } });
  assert.equal(asked, 1);
  assert.deepEqual(result, { started: [], failed: ["worker", "helper"] });
}));

test("без явных шагов и без песочницы — отказ: настоящие остановка и подъём не трогают панель машины, где идёт проверка", async () => {
  // Настоящие шаги здесь не вызываются: проверяются отказ withStopped без шагов, сам сторож
  // и то, что каждый настоящий шаг начинается с него.
  await assert.rejects(withStopped(() => "ok", { env: {}, log: () => {} }), /не переданы stop, stopPanel, start, raise, hold/);
  const saved = process.env.NODE_TEST_CONTEXT;
  process.env.NODE_TEST_CONTEXT = saved || "child-v8";
  try {
    assert.throws(() => refuseLiveUnderTest({}, "остановка службы"), /остановка службы: под проверкой без AGENT_CONSOLE_HOME/);
    assert.doesNotThrow(() => refuseLiveUnderTest({ AGENT_CONSOLE_HOME: "песочница" }, "остановка службы"));
  } finally { if (saved === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = saved; }
  const source = readFileSync(new URL("../install/move-to-liver.mjs", import.meta.url), "utf8");
  for (const [name, guard] of [["stopEverything", "refuseLiveUnderTest(env,"], ["stopWebPanel", "refuseLiveUnderTest(env,"], ["restoreRunning", "refuseLiveUnderTest(env,"], ["startEverything", "refuseLiveUnderTest(process.env,"]]) {
    const body = source.slice(source.indexOf(`export async function ${name}(`));
    assert.ok(body.split("\n")[1].trim().startsWith(guard), `${name}: первым делом — сторож`);
  }
});

test("удаление Liver, который ни разу не открывали: останавливать нечего — это не отказ; испорченные настройки — отказ", () => withSandbox(async ({ env }) => {
  rmSync(join(env.AGENT_CONSOLE_HOME, "web-panel.json"), { force: true });
  const options = { settleMs: 0, pids: () => assert.fail("порт неизвестен — чужих не трогать") };
  await stopWebPanel(env, () => {}, options);
  await stopEverything(env, () => {}, {}, { settleMs: 0 });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "web-panel.json"), "{");
  await assert.rejects(stopWebPanel(env, () => {}, options), "работает ли панель — неизвестно");
}));

test("неудачный переезд: решения службы и метки секретарей — как до остановки, служба поднята, работавшие запущены; шаги видны по порядку", () => withSandbox(async ({ env }) => {
  const decisions = `${JSON.stringify({ version: 1, wanted: ["claude:a", "claude:b"], sleeping: ["claude:b"], sleepEnabled: true })}\n`;
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "service.json"), decisions);
  for (const name of ["sec-on", "sec-off"]) mkdirSync(join(env.AGENT_CONSOLE_SECRETARY_HOME, name), { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_SECRETARY_HOME, "sec-off", "operator-stop.json"), "{}");
  const steps = [];
  const calls = [];
  // Остановка как настоящая: сохраняет решения, служба меняет их по ходу, потом сбой.
  const stop = async (e, log, saved, options) => {
    saved.decisions = readFileSync(join(e.AGENT_CONSOLE_HOME, "service.json"));
    saved.stoppedSecretaries = ["sec-off"];
    saved.before = [{ key: "claude:a", name: "a", pid: 1, state: "working" }];
    writeFileSync(join(e.AGENT_CONSOLE_HOME, "service.json"), JSON.stringify({ wanted: ["claude:a", "claude:b"], sleeping: ["claude:a", "claude:b"] }));
    writeFileSync(join(e.AGENT_CONSOLE_SECRETARY_HOME, "sec-on", "operator-stop.json"), "{}");
    assert.equal(options.stopPanel, false, "веб-панель работает, пока останавливаются агенты: страница показывает ход");
    options.progress({ done: 5, total: 7, waiting: ["Разработчик"] });
    throw new MoveError("quit-no-answer", { seconds: 120, names: "Разработчик" }, "служба не ответила");
  };
  const options = {
    env, log: () => {}, progress: (p) => steps.push(p), stop, hold: async () => { calls.push("hold"); return () => calls.push("release"); },
    stopPanel: async () => calls.push("panel-stop"), start: async () => calls.push("start"), raise: async (_e, before) => calls.push(`raise:${before.map((a) => a.name)}`),
  };
  await assert.rejects(withStopped(() => calls.push("action"), options), /не ответила/);
  assert.equal(readFileSync(join(env.AGENT_CONSOLE_HOME, "service.json"), "utf8"), decisions, "решения службы — как до остановки");
  assert.ok(!existsSync(join(env.AGENT_CONSOLE_SECRETARY_HOME, "sec-on", "operator-stop.json")), "работавший секретарь не остался «остановлен»");
  assert.ok(existsSync(join(env.AGENT_CONSOLE_SECRETARY_HOME, "sec-off", "operator-stop.json")), "остановленный владельцем — остался");
  assert.deepEqual(calls, ["hold", "release", "start", "raise:a"], "метка переезда — до остановки и снята до подъёма; папки не тронуты, служба поднята, работавшие запущены");
  assert.deepEqual(steps.map((p) => p.step), ["stopping", "stopping", "starting", "restoring"]);
  assert.deepEqual(steps[1], { step: "stopping", done: 5, total: 7, waiting: "Разработчик" });

  // Удача: веб-панель гасится только перед папками, и те же шаги до конца.
  steps.length = 0; calls.length = 0;
  options.stop = async (_e, _log, saved) => { saved.before = []; };
  assert.equal(await withStopped(() => { calls.push("action"); return "ок"; }, options), "ок");
  assert.deepEqual(calls, ["hold", "panel-stop", "action", "release", "start", "raise:"]);
  assert.deepEqual(steps.map((p) => p.step), ["stopping", "moving", "starting", "restoring"]);
}));

test("«подождать, пока закончат»: дождался — дальше; не дождался — переезд не начат, названо кто", () => withSandbox(async ({ env }) => {
  let polls = 0;
  const steps = [];
  const busyFor = (n) => () => { polls++; publish(env, [{ name: "Разработчик", state: polls <= n ? "working" : "idle", pid: process.pid }, { name: "Тихий", state: "idle", pid: process.pid }]); };
  const tick = busyFor(2);
  tick();
  const timer = setInterval(tick, 20);
  try { await waitForIdle(env, { minutes: 15, stepMs: 30, progress: (p) => steps.push(p) }); } finally { clearInterval(timer); }
  assert.ok(steps.length >= 1 && steps.every((p) => p.step === "waiting" && p.names === "Разработчик" && p.until), JSON.stringify(steps));
  publish(env, [{ name: "Разработчик", state: "working", pid: process.pid }]);
  let clock = 0;
  await assert.rejects(waitForIdle(env, { minutes: 1, stepMs: 1, now: () => (clock += 20_000) }), (error) => error.code === "busy-timeout" && error.params.names === "Разработчик" && error.params.minutes === 1);
}));

/** Профиль с данными в папке Liver (прежняя раскладка) и сервер панели на нём. */
async function withPanel(fn) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "move-progress-panel-")));
  // Без каталогов панели в окружении: она находит данные в папке Liver профиля сама.
  const env = cleanProfileEnv(home);
  const data = join(home, "Desktop", "Liver", "data");
  mkdirSync(join(data, "panel", "runtime"), { recursive: true });
  mkdirSync(join(data, "agents", "claude", "bot"), { recursive: true });
  writeFileSync(join(data, "liver-data.json"), JSON.stringify({ version: 1 }));
  mkdirSync(join(home, "work"), { recursive: true });
  saveConfig({ version: 1, projects: [{ id: "one", name: "one", workDir: join(home, "work") }], agents: [{ id: "bot", engine: "claude", project: "one" }] }, configPath(env));
  const launches = [];
  const secret = "s".repeat(43);
  const marks = join(home, "marks");
  mkdirSync(marks);
  const { server, port } = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), stopMarkDir: marks, startProjectsMove: (options) => launches.push(options), startSupervisor: async () => "held" });
  try {
    const base = `http://127.0.0.1:${port}`;
    const { url } = await (await fetch(`${base}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } })).json();
    const enter = await fetch(url, { redirect: "manual" });
    const headers = { Cookie: enter.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": enter.headers.get("location").split("#k=")[1], Origin: base, "Content-Type": "application/json" };
    const call = async (method, path, body) => { const r = await fetch(`${base}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }); return [r.status, await r.json()]; };
    await fn({ env, data, call, launches, marks });
  } finally {
    server.close(); server.closeAllConnections?.();
    removeTestDir(home);
  }
}

test("страница «Место»: занятые видны до начала, «подождать» передаёт минуты, ход и причина неудачи — кодом", () => withPanel(async ({ env, data, call, launches, marks }) => {
  publish(env, [{ name: "Разработчик", state: "working", pid: process.pid }, { name: "Тихий", state: "idle", pid: process.pid }]);
  let [, view] = await call("GET", "/api/layout");
  assert.deepEqual(view.busy, [{ key: "claude:Разработчик", name: "Разработчик" }]);
  assert.equal(view.moving, false);
  assert.equal((await call("POST", "/api/layout", { wait: 99 }))[0], 400, "больше часа ждать нельзя");
  // «Разложить» без выбора, а кто-то занят (страница открыта давно): не прерывать молча —
  // 409 со списком, страница снова предлагает «подождать / остановить сейчас».
  for (const body of [{ wait: 0 }, {}]) {
    const [code, answer] = await call("POST", "/api/layout", body);
    assert.equal(code, 409, JSON.stringify(body));
    assert.deepEqual(answer.busy, [{ key: "claude:Разработчик", name: "Разработчик" }]);
    assert.match(answer.error, /Разработчик/);
  }
  assert.deepEqual(launches, [], "переезд не начат");
  assert.equal((await call("POST", "/api/layout", { wait: 15 }))[0], 200);
  assert.deepEqual(launches, [{ waitMinutes: 15 }]);
  [, view] = await call("GET", "/api/layout");
  assert.equal(view.moving, true, "сразу после кнопки — «идёт», ещё до первой записи хода");
  writeMoveProgress(env, { step: "stopping", done: 5, total: 7, waiting: "Разработчик" });
  [, view] = await call("GET", "/api/layout");
  assert.deepEqual([view.moving, view.progress.step, view.progress.done, view.progress.waiting, view.busy], [true, "stopping", 5, "Разработчик", []]);
  // Служба остановлена переездом (метка «move»): шапка — не «не работает», кнопки «Запустить» нет.
  writeFileSync(join(data, "panel", "web-panel.json"), JSON.stringify({ port: 45678, secret: "s".repeat(43) }));
  writeStopMark(45678, "move", { dir: marks });
  rmSync(statusPath(env));
  const [, status] = await call("GET", "/api/status");
  assert.deepEqual([status.supervisor.running, status.supervisor.moving, status.supervisor.reason], [false, true, "moving"]);
  assert.match(status.supervisor.message, /переезд|move/);
  assert.equal((await call("POST", "/api/supervisor/start"))[0], 409, "запустить службу посреди переезда нельзя");
  // Неудача: код и подробности — страница скажет простыми словами.
  writeMoveProgress(env, { step: "failed", code: "quit-no-answer" });
  writeFileSync(join(data, "panel", "projects-move.json"), JSON.stringify({ at: new Date(Date.now() + 1000).toISOString(), ok: false, code: "quit-no-answer", params: { seconds: 120, names: "Разработчик" }, error: "служба не ответила" }));
  [, view] = await call("GET", "/api/layout");
  assert.deepEqual([view.moving, view.failure], [false, { code: "quit-no-answer", params: { seconds: 120, names: "Разработчик" }, error: "служба не ответила" }]);
  assert.ok(existsSync(moveProgressPath(env)) && readMoveProgress(env).step === "failed");
  assert.ok(dirname(moveProgressPath(env)).endsWith("panel"));
}));

test("страница «Место»: «Остановить сейчас» (interrupt: true) начинает переезд и при занятых", () => withPanel(async ({ env, call, launches }) => {
  publish(env, [{ name: "Разработчик", state: "working", pid: process.pid }]);
  assert.equal((await call("POST", "/api/layout", { wait: 0, interrupt: true }))[0], 200);
  assert.deepEqual(launches, [{ waitMinutes: 0 }]);
}));

test("страница «Место»: никто не занят — «Разложить по проектам» без interrupt начинается", () => withPanel(async ({ env, call, launches }) => {
  publish(env, [{ name: "Тихий", state: "idle", pid: process.pid }]);
  assert.equal((await call("POST", "/api/layout", { wait: 0 }))[0], 200);
  assert.deepEqual(launches, [{ waitMinutes: 0 }]);
  // Страница отправляет interrupt только с кнопки «Остановить сейчас».
  const app = readFileSync(new URL("../web-panel/public/app-disk.js", import.meta.url), "utf8");
  assert.match(app, /start\(\{ wait: 0 \}, \[go\]\)/);
  assert.match(app, /disk\.layout\.now_confirm[^\n]*start\(\{ wait: 0, interrupt: true \}/);
}));
