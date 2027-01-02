// Права администратора для Liver на Windows (console-core/platform/elevation.mjs,
// console-core/elevation.mjs, web-panel/server-elevation.mjs, install/elevation.mjs).
// Всё — на подставных функциях: ни окна UAC, ни настоящей задачи Планировщика заданий.
// Настоящие задачи настоящей программой — tests/test-shell-tasks.mjs.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DECLINED, TASK_FOLDER, VIA_TASK_ARG, applyTasks, deleteTask, elevationSupported, encodePlan, legacyAutostartLink, markStarted, parseTask, parseToken, queryTask, readToken, runTask, spawnAsync, startedMarkFile, taskAbsent, taskNames, waitStarted } from "../console-core/platform/elevation.mjs";
import { elevationFacts, elevationFactsSoon, elevationOff, elevationState, launchDecision, refusalText, relaunchTarget, relaunchThroughTask, removeTasks, setAutostartTask, setElevation, tasksPlan } from "../console-core/elevation.mjs";
import { readRunAsAdmin, translator, writeRunAsAdmin } from "../console-core/i18n.mjs";
import { taskProgram } from "../console-core/task-program.mjs";
import { runElevationCommand } from "../install/elevation.mjs";
import { createElevation } from "../web-panel/server-elevation.mjs";

const SID = "S-1-5-21-111-222-333-1001";
const APP = "C:\\Program Files\\Liver\\app\\desktop";
const ELECTRON = `${APP}\\node_modules\\electron\\dist\\electron.exe`;
const whoami = (level, admin = true) => [`"pc\\user","${SID}"`, '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
  ...(admin ? ['"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"'] : []),
  `"Mandatory Label\\Level","Label","S-1-16-${level}",""`].join("\r\n");

/** Ответ schtasks /query /xml — то, что из него читается. */
const taskXml = ({ level = "HighestAvailable", enabled = true, args = `"${APP}" ${VIA_TASK_ARG}` } = {}) => [
  '<?xml version="1.0" encoding="UTF-16"?>', '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
  "  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>",
  `  <Principals><Principal id="Author"><UserId>${SID}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>${level}</RunLevel></Principal></Principals>`,
  `  <Settings><Enabled>${enabled}</Enabled><Hidden>false</Hidden></Settings>`,
  `  <Actions Context="Author"><Exec><Command>${ELECTRON}</Command><Arguments>${args.replaceAll('"', "&quot;")}</Arguments></Exec></Actions>`, "</Task>"].join("\r\n");

/** Песочница тестов выключает права (LIVER_ELEVATION=off); проверкам решений с подставными функциями — включить на время. */
function withElevationOn(fn) {
  const saved = process.env.LIVER_ELEVATION;
  delete process.env.LIVER_ELEVATION;
  return Promise.resolve().then(fn).finally(() => { if (saved === undefined) delete process.env.LIVER_ELEVATION; else process.env.LIVER_ELEVATION = saved; });
}

function withHome(fn) {
  const root = mkdtempSync(join(tmpdir(), "liver-elevation-"));
  const env = { AGENT_CONSOLE_HOME: join(root, "panel") };
  return Promise.resolve(fn({ root, env })).finally(() => removeTestDir(root));
}

/** Подставной Windows: маркер и задачи в памяти, вызовы — списком. */
function fakeWindows({ token = { sid: SID, elevated: false, adminCapable: true }, tasks = {}, runOk = true, started = true, apply = { ok: true }, legacy = null, stubborn = [], unread = false } = {}) {
  const calls = [];
  return {
    calls, tasks,
    deps: {
      readToken: () => token,
      waitStarted: (name) => { calls.push(["wait", name]); return started; },
      queryTask: (name) => tasks[name] ?? null,
      runTask: (name) => { calls.push(["run", name]); return runOk; },
      applyTasks: async (plan, options) => { calls.push(["apply", plan, options]); return apply; },
      taskAbsent: (name) => !tasks[name] && !unread,
      dropTasks: async (names, options) => { if (stubborn.includes("broken")) throw new Error("spawn UNKNOWN"); calls.push(["drop", names, options]); for (const name of names) if (!stubborn.includes("program")) delete tasks[name]; },
      deleteTask: (name) => { calls.push(["delete", name]); if (!stubborn.includes("windows")) delete tasks[name]; },
      legacyLink: () => legacy,
      removeFile: (path) => calls.push(["remove-file", path]),
    },
  };
}
const highest = { highest: true, enabled: true, viaTask: true, userId: SID };
const least = { highest: false, enabled: true, viaTask: true, userId: SID };
const user = { sid: SID, elevated: false, adminCapable: true };
const admin = { sid: SID, elevated: true, adminCapable: true };

test("только Windows: на macOS и Linux прав администратора для панели нет", () => {
  assert.equal(elevationSupported("win32"), true);
  assert.equal(elevationSupported("darwin"), false);
  assert.equal(elevationSupported("linux"), false);
});

test("маркер процесса — по SID из whoami: уровень целостности и группа «Администраторы» на любом языке", () => {
  assert.deepEqual(parseToken(whoami(8192)), { sid: SID, elevated: false, adminCapable: true });
  assert.deepEqual(parseToken(whoami(12288)), { sid: SID, elevated: true, adminCapable: true });
  assert.deepEqual(parseToken(whoami(16384)), { sid: SID, elevated: true, adminCapable: true });
  assert.deepEqual(parseToken(whoami(8192, false)), { sid: SID, elevated: false, adminCapable: false }, "обычный пользователь");
  assert.equal(parseToken(""), null);
  assert.equal(parseToken('"x","S-1-1-0"\r\n"l","S-1-16-12288"'), null, "первый SID — не пользователь");
  assert.equal(parseToken(`"x","${SID}"`), null, "нет метки целостности — не знаем");
  const entra = "S-1-12-1-111-222-333-444";
  assert.equal(parseToken(whoami(12288).replace(SID, entra))?.sid, entra, "учётная запись Microsoft Entra ID");
  assert.equal(readToken({ run: () => { throw new Error("no whoami"); } }), null, "whoami не запустился — null, а не исключение");
  let seen = null;
  readToken({ run: (program, args) => { seen = [program, args]; return whoami(8192); } });
  // Полный путь System32 известен только на Windows; на macOS и Linux — само имя.
  if (process.platform === "win32") assert.match(seen[0], /System32\\whoami\.exe$/i, "полным путём");
  assert.deepEqual(seen[1], ["/user", "/groups", "/fo", "csv", "/nh"]);
});

test("имена задач — от человека и пути папки программы, в папке задач Liver; у другой папки или человека — свои", () => {
  const a = taskNames(APP, SID);
  assert.ok(a.main.startsWith(TASK_FOLDER) && a.logon === `${a.main}-logon`);
  assert.match(a.main, /^\\Liver\\Liver-[0-9a-f]{10}$/);
  assert.deepEqual(taskNames(APP.toUpperCase(), SID), a, "регистр пути не важен");
  assert.notEqual(taskNames(`${APP}2`, SID).main, a.main);
  assert.notEqual(taskNames(APP, "S-1-5-21-111-222-333-1002").main, a.main, "другой пользователь компьютера");
});

test("что задача делает — по ответу schtasks: кириллица в нём искажена, и путь не сверяется", () => {
  assert.deepEqual(parseTask(taskXml()), highest);
  assert.deepEqual(parseTask(taskXml({ level: "LeastPrivilege", enabled: false })), { highest: false, enabled: false, viaTask: true, userId: SID });
  assert.deepEqual(parseTask(taskXml({ args: "x" })), { ...highest, viaTask: false }, "чужая задача — без нашего аргумента");
  assert.equal(parseTask("ОШИБКА: задача не найдена"), null);
});

test("schtasks — полным путём; нет задачи — null; запуск — успех по коду выхода", () => {
  const seen = [];
  const run = (status, stdout = "") => (program, args, options) => { seen.push([program, args, options.windowsHide]); return { status, stdout }; };
  const xml = taskXml();
  assert.deepEqual(queryTask("\\Liver\\x", { run: run(0, xml) }), highest);
  assert.equal(queryTask("\\Liver\\x", { run: run(1) }), null);
  assert.equal(runTask("\\Liver\\x", { run: run(0) }), true);
  assert.equal(runTask("\\Liver\\x", { run: run(1) }), false);
  assert.ok(seen.every(([program, , hide]) => (process.platform !== "win32" || /System32\\schtasks\.exe$/i.test(program)) && hide === true));
  assert.deepEqual(seen[0][1], ["/query", "/tn", "\\Liver\\x", "/xml"]);
  assert.deepEqual(seen[2][1], ["/run", "/tn", "\\Liver\\x"]);
});

test("applyTasks: план — внутри командной строки; без прав — сначала сама, отказ — окно UAC, и его ждут без срока; код — словом", async () => {
  const runs = [];
  const run = (codes) => async (program, args, options) => { runs.push({ program, args, timeout: options.timeout }); return { status: codes.shift(), stderr: "said\n" }; };
  const create = [{ name: "\\Liver\\Liver-a", description: "Пётр’s \"task\"" }];
  const apply = (codes, options = {}) => applyTasks({ create }, { liver: "C:\\Liver.exe", ask: run(codes), ...options });
  assert.deepEqual(await apply([0]), { ok: true });
  const plan = encodePlan({ create, remove: [] });
  assert.deepEqual(runs, [{ program: "C:\\Liver.exe", args: ["--tasks", plan], timeout: 60_000 }]);
  assert.match(plan, /^[0-9a-f]+$/);
  assert.deepEqual(JSON.parse(Buffer.from(plan, "hex").toString("utf8")), { create, remove: [] });
  runs.length = 0;
  const steps = [];
  assert.deepEqual(await apply([0x80070005, 0], { elevate: true, onStep: (step) => steps.push(step) }), { ok: true });
  assert.deepEqual(runs.map(({ args, timeout }) => [args[0], timeout]), [["--tasks", 60_000], ["--tasks-as-admin", 0]]);
  assert.deepEqual(steps, ["answer"]);
  runs.length = 0;
  assert.deepEqual(await apply([1]), { ok: false, reason: "failed", code: "1", detail: "said" });
  assert.equal(runs.length, 1, "без elevate окна UAC нет");
  for (const [code, reason, text] of [[DECLINED, "declined", "1223"], [2, "plan", "2"], [0x80070005, "policy", "0x80070005"], [0x800704ec, "policy", "0x800704EC"], [0x8007202b, "policy", "0x8007202B"],
    [0x80041315, "scheduler", "0x80041315"], [0x800706ba, "scheduler", "0x800706BA"], [0xc0000135, "failed", "0xC0000135"]]) {
    assert.deepEqual(await apply([code], { needsAdmin: true }), { ok: false, reason, code: text, detail: "said" });
    for (const lang of ["ru", "en"]) assert.ok(translator(lang).has(`server.elevation.${reason}`), reason);
  }
  const removed = [];
  deleteTask("\\Liver\\Liver-a", { run: (program, args) => removed.push(args) });
  assert.deepEqual(removed, [["/delete", "/tn", "\\Liver\\Liver-a", "/f"]]);
});

test("программу не запустить: испорчена или её нет — отказ с причиной, а не исключение", () => withHome(async ({ root }) => {
  const broken = join(root, "Liver.exe");
  writeFileSync(broken, "not a program");
  for (const program of [broken, join(root, "none.exe")]) {
    const result = await applyTasks({}, { liver: program });
    assert.deepEqual([result.ok, result.reason], [false, "failed"], program);
    assert.match(result.detail, /spawn/, program);
    assert.equal((await spawnAsync(program, [], { timeout: 1000 })).status, 1);
  }
}));

test("задачи нет — только когда Windows так и сказала; «не прочесть» — не «нет»", () => {
  const ask = (status, code = "ENOENT") => taskAbsent("\\Liver\\x", {
    run: (program, args) => { assert.ok(args.includes("/hresult")); return { status }; },
    stat: () => { if (code) throw Object.assign(new Error(code), { code }); },
  });
  assert.deepEqual([0x80070002, 0x80070003, 0, 1, 0x80070005, null].map((status) => ask(status)), [true, true, false, false, false, false]);
  assert.deepEqual(["EPERM", "EACCES", null].map((code) => ask(0x80070003, code)), [false, false, false], "папка закрыта: schtasks говорит «нет пути», а файл есть");
});

test("план с самыми длинными путями Windows помещается в командную строку", () => {
  const long = `C:\\${"я".repeat(255)}`;
  const names = taskNames(APP, SID);
  const plan = tasksPlan({ names, sid: SID, program: long, highest: true, autostart: true, describe: (kind) => translator("ru")(`server.elevation.task_${kind}`) });
  assert.ok(encodePlan(plan).length < 16 * 1024, String(encodePlan(plan).length));
});

test("программа, которая меняет задачи: на месте — сразу; нет — скачать, ещё ставится — подождать; не вышло — чем именно", async () => {
  const ask = (placed, answers, options = {}) => {
    const asked = [];
    return taskProgram({ placed: () => placed.shift() ?? null, ensure: async (given) => { asked.push(given); return answers.length > 1 ? answers.shift() : answers[0]; }, ...options }).then((result) => ({ result, asked }));
  };
  assert.deepEqual(await ask(["L"], []), { result: { program: "L" }, asked: [] });
  const { result, asked } = await ask([null, "L"], [{ state: "busy" }, { state: "unchecked" }]);
  assert.deepEqual([result, asked.length, asked[0].engine, asked[0].judge], [{ program: "L" }, 2, null, false], "движок страниц ей не нужен, окно не открывается");
  let waits = 0;
  await ask(["L"], [], { onWait: () => { waits += 1; } });
  assert.equal(waits, 0);
  await ask([null, "L"], [{ state: "unchecked" }], { onWait: () => { waits += 1; } });
  assert.equal(waits, 1, "придётся ждать — об этом сказано");
  assert.deepEqual((await ask([], [{ state: "busy" }], { busyMs: 50 })).result, { reason: "program_busy" });
  for (const answer of [{ state: "failed", reason: "download" }, { state: "failed", reason: "absent" }, { state: "cancelled" }]) assert.deepEqual((await ask([], [answer])).result, { reason: "program_download" });
  assert.deepEqual((await ask([], [{ state: "failed", reason: "disk", detail: "EPERM" }])).result, { reason: "program_failed", detail: "disk: EPERM" });
  for (const lang of ["ru", "en"]) for (const reason of ["program_busy", "program_download", "program_failed"]) assert.ok(translator(lang).has(`server.elevation.${reason}`), reason);
});

test("метка «программа задачи поднялась»: ждать только свежую; нет — false к сроку", () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-started-"));
  try {
    const name = "\\Liver\\Liver-a";
    let clock = 1000;
    const timing = { dir, now: () => clock, sleep: (ms) => { clock += ms; } };
    assert.equal(waitStarted(name, 1000, { ...timing, timeoutMs: 1000 }), false, "метки нет");
    markStarted(name, { dir, now: 500 });
    assert.equal(waitStarted(name, 1000, { ...timing, timeoutMs: 1000 }), false, "старая метка не считается");
    markStarted(name, { dir, now: 5000 });
    assert.equal(waitStarted(name, 4000, { ...timing, timeoutMs: 1000 }), true);
    assert.notEqual(startedMarkFile(name, dir), startedMarkFile(`${name}-logon`, dir));
  } finally { removeTestDir(dir); }
});

test("решение запуска: через задачу — только когда права нужны другие, задача наша и даёт их; запуск задачей — никогда", () => {
  assert.equal(launchDecision({ wanted: true, token: user, task: highest }), "task");
  assert.equal(launchDecision({ wanted: true, token: user, task: highest, viaTask: true }), "stay", "задача у обычного пользователя не повышает — без круга");
  assert.equal(launchDecision({ wanted: true, token: admin, task: highest }), "stay", "уже с правами");
  assert.equal(launchDecision({ wanted: true, token: user, task: null }), "stay", "задачи нет — без прав, «Настройки» скажут");
  assert.equal(launchDecision({ wanted: true, token: user, task: least }), "stay", "задача без наивысших прав — не поможет");
  assert.equal(launchDecision({ wanted: true, token: user, task: { ...highest, enabled: false } }), "stay");
  assert.equal(launchDecision({ wanted: true, token: user, task: { ...highest, viaTask: false } }), "stay", "чужая задача с тем же именем");
  assert.equal(launchDecision({ wanted: true, token: { ...user, adminCapable: false }, task: highest }), "stay", "не администратор");
  assert.equal(launchDecision({ wanted: true, token: user, task: { ...highest, userId: "S-1-5-21-9-9-9-1002" } }), "stay", "задача другого человека");
  assert.equal(launchDecision({ wanted: true, token: null, task: highest }), "stay", "маркер не прочесть — как есть");
  assert.equal(launchDecision({ wanted: false, token: user, task: highest }), "stay", "выключено и без прав");
  assert.equal(launchDecision({ wanted: false, token: admin, task: least }), "task", "выключено, а процесс с правами — через задачу без них");
  assert.equal(launchDecision({ wanted: false, token: admin, task: highest }), "stay", "задача ещё с правами — не помогла бы");
});

test("что сказать в «Настройках»: каждое состояние", () => {
  const st = (wanted, token, task, supported = true) => elevationState({ supported, wanted, token, task });
  assert.equal(st(true, admin, highest, false), "unsupported");
  assert.equal(st(true, null, highest), "unknown");
  assert.equal(st(true, admin, highest), "on");
  assert.equal(st(true, user, highest), "restart");
  assert.equal(st(true, user, null), "missing");
  assert.equal(st(true, user, least), "missing");
  assert.equal(st(true, { ...user, adminCapable: false }, null), "no_admin");
  assert.equal(st(true, user, { ...highest, userId: "S-1-5-21-9-9-9-1002" }), "missing", "чужая задача");
  assert.equal(st(false, user, highest), "off");
  assert.equal(st(false, admin, least), "off_pending");
  const keys = translator("ru");
  for (const state of ["on", "off", "missing", "restart", "no_admin", "off_pending", "unknown"]) assert.ok(keys.has(`settings.elevation.state_${state}`), state);
});

test("выключатель: по умолчанию включён; LIVER_ELEVATION=off (песочница тестов) выключает всё", async () => {
  await withHome(async ({ env }) => {
    assert.equal(readRunAsAdmin(env), true);
    assert.equal(elevationOff({}), true, "песочница тестов выключила права у самого процесса");
    const win = fakeWindows({ tasks: { [taskNames(APP, SID).main]: highest } });
    assert.equal(relaunchTarget({ appDir: APP, env, platform: "win32", deps: win.deps }), null, "под песочницей — никогда через задачу");
    assert.equal(elevationFacts({ appDir: APP, env, platform: "win32", deps: win.deps }).supported, false);
    assert.equal((await setElevation(true, { appDir: APP, program: ELECTRON, env, platform: "win32", deps: win.deps })).reason, "unsupported");
    assert.deepEqual(win.calls, [], "задачи не тронуты");
    await withElevationOn(() => {
      assert.equal(elevationOff({ LIVER_ELEVATION: "OFF" }), true);
      assert.equal(elevationOff({}), false);
    });
  });
});

test("запуск через задачу: обычная — задача запуска, автозапуск — задача входа; сбой — работать как есть", async () => {
  await withElevationOn(() => withHome(async ({ env }) => {
    const names = taskNames(APP, SID);
    const go = (deps, extra = {}) => relaunchThroughTask({ appDir: APP, env, callerEnv: {}, platform: "win32", deps, ...extra });
    const win = fakeWindows({ tasks: { [names.main]: highest } });
    assert.equal(go(win.deps), true);
    assert.deepEqual(win.calls, [["run", names.main], ["wait", names.main]], "выйти — только когда программа задачи поднялась");
    assert.equal(go(win.deps, { hidden: true }), false, "нет задачи входа — автозапуск без окна, как есть");
    win.tasks[names.logon] = highest;
    assert.equal(go(win.deps, { hidden: true }), true);
    assert.deepEqual(win.calls.at(-1), ["wait", names.logon]);
    assert.equal(go(win.deps, { viaTask: true }), false);
    assert.equal(go(win.deps, { platform: "linux" }), false);
    assert.equal(go(win.deps, { callerEnv: { AGENT_CONSOLE_HOME: "D:\\other" } }), false, "подменённые пути данных задача не унесёт — как есть");
    const lines = [];
    const broken = fakeWindows({ tasks: { [names.main]: highest }, runOk: false });
    assert.equal(go(broken.deps, { log: (l) => lines.push(l) }), false, "задача не запустилась — как есть");
    const silent = fakeWindows({ tasks: { [names.main]: highest }, started: false });
    assert.equal(go(silent.deps, { log: (l) => lines.push(l) }), false, "запущена, а программа не поднялась — как есть: окно будет");
    const throwing = { ...broken.deps, readToken: () => { throw new Error("boom"); } };
    assert.equal(go(throwing, { log: (l) => lines.push(l) }), false, "исключение — как есть, программа запускается");
    assert.equal(lines.length, 3);
  }));
});

test("включить и выключить: задачи одной командой, окно UAC — только когда без него нельзя, выключатель — после успеха", async () => {
  await withElevationOn(() => withHome(async ({ env }) => {
    const names = taskNames(APP, SID);
    const opts = (deps, extra = {}) => ({ appDir: APP, program: ELECTRON, env, platform: "win32", deps, ...extra });
    const user = fakeWindows();
    assert.deepEqual(await setElevation(true, opts(user.deps)), { ok: true });
    const [, plan, options] = user.calls[0];
    assert.deepEqual(plan.create.map((c) => c.name), [names.main]);
    assert.deepEqual(plan.remove, [names.logon], "автозапуска не было — задачи входа нет");
    assert.equal(plan.create[0].highest, true);
    assert.deepEqual(options, { elevate: true, needsAdmin: true }, "наивысшие права без повышенного процесса — сразу окно UAC");
    assert.equal(readRunAsAdmin(env), true);

    const done = fakeWindows({ tasks: { [names.main]: highest } });
    assert.deepEqual(await setElevation(true, opts(done.deps)), { ok: true });
    assert.deepEqual(done.calls, [], "задачи уже такие — окна UAC нет");

    const adminWin = fakeWindows({ token: admin, tasks: { [names.logon]: highest } });
    assert.deepEqual(await setElevation(false, opts(adminWin.deps)), { ok: true });
    assert.deepEqual(adminWin.calls[0][1].create.map((c) => c.name), [names.main, names.logon], "автозапуск сохранён");
    assert.ok(adminWin.calls[0][1].create.every((c) => c.highest === false));
    assert.deepEqual(adminWin.calls[0][2], { elevate: true, needsAdmin: false });
    assert.equal(readRunAsAdmin(env), false);
    const bare = fakeWindows();
    assert.deepEqual(await setElevation(false, opts(bare.deps)), { ok: true });
    assert.deepEqual(bare.calls, [], "выключить, когда задач нет, — только выключатель, задачи не создаются");

    const declined = fakeWindows({ apply: { ok: false, reason: "declined", code: "1223" } });
    assert.deepEqual(await setElevation(true, opts(declined.deps)), { ok: false, reason: "declined", code: "1223" });
    assert.equal(readRunAsAdmin(env), false, "«Нет» в окне Windows — выключатель не тронут");
    const missing = fakeWindows({ apply: { ok: false, reason: "program_failed", detail: "disk" } });
    assert.deepEqual(await setElevation(true, opts(missing.deps)), { ok: false, reason: "program_failed", detail: "disk" }, "программы нет — её причина");
    const asked = join(env.AGENT_CONSOLE_HOME, "runtime", "elevation-asked.json");
    assert.equal(existsSync(asked), false, "ответ получен — вопроса больше нет");
    const plain = fakeWindows({ token: { ...user, adminCapable: false } });
    assert.equal((await setElevation(true, opts(plain.deps))).reason, "no_admin");
    assert.deepEqual(plain.calls, [], "не администратор — задачи не трогаются");
    assert.equal((await setElevation(true, opts({ ...plain.deps, readToken: () => null }))).reason, "unknown");

    const auto = fakeWindows();
    assert.deepEqual(await setAutostartTask(true, opts(auto.deps)), { ok: true });
    const autoDone = fakeWindows({ tasks: { [names.main]: least, [names.logon]: least } });
    await setAutostartTask(true, opts(autoDone.deps));
    assert.deepEqual(autoDone.calls, [], "автозапуск уже такой — ничего");
    assert.deepEqual(auto.calls[0][1].create.map((c) => c.name), [names.main, names.logon]);
    assert.deepEqual(auto.calls[0][1].create.map((c) => c.logon), [false, true]);
    assert.equal(auto.calls[0][1].create[1].highest, false, "выключатель выключен — автозапуск без прав и без окна UAC");
    assert.deepEqual(auto.calls[0][2], { elevate: true, needsAdmin: false });

    const legacy = fakeWindows({ legacy: "C:\\Startup\\Агенты (фон).lnk" });
    await setElevation(true, opts(legacy.deps));
    assert.deepEqual(legacy.calls[0][1].create.map((c) => c.name), [names.main, names.logon], "прежний ярлык автозагрузки — автозапуск задачей входа");
    assert.deepEqual(legacy.calls[1], ["remove-file", "C:\\Startup\\Агенты (фон).lnk"], "ярлык убран: он поднял бы панель без прав");
    const legacyNo = fakeWindows({ legacy: "C:\\x.lnk", apply: { ok: false, reason: "declined" } });
    await setElevation(true, opts(legacyNo.deps));
    assert.ok(!legacyNo.calls.some((c) => c[0] === "remove-file"), "задачи не встали — ярлык остаётся");

    const none = fakeWindows();
    assert.deepEqual(await removeTasks({ appDir: APP, env, platform: "win32", deps: none.deps }), { ok: true });
    assert.deepEqual(none.calls, [], "задач нет — окна UAC нет");
    const remove = async (stubborn, tasks = { [names.main]: highest }, unread = false) => {
      const world = fakeWindows({ tasks, stubborn, unread });
      return [await removeTasks({ appDir: APP, env, platform: "win32", deps: world.deps }), world.calls];
    };
    assert.deepEqual(await remove([]), [{ ok: true }, [["drop", [names.main], { elevate: true }]]]);
    assert.deepEqual(await remove(["program"]), [{ ok: true }, [["drop", [names.main], { elevate: true }], ["delete", names.main]]], "программы нет или она не смогла — удаляет сама Windows");
    const [both, calls] = await remove(["program", "windows"], { [names.main]: highest, [names.logon]: highest });
    assert.deepEqual(both, { ok: false, reason: "left", tasks: `${names.main}, ${names.logon}`, detail: "" });
    assert.equal(calls.length, 3);
    assert.deepEqual(await remove(["broken"]), [{ ok: true }, [["delete", names.main]]], "программа испорчена — удаляет сама Windows");
    const [unread] = await remove(["broken"], {}, true);
    assert.deepEqual(unread, { ok: false, reason: "left_unread", tasks: `${names.main}, ${names.logon}`, detail: "spawn UNKNOWN" }, "прочесть не дали — не сказано, что убраны");
    for (const lang of ["ru", "en"]) {
      for (const result of [both, unread]) assert.ok(refusalText(translator(lang), result).includes(names.main), "человеку названо, что убрать");
      assert.ok(translator(lang).has("server.elevation.left_unknown"));
    }
    assert.equal((await removeTasks({ appDir: APP, env, platform: "win32", deps: { ...fakeWindows().deps, readToken: () => null } })).reason, "left_unknown");
  }));
});

test("панели, которая спрашивала, уже нет, а человек ответил «Да»: выключатель приходит к задачам; «Нет» — не тронут", async () => {
  await withElevationOn(() => withHome(async ({ env }) => {
    const names = taskNames(APP, SID);
    const asked = join(env.AGENT_CONSOLE_HOME, "runtime", "elevation-asked.json");
    const world = fakeWindows({ legacy: "C:\\x.lnk" });
    const read = () => elevationFacts({ appDir: APP, env, platform: "win32", deps: world.deps });
    writeRunAsAdmin(env, false);
    // Панель кончилась, пока окно UAC открыто: вопрос записан, ответа нет.
    void setElevation(true, { appDir: APP, program: ELECTRON, env, platform: "win32", deps: { ...world.deps, applyTasks: () => new Promise(() => {}) } });
    assert.equal(existsSync(asked), true);
    assert.equal(read().wanted, false, "ещё не ответил или «Нет»");
    world.tasks[names.main] = highest;
    assert.equal(read().wanted, false, "план применён не весь");
    world.tasks[names.logon] = highest;
    assert.equal(read().wanted, true);
    assert.equal(readRunAsAdmin(env), true);
    assert.deepEqual(world.calls, [["remove-file", "C:\\x.lnk"]], "прежний ярлык поднял бы панель без прав");
    const soon = { ...world.deps, ownTokenSoon: async () => world.deps.readToken(), readTask: async (name) => world.deps.queryTask(name) };
    assert.deepEqual(await elevationFactsSoon({ appDir: APP, env, platform: "win32", deps: soon }), read(), "серверу — то же, не останавливая его");
    assert.equal(existsSync(asked), false);
    writeRunAsAdmin(env, false);
    writeFileSync(asked, JSON.stringify({ name: "\\Liver\\Liver-other", on: true, autostart: true }));
    assert.equal(read().wanted, false, "вопрос другой копии Liver");
    rmSync(asked);
    assert.equal(read().wanted, false, "вопроса нет — задачи выключателя не меняют");
  }));
});

test("прежний ярлык автозапуска — в «Автозагрузке» профиля", () => {
  assert.equal(legacyAutostartLink({ APPDATA: "C:\\Users\\x\\AppData\\Roaming" }), join("C:\\Users\\x\\AppData\\Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "Агенты (фон).lnk"));
});

test("план задач: описания на языке панели", () => {
  const names = taskNames(APP, SID);
  const plan = tasksPlan({ names, sid: SID, program: ELECTRON, highest: true, autostart: true, describe: (kind) => `Описание ${kind}` });
  assert.deepEqual(plan.create.map((c) => c.description), ["Описание main", "Описание logon"]);
  assert.ok(plan.create.every((c) => c.sid === SID && c.program === ELECTRON && c.enabled));
});

test("«Настройки»: включить — под кодом 2FA и с перезапуском; уже так — ничего; задача в порядке — только перезапуск", async () => {
  const tr = translator("en");
  let facts = { supported: true, wanted: true, token: user, task: null, logon: null };
  const sets = [];
  let restarts = 0;
  let codeAsked = 0;
  const routes = createElevation({ env: {}, tr, platform: "win32" }, {
    elevateIfEnrolled: () => { codeAsked++; },
    restartOnce: async () => { restarts++; },
    elevation: { facts: () => facts, set: async (on) => { sets.push(on); return { ok: true }; } },
  }).routes;
  const call = (method, body) => routes.find(([m]) => m === method)[2](body, [], {});
  assert.deepEqual(await call("GET"), { supported: true, state: "missing", wanted: true, autostart: false, doing: null });
  assert.equal((await call("PUT", { on: true })).restarting, true);
  assert.deepEqual([sets, restarts, codeAsked], [[true], 1, 1]);
  facts = { ...facts, task: highest };
  await call("PUT", { on: true });
  assert.deepEqual([sets, restarts], [[true], 2], "задача даёт права — окна UAC не нужно, только перезапуск");
  facts = { ...facts, token: admin };
  assert.equal((await call("PUT", { on: true })).restarting, false, "уже включено");
  await call("PUT", { on: false });
  assert.deepEqual([sets, restarts, codeAsked], [[true, false], 3, 2], "выключить — без кода");
  // Пока права меняются, карточка говорит, чего ждём; второе нажатие — отказ.
  const logged = [];
  let finish, step;
  facts = { ...facts, wanted: false, token: user, task: null };
  const slow = createElevation({ env: {}, tr, platform: "win32", failed: (...line) => logged.push(line) }, { elevateIfEnrolled: () => {}, restartOnce: async () => {},
    elevation: { facts: () => facts, set: (on, { onStep }) => { step = onStep; return new Promise((done) => { finish = done; }); } } }).routes;
  const [get, put] = ["GET", "PUT"].map((method) => slow.find(([m]) => m === method)[2]);
  const pending = put({ on: true }, [], {});
  assert.equal((await get()).doing, "tasks");
  step("program");
  assert.equal((await get()).doing, "program");
  await assert.rejects(put({ on: true }, [], {}), (error) => error.status === 409 && error.message === tr("server.elevation.busy"));
  finish({ ok: false, reason: "policy", code: "0x80070005", detail: "tasks: denied" });
  await assert.rejects(pending, (error) => error.status === 400 && error.message === tr("server.elevation.policy", { code: "0x80070005" }));
  assert.deepEqual([(await get()).doing, logged], [null, [["elevation", "policy: 0x80070005: tasks: denied"]]], "что ответила система — в журнал");
  for (const lang of ["ru", "en"]) for (const name of ["tasks", "program", "answer"]) assert.ok(translator(lang).has(`settings.elevation.doing_${name}`), name);
  const failing = createElevation({ env: {}, tr, platform: "win32" }, { elevateIfEnrolled: () => {}, restartOnce: async () => {},
    elevation: { facts: () => ({ ...facts, wanted: false, token: user }), set: async () => ({ ok: false, reason: "declined" }) } }).routes;
  await assert.rejects(failing.find(([m]) => m === "PUT")[2]({ on: true }, [], {}), (error) => error.status === 409 && error.message === tr("server.elevation.declined"));
  const off = createElevation({ env: {}, tr, platform: "linux" }, { elevateIfEnrolled: () => {}, restartOnce: async () => {}, elevation: { facts: () => ({ supported: false }), set: async () => ({ ok: true }) } }).routes;
  assert.equal((await off.find(([m]) => m === "GET")[2]()).supported, false);
});

test("командная строка: on, off, status, autostart, remove; не Windows — код 3; неверная команда — 2", async () => {
  const done = [];
  const facts = { supported: true, wanted: true, token: user, task: null, logon: null };
  const ops = {
    elevationFacts: () => facts,
    setElevation: async (on, options) => { done.push(["set", on, options.program]); return { ok: true }; },
    setAutostartTask: async (on) => { done.push(["autostart", on]); return on ? { ok: true } : { ok: false, reason: "declined" }; },
    removeTasks: async () => { done.push(["remove"]); return { ok: true }; },
  };
  const out = [];
  const run = (argv, extra = {}) => runElevationCommand(argv, { appDir: APP, platform: "win32", t: translator("en"), log: (l) => out.push(l), fail: (l) => out.push(`! ${l}`), ops, ...extra });
  assert.equal(await run(["on"]), 0);
  assert.ok(out.some((l) => l === translator("en")("install.elevation.asking")), "перед окном UAC — объяснение");
  assert.equal(await run(["off"]), 0);
  assert.equal(await run(["status"]), 0);
  assert.equal(await run(["autostart", "on"]), 0);
  assert.equal(await run(["autostart", "off"]), 1, "отказ — код 1 и причина");
  assert.equal(await run(["remove"]), 0);
  assert.equal(await run(["nonsense"]), 2);
  assert.equal(await run(["on"], { ops: { ...ops, elevationFacts: () => ({ supported: false }) } }), 3);
  assert.deepEqual(done.map((d) => d.slice(0, 2)), [["set", true], ["set", false], ["autostart", true], ["autostart", false], ["remove"]]);
  assert.match(done[0][2], /electron\.exe$/);
});
