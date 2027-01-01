// Обрыв обновления (console-core/update-journal.mjs, update-restore.mjs, update-recover.mjs): процесс по-настоящему
// убит перед каждым шагом обновления, посреди перехода git и перед каждым шагом самого восстановления.
// После следующего запуска на диске — прежняя версия целиком или новая целиком: код, вершина, ветка,
// библиотеки; и следующее обновление ставится. Сети нет: репозиторий, откуда клонировали, удалён.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { electronBinary, launcherPlan } from "../install/install-desktop.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { clearLoginOnce, loginOncePlan, setLoginOnce } from "../console-core/platform/login-once.mjs";
import { processIdentity } from "../console-core/platform/processes.mjs";
import { takeUpdateLock, updatePaths } from "../console-core/update-journal.mjs";
import { resumeBeforeStart } from "../console-core/update-recover.mjs";
import { applyUpdate } from "../console-core/update.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { exited, removeTestDir } from "./helpers/cleanup.mjs";

const CRASH = join(import.meta.dirname, "fixtures", "update-crash.mjs");
const SMUDGE = join(import.meta.dirname, "fixtures", "update-smudge.mjs");
const PARTS = ["codex-bridge", "desktop"];
const AT_ONCE = 4;

const base = mkdtempSync(join(tmpdir(), "ac-update-crash-"));
after(() => removeTestDir(base));
const git = (cwd, ...args) => execFileSync("git", args, { windowsHide: true, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

/** Образец: копия на v1.0.0, правка v1.1.0 уже скачана — меняет, добавляет и удаляет файлы и библиотеки. */
const template = join(base, "template");
{
  const work = join(base, "work");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  git(work, "config", "user.email", "test@example.com");
  git(work, "config", "user.name", "t");
  git(work, "config", "core.autocrlf", "false");
  const write = (files) => { for (const [path, text] of Object.entries(files)) put(join(work, path), text); };
  write({ ".gitignore": "node_modules\n", ".gitattributes": "*.slow filter=slow\n", VERSION: "1.0.0\n", "a.txt": "a1\n", "gone/old.txt": "old\n", "m.slow": "m1\n", "same.txt": "same\n", "z.txt": "z1\n" });
  for (const part of PARTS) write({ [`${part}/package-lock.json`]: "libs 1\n", [`${part}/package.json`]: "{}\n" });
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "1.0");
  git(work, "tag", "-a", "v1.0.0", "-m", "1.0");
  rmSync(join(work, "gone"), { recursive: true });
  write({ VERSION: "1.1.0\n", "a.txt": "a2\n", "b/new/added.txt": "added\n", "m.slow": "m2\n", "z.txt": "z2\n", "zz/added.txt": "added\n" });
  for (const part of PARTS) write({ [`${part}/package-lock.json`]: "libs 2\n" });
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "1.1");
  git(work, "tag", "-a", "v1.1.0", "-m", "1.1");
  git(base, "clone", "-q", "-c", "core.autocrlf=false", work, template);
  git(template, "reset", "-q", "--hard", "v1.0.0");
  for (const part of PARTS) put(join(template, part, "node_modules", "version"), "libs 1\n");
  removeTestDir(work);
}

let count = 0;
/** Своя копия образца (или другой копии) и каталог панели рядом. */
function install(from = template) {
  const dir = join(base, `i${++count}`);
  const root = join(dir, "app");
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  cpSync(from, root, { recursive: true, verbatimSymlinks: true });
  return { root, home, env: { ...process.env, AGENT_CONSOLE_HOME: home, LIVER_UPDATE_LOGIN: "off" } };
}

/** Что стоит: вершина, ветка, правки и содержимое всех файлов, с библиотеками. */
function state(root) {
  const files = {};
  const walk = (dir) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (rel === ".git" || rel === ".liver-update") continue;
      if (entry.isDirectory()) walk(rel); else files[rel] = readFileSync(join(root, rel), "utf8");
    }
  };
  walk("");
  let branch = "";
  try { branch = git(root, "symbolic-ref", "--short", "-q", "HEAD"); } catch { /* без ветки */ }
  return { head: git(root, "rev-parse", "HEAD"), branch, status: git(root, "status", "--porcelain", "--", ".", ":!.liver-update"), files };
}
const OLD = state(template);
const NEW = { ...OLD, head: git(template, "rev-parse", "v1.1.0^{commit}"), files: { ...OLD.files, VERSION: "1.1.0\n", "a.txt": "a2\n", "b/new/added.txt": "added\n", "m.slow": "m2\n", "z.txt": "z2\n", "zz/added.txt": "added\n" } };
delete NEW.files["gone/old.txt"];
for (const part of PARTS) { NEW.files[`${part}/package-lock.json`] = "libs 2\n"; NEW.files[`${part}/node_modules/version`] = "libs 2\n"; }

const same = (a, b) => { try { assert.deepEqual(a, b); return true; } catch { return false; } };
const whole = (now) => (same(now, OLD) ? "old" : same(now, NEW) ? "new" : null);
/** Состояние до восстановления: git может и не ответить — это тоже смесь. */
const wholeNow = (root) => { try { return whole(state(root)); } catch { return null; } };

async function run(args, env, { timeoutMs = 180_000 } = {}) {
  const child = spawn(process.execPath, args, { env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
  const closed = new Promise((done) => { child.once("close", done); });
  const { code } = await exited(child, { timeoutMs, what: args.slice(0, 3).join(" ") });
  await closed; // stderr дочитан
  return { code, stderr };
}

/** Обновление (или восстановление), убитое перед шагом step; 0 — до конца. → убит ли. */
async function crash(mode, at, step, env = {}) {
  const mark = `${at.root}.killed`;
  rmSync(mark, { force: true });
  const { code, stderr } = await run([CRASH, mode, at.root, String(step), "v1.1.0"], { ...at.env, ...env });
  if (existsSync(mark)) {
    await sleep(300); // замок моложе 200 мс не снимают и после смерти владельца (file-lock.mjs)
    return true;
  }
  assert.equal(code, 0, `${mode}, шаг ${step}: ${stderr}`);
  return false;
}
const resume = (at, ...args) => run([updatePaths(at.root).resume, ...args], at.env);

/** Убить перед каждым шагом по очереди, пока шаги не кончатся; → число шагов. */
async function everyStep(check) {
  let next = 0;
  let steps = Infinity;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next + 1 < steps) { const step = ++next; if (!(await check(step))) steps = Math.min(steps, step); }
  }));
  return steps - 1;
}

/** Оборванное посреди подмены: код новый, первая часть без node_modules. */
async function halfSwapped() {
  for (let step = 1; ; step++) {
    const at = install();
    assert.ok(await crash("apply", at, step), "такое место есть");
    if (existsSync(updatePaths(at.root).record) && !existsSync(join(at.root, PARTS[0], "node_modules"))) return at;
    removeTestDir(dirname(at.root));
  }
}
let half;
/** Своя копия оборванного посреди подмены: найти это место — десяток запусков, хватает одного раза. */
async function broken() {
  const from = await (half ??= halfSwapped());
  const at = install(from.root);
  const { record } = updatePaths(at.root);
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), home: at.home }));
  return at;
}

test("обновление убито перед каждым шагом: следующий запуск возвращает целую версию, и обновиться можно снова", async () => {
  let mixed = 0;
  const ends = new Set();
  const steps = await everyStep(async (step) => {
    const at = install();
    const killed = await crash("apply", at, step);
    const { record, resume: script, dir } = updatePaths(at.root);
    const before = wholeNow(at.root);
    if (!before) { mixed++; assert.ok(existsSync(record), `шаг ${step}: смесь двух версий без записи об обновлении`); }
    const unfinished = existsSync(record);
    if (existsSync(script)) {
      const { code, stderr } = await resume(at);
      assert.equal(code, 0, `шаг ${step}: ${stderr}`);
      assert.equal(existsSync(dir), false, `шаг ${step}: папка обновления убрана`);
    }
    assert.deepEqual(state(at.root), unfinished || before === "old" ? OLD : NEW, `шаг ${step}`);
    ends.add(whole(state(at.root)));
    if (whole(state(at.root)) === "old") await crash("apply", at, 0);
    assert.deepEqual(state(at.root), NEW, `шаг ${step}: повторное обновление`);
    removeTestDir(dirname(at.root));
    return killed;
  });
  assert.ok(steps > 10 && mixed > 1, `шагов ${steps}, из них со смесью версий ${mixed}`);
  assert.deepEqual([...ends].sort(), ["new", "old"]);
});

test("git убит посреди перехода; git без хозяина дописывает новую версию — в обоих случаях возвращается прежняя", async () => {
  for (const killGit of [true, false]) {
    const at = install();
    const mark = join(dirname(at.root), "mark.json");
    const quote = (path) => `"${path.replaceAll("\\", "/")}"`;
    git(at.root, "config", "filter.slow.smudge", [process.execPath, SMUDGE, mark].map(quote).join(" "));
    const child = spawn(process.execPath, [CRASH, "apply", at.root, "0", "v1.1.0"], { env: at.env, windowsHide: true, stdio: "ignore" });
    writeFileSync(mark, JSON.stringify({ pid: child.pid, git: killGit ? NEW.head : null }));
    const gone = await exited(child, { timeoutMs: 120_000 });
    assert.notEqual(gone.code, 0, "обновление убито");
    assert.ok(existsSync(updatePaths(at.root).record));
    if (killGit) {
      while (readFileSync(join(at.root, "a.txt"), "utf8") !== "a2\n") await sleep(50);
      await sleep(1000);
      assert.ok(existsSync(join(at.root, ".git", "index.lock")), "замок git остался");
      assert.equal(readFileSync(join(at.root, "z.txt"), "utf8"), "z1\n", "до конца git не дошёл");
    }
    const { code, stderr } = await resume(at);
    assert.equal(code, 0, stderr);
    await sleep(killGit ? 0 : 1000);
    assert.deepEqual(state(at.root), OLD, `git ${killGit ? "убит" : "жив"}`);
    await crash("apply", at, 0);
    assert.deepEqual(state(at.root), NEW);
  }
});

test("восстановление убито перед каждым своим шагом: повтор доводит до прежней версии", async () => {
  await broken();
  const steps = await everyStep(async (step) => {
    const at = await broken();
    const killed = await crash("recover", at, step);
    if (existsSync(updatePaths(at.root).resume)) assert.equal((await resume(at)).code, 0);
    assert.deepEqual(state(at.root), OLD, `шаг ${step}`);
    removeTestDir(dirname(at.root));
    return killed;
  });
  assert.ok(steps > 5, `шагов ${steps}`);
});

test("два восстановления сразу не мешают друг другу", async () => {
  const at = await broken();
  for (const { code, stderr } of await Promise.all([resume(at), resume(at), resume(at)])) {
    // Опоздавший мог начать, когда первый уже убрал папку с кодом восстановления.
    if (existsSync(updatePaths(at.root).resume)) assert.equal(code, 0, stderr);
  }
  assert.deepEqual(state(at.root), OLD);
});

test("сторож возвращает прежнюю версию сам, как только процесс обновления убит", async () => {
  for (let step = 1; ; step++) {
    const at = install();
    assert.ok(await crash("apply", at, step, { UPDATE_WATCH: "1" }), "такое место есть");
    if (readFileSync(`${at.root}.killed`, "utf8") !== "recorded") continue;
    const { dir } = updatePaths(at.root);
    for (const deadline = Date.now() + 120_000; existsSync(dir) && Date.now() < deadline;) await sleep(200);
    assert.equal(existsSync(dir), false, "сторож закончил");
    assert.deepEqual(state(at.root), OLD);
    return;
  }
});

test("обновление ещё идёт — запуск ждёт его конца, а не откатывает", async () => {
  const at = install();
  const { record, resume: script } = updatePaths(at.root);
  const updating = crash("apply", at, 0, { UPDATE_SLOW_MS: "5000" });
  while (!existsSync(record)) await sleep(20);
  const waiting = run([script], at.env);
  assert.equal(await updating, false);
  const { code, stderr } = await waiting;
  assert.equal(code, 0, stderr);
  assert.deepEqual(state(at.root), NEW);
});

test("правки человека после обрыва не пропадают; перешёл на другую правку сам — код не трогается", async () => {
  const at = await broken();
  put(join(at.root, "a.txt"), "мои правки\n");
  put(join(at.root, "zz", "added.txt"), "дописал\n");
  put(join(at.root, "note.txt"), "заметка\n");
  assert.equal((await resume(at)).code, 0);
  const now = state(at.root);
  assert.equal(now.files["note.txt"], "заметка\n", "файл вне git на месте");
  delete now.files["note.txt"];
  assert.deepEqual({ ...now, status: "" }, OLD);
  const kept = join(at.home, "update-kept", readdirSync(join(at.home, "update-kept"))[0]);
  assert.deepEqual([readFileSync(join(kept, "a.txt"), "utf8"), readFileSync(join(kept, "zz", "added.txt"), "utf8")], ["мои правки\n", "дописал\n"]);

  const other = await broken();
  git(other.root, "checkout", "-q", "-f", "-B", "mine", "v1.1.0");
  assert.equal((await resume(other)).code, 0);
  assert.deepEqual(state(other.root), { ...NEW, branch: "mine" }, "код — как оставил человек, библиотеки — под него");
});

test("пропало питание: индекс и ссылка ветки пустые — прежняя версия собирается заново", async () => {
  const at = await broken();
  writeFileSync(join(at.root, ".git", "index"), "");
  writeFileSync(join(at.root, ".git", "refs", "heads", "main"), "");
  const { code, stderr } = await resume(at);
  assert.equal(code, 0, stderr);
  assert.deepEqual(state(at.root), OLD);
});

test("вернуть не вышло: причина словами, запись остаётся, следующий запуск пробует снова", async () => {
  const at = await broken();
  const head = join(at.root, ".git", "HEAD");
  const text = readFileSync(head);
  rmSync(head);
  const { code, stderr } = await resume(at);
  assert.equal(code, 1);
  const { record, dir } = updatePaths(at.root);
  const { failed } = JSON.parse(readFileSync(record, "utf8"));
  assert.ok(stderr.includes(failed.split("{error}")[0].trim()) && !stderr.includes("{error}"), stderr);
  assert.equal(readFileSync(join(dir, "failed.txt"), "utf8").trim(), stderr.trim().split(/\r?\n/).at(-1));
  writeFileSync(head, text);
  assert.equal((await resume(at)).code, 0);
  assert.deepEqual(state(at.root), OLD);
});

test("номер процесса оборванного обновления достался другой программе — замок снимается; живое обновление — нет", async () => {
  const at = install();
  const { lock, dir } = updatePaths(at.root);
  mkdirSync(dir);
  const born = processIdentity(process.pid).created;
  const hold = (time) => writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date(time).toISOString(), token: "t" }));
  hold(born + 1000);
  await sleep(300);
  assert.equal(takeUpdateLock(at.root), null);
  hold(born - 3600_000);
  await sleep(300);
  const release = takeUpdateLock(at.root);
  assert.equal(typeof release, "function");
  release();
});

test("библиотеки держит другая программа (Windows): обновление отказывает, прежние целы", { skip: process.platform !== "win32" && "открытый файл не мешает переименованию" }, async () => {
  const at = install();
  const fd = openSync(join(at.root, PARTS[0], "node_modules", "version"), "r");
  const installLibs = async (_dir, cwd) => put(join(cwd, "node_modules", "version"), "libs 2\n");
  const nothing = async () => {};
  try {
    await assert.rejects(applyUpdate("v1.1.0", { root: at.root, env: at.env, installLibs, prepareParts: nothing, installHost: nothing, closeDesktop: nothing, selfCheck: nothing, desktopInstalled: () => true, log: () => {} }),
      (error) => error.key === "update.libs_busy" && error.params.dir === PARTS[0]);
    assert.deepEqual(state(at.root), OLD);
  } finally { closeSync(fd); }
});

test("запуск при входе в систему: своя запись на каждой системе, слишком длинная — отказ", () => {
  const about = { root: "/r", node: "/n/node", script: "/r/.liver-update/resume.mjs", shell: "/r/it's 100%/resume.sh" };
  const linux = loginOncePlan({ ...about, platform: "linux", env: {}, home: "/h" });
  assert.equal(linux.path.replaceAll("\\", "/").startsWith("/h/.config/autostart/liver-update-"), true);
  assert.match(linux.content, /^Exec=\/bin\/sh "\/r\/it's 100%%\/resume\.sh"$/m);
  assert.equal(loginOncePlan({ ...about, platform: "darwin", env: {}, home: "/h" }), null, "macOS: Liver.app возвращает сама");
  const windows = loginOncePlan({ ...about, platform: "win32" });
  assert.ok(windows.name.startsWith("!") && /conhost\.exe$/i.test(windows.program));
  const calls = [];
  const set = (script, env = {}) => setLoginOnce({ ...about, script, platform: "win32", env, run: (args) => calls.push(args) });
  set("C:/a b/resume.mjs");
  assert.ok(calls[0].some((arg) => arg.includes('--headless /n/node "C:/a b/resume.mjs"')), JSON.stringify(calls));
  assert.throws(() => set(`C:/${"x".repeat(260)}`), /RunOnce/);
  set("C:/resume.mjs", { LIVER_UPDATE_LOGIN: "off" });
  assert.equal(calls.length, 1);
});

test("Windows: команда запуска при входе выполняется без окна", { skip: process.platform !== "win32" && "только Windows" }, async () => {
  const dir = join(base, "with space");
  const script = join(dir, "resume.mjs");
  put(script, 'import { writeFileSync } from "node:fs"; writeFileSync(new URL("ran", import.meta.url), "");\n');
  const about = { root: dir, node: process.execPath, script, shell: "" };
  // Как вход в систему: без потоков ввода и вывода (с ними conhost ждал бы ввода и закрыл бы программу).
  const lines = [];
  setLoginOnce({ ...about, env: {}, run: (args) => lines.push(args[args.indexOf("/d") + 1]) });
  const [, program, rest] = /^(\S+) (.*)$/.exec(lines[0]);
  execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -WindowStyle Hidden -FilePath $env:LIVER_PROGRAM -ArgumentList $env:LIVER_REST"],
    { windowsHide: true, env: { ...windowsPowerShellEnv(), LIVER_PROGRAM: program, LIVER_REST: rest } });
  for (const deadline = Date.now() + 30_000; !existsSync(join(dir, "ran")) && Date.now() < deadline;) await sleep(100);
  assert.ok(existsSync(join(dir, "ran")), lines[0]);
  if (process.env.LIVER_REAL_ELEVATION_TESTS !== "1") return; // настоящий реестр — только на машине GitHub
  const query = () => execFileSync(windowsProgram("reg.exe"), ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce"], { windowsHide: true, encoding: "utf8" });
  const { name } = loginOncePlan(about);
  setLoginOnce({ ...about, env: {} });
  try { assert.ok(query().includes(name) && query().includes(lines[0])); } finally { clearLoginOnce({ ...about, env: {} }); }
  assert.ok(!query().includes(name));
});

test("open.mjs: без записи идёт дальше; с записью восстанавливает и запускает ту же команду заново", () => {
  const root = join(base, "open");
  const script = join(root, "command.mjs");
  put(script, 'process.exit(process.argv.includes("--liver-update-resumed") && process.argv.includes("--x") ? 7 : 1);\n');
  assert.equal(resumeBeforeStart({ root, argv: ["node", script] }), null);
  put(updatePaths(root).record, "{}");
  put(updatePaths(root).resume, "");
  assert.equal(resumeBeforeStart({ root, argv: ["node", script, "--x"] }), 7);
  assert.equal(resumeBeforeStart({ root, argv: ["node", script, "--liver-update-resumed"] }), null, "второй раз не пробует");
  put(updatePaths(root).resume, 'console.error("причина"); process.exitCode = 1;\n');
  const said = [];
  const real = console.error;
  console.error = (line) => said.push(line);
  try { assert.equal(resumeBeforeStart({ root, argv: ["node", script] }), 1); } finally { console.error = real; }
  assert.deepEqual(said, ["причина"]);
});

test("Liver.app и /usr/bin/liver: восстановление — до самой программы, оборвалось ли обновление", { skip: process.platform === "win32" && "сценарии sh" }, () => {
  const repo = join(base, "it's repo");
  const { content } = launcherPlan({ repo, platform: "darwin", home: join(base, "h") });
  const electron = electronBinary(join(repo, "desktop"), "darwin");
  put(electron, "#!/bin/sh\necho program\n");
  chmodSync(electron, 0o755);
  const start = () => execFileSync("/bin/sh", ["-c", content], { windowsHide: true, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(start(), ["program"]);
  put(updatePaths(repo).record, "{}");
  put(updatePaths(repo).shell, "#!/bin/sh\necho resumed\nexit 1\n");
  assert.deepEqual(start(), ["resumed", "program"]);
  const packaged = readFileSync(join(import.meta.dirname, "..", "install", "package", "linux", "liver"), "utf8");
  assert.ok(packaged.indexOf("/.liver-update/resume.sh") > 0 && packaged.indexOf("/.liver-update/resume.sh") < packaged.indexOf("\nexec "));
});

const electron = electronBinary(join(import.meta.dirname, "..", "desktop"));
test("программа Liver: с записью отдаёт восстановление и выходит, не загружая своих модулей", { skip: !existsSync(electron) && "Electron не установлен" }, async () => {
  const root = join(base, "program");
  const appDir = join(root, "desktop");
  put(join(appDir, "package.json"), '{ "name": "t", "type": "module", "main": "start.mjs" }\n');
  cpSync(join(import.meta.dirname, "..", "desktop", "start.mjs"), join(appDir, "start.mjs"));
  put(join(appDir, "main.mjs"), 'import { app } from "electron"; import { writeFileSync } from "node:fs"; writeFileSync(new URL("main", import.meta.url), ""); app.exit(0);\n');
  put(updatePaths(root).record, JSON.stringify({ node: process.execPath }));
  put(updatePaths(root).resume, 'import { writeFileSync } from "node:fs"; writeFileSync(new URL("argv.json", import.meta.url), JSON.stringify(process.argv.slice(2)));\n');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const start = async (...args) => { await exited(spawn(electron, [appDir, ...args], { env, stdio: "ignore", windowsHide: true }), { timeoutMs: 60_000 }); };
  const argv = join(updatePaths(root).dir, "argv.json");
  await start("--mine");
  for (const deadline = Date.now() + 30_000; !existsSync(argv) && Date.now() < deadline;) await sleep(100);
  const got = JSON.parse(readFileSync(argv, "utf8"));
  assert.deepEqual([got[0], got[2], got.at(-1)], ["--wait-pid", "--open", "--mine"]);
  assert.equal(existsSync(join(appDir, "main")), false);
  await start("--liver-update-resumed");
  assert.ok(existsSync(join(appDir, "main")), "после восстановления — сама программа");
});
