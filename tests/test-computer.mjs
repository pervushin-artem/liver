// Управление компьютером (claude-router/computer.mjs) на поддельных драйверах: мышь не двигается.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { spawn, spawnSync } from "node:child_process";

import {
  COMPUTER_TOOLS, COMPUTER_TOOL_DEFS, PLACE_TOLERANCE_PX, focusMoved, focusPlan, STOPPED_TEXT, computerInstructions,
  createComputer, humanPath, linuxDriver, macDriver, ownerGuard, platformDriver, processDriver, uiTexts,
} from "../claude-router/computer.mjs";
import { inputBlocked, inputBlockedText, pointBlockedText, raiseFailedText, windowLabel } from "../claude-router/computer-uipi.mjs";
import { MAC_ACCESS_TEXT, MAC_EVENTS_JXA, MAC_KEYCODES, MAC_SCREEN_TEXT, macKeys } from "../claude-router/computer-mac.mjs";
import { fit, parseModifiers, relativeSteps } from "../claude-router/computer-input.mjs";
import { xKey } from "../claude-router/computer-linux.mjs";
import { agentDisplayName } from "../claude-router/computer-ui.mjs";
import { moveBy, sequencePlan } from "../claude-router/computer-sequence.mjs";
import { desktopBounds, pointOnDesktop, visiblePart } from "../claude-router/computer-shots.mjs";
import { resumeAllowed } from "../claude-router/computer-stop.mjs";
import { addAgent, addProject, emptyConfig, saveConfig } from "../console-core/config.mjs";
import { translator } from "../console-core/i18n.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";

const FAKE = fileURLToPath(new URL("./fixtures/fake-computer.mjs", import.meta.url));

function withFake(env, fn) {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const log = join(dir, "ops.log");
  const driver = processDriver([process.execPath, FAKE], { env: { ...process.env, FAKE_COMPUTER_LOG: log, ...env } });
  const computer = createComputer({ driver, dir: join(dir, "shots"), wait: async () => {} });
  const ops = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return fn({ computer, ops }).finally(() => { computer.close(); removeTestDir(dir); });
}

test("геометрия снимка: общий стол мониторов, видимая часть окна, точка снимка → пиксели стола", () => {
  const desktop = desktopBounds([{ x: 0, y: 0, w: 1000, h: 500 }, { x: -800, y: -100, w: 800, h: 600 }]);
  assert.deepEqual(desktop, { x: -800, y: -100, w: 1800, h: 600 });
  assert.deepEqual(visiblePart({ x: -900, y: 400, w: 300, h: 300 }, desktop), { x: -800, y: 400, w: 200, h: 100 });
  assert.ok(visiblePart({ x: 2000, y: 0, w: 100, h: 100 }, desktop).w < 0, "окна на экране нет");
  const shot = { bounds: { x: -800, y: -100, w: 800, h: 600 }, k: 0.5 };
  assert.deepEqual(pointOnDesktop(shot, 100, 50), { x: -600, y: 0 });
  assert.deepEqual(pointOnDesktop(shot, 400, 300), { x: -1, y: 499 }, "край снимка — последний пиксель, а не соседний монитор");
  assert.throws(() => pointOnDesktop(shot, 401, 0), /вне снимка 400×300/);
  assert.throws(() => pointOnDesktop(shot, "x", 0), /x: нужно число/);
});

test("серия: план команд драйверу; зажатое заново не нажимается; ошибка называет шаг", () => {
  const plan = sequencePlan([{ action: "key_down", keys: "Shift" }, { action: "key", keys: "shift+w" }, { action: "wait", ms: 20 }, { action: "click" }, { action: "key_up", keys: "shift" }]);
  assert.deepEqual(plan.map((s) => s.op ?? s.wait), [
    { op: "down", keys: ["Shift"] },
    { op: "down", keys: ["w"] }, 50, { op: "up", keys: ["w"] },
    20,
    { op: "down", button: "left" }, 50, { op: "up", button: "left" },
    { op: "up", keys: ["shift"] },
  ]);
  assert.throws(() => sequencePlan([{ action: "wait", ms: 1 }, { action: "key", keys: "w" }], { heldKeys: ["w"] }), /^Error: шаг 2: w уже зажато$/);
  assert.throws(() => sequencePlan([{ action: "key", keys: "esc" }], { heldKeys: ["ctrl"] }), /шаг 1: Ctrl\+Esc/);
  assert.throws(() => sequencePlan([null]), /шаг 1: action/);
  const { op, ms } = moveBy({ dx: 30, dy: -10, duration_ms: 200 }, { rand: () => 0.5 });
  const sum = (from) => op.steps.filter((_, i) => i % 2 === from).reduce((n, d) => n + d, 0);
  assert.deepEqual([op.op, sum(0), sum(1), ms], ["moveBy", 30, -10, 200]);
  assert.throws(() => moveBy({ dx: 0, dy: 0 }, { rand: Math.random }), /оба ноль/);
});

test("остановку владельцем снимает только его сообщение, пришедшее позже неё", () => {
  assert.equal(resumeAllowed(200, 100), true);
  assert.equal(resumeAllowed(100, 100), false);
  assert.equal(resumeAllowed(50, 100), false);
  assert.equal(resumeAllowed(null, 100), false, "время сообщения не известно");
  assert.equal(resumeAllowed(50, null), true, "не остановлен");
  assert.equal(resumeAllowed(null, null), false);
});

test("снимок основного монитора, клик пересчитан в настоящие пиксели, другой монитор — со смещением", () => withFake({}, async ({ computer, ops }) => {
  await assert.rejects(computer.call("computer_click", { x: 1, y: 1 }), /сначала computer_screenshot/);
  const shot = await computer.call("computer_screenshot", {});
  assert.ok(shot.image.length > 0);
  assert.match(shot.text, /Монитор 2 из 2 \(основной\): снимок 1568×441/);
  assert.match(shot.text, /Курсор на другом мониторе/);
  await computer.call("computer_click", { x: 784, y: 220, screenshot: false });
  await assert.rejects(computer.call("computer_click", { x: 2000, y: 10 }), /вне снимка/);
  const top = await computer.call("computer_screenshot", { screen: 1 });
  assert.match(top.text, /Монитор 1 из 2: снимок 1568×662/);
  assert.match(top.text, /Курсор: \(51, 355\)/);
  const after = await computer.call("computer_click", { x: 0, y: 0, double: true });
  assert.ok(after.image, "после действия — свежий снимок");
  assert.match(after.text, /^Двойной клик \(0, 0\)\. Монитор 1/);
  await computer.call("computer_screenshot", { region: { x: 100, y: 100, width: 392, height: 165 } });
  const clicks = ops().filter((o) => o.op === "click");
  assert.deepEqual(clicks.map((c) => [c.x, c.y, c.count]), [[2560, 718, 1], [16, -1080, 2]]);
  const zoom = ops().filter((o) => o.op === "screenshot").at(-1);
  assert.deepEqual([zoom.x, zoom.y, zoom.w, zoom.h], [16 + 163, -1080 + 163, 640, 269], "фрагмент — из последнего полного снимка");
  await computer.call("computer_type", { text: "Привет\nмир", screenshot: false });
  assert.equal(Buffer.from(ops().at(-1).text, "base64").toString("utf8"), "Привет\nмир");
  await computer.call("computer_key", { keys: "ctrl + shift + t", screenshot: false });
  assert.deepEqual(ops().at(-1).keys, ["ctrl", "shift", "t"]);
  await assert.rejects(computer.call("computer_key", { keys: "a+b+c+d+e+f" }), /до 5/);
  await assert.rejects(computer.call("computer_key", { keys: "Ctrl+Escape" }), /кнопка владельца/);
  assert.match((await computer.call("computer_done", {})).text, /снова у владельца/);
  assert.equal(ops().at(-1).op, "release");
  await assert.rejects(computer.call("computer_type", { text: "x".repeat(5001) }), /5000/);
  await assert.rejects(computer.call("computer_scroll", { x: 1, y: 1, amount: 0 }), /не ноль/);
}));

test("человек тронул мышь — действие отклонено с понятной причиной и пометкой «остановлено»", () => withFake({ FAKE_COMPUTER_HUMAN: "1" }, async ({ computer }) => {
  await computer.call("computer_screenshot", {});
  await assert.rejects(computer.call("computer_click", { x: 10, y: 10 }), (error) => error.message === STOPPED_TEXT && error.stopped === true);
  assert.equal(await computer.resume({ after: Date.now() + 1 }), true);
}));

test("драйвер не запустился — ошибка, а не зависание", async () => {
  const computer = createComputer({ driver: processDriver(["нет-такой-программы-liver"]), wait: async () => {} });
  try { await assert.rejects(computer.call("computer_screenshot", {}), /не запустилось/); } finally { computer.close(); }
});

test("клавиши и команды Linux и Mac", async () => {
  assert.deepEqual(["enter", "ctrl", "pagedown", "f5", "a", "win"].map(xKey), ["Return", "ctrl", "Next", "F5", "a", "super"]);
  assert.throws(() => xKey("ой"), /неизвестная клавиша/);
  assert.deepEqual(macKeys(["cmd", "shift", "t"]), ["kd:cmd,shift", "t:t", "ku:cmd,shift"]);
  assert.deepEqual(macKeys(["enter"]), ["kp:return"]);
  const calls = [];
  const exec = async (bin, args) => { calls.push([bin, ...args]); return bin === "xdotool" && args[0] === "getdisplaygeometry" ? "1920 1080\n" : "X=5\nY=6\n"; };
  const linux = linuxDriver({ env: { DISPLAY: ":0" }, exec });
  assert.deepEqual(await linux.call({ op: "screens" }), { screens: [{ x: 0, y: 0, w: 1920, h: 1080, primary: true }], cx: 5, cy: 6 });
  await linux.call({ op: "click", x: 10, y: 20, button: "right", count: 2 });
  await linux.call({ op: "keys", keys: ["ctrl", "s"] });
  await linux.call({ op: "scroll", x: 1, y: 2, clicks: -3 });
  assert.deepEqual(calls.slice(-3), [
    ["xdotool", "mousemove", "10", "20", "click", "--repeat", "2", "3"],
    ["xdotool", "key", "--", "ctrl+s"],
    ["xdotool", "mousemove", "1", "2", "click", "--repeat", "3", "4"],
  ]);
  await assert.rejects(linuxDriver({ env: { WAYLAND_DISPLAY: "wayland-0" }, exec }).call({ op: "screens" }), /Wayland/);
  assert.deepEqual(fit(5120, 1440, { w: 1568, h: 980 }), [1568, 441]);
  assert.deepEqual(fit(800, 600, { w: 1568, h: 980 }), [800, 600], "маленький экран не растягивается");
});

/** Драйвер-подделка с курсором: агент двигает его действиями, «человек» — напрямую. */
function cursorDriver() {
  const d = { cursor: { x: 10, y: 10 }, ops: [] };
  d.call = async (op) => {
    d.ops.push(op.op);
    if (op.op === "screens") return { screens: [{ x: 0, y: 0, w: 1000, h: 800, primary: true }], cx: d.cursor.x, cy: d.cursor.y };
    if (op.op === "drag") d.cursor = { x: op.toX, y: op.toY };
    else if (Number.isFinite(op.x) && op.op !== "screenshot") d.cursor = { x: op.x, y: op.y };
    return {};
  };
  d.close = () => {};
  return d;
}

test("Linux и macOS: владелец двинул мышь — агент остановлен до нового сообщения; уведомление в начале работы", async () => {
  const d = cursorDriver();
  let time = 0;
  let notices = 0;
  const guard = ownerGuard(d, { notify: () => { notices++; }, now: () => time });
  await guard.call({ op: "click", x: 100, y: 100, button: "left", count: 1 });
  assert.equal(notices, 1, "уведомление при первом действии");
  time += 1000;
  await guard.call({ op: "type", text: "eA==" });
  await guard.call({ op: "screens" });
  await guard.call({ op: "drag", x: 100, y: 100, toX: 300, toY: 200 });
  d.cursor = { x: 302, y: 199 }; // дрожание в пределах допуска
  await guard.call({ op: "move", x: 50, y: 50 });
  assert.equal(notices, 1, "в одной работе — одно уведомление");
  d.cursor = { x: 600, y: 400 }; // человек взял мышь
  await assert.rejects(guard.call({ op: "click", x: 1, y: 1, button: "left", count: 1 }), (e) => e.stopped && e.message === STOPPED_TEXT);
  await assert.rejects(guard.call({ op: "screens" }), /забрал управление/, "закрыто и для снимка");
  await guard.call({ op: "resume" });
  await guard.call({ op: "click", x: 5, y: 5, button: "left", count: 1 });
  assert.equal(notices, 2, "новая работа — новое уведомление");
  await guard.call({ op: "release" });
  d.cursor = { x: 900, y: 700 };
  await guard.call({ op: "move", x: 1, y: 1 });
  time += 31_000;
  d.cursor = { x: 900, y: 700 };
  await guard.call({ op: "move", x: 2, y: 2 }); // после 30 с без действий мышь снова у владельца — не остановка
  assert.equal(notices, 4);
});

test("защита мышью: движение во время печати замечено; «закончил» не обнуляет сверку; курсор не прочитать — остановка", async () => {
  const d = cursorDriver();
  const guard = ownerGuard(d, { now: () => 0 });
  await guard.call({ op: "click", x: 100, y: 100, button: "left", count: 1 });
  const call = d.call;
  d.call = async (op) => { if (op.op === "type") d.cursor = { x: 500, y: 500 }; return call(op); }; // увёл мышь, пока шла печать
  await guard.call({ op: "type", text: "eA==" });
  await assert.rejects(guard.call({ op: "keys", keys: ["enter"] }), (e) => e.stopped);

  const d2 = cursorDriver();
  const g2 = ownerGuard(d2, { now: () => 0 });
  await g2.call({ op: "click", x: 100, y: 100, button: "left", count: 1 });
  d2.cursor = { x: 400, y: 400 };
  await g2.call({ op: "release" }); // done перед следующим действием
  await assert.rejects(g2.call({ op: "click", x: 1, y: 1, button: "left", count: 1 }), (e) => e.stopped);

  const d3 = cursorDriver();
  const g3 = ownerGuard(d3, { now: () => 0 });
  await g3.call({ op: "click", x: 100, y: 100, button: "left", count: 1 });
  d3.call = async () => ({ screens: [] }); // ни cx, ни cy
  await assert.rejects(g3.call({ op: "move", x: 1, y: 1 }), (e) => e.stopped);
});

test("не отпустилось зажатое — строка в журнале, а не тишина: Linux и сторож владельца", async () => {
  const warned = [];
  const warn = (text) => warned.push(text);
  let failUp = false;
  const exec = async (bin, args) => { if (failUp && args.some((a) => /^(keyup|mouseup|-e)$/.test(a) || /^ku:|^mu:/.test(a))) throw new Error("xdotool пропал"); return ""; };
  const linux = linuxDriver({ env: { DISPLAY: ":0" }, exec, warn });
  await linux.call({ op: "down", keys: ["shift"] });
  failUp = true;
  linux.close();
  await new Promise((r) => setImmediate(r));
  assert.match(warned.at(-1) ?? "", /зажатое не отпущено: xdotool пропал/);
  // Сторож владельца: Ctrl+Esc, а драйвер на «отпустить всё» не ответил.
  const d = cursorDriver();
  const call = d.call;
  d.call = async (op) => { if (op.op === "up") throw new Error("компьютер не ответил за 60 с"); return call(op); };
  const overlay = { show() {}, hide() {}, point() {}, onStop(fn) { this.stop = fn; } };
  const guard = ownerGuard(d, { now: () => 0, overlay, warn });
  await guard.call({ op: "click", x: 1, y: 1, button: "left", count: 1 });
  overlay.stop();
  await new Promise((r) => setImmediate(r));
  assert.match(warned.at(-1) ?? "", /зажатое не отпущено: компьютер не ответил/);
  assert.equal(warned.length, 2);
});

test("Linux: длинный текст печатается кусками — каждый вызов xdotool укладывается в предел", async () => {
  const calls = [];
  const linux = linuxDriver({ env: { DISPLAY: ":0" }, exec: async (bin, args) => { calls.push(args); return ""; } });
  await linux.call({ op: "type", text: Buffer.from("я".repeat(2500)).toString("base64") });
  assert.deepEqual(calls.map((a) => [...a.at(-1)].length), [1000, 1000, 500]);
});

test("Linux и macOS: уведомление не мешает работе, если его нечем показать; тексты — для своей системы", async () => {
  const guard = ownerGuard(cursorDriver(), { notify: () => { throw new Error("нет notify-send"); } });
  await guard.call({ op: "click", x: 1, y: 1, button: "left", count: 1 });
  assert.match(computerInstructions("win32"), /Ctrl\+Esc/);
  assert.match(computerInstructions("linux"), /Ctrl\+Esc или просто двинув мышь/);
  assert.match(computerInstructions("darwin"), /плашку \(или уведомление\)/);
  const calls = [];
  // Без Electron (копия из git) — уведомление вместо плашки.
  const linux = platformDriver({ platform: "linux", overlay: null, env: { DISPLAY: ":0" }, exec: async (bin, args) => {
    calls.push([bin, ...args].join(" "));
    return bin === "xdotool" && args[0] === "getmouselocation" ? "X=7\nY=8\nSCREEN=0\nWINDOW=1\n" : bin === "xdotool" && args[0] === "getdisplaygeometry" ? "1000 800\n" : "";
  } });
  await linux.call({ op: "click", x: 7, y: 8, button: "left", count: 1 });
  assert.ok(calls[0].startsWith("notify-send -u critical"), calls[0]);
  assert.ok(calls.some((c) => c.startsWith("xdotool mousemove 7 8 click")));
});

/** Детерминированный «случай» для проверок. */
const seeded = (seed = 1) => () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

test("путь мыши как рукой: конец ровно в цели, плавно, не по линейке, дальше — дольше; рядом — сразу", () => {
  const from = { x: 100, y: 500 }, to = { x: 1300, y: 500 };
  for (let seed = 1; seed < 40; seed++) {
    const { points, stepMs } = humanPath(from, to, { rand: seeded(seed) });
    assert.deepEqual(points.at(-1), [1300, 500], "клик — туда, куда просили");
    assert.ok(Math.hypot(points[0][0] - 100, points[0][1] - 500) < 40, "старт — у курсора");
    const off = Math.max(...points.map(([, y]) => Math.abs(y - 500)));
    assert.ok(off <= 63, `изгиб в пределах: ${off}`);
    assert.ok(points.length * stepMs >= 500 && points.length * stepMs <= 1300, `время ${points.length * stepMs} мс`);
    // Медленно у краёв, быстро в середине.
    const step = (i) => Math.hypot(points[i + 1][0] - points[i][0], points[i + 1][1] - points[i][1]);
    const mid = Math.floor(points.length / 2);
    assert.ok(step(mid) > 3 * step(0), "разгон");
    assert.ok(step(mid) > 3 * step(points.length - 2), "торможение");
  }
  const bent = Array.from({ length: 20 }, (_, i) => humanPath(from, to, { rand: seeded(i + 1) }).points);
  assert.ok(bent.some((p) => p.some(([, y]) => Math.abs(y - 500) > 5)), "не идеально прямо");
  assert.notDeepEqual(bent[0], bent[1], "каждый раз немного по-разному");
  const short = humanPath(from, { x: 260, y: 520 }, { rand: seeded(3) }).points.length;
  const long = humanPath(from, to, { rand: seeded(3) }).points.length;
  assert.ok(long > short && long < short * 4, "дальше — дольше, но не пропорционально (Фиттс)");
  assert.deepEqual(humanPath({ x: 5, y: 5 }, { x: 6, y: 6 }).points, [[6, 6]]);
});

test("modifiers: синонимы и порядок; не модификатор — понятная ошибка", () => {
  assert.deepEqual(parseModifiers("Shift + ctrl"), ["shift", "ctrl"]);
  assert.deepEqual(parseModifiers("cmd+option"), ["win", "alt"]);
  assert.deepEqual(parseModifiers(""), []);
  assert.deepEqual(parseModifiers(undefined), []);
  assert.throws(() => parseModifiers("shift+a"), /не клавиша-модификатор/);
});

test("действие мышью: путь от курсора и зажатые клавиши уходят драйверу; перетаскивание — по своему пути", () => withFake({}, async ({ computer, ops }) => {
  await computer.call("computer_screenshot", {});
  await computer.call("computer_click", { x: 784, y: 220, modifiers: "ctrl", screenshot: false });
  const click = ops().filter((o) => o.op === "click").at(-1);
  assert.deepEqual(click.mods, ["ctrl"]);
  assert.equal(click.stepMs, 8);
  assert.deepEqual(click.path.slice(-2), [2560, 718], "путь кончается в точке клика");
  assert.ok(click.path.length > 10, "не прыжок");
  const r = await computer.call("computer_drag", { x: 0, y: 0, to_x: 784, to_y: 220, modifiers: "shift", screenshot: false });
  assert.match(r.text, /с зажатым shift/);
  const drag = ops().filter((o) => o.op === "drag").at(-1);
  assert.deepEqual(drag.mods, ["shift"]);
  assert.deepEqual(drag.path.slice(-2), [drag.x, drag.y], "сначала — к началу перетаскивания");
  assert.deepEqual(drag.dragPath.slice(-2), [drag.toX, drag.toY]);
  await computer.call("computer_move", { x: 10, y: 10, screenshot: false });
  assert.equal(ops().filter((o) => o.op === "move").at(-1).mods, undefined, "без modifiers — ничего не зажато");
  await assert.rejects(computer.call("computer_click", { x: 1, y: 1, modifiers: "q" }), /не клавиша-модификатор/);
}));

test("снимок всех мониторов: одна картинка на весь рабочий стол, клик по ней — в настоящие пиксели", () => withFake({}, async ({ computer, ops }) => {
  const all = await computer.call("computer_screenshot", { screen: "all" });
  assert.match(all.text, /Все мониторы \(2\) одной картинкой 1568×/);
  const shot = ops().filter((o) => o.op === "screenshot").at(-1);
  assert.deepEqual([shot.x, shot.y, shot.w, shot.h], [0, -1080, 5120, 2520]);
  await computer.call("computer_click", { x: 784, y: 0, screenshot: false });
  const click = ops().filter((o) => o.op === "click").at(-1);
  assert.deepEqual([click.x, click.y], [2560, -1080]);
  const one = await computer.call("computer_screenshot", { screen: 2 });
  assert.match(one.text, /Монитор 2 из 2/);
}));

test("Linux и macOS: путь и зажатые клавиши — одной командой xdotool / cliclick", async () => {
  const calls = [];
  const exec = async (bin, args) => { calls.push([bin, ...args]); return ""; };
  const linux = linuxDriver({ env: { DISPLAY: ":0" }, exec });
  await linux.call({ op: "drag", x: 1, y: 1, toX: 9, toY: 9, path: [0, 0, 1, 1], dragPath: [5, 5, 9, 9], stepMs: 8, mods: ["shift", "win"] });
  assert.deepEqual(calls.at(-1), ["xdotool", "keydown", "shift+super", "mousemove", "0", "0", "sleep", "0.008", "mousemove", "1", "1", "sleep", "0.008",
    "mousemove", "1", "1", "mousedown", "1", "mousemove", "5", "5", "sleep", "0.008", "mousemove", "9", "9", "sleep", "0.008", "mousemove", "9", "9", "mouseup", "1", "keyup", "shift+super"]);
  await linux.call({ op: "click", x: 3, y: 4, button: "left", count: 1 });
  assert.deepEqual(calls.at(-1), ["xdotool", "mousemove", "3", "4", "click", "--repeat", "1", "1"], "без пути — как раньше");
  const mac = macDriver({ exec });
  await mac.call({ op: "click", x: 3, y: 4, button: "left", count: 1, path: [1, 1, 3, 4], stepMs: 8, mods: ["ctrl"] });
  assert.deepEqual(calls.at(-1), ["cliclick", "-w", "8", "kd:ctrl", "m:1,1", "m:3,4", "c:3,4", "ku:ctrl"]);
});

test("надписи владельцу — на языке панели", () => {
  assert.equal(uiTexts({ AGENT_CONSOLE_LANG: "ru" }).agent, "Агент");
  assert.equal(uiTexts({ AGENT_CONSOLE_LANG: "en" }).agent, "Agent");
  assert.match(uiTexts({ AGENT_CONSOLE_LANG: "en" }).notice, /Move the mouse/);
  assert.match(computerInstructions("linux"), /modifiers/);
  assert.match(computerInstructions("win32"), /кроме Ctrl\+Esc/);
  assert.match(computerInstructions("darwin"), /кроме Ctrl\+Esc/, "Ctrl+Esc — кнопка владельца на всех системах");
  assert.match(uiTexts({ AGENT_CONSOLE_LANG: "ru" }, "", { moveHint: true }).hint, /движение мыши/);
});

test("надписи называют агента: имя из реестра, как в панели; без реестра — id; длинное обрезано", () => {
  const home = mkdtempSync(join(tmpdir(), "liver-computer-name-"));
  try {
    const env = { AGENT_CONSOLE_HOME: home, AGENT_CONSOLE_LANG: "ru", AGENT_CONSOLE_AGENT_ID: "writer" };
    let config = addProject(emptyConfig(), { id: "p", name: "P", workDir: home }, { createDir: false });
    config = addAgent(config, { id: "writer", project: "p", purpose: "Редактор" });
    saveConfig(config, join(home, "config.json"));
    assert.equal(agentDisplayName(env), "Редактор");
    const ru = uiTexts(env);
    assert.equal(ru.agent, "Редактор", "подпись у курсора — имя агента");
    assert.equal(ru.banner, "Компьютером управляет агент «Редактор»");
    assert.match(ru.taken, /Агент «Редактор» ждёт/);
    assert.match(ru.notice, /агент «Редактор»\. Двиньте мышь/);
    assert.match(uiTexts({ ...env, AGENT_CONSOLE_LANG: "en" }).banner, /^Agent “Редактор” is controlling/);
    assert.equal(agentDisplayName({ ...env, AGENT_CONSOLE_AGENT_ID: "ghost" }), "ghost", "агента нет в реестре — id");
    assert.equal(agentDisplayName(env, () => { throw new Error("нет доступа"); }), "writer", "реестр не читается — id");
    assert.equal(agentDisplayName(env, () => ({ agents: [{ id: "writer", purpose: "x".repeat(80) }] })).length, 40);
    assert.equal(agentDisplayName({ AGENT_CONSOLE_LANG: "ru" }), "", "вне агента имени нет");
    assert.equal(uiTexts({ AGENT_CONSOLE_LANG: "ru" }).banner, "Компьютером управляет агент");
  } finally { removeTestDir(home); }
});

test("Windows: код плашки и курсора компилируется и рисует (без запуска перехвата)", { skip: process.platform !== "win32" }, () => {
  const script = fileURLToPath(new URL("../claude-router/computer-win-native.ps1", import.meta.url)); // код на C# помощника
  const probe = [
    `$text = [IO.File]::ReadAllText('${script.replaceAll("'", "''")}')`,
    "$start = $text.IndexOf(\"-TypeDefinition @'\") + 18; $end = $text.IndexOf(\"'@\", $start)",
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
    "Add-Type -Language CSharp -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition $text.Substring($start, $end - $start)",
    "$b = [LiverOverlay]::BannerArt('Компьютером управляет агент', 'Ctrl+Esc', [Drawing.Color]::Blue, 1.5)",
    "$hx = 0; $hy = 0; $c = [LiverOverlay]::CursorArt('Агент', 1.0, [ref]$hx, [ref]$hy)",
    "Write-Output \"$($b.Width)x$($b.Height) $($c.Width)x$($c.Height) $hx,$hy\"",
  ].join("; ");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe], { windowsHide: true, encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  const [banner, cursor, hot] = r.stdout.trim().split(" ");
  assert.ok(Number(banner.split("x")[0]) > 400, banner);
  assert.ok(Number(cursor.split("x")[0]) > 60, cursor);
  assert.equal(hot, "6,6", "горячая точка — острие стрелки");
});

test("Windows: свечение по краям без линий в 1 пиксель на внутренней границе полос, углы не темнее краёв (5120×1440 и др.)", { skip: process.platform !== "win32" }, () => {
  const script = fileURLToPath(new URL("../claude-router/computer-win-native.ps1", import.meta.url)); // код на C# помощника
  const probe = [
    `$text = [IO.File]::ReadAllText('${script.replaceAll("'", "''")}')`,
    "$start = $text.IndexOf(\"-TypeDefinition @'\") + 18; $end = $text.IndexOf(\"'@\", $start)",
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
    "Add-Type -Language CSharp -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition $text.Substring($start, $end - $start)",
    "$m = [LiverOverlay].GetMethod('Glow', [Reflection.BindingFlags]'NonPublic,Static')",
    "foreach ($size in @(@(5120,1440), @(2560,1080), @(1920,1080), @(1366,768), @(400,300))) {",
    "  $w = $size[0]; $h = $size[1]; $band = [int][Math]::Max(40, [Math]::Floor([Math]::Min($w, $h) / 12))",
    "  $bmp = New-Object Drawing.Bitmap $w, $h, ([Drawing.Imaging.PixelFormat]::Format32bppArgb)",
    "  $a = [object[]]::new(2); $a[0] = $bmp.psobject.BaseObject; $a[1] = $band",
    "  [void]$m.Invoke($null, $a)",
    "  $x = [int]($w / 3); $y = [int]($h / 3)",
    "  $corner = 0; foreach ($p in @(@(0,0), @($w-1,0), @(0,$h-1), @($w-1,$h-1), @(1,1), @([int]($band/4),[int]($band/4)), @([int]($band/2),[int]($band/2)), @(3,[int]($band/2)))) { $corner = [Math]::Max($corner, $bmp.GetPixel($p[0], $p[1]).A) }",
    "  $diag = 0; for ($d = 1; $d -le $band; $d++) { if ($bmp.GetPixel($d, $d).A -gt $bmp.GetPixel($d - 1, $d - 1).A) { $diag++ } }",
    "  Write-Output ('{0}x{1} {2} {3} {4} {5} {6} {7} {8} {9}' -f $w, $h, $bmp.GetPixel($x, 0).A, $bmp.GetPixel($x, $band).A, $bmp.GetPixel($x, $h - $band).A, $bmp.GetPixel($x, $h - 1).A, $bmp.GetPixel($w - $band, $y).A, $bmp.GetPixel($w - 1, $y).A, $corner, $diag)",
    "}",
  ].join("; ");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe], { windowsHide: true, encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 5, r.stdout);
  for (const line of lines) {
    const [size, top, topInner, bottomInner, bottom, rightInner, right, corner, diag] = line.split(" ");
    const a = (v) => Number(v);
    assert.ok(a(top) > 100 && a(bottom) > 100 && a(right) > 100, `${size}: у самого края свечение есть (${line})`);
    assert.ok(a(topInner) <= 5 && a(bottomInner) <= 5 && a(rightInner) <= 5, `${size}: на внутренней границе полос нет синей линии (${line})`);
    // Полосы не ложатся в углах друг на друга: иначе углы темнее, двойные.
    assert.ok(a(corner) <= Math.max(a(top), a(bottom), a(right)), `${size}: углы не плотнее края (${line})`);
    assert.equal(a(diag), 0, `${size}: по диагонали угла плотность к середине только убывает (${line})`);
  }
});

test("окна: список с монитором, снимок одного окна, клик по нему — в настоящие пиксели; окно за краем обрезано", () => withFake({}, async ({ computer, ops }) => {
  await assert.rejects(computer.call("computer_screenshot", { window: 1 }), /сначала computer_windows/);
  const list = await computer.call("computer_windows", {});
  assert.match(list.text, /1\. WINWORD — «Документ — Word», монитор 2 \(1600×900\)/);
  assert.match(list.text, /2\. chrome — «Почта», монитор 1 \(800×600\)/, "монитор — по середине окна");
  const shot = await computer.call("computer_screenshot", { window: 1 });
  assert.match(shot.text, /Окно 1: WINWORD — «Документ — Word», снимок 1568×882/);
  const rect = ops().filter((o) => o.op === "screenshot").at(-1);
  assert.deepEqual([rect.x, rect.y, rect.w, rect.h], [100, 200, 1600, 900]);
  await computer.call("computer_click", { x: 784, y: 441, screenshot: false });
  const click = ops().filter((o) => o.op === "click").at(-1);
  assert.deepEqual([click.x, click.y], [900, 650], "середина окна");
  await computer.call("computer_screenshot", { window: 2 });
  const clipped = ops().filter((o) => o.op === "screenshot").at(-1);
  assert.deepEqual([clipped.x, clipped.y, clipped.w, clipped.h], [0, -1080, 600, 380], "только видимая часть рабочего стола");
  await assert.rejects(computer.call("computer_screenshot", { window: 3 }), /окна 3 нет/);
}));

test("окно закрылось после списка — понятная ошибка, а не снимок пустого места", async () => {
  let open = [{ id: "5", title: "A", app: "", x: 0, y: 0, w: 500, h: 400 }];
  const driver = {
    async call(op) {
      if (op.op === "screens") return { screens: [{ x: 0, y: 0, w: 1000, h: 800, primary: true }], cx: 1, cy: 1 };
      if (op.op === "windows") return { windows: open };
      return {};
    },
    close() {},
  };
  const computer = createComputer({ driver, wait: async () => {} });
  await computer.call("computer_windows", {});
  open = [];
  await assert.rejects(computer.call("computer_screenshot", { window: 1 }), /«A» закрылось или спрятано — computer_windows снова/);
  computer.close();
});

test("Linux: окна через xdotool — с размером и заголовком, мелкие и без заголовка отброшены", async () => {
  const exec = async (bin, args) => {
    if (args[0] === "search") return "101\n102\n103\n";
    if (args[0] === "getwindowgeometry") return { 101: "WINDOW=101\nX=10\nY=20\nWIDTH=800\nHEIGHT=600\n", 102: "X=0\nY=0\nWIDTH=10\nHEIGHT=10\n", 103: "X=5\nY=5\nWIDTH=300\nHEIGHT=200\n" }[args[2]];
    if (args[0] === "getwindowname") return { 101: "Терминал\n", 103: "\n" }[args[1]] ?? "";
    return "";
  };
  const { windows } = await linuxDriver({ env: { DISPLAY: ":0" }, exec }).call({ op: "windows" });
  assert.deepEqual(windows, [{ id: "101", title: "Терминал", app: "", x: 10, y: 20, w: 800, h: 600 }], "нет номера процесса — программа пустая");
  const withPid = async (bin, args) => (args[0] === "getwindowpid" ? "4321\n" : exec(bin, args));
  const named = await linuxDriver({ env: { DISPLAY: ":0" }, exec: withPid, readComm: (pid) => (pid === 4321 ? "gnome-terminal-\n" : "") }).call({ op: "windows" });
  assert.equal(named.windows[0].app, "gnome-terminal-", "программа окна — как на Windows и Mac");
});

test("снимки — в своей папке с неугадываемым именем; закрыл — папки нет", async () => {
  const seen = [];
  const driver = {
    async call(op) {
      if (op.op === "screens") return { screens: [{ x: 0, y: 0, w: 100, h: 100, primary: true }], cx: 1, cy: 1 };
      if (op.op === "screenshot") { seen.push(op.path); writeFileSync(op.path, "png"); return { ow: op.ow, oh: op.oh }; }
      return {};
    },
    close() {},
  };
  const computer = createComputer({ driver, wait: async () => {} });
  await computer.call("computer_screenshot", {});
  const dir = dirname(seen[0]);
  assert.match(basename(dir), /^liver-screen-[A-Za-z0-9]{6}$/, "mkdtemp, а не номер процесса");
  if (process.platform !== "win32") assert.equal(statSync(dir).mode & 0o777, 0o700);
  computer.close();
  assert.equal(existsSync(dir), false);
});

test("длинный текст — несколькими командами: защита владельца успевает сверить мышь между кусками", () => withFake({}, async ({ computer, ops }) => {
  await computer.call("computer_screenshot", {});
  const text = "ж".repeat(2300) + "конец";
  await computer.call("computer_type", { text, screenshot: false });
  const typed = ops().filter((o) => o.op === "type").map((o) => Buffer.from(o.text, "base64").toString("utf8"));
  assert.deepEqual(typed.map((t) => [...t].length), [1000, 1000, 305]);
  assert.equal(typed.join(""), text);
}));

// --- Игры: относительный сдвиг, удержание клавиш и кнопок, серия действий ------------------

test("список инструментов один на всех: описания = COMPUTER_TOOLS, новые инструменты есть", () => {
  assert.deepEqual(COMPUTER_TOOL_DEFS.map((t) => t.name), COMPUTER_TOOLS);
  for (const name of ["computer_move_by", "computer_hold", "computer_release", "computer_sequence"]) assert.ok(COMPUTER_TOOLS.includes(name), name);
  for (const platform of ["win32", "linux", "darwin"]) assert.match(computerInstructions(platform), /computer_hold[\s\S]*computer_release[\s\S]*computer_move_by[\s\S]*computer_sequence/);
  assert.doesNotMatch(computerInstructions("darwin"), /зажать можно только/, "на Mac держится всё, как на других системах");
  assert.doesNotMatch(computerInstructions("win32"), /На Mac/);
});

test("относительный сдвиг — как рукой: сумма ровно dx, dy; не по прямой; не рывком; время — как у руки или заданное", () => {
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const sum = (steps) => { let sx = 0, sy = 0; for (let i = 0; i < steps.length; i += 2) { sx += steps[i]; sy += steps[i + 1]; } return [sx, sy]; };
  const hand = relativeSteps(600, 0, 0, { rand });
  assert.deepEqual(sum(hand.steps), [600, 0], "конец — ровно на dx, dy");
  assert.ok(hand.steps.length / 2 >= 6, "много мелких шагов, а не один рывок");
  assert.ok(Math.max(...hand.steps.filter((_, i) => i % 2 === 0).map(Math.abs)) < 60, "ни одного рывка");
  let y = 0, off = 0;
  for (let i = 1; i < hand.steps.length; i += 2) { y += hand.steps[i]; off = Math.max(off, Math.abs(y)); }
  assert.ok(off >= 1, "путь отходит от прямой");
  const first = Math.abs(hand.steps[0]), middle = Math.abs(hand.steps[2 * Math.floor(hand.steps.length / 4)]);
  assert.ok(first < middle, "разгон: первые шаги короче средних");
  assert.ok(hand.ms > 100 && hand.ms < 1500, `время как у руки: ${hand.ms}`);
  const slow = relativeSteps(301, -37, 2000, { rand });
  assert.deepEqual(sum(slow.steps), [301, -37]);
  assert.ok(Math.abs(slow.ms - 2000) <= slow.steps.length, `растянуто на заданное время: ${slow.ms}`);
  assert.deepEqual(relativeSteps(1, -1), { steps: [1, -1], stepMs: 0, ms: 0 }, "сдвиг на пиксель — один шаг");
  const a = relativeSteps(400, 50).steps.join(), b = relativeSteps(400, 50).steps.join();
  assert.notEqual(a, b, "одно и то же движение каждый раз проходит по-своему");
});

test("computer_move_by: без снимка, драйверу — сдвиг шагами; пределы", () => withFake({}, async ({ computer, ops }) => {
  const r = await computer.call("computer_move_by", { dx: 120, dy: -30, screenshot: false });
  assert.match(r.text, /Мышь сдвинута на \(120, -30\) за \d+ мс\./);
  const op = ops().at(-1);
  assert.equal(op.op, "moveBy");
  const total = (steps) => steps.reduce((acc, v, i) => { acc[i % 2] += v; return acc; }, [0, 0]);
  assert.deepEqual(total(op.steps), [120, -30], "ровно на dx, dy");
  assert.ok(op.steps.length > 2, "как рукой — шагами, не рывком");
  const smooth = await computer.call("computer_move_by", { dx: 400, dy: 0, duration_ms: 300 });
  assert.ok(smooth.image, "после сдвига — снимок, хотя раньше снимка не было");
  assert.match(smooth.text, /за 300 мс/);
  assert.deepEqual(total(ops().filter((o) => o.op === "moveBy").at(-1).steps), [400, 0]);
  await assert.rejects(computer.call("computer_move_by", { dx: 0, dy: 0 }), /оба ноль/);
  await assert.rejects(computer.call("computer_move_by", { dx: 1, dy: 1, duration_ms: 6000 }), /duration_ms/);
  await assert.rejects(computer.call("computer_move_by", { dx: 20_000, dy: 0 }), /не больше/);
}));

test("computer_hold держит между вызовами, computer_release отпускает названное или всё, done отпускает всё", () => withFake({}, async ({ computer, ops }) => {
  const r = await computer.call("computer_hold", { keys: "W", screenshot: false });
  assert.match(r.text, /Зажал W: держится/);
  assert.deepEqual(ops().at(-1), { op: "down", keys: ["W"], id: ops().at(-1).id });
  await computer.call("computer_hold", { button: "left", screenshot: false });
  assert.equal(ops().at(-1).button, "left");
  const shot = await computer.call("computer_screenshot", {});
  assert.ok(shot.image, "снимок, пока клавиша зажата");
  const moved = await computer.call("computer_move_by", { dx: 50, dy: 0, screenshot: false });
  assert.match(moved.text, /Зажато: w, левая кнопка мыши/);
  assert.ok(!ops().some((o) => o.op === "up"), "между вызовами ничего не отпущено");
  const one = await computer.call("computer_release", { keys: "w", screenshot: false });
  assert.match(one.text, /Отпустил w\. Зажато: левая кнопка мыши/);
  assert.deepEqual(ops().at(-1).keys, ["w"]);
  await computer.call("computer_hold", { keys: "shift", screenshot: false });
  const all = await computer.call("computer_release", { screenshot: false });
  assert.match(all.text, /Отпустил всё: shift, левая кнопка мыши\./);
  assert.equal(ops().at(-1).all, true);
  assert.match((await computer.call("computer_release", { screenshot: false })).text, /Ничего не было зажато/);
  await computer.call("computer_hold", { keys: "space", screenshot: false });
  assert.match((await computer.call("computer_done", {})).text, /зажатое отпущено, мышь и клавиатура снова у владельца/);
  assert.equal(ops().at(-1).op, "release");
  await assert.rejects(computer.call("computer_hold", {}), /нужно keys/);
  await assert.rejects(computer.call("computer_hold", { button: "side" }), /left, right или middle/);
}));

test("computer_hold с duration_ms: подержал и отпустил только своё; зажатое раньше осталось", async () => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const log = join(dir, "ops.log");
  const waits = [];
  const driver = processDriver([process.execPath, FAKE], { env: { ...process.env, FAKE_COMPUTER_LOG: log } });
  const computer = createComputer({ driver, dir: join(dir, "shots"), wait: async (ms) => { waits.push(ms); } });
  const ops = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((o) => o.op !== "screens");
  try {
    await computer.call("computer_hold", { keys: "shift", screenshot: false });
    const r = await computer.call("computer_hold", { keys: "shift+w", duration_ms: 1500, screenshot: false });
    assert.match(r.text, /Подержал shift, w 1,5 с и отпустил\. Зажато: shift/);
    assert.deepEqual(waits, [1500]);
    const [down, up] = ops().slice(-2);
    assert.deepEqual([down.op, down.keys], ["down", ["shift", "w"]]);
    assert.deepEqual([up.op, up.keys], ["up", ["w"]], "shift зажат раньше — остаётся");
    await assert.rejects(computer.call("computer_hold", { keys: "w", duration_ms: 20_000 }), /duration_ms/);
  } finally { computer.close(); removeTestDir(dir); }
});

test("Ctrl+Esc нельзя и по частям: Esc при зажатом Ctrl, Ctrl при зажатом Esc, modifiers ctrl при зажатом Esc", () => withFake({}, async ({ computer, ops }) => {
  await computer.call("computer_hold", { keys: "ctrl", screenshot: false });
  await assert.rejects(computer.call("computer_key", { keys: "esc" }), /кнопка владельца/);
  await assert.rejects(computer.call("computer_hold", { keys: "escape" }), /кнопка владельца/);
  await assert.rejects(computer.call("computer_sequence", { actions: [{ action: "key", keys: "esc" }] }), /шаг 1: Ctrl\+Esc/);
  await computer.call("computer_release", { screenshot: false });
  await computer.call("computer_hold", { keys: "esc", screenshot: false });
  await assert.rejects(computer.call("computer_hold", { keys: "control" }), /кнопка владельца/);
  await computer.call("computer_screenshot", {});
  await assert.rejects(computer.call("computer_click", { x: 1, y: 1, modifiers: "ctrl" }), /кнопка владельца/);
  await assert.rejects(computer.call("computer_hold", { keys: "ctrl+esc" }), /кнопка владельца/);
  await computer.call("computer_release", { screenshot: false });
  const before = ops().length;
  await assert.rejects(computer.call("computer_sequence", { actions: [{ action: "key_down", keys: "ctrl" }, { action: "wait", ms: 10 }, { action: "key", keys: "esc" }] }), /шаг 3/);
  assert.equal(ops().length, before, "серия с Ctrl+Esc не начата вовсе");
}));

test("modifiers при уже зажатой клавише: не нажимать и не отпускать её заново", () => withFake({}, async ({ computer, ops }) => {
  await computer.call("computer_screenshot", {});
  await computer.call("computer_hold", { keys: "shift", screenshot: false });
  await computer.call("computer_click", { x: 10, y: 10, modifiers: "shift+ctrl", screenshot: false });
  assert.deepEqual(ops().filter((o) => o.op === "click").at(-1).mods, ["ctrl"]);
}));

test("computer_sequence: шаги по порядку с паузами одним вызовом; короткое нажатие и клик — с паузой кадра; пределы", async () => {
  const seen = [];
  const driver = { async call(op) { seen.push(op); if (op.op === "screens") return { screens: [{ x: 0, y: 0, w: 100, h: 100, primary: true }], cx: 1, cy: 1 }; return {}; }, close() {} };
  const waits = [];
  const computer = createComputer({ driver, wait: async (ms) => { seen.push({ wait: ms }); waits.push(ms); } });
  const r = await computer.call("computer_sequence", { screenshot: false, actions: [
    { action: "key_down", keys: "w" }, { action: "wait", ms: 800 }, { action: "move_by", dx: 200, dy: 0, duration_ms: 200 },
    { action: "key", keys: "space" }, { action: "click" }, { action: "mouse_down", button: "right" }, { action: "key_up", keys: "w" },
  ] });
  assert.match(r.text, /Серия из 7 шагов выполнена\. Зажато: правая кнопка мыши/);
  const plan = seen.map((s) => s.wait !== undefined ? `wait ${s.wait}` : `${s.op} ${s.keys ?? s.button ?? s.dx ?? ""}`.trim());
  assert.deepEqual(plan, ["down w", "wait 800", "moveBy 200", "down space", "wait 50", "up space", "down left", "wait 50", "up left", "down right", "up w"]);
  assert.equal(seen.find((s) => s.op === "moveBy").steps.filter((_, i) => i % 2 === 0).reduce((a, b) => a + b, 0), 200);
  await assert.rejects(computer.call("computer_sequence", { actions: Array.from({ length: 51 }, () => ({ action: "wait", ms: 1 })) }), /не больше 50/);
  await assert.rejects(computer.call("computer_sequence", { actions: [{ action: "wait", ms: 6000 }, { action: "move_by", dx: 1, dy: 0, duration_ms: 4500 }] }), /10500 мс, можно до 10000/);
  await assert.rejects(computer.call("computer_sequence", { actions: [{ action: "wait", ms: 1 }, { action: "jump" }] }), /шаг 2: action/);
  await assert.rejects(computer.call("computer_sequence", { actions: [] }), /список шагов/);
  const before = seen.length;
  await assert.rejects(computer.call("computer_sequence", { actions: [{ action: "key_down", keys: "w" }, { action: "move_by", dx: "x", dy: 1 }] }), /шаг 2: dx/);
  assert.equal(seen.length, before, "ошибка в шагах — ничего не нажато");
});

test("computer_sequence: шаг не удался — всё зажатое отпущено, ошибка агенту", async () => {
  const seen = [];
  const driver = { async call(op) { seen.push(op); if (op.op === "moveBy") throw new Error("Windows не принял ввод"); return {}; }, close() {} };
  const computer = createComputer({ driver, wait: async () => {} });
  await assert.rejects(computer.call("computer_sequence", { actions: [{ action: "key_down", keys: "w" }, { action: "move_by", dx: 5, dy: 0 }] }), /не принял ввод/);
  assert.deepEqual(seen.at(-1), { op: "up", all: true });
});

test("Windows-драйвер упал с зажатой клавишей — новый процесс её отпускает (unstick); close даёт процессу выйти самому", async () => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const log = join(dir, "ops.log");
  const lines = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const until = async (pred, what) => { for (let i = 0; i < 200; i++) { if (existsSync(log) && pred(lines())) return; await new Promise((r) => setTimeout(r, 20)); } assert.fail(what); };
  const driver = processDriver([process.execPath, FAKE], { env: { ...process.env, FAKE_COMPUTER_LOG: log, FAKE_COMPUTER_CRASH_ON: "moveBy" } });
  const computer = createComputer({ driver, wait: async () => {} });
  try {
    await computer.call("computer_hold", { keys: "w", button: "left", screenshot: false });
    await assert.rejects(computer.call("computer_move_by", { dx: 5, dy: 0, screenshot: false }), /остановилось/);
    await until((l) => l.some((o) => o.op === "unstick"), "unstick не пришёл");
    const unstick = lines().find((o) => o.op === "unstick");
    assert.deepEqual([unstick.keys, unstick.buttons], [["w"], ["left"]]);
    computer.close();
    await until((l) => l.at(-1).op === "EOF", "процессу не дали выйти самому");
  } finally { computer.close(); removeTestDir(dir); }
});

test("Linux: держать клавиши и кнопку — keydown/mousedown, отпустить — keyup/mouseup; сдвиг — mousemove_relative; close отпускает", async () => {
  const calls = [];
  const exec = async (bin, args) => { calls.push([bin, ...args]); return ""; };
  const linux = linuxDriver({ env: { DISPLAY: ":0" }, exec });
  assert.deepEqual(await linux.call({ op: "down", keys: ["Shift", "w"], button: "left" }), { heldKeys: ["shift", "w"], heldButtons: ["left"] });
  assert.deepEqual(calls.at(-1), ["xdotool", "keydown", "shift", "keydown", "w", "mousedown", "1"]);
  await linux.call({ op: "down", keys: ["w"] });
  assert.equal(calls.length, 1, "уже зажатое — без повторного нажатия");
  assert.deepEqual(await linux.call({ op: "up", keys: ["w"] }), { heldKeys: ["shift"], heldButtons: ["left"] });
  assert.deepEqual(calls.at(-1), ["xdotool", "keyup", "w"]);
  await linux.call({ op: "moveBy", steps: [10, -5, 10, -5], stepMs: 10 });
  assert.deepEqual(calls.at(-1), ["xdotool", "mousemove_relative", "--", "10", "-5", "sleep", "0.010", "mousemove_relative", "--", "10", "-5"]);
  await assert.rejects(linux.call({ op: "down", keys: ["ой"] }), /неизвестная клавиша/);
  assert.equal(calls.at(-1)[1], "mousemove_relative", "неизвестная клавиша — ничего не нажато");
  linux.close();
  assert.deepEqual(calls.at(-1), ["xdotool", "keyup", "shift", "mouseup", "1"]);
  assert.deepEqual(await linux.call({ op: "release" }), { heldKeys: [], heldButtons: [] });
  assert.equal(calls.length, 4, "отпускать нечего — xdotool не зовётся");
  await linux.call({ op: "down", keys: ["a", "b"] });
  await linux.call({ op: "up", all: true });
  assert.deepEqual(calls.at(-1), ["xdotool", "keyup", "b", "keyup", "a"], "в обратном порядке");
});

test("macOS: держать можно любые клавиши и кнопки — модификаторы и левая через cliclick, остальное CoreGraphics; сдвиг относительный", async () => {
  const calls = [];
  const exec = async (bin, args) => { calls.push([bin, ...args]); return ""; };
  const mac = macDriver({ exec });
  const posted = () => JSON.parse(calls.at(-1).at(-1));
  assert.deepEqual(await mac.call({ op: "down", keys: ["w"], button: "right" }), { heldKeys: ["w"], heldButtons: ["right"] });
  assert.deepEqual(calls.at(-1).slice(0, 4), ["osascript", "-l", "JavaScript", "-e"]);
  assert.deepEqual(posted(), [{ t: "key", code: MAC_KEYCODES.w, down: true }, { t: "mouse", type: 3, button: 1 }]);
  await assert.rejects(mac.call({ op: "down", keys: ["щ"] }), /неизвестная клавиша/);
  assert.deepEqual(await mac.call({ op: "down", keys: ["shift", "cmd"], button: "left" }), { heldKeys: ["w", "shift", "cmd"], heldButtons: ["right", "left"] });
  assert.deepEqual(calls.at(-1), ["cliclick", "kd:shift,cmd", "dd:."]);
  await mac.call({ op: "moveBy", steps: [5, -3, 5, -3], stepMs: 10 });
  assert.deepEqual(calls.at(-1), ["cliclick", "-w", "10", "dm:+5,-3", "dm:+5,-3"], "с зажатой левой — перетаскивание");
  await mac.call({ op: "up", button: "left" });
  assert.deepEqual(calls.at(-1), ["cliclick", "du:."]);
  await mac.call({ op: "moveBy", steps: [-7, 0], stepMs: 0 });
  assert.deepEqual(calls.at(-1), ["cliclick", "m:-7,+0"]);
  calls.length = 0;
  mac.close();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(JSON.parse(calls[0].at(-1)), [{ t: "key", code: MAC_KEYCODES.w, down: false }, { t: "mouse", type: 4, button: 1 }], "отпускается всё");
  assert.deepEqual(calls[1], ["cliclick", "ku:cmd,shift"]);
});

test("macOS: прокрутка колесом, все мониторы и понятные отказы без разрешений", async () => {
  const calls = [];
  let info = { screens: [{ x: 0, y: 0, w: 1440, h: 900, primary: true }, { x: 1440, y: -200, w: 1920, h: 1080, primary: false }], cx: 10, cy: 20, ax: true, rec: true };
  const exec = async (bin, args) => { calls.push([bin, ...args]); return bin === "osascript" && args.at(-1) === '"info"' ? JSON.stringify(info) : ""; };
  const mac = macDriver({ exec });
  assert.deepEqual(await mac.call({ op: "screens" }), { screens: info.screens, cx: 10, cy: 20 });
  await mac.call({ op: "scroll", x: 50, y: 60, clicks: 3, mods: ["shift"] });
  assert.deepEqual(calls.at(-2), ["cliclick", "m:50,60"], "мышь к точке без зажатых клавиш");
  assert.deepEqual(JSON.parse(calls.at(-1).at(-1)), Array(3).fill({ t: "scroll", dy: -1, dx: 0, flags: 0x20000 }), "вниз — отрицательные щелчки, shift — флагом");
  await mac.call({ op: "scroll", x: 50, y: 60, clicks: -2 });
  assert.deepEqual(JSON.parse(calls.at(-1).at(-1)), Array(2).fill({ t: "scroll", dy: 1, dx: 0 }));
  info = { ...info, ax: false, rec: false };
  await mac.call({ op: "screens" });
  await assert.rejects(mac.call({ op: "screenshot", x: 0, y: 0, w: 10, h: 10, ow: 10, oh: 10, path: "/tmp/x.png" }), (e) => e.message === MAC_SCREEN_TEXT);
  await assert.rejects(mac.call({ op: "click", x: 1, y: 1, button: "left", count: 1 }), (e) => e.message === MAC_ACCESS_TEXT);
  await assert.rejects(mac.call({ op: "keys", keys: ["a"] }), (e) => e.message === MAC_ACCESS_TEXT);
  assert.match(MAC_ACCESS_TEXT, /Универсальный доступ/);
  assert.match(MAC_SCREEN_TEXT, /Запись экрана/);
});

test("macOS: сценарий CoreGraphics разбирается и зовёт только нужные функции", { skip: process.platform === "darwin" ? false : "проверка исполнением — на macOS" }, async () => {
  const { execFileSync } = await import("node:child_process");
  // «info» на настоящем Mac: мониторы и курсор читаются, разрешения — булевы.
  const info = JSON.parse(execFileSync("osascript", ["-l", "JavaScript", "-e", MAC_EVENTS_JXA, '"info"'], { windowsHide: true, encoding: "utf8" }));
  assert.ok(info.screens.length >= 1 && info.screens[0].primary && info.screens[0].w > 0, JSON.stringify(info));
  assert.ok([true, false, null].includes(info.ax) && [true, false, null].includes(info.rec), "разрешения: да, нет или неизвестно");
  // Пустой список событий — сценарий целиком разобран, функции CoreGraphics найдены.
  assert.equal(execFileSync("osascript", ["-l", "JavaScript", "-e", MAC_EVENTS_JXA, "[]"], { windowsHide: true, encoding: "utf8" }).trim(), "ok");
  for (const fn of ["CGEventCreateScrollWheelEvent2", "CGEventCreateKeyboardEvent", "CGEventCreateMouseEvent", "CGEventPost", "CGEventSetFlags"]) {
    // Тот же пролог, что у сценария: недостающие функции он объявляет сам.
    const probe = `${MAC_EVENTS_JXA.slice(0, MAC_EVENTS_JXA.indexOf("function run"))}; typeof $.${fn}`;
    assert.equal(execFileSync("osascript", ["-l", "JavaScript", "-e", probe], { windowsHide: true, encoding: "utf8" }).trim(), "function", fn);
  }
});

/** Драйвер с курсором и зажатым, как настоящий: ответы сообщают heldKeys/heldButtons. */
function holdingDriver() {
  const d = cursorDriver();
  const base = d.call;
  d.held = new Set();
  d.speed = 2; // скорость указателя: курсор проходит вдвое больше dx, dy
  d.call = async (op) => {
    if (op.op === "down") { d.ops.push("down"); (op.keys ?? []).forEach((k) => d.held.add(k)); return { heldKeys: [...d.held], heldButtons: [] }; }
    if (op.op === "up" || op.op === "release") { d.ops.push(op.all ? "up-all" : op.op); if (op.all || op.op === "release") d.held.clear(); else (op.keys ?? []).forEach((k) => d.held.delete(k)); return { heldKeys: [...d.held], heldButtons: [] }; }
    if (op.op === "moveBy") { d.ops.push("moveBy"); let x = 0, y = 0; for (let i = 0; i < op.steps.length; i += 2) { x += op.steps[i]; y += op.steps[i + 1]; } d.cursor = { x: d.cursor.x + x * d.speed, y: d.cursor.y + y * d.speed }; return {}; }
    return base(op);
  };
  return d;
}

function fakeTimers() {
  const t = { fn: null, ms: null, cleared: 0 };
  t.set = (fn, ms) => { t.fn = fn; t.ms = ms; return { id: 1 }; };
  t.clear = () => { t.fn = null; t.cleared++; };
  t.tick = async () => { await t.fn?.(); await new Promise((r) => setImmediate(r)); };
  return t;
}

test("Linux и macOS: сдвиг относительный — где курсор, читается после сдвига, а не вычисляется", async () => {
  const d = holdingDriver();
  const guard = ownerGuard(d, { now: () => 0 });
  await guard.call({ op: "click", x: 100, y: 100, button: "left", count: 1 });
  await guard.call({ op: "moveBy", steps: [50, 10], stepMs: 0 });
  assert.deepEqual(d.cursor, { x: 200, y: 120 }, "система прошла вдвое больше");
  await guard.call({ op: "keys", keys: ["enter"] }); // не остановка: ждали там, где курсор правда стоит
  d.cursor = { x: 600, y: 600 };
  await assert.rejects(guard.call({ op: "moveBy", steps: [1, 1], stepMs: 0 }), (e) => e.stopped);
});

test("Linux и macOS: пока зажато — мышь сверяется и между вызовами: владелец двинул — всё отпущено сразу; 30 с без действий — тоже", async () => {
  const d = holdingDriver();
  const timers = fakeTimers();
  let time = 0;
  const guard = ownerGuard(d, { now: () => time, timers, pollMs: 500 });
  await guard.call({ op: "click", x: 100, y: 100, button: "left", count: 1 });
  assert.equal(timers.fn, null, "ничего не зажато — не опрашивать");
  await guard.call({ op: "down", keys: ["w"] });
  assert.equal(timers.ms, 500, "зажато — опрос мыши");
  await timers.tick();
  assert.deepEqual([...d.held], ["w"], "мышь на месте — держим");
  d.cursor = { x: 500, y: 500 }; // владелец взял мышь, агент думает
  await timers.tick();
  assert.deepEqual([...d.held], [], "отпущено без вызова агента");
  assert.equal(d.ops.at(-1), "up-all");
  assert.equal(timers.fn, null, "опрос остановлен");
  await assert.rejects(guard.call({ op: "up", keys: ["w"] }), (e) => e.stopped, "агенту — что управление забрали");
  await assert.rejects(guard.call({ op: "down", keys: ["w"] }), (e) => e.stopped);

  const d2 = holdingDriver();
  const t2 = fakeTimers();
  const g2 = ownerGuard(d2, { now: () => time, timers: t2 });
  await g2.call({ op: "down", keys: ["shift"] });
  time += 31_000;
  await t2.tick();
  assert.deepEqual([...d2.held], [], "30 с без действий — отпущено");
  await g2.call({ op: "down", keys: ["a"] });
  await g2.call({ op: "release" });
  assert.equal(t2.fn, null, "done — отпущено, опроса нет");
  await g2.call({ op: "down", keys: ["b"] });
  g2.close();
  assert.equal(t2.fn, null, "закрыт — опроса нет");
});

test("Windows: зажатое отпускается при любом конце работы, относительный сдвиг — без ABSOLUTE (по тексту помощника)", () => {
  // Помощник — C# (computer-win-native.ps1) и разбор команд (computer-win.ps1), в порядке подключения.
  const ps = ["computer-win-native.ps1", "computer-win.ps1"].map((name) => readFileSync(fileURLToPath(new URL(`../claude-router/${name}`, import.meta.url)), "utf8")).join("\n");
  const body = (name) => { const i = ps.indexOf(name); assert.ok(i >= 0, name); return ps.slice(i, ps.indexOf("\n  }", i)); };
  assert.match(body("static void Deactivate()"), /LiverDesk\.ReleaseHeld\(\)/, "done, 30 с без действий и Ctrl+Esc идут через Deactivate");
  assert.match(body("static void OwnerTookOver()"), /Deactivate\(\)/);
  assert.match(ps.slice(ps.lastIndexOf("} finally {")), /\[LiverDesk\]::ReleaseHeld\(\)/, "выход процесса");
  assert.match(ps, /const uint MOVE = 0x0001;/);
  assert.match(body("static INPUT Rel("), /dwFlags = MOVE;/);
  assert.doesNotMatch(body("static INPUT Rel("), /0x8000|ABSOLUTE/);
  assert.match(ps, /'down', 'moveBy', 'keep', 'raise'\) -contains \$cmd\.op\) \{ Assert-Free \}/, "после Ctrl+Esc не нажать и не выводить окно вперёд");
  assert.match(ps, /@\('release', 'up', 'unstick', 'idle', 'stop', 'rest'\) -notcontains \$cmd\.op/, "отпустить, узнать простой человека и закрыть помощника можно всегда");
  assert.match(ps, /\$result\.heldKeys = /, "каждый ответ сообщает зажатое");
  for (const op of ["'down'", "'up'", "'unstick'", "'moveBy'"]) assert.ok(ps.includes(`    ${op} {`), op);
  // Человек забирает управление только своим Ctrl: вставленный ввод (флаг 0x10) хук пропускает, не считая.
  assert.match(body("static IntPtr KeyHook("), /if \(\(k\.flags & 0x10\) == 0\) \{[\s\S]*ctrlDown/);
});

test("Windows: помощник разбирается PowerShell без ошибок (не запуская)", { skip: process.platform !== "win32" }, () => {
  const script = fileURLToPath(new URL("../claude-router/computer-win.ps1", import.meta.url));
  const probe = `$e = $null; $t = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${script.replaceAll("'", "''")}', [ref]$t, [ref]$e); Write-Output $e.Count`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe], { windowsHide: true, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "0");
});

// Linux: Wayland с XWayland ставит и DISPLAY — снимок вышел бы
// чёрным; панель из автозапуска переменных рабочего стола не знает.
test("Linux: сеанс Wayland — понятный отказ и при DISPLAY; переменные сеанса — из systemd", async () => {
  const { graphicalEnv } = await import("../claude-router/computer.mjs");

  const { WAYLAND_TEXT } = await import("../claude-router/computer-linux.mjs");
  const exec = async () => "";
  await assert.rejects(linuxDriver({ env: { DISPLAY: ":0", XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" }, exec }).call({ op: "screens" }), (e) => e.message === WAYLAND_TEXT);
  assert.match(WAYLAND_TEXT, /Xorg/);
  const systemd = "HOME=/h\nDISPLAY=:1\nXAUTHORITY=/run/user/1000/gdm/Xauthority\nXDG_SESSION_TYPE=x11\nTOKEN=secret\n";
  assert.deepEqual(graphicalEnv({ PATH: "/bin" }, () => systemd), { PATH: "/bin", DISPLAY: ":1", XAUTHORITY: "/run/user/1000/gdm/Xauthority", XDG_SESSION_TYPE: "x11" }, "только переменные сеанса");
  const own = { DISPLAY: ":0" };
  assert.equal(graphicalEnv(own, () => { throw new Error("не звать"); }), own, "свой сеанс есть — systemd не спрашиваем");
  assert.deepEqual(graphicalEnv({}, () => { throw new Error("нет systemd"); }), {});
});

// macOS и Linux: плашка, свечение и курсор агента — окном
// Electron, Ctrl+Esc забирает управление, как на Windows.
function fakeOverlay() {
  const log = [];
  let stop = () => {};
  let shown = false;
  return {
    log, press: () => stop(),
    show() { shown = true; log.push("show"); }, hide() { shown = false; log.push("hide"); },
    point(x, y) { log.push(`point ${x},${y}`); }, visible: () => shown,
    async hideForCapture() { shown = false; log.push("capture"); },
    onStop(handler) { stop = handler; }, close() { log.push("close"); },
  };
}

test("macOS и Linux: плашка видна, пока агент работает, курсор агента следует; Ctrl+Esc — остановка; снимок без плашки", async () => {
  const overlay = fakeOverlay();
  const pending = [];
  let notified = 0;
  const guard = ownerGuard(cursorDriver(), { overlay, notify: () => { notified++; }, later: { set: (fn) => { pending.push(fn); return pending.length; }, clear: () => {} } });
  await guard.call({ op: "click", x: 5, y: 6, button: "left", count: 1 });
  assert.deepEqual(overlay.log, ["show", "point 5,6"]);
  assert.equal(notified, 0, "плашка вместо уведомления");
  overlay.log.length = 0;
  await guard.call({ op: "screenshot", x: 0, y: 0, w: 10, h: 10, ow: 10, oh: 10, path: "x.png" });
  assert.deepEqual(overlay.log, ["capture", "show"], "на снимке плашки нет, потом она снова на месте");
  overlay.log.length = 0;
  await guard.call({ op: "release" });
  assert.deepEqual(overlay.log, ["hide"], "computer_done гасит плашку");
  await guard.call({ op: "click", x: 5, y: 6, button: "left", count: 1 });
  pending.at(-1)();
  assert.equal(overlay.log.at(-1), "hide", "30 с без действий — плашка гаснет");
  overlay.press();
  await assert.rejects(guard.call({ op: "click", x: 5, y: 6, button: "left", count: 1 }), (e) => e.message === STOPPED_TEXT, "Ctrl+Esc — до нового сообщения владельца");
  await guard.call({ op: "resume" });
  await guard.call({ op: "click", x: 5, y: 6, button: "left", count: 1 });
  guard.close();
  assert.equal(overlay.log.at(-1), "close");
});

test("плашка: процесс Electron поднимается при первом показе, без ELECTRON_RUN_AS_NODE, Ctrl+Esc и подтверждения доходят", async () => {
  const { overlayProcess } = await import("../claude-router/computer.mjs");
  const { EventEmitter } = await import("node:events");
  assert.equal(overlayProcess({ electron: "/нет/electron", exists: () => false }), null, "без Electron — уведомление");
  const spawned = [];
  const written = [];
  const child = Object.assign(new EventEmitter(), { connected: true, send(m, cb) { written.push(m); cb?.(); }, disconnect() {}, kill() { this.killed = true; } });
  const overlay = overlayProcess({ env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/bin" }, electron: "/L/electron", exists: () => true, texts: { banner: "B", hint: "H", agent: "A" }, spawnImpl: (bin, args, options) => { spawned.push({ bin, args, options }); return child; } });
  overlay.hide();
  assert.equal(spawned.length, 0, "до первого показа процесса нет");
  overlay.show();
  overlay.point(3, 4);
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].args[0].replaceAll("\\", "/"), /claude-router\/computer-overlay\.mjs$/);
  assert.equal(spawned[0].options.stdio[3], "ipc", "канал Node: stdin Electron на Windows закрыт");
  assert.equal(spawned[0].options.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.deepEqual(JSON.parse(spawned[0].options.env.LIVER_COMPUTER_UI), { banner: "B", hint: "H", agent: "A" });
  const capture = overlay.hideForCapture();
  child.emit("message", { ack: written.at(-1).id });
  await capture;
  assert.deepEqual(written.map((m) => m.cmd), ["show", "point", "hide"]);
  let stops = 0;
  overlay.onStop(() => stops++);
  child.emit("message", { event: "stop" });
  assert.equal(stops, 1);
  assert.equal(overlay.visible(), false);
  assert.equal(overlay.failed(), false);
  overlay.close();
  assert.ok(child.killed);
  // Окно не поднялось (вышло до «ready») — дальше уведомление вместо плашки.
  const broken = Object.assign(new EventEmitter(), { connected: true, send() {}, disconnect() {}, kill() {} });
  const lost = overlayProcess({ env: {}, electron: "/L/electron", exists: () => true, texts: {}, spawnImpl: () => broken });
  lost.show();
  broken.emit("exit", 1);
  assert.equal(lost.failed(), true);
});

test("плашка: настоящий Electron программы запускает окно и отвечает", { skip: !(await import("../claude-router/pdf-render.mjs")).electronPrinter() ? "нет Electron" : process.platform === "linux" && !process.env.DISPLAY ? "нет графического сеанса" : false, timeout: 60_000 }, async () => {
  const { spawn } = await import("node:child_process");
  const { electronPrinter } = await import("../claude-router/pdf-render.mjs");
  const { ELECTRON_RUN_AS_NODE: _drop, ...env } = process.env;
  const child = spawn(electronPrinter(), [fileURLToPath(new URL("../claude-router/computer-overlay.mjs", import.meta.url))], { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...env, LIVER_COMPUTER_UI: JSON.stringify({ banner: "B", hint: "H", agent: "A" }) } });
  try {
    const seen = [];
    child.on("message", (m) => seen.push(m));
    const got = (test) => new Promise((done) => { const check = () => { const m = seen.find(test); if (m) done(m); else setTimeout(check, 50); }; check(); });
    await got((m) => m.ready);
    // Без show: на экране владельца ничего не появляется; hide с номером подтверждается.
    child.send({ cmd: "point", x: 1, y: 1 });
    child.send({ cmd: "hide", id: 7 });
    assert.equal((await got((m) => m.ack === 7)).ack, 7);
    const exited = new Promise((done) => child.once("exit", done));
    child.disconnect();
    await exited;
  } finally { child.kill(); }
});

// Курсор на снимке — по умолчанию,
// cursor: false — без него; одинаково для агентов Claude и Codex (общие определения).
test("снимок: курсор мыши по умолчанию виден на всех системах, cursor: false — без него", async () => {
  const { cursorArrowArgs } = await import("../claude-router/computer-linux.mjs");
  const schema = COMPUTER_TOOL_DEFS.find((t) => t.name === "computer_screenshot").inputSchema.properties.cursor;
  assert.equal(schema.type, "boolean");
  // Linux: import курсор не снимает — стрелка остриём в точке курсора, вне области — нет.
  const calls = [];
  const exec = async (bin, args) => { calls.push([bin, ...args]); return bin === "xdotool" && args[0] === "getmouselocation" ? "X=110\nY=220\n" : ""; };
  const linux = linuxDriver({ env: { DISPLAY: ":0" }, exec });
  await linux.call({ op: "screenshot", x: 100, y: 200, w: 300, h: 300, ow: 150, oh: 150, path: "/tmp/s.png" });
  const shot = calls.at(-1);
  assert.equal(shot[0], "import");
  assert.ok(shot.includes("polygon 10,20 10,37 14,33 17,40 20,39 17,32 22,32"), shot.join(" "));
  assert.ok(shot.indexOf("-draw") < shot.indexOf("-resize"), "стрелка — до уменьшения, в настоящих пикселях");
  await linux.call({ op: "screenshot", x: 100, y: 200, w: 300, h: 300, ow: 150, oh: 150, path: "/tmp/s.png", cursor: false });
  assert.ok(!calls.at(-1).includes("-draw"));
  assert.deepEqual(cursorArrowArgs(-1, 5, 100, 100), [], "курсор на другом мониторе");
  // macOS: screencapture -C.
  const macCalls = [];
  const info = { screens: [{ x: 0, y: 0, w: 1440, h: 900, primary: true }], cx: 1, cy: 1, ax: true, rec: true };
  const mac = macDriver({ exec: async (bin, args) => { macCalls.push([bin, ...args]); return bin === "osascript" && args.at(-1) === '"info"' ? JSON.stringify(info) : ""; } });
  await mac.call({ op: "screens" });
  await mac.call({ op: "screenshot", x: 0, y: 0, w: 10, h: 10, ow: 10, oh: 10, path: "/tmp/x.png" });
  assert.ok(macCalls.find((c) => c[0] === "screencapture").includes("-C"));
  macCalls.length = 0;
  await mac.call({ op: "screenshot", x: 0, y: 0, w: 10, h: 10, ow: 10, oh: 10, path: "/tmp/x.png", cursor: false });
  assert.ok(!macCalls.find((c) => c[0] === "screencapture").includes("-C"));
  // Общая часть: флаг доходит до драйвера.
  const ops = [];
  const computer = createComputer({ driver: { call: async (op) => { ops.push(op); if (op.op === "screens") return { screens: [{ x: 0, y: 0, w: 100, h: 100, primary: true }], cx: 1, cy: 1 }; if (op.op === "screenshot") { writeFileSync(op.path, "png"); return { ow: op.ow, oh: op.oh }; } return {}; }, close() {} }, wait: async () => {} });
  try {
    await computer.call("computer_screenshot", {});
    await computer.call("computer_screenshot", { cursor: false });
  } finally { computer.close(); }
  assert.deepEqual(ops.filter((o) => o.op === "screenshot").map((o) => o.cursor), [true, false]);
});

test("Windows: снимок с курсором и без — код компилируется и снимает", { skip: process.platform !== "win32" }, () => {
  const script = fileURLToPath(new URL("../claude-router/computer-win-native.ps1", import.meta.url)); // код на C# помощника
  const out = mkdtempSync(join(tmpdir(), "liver-cursor-"));
  try {
    const probe = [
      "$ErrorActionPreference = 'Stop'",
      `$text = [IO.File]::ReadAllText('${script.replaceAll("'", "''")}')`,
      "$start = $text.IndexOf(\"-TypeDefinition @'\") + 18; $end = $text.IndexOf(\"'@\", $start)",
      "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
      "Add-Type -Language CSharp -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition $text.Substring($start, $end - $start)",
      "$c = [LiverDesk]::Cursor(); $x = [Math]::Max(0, $c.X - 40); $y = [Math]::Max(0, $c.Y - 40)",
      `[void][LiverDesk]::Screenshot('${join(out, "with.png").replaceAll("'", "''")}', $x, $y, 80, 80, 80, 80, $true)`,
      `[void][LiverDesk]::Screenshot('${join(out, "without.png").replaceAll("'", "''")}', $x, $y, 80, 80, 80, 80, $false)`,
      // Курсор агента с мягкой тенью: на белом тень — светло-серая, а не чёрная кайма
      // (DrawIconEx теряет прозрачность).
      "$hx = 0; $hy = 0; $art = [LiverOverlay]::CursorArt('Agent', 1.0, [ref]$hx, [ref]$hy)",
      "$bg = New-Object Drawing.Bitmap $art.Width, $art.Height, ([Drawing.Imaging.PixelFormat]::Format24bppRgb); $g = [Drawing.Graphics]::FromImage($bg); $g.Clear([Drawing.Color]::White)",
      "[LiverDesk]::DrawCursorAt($g, $art.GetHicon(), 0, 0); $g.Dispose()",
      "$dark = 0; for ($i = 0; $i -lt $art.Width; $i++) { for ($j = 0; $j -lt $art.Height; $j++) { $a = $art.GetPixel($i, $j); $p = $bg.GetPixel($i, $j); if ($a.A -gt 0 -and $a.A -lt 80 -and $p.R -lt 120) { $dark++ } } }",
      "Write-Output $dark",
    ].join("; ");
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe], { windowsHide: true, encoding: "utf8", timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(out, "with.png")) && existsSync(join(out, "without.png")));
    assert.equal(r.stdout.trim().split(/\s+/).at(-1), "0", "полупрозрачная тень не стала тёмной");
  } finally { removeTestDir(out); }
});

// Windows (UIPI): пока в фокусе окно с правами администратора («Диспетчер задач»), Windows
// молча не пропускает мышь и клавиатуру агента — инструмент не отвечает «Клик (x, y)».
test("Windows UIPI: окно выше нашего уровня или закрытое для нас — ввод не дойдёт; ниже и равное — дойдёт", () => {
  const MEDIUM = 0x2000, HIGH = 0x3000, SYSTEM = 0x4000, LOW = 0x1000;
  assert.equal(inputBlocked(MEDIUM, { level: HIGH, denied: false }), true, "администратор над обычным");
  assert.equal(inputBlocked(MEDIUM, { level: SYSTEM, denied: false }), true);
  assert.equal(inputBlocked(MEDIUM, { level: -1, denied: true }), false, "только отказ в доступе (защита от читов, чужой пользователь) — не отказ заранее");
  assert.equal(inputBlocked(MEDIUM, { level: MEDIUM, denied: false }), false, "равный уровень");
  assert.equal(inputBlocked(MEDIUM, { level: LOW, denied: false }), false, "песочница браузера ниже");
  assert.equal(inputBlocked(HIGH, { level: HIGH, denied: false }), false, "агент сам запущен администратором");
  assert.equal(inputBlocked(MEDIUM, { level: -1, denied: false }), false, "уровень не узнать без отказа — не мешать");
  assert.equal(inputBlocked(MEDIUM, null), false, "фокуса нет");
  assert.equal(inputBlocked(-1, { level: HIGH, denied: false }), true, "свой уровень не узнали — считаем обычным");
  assert.equal(inputBlocked(-1, { level: MEDIUM, denied: false }), false);
});

test("Windows UIPI: текст агенту называет окно — на каждом языке, без переносов и с пределом длины", () => {
  for (const lang of ["ru", "en"]) {
    const t = translator(lang);
    const fg = { title: "Диспетчер задач", app: "Taskmgr", level: 0x3000 };
    const text = inputBlockedText(t, fg);
    assert.equal(text, t("computer.input.blocked", { window: "«Диспетчер задач» (Taskmgr)" }), lang);
    assert.doesNotMatch(text, /\{window\}/);
    assert.equal(inputBlockedText(t, { title: "", app: "", level: 0x3000 }), t("computer.input.blocked_unnamed"), `${lang}: без имени`);
    // Только отказ в доступе (уровень не узнать) — без утверждения «администратор»: так бывает и у чужого пользователя, защиты от читов.
    assert.equal(inputBlockedText(t, { title: "Игра", app: "game", level: -1, denied: true }), t("computer.input.closed", { window: "«Игра» (game)" }), lang);
    assert.equal(inputBlockedText(t, { title: "", app: "", level: -1, denied: true }), t("computer.input.closed_unnamed"), lang);
    assert.notEqual(t("computer.input.closed", { window: "x" }), t("computer.input.blocked", { window: "x" }), lang);
    assert.notEqual(t("computer.input.missed", { x: 1, y: 2 }), "computer.input.missed", `${lang}: перевод есть`);
  }
  assert.equal(windowLabel({ title: "", app: "mmc" }), "mmc");
  assert.equal(windowLabel({ title: "a\nb\tc", app: "" }), "«a b c»");
  assert.equal(windowLabel({ title: "x".repeat(500), app: "" }).length, 80 + 2);
  assert.equal(windowLabel(null), null);
});

function withWinFake(env, fn) {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const log = join(dir, "ops.log");
  const driver = processDriver([process.execPath, FAKE], { env: { ...process.env, FAKE_COMPUTER_LOG: log, ...env }, foreground: true });
  const warnings = [];
  const computer = createComputer({ driver, env: { ...process.env, AGENT_CONSOLE_LANG: "en" }, dir: join(dir, "shots"), wait: async () => {}, warn: (w) => warnings.push(w) });
  const ops = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return fn({ computer, ops, warnings, t: translator("en") }).finally(() => { computer.close(); removeTestDir(dir); });
}

const ELEVATED = JSON.stringify({ self: 0x2000, fg: { title: "Диспетчер задач", app: "Taskmgr", pid: 4242, level: 0x3000, denied: false } });

test("Windows UIPI: в фокусе окно администратора — клик, печать, клавиша, серия и удержание не шлют ввод и говорят почему", () => withWinFake({ FAKE_COMPUTER_FOREGROUND: ELEVATED }, async ({ computer, ops, t }) => {
  await computer.call("computer_screenshot", {});
  const blocked = inputBlockedText(t, JSON.parse(ELEVATED).fg);
  assert.match(blocked, /«Диспетчер задач» \(Taskmgr\)/);
  const is = (e) => e.message === blocked && !e.stopped;
  await assert.rejects(computer.call("computer_click", { x: 10, y: 10 }), is);
  await assert.rejects(computer.call("computer_move", { x: 10, y: 10 }), is);
  await assert.rejects(computer.call("computer_drag", { x: 10, y: 10, to_x: 20, to_y: 20 }), is);
  await assert.rejects(computer.call("computer_scroll", { x: 10, y: 10, amount: 3 }), is);
  await assert.rejects(computer.call("computer_type", { text: "привет" }), is);
  await assert.rejects(computer.call("computer_key", { keys: "ctrl+s" }), is);
  await assert.rejects(computer.call("computer_move_by", { dx: 5, dy: 0 }), is);
  await assert.rejects(computer.call("computer_hold", { keys: "w" }), is);
  await assert.rejects(computer.call("computer_sequence", { actions: [{ action: "key", keys: "w" }] }), is);
  const sent = ops().map((o) => o.op);
  for (const op of ["click", "move", "drag", "scroll", "type", "keys", "moveBy", "down"]) assert.ok(!sent.includes(op), `${op} не отправлен`);
  assert.equal(sent.filter((o) => o === "foreground").length, 9, "проверка перед каждым инструментом ввода");
  // Отпустить и закончить — всегда, без проверки; серия только из отпусканий — тоже.
  await computer.call("computer_release", { screenshot: false });
  await computer.call("computer_sequence", { actions: [{ action: "key_up", keys: "w" }, { action: "mouse_up" }], screenshot: false });
  // Неверные аргументы — своя ошибка, а не «заблокировано», и без лишнего вопроса помощнику.
  await assert.rejects(computer.call("computer_type", { text: "" }), /text: пусто/);
  await assert.rejects(computer.call("computer_key", { keys: "ctrl+esc" }), /Ctrl\+Esc/);
  await computer.call("computer_done", {});
  assert.equal(ops().filter((o) => o.op === "foreground").length, 9);
}));

test("Windows UIPI: процесс окна не открыть — ввод идёт (игры с защитой от читов), курсор не встал — понятный текст; обычное окно — ввод идёт", async () => {
  const denied = JSON.stringify({ self: 0x2000, fg: { title: "Game", app: "game", pid: 9, level: -1, denied: true } });
  await withWinFake({ FAKE_COMPUTER_FOREGROUND: denied }, async ({ computer, ops }) => {
    await computer.call("computer_screenshot", {});
    await computer.call("computer_key", { keys: "w", screenshot: false });
    await computer.call("computer_type", { text: "gg", screenshot: false });
    await computer.call("computer_click", { x: 10, y: 10, screenshot: false });
    await computer.call("computer_move_by", { dx: 50, dy: 0, screenshot: false });
    const sent = ops().map((o) => o.op);
    for (const op of ["keys", "type", "click", "moveBy"]) assert.ok(sent.includes(op), `${op} отправлен`);
  });
  // Тот же закрытый процесс, а курсор не встал: отказ называет окно, осторожно, без «администратора».
  await withWinFake({ FAKE_COMPUTER_FOREGROUND: denied, FAKE_COMPUTER_PLACED: "1,1" }, async ({ computer, t }) => {
    await computer.call("computer_screenshot", {});
    await assert.rejects(computer.call("computer_click", { x: 700, y: 300 }), (e) => e.message === t("computer.input.closed", { window: "«Game» (game)" }));
  });
  const normal = JSON.stringify({ self: 0x2000, fg: { title: "Документ — Word", app: "WINWORD", pid: 7, level: 0x2000, denied: false } });
  await withWinFake({ FAKE_COMPUTER_FOREGROUND: normal }, async ({ computer, ops }) => {
    await computer.call("computer_screenshot", {});
    const r = await computer.call("computer_click", { x: 10, y: 10, screenshot: false });
    assert.match(r.text, /\(10, 10\)/);
    await computer.call("computer_type", { text: "ok", screenshot: false });
    assert.deepEqual(ops().map((o) => o.op).filter((o) => ["foreground", "click", "type"].includes(o)), ["foreground", "click", "foreground", "type"]);
    assert.equal(ops().find((o) => o.op === "click").tolerance, PLACE_TOLERANCE_PX, "допуск сверки курсора — помощнику, сверка до нажатия");
  });
});

test("Windows UIPI: курсор не встал в точку или Windows отказала — не «Клик», а причина; окно администратора — его имя", async () => {
  // Помощник бросает действие до нажатия (NOPLACE), если курсор дальше допуска из команды.
  const missed = (t) => (e) => e.message === t("computer.input.missed", { x: 700, y: 300 });
  await withWinFake({ FAKE_COMPUTER_PLACED: "1,1" }, async ({ computer, t }) => {
    await computer.call("computer_screenshot", {});
    await assert.rejects(computer.call("computer_click", { x: 700, y: 300 }), missed(t));
    await assert.rejects(computer.call("computer_move", { x: 700, y: 300 }), missed(t));
    await assert.rejects(computer.call("computer_drag", { x: 700, y: 300, to_x: 10, to_y: 10 }), missed(t));
    await assert.rejects(computer.call("computer_scroll", { x: 700, y: 300, amount: 2 }), missed(t));
  });
  await withWinFake({ FAKE_COMPUTER_NOPLACE_ON: "click" }, async ({ computer, t }) => {
    await computer.call("computer_screenshot", {});
    await assert.rejects(computer.call("computer_click", { x: 700, y: 300 }), missed(t));
  });
  // Окно администратора появилось между проверкой и кликом: отказ объясняется им.
  // Первая проверка — фокуса нет, вторая (после NOPLACE) — окно администратора.
  let n = 0;
  const fgThen = JSON.parse(ELEVATED);
  const t = translator("en");
  const own = createComputer({
    driver: { reportsForeground: true, async call(op) {
      if (op.op === "foreground") return n++ ? fgThen : { self: 0x2000, fg: null };
      if (op.op === "screens") return { screens: [{ x: 0, y: 0, w: 1000, h: 500, primary: true }], cx: 0, cy: 0 };
      if (op.op === "screenshot") { writeFileSync(op.path, "png"); return { ow: op.ow, oh: op.oh }; }
      if (op.op === "click") throw Object.assign(new Error("NOPLACE"), { noPlace: true });
      return {};
    }, close() {} },
    env: { ...process.env, AGENT_CONSOLE_LANG: "en" }, wait: async () => {},
  });
  try {
    await own.call("computer_screenshot", {});
    await assert.rejects(own.call("computer_click", { x: 500, y: 250 }), (e) => e.message === inputBlockedText(t, fgThen.fg));
    assert.equal(n, 2);
  } finally { own.close(); }
});

test("Windows UIPI: проверка не ответила — ввод идёт, сбой в журнале; драйвер без проверки (Linux, Mac) — её не спрашивают", async () => {
  await withWinFake({ FAKE_COMPUTER_FAIL_ON: "foreground" }, async ({ computer, ops, warnings }) => {
    await computer.call("computer_screenshot", {});
    await computer.call("computer_key", { keys: "enter", screenshot: false });
    assert.ok(ops().some((o) => o.op === "keys"));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /драйвер не смог/);
  });
  await withFake({}, async ({ computer, ops }) => {
    await computer.call("computer_screenshot", {});
    await computer.call("computer_key", { keys: "enter", screenshot: false });
    assert.ok(!ops().some((o) => o.op === "foreground"));
  });
});

test("Windows: помощник даёт факты UIPI — уровни целостности компилируются и читаются, проверка ничего не нажимает", { skip: process.platform !== "win32" }, () => {
  const script = fileURLToPath(new URL("../claude-router/computer-win.ps1", import.meta.url));
  const focus = fileURLToPath(new URL("../claude-router/computer-win-focus.ps1", import.meta.url));
  const probe = [
    "$ErrorActionPreference = 'Stop'",
    `. '${focus.replaceAll("'", "''")}'`,
    // Только уровни и флаги: заголовок окна этой машины в вывод теста не идёт. Ничего не переключает.
    "$f = [LiverFocus]::Foreground(); $lvl = 'none'; if ($f) { $lvl = \"$($f.Level) $($f.Denied) $($f.Id -match '^\\d+$')\" }",
    "$none = $null -eq [LiverFocus]::WindowById('0') -and $null -eq [LiverFocus]::WindowById('x')",
    "Write-Output \"$([LiverFocus]::SelfLevel()) $none $lvl\"",
  ].join("; ");
  const r = spawnSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", probe], { env: windowsPowerShellEnv(process.env), windowsHide: true, encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  const [self, none] = r.stdout.trim().split(" ");
  assert.ok(Number(self) >= 0x1000, `свой уровень прочитан: ${r.stdout}`);
  assert.equal(none, "True", "неверный номер окна — null, а не чужое окно");
  // Помощник — C# (computer-win-native.ps1) и разбор команд (computer-win.ps1), в порядке подключения.
  const ps = [fileURLToPath(new URL("../claude-router/computer-win-native.ps1", import.meta.url)), script].map((file) => readFileSync(file, "utf8")).join("\n");
  const fs = readFileSync(focus, "utf8");
  assert.match(ps, /\. \(Join-Path \$PSScriptRoot 'computer-win-focus\.ps1'\)/, "помощник подключает свой модуль фокуса");
  // Команды foreground и target не включают перехват ввода (не в списке Assert-Free) и не нажимают; raise — после Ctrl+Esc нельзя.
  const free = ps.match(/@\('screenshot'[^)]*\)/)[0];
  assert.doesNotMatch(free, /foreground|target/);
  assert.match(free, /'raise'/);
  assert.match(ps, /\{ @\('foreground', 'target', 'raise'\) -contains \$_ \} \{ return Invoke-FocusOp \$cmd \}/);
  const ops = fs.slice(fs.indexOf("function Invoke-FocusOp"));
  const line = (op) => ops.slice(ops.indexOf(`    '${op}' {`), ops.indexOf("\n    '", ops.indexOf(`    '${op}' {`) + 5));
  for (const op of ["foreground", "target"]) assert.doesNotMatch(line(op), /Send|Put|Place|Keys|Click|Raise/, op);
  assert.match(line("raise"), /\[LiverFocus\]::Raise\(/);
  // Модуль фокуса ввода не шлёт вовсе: ни SendInput, ни сообщений окнам, ни AttachThreadInput.
  const code = fs.split("\n").filter((l) => !/^\s*(#|\/\/)/.test(l)).join("\n");
  assert.doesNotMatch(code, /SendInput|SendMessage|PostMessage|AttachThreadInput|keybd_event|SystemParametersInfo|AllowSetForegroundWindow/);
  const raise = fs.slice(fs.indexOf("public static bool Raise("), fs.indexOf("\n  }", fs.indexOf("public static bool Raise(")));
  assert.match(raise, /SetForegroundWindow\(h\)[\s\S]*SwitchToThisWindow\(h, true\)/, "сначала SetForegroundWindow, потом SwitchToThisWindow");
  // Страховка помощника: окно сменилось между target и raise — выше нашего, закрытое, своё или зависшее не трогать.
  assert.match(raise, /IsHungAppWindow\(h\)[\s\S]*if \(w\.Own \|\| w\.Denied \|\| w\.Level < 0 \|\| w\.Level > own\) return false;[\s\S]*SetForegroundWindow/);
  assert.match(raise, /ShowWindowAsync\(h, SW_RESTORE\)/, "свёрнутое — без ожидания зависшей программы");
  assert.doesNotMatch(code, /[^c]\bShowWindow\(/);
  // Ответ — те поля, что читает computer.mjs (inputBlocked, focusPlan, windowLabel).
  const facts = fs.slice(fs.indexOf("function ConvertTo-FocusFacts"), fs.indexOf("function Invoke-FocusOp"));
  for (const key of ["id =", "title =", "app =", "level =", "denied =", "own ="]) assert.ok(facts.includes(key), key);
  for (const key of ["self =", "fg =", "target =", "moved ="]) assert.ok(ops.includes(key), key);
  // Курсор ставится только через Put/Place: отказ Windows не остаётся молчаливым, а курсор
  // дальше допуска из команды (tolerance) — NOPLACE до нажатия кнопки.
  assert.equal(ps.match(/SetCursorPos\(/g).length, 2, "объявление и Put");
  const place = ps.slice(ps.indexOf("static void Place("), ps.indexOf("public static void Move("));
  assert.match(place, /Math\.Abs\(at\.X - x\) > Tolerance[\s\S]*NOPLACE/);
  assert.match(ps, /\[LiverDesk\]::Tolerance = \$\(if \(\$null -ne \$cmd\.tolerance\)/);
  for (const fn of ["public static void Click(", "public static void Scroll(", "public static void Drag(", "public static void DragPath("]) {
    const b = ps.slice(ps.indexOf(fn), ps.indexOf(fn) + 400);
    assert.ok(b.indexOf("Place(x, y)") >= 0 && (b.indexOf("Send(") < 0 || b.indexOf("Place(x, y)") < b.indexOf("Send(")), `${fn}: курсор сверен до нажатия`);
  }
  assert.match(ps, /@\('STOPPED', 'NOPLACE'\) -contains \$inner\.Message/);
});

// Windows (UIPI): окно администратора лишь в фокусе (владелец кликнул в «Диспетчер задач» и
// ушёл) — не отказ: агент выводит вперёд окно, куда идёт ввод.
test("Windows UIPI: focusPlan — вывести вперёд только окно не выше нашего уровня, не помощника и не то, что в фокусе", () => {
  const MEDIUM = 0x2000, HIGH = 0x3000, LOW = 0x1000;
  const admin = { id: "100", level: HIGH, denied: false };
  const word = { id: "200", level: MEDIUM, denied: false, own: false };
  assert.equal(focusPlan(MEDIUM, null, null), "go", "фокуса нет");
  assert.equal(focusPlan(MEDIUM, word, null), "go", "обычное окно в фокусе — ввод дойдёт и так");
  assert.equal(focusPlan(MEDIUM, { level: -1, denied: true }, null), "go", "закрытый процесс (игры) — как раньше");
  assert.equal(focusPlan(MEDIUM, admin, word), "raise");
  assert.equal(focusPlan(MEDIUM, admin, { ...word, level: LOW }), "raise", "песочница браузера ниже нас");
  assert.equal(focusPlan(-1, admin, word), "raise", "свой уровень не узнали — считаем обычным");
  assert.equal(focusPlan(MEDIUM, admin, null), "refuse", "окно для ввода не известно");
  assert.equal(focusPlan(MEDIUM, admin, { ...admin }), "refuse", "под точкой то же окно администратора");
  assert.equal(focusPlan(MEDIUM, admin, { id: "300", level: HIGH, denied: false }), "refuse", "другое окно администратора");
  assert.equal(focusPlan(MEDIUM, admin, { id: "300", level: -1, denied: true }), "refuse", "уровень не узнать — может быть администратор, не трогать");
  assert.equal(focusPlan(MEDIUM, admin, { id: "300", level: -1, denied: false }), "refuse");
  assert.equal(focusPlan(MEDIUM, admin, { ...word, own: true }), "refuse", "окно самого помощника (плашка)");
  assert.equal(focusPlan(MEDIUM, admin, { ...word, id: "" }), "refuse", "без номера окна");
  assert.equal(focusPlan(HIGH, { id: "1", level: 0x4000 }, { id: "2", level: HIGH }), "raise", "агент администратором, в фокусе системное окно");
  // Фокус правда перешёл — только на то самое окно и только если ввод к нему дойдёт.
  assert.equal(focusMoved(MEDIUM, word, word), true);
  assert.equal(focusMoved(MEDIUM, { ...word }, { id: 200 }), true, "номер — строкой или числом");
  assert.equal(focusMoved(MEDIUM, admin, word), false, "фокус остался у окна администратора");
  assert.equal(focusMoved(MEDIUM, { id: "999", level: MEDIUM }, word), false, "фокус ушёл в другое окно");
  assert.equal(focusMoved(MEDIUM, { id: "200", level: HIGH }, word), false, "номер совпал, а уровень выше (окно заменили)");
  assert.equal(focusMoved(MEDIUM, null, word), false);
  assert.equal(focusMoved(MEDIUM, { id: "555", owner: "200", level: MEDIUM }, word), true, "фокус у диалога этого окна");
  assert.equal(focusMoved(MEDIUM, { id: "555", owner: "999", level: MEDIUM }, word), false, "диалог чужого окна");
  assert.equal(focusMoved(MEDIUM, word, null), false);
  for (const lang of ["ru", "en"]) {
    const t = translator(lang);
    const text = raiseFailedText(t, { title: "Диспетчер задач", app: "Taskmgr" }, { title: "Документ", app: "WINWORD" });
    assert.equal(text, t("computer.input.raise_failed", { window: "«Диспетчер задач» (Taskmgr)", target: "«Документ» (WINWORD)" }), lang);
    assert.doesNotMatch(raiseFailedText(t, {}, {}), /\{window\}|\{target\}|\?/, `${lang}: без имён — словами`);
    assert.match(inputBlockedText(t, { title: "x", app: "y", level: 0x3000 }), /computer_screenshot/, `${lang}: подсказка — назвать окно`);
  }
});

/** Драйвер Windows в памяти: в фокусе окно администратора, пока raise не переключит. */
function focusDriver({ target = { id: "200", title: "Документ", app: "WINWORD", level: 0x2000, denied: false, own: false }, moves = true, after = null } = {}) {
  const admin = { id: "100", title: "Диспетчер задач", app: "Taskmgr", pid: 4242, level: 0x3000, denied: false };
  const ops = [];
  let fg = admin;
  const driver = { reportsForeground: true, async call(op) {
    ops.push(op);
    if (op.op === "screens") return { screens: [{ x: 0, y: 0, w: 1000, h: 500, primary: true }], cx: 0, cy: 0 };
    if (op.op === "screenshot") { writeFileSync(op.path, "png"); return { ow: op.ow, oh: op.oh }; }
    if (op.op === "windows") return { windows: [{ id: "200", title: "Документ", app: "WINWORD", x: 0, y: 0, w: 800, h: 400 }] };
    if (op.op === "foreground") return { self: 0x2000, fg };
    if (op.op === "target") return { self: 0x2000, target: typeof target === "function" ? target(op) : target };
    if (op.op === "raise") { if (moves) fg = after ?? { ...(typeof target === "function" ? target({ window: op.window }) : target), pid: 7 }; return { moved: moves }; }
    return {};
  }, close() {} };
  return { driver, ops, admin, setFg: (w) => { fg = w; } };
}
const focusComputer = (driver, warn = () => {}) => createComputer({ driver, env: { ...process.env, AGENT_CONSOLE_LANG: "en" }, wait: async () => {}, warn });

test("Windows UIPI: окно администратора в фокусе — клик выводит вперёд окно под точкой, проверяет фокус и только потом кликает", async () => {
  const { driver, ops } = focusDriver();
  const computer = focusComputer(driver);
  try {
    await computer.call("computer_screenshot", {});
    const r = await computer.call("computer_click", { x: 500, y: 250, screenshot: false });
    assert.match(r.text, /\(500, 250\)/);
    const seen = ops.map((o) => o.op).filter((o) => ["foreground", "target", "raise", "click"].includes(o));
    assert.deepEqual(seen, ["foreground", "target", "raise", "foreground", "click"], "фокус проверен заново до клика");
    const target = ops.find((o) => o.op === "target");
    const click = ops.find((o) => o.op === "click");
    assert.deepEqual([target.x, target.y], [click.x, click.y], "окно — под той же точкой, куда клик");
    assert.equal(ops.find((o) => o.op === "raise").window, "200");
    // Окно запомнилось: следующая клавиша, если фокус снова у администратора, выведет его же.
  } finally { computer.close(); }
});

test("Windows UIPI: клавиши без окна — честный отказ с подсказкой; названное окно (снимок window) — выводится вперёд", async () => {
  const t = translator("en");
  {
    const { driver, ops, admin } = focusDriver();
    const computer = focusComputer(driver);
    try {
      await computer.call("computer_screenshot", {});
      await assert.rejects(computer.call("computer_key", { keys: "ctrl+s" }), (e) => e.message === inputBlockedText(t, admin));
      await assert.rejects(computer.call("computer_type", { text: "hi" }), (e) => e.message === inputBlockedText(t, admin));
      const sent = ops.map((o) => o.op);
      for (const op of ["target", "raise", "keys", "type"]) assert.ok(!sent.includes(op), `${op} не отправлен: окна агент не называл`);
    } finally { computer.close(); }
  }
  {
    const { driver, ops } = focusDriver();
    const computer = focusComputer(driver);
    try {
      await computer.call("computer_windows", {});
      await computer.call("computer_screenshot", { window: 1 });
      await computer.call("computer_type", { text: "привет", screenshot: false });
      const seen = ops.map((o) => o.op).filter((o) => ["foreground", "target", "raise", "type"].includes(o));
      assert.deepEqual(seen, ["foreground", "target", "raise", "foreground", "type"]);
      assert.equal(ops.find((o) => o.op === "target").window, "200", "окно — по номеру, свежими фактами");
    } finally { computer.close(); }
  }
});

test("Windows UIPI: последнее окно, куда шёл ввод, выводится вперёд для клавиш, удержания клавиш и серии клавиш", async () => {
  const { driver, ops, admin, setFg } = focusDriver();
  const word = { id: "200", title: "Документ", app: "WINWORD", pid: 7, level: 0x2000, denied: false, own: false };
  const computer = focusComputer(driver);
  try {
    await computer.call("computer_screenshot", {});
    setFg(word);
    await computer.call("computer_key", { keys: "enter", screenshot: false }); // ввод прошёл в «Документ» — запомнен
    for (const [tool, args] of [["computer_key", { keys: "ctrl+s" }], ["computer_hold", { keys: "w", duration_ms: 1 }], ["computer_sequence", { actions: [{ action: "key", keys: "w" }] }]]) {
      setFg(admin);
      ops.length = 0;
      await computer.call(tool, { ...args, screenshot: false });
      assert.deepEqual(ops.filter((o) => o.op === "target").map((o) => o.window), ["200"], tool);
      assert.equal(ops.filter((o) => o.op === "raise").length, 1, tool);
    }
  } finally { computer.close(); }
});

test("Windows UIPI: окно не вышло вперёд или под точкой само окно администратора — ничего не отправлено, честный отказ", async () => {
  const t = translator("en");
  const sentInput = (ops) => ops.map((o) => o.op).filter((o) => ["click", "keys", "type", "move", "down"].includes(o));
  // Windows не дала переключить (владелец трогал мышь недавно).
  {
    const { driver, ops, admin } = focusDriver({ moves: false });
    const computer = focusComputer(driver);
    try {
      await computer.call("computer_screenshot", {});
      await assert.rejects(computer.call("computer_click", { x: 10, y: 10 }), (e) => e.message === raiseFailedText(t, admin, { title: "Документ", app: "WINWORD" }));
      assert.deepEqual(sentInput(ops), []);
      assert.equal(ops.filter((o) => o.op === "foreground").length, 1, "raise ответил «нет» — заново не спрашивать");
    } finally { computer.close(); }
  }
  // Помощник ответил «вышло», а в фокусе другое окно — проверка foreground не пропускает.
  {
    const { driver, ops, admin } = focusDriver({ after: { id: "999", title: "Другое", app: "x", level: 0x3000 } });
    const computer = focusComputer(driver);
    try {
      await computer.call("computer_screenshot", {});
      await assert.rejects(computer.call("computer_click", { x: 10, y: 10 }), (e) => e.message === raiseFailedText(t, admin, { title: "Документ", app: "WINWORD" }));
      assert.deepEqual(sentInput(ops), []);
    } finally { computer.close(); }
  }
  // Под точкой — само окно администратора, другое окно администратора, закрытое или окно помощника: не переключать.
  for (const target of [{ id: "100", level: 0x3000 }, { id: "300", level: 0x3000 }, { id: "300", level: -1, denied: true }, { id: "300", level: 0x2000, own: true }, null]) {
    const { driver, ops, admin } = focusDriver({ target });
    const computer = focusComputer(driver);
    try {
      await computer.call("computer_screenshot", {});
      await assert.rejects(computer.call("computer_click", { x: 10, y: 10 }), (e) => e.message === inputBlockedText(t, admin), JSON.stringify(target));
      assert.ok(!ops.some((o) => o.op === "raise"), `${JSON.stringify(target)}: raise не отправлен`);
      assert.deepEqual(sentInput(ops), []);
    } finally { computer.close(); }
  }
  // Помощник не смог узнать окно или вывести его — в журнал, агенту честный отказ.
  {
    const warnings = [];
    const { driver, admin } = focusDriver();
    const call = driver.call.bind(driver);
    driver.call = async (op) => { if (op.op === "target") throw new Error("сбой"); return call(op); };
    const computer = focusComputer(driver, (w) => warnings.push(w));
    try {
      await computer.call("computer_screenshot", {});
      await assert.rejects(computer.call("computer_click", { x: 10, y: 10 }), (e) => e.message === inputBlockedText(t, admin));
      assert.match(warnings.join("\n"), /окно для ввода не узнать: сбой/);
    } finally { computer.close(); }
  }
  // Владелец забрал управление во время переключения — остановка, а не отказ UIPI.
  {
    const { driver } = focusDriver();
    const call = driver.call.bind(driver);
    driver.call = async (op) => { if (op.op === "raise") throw Object.assign(new Error("STOPPED"), { stopped: true }); return call(op); };
    const computer = focusComputer(driver);
    try {
      await computer.call("computer_screenshot", {});
      await assert.rejects(computer.call("computer_click", { x: 10, y: 10 }), (e) => e.stopped === true);
    } finally { computer.close(); }
  }
});

// Настоящее переключение фокуса (computer-win-focus.ps1, LiverFocus.Raise). Показывает окно и
// забирает фокус — поэтому только с LIVER_REAL_DESKTOP_TESTS=1, при владельце за компьютером, не в CI.
// С LIVER_REAL_DESKTOP_ELEVATED=1 тест ждёт 15 с, пока владелец кликнет в «Диспетчер задач»
// (или другое окно «от имени администратора»), и проверяет, что фокус от него уходит.
const FOCUS_MODULE = fileURLToPath(new URL("../claude-router/computer-win-focus.ps1", import.meta.url));
// Окно-мишень своего уровня: первый Show съедает скрытие из запуска без окна консоли.
const FOCUS_FORM_PS = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
  "$form = New-Object System.Windows.Forms.Form",
  "$form.Text = 'Liver focus test'; $form.StartPosition = 'Manual'; $form.Location = New-Object System.Drawing.Point(200, 200); $form.Size = New-Object System.Drawing.Size(420, 300)",
  "$form.Show(); $form.Hide(); $form.Show()",
  "[Console]::Out.WriteLine(\"$($form.Handle.ToInt64()) $($form.Left + 210) $($form.Top + 150)\"); [Console]::Out.Flush()",
  "$deadline = [DateTime]::UtcNow.AddSeconds(90)",
  "while ([DateTime]::UtcNow -lt $deadline -and $form.Visible) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 50 }",
  "$form.Close()",
].join("\n");
// Другой процесс (как помощник) находит окно под точкой и выводит его вперёд; печатает только номера и уровни.
const focusRaisePs = (x, y) => [
  "$ErrorActionPreference = 'Stop'",
  `. '${FOCUS_MODULE.replaceAll("'", "''")}'`,
  "$before = [LiverFocus]::Foreground(); $self = [LiverFocus]::SelfLevel()",
  `$t = [LiverFocus]::WindowAt(${Number(x)}, ${Number(y)})`,
  "$moved = [LiverFocus]::Raise($t.Id)",
  "$after = [LiverFocus]::Foreground()",
  "Write-Output \"$self $($before.Level) $($t.Id) $($t.Level) $moved $($after.Id) $($after.Level)\"",
].join("\n");

test("Windows: скрипты настоящей проверки фокуса разбираются PowerShell 5.1 (не запуская)", { skip: process.platform !== "win32" }, () => {
  for (const [name, text] of [["form", FOCUS_FORM_PS], ["raise", focusRaisePs(1, 2)]]) {
    const probe = `$e = $null; $t = $null; [void][System.Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text, "utf8").toString("base64")}')), [ref]$t, [ref]$e); Write-Output $e.Count`;
    const r = spawnSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", probe], { env: windowsPowerShellEnv(process.env), windowsHide: true, encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "0", name);
  }
});

test("Windows, настоящий рабочий стол: окно своего уровня выводится вперёд из другого процесса (и из-под окна администратора)", { skip: (process.platform !== "win32" || process.env.LIVER_REAL_DESKTOP_TESTS !== "1") && "только с LIVER_REAL_DESKTOP_TESTS=1 на Windows, при владельце: показывает окно и забирает фокус" }, async () => {
  const ps = windowsProgram("powershell.exe");
  const form = spawn(ps, ["-NoProfile", "-NonInteractive", "-Command", FOCUS_FORM_PS], { env: windowsPowerShellEnv(process.env), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const first = await new Promise((resolve, reject) => {
      let out = "";
      form.stdout.on("data", (d) => { out += d; if (out.includes("\n")) resolve(out.trim()); });
      form.on("exit", (code) => reject(new Error(`окно-мишень вышло: ${code}`)));
      setTimeout(() => reject(new Error("окно-мишень не ответило")), 60_000).unref();
    });
    const [hwnd, cx, cy] = first.split(" ");
    const elevated = process.env.LIVER_REAL_DESKTOP_ELEVATED === "1";
    if (elevated) {
      process.stderr.write("Кликни в «Диспетчер задач» (окно администратора) и не трогай мышь и клавиатуру 15 с.\n");
      await new Promise((r) => setTimeout(r, 15_000));
    }
    const r = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", focusRaisePs(cx, cy)], { env: windowsPowerShellEnv(process.env), windowsHide: true, encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    const [self, beforeLevel, targetId, targetLevel, moved, afterId, afterLevel] = r.stdout.trim().split(" ");
    if (elevated) assert.ok(Number(beforeLevel) > Number(self), `в фокусе было окно выше нашего уровня: ${r.stdout}`);
    assert.equal(targetId, hwnd, "окно под точкой — мишень");
    assert.ok(Number(targetLevel) <= Number(self), "мишень не выше нашего уровня");
    assert.equal(moved, "True", r.stdout);
    assert.equal(afterId, hwnd, "фокус правда перешёл");
    assert.ok(Number(afterLevel) <= Number(self));
  } finally { form.kill(); }
});

test("Windows UIPI: окно под точкой прошедшего клика запоминается для клавиш; computer_done забывает; кнопка без точки — окно под курсором", async () => {
  const chrome = { id: "300", title: "Почта", app: "chrome", level: 0x2000, denied: false, own: false };
  const word = { id: "200", title: "Документ", app: "WINWORD", pid: 7, level: 0x2000, denied: false, own: false };
  const { driver, ops, admin, setFg } = focusDriver({ target: (op) => (op.window ? { "200": word, "300": chrome }[op.window] ?? null : op.x !== undefined ? chrome : null) });
  const computer = focusComputer(driver);
  try {
    await computer.call("computer_screenshot", {});
    setFg(word);
    await computer.call("computer_click", { x: 10, y: 10, screenshot: false }); // клик в «Почту», фокус ещё у «Документа»
    setFg(admin);
    ops.length = 0;
    await computer.call("computer_key", { keys: "ctrl+v", screenshot: false });
    assert.deepEqual(ops.filter((o) => o.op === "raise").map((o) => o.window), ["300"], "вперёд — окно, куда кликнули, а не бывшее в фокусе");
    // Кнопка и сдвиг без точки — окно под курсором (место курсора читается только при окне администратора).
    for (const [tool, args] of [["computer_hold", { button: "left", duration_ms: 1 }], ["computer_move_by", { dx: 3, dy: 0 }], ["computer_sequence", { actions: [{ action: "click" }] }]]) {
      setFg(admin);
      ops.length = 0;
      await computer.call(tool, { ...args, screenshot: false });
      const target = ops.find((o) => o.op === "target");
      assert.ok(Number.isFinite(target?.x) && target.window === undefined, `${tool}: окно под курсором`);
    }
    setFg(word);
    ops.length = 0;
    await computer.call("computer_move_by", { dx: 3, dy: 0, screenshot: false });
    assert.ok(!ops.some((o) => o.op === "screens" || o.op === "target"), "фокус обычный — сдвиг без лишних вопросов");
    await computer.call("computer_done", {});
    setFg(admin);
    ops.length = 0;
    await assert.rejects(computer.call("computer_key", { keys: "enter" }), (e) => e.message === inputBlockedText(translator("en"), admin));
    assert.ok(!ops.some((o) => o.op === "target" || o.op === "raise"), "после computer_done окно забыто");
  } finally { computer.close(); }
});

test("Windows UIPI: в фокусе обычное окно, под точкой — окно администратора: мышь не шлётся, ответ говорит об этом", async () => {
  const word = { id: "200", title: "Документ", app: "WINWORD", pid: 7, level: 0x2000, denied: false, own: false };
  // Окно администратора — правая половина экрана; курсор — там же.
  const { driver, ops, admin, setFg } = focusDriver({ target: (op) => (op.x >= 500 ? admin : word) });
  const call = driver.call;
  driver.call = async (op) => ({ ...await call(op), ...(op.op === "screens" ? { cx: 700, cy: 10 } : {}) });
  setFg(word);
  const computer = focusComputer(driver);
  const t = translator("en");
  const refused = (e) => e.message === pointBlockedText(t, admin) && /«Диспетчер задач» \(Taskmgr\)/.test(e.message);
  try {
    await computer.call("computer_screenshot", {});
    ops.length = 0;
    for (const [tool, args] of [
      ["computer_click", { x: 700, y: 10 }], ["computer_scroll", { x: 700, y: 10, amount: 3 }], ["computer_drag", { x: 700, y: 10, to_x: 10, to_y: 10 }],
      ["computer_drag", { x: 10, y: 10, to_x: 700, to_y: 10 }], ["computer_hold", { button: "left" }], ["computer_hold", { button: "left", duration_ms: 1 }], ["computer_sequence", { actions: [{ action: "click" }] }],
    ]) await assert.rejects(computer.call(tool, args), refused, `${tool} ${JSON.stringify(args)}`);
    for (const op of ["click", "scroll", "drag", "down", "raise"]) assert.ok(!ops.some((o) => o.op === op), `${op} не отправлен`);
    setFg(admin);
    await assert.rejects(computer.call("computer_drag", { x: 10, y: 10, to_x: 700, to_y: 10 }), refused, "и когда в фокусе окно администратора");
    assert.ok(!ops.some((o) => o.op === "raise" || o.op === "drag"));
    setFg(word);
    await computer.call("computer_click", { x: 10, y: 10, screenshot: false });
    assert.ok(ops.some((o) => o.op === "click"), "в обычное окно рядом — идёт");
  } finally { computer.close(); }
  for (const lang of ["ru", "en"]) assert.doesNotMatch(pointBlockedText(translator(lang), {}), /\{window\}|—  —/, lang);
});

test("macOS и Linux: UIPI нет — названное окно и клавиши не спрашивают ни фокус, ни окно, ни вывод вперёд", () => withFake({}, async ({ computer, ops }) => {
  await computer.call("computer_windows", {});
  await computer.call("computer_screenshot", { window: 1 });
  await computer.call("computer_key", { keys: "enter", screenshot: false });
  await computer.call("computer_click", { x: 10, y: 10, screenshot: false });
  await computer.call("computer_move_by", { dx: 3, dy: 0, screenshot: false });
  const sent = ops().map((o) => o.op);
  for (const op of ["foreground", "target", "raise"]) assert.ok(!sent.includes(op), op);
}));
