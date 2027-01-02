// Метка «сервер панели остановлен нарочно» (console-core/panel-stop-mark.mjs): её ставят
// «Остановить» и переезд данных; сторож программы Liver с ней сервер не поднимает, open.mjs во
// время переезда не поднимает его вовсе. Переезд снимает метку и при сбое; умерший переезд и
// просроченная метка сторожа не держат.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { spawn } from "node:child_process";

import { STOP_MARK_LIMITS, STOP_MARK_TABLE, START_TIME_SLACK_MS, activeStopMark, clearStopMark, parseElapsed, processStartTime, startTimeInBackground, stopMarkDir, stopMarkFile, writeStopMark } from "../console-core/panel-stop-mark.mjs";
import { sign } from "../console-core/signature.mjs";
import { openPanel } from "../web-panel/open-panel.mjs";
import { holdPanelStopped } from "../install/move-to-liver.mjs";
import { withStopped } from "../install/move-to-projects.mjs";

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "ac-stopmark-"));
  return Promise.resolve(fn(dir)).finally(() => removeTestDir(dir));
}

// Таблица общая с супервизором Windows (Get-MoveHold, tests/Test-AgentQuit.ps1): имя файла, вид
// метки переезда, сроки и допуск — из неё, а не числами в коде.
test("таблица метки console-core/panel-stop-mark.json: имя файла, сроки и допуск — из неё", () => {
  const table = JSON.parse(readFileSync(new URL("../console-core/panel-stop-mark.json", import.meta.url), "utf8"));
  assert.deepEqual(STOP_MARK_TABLE, table);
  assert.deepEqual(STOP_MARK_LIMITS, { stop: table.limitsHours.stop * 3600_000, move: table.limitsHours.move * 3600_000 });
  assert.equal(START_TIME_SLACK_MS, table.startSlackSeconds * 1000);
  const user = String(userInfo().username).replace(new RegExp(`[^${table.userChars}]`, "g"), "_") || table.userFallback;
  assert.equal(basename(stopMarkFile(4100, { dir: tmpdir() })), table.fileName.replace("{user}", user).replace("{port}", "4100"));
  assert.equal(table.moveReason, "move", "вид метки переезда, который пишут install/move-to-*.mjs");
});

test("метка: действует до срока; у переезда — пока жив его процесс; снимается своего вида", async () => {
  await withDir((dir) => {
    const now = 1_900_000_000_000;
    writeStopMark(4100, "stop", { dir, now });
    assert.equal(activeStopMark(4100, { dir, now: now + 3600_000 }).reason, "stop");
    assert.equal(activeStopMark(4100, { dir, now: now + STOP_MARK_LIMITS.stop + 1 }), null, "просрочена");
    assert.equal(activeStopMark(4101, { dir, now }), null, "у другого порта — своя");
    clearStopMark(4100, { dir, reason: "move" });
    assert.equal(activeStopMark(4100, { dir, now })?.reason, "stop", "переезд чужую метку не снимает");
    writeStopMark(4100, "move", { dir, pid: 4242, now });
    assert.equal(activeStopMark(4100, { dir, now, isAlive: () => true }).reason, "move");
    assert.equal(activeStopMark(4100, { dir, now, isAlive: () => false }), null, "переезд умер — метка не держит");
    assert.equal(activeStopMark(4100, { dir, now: now + STOP_MARK_LIMITS.move + 1, isAlive: () => true }), null, "переезд дольше двух часов");
    clearStopMark(4100, { dir, reason: "move" });
    assert.equal(activeStopMark(4100, { dir, now }), null);
    assert.match(stopMarkFile(47821, { dir }), /liver-panel-.+-47821\.stopped\.json$/);
  });
  // Номер умершего переезда достался другой программе: номер жив, время запуска — другое.
  await withDir((dir) => {
    const now = 1_900_000_000_000;
    writeStopMark(4400, "move", { dir, pid: 4343, now, startTimeOf: () => now - 60_000 });
    assert.equal(JSON.parse(readFileSync(stopMarkFile(4400, { dir }), "utf8")).started, now - 60_000, "время запуска переезда — в метке");
    assert.equal(activeStopMark(4400, { dir, now, isAlive: () => true, startTimeOf: () => now - 60_000 })?.reason, "move", "тот же процесс — держит");
    assert.equal(activeStopMark(4400, { dir, now, isAlive: () => true, startTimeOf: () => now - 1000 }), null, "номер у другой программы — не держит");
    assert.equal(activeStopMark(4400, { dir, now, isAlive: () => true, startTimeOf: () => null })?.reason, "move", "время запуска не узнать — по номеру, как прежде");
    writeStopMark(4400, "move", { dir, pid: 4343, now, startTimeOf: () => null });
    assert.equal(activeStopMark(4400, { dir, now, isAlive: () => true, startTimeOf: () => now })?.reason, "move", "метка без времени запуска (прежняя) — по номеру");
  });
  // Сверка односторонняя: записанное «сейчас минус uptime» позже времени создания процесса
  // системой — на холодном запуске на секунды. Запущенный раньше записанного — тот самый переезд.
  await withDir((dir) => {
    const now = 1_900_000_000_000;
    writeStopMark(4401, "move", { dir, pid: 4344, now, started: now - 60_000 });
    const hold = (actual) => activeStopMark(4401, { dir, now, isAlive: () => true, startTimeOf: () => actual })?.reason ?? null;
    assert.equal(hold(now - 60_000 - 30_000), "move", "система видит запуск на 30 с раньше записанного (холодный старт) — переезд жив, панель не поднимается посреди него");
    assert.equal(hold(now - 60_000 + 4_000), "move", "в пределах допуска — тот же");
    assert.equal(hold(now - 60_000 + 6_000), null, "запущен позже записанного больше допуска — другая программа");
  });
  assert.equal(stopMarkDir({ XDG_RUNTIME_DIR: "/run/user/1000" }, "linux"), "/run/user/1000", "Linux: не общий /tmp");
  assert.equal(stopMarkDir({ XDG_RUNTIME_DIR: "/run/user/1000" }, "win32"), tmpdir());
});

test("время запуска процесса — по-настоящему на этой системе: свой переезд держит, другой процесс с тем же номером — нет", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  const began = Date.now();
  try {
    await new Promise((r) => setTimeout(r, 300));
    const started = processStartTime(child.pid);
    assert.ok(Number.isFinite(started) && Math.abs(started - began) < 5000, `время запуска заглушки: ${started} против ${began}`);
    assert.ok(Math.abs(processStartTime(process.pid) - (Date.now() - process.uptime() * 1000)) < 50);
    assert.equal(processStartTime(2 ** 30), null, "процесса нет");
    await withDir((dir) => {
      writeStopMark(4500, "move", { dir, pid: child.pid });
      assert.equal(activeStopMark(4500, { dir })?.reason, "move", "живой переезд держит");
      writeStopMark(4500, "move", { dir, pid: child.pid, started: started - 3600_000 });
      assert.equal(activeStopMark(4500, { dir }), null, "номер жив, но запущен не тогда — не переезд");
      writeStopMark(4500, "move", { dir });
      assert.equal(activeStopMark(4500, { dir })?.reason, "move", "переезд — этот процесс");
    });
  } finally { child.kill(); }
});

test("время запуска на macOS и Linux — по ps -o etime= (сколько идёт), без местного времени", () => {
  assert.equal(parseElapsed("05:07"), 307);
  assert.equal(parseElapsed(" 01:02:03\n"), 3723);
  assert.equal(parseElapsed("2-01:02:03"), 2 * 86400 + 3723);
  assert.equal(parseElapsed(""), null, "процесса нет — пусто");
  assert.equal(parseElapsed("Mon Mar 30 02:30:00 2026"), null);
  const now = 1_900_000_000_000;
  const calls = [];
  const exec = (file, args, options) => { calls.push([file, ...args, options.env.LC_ALL]); return "  1-00:00:10\n"; };
  assert.equal(processStartTime(7_000_001, { platform: "linux", exec, now }), now - (86400 + 10) * 1000);
  assert.equal(processStartTime(7_000_002, { platform: "darwin", exec, now }), now - (86400 + 10) * 1000);
  assert.deepEqual(calls.map((c) => c.slice(0, 4)), [["ps", "-o", "etime=", "-p"], ["ps", "-o", "etime=", "-p"]]);
});

test("время запуска в фоне: цикл событий не стоит — ответ из памяти, свежий узнаётся отдельно", async () => {
  // Подставной execFile: ответ приходит позже, сам вызов не ждёт.
  const pending = [];
  const exec = (file, args, options, callback) => { pending.push({ file, args, callback }); return { stdin: { end() {} } }; };
  const pid = 7_000_100;
  const now = Date.now();
  assert.equal(startTimeInBackground(pid, { platform: "win32", exec, now }), null, "ещё не узнано — «не узнать» (судим по номеру)");
  assert.equal(startTimeInBackground(pid, { platform: "win32", exec, now }), null);
  assert.equal(pending.length, 1, "один фоновый запрос на номер, а не по запросу на каждую проверку");
  assert.match(pending[0].file, /[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i, "PowerShell — по полному пути, не из текущей папки");
  pending[0].callback(null, `${now - 42_000}\r\n`);
  assert.equal(startTimeInBackground(pid, { platform: "win32", exec, now }), now - 42_000, "ответ пришёл — из памяти");
  assert.equal(pending.length, 1);
  assert.equal(startTimeInBackground(pid, { platform: "win32", exec, now: now + 20_000 }), now - 42_000, "устарело — пока узнаётся свежее, отдаётся прежнее");
  assert.equal(pending.length, 2, "устаревшее узнаётся заново");

  // По-настоящему на этой системе: первый вызов возвращается сразу, ответ приходит в фоне.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  const began = Date.now();
  try {
    await new Promise((r) => setTimeout(r, 300));
    const t0 = performance.now();
    assert.equal(startTimeInBackground(child.pid), null);
    assert.ok(performance.now() - t0 < 200, `вызов не ждёт PowerShell или ps: ${Math.round(performance.now() - t0)} мс`);
    let started = null;
    for (let i = 0; i < 150 && started === null; i++) { await new Promise((r) => setTimeout(r, 100)); started = startTimeInBackground(child.pid); }
    assert.ok(Number.isFinite(started) && Math.abs(started - began) < 5000, `время запуска заглушки в фоне: ${started} против ${began}`);
  } finally { child.kill(); }
});

/** fetch подставной панели: до запуска сервера — никого, потом — наша (подпись секретом). */
function fakePanel(secret) {
  const state = { started: 0 };
  state.fetchImpl = async (url) => {
    if (!state.started) throw new Error("ECONNREFUSED");
    const nonce = new URL(url).searchParams.get("nonce");
    return { ok: true, json: async () => ({ proof: sign(secret, "health", nonce) }) };
  };
  state.startServer = () => { state.started++; };
  return state;
}

test("open.mjs: во время переезда сервер не поднимается; после «Остановить» запуск снимает метку", async () => {
  await withDir(async (dir) => {
    const settings = { port: 4200, secret: "stop-mark-secret-0123456789abcdef" };
    writeStopMark(4200, "move", { dir, pid: process.pid });
    const moving = fakePanel(settings.secret);
    await assert.rejects(openPanel({ settings, fetchImpl: moving.fetchImpl, startServer: moving.startServer, openBrowser: false, stopMarkDir: dir }), /moved|переезд/);
    assert.equal(moving.started, 0, "сервер не поднят");
    clearStopMark(4200, { dir });
    writeStopMark(4200, "stop", { dir });
    const stopped = fakePanel(settings.secret);
    await openPanel({ settings, fetchImpl: stopped.fetchImpl, startServer: stopped.startServer, openBrowser: false, stopMarkDir: dir });
    assert.equal(stopped.started, 1);
    assert.equal(activeStopMark(4200, { dir }), null, "запуск значком — решение поднять панель снова");
  });
});

test("переезд: метка до остановки, снята до подъёма — и при сбое тоже", async () => {
  await withDir(async (dir) => {
    const hold = (env) => holdPanelStopped(env, { dir, settings: () => ({ port: 4300 }) });
    const seen = [];
    const stop = async () => { seen.push(["stop", activeStopMark(4300, { dir })?.reason ?? null]); };
    const start = async () => { seen.push(["start", activeStopMark(4300, { dir })?.reason ?? null]); };
    // Веб-панель и подъём работавших — подменные: настоящие тронули бы панель этой машины.
    const stopPanel = async () => {};
    const raise = async () => {};
    await withStopped(() => "ok", { env: {}, log: () => {}, stop, start, hold, stopPanel, raise });
    assert.deepEqual(seen, [["stop", "move"], ["start", null]]);
    seen.length = 0;
    await assert.rejects(withStopped(() => { throw new Error("сбой"); }, { env: {}, log: () => {}, stop, start, hold, stopPanel, raise }), /сбой/);
    assert.deepEqual(seen, [["stop", "move"], ["start", null]], "сбой: метка снята, панель поднимается");
  });
  const source = readFileSync(new URL("../install/move-to-liver.mjs", import.meta.url), "utf8");
  const run = source.slice(source.indexOf("export async function run("));
  assert.match(run, /const release = await holdPanelStopped\(env\);[\s\S]*release\(\);\s*await startEverything\(log\)\.catch[\s\S]*release\(\);\s*await startEverything\(log\);/, "move-to-liver run: так же");
});
