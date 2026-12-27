// Метка «сервер панели остановлен нарочно» (console-core/panel-stop-mark.mjs): её ставят
// «Остановить» и переезд данных; сторож программы Liver с ней сервер не поднимает, open.mjs во
// время переезда не поднимает его вовсе. Переезд снимает метку и при сбое; умерший переезд и
// просроченная метка сторожа не держат.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { STOP_MARK_LIMITS, activeStopMark, clearStopMark, stopMarkDir, stopMarkFile, writeStopMark } from "../console-core/panel-stop-mark.mjs";
import { sign } from "../web-panel/auth.mjs";
import { openPanel } from "../web-panel/open.mjs";
import { holdPanelStopped } from "../install/move-to-liver.mjs";
import { withStopped } from "../install/move-to-projects.mjs";

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "ac-stopmark-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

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
  assert.equal(stopMarkDir({ XDG_RUNTIME_DIR: "/run/user/1000" }, "linux"), "/run/user/1000", "Linux: не общий /tmp");
  assert.equal(stopMarkDir({ XDG_RUNTIME_DIR: "/run/user/1000" }, "win32"), tmpdir());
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
