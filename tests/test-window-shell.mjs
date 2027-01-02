// Доставка своей оболочки окна (console-core/window-shell.mjs): архив по sha256, проверка программы до того,
// как она встала на место, движок страниц Windows, прежние номера, причины словами — на временной папке с
// подставными программой и сетью. Настоящая программа из установки — tools/check-package.mjs.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";

import { killAndWait, removeTestDir } from "./helpers/cleanup.mjs";
import { readNewWindow, writeNewWindow } from "../console-core/i18n.mjs";
import { tryFileLock } from "../console-core/file-lock.mjs";
import { systemTar } from "../console-core/platform/programs.mjs";
import { WEBVIEW_SETUP, assertMicrosoftSigned, installWebview, parseWebviewVersion, sweepWebviewFolders, webviewByInstaller, webviewFolder, webviewVersion } from "../console-core/platform/webview2.mjs";
import { trayShown } from "../console-core/platform/tray.mjs";
import { recordsShell, screenKnown, shellProgramIn, webviewCommand } from "../console-core/platform/window-shell.mjs";
import { packageParts, partTarget } from "../console-core/runtime-parts.mjs";
import { SHELL_REASONS, checkShell, ensureWindowShell, noteWindowFailure, placedShell, placedTaskProgram, retryLater, windowShellStatus } from "../console-core/window-shell.mjs";
import { readyShell } from "../desktop/handover.mjs";
import { PROTOCOL } from "../shell/host.mjs";
import { createWindowShell } from "../web-panel/server-window.mjs";
import { VIEW_KEY, readWindowView } from "../web-panel/window-view.mjs";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const READY = { state: "ready", engine: "1.0" };
const SCREEN = { DISPLAY: ":0" };
const noEngine = { byLiver: () => false };

/** Архивы программы нужных номеров, таблица и сеть, которая помнит, что у неё просили. */
async function withWorld(fn) {
  const root = mkdtempSync(join(tmpdir(), "liver-shell-parts-"));
  const home = join(root, "runtime", "shell");
  const files = new Map();
  const calls = [];
  const net = { online: true };
  const fetchImpl = async (url) => {
    calls.push(url);
    if (!net.online) throw new TypeError("fetch failed");
    const body = files.get(url);
    return body ? new Response(body, { headers: { "content-length": String(body.length) } }) : new Response("no", { status: 404 });
  };
  const table = (version, more = {}) => {
    const src = join(root, `src-${version}`);
    const program = shellProgramIn(src);
    mkdirSync(dirname(program), { recursive: true });
    writeFileSync(program, `program ${version}`);
    writeFileSync(join(src, "NOTICE-shell.txt"), "notice");
    const name = `liver-shell-${version}-test.tar.gz`;
    execFileSync(systemTar(), ["-czf", join(root, name), "-C", src, ...readdirSync(src)], { windowsHide: true });
    const body = readFileSync(join(root, name));
    files.set(`https://example.test/${name}`, body);
    return { shell: { version, protocol: 1, base: "https://example.test/", [partTarget()]: [name, sha(body)] }, ...more };
  };
  const ensure = (parts, options = {}) => ensureWindowShell({ parts, home, env: SCREEN, fetchImpl, engine: noEngine, check: async () => READY, ...options });
  try { await fn({ root, home, files, calls, net, table, ensure, status: (parts) => windowShellStatus({ parts, home }) }); } finally { removeTestDir(root); }
}

test("программа: скачана, проверена ещё во временной папке, встала одним переименованием; второй раз — ни сети, ни проверки", () => withWorld(async ({ home, calls, table, ensure, status }) => {
  const parts = table("1.0.0");
  const place = shellProgramIn(join(home, "1.0.0"));
  assert.equal(status(parts).state, "absent");
  const checked = [];
  const result = await ensure(parts, { check: async (program, part) => { checked.push([existsSync(program), existsSync(place), part.version]); return READY; } });
  assert.equal(result.state, "ready", JSON.stringify(result));
  assert.deepEqual(checked, [[true, false, "1.0.0"]], "проверена до того, как встала");
  assert.equal(readFileSync(place, "utf8"), "program 1.0.0");
  assert.deepEqual(readdirSync(home).sort(), ["1.0.0", "1.0.0.json"], "временного не осталось");
  const again = await ensure(parts, { check: async () => assert.fail("уже проверена") });
  assert.equal(again.state, "ready");
  assert.equal(status(parts).state, "ready");
  assert.equal(calls.length, 1);
}));

test("не прошла проверку — не встаёт, причина известна; следующая попытка сети не просит", () => withWorld(async ({ home, calls, table, ensure, status }) => {
  const parts = table("1.0.0");
  const refuse = (reason) => async () => { throw Object.assign(new Error("lib.so"), { reason }); };
  const result = await ensure(parts, { check: refuse("library") });
  assert.deepEqual([result.state, result.reason, result.detail, retryLater(result)], ["failed", "library", "lib.so", false]);
  assert.ok(!existsSync(join(home, "1.0.0")));
  assert.deepEqual([status(parts).state, status(parts).reason], ["failed", "library"]);
  assert.equal((await ensure(parts)).state, "ready");
  assert.equal(calls.length, 1, "архив уже есть");
  assert.deepEqual(readdirSync(home).sort(), ["1.0.0", "1.0.0.json"]);
}));

test("сети нет — повторить позже; не тот файл и не та система — повтор не поможет", () => withWorld(async ({ home, net, table, ensure }) => {
  const parts = table("1.0.0");
  net.online = false;
  const offline = await ensure(parts);
  assert.deepEqual([offline.reason, retryLater(offline)], ["download", true]);
  net.online = true;
  const wrong = structuredClone(parts);
  wrong.shell[partTarget()][1] = "0".repeat(64);
  const refused = await ensure(wrong);
  assert.deepEqual([refused.reason, retryLater(refused)], ["wrong", false]);
  const unpublished = structuredClone(parts);
  unpublished.shell.base = "https://example.test/none/";
  unpublished.shell[partTarget()] = ["other.tar.gz", "0".repeat(64)];
  const absent = await ensure(unpublished);
  assert.deepEqual([absent.reason, retryLater(absent)], ["absent", true], "выпуск ещё не выложен");
  assert.ok(!existsSync(join(home, "1.0.0")));
  assert.deepEqual(await ensure({ shell: { version: "1.0.0", base: "https://example.test/" } }), { state: "unsupported" });
}));

test("поставленная установщиком программа проверяется на месте и не качается; не годится — остаётся, но не готова", () => withWorld(async ({ home, calls, table, ensure, status }) => {
  const parts = table("1.0.0");
  const place = shellProgramIn(join(home, "1.0.0"));
  mkdirSync(dirname(place), { recursive: true });
  writeFileSync(place, "from the installer");
  assert.equal(status(parts).state, "unchecked");
  assert.equal((await ensure(parts, { check: async () => { throw Object.assign(new Error("x"), { reason: "start" }); } })).reason, "start");
  assert.equal(readFileSync(place, "utf8"), "from the installer");
  assert.equal(calls.length, 0);
  // Человек просит поставить заново: негодная заменяется скачанной.
  assert.equal((await ensure(parts, { fresh: true })).state, "ready");
  assert.equal(readFileSync(place, "utf8"), "program 1.0.0");
}));

test("экрана не видно — программа стоит непроверенной, а проверит её тот, кому он виден", { skip: screenKnown(process.platform, {}) ? "экран неизвестен только на Linux" : false }, () => withWorld(async ({ calls, table, ensure, status }) => {
  const parts = table("1.0.0");
  assert.equal((await ensure(parts, { env: {}, check: async () => assert.fail("проверять негде") })).state, "unchecked");
  assert.equal(status(parts).state, "unchecked");
  assert.equal((await ensure(parts)).state, "ready");
  assert.equal(calls.length, 1);
}));

test("движок страниц: загрузчик Microsoft ставится только с его подписью; не встал — сам пробует через сутки", () => withWorld(async ({ home, files, calls, net, table, ensure }) => {
  const parts = table("1.0.0");
  const log = [];
  const engine = { byLiver: () => true, installed: null, signed: false, works: false, version: async () => engine.installed, sweep: async () => false };
  engine.folder = async (root) => mkdtempSync(join(root, "Liver-WebView2-"));
  engine.verify = async (file) => { log.push(["verify", readFileSync(file, "utf8")]); if (!engine.signed) throw new Error("not signed by Microsoft"); };
  engine.install = async (file) => { log.push(["install", readFileSync(file, "utf8")]); if (!engine.works) throw new Error("exit code 7"); engine.installed = "5.0"; };
  let clock = 1_000_000;
  const now = () => clock;
  files.set(WEBVIEW_SETUP.url, Buffer.from("webview2"));
  const unsigned = await ensure(parts, { engine, now });
  assert.deepEqual([unsigned.reason, retryLater(unsigned), log], ["engine", false, [["verify", "webview2"]]], "чужой файл не запускается");
  assert.ok(!readdirSync(home).some((name) => name.startsWith("Liver-WebView2-")), "загрузчика не осталось");
  const before = calls.length;
  assert.match((await ensure(parts, { engine, now })).detail, /not signed/, "причина та же");
  assert.match((await ensure(parts, { engine, now })).detail, /not signed/);
  assert.equal(calls.length, before, "сутки не прошли");
  engine.signed = true;
  clock += 25 * 3600_000;
  const failed = await ensure(parts, { engine, now });
  assert.deepEqual([failed.reason, failed.detail], ["engine", "exit code 7"]);
  net.online = false;
  const offline = await ensure(parts, { engine, now, fresh: true });
  assert.deepEqual([offline.reason, retryLater(offline)], ["engine_download", true]);
  net.online = true;
  engine.works = true;
  assert.equal((await ensure(parts, { engine, now, fresh: true })).state, "ready");
  assert.deepEqual(readdirSync(home).sort(), ["1.0.0", "1.0.0.json"]);
}));

test("панель перезапустили посреди установки движка — ждём прежний загрузчик, второй не запускается", () => withWorld(async ({ home, files, table, ensure }) => {
  const parts = table("1.0.0");
  files.set(WEBVIEW_SETUP.url, Buffer.from("webview2"));
  const engine = { pollMs: 1, byLiver: () => true, installed: null, left: 3, version: async () => engine.installed, folder: () => assert.fail("второй загрузчик") };
  engine.sweep = async () => { if (engine.left === 0) return false; engine.left -= 1; if (engine.left === 0) engine.installed = "5.0"; return engine.left > 0; };
  assert.equal((await ensure(parts, { engine })).state, "ready");
  assert.equal(engine.left, 0);
  // Прежний вышел, а движка нет — ставим сами; убрались и тогда, когда движок уже стоит.
  const log = [];
  Object.assign(engine, { installed: null, left: 0, folder: async (root) => mkdtempSync(join(root, "Liver-WebView2-")), verify: async () => {}, install: async () => { log.push("install"); engine.installed = "5.1"; } });
  assert.equal((await ensure(table("1.1.0"), { engine })).state, "ready");
  assert.deepEqual(log, ["install"]);
  engine.sweep = async () => { log.push("sweep"); return false; };
  assert.equal((await ensure(table("1.1.0"), { engine, clean: true })).state, "ready");
  assert.deepEqual(log, ["install", "sweep"]);
  // Он всё не выходит: отмена ждать не заставляет.
  Object.assign(engine, { installed: null, sweep: async () => true });
  assert.equal((await ensure(table("1.2.0"), { engine, signal: AbortSignal.timeout(50) })).state, "cancelled");
  assert.ok(!existsSync(join(home, "1.2.0")));
}));

test("узнать, есть ли движок, не дали — он не ставится: годится ли программа, скажет её проверка", () => withWorld(async ({ table, ensure }) => {
  const engine = { byLiver: () => true, version: async () => { throw new Error("registry"); }, folder: () => assert.fail("не ставить") };
  assert.equal((await ensure(table("1.0.0"), { engine })).state, "ready");
}));

test("обновление панели: движка не касается; программа, которой его не хватило, ждёт проверки при запуске", () => withWorld(async ({ home, table, ensure, status }) => {
  const parts = table("1.0.0");
  const noEngineHere = async () => { throw Object.assign(new Error("no web engine"), { reason: "engine" }); };
  assert.equal((await ensure(parts, { engine: null, check: noEngineHere })).state, "unchecked");
  assert.equal(status(parts).state, "unchecked");
  assert.ok(existsSync(shellProgramIn(join(home, "1.0.0"))));
}));

test("отмена и срок: доставка сворачивается, о программе ничего не записано, архив цел", () => withWorld(async ({ home, table, ensure }) => {
  const parts = table("1.0.0");
  const stop = new AbortController();
  const check = (program, part, { signal }) => { stop.abort(); return signal.aborted ? Promise.reject(signal.reason) : READY; };
  const result = await ensure(parts, { check, signal: stop.signal });
  assert.deepEqual([result, retryLater(result)], [{ state: "cancelled" }, false]);
  assert.deepEqual(readdirSync(home), ["liver-shell-1.0.0-test.tar.gz"]);
  const silent = await ensure(table("2.0.0"), { fetchImpl: () => new Promise(() => {}), signal: AbortSignal.timeout(50) });
  assert.deepEqual(silent, { state: "cancelled" });
}));

test("не хватает места или диск не даёт записать — своя причина, и панель повторит", () => withWorld(async ({ home, table, ensure }) => {
  const full = await ensure(table("1.0.0"), { freeBytes: () => 1000 });
  assert.deepEqual([full.reason, retryLater(full)], ["no_space", true]);
  const parts = table("1.1.0");
  mkdirSync(join(home, `${parts.shell[partTarget()][0]}.part`, "busy"), { recursive: true }); // писать некуда: на месте файла папка
  const busy = await ensure(parts, { fetchImpl: async () => new Response("x") });
  assert.deepEqual([busy.reason, retryLater(busy)], ["disk", true], JSON.stringify(busy));
}));

test("новый номер встаёт рядом; прежний убирает запуск панели, но не из-под работающей программы", () => withWorld(async ({ home, table, ensure }) => {
  const old = table("1.0.0");
  const next = table("1.1.0");
  await ensure(old);
  await ensure(next);
  assert.deepEqual(readdirSync(home).sort(), ["1.0.0", "1.0.0.json", "1.1.0", "1.1.0.json"], "обновление прежнего не трогает: к нему ещё вернуться");
  writeFileSync(join(home, "mine.txt"), "x");
  const program = shellProgramIn(join(home, "1.0.0"));
  copyFileSync(process.execPath, program);
  chmodSync(program, 0o755);
  const running = spawn(program, ["-e", "console.log('up'); setInterval(() => {}, 1000)"], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((up, fail) => { running.stdout.once("data", up); running.once("exit", () => fail(new Error("копия Node не запустилась"))); });
    await ensure(next, { clean: true });
    assert.ok(existsSync(program), "запущенная цела");
  } finally { await killAndWait(running); }
  for (let i = 0; i < 50 && existsSync(join(home, "1.0.0")); i++) { // на Windows образ вышедшей программы отпускается не сразу
    await ensure(next, { clean: true });
    await new Promise((later) => setTimeout(later, 100));
  }
  assert.deepEqual(readdirSync(home).sort(), ["1.1.0", "1.1.0.json", "mine.txt"]);
}));

test("окно не открылось — этот номер больше не берут и сам он не оживает; «Проверить снова» и новый номер — берут", () => withWorld(async ({ home, table, ensure, status }) => {
  const parts = table("1.0.0");
  assert.equal(placedShell({ parts, home }), null);
  await ensure(parts);
  assert.equal(placedShell({ parts, home }), shellProgramIn(join(home, "1.0.0")));
  noteWindowFailure("no window: start, 30 s", { parts, home });
  const fate = (result) => [result.state, result.reason, result.detail];
  assert.deepEqual(fate(status(parts)), ["failed", "window", "no window: start, 30 s"]);
  const result = await ensure(parts, { check: async () => assert.fail("проверка этого не снимает") });
  assert.deepEqual([...fate(result), retryLater(result)], ["failed", "window", "no window: start, 30 s", false]);
  const next = table("1.1.0");
  assert.equal(placedShell({ parts: next, home }), null);
  assert.equal(placedShell({ parts: next, home, any: true }), shellProgramIn(join(home, "1.0.0")), "открытому окну команду передаст и прежняя");
  assert.equal((await ensure(next)).state, "ready");
  assert.equal((await ensure(parts, { fresh: true })).state, "ready");
}));

test("обновил прежний код, который искал программу под прежним именем: его приговор не в счёт, новое окно — сразу и без сети", () => withWorld(async ({ home, calls, net, table, ensure, status }) => {
  const parts = table("1.2.0");
  await ensure(parts, { check: async () => { throw Object.assign(new Error("ENOENT"), { reason: "start" }); } });
  assert.equal(status(parts).state, "failed", "свой приговор — в силе");
  const record = join(home, "1.2.0.json");
  const { program, ...old } = JSON.parse(readFileSync(record, "utf8"));
  assert.equal(program, basename(shellProgramIn("")));
  // До 0.1.2 имени в записи не было; имя сменилось только на Windows.
  writeFileSync(record, JSON.stringify(process.platform === "win32" ? old : { ...old, program: "before" }));
  assert.deepEqual(status(parts), { state: "absent", fetched: true });
  net.online = false;
  const opened = await readyShell(SCREEN, { known: () => status(parts), ensure: (options) => ensure(parts, options), placed: () => placedShell({ parts, home }) });
  assert.deepEqual(opened, { program: shellProgramIn(join(home, "1.2.0")) });
  assert.equal(calls.length, 1);
  assert.deepEqual([["win32", {}], ["win32", { program: "Liver.exe" }], ["linux", {}], ["darwin", { program: "liver-shell" }]].map(([platform, known]) => recordsShell(known, platform)), [false, true, true, true]);
}));

test("программа нужна не для окна: ставится без проверки, а причина, почему окну она не годится, остаётся", () => withWorld(async ({ home, net, table, ensure, status }) => {
  const parts = table("1.0.0");
  const unfit = async () => { throw Object.assign(new Error("no lib"), { reason: "library" }); };
  await ensure(parts, { check: unfit });
  assert.equal(placedTaskProgram({ parts, home }), null);
  assert.equal((await ensure(parts, { judge: false, check: () => assert.fail("не проверяется") })).state, "unchecked");
  assert.equal(placedTaskProgram({ parts, home }), shellProgramIn(join(home, "1.0.0")));
  assert.deepEqual([status(parts).state, status(parts).reason], ["failed", "library"]);
  const next = table("1.1.0");
  net.online = false;
  assert.equal((await ensure(next, { judge: false })).reason, "download");
  assert.equal(status(next).reason, "download", "нет сети — пройдёт само, это не приговор");
  net.online = true;
  await ensure(next, { judge: false });
  assert.equal(status(next).state, "unchecked");
  // Прежний номер задачи менять умеет, только если его программа названа по-нынешнему.
  assert.equal(placedTaskProgram({ parts: table("2.0.0"), home, any: true }) !== null, true);
  assert.equal(placedTaskProgram({ parts: table("2.0.0"), home }), null);
}));

test("ставит другой процесс — не мешать, повторить позже", () => withWorld(async ({ home, table, ensure }) => {
  const release = tryFileLock(join(home, "lock"), { staleMs: 60_000 });
  const busy = await ensure(table("1.0.0"));
  release();
  assert.deepEqual([busy.state, retryLater(busy)], ["busy", true]);
}));

test("проверка программы: ответ, отказ и молчание — каждому своя причина, срок держится", async () => {
  const part = { version: "1.0.0", protocol: 3 };
  const ask = (code, options = {}) => checkShell(process.execPath, part, { args: ["-e", code], ...options });
  const says = (reply, code = 0) => `console.log('{"ok":'); console.log(${JSON.stringify(JSON.stringify(reply))}); process.exitCode = ${code}`;
  const reasonOf = (promise) => promise.then(() => assert.fail("должен быть отказ"), (error) => error.reason);
  const ok = { ok: true, version: "1.0.0", protocol: 3, engine: "9.9" };
  assert.deepEqual(await ask(says(ok)), { state: "ready", engine: "9.9" });
  assert.equal(await reasonOf(ask(says({ ...ok, version: "0.9.0" }))), "wrong");
  assert.equal(await reasonOf(ask(says({ ...ok, protocol: 2 }))), "wrong");
  assert.deepEqual(await ask(says({ ok: false, reason: "no display: x" }, 1)), { state: "unchecked" });
  assert.equal(await reasonOf(ask(says({ ok: false, reason: "no web engine: x" }, 1))), "engine");
  assert.equal(await reasonOf(ask(says({ ok: false, reason: "no page sandbox: x" }, 1))), "sandbox");
  assert.equal(await reasonOf(ask(says({ ok: false, reason: "the web engine or the screen does not respond" }, 1))), "silent");
  assert.equal(await reasonOf(ask(says({ ok: false, reason: "window: x" }, 1))), "failed");
  assert.equal(await reasonOf(ask("console.error('liver-shell: error while loading shared libraries: libwebkit2gtk-4.1.so.0'); process.exitCode = 127")), "library");
  assert.equal(await reasonOf(ask("process.exitCode = 3")), "start");
  assert.equal(await reasonOf(ask("setInterval(() => {}, 1000)", { timeoutMs: 1500 })), "silent");
  assert.equal(await reasonOf(checkShell(join(tmpdir(), "liver-no-such-program"), part)), "start");
  // Программа ответила и вышла, а её помощник держит вывод: ответ не ждёт помощника.
  const helper = "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: ['ignore', 'inherit', 'ignore'], windowsHide: true, detached: true }).unref()";
  const started = Date.now();
  assert.equal((await ask(`${helper}; ${says(ok)}`)).state, "ready");
  assert.ok(Date.now() - started < 15_000);
});

test("WebView2: версия — из реестра для всех и для человека; судит она, а не код установщика", async () => {
  const answer = (version) => ({ stdout: `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\X\r\n    pv    REG_SZ    ${version}\r\n\r\n` });
  assert.equal(parseWebviewVersion(answer("159.0.4402.78").stdout), "159.0.4402.78");
  for (const none of ["", "0.0.0.0"]) assert.equal(parseWebviewVersion(answer(none).stdout), null);
  const missing = Object.assign(new Error("нет ключа"), { code: 1 });
  const windows = { stdout: "    ProgramFilesDir    REG_SZ    C:\\Program Files\r\n" };
  const registry = (machine, user, rest = windows) => async (_program, args) => { if (args.includes("ProgramFilesDir")) { if (rest instanceof Error) throw rest; return rest; } const found = args[1].startsWith("HKLM") ? machine : user; if (found instanceof Error) throw found; return answer(found); };
  assert.equal(await webviewVersion({ exec: registry("1.2.3.4", missing) }), "1.2.3.4");
  assert.equal(await webviewVersion({ exec: registry(missing, "1.2.3.5") }), "1.2.3.5");
  assert.equal(await webviewVersion({ exec: registry(missing, missing) }), null);
  await assert.rejects(webviewVersion({ exec: registry(Object.assign(new Error("x"), { code: "ENOENT" }), missing) }), "не узнал — не «нет»");
  await assert.rejects(webviewVersion({ exec: registry(missing, missing, missing) }), /registry/, "reg.exe запрещён политикой: тот же код 1, но это не «нет»");
  const asked = [];
  const exec = (error) => async (file, args) => { asked.push([file, ...args]); if (error) throw error; };
  assert.equal(await installWebview("w.exe", { exec: exec(Object.assign(new Error("x"), { code: 5 })), version: async () => "1.2" }), "1.2");
  assert.deepEqual(asked, [["w.exe", "/silent", "/install"]]);
  await assert.rejects(installWebview("w.exe", { exec: exec(Object.assign(new Error("x"), { code: 5 })), version: async () => null }), /exit code 5/);
});

const windowsOnly = { skip: webviewByInstaller() ? false : "только Windows" };

test("папка загрузчика: с правами администратора — в Program Files по реестру, без них — рядом с программой окна", windowsOnly, async () => {
  const root = mkdtempSync(join(tmpdir(), "liver-webview-folder-"));
  try {
    const files = join(root, "Program Files");
    mkdirSync(files);
    const exec = async () => ({ stdout: `    ProgramFilesDir    REG_SZ    ${files}\r\n` });
    assert.equal(dirname(await webviewFolder(root, { exec, elevated: true })), files);
    const ours = await webviewFolder(root, { exec, elevated: false });
    assert.equal(dirname(ours), root);
    const sweep = (running) => sweepWebviewFolders(root, { exec, elevated: false, running: async () => running });
    assert.equal(await sweep(false), false);
    assert.ok(existsSync(ours), "свежую, может быть, как раз наполняют");
    utimesSync(ours, 1, 1);
    assert.equal(await sweep(true), true);
    assert.ok(existsSync(ours), "загрузчик в ней работает");
    assert.equal(await sweep(false), false);
    assert.ok(!existsSync(ours));
  } finally { removeTestDir(root); }
});

test("подпись: программа Microsoft проходит, чужая — нет", windowsOnly, async () => {
  const system = join(process.env.SystemRoot, "System32");
  await assert.rejects(assertMicrosoftSigned(process.execPath), /not signed by Microsoft/);
  await assertMicrosoftSigned(join(system, "WindowsPowerShell", "v1.0", "powershell.exe"));
});

test("настоящий реестр этой Windows отвечает без ошибки", windowsOnly, async () => {
  const version = await webviewVersion();
  assert.ok(version === null || /^\d+(\.\d+)+$/.test(version), String(version));
});

test("по системам: где программа в архиве, виден ли экран, кто ставит движок", () => {
  assert.equal(shellProgramIn("C:\\x", "win32"), "C:\\x\\Liver.exe", "это имя показывает окно UAC");
  assert.equal(shellProgramIn("/x", "darwin"), "/x/Liver.app/Contents/MacOS/liver-shell");
  assert.equal(shellProgramIn("/x", "linux"), "/x/liver-shell");
  assert.deepEqual(["win32", "darwin", "linux"].map((system) => screenKnown(system, {})), [true, true, false]);
  assert.ok(screenKnown("linux", { DISPLAY: ":0" }) && screenKnown("linux", { WAYLAND_DISPLAY: "wayland-0" }));
  assert.deepEqual(["win32", "darwin", "linux"].map((system) => webviewByInstaller(system)), [true, false, false]);
  assert.deepEqual(["win32", "darwin"].map((system) => webviewCommand(system)), [null, null]);
  const names = webviewCommand("linux").split(" ").slice(3);
  const control = readFileSync(new URL("../install/package/linux/control", import.meta.url), "utf8");
  const packages = /^Recommends: (.+)$/m.exec(control)[1].split(/,\s*/).map((entry) => entry.split(" ")[0]);
  assert.ok(names.length === 3 && names.every((name) => packages.includes(name)), "те же пакеты ставит .deb");
});

test("значок Liver: спрашивается у рабочего стола Linux; шины сеанса не видно — не узнали", async () => {
  const shown = (run, platform = "linux") => trayShown({ platform, run });
  assert.deepEqual([await shown(async () => "b true\n"), await shown(async () => "b false\n")], [true, false]);
  assert.deepEqual([await shown(async () => { throw new Error("no bus"); }), await shown(async () => "")], [null, null]);
  for (const platform of ["win32", "darwin"]) assert.equal(await shown(() => assert.fail("не спрашивать"), platform), true);
});

test("страница: нет места значку — записка на обзоре, пока её не прочли; прочли — больше не спрашивает", async () => {
  const code = readFileSync(new URL("../web-panel/public/app-window.js", import.meta.url), "utf8");
  const open = async (stored, shown, app = true) => {
    const seen = { asked: 0, drawn: 0 };
    const page = vm.createContext({ IN_LIVER_APP: app, localStorage: { getItem: (key) => stored[key] ?? null, setItem: (key, value) => { stored[key] = value; } },
      api: async () => { seen.asked += 1; return { shown }; }, updateDashboard: () => { seen.drawn += 1; }, cachedNote: (_id, build) => build(), t: (key) => key, h: (tag, props, ...children) => ({ tag, props, children }) });
    vm.runInContext(code, page);
    await vm.runInContext("askTray()", page);
    return { seen, note: () => vm.runInContext("trayNote()", page) };
  };
  const stored = {};
  for (const shown of [true, null]) assert.equal((await open(stored, shown)).note(), null, "место есть или не узнали — молчит");
  const { seen, note } = await open(stored, false);
  assert.equal(seen.drawn, 1);
  note().children[1].props.onclick();
  assert.equal(note(), null);
  const later = await open(stored, false);
  assert.deepEqual([later.seen.asked, later.note()], [0, null]);
  assert.equal((await open({}, false, false)).seen.asked, 0, "вкладке браузера значок ни к чему");
  assert.ok(Object.keys(stored).every((key) => VIEW_KEY.test(key)), "другое окно об этом знает");
});

test("таблица: программа для пяти целей и того протокола, на котором говорит shell/host.mjs; у каждой причины есть слова", () => {
  const { shell } = packageParts();
  assert.equal(shell.protocol, PROTOCOL);
  assert.deepEqual(Object.keys(shell).filter((key) => /-/.test(key)).sort(), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]);
  for (const lang of ["ru", "en"]) {
    const words = JSON.parse(readFileSync(new URL(`../locales/${lang}/window.json`, import.meta.url), "utf8"));
    assert.deepEqual(Object.keys(words).filter((key) => key.startsWith("settings.window.reason.")).map((key) => key.split(".").pop()).sort(), [...SHELL_REASONS].sort(), lang);
  }
});

test("окно по умолчанию — новое; прежнее — только тому, кто сам его выбрал", () => {
  const home = mkdtempSync(join(tmpdir(), "liver-window-default-"));
  try {
    const env = { AGENT_CONSOLE_HOME: home };
    assert.equal(readNewWindow(env), true, "настроек нет");
    writeFileSync(join(home, "settings.json"), JSON.stringify({ language: "en" }));
    assert.equal(readNewWindow(env), true, "о выборе ничего не записано");
    writeNewWindow(env, false);
    assert.equal(readNewWindow(env), false);
    assert.equal(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).language, "en");
    writeNewWindow(env, true);
    assert.equal(readNewWindow(env), true);
  } finally { removeTestDir(home); }
});

test("панель: выбор окна хранится, вид страницы — отдельно, до самой передачи; открыть заново — не посреди обновления", async () => {
  const home = mkdtempSync(join(tmpdir(), "liver-window-choice-"));
  try {
    const env = { AGENT_CONSOLE_HOME: home, DISPLAY: ":0" };
    const world = { updating: false, reopened: 0, status: { state: "ready" }, fix: null };
    const { routes } = createWindowShell({ env, tr: (key) => key, platform: "linux", failed: () => {} },
      { windowShell: { ensure: async () => ({}), status: () => world.status }, updating: () => world.updating, reopen: async () => { world.reopened += 1; }, tray: async ({ platform }) => platform !== "linux", sandbox: () => world.fix });
    const call = (method, path, body) => routes.find(([m, re]) => m === method && re.test(path))[2](body);
    assert.deepEqual(call("GET", "/api/window"), { state: "ready", working: false, on: true, canReopen: true });
    assert.throws(() => call("PUT", "/api/window", { on: "yes" }), { status: 400 });
    assert.equal(readWindowView(env), null);
    assert.equal(call("PUT", "/api/window", { on: false }).on, false);
    assert.equal(call("PUT", "/api/window", { on: true }).on, true);
    const { stamp } = call("POST", "/api/window/view", { view: { "liver.side.mini": "1", ac_collapsed: '["a"]', ac_csrf: "secret", "liver.x": 5 } });
    assert.deepEqual(readWindowView(env), { stamp, values: { "liver.side.mini": "1", ac_collapsed: '["a"]' } }, "только ключи вида");
    assert.equal(call("POST", "/api/window/view", {}).stamp, null);
    call("PUT", "/api/window", { on: false });
    assert.equal(call("GET", "/api/window").on, false, "назад — одним действием");
    assert.deepEqual(await call("POST", "/api/window/reopen"), { ok: true });
    assert.deepEqual(await call("GET", "/api/window/tray"), { shown: false });
    world.status = { state: "failed", reason: "sandbox", detail: "no page sandbox: bwrap" };
    assert.equal(call("GET", "/api/window").command, webviewCommand("linux"), "системе не хватает программ песочницы");
    world.fix = ["a", "b"];
    assert.equal(call("GET", "/api/window").command, "a\nb", "системе не хватает профиля AppArmor");
    world.updating = true;
    await assert.rejects(call("POST", "/api/window/reopen"), { status: 409 });
    assert.equal(world.reopened, 1);
  } finally { removeTestDir(home); }
});

const VIEW_CODE = readFileSync(new URL("../web-panel/public/window-view.js", import.meta.url), "utf8");
/** Открыть страницу: given — вид с сервера, stored — хранилище этого окна, keep — выбрано новое окно. */
const openPage = (given, stored, { app = true, agent = "LiverShell/1 Electron/0", keep = false } = {}) => {
  const store = { ...stored };
  Object.defineProperties(store, Object.fromEntries(Object.entries({
    getItem: (key) => (Object.hasOwn(store, key) ? store[key] : null), setItem: (key, value) => { store[key] = String(value); }, removeItem: (key) => { delete store[key]; },
  }).map(([name, value]) => [name, { value, enumerable: false }])));
  const page = { IN_LIVER_APP: app, navigator: { userAgent: agent }, localStorage: store, document: { getElementById: () => ({ content: { textContent: JSON.stringify({ view: given, keep }) } }) },
    polls: [], posts: [], request: async (_method, path, body) => { page.posts.push([path, { ...body.view }]); return { stamp: `s${page.posts.length + 1}` }; } };
  page.LiverPolls = { every: (_ms, run) => page.polls.push(run), watch: (run) => page.polls.push(run) };
  vm.runInNewContext(`${VIEW_CODE}; this.sent = windowView(); this.fresh = IN_NEW_WINDOW;`, page);
  Object.defineProperty(page, "store", { value: store });
  return Object.defineProperty({ store: { ...store }, sent: { ...page.sent }, fresh: page.fresh }, "page", { value: page });
};

test("страница: вид прежнего окна берётся один раз; во вкладке браузера — нет; ключи те же, что у сервера", () => {
  assert.ok(VIEW_CODE.includes(`const VIEW_KEY = ${VIEW_KEY};`));
  const open = openPage;
  const given = { stamp: "s1", values: { "liver.side.mini": "1", ac_csrf: "x" } };
  const taken = open(given, { "liver.drawer.open": "1", other: "o" });
  assert.deepEqual(taken, { store: { other: "o", "liver.side.mini": "1", ac_view_stamp: "s1" }, sent: { "liver.side.mini": "1" }, fresh: true });
  const later = { "liver.side.mini": "0", ac_view_stamp: "s1" };
  assert.deepEqual(open(given, later).store, later, "своё, что выбрали потом, не затирается");
  assert.deepEqual(open(given, {}, { app: false, agent: "Chrome/1" }), { store: {}, sent: {}, fresh: false });
  assert.deepEqual(open(null, later).store, later);
  assert.equal(taken.page.polls.length, 0, "выбрано прежнее — отдавать вид некому");
});

test("страница: пока выбрано новое окно, сервер знает вид до последней минуты — и тогда, когда окно упадёт", async () => {
  const { page } = openPage(null, { "liver.side.mini": "1" }, { keep: true });
  const [every, onVisibility] = page.polls;
  await every();
  await every();
  assert.deepEqual(page.posts, [["/api/window/view", { "liver.side.mini": "1" }]], "не изменился — не отдаётся");
  page.store.setItem("liver.side.mini", "0");
  onVisibility(true);
  onVisibility(false);
  await new Promise((later) => { setTimeout(later, 5); });
  assert.deepEqual(page.posts[1], ["/api/window/view", { "liver.side.mini": "0" }], "окно убрали — сразу");
  assert.equal(page.store.ac_view_stamp, "s3", "свой же вид обратно не берётся");
});

test("панель: ставит при запуске, без сети повторяет, обновлению не мешает; «Проверить снова» — заново", async () => {
  const world = { updating: false, result: { state: "failed", reason: "download", detail: "offline" }, asked: [], later: [] };
  const windowShell = { ensure: async (options) => { world.asked.push(options); return world.result; }, status: () => world.result };
  const panel = createWindowShell({ env: { AGENT_CONSOLE_HOME: join(tmpdir(), "liver-no-such-panel") }, tr: (key) => key, platform: "linux", failed: (where, text) => assert.fail(`${where}: ${text}`) },
    { windowShell, updating: () => world.updating, later: (fn) => { world.later.push(fn); return null; } });
  const route = (method, path) => panel.routes.find(([m, re]) => m === method && re.test(path))[2];
  panel.start();
  assert.ok(route("GET", "/api/window")().working);
  const settled = async () => { while (route("GET", "/api/window")().working) await new Promise((later) => { setTimeout(later, 5); }); };
  const asked = () => world.asked.map(({ signal, ...options }) => options);
  await settled();
  assert.deepEqual(asked(), [{ fresh: false, clean: true }]);
  assert.equal(world.later.length, 1, "нет сети — повтор");
  assert.deepEqual(route("GET", "/api/window")(), { state: "failed", working: false, on: true, canReopen: false, reason: "download", detail: "offline", command: null });
  world.updating = true;
  world.later.pop()();
  await panel.forUpdate.hold();
  assert.equal(world.asked.length, 1, "идёт обновление — оно ставит само");
  world.updating = false;
  world.result = { state: "failed", reason: "library", detail: "x" };
  panel.forUpdate.resume();
  await settled();
  assert.equal(world.asked.length, 2);
  assert.equal(world.later.length, 0, "не из-за сети — сам не повторяет");
  assert.equal(route("GET", "/api/window")().command, webviewCommand("linux"));
  assert.ok(route("POST", "/api/window/check")().working);
  await settled();
  assert.deepEqual(asked().at(-1), { fresh: true, clean: true });
  // Идущую доставку обновление отменяет; не встало — она начинается снова, хотя прежняя ещё сворачивалась.
  let end = null;
  windowShell.ensure = (options) => { world.asked.push(options); return new Promise((done) => { end = done; options.signal.addEventListener("abort", () => done({ state: "cancelled" })); }); };
  route("POST", "/api/window/check")();
  const before = world.asked.length;
  const held = panel.forUpdate.hold();
  assert.ok(world.asked.at(-1).signal.aborted);
  panel.forUpdate.resume();
  await held;
  while (world.asked.length === before) await new Promise((later) => { setTimeout(later, 5); });
  assert.ok(!world.asked.at(-1).signal.aborted);
  end({ state: "ready" });
  await settled();
  world.result = { state: "failed", reason: "unknown-to-this-version" };
  assert.equal(route("GET", "/api/window")().reason, "failed");
  world.result = { state: "ready", engine: "1" };
  assert.deepEqual(route("GET", "/api/window")(), { state: "ready", working: false, on: true, canReopen: false });
});
