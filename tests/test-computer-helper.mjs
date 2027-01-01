// Помощник управления компьютером живёт, только пока нужен (claude-router/computer-helper.mjs):
// простой, гонки закрытия с обращением, зажатое, остановка владельцем, падение — на поддельном
// драйвере и поддельной плашке; часы — ручные. В конце — настоящие помощник Windows и Electron.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createComputer, overlayProcess, ownerGuard, platformDriver, processDriver } from "../claude-router/computer.mjs";
import { HELPER_REST_MS } from "../claude-router/computer-defs.mjs";
import { helperProcess } from "../claude-router/computer-helper.mjs";
import { electronPrinter } from "../claude-router/pdf-render.mjs";
import { LEASE_IDLE_MS, createLease } from "../console-core/computer-lease.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { createWindowsHelper } from "../console-core/platform/process-memory.mjs";
import { processUsage } from "../console-core/platform/process-usage.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { killAndWait, pidGone, removeTestDir } from "./helpers/cleanup.mjs";

const FAKE = fileURLToPath(new URL("./fixtures/fake-computer.mjs", import.meta.url));

/** Ручные часы: таймеры срабатывают, только когда их зовут. */
function manualTimers() {
  const live = new Map();
  let n = 0;
  return {
    set(fn, ms) { live.set(++n, { fn, ms }); return n; },
    clear(id) { live.delete(id); },
    count: (ms) => [...live.values()].filter((t) => t.ms === ms).length,
    /** Сработал таймер со сроком ms; → обещание решения. */
    fire(ms) {
      const [id, timer] = [...live].filter(([, t]) => t.ms === ms).at(-1) ?? [];
      assert.ok(timer, `таймера на ${ms} мс нет`);
      live.delete(id);
      return timer.fn();
    },
  };
}

async function until(pred, what, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > deadline) assert.fail(what);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function fake(env = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "computer-helper-"));
  const log = join(dir, "ops.log");
  const timers = manualTimers();
  const driver = processDriver(options.command ?? [process.execPath, FAKE], { ...options, timers, env: { ...process.env, FAKE_COMPUTER_LOG: log, ...env } });
  const ops = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).op) : []);
  const idle = () => timers.fire(HELPER_REST_MS);
  const done = async () => {
    const pid = driver.pid();
    driver.close();
    if (pid) assert.ok(await pidGone(pid), "помощник вышел");
    removeTestDir(dir);
  };
  return { dir, driver, timers, ops, idle, done };
}

test("простой: помощник закрыт концом stdin, следующая команда поднимает новый, подписка на события жива", async () => {
  const push = join(mkdtempSync(join(tmpdir(), "computer-push-")), "stop");
  const f = fake({ FAKE_COMPUTER_PUSH_STOP: push });
  const events = [];
  f.driver.onEvent((e) => events.push(e.event));
  try {
    assert.equal(f.driver.pid(), null, "до первой команды процесса нет");
    await f.driver.call({ op: "screens" });
    const first = f.driver.pid();
    await f.idle();
    assert.equal(f.driver.pid(), null);
    assert.ok(await pidGone(first), "память возвращена: процесса нет");
    assert.deepEqual(f.ops(), ["screens", "rest", "EOF"]);
    assert.equal(f.timers.count(HELPER_REST_MS), 0, "закрытому отсчёт не нужен");
    await f.driver.call({ op: "click", x: 1, y: 1 });
    assert.notEqual(f.driver.pid(), first);
    assert.deepEqual(f.ops().slice(3), ["click"]);
    writeFileSync(push, "1");
    await until(() => events.length, "событие нового процесса не дошло");
    assert.deepEqual(events, ["STOPPED"]);
  } finally { await f.done(); removeTestDir(join(push, "..")); }
});

test("гонка: команда пришла, пока помощника спрашивают, можно ли закрыть, — он остаётся, команда исполнена один раз", async () => {
  const f = fake();
  try {
    await f.driver.call({ op: "screens" });
    const pid = f.driver.pid();
    const decided = f.idle(); // вопрос rest ушёл, ответа ещё нет
    const click = f.driver.call({ op: "click", x: 1, y: 1 });
    await decided;
    await click;
    assert.equal(f.driver.pid(), pid);
    assert.deepEqual(f.ops(), ["screens", "rest", "click"]);
    assert.equal(f.timers.count(HELPER_REST_MS), 1, "отсчёт начат заново, один");
    await f.idle();
    assert.equal(f.driver.pid(), null, "а без обращений — закрыт");
  } finally { await f.done(); }
});

test("гонка: команды пришли, пока прежний помощник выходит, — ждут его выхода и исполняются новым по порядку, один раз", async () => {
  const f = fake();
  try {
    await f.driver.call({ op: "screens" });
    await f.idle(); // stdin закрыт, процесс ещё выходит
    const sent = ["move", "click", "keys"].map((op) => f.driver.call({ op, x: 1, y: 1 }));
    assert.equal(f.driver.pid(), null, "второго рядом с уходящим нет");
    await Promise.all(sent);
    assert.deepEqual(f.ops(), ["screens", "rest", "EOF", "move", "click", "keys"]);
  } finally { await f.done(); }
});

test("прежний помощник завис на выходе: его убивают, а команда, чей срок вышел, позже не исполняется", async () => {
  // Отвечает на всё, конца stdin не замечает.
  const stubborn = "const fs=require('fs');setInterval(()=>{},1000);require('readline').createInterface({input:process.stdin}).on('line',(l)=>{fs.appendFileSync(process.env.FAKE_COMPUTER_LOG,l+'\\n');process.stdout.write(JSON.stringify({id:JSON.parse(l).id,ok:true,rest:true})+'\\n')})";
  const f = fake({}, { command: [process.execPath, "-e", stubborn], killAfterMs: 777, answerMs: 2000 });
  try {
    await f.driver.call({ op: "screens" });
    const old = f.driver.pid();
    await f.idle();
    await assert.rejects(f.driver.call({ op: "click", x: 1, y: 1 }), /не ответил/);
    f.timers.fire(777);
    assert.ok(await pidGone(old), "зависший убит");
    await f.driver.call({ op: "windows" });
    assert.deepEqual(f.ops(), ["screens", "rest", "windows"], "снятый клик не исполнен");
    const last = f.driver.pid();
    f.driver.close();
    f.timers.fire(777);
    assert.ok(await pidGone(last));
  } finally { await f.done(); }
});

test("зажато или помощник ещё работает — не закрывать; отпущено — закрыть", async () => {
  const f = fake({ FAKE_COMPUTER_BUSY: "" });
  const busy = join(f.dir, "busy");
  const g = fake({ FAKE_COMPUTER_BUSY: busy });
  try {
    await f.driver.call({ op: "down", keys: ["shift"], button: "left" });
    const pid = f.driver.pid();
    await f.idle();
    assert.equal(f.driver.pid(), pid, "зажаты клавиша и кнопка");
    await f.driver.call({ op: "up", keys: ["shift"] });
    await f.idle();
    assert.equal(f.driver.pid(), pid, "зажата кнопка мыши");
    await f.driver.call({ op: "up", button: "left" });
    await f.idle();
    assert.equal(f.driver.pid(), null);
    // Плашка на экране, ввод перехвачен.
    writeFileSync(busy, "1");
    await g.driver.call({ op: "screens" });
    await g.idle();
    assert.ok(g.driver.pid());
    assert.equal(g.timers.count(HELPER_REST_MS), 1, "спросить снова позже");
  } finally { await f.done(); await g.done(); }
});

test("пока компьютер занят этим агентом или зарезервирован — помощник живёт; computer_done — закрывается; остальным агентам не мешает", async () => {
  const f = fake();
  const env = { AGENT_CONSOLE_HOME: join(f.dir, "panel"), AGENT_CONSOLE_LANG: "ru" };
  const lease = createLease({ env, self: { agentId: "alpha", name: "Альфа", engine: "claude", project: "", pid: process.pid }, notify: () => {} });
  const computer = createComputer({ driver: f.driver, lease, env, ownerIdle: async () => 0, wait: async () => {}, dir: join(f.dir, "shots") });
  assert.ok(HELPER_REST_MS > LEASE_IDLE_MS, "срок помощника — дольше простоя аренды");
  try {
    await computer.call("computer_screenshot");
    await f.idle();
    assert.ok(f.driver.pid(), "аренда моя");
    await computer.call("computer_reserve", { minutes: 5 });
    await f.idle();
    assert.ok(f.driver.pid(), "резерв");
    assert.ok(!f.ops().includes("rest"), "занятого и не спрашивают");
    await computer.call("computer_done");
    await f.idle();
    assert.equal(f.driver.pid(), null);
    // Агент ничего не замечает: снимок, координаты прежнего снимка и удержание работают.
    await computer.call("computer_click", { x: 10, y: 10, screenshot: false });
    assert.match((await computer.call("computer_hold", { keys: "w", screenshot: false })).text, /Зажал w/);
    // Занятость не узнать — считать занятым.
    f.driver.keepWhile(() => { throw new Error("сбой"); });
    await computer.call("computer_done");
    await f.idle();
    assert.ok(f.driver.pid());
  } finally { computer.close(); await f.done(); }
});

test("владелец забрал управление — новый помощник узнаёт об этом раньше первой команды; снимает только resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "computer-push-"));
  const push = join(dir, "stop");
  const f = fake({ FAKE_COMPUTER_PUSH_STOP: push });
  const events = [];
  f.driver.onEvent((e) => events.push(e.event));
  try {
    await f.driver.call({ op: "screens" });
    writeFileSync(push, "1");
    await until(() => events.length, "событие не дошло");
    removeTestDir(push); // новый процесс узнаёт об остановке только от нас
    await f.idle();
    await assert.rejects(f.driver.call({ op: "click", x: 1, y: 1 }), (e) => e.stopped === true);
    assert.deepEqual(f.ops().slice(f.ops().indexOf("EOF") + 1), ["stop", "click"]);
    await f.driver.call({ op: "resume" });
    await f.driver.call({ op: "click", x: 1, y: 1 });
    await f.idle();
    await f.driver.call({ op: "click", x: 1, y: 1 });
    assert.equal(f.ops().filter((op) => op === "stop").length, 1, "после resume остановка не возвращается");
    // Упавший помощник остановку тоже не снимает.
    writeFileSync(push, "1");
    await until(() => events.length === 2, "второе событие не дошло");
    removeTestDir(push);
    const pid = f.driver.pid();
    process.kill(pid, "SIGKILL");
    await until(() => f.driver.pid() === null, "смерть помощника не замечена");
    await assert.rejects(f.driver.call({ op: "click", x: 1, y: 1 }), (e) => e.stopped === true);
  } finally { await f.done(); removeTestDir(dir); }
});

test("помощник упал: без работы — поднимется при следующей команде; посреди команды — ошибка агенту, команда не повторяется", async () => {
  const f = fake({ FAKE_COMPUTER_CRASH_ON: "click" });
  try {
    await f.driver.call({ op: "screens" });
    process.kill(f.driver.pid(), "SIGKILL");
    await until(() => f.driver.pid() === null, "смерть помощника не замечена");
    assert.equal(f.timers.count(HELPER_REST_MS), 0);
    await f.driver.call({ op: "screens" });
    await assert.rejects(f.driver.call({ op: "click", x: 1, y: 1 }), /остановилось/);
    await f.driver.call({ op: "windows" });
    assert.deepEqual(f.ops(), ["screens", "screens", "click", "windows"]);
    // Упал с зажатым: поднятый ради unstick тоже закрывается от простоя.
    await f.driver.call({ op: "down", keys: ["w"] });
    await assert.rejects(f.driver.call({ op: "click", x: 1, y: 1 }), /остановилось/);
    await f.driver.call({ op: "screens" });
    assert.deepEqual(f.ops().slice(-2), ["unstick", "screens"]);
    await f.idle();
    assert.equal(f.driver.pid(), null);
  } finally { await f.done(); }
});

test("новый помощник не запустился после выхода прежнего — ждавшие команды получают ошибку, а не тишину", async () => {
  const children = [];
  const child = () => Object.assign(new EventEmitter(), { pid: children.length + 1, kill() {} });
  const lost = [];
  const timers = manualTimers();
  const helper = helperProcess({
    timers, leave() {}, mayRest: () => true, lost: (me, how) => lost.push([me, how.error?.message, how.planned]),
    start() { if (children.length) throw new Error("нет памяти"); children.push(child()); return children[0]; },
  });
  helper.use(() => {});
  await timers.fire(HELPER_REST_MS);
  let sent = 0;
  helper.use(() => { sent++; });
  children[0].emit("exit", 0);
  assert.deepEqual(lost, [[children[0], undefined, true], [null, "нет памяти", false]]);
  assert.equal(sent, 0);
  assert.equal(helper.up(), false);
});

test("закрыли сессию, пока помощник поднимался заново, — ждавшая команда отклонена, процесс не поднят", async () => {
  const f = fake();
  await f.driver.call({ op: "screens" });
  const pid = f.driver.pid();
  await f.idle();
  const late = f.driver.call({ op: "click", x: 1, y: 1 });
  f.driver.close();
  await assert.rejects(late, /закрыто/);
  assert.ok(await pidGone(pid));
  await new Promise((r) => setImmediate(r));
  assert.equal(f.driver.pid(), null);
  assert.deepEqual(f.ops(), ["screens", "rest", "EOF"]);
  await assert.rejects(f.driver.call({ op: "click", x: 1, y: 1 }), /закрыто/, "закрыт — значит закрыт");
  assert.equal(f.driver.pid(), null);
  await f.done();
});

test("закрыт с зажатым и завис — убит, один новый отпускает и выходит; больше никто не поднимается", async () => {
  const warnings = [];
  const f = fake({ FAKE_COMPUTER_HANG: "1" }, { killAfterMs: 777, warn: (w) => warnings.push(w) });
  await f.driver.call({ op: "down", keys: ["w"], button: "left" });
  const pid = f.driver.pid();
  f.driver.close();
  await until(() => f.ops().includes("EOF"), "конец stdin не дошёл");
  f.timers.fire(777);
  assert.ok(await pidGone(pid));
  await until(() => f.ops().includes("unstick"), "зажатое убитым не отпущено");
  await until(() => f.ops().filter((op) => op === "EOF").length === 2, "новому не дали выйти");
  f.timers.fire(777);
  await until(() => f.timers.count(777) === 0, "второй не вышел");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(f.ops().filter((op) => op === "unstick").length, 1);
  assert.equal(f.timers.count(777) + f.timers.count(HELPER_REST_MS), 0, "процессов не осталось");
  assert.deepEqual(warnings, []);
  await f.done();
});

test("зажатое упавшим: новый упал, не ответив на unstick, — предупреждение и без цикла подъёмов; следующая команда пробует снова; отказ — предупреждение один раз", async () => {
  const warnings = [];
  const f = fake({ FAKE_COMPUTER_CRASH_ON: "click,unstick" }, { warn: (w) => warnings.push(w) });
  const g = fake({ FAKE_COMPUTER_CRASH_ON: "click", FAKE_COMPUTER_REFUSE: "unstick" }, { warn: (w) => warnings.push(w) });
  const unsticks = (x) => x.ops().filter((op) => op === "unstick").length;
  try {
    await f.driver.call({ op: "down", keys: ["w"] });
    await assert.rejects(f.driver.call({ op: "click", x: 1, y: 1 }), /остановилось/);
    await until(() => warnings.length === 1, "молчание о зажатом");
    assert.match(warnings[0], /зажатое не отпущено \(w\)/);
    assert.equal(f.driver.pid(), null);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(unsticks(f), 1, "сам больше не поднимается");
    await assert.rejects(f.driver.call({ op: "screens" }), /остановилось/);
    assert.equal(unsticks(f), 2, "о зажатом помнят, пока не отпущено");
    f.driver.close();
    await until(() => unsticks(f) === 3, "при закрытии — последняя попытка");
    await until(() => f.timers.count(3000) === 0, "помощник не вышел");
    warnings.length = 0;
    await g.driver.call({ op: "down", keys: ["w"] });
    await assert.rejects(g.driver.call({ op: "click", x: 1, y: 1 }), /остановилось/);
    await g.driver.call({ op: "screens" });
    assert.equal(warnings.length, 1);
    await g.idle();
    assert.equal(g.driver.pid(), null);
    await g.driver.call({ op: "screens" });
    assert.equal(unsticks(g), 1, "отказ — ответ: не повторять");
  } finally { await f.done(); await g.done(); }
});

/** Поддельные процессы плашки: кто жив, что кому послано; выход — по exit(). */
function fakeOverlays() {
  const all = [];
  const spawnImpl = () => {
    const me = Object.assign(new EventEmitter(), {
      pid: 100 + all.length, connected: true, sent: [], alive: true, left: false,
      send(m, cb) { me.sent.push(m); cb?.(); },
      disconnect() { me.left = true; }, kill() {},
      exit() { me.alive = false; me.emit("exit", 0); },
      ready(shortcut = true) { me.emit("message", { ready: true, shortcut }); },
    });
    all.push(me);
    return me;
  };
  const timers = manualTimers();
  const overlay = overlayProcess({ env: {}, electron: "/L/electron", exists: () => true, texts: {}, spawnImpl, timers });
  return { all, overlay, timers, idle: () => timers.fire(HELPER_REST_MS) };
}

test("плашка macOS и Linux — тем же правилом: видимая живёт, погашенная закрывается; новая — после выхода прежней и держит Ctrl+Esc", async () => {
  const { all, overlay, idle } = fakeOverlays();
  let gone = 0;
  overlay.onGone(() => gone++);
  overlay.show();
  all[0].ready();
  await idle();
  assert.equal(all[0].left, false, "на экране — не закрывать");
  overlay.hide();
  let mine = true;
  overlay.keepWhile(() => mine);
  await idle();
  assert.equal(all[0].left, false, "компьютер занят этим агентом");
  mine = false;
  await idle();
  assert.equal(all[0].left, true);
  assert.equal(overlay.pid(), null);
  // Прежняя ещё держит Ctrl+Esc: новую не поднимать, но и не отвечать «сочетание занято».
  const key = overlay.stopKey();
  overlay.show();
  assert.equal(all.length, 1);
  assert.equal(overlay.visible(), true);
  all[0].exit();
  assert.equal(all.length, 2);
  assert.deepEqual(all[1].sent, [{ cmd: "show" }], "показ дошёл новой плашке");
  all[0].emit("message", { ready: true, shortcut: false });
  all[1].ready();
  assert.equal(await key, null, "Ctrl+Esc у новой плашки");
  assert.deepEqual([gone, overlay.failed()], [0, false], "закрытие от простоя — не падение");
  all[1].exit();
  assert.equal(gone, 1, "а падение — падение");
  overlay.close();
  overlay.show();
  assert.equal(await overlay.raised(), false);
  assert.deepEqual([all.length, overlay.visible()], [2, false], "закрытую не поднять");
});

test("плашка: ожидание готовности — обращение: между raised и show от простоя не закрывается", async () => {
  const { all, overlay, idle } = fakeOverlays();
  overlay.show();
  all[0].ready();
  overlay.hide();
  const decided = idle(); // решение уже принимается
  assert.equal(await overlay.raised(), true);
  await decided;
  assert.equal(all[0].left, false);
  overlay.show();
  assert.equal(all.length, 1);
  overlay.close();
});

test("Ctrl+Esc владельца — от любой своей плашки: уходящей и упавшей; новая при этом гаснет", async () => {
  const { all, overlay, idle } = fakeOverlays();
  let stops = 0;
  overlay.onStop(() => { stops++; overlay.hide(); });
  overlay.show();
  all[0].ready();
  overlay.hide();
  await idle();
  overlay.show(); // ждёт выхода прежней
  all[0].emit("message", { event: "stop" });
  assert.equal(stops, 1, "уходящая");
  assert.equal(overlay.visible(), false);
  all[0].exit();
  assert.deepEqual(all[1].sent.map((m) => m.cmd), ["show", "hide"]);
  all[1].exit();
  all[1].emit("message", { event: "stop" });
  assert.equal(stops, 2, "упавшая: сообщение пришло после выхода");
  overlay.close();
});

test("macOS и Linux: плашка к сроку не готова — уведомление, и действие идёт", async () => {
  const said = [];
  for (const ready of [false, true]) {
    const overlay = { show() {}, hide() {}, point() {}, onStop() {}, visible: () => true, failed: () => false, raised: async () => ready, close() {} };
    const guard = ownerGuard({ call: async (op) => { if (op.op === "screens") return { screens: [], cx: 1, cy: 1 }; said.push(`${op.op} ${ready}`); return {}; }, close() {} }, { overlay, notify: () => said.push(`уведомление ${ready}`) });
    await guard.call({ op: "click", x: 1, y: 1 });
    await guard.call({ op: "click", x: 1, y: 1 });
    guard.close();
  }
  assert.deepEqual(said, ["уведомление false", "click false", "click false", "click true", "click true"]);
});

test("начало работы на macOS и Linux: плашка с Ctrl+Esc готова до первого действия; забрали, пока поднималась, — действия нет", async () => {
  const { all, overlay } = fakeOverlays();
  const acted = [];
  const guard = ownerGuard({ call: async (op) => { if (op.op === "screens") return { screens: [], cx: 1, cy: 1 }; acted.push(op.op); return {}; }, close() {} }, { overlay });
  const first = guard.call({ op: "click", x: 1, y: 1 });
  await until(() => all.length === 1, "плашка не поднята");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(acted, [], "до готовности плашки — ни одного действия");
  all[0].ready();
  await first;
  assert.deepEqual(acted, ["click"]);
  await guard.call({ op: "release" });
  all[0].exit();
  const second = guard.call({ op: "click", x: 1, y: 1 });
  await until(() => all.length === 2, "плашка не поднята снова");
  all[1].emit("message", { event: "stop" });
  all[1].ready();
  await assert.rejects(second, (e) => e.stopped === true);
  assert.deepEqual(acted.filter((op) => op === "click"), ["click"]);
  guard.close();
});

// --- настоящие процессы ------------------------------------------------------------------------

const MB = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
const powershell = (script) => {
  const r = spawnSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { env: windowsPowerShellEnv(process.env), windowsHide: true, encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
// Горячая точка стрелки системы: у курсора агента она не та, что у обычного.
const CURSOR_PS = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class C { [StructLayout(LayoutKind.Sequential)] public struct I { public bool f; public int x; public int y; public IntPtr m; public IntPtr c; } [DllImport("user32.dll")] static extern IntPtr LoadCursor(IntPtr i, IntPtr n); [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr h, out I i); public static string Spot() { I i; return GetIconInfo(LoadCursor(IntPtr.Zero, (IntPtr)32512), out i) ? i.x + "," + i.y : "none"; } }'
Write-Output ([C]::Spot())`;
// Каждое видимое окно, появившееся за время наблюдения: процесс и его предки. Пишет ready, когда начал.
const WATCH_PS = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition 'using System; using System.Collections.Generic; using System.Diagnostics; using System.Runtime.InteropServices; public static class W { delegate bool P(IntPtr h, IntPtr l); [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l); [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid); [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, IntPtr[] b, int n, out int r); static string Chain(int pid) { var s = pid.ToString(); for (int i = 0; i < 8; i++) { try { var b = new IntPtr[6]; int r; using (var p = Process.GetProcessById(pid)) if (NtQueryInformationProcess(p.Handle, 0, b, b.Length * IntPtr.Size, out r) != 0) break; pid = b[5].ToInt32(); s += "," + pid; } catch { break; } } return s; } static HashSet<IntPtr> Now() { var s = new HashSet<IntPtr>(); EnumWindows(delegate(IntPtr h, IntPtr l) { if (IsWindowVisible(h)) s.Add(h); return true; }, IntPtr.Zero); return s; } public static void Run() { var seen = Now(); Console.WriteLine("ready"); bool stop = false; var t = new System.Threading.Thread(delegate() { Console.ReadLine(); stop = true; }); t.IsBackground = true; t.Start(); while (!stop) { foreach (IntPtr h in Now()) if (seen.Add(h)) { uint pid; GetWindowThreadProcessId(h, out pid); Console.WriteLine("window " + Chain((int)pid)); } System.Threading.Thread.Sleep(2); } } }'
[W]::Run()`;
function watchWindows() {
  const child = spawn(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WATCH_PS, "utf16le").toString("base64")], { env: windowsPowerShellEnv(process.env), windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  return {
    ready: () => until(() => out.includes("ready"), "наблюдатель окон не начал", 60_000),
    /** → сколько окон показал процесс pid или его потомки: чужие окна машины не в счёт. */
    async stop(pid) { const closed = new Promise((r) => child.once("close", r)); child.stdin.write("\n"); await closed; return [...out.matchAll(/^window (\S+)/gm)].filter((m) => m[1].split(",").includes(String(pid))).length; },
    kill: () => killAndWait(child),
  };
}

const REAL = process.platform === "win32" && process.env.LIVER_REAL_COMPUTER_TESTS === "1";
test("настоящий помощник Windows: закрывается от простоя, поднимается без окон, защита и курсор — как прежде; замер", { skip: !REAL && "только с LIVER_REAL_COMPUTER_TESTS=1 на Windows: включает плашку и перехват ввода", timeout: 540_000 }, async (t) => {
  const restMs = 2000;
  const a = platformDriver({ restMs });
  const b = platformDriver({ restMs });
  const c = platformDriver({ restMs });
  const timed = async (fn) => { const from = performance.now(); await fn(); return performance.now() - from; };
  const closed = (driver, what) => until(() => driver.pid() === null, what, 60_000);
  let watch = null;
  try {
    const plain = powershell(CURSOR_PS);
    // Замер идёт дольше срока простоя: до его конца компьютер «занят этим агентом».
    let measuring = true;
    a.keepWhile(() => measuring);
    const cold = await timed(() => a.call({ op: "screens" }));
    const pid = a.pid();
    const memory = createWindowsHelper();
    const privateBytes = (await memory.take()).rows.find((row) => row.pid === pid)?.bytes;
    memory.close();
    const workingSet = (await processUsage()).find((row) => row.pid === pid)?.bytes;
    assert.ok(privateBytes > 0 && workingSet > 0, "память помощника измерена");

    // Плашка и перехват включены, клавиша зажата — простой помощника не закрывает.
    watch = watchWindows();
    await watch.ready();
    await a.call({ op: "down", keys: ["shift"] });
    measuring = false;
    await new Promise((r) => setTimeout(r, restMs * 2.5));
    assert.equal(a.pid(), pid, "работающий помощник закрыт");
    assert.ok(await watch.stop(pid) > 0, "наблюдатель видит окна помощника: плашку и свечение");
    const agent = powershell(CURSOR_PS);
    assert.notEqual(agent, plain, "курсор агента на экране");

    // Помощник другого агента поднимается и закрывается рядом: без окон, чужой курсор не тронут.
    watch = watchWindows();
    await watch.ready();
    await b.call({ op: "idle" });
    const quiet = b.pid();
    await closed(b, "помощник без дела не закрылся");
    assert.equal(await watch.stop(quiet), 0, "подъём и закрытие — без единого окна");
    assert.equal(powershell(CURSOR_PS), agent, "курсор работающего агента не сброшен");

    await a.call({ op: "release" });
    assert.equal(powershell(CURSOR_PS), plain);
    const leaving = await timed(async () => { await closed(a, "после computer_done не закрылся"); });
    assert.ok(await pidGone(pid));

    // Повторный подъём: сколько стоит, и защита — с первой команды.
    const again = [];
    for (let i = 0; i < 5; i++) {
      again.push(await timed(() => a.call({ op: "screens" })));
      await closed(a, "повторно поднятый не закрылся");
    }
    // Остановка владельцем переживает закрытие помощника; снимает её resume.
    await a.call({ op: "stop" });
    await assert.rejects(a.call({ op: "keep" }), (e) => e.stopped === true);
    await closed(a, "остановленный не закрылся");
    await assert.rejects(a.call({ op: "keep" }), (e) => e.stopped === true, "новый помощник знает об остановке");
    await a.call({ op: "resume" });
    await a.call({ op: "keep" });

    // Убит посреди работы: курсор агента остался, снимает его следующий запуск.
    const dead = a.pid();
    process.kill(dead, "SIGKILL");
    assert.ok(await pidGone(dead));
    assert.equal(powershell(CURSOR_PS), agent);
    await c.call({ op: "idle" });
    assert.equal(powershell(CURSOR_PS), plain, "курсор после аварии вернулся");

    const sorted = [...again].sort((x, y) => x - y);
    t.diagnostic(`замер: помощник Windows — private ${MB(privateBytes)}, рабочий набор ${MB(workingSet)}; после простоя — 0`);
    t.diagnostic(`замер: первый подъём ${Math.round(cold)} мс; повторный — середина ${Math.round(sorted[2])} мс, худший ${Math.round(sorted[4])} мс; закрытие после срока простоя ${restMs} мс — через ${Math.round(leaving)} мс`);
  } finally {
    await watch?.kill();
    for (const driver of [a, b, c]) { const pid = driver.pid(); driver.close(); if (pid) assert.ok(await pidGone(pid)); }
  }
});

// Занять Ctrl+Esc Windows программам не даёт (там его ловит перехват ввода помощника), поэтому
// «сочетание у новой плашки» проверяет Linux: шаг CI с Electron и Xvfb (LIVER_REAL_OVERLAY_TESTS=1).
const NEEDS_KEY = process.env.LIVER_REAL_OVERLAY_TESTS === "1";
test(`настоящая плашка Electron: погашенная закрывается от простоя, новая поднимается сразу${NEEDS_KEY ? " и держит Ctrl+Esc" : ""}; замер`, { skip: NEEDS_KEY ? false : !electronPrinter() ? "нет Electron" : process.platform === "linux" && !process.env.DISPLAY ? "нет графического сеанса" : false, timeout: 180_000 }, async (t) => {
  // Без show: на экране ничего не появляется.
  assert.ok(electronPrinter(), "Electron поставлен");
  const overlay = overlayProcess({ electron: electronPrinter(), texts: { banner: "B", hint: "H", agent: "A" }, restMs: 3000 });
  try {
    const from = performance.now();
    assert.equal(await overlay.raised(60_000), true);
    const cold = performance.now() - from;
    const pid = overlay.pid();
    const key = await overlay.stopKey();
    if (NEEDS_KEY) assert.equal(key, null, "первая плашка заняла Ctrl+Esc");
    const rows = await processUsage();
    const tree = new Set([pid]);
    for (let size = 0; size !== tree.size;) { size = tree.size; for (const row of rows) if (tree.has(row.ppid)) tree.add(row.pid); }
    const bytes = rows.filter((row) => tree.has(row.pid)).reduce((sum, row) => sum + (row.bytes ?? 0), 0);
    await until(() => overlay.pid() === null, "погашенная плашка не закрылась");
    // Сразу, пока прежняя ещё выходит: сочетание должно достаться новой.
    const back = performance.now();
    assert.equal(await overlay.raised(60_000), true);
    const again = performance.now() - back;
    assert.ok(await pidGone(pid));
    assert.notEqual(overlay.pid(), pid);
    assert.equal(await overlay.stopKey(), key, "сочетание перешло к новой");
    assert.equal(overlay.failed(), false);
    t.diagnostic(`замер: плашка Electron — процессов ${tree.size}, рабочий набор ${MB(bytes)}; первый подъём ${Math.round(cold)} мс, повторный (с выходом прежней) ${Math.round(again)} мс; Ctrl+Esc ${key === null ? "у плашки" : "не дан"}`);
  } finally { const pid = overlay.pid(); overlay.close(); if (pid) assert.ok(await pidGone(pid)); }
});
