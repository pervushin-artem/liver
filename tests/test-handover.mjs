// Передача окна своей оболочке: знаки и сроки (desktop/handover.mjs), вход оболочки с воротами обновления
// (shell/host.mjs), повторное открытие другим окном (web-panel/reopen-window.mjs). Вместо оболочки — Node со
// сценарием теста: окон здесь нет. Настоящая передача из установленной программы — tools/check-package.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runsShellWindow, shellProgramIn } from "../console-core/platform/window-shell.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { forgetWindowRun } from "../console-core/window-mark.mjs";
import { createWindowRuns } from "../console-core/window-runs.mjs";
import { awake, handOverWindow, openShellWindow, readyShell } from "../desktop/handover.mjs";
import { PROTOCOL } from "../shell/host.mjs";
import { reopenWindow } from "../web-panel/reopen-window.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

async function inDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "liver-handover-"));
  try { return await fn(dir); } finally { removeTestDir(dir); }
}

/** Оболочка-сценарий: код получает mark(строка) и stay() — остаться жить. → итог и жив ли сценарий. */
const play = (code, options = {}) => inDir(async (dir) => {
  const script = join(dir, "shell.cjs");
  const pidFile = join(dir, "pid");
  writeFileSync(script, `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    const mark = (word) => fs.appendFileSync(process.env.LIVER_WINDOW_HANDOVER, word + "\\n"); const stay = () => setInterval(() => {}, 1000);
    ${code}`);
  const failure = await openShellWindow({ program: process.execPath, folder: script, limitMs: 20_000, settleMs: 500, ...options });
  const pid = Number(readFileSync(pidFile, "utf8"));
  const alive = pidAlive(pid);
  if (alive) process.kill(pid, "SIGKILL");
  for (let i = 0; i < 100 && pidAlive(pid); i++) await new Promise((later) => { setTimeout(later, 50); });
  return { failure, alive };
});

test("окно живо: показано и не упало сразу; вторая копия передала команду и вышла", async () => {
  assert.deepEqual(await play('mark("start"); mark("login"); mark("shown"); stay();'), { failure: null, alive: true });
  assert.deepEqual(await play('if (process.argv.includes("--hidden")) mark("shown"); stay();', { hidden: true }), { failure: null, alive: true });
  assert.equal((await play("process.exit(0);")).failure, null);
  assert.equal((await play('mark("shown"); process.exit(0);')).failure, null, "человек сразу закрыл программу");
  assert.deepEqual(await play('mark("shown"); stay();', { settleMs: 600_000, hurry: () => true }), { failure: null, alive: true }, "значок нажали ещё раз — не ждать");
});

test("окна нет: вышла с ошибкой, сказала «broken», молчит, упала после показа — причина и её вид, программа завершена", async () => {
  assert.deepEqual(await play("process.exit(3);"), { failure: { reason: "exit code 3", kind: "unopened" }, alive: false });
  assert.deepEqual(await play('mark("shown"); setTimeout(() => process.exit(5), 1000);', { settleMs: 20_000 }), { failure: { reason: "exit code 5", kind: "crash" }, alive: false });
  await inDir(async (profile) => {
    const code = `fs.writeFileSync(${JSON.stringify(join(profile, "open.json"))}, JSON.stringify({ pid: process.pid, failure: "no web engine" })); process.exit(1);`;
    assert.deepEqual((await play(code, { profile })).failure, { reason: "no web engine", kind: "unopened" }, "причина — словами программы");
    assert.equal((await play("process.exit(1);", { profile })).failure.reason, "exit code 1", "метка другого запуска — не о нём");
  });
  for (const lasting of [false, true]) {
    for (const end of ["stay();", "process.exit(0);"]) {
      const result = await play(`mark("login"); mark("broken " + JSON.stringify({ reason: "no WebView", lasting: ${lasting} })); ${end}`);
      assert.deepEqual(result, { failure: { reason: "no WebView", kind: lasting ? "lasting" : "unopened" }, alive: false }, end);
    }
  }
  assert.deepEqual(await play('mark("login"); stay();', { limitMs: 8_000 }), { failure: { reason: "no window in 8 s: login", kind: "unopened" }, alive: false });
  const absent = await openShellWindow({ program: join(tmpdir(), "liver-no-such-program"), folder: "x" });
  assert.match(absent.reason, /ENOENT/);
  assert.equal(absent.kind, "lasting", "программы нет");
});

test("срок окна: сон компьютера в него не входит", () => {
  const moments = [0, 400, 900, 7_200_900, 7_201_000];
  const waited = awake(() => moments.shift());
  assert.deepEqual([waited(), waited(), waited(), waited()], [400, 900, 1_900, 2_000]);
});

/** Учёт открытий на временном профиле: мир — часы, метка программы окна и что записано к её номеру. */
const withRuns = (fn) => inDir((profile) => {
  const world = { now: Date.parse("2027-01-02T12:00:00Z"), noted: [] };
  const runs = (more = {}) => createWindowRuns({ profile, env: {}, version: "1.0.0", now: () => world.now, bootedAt: () => Date.parse("2027-01-02T08:00:00Z"), note: (why) => world.noted.push(why), ...more });
  const mark = (fields = {}) => writeFileSync(join(profile, "open.json"), JSON.stringify({ pid: 7, at: world.now, version: "1.0.0", session: "", failure: null, silent: false, ...fields }));
  return fn({ world, runs, mark, profile });
});

test("падение: метка осталась — сбой; чистый выход, выключение, чужой сеанс, прежний номер и закрытие самим Liver — нет", () => withRuns(({ runs, mark, profile }) => {
  assert.equal(runs().ended(), null, "метки нет — вышла сама");
  mark();
  assert.deepEqual(runs().ended(), { pid: 7, reason: "the window program stopped by itself", kind: "crash" });
  assert.equal(runs().ended(), null, "считается один раз");
  mark({ failure: "no web engine" });
  assert.deepEqual(runs().ended(), { pid: 7, reason: "no web engine", kind: "unopened" });
  for (const [why, fields] of Object.entries({ "компьютер выключали": { at: Date.parse("2027-01-02T07:59:59Z") }, "человек выходил из системы": { session: "3" }, "программу обновили": { version: "0.9.0" } })) {
    mark(fields);
    assert.equal(runs().ended(), null, why);
    assert.ok(!existsSync(join(profile, "open.json")), why);
  }
  mark();
  forgetWindowRun([5, 6], { profile });
  assert.ok(existsSync(join(profile, "open.json")), "закрыли другие процессы");
  forgetWindowRun([5, 7], { profile });
  assert.equal(runs().ended(), null, "закрыл сам Liver");
}));

test("учёт: насовсем — со второй неудачи за сутки; не открылось — только подряд; что само не пройдёт — сразу", () => withRuns(({ world, runs, mark, profile }) => {
  assert.equal(runs().count({ reason: "no program", kind: "lasting" }), true);
  assert.deepEqual(world.noted, ["no program"]);
  assert.equal(runs().takeUntold(), "no program");
  assert.equal(runs().takeUntold(), null, "человеку — один раз");

  mark();
  assert.equal(runs().count({ reason: "fell", kind: "crash" }), false);
  assert.ok(!existsSync(join(profile, "open.json")), "та же беда второй раз не считается");
  runs().opened();
  assert.equal(runs().takeUntold(), null, "новое окно открылось — говорить не о чем");
  assert.equal(runs().count({ reason: "fell again", kind: "crash" }), true, "открывшееся окно падения не прощает");
  assert.deepEqual(world.noted, ["no program", "fell again"]);

  const unopened = { reason: "unopened", kind: "unopened" };
  assert.equal(runs().count(unopened), false);
  runs().opened();
  assert.equal(runs().count(unopened), false, "не подряд");
  world.now += 25 * 3600_000;
  assert.equal(runs().count(unopened), false, "прошли сутки");
  assert.equal(runs({ version: "1.0.1" }).count(unopened), false, "у нового номера — свой счёт");
  assert.equal(world.noted.length, 2);
  assert.equal(runs({ version: "1.0.1" }).count(unopened), true, "второй раз подряд");
}));

test("прежнее окно на этот раз: просьба действует один раз и недолго, счёт неудач не меняет", () => withRuns(({ world, runs }) => {
  assert.equal(runs().takePrevious(), false);
  runs().count({ reason: "no page", kind: "unopened" });
  runs().askPrevious();
  assert.equal(runs().takePrevious(), true);
  assert.equal(runs().takePrevious(), false);
  runs().askPrevious();
  world.now += 3600_000;
  assert.equal(runs().takePrevious(), false, "тем открытием не воспользовались");
  assert.equal(runs().takeUntold(), "no page");
  assert.equal(runs().count({ reason: "no page", kind: "unopened" }), true);
}));

test("программу уже проверяет сервер панели: ответа ждут, не дождались — это не неудача окна", async () => {
  const ask = (states, options = {}) => readyShell({}, { known: () => ({ state: "unchecked" }), ensure: async () => (states.length > 1 ? states.shift() : states[0]), placed: () => "placed", ...options });
  assert.deepEqual(await ask([{ state: "busy" }, { state: "busy" }, { state: "ready" }]), { program: "placed" });
  assert.deepEqual(await ask([{ state: "busy" }, { state: "failed", reason: "engine", detail: "no web engine" }]), { reason: "engine: no web engine" });
  assert.deepEqual(await ask([{ state: "busy" }], { waitMs: 200 }), {});
  assert.deepEqual(await ask([{ state: "ready" }], { known: () => ({ state: "ready" }), ensure: () => assert.fail("уже проверена") }), { program: "placed" });
});

test("кто откроет окно: открытое показывается всегда; новое — после сервера; неудача считается, и причину узнаёт человек", async () => {
  const silent = { reason: "silent", kind: "unopened" };
  const run = async (world) => {
    const log = [];
    const answers = [...(world.answers ?? [])];
    let untold = null;
    const result = await handOverWindow({
      hidden: world.hidden ?? false, asked: () => Boolean(world.asked), server: async () => { log.push("server"); if (world.noServer) throw new Error("no server"); },
      deps: {
        busy: async () => world.busy?.shift() ?? false, placed: () => "placed", wanted: () => world.wanted ?? true, chosen: () => Boolean(world.chosen),
        ready: async () => { if (world.throws) throw new Error("broken"); if (world.chosen === "busy") return {}; return world.chosen === "unfit" ? { reason: "engine" } : { program: world.chosen }; },
        open: async ({ program, hidden }) => { log.push(hidden ? `${program} hidden` : program); return answers.shift() ?? null; }, close: async () => { log.push("close"); },
        runs: { ended: () => world.ended ?? null, count: ({ reason, kind }) => { log.push(kind); untold = reason; if (world.final) world.chosen = null; },
          opened: () => { log.push("opened"); untold = null; }, tell: (reason) => { untold = reason; }, takeUntold: () => untold, takePrevious: () => Boolean(world.previous) },
      },
    });
    return [result.opened, ...log, ...(result.untold ? [`told ${result.untold.next}: ${result.untold.reason}`] : [])];
  };
  assert.deepEqual(await run({}), [false], "не выбрано или не годится");
  assert.deepEqual(await run({ chosen: "new" }), [true, "server", "new", "opened"]);
  assert.deepEqual(await run({ chosen: "unfit" }), [false, "server", "told again: engine"], "проверка не прошла");
  assert.deepEqual(await run({ chosen: "busy" }), [false, "server"], "её ещё проверяют — новое окно не виновато");
  assert.deepEqual(await run({ chosen: "new", previous: true }), [false], "новое только что осталось без страницы");
  assert.deepEqual(await run({ chosen: "new", final: true, answers: [silent] }), [false, "server", "new", "unopened", "told final: silent"]);
  assert.deepEqual(await run({ chosen: "new", answers: [silent] }), [false, "server", "new", "unopened", "told again: silent"]);
  assert.deepEqual(await run({ chosen: "new", noServer: true }), [false, "server"], "сервер не поднялся — окно ни при чём");
  assert.deepEqual(await run({ busy: [true] }), [true, "placed"], "выбрано прежнее, но новое ещё открыто — второго окна нет");
  assert.deepEqual(await run({ busy: [true], answers: [silent], wanted: false }), [false, "placed", "close", "crash", "told previous: the open window did not answer: silent"], "зависло — закрывается");
  assert.deepEqual(await run({ busy: [true], answers: [silent], chosen: "new" }), [true, "placed", "close", "crash", "server", "new", "opened"], "первый раз — ещё одна попытка");
  const ended = { pid: -1, reason: "fell", kind: "crash" };
  assert.deepEqual(await run({ ended, chosen: "new" }), [true, "crash", "server", "new", "opened"]);
  assert.deepEqual(await run({ ended, chosen: "new", final: true }), [false, "crash", "told final: fell"], "второй раз — прежнее окно");
  assert.deepEqual(await run({ chosen: "new", throws: true }), [false, "server"], "любой сбой — окно Electron");

  // Запуск значком в трее, а человек тем временем нажал значок.
  assert.deepEqual(await run({ hidden: true, asked: true, chosen: "new", busy: [false, true] }), [true, "server", "new hidden", "opened", "placed"]);
  assert.deepEqual(await run({ hidden: true, asked: true, chosen: "new", final: true, busy: [false, true], answers: [null, silent] }),
    [false, "server", "new hidden", "opened", "placed", "close", "crash", "told final: the open window did not answer: silent"], "показать не вышло — открывает Electron, а не никто");
});

test("программа Electron открывает своё окно, когда передать не вышло, и говорит почему, когда оно на экране", () => {
  const main = readFileSync(join(ROOT, "desktop", "main.mjs"), "utf8");
  assert.match(main, /return given\.opened;/);
  assert.match(main, /if \(await handedOver\(\)\) \{ app\.exit\(0\); return; \}/);
  assert.match(main, /function show\(\) \{[^}]*\}?[\s\S]*?tellWhyOld\(\);\r?\n\}/);
});

test("окно оболочки узнаётся по пути: любой номер этой копии, но не чужая копия и не проверка программы", () => {
  for (const [platform, root, other] of [["win32", "C:\\Liver\\app", "D:\\Liver\\app"], ["linux", "/opt/Liver/app", "/home/x/app"], ["darwin", "/Applications/Liver/app", "/x/app"]]) {
    if ((platform === "win32") !== (process.platform === "win32")) continue; // путь этой системы — как его пишет она сама
    const at = (base, version) => shellProgramIn(join(base, "runtime", "shell", version), platform);
    for (const version of ["0.1.0", "12.0.3"]) assert.ok(runsShellWindow(at(root, version), root, platform));
    if (platform === "win32") {
      assert.ok(runsShellWindow(at(root, "0.1.0").toUpperCase(), root, platform));
      assert.ok(runsShellWindow(join(root, "runtime", "shell", "0.1.1", "liver-shell.exe"), root, platform), "номера до 0.1.2 назывались иначе");
    } else {
      assert.ok(runsShellWindow(`${at(root, "0.1.0")} ${root}/shell --hidden`, root, platform));
      assert.ok(!runsShellWindow(`${at(root, "0.1.0")} --check`, root, platform));
    }
    for (const stranger of [at(other, "0.1.0"), at(root, ".new"), `${at(root, "0.1.0")}-not-it`]) assert.ok(!runsShellWindow(stranger, root, platform), stranger);
  }
});

test("оболочку запустили саму: открывается Liver; оборванное обновление — сначала его восстановление", () => inDir(async (dir) => {
  // Копия программы, где из своих модулей цел только файл ворот: остальное до них не грузится.
  for (const file of ["shell/host.mjs", "console-core/update-gate.mjs"]) cpSync(join(ROOT, file), join(dir, file));
  writeFileSync(join(dir, "console-core", "update-recover.mjs"), `import { writeFileSync } from "node:fs";
    export async function openProgram(root, args) { writeFileSync(${JSON.stringify(join(dir, "opened"))}, JSON.stringify(args)); return 0; }`);
  const ask = (question, input, env = {}) => JSON.parse(execFileSync(process.execPath, [join(dir, "shell", "host.mjs"), question, String(PROTOCOL)],
    { input: `${JSON.stringify(input)}\n`, encoding: "utf8", windowsHide: true, env: { ...process.env, LIVER_TEST_REPORT: "", LIVER_WINDOW_HANDOVER: "", ...env } }));
  const args = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  assert.deepEqual(ask("start", { hidden: true, viaTask: true }), { do: "exit" });
  assert.deepEqual(args("opened"), ["--hidden"], "от задачи Планировщика — тоже окно: метка задачи велела бы его не открывать");
  mkdirSync(join(dir, ".liver-update"));
  writeFileSync(join(dir, ".liver-update", "update.json"), JSON.stringify({ node: process.execPath }));
  writeFileSync(join(dir, ".liver-update", "resume.mjs"), `import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(join(dir, "resumed"))}, JSON.stringify(process.argv.slice(2))); process.send("ready"); process.disconnect();`);
  writeFileSync(join(dir, "console-core", "update-recover.mjs"), "this is half of another version {");
  assert.deepEqual(ask("start", { hidden: true, viaTask: false }), { do: "exit" });
  assert.deepEqual(args("resumed"), ["--wait-pid", String(process.pid), "--open", "--hidden"]);
}));

test("вход оболочки ставит знаки; окна не будет — пока передача идёт, прежнее откроет она; передано — файл не появляется", () => inDir((dir) => {
  const file = join(dir, "marks");
  const ask = (question, input) => JSON.parse(execFileSync(process.execPath, [join(ROOT, "shell", "host.mjs"), question, String(PROTOCOL)],
    { input: `${JSON.stringify(input)}\n`, encoding: "utf8", windowsHide: true, env: { ...process.env, LIVER_WINDOW_HANDOVER: file, LIVER_TEST_REPORT: join(dir, "report") } }));
  assert.match(ask("title", { title: "x" }).title, /Liver/);
  assert.ok(!existsSync(file));
  writeFileSync(file, "");
  ask("title", { title: "x" });
  assert.deepEqual(ask("broken", { reason: "no WebView", silent: true, hidden: false }), { do: "quit" });
  const before = readFileSync(file, "utf8");
  execFileSync(process.execPath, [join(ROOT, "shell", "host.mjs"), "start", "99"], { input: "\n", windowsHide: true, env: { ...process.env, LIVER_WINDOW_HANDOVER: file } });
  assert.equal(readFileSync(file, "utf8").slice(before.length), `broken {"reason":"protocol: window 99, panel ${PROTOCOL}","lasting":true}\n`, "другой протокол сам не пройдёт");
  assert.equal(before, 'title\nbroken {"reason":"no WebView","silent":true,"hidden":false}\n');
}));

test("открыть другим окном: ждёт выхода прежнего, само не вышло — закрывает, не закрылось — второго не открывает", async () => {
  const run = async (answers, left) => {
    const log = [];
    const result = await reopenWindow({ isOpen: () => answers.shift() ?? true, close: async () => { log.push("close"); return { closed: [], left }; }, open: () => log.push("open"), leaveMs: 50, stepMs: 1 });
    return [result, ...log];
  };
  assert.deepEqual(await run([true, true, false], []), [true, "close", "open"]);
  assert.deepEqual(await run([], [7]), [false, "close"]);
});
