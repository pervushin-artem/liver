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
import { handOverWindow, openShellWindow } from "../desktop/handover.mjs";
import { PROTOCOL } from "../shell/host.mjs";
import { reopenWindow } from "../web-panel/reopen-window.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

async function inDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "liver-handover-"));
  try { return await fn(dir); } finally { removeTestDir(dir); }
}

/** Оболочка-сценарий: код получает mark(слово) и stay() — остаться жить. → итог и pid сценария. */
const play = (code, options = {}) => inDir(async (dir) => {
  const script = join(dir, "shell.cjs");
  const pidFile = join(dir, "pid");
  writeFileSync(script, `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    const mark = (word) => fs.appendFileSync(process.env.LIVER_WINDOW_HANDOVER, word + "\\n"); const stay = () => setInterval(() => {}, 1000);
    ${code}`);
  const failure = await openShellWindow({ program: process.execPath, folder: script, limits: { start: 20_000, login: 20_000, load: 20_000 }, ...options });
  const pid = Number(readFileSync(pidFile, "utf8"));
  const alive = pidAlive(pid);
  if (alive) process.kill(pid, "SIGKILL");
  for (let i = 0; i < 100 && pidAlive(pid); i++) await new Promise((later) => { setTimeout(later, 50); });
  return { failure, alive };
});

test("окно живо: страница открылась или показана своя ошибка; значком — когда стоит значок", async () => {
  assert.deepEqual(await play('mark("start"); mark("login"); mark("load"); mark("title"); stay();'), { failure: null, alive: true });
  assert.deepEqual(await play('mark("login"); mark("page"); stay();'), { failure: null, alive: true }, "сервер не поднялся — окно тут ни при чём");
  assert.deepEqual(await play('if (process.argv.includes("--hidden")) mark("login"); stay();', { hidden: true }), { failure: null, alive: true });
  assert.equal((await play("process.exit(0);")).failure, null, "окно уже открыто: вторая копия передала команду и вышла");
});

test("окна нет: упала, страница не открылась, молчит на любом шаге — причина, и программа завершена", async () => {
  assert.match((await play("process.exit(3);")).failure, /exit code 3/);
  assert.deepEqual(await play('mark("login"); mark("load"); mark("failed"); stay();'), { failure: "the page did not open", alive: false });
  const limits = { start: 1_500, login: 1_500, load: 1_500 };
  for (const [stage, code] of [["start", "stay();"], ["login", 'mark("login"); stay();'], ["load", 'mark("login"); mark("load"); stay();']]) {
    const result = await play(code, { limits });
    assert.deepEqual([result.alive, result.failure], [false, `no window: ${stage}, 1.5 s`]);
  }
  assert.ok(await openShellWindow({ program: join(tmpdir(), "liver-no-such-program"), folder: "x" }), "программы нет");
});

test("кто откроет окно: открытое показывается всегда; выбранное — с запоминанием неудачи; иначе — Electron", async () => {
  const run = async (world) => {
    const log = [];
    const answers = [...(world.answers ?? [])];
    const result = await handOverWindow({ deps: {
      busy: async () => world.busy ?? false, placed: () => world.placed ?? "placed", chosen: async () => { if (world.broken) throw new Error("broken"); return world.chosen ?? null; },
      open: async ({ program }) => { log.push(program); return answers.shift() ?? null; }, close: async () => { log.push("close"); }, note: (why) => log.push(`note ${why}`),
    } });
    return [result, ...log];
  };
  assert.deepEqual(await run({}), [false], "не выбрано или не готово");
  assert.deepEqual(await run({ chosen: "new" }), [true, "new"]);
  assert.deepEqual(await run({ chosen: "new", answers: ["exit code 1"] }), [false, "new", "note exit code 1"]);
  assert.deepEqual(await run({ busy: true }), [true, "placed"], "выбрано прежнее, но новое ещё открыто — второго окна нет");
  assert.deepEqual(await run({ busy: true, answers: ["silent"] }), [false, "placed", "close"], "не отвечает — закрывается, окно — Electron");
  assert.deepEqual(await run({ busy: true, answers: ["silent"], chosen: "new" }), [true, "placed", "close", "new"]);
  assert.deepEqual(await run({ broken: true }), [false], "любой сбой — окно Electron");
});

test("окно оболочки узнаётся по пути: любой номер этой копии, но не чужая копия и не проверка программы", () => {
  for (const [platform, root, other] of [["win32", "C:\\Liver\\app", "D:\\Liver\\app"], ["linux", "/opt/Liver/app", "/home/x/app"], ["darwin", "/Applications/Liver/app", "/x/app"]]) {
    if ((platform === "win32") !== (process.platform === "win32")) continue; // путь этой системы — как его пишет она сама
    const at = (base, version) => shellProgramIn(join(base, "runtime", "shell", version), platform);
    for (const version of ["0.1.0", "12.0.3"]) assert.ok(runsShellWindow(at(root, version), root, platform));
    if (platform === "win32") assert.ok(runsShellWindow(at(root, "0.1.0").toUpperCase(), root, platform));
    else {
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
  assert.deepEqual(args("opened"), ["--hidden", "--liver-via-task"], "параметры доходят до программы");
  mkdirSync(join(dir, ".liver-update"));
  writeFileSync(join(dir, ".liver-update", "update.json"), JSON.stringify({ node: process.execPath }));
  writeFileSync(join(dir, ".liver-update", "resume.mjs"), `import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(join(dir, "resumed"))}, JSON.stringify(process.argv.slice(2))); process.send("ready"); process.disconnect();`);
  writeFileSync(join(dir, "console-core", "update-recover.mjs"), "this is half of another version {");
  assert.deepEqual(ask("start", { hidden: true, viaTask: false }), { do: "exit" });
  assert.deepEqual(args("resumed"), ["--wait-pid", String(process.pid), "--open", "--hidden"]);
}));

test("вход оболочки ставит знаки; окно передано — файла больше нет, и он не появляется", () => inDir((dir) => {
  const file = join(dir, "marks");
  const ask = () => execFileSync(process.execPath, [join(ROOT, "shell", "host.mjs"), "title", String(PROTOCOL)],
    { input: '{"title":"x"}\n', encoding: "utf8", windowsHide: true, env: { ...process.env, LIVER_WINDOW_HANDOVER: file } });
  assert.match(JSON.parse(ask()).title, /Liver/);
  assert.ok(!existsSync(file));
  writeFileSync(file, "");
  ask();
  assert.equal(readFileSync(file, "utf8"), "title\n");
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
