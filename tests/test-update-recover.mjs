// Обрыв обновления (console-core/update-journal.mjs, update-restore.mjs, update-recover.mjs): процесс по-настоящему
// убит перед каждым шагом обновления, посреди перехода git и перед каждым шагом самого восстановления.
// После следующего запуска на диске — прежняя версия целиком или новая целиком: код, вершина, ветка,
// библиотеки; и следующее обновление ставится. Сети нет: репозиторий, откуда клонировали, удалён.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { electronBinary, launcherPlan } from "../install/install-desktop.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { noticeAfter, noticeCommand } from "../console-core/platform/notice.mjs";
import { clearLoginOnce, loginOncePlan, setLoginOnce } from "../console-core/platform/login-once.mjs";
import { ownBirth, processIdentity } from "../console-core/platform/processes.mjs";
import { LIBS_LEFT, nodePrograms, openGate } from "../console-core/update-gate.mjs";
import { dismissProblems, lockOwnerAlive, noteProblem, openUpdateRecord, readProblems, settleProblem, takeUpdateLock, updatePaths } from "../console-core/update-journal.mjs";
import { applyUpdate } from "../console-core/update.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { exited, removeTestDir } from "./helpers/cleanup.mjs";
import { withFs } from "./helpers/fs-fault.mjs";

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
  write({ ".gitignore": "node_modules\n", ".gitattributes": "*.slow filter=slow\n", VERSION: "1.0.0\n", "a.txt": "a1\n", "dir-file/in.txt": "d1\n", "file-dir": "f1\n", "gone/old.txt": "old\n", "m.slow": "m1\n", "same.txt": "same\n", "z.txt": "z1\n" });
  for (const part of PARTS) write({ [`${part}/package-lock.json`]: "libs 1\n", [`${part}/package.json`]: "{}\n" });
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "1.0");
  git(work, "tag", "-a", "v1.0.0", "-m", "1.0");
  // dir-file была папкой и стала файлом, file-dir — наоборот.
  for (const path of ["gone", "dir-file", "file-dir"]) removeTestDir(join(work, path));
  write({ VERSION: "1.1.0\n", "a.txt": "a2\n", "b/new/added.txt": "added\n", "dir-file": "d2\n", "file-dir/in.txt": "f2\n", "m.slow": "m2\n", "z.txt": "z2\n", "zz/added.txt": "added\n" });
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
      if (rel === ".git" || entry.name === ".liver-update") continue; // и метка в node_modules (update-libs.mjs)
      if (entry.isDirectory()) walk(rel); else files[rel] = readFileSync(join(root, rel), "utf8");
    }
  };
  walk("");
  let branch = "";
  try { branch = git(root, "symbolic-ref", "--short", "-q", "HEAD"); } catch { /* без ветки */ }
  return { head: git(root, "rev-parse", "HEAD"), branch, status: git(root, "status", "--porcelain", "--", ".", ":!.liver-update"), files };
}
const OLD = state(template);
const NEW = { ...OLD, head: git(template, "rev-parse", "v1.1.0^{commit}"), files: { ...OLD.files, VERSION: "1.1.0\n", "a.txt": "a2\n", "b/new/added.txt": "added\n", "dir-file": "d2\n", "file-dir/in.txt": "f2\n", "m.slow": "m2\n", "z.txt": "z2\n", "zz/added.txt": "added\n" } };
for (const path of ["gone/old.txt", "dir-file/in.txt", "file-dir"]) delete NEW.files[path];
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
// --wait — заодно без сообщений на экране: их показывает только запуск, за которым сидит человек.
const resume = (at, ...args) => run([updatePaths(at.root).resume, "--wait", "120000", ...args], at.env);
const problems = (at) => readProblems(at.home).map(({ key }) => key);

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
      assert.equal(existsSync(join(at.home, "update-kept")), false, `шаг ${step}: правок человека не было`);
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
  const updating = crash("apply", at, 0, { UPDATE_SLOW_MS: "8000" });
  while (!existsSync(record)) await sleep(20);
  const early = await run([script, "--wait", "0"], at.env);
  assert.deepEqual([early.code, early.stderr.trim()], [4, JSON.parse(readFileSync(record, "utf8")).texts.busy], "ждать не велено — ответ сразу");
  const waiting = resume(at);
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
  // На месте файлов — папки человека: удалённого новой версией и изменённого ею.
  put(join(at.root, "gone", "old.txt", "my.txt"), "моё\n");
  rmSync(join(at.root, "z.txt"));
  put(join(at.root, "z.txt", "deep", "my.txt"), "тоже моё\n");
  // И там, где файл и папку поменяла местами сама новая версия: её собственное — не правка человека.
  put(join(at.root, "file-dir", "my.txt"), "рядом\n");
  put(join(at.root, "dir-file"), "поверх\n");
  assert.equal((await resume(at)).code, 0);
  const now = state(at.root);
  assert.equal(now.files["note.txt"], "заметка\n", "файл вне git на месте");
  delete now.files["note.txt"];
  assert.deepEqual({ ...now, status: "" }, OLD);
  const kept = join(at.home, "update-kept", readdirSync(join(at.home, "update-kept"))[0]);
  assert.deepEqual(["a.txt", "zz/added.txt", "gone/old.txt/my.txt", "z.txt/deep/my.txt", "file-dir/my.txt", "dir-file"].map((path) => readFileSync(join(kept, path), "utf8")), ["мои правки\n", "дописал\n", "моё\n", "тоже моё\n", "рядом\n", "поверх\n"]);
  assert.equal(existsSync(join(kept, "file-dir", "in.txt")), false);
  // Человек узнаёт об этом в панели, и следующие записки этой не затирают, пока он её не закрыл.
  const [note] = readProblems(at.home);
  assert.deepEqual([note.key, note.params.dir, problems(at).length], ["update.recovered_kept", kept, 1]);
  noteProblem(at.home, "update.libs_left");
  assert.deepEqual(problems(at), ["update.recovered_kept", "update.libs_left"]);
  settleProblem(at.home);
  assert.deepEqual(problems(at), ["update.recovered_kept"]);
  dismissProblems(at.home);
  assert.deepEqual(problems(at), []);

  const other = await broken();
  git(other.root, "checkout", "-q", "-f", "-B", "mine", "v1.1.0");
  assert.equal((await resume(other)).code, 0);
  assert.deepEqual(state(other.root), { ...NEW, branch: "mine" }, "код — как оставил человек, библиотеки — под него");

  // Перешёл на третью правку и сам поставил её библиотеки: их не трогают.
  const third = await broken();
  git(third.root, "checkout", "-q", "-f", "--detach", "v1.1.0");
  git(third.root, "-c", "user.email=t@e", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "third");
  for (const part of PARTS) { removeTestDir(join(third.root, part, "node_modules")); put(join(third.root, part, "node_modules", "version"), "свои\n"); }
  assert.equal((await resume(third)).code, 0);
  for (const part of PARTS) assert.equal(readFileSync(join(third.root, part, "node_modules", "version"), "utf8"), "свои\n");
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
  const { failed } = JSON.parse(readFileSync(record, "utf8")).texts;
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
  // Ноутбук уснул посреди обновления на сутки: замок стар, но владелец жив.
  hold(born + 1000);
  utimesSync(lock, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
  assert.equal(takeUpdateLock(at.root), null);
  hold(born - 3600_000);
  await sleep(300);
  let release = takeUpdateLock(at.root);
  assert.equal(typeof release, "function");
  release();
  // Номер достался другой программе сразу после смерти владельца (Windows так и раздаёт). На macOS ps говорит время
  // запуска до секунды вниз: программа, родившаяся в ту же секунду, от владельца не отличается.
  const birth = ownBirth();
  const later = process.platform === "linux" ? birth.replace(/\d+$/, (ticks) => String(ticks - 100)) : String(birth - (process.platform === "darwin" ? 2000 : 1000));
  const holdBorn = (born, time) => writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date(time).toISOString(), born, token: "t" }));
  holdBorn(birth, born + 1500);
  await sleep(300);
  assert.equal(takeUpdateLock(at.root), null, "владелец жив");
  holdBorn(later, born + 1600);
  await sleep(300);
  release = takeUpdateLock(at.root);
  assert.equal(typeof release, "function", "родился позже владельца — не он");
  // Владелец закончил и убрал папку в тот миг, когда ждущий проверяет, можно ли в неё писать.
  const gone = (real) => (path, ...rest) => { if (String(path).includes("lock.probe-")) throw Object.assign(new Error("gone"), { code: "ENOENT" }); return real(path, ...rest); };
  assert.equal(withFs("writeFileSync", gone, () => takeUpdateLock(at.root)), null);
  // Замок освобождается вот-вот — обновление дожидается его, а не отказывает.
  setTimeout(release, 500);
  await updateWith(at, {});
  assert.deepEqual(state(at.root), NEW);
});

test("кто держит замок, не узнать — замок занят, а систему не спрашивают на каждой попытке; узнали — ответ верен", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const answers = [null, null, false];
  let asked = 0;
  const alive = () => lockOwnerAlive(process.pid, { at: "неизвестный владелец" }, () => { asked++; return answers.shift(); });
  for (let i = 0; i < 20; i++) assert.equal(alive(), true);
  assert.equal(asked, 1);
  t.mock.timers.tick(5_000);
  assert.deepEqual([alive(), alive(), asked], [true, true, 2], "спросили снова");
  t.mock.timers.tick(5_000);
  assert.deepEqual([alive(), alive(), asked], [false, false, 3], "не он — насовсем");
});

test("библиотеки держит другая программа (Windows): обновление отказывает, прежние целы", { skip: process.platform !== "win32" && "открытый файл не мешает переименованию" }, async () => {
  const at = install();
  const fd = openSync(join(at.root, PARTS[0], "node_modules", "version"), "r");
  const installLibs = async (_dir, cwd) => put(join(cwd, "node_modules", "version"), "libs 2\n");
  const nothing = async () => {};
  try {
    await assert.rejects(applyUpdate("v1.1.0", { root: at.root, env: at.env, installLibs, prepareParts: nothing, installHost: nothing, closeDesktop: async () => assert.fail("окно закрыто раньше, чем проверены библиотеки Codex"), selfCheck: nothing, desktopInstalled: () => true, log: () => {} }),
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
  assert.ok(windows.name.startsWith("!") && /conhost\.exe --headless /i.test(windows.line));
  const electron = loginOncePlan({ ...about, platform: "win32", electron: true });
  assert.ok(electron.line.endsWith("--headless /r/.liver-update/resume.mjs.cmd"), electron.line);
  assert.match(electron.files[0].content, /^set ELECTRON_RUN_AS_NODE=1\r\n"\/n\/node" "%~dpn0"\r$/m);
  const calls = [];
  const set = (script, env = {}) => setLoginOnce({ ...about, script, platform: "win32", env, run: (args) => calls.push(args) });
  set("C:/a b/resume.mjs");
  assert.ok(calls[0].some((arg) => arg.includes('--headless /n/node "C:/a b/resume.mjs"')), JSON.stringify(calls));
  assert.throws(() => set(`C:/${"x".repeat(260)}`), /RunOnce/);
  set("C:/resume.mjs", { LIVER_UPDATE_LOGIN: "off" });
  assert.equal(calls.length, 1);
});

test("Windows: команда запуска при входе выполняется без окна", { skip: process.platform !== "win32" && "только Windows" }, async () => {
  const dir = join(base, "с пробелом (1)");
  const script = join(dir, "resume.mjs");
  put(script, 'import { renameSync, writeFileSync } from "node:fs"; const at = (name) => new URL(name, import.meta.url); writeFileSync(at("part"), process.env.ELECTRON_RUN_AS_NODE ?? ""); renameSync(at("part"), at("ran"));\n');
  const about = { root: dir, node: process.execPath, script, shell: "" };
  const ran = join(dir, "ran");
  const lines = [];
  for (const electron of [false, true]) {
    setLoginOnce({ ...about, electron, env: {}, run: (args) => lines.push(args[args.indexOf("/d") + 1]) });
    const [, program, rest] = /^(\S+) (.*)$/.exec(lines.at(-1));
    // Как вход в систему: без потоков ввода и вывода (с ними conhost ждал бы ввода и закрыл бы программу).
    execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -WindowStyle Hidden -FilePath $env:LIVER_PROGRAM -ArgumentList $env:LIVER_REST"],
      { windowsHide: true, env: { ...windowsPowerShellEnv(), ELECTRON_RUN_AS_NODE: "", LIVER_PROGRAM: program, LIVER_REST: rest } });
    for (const deadline = Date.now() + 30_000; !existsSync(ran) && Date.now() < deadline;) await sleep(100);
    assert.ok(existsSync(ran), lines.at(-1));
    assert.equal(readFileSync(ran, "utf8"), electron ? "1" : "", lines.at(-1));
    rmSync(ran);
  }
  if (process.env.LIVER_REAL_ELEVATION_TESTS !== "1") return; // настоящий реестр — только на машине GitHub
  const query = () => execFileSync(windowsProgram("reg.exe"), ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce"], { windowsHide: true, encoding: "utf8" });
  const { name } = loginOncePlan(about);
  setLoginOnce({ ...about, env: {} });
  // Кириллицу reg.exe пишет в кодировке консоли: сверяется хвост строки.
  try { assert.ok(query().includes(name) && query().includes('(1)\\resume.mjs"'), query()); } finally { clearLoginOnce({ ...about, env: {} }); }
  assert.ok(!query().includes(name));
});

test("человек сам поставил библиотеки после обрыва (npm ci): возвращаются прежние, место не помеха", async () => {
  const at = await broken();
  for (const part of PARTS) { removeTestDir(join(at.root, part, "node_modules")); put(join(at.root, part, "node_modules", "version"), "libs 2, свои\n"); }
  const { code, stderr } = await resume(at);
  assert.equal(code, 0, stderr);
  // Часть, до которой подмена не дошла, остаётся с тем, что поставил человек: прежних у обновления нет.
  const now = state(at.root);
  assert.equal(now.files[`${PARTS[0]}/node_modules/version`], "libs 1\n");
  assert.deepEqual({ head: now.head, status: now.status }, { head: OLD.head, status: "" });
  assert.deepEqual(problems(at), ["update.recovered"], "человек узнает, что обновление оборвалось");
});

test("возвращённое — на диске раньше, чем удалена запись: файлы, папки, индекс и ссылки git", async () => {
  const at = await broken();
  const file = join(dirname(at.root), "trace");
  assert.equal(await crash("recover", at, 0, { UPDATE_TRACE: file }), false);
  const trace = readFileSync(file, "utf8").trim().split("\n");
  const over = trace.indexOf("rm .liver-update/update.json");
  const reset = trace.indexOf("git reset core.fsync");
  assert.ok(reset >= 0 && over > reset, trace.join("\n"));
  const synced = trace.slice(reset, over);
  for (const path of ["a.txt", "z.txt", "m.slow", "VERSION", "gone/old.txt", ...PARTS.map((part) => `${part}/package-lock.json`)]) assert.ok(synced.includes(`sync ${path}`), `${path}\n${trace.join("\n")}`);
  if (process.platform === "win32") return; // имена в папках хранит журнал NTFS
  for (const dir of ["gone", PARTS[0]]) assert.ok(trace.slice(0, over).includes(`sync ${dir}`), `${dir}\n${trace.join("\n")}`);
});

test("библиотеки держит другая программа (Windows): код вернулся — панель открывается с предупреждением", { skip: process.platform !== "win32" && "открытый файл не мешает переименованию" }, async () => {
  const at = await broken();
  const place = join(at.root, PARTS[0], "node_modules", "version");
  put(place, "libs 2\n");
  const fd = openSync(place, "r");
  try {
    assert.equal((await resume(at)).code, LIBS_LEFT);
    assert.equal(git(at.root, "rev-parse", "HEAD"), OLD.head);
    assert.equal(git(at.root, "status", "--porcelain", "--untracked-files=no"), "");
    assert.deepEqual([existsSync(updatePaths(at.root).record), problems(at)], [true, ["update.libs_left"]]);
  } finally { closeSync(fd); }
  assert.equal((await resume(at)).code, 0);
  assert.deepEqual([state(at.root), problems(at)], [OLD, ["update.recovered"]]);
});

test("в папку обновления нельзя писать (обновлял другой пользователь): отказ сразу и словами, а не ожидание", { skip: process.getuid?.() === 0 && "root пишет везде" }, async (t) => {
  const at = await broken();
  const { dir, record } = updatePaths(at.root);
  const win = process.platform === "win32";
  const rights = (...args) => execFileSync(windowsProgram("icacls.exe"), [dir, ...args], { windowsHide: true, stdio: "ignore" });
  if (win) rights("/deny", "*S-1-1-0:(OI)(CI)(WD,AD)"); else chmodSync(dir, 0o500);
  // Администратор под Git Bash пишет и мимо запрета: его процессам включена привилегия восстановления.
  const probe = join(dir, "probe");
  const writes = () => { try { writeFileSync(probe, ""); return true; } catch { return false; } };
  try {
    if (writes()) {
      rmSync(probe);
      assert.ok(!process.env.CI, "на машине GitHub запрет обязан действовать: иначе отказ не проверен нигде");
      t.skip("права этому процессу не мешают");
      return;
    }
    const { code, stderr } = await resume(at);
    assert.deepEqual([code, stderr.trim()], [1, JSON.parse(readFileSync(record, "utf8")).texts.access]);
  } finally { if (win) rights("/remove:d", "*S-1-1-0"); else chmodSync(dir, 0o700); }
  assert.equal((await resume(at)).code, 0);
  assert.deepEqual(state(at.root), OLD);
});

/** Обновление с подменами; stage — что произошло по порядку. */
function updateWith(at, options) {
  const installLibs = async (_dir, cwd) => put(join(cwd, "node_modules", "version"), "libs 2\n");
  const nothing = async () => {};
  return applyUpdate("v1.1.0", { root: at.root, env: at.env, installLibs, prepareParts: nothing, installHost: nothing, closeDesktop: nothing, checkDesktop: nothing, selfCheck: nothing, desktopInstalled: () => true, log: () => {}, ...options });
}

test("не встало после того, как окно закрыли: окно открывается снова и говорит причину; окна не было — не открывается", async () => {
  for (const wasOpen of [true, false]) {
    const at = install();
    const order = [];
    const { record } = updatePaths(at.root);
    await assert.rejects(updateWith(at, {
      installHost: async () => { order.push(`host ${existsSync(record)}`); },
      closeDesktop: async () => { order.push(`close ${readFileSync(join(at.root, "codex-bridge", "node_modules", "version"), "utf8").trim()}`); return wasOpen; },
      checkDesktop: async () => { order.push(`check ${existsSync(record)}`); throw new Error("не запускается"); },
      openDesktop: async () => { order.push(`open ${whole(state(at.root))}`); },
    }), (error) => error.key === "update.rolled_back");
    assert.deepEqual(order, ["host false", "close libs 2", "check true", ...(wasOpen ? ["open old"] : [])], "сеть — до записи; окно — после библиотек Codex; программа проверена до конца обновления");
    assert.deepEqual(state(at.root), OLD);
    assert.deepEqual(problems(at), wasOpen ? ["update.rolled_back"] : []);
    await updateWith(at);
    assert.deepEqual([whole(state(at.root)), problems(at)], ["new", []], "встало — говорить не о чем");
  }
});

test("часть из соседней папки (file:) встаёт файлами, а не ссылкой в папку обновления", async () => {
  const at = install();
  await updateWith(at, {
    installLibs: async (dir, cwd) => {
      put(join(cwd, "node_modules", "version"), "libs 2\n");
      if (dir !== "desktop") return;
      for (const name of ["electron", "@own/part"]) {
        put(join(cwd, "local", name, "index.js"), `${name}\n`);
        mkdirSync(dirname(join(cwd, "node_modules", name)), { recursive: true });
        symlinkSync(join(cwd, "local", name), join(cwd, "node_modules", name), "junction");
      }
    },
  });
  for (const name of ["electron", "@own/part"]) {
    const path = join(at.root, "desktop", "node_modules", name);
    assert.equal(lstatSync(path).isSymbolicLink(), false);
    assert.equal(readFileSync(join(path, "index.js"), "utf8"), `${name}\n`);
  }
  assert.equal(existsSync(updatePaths(at.root).dir), false);
});

test("запуск панели: без записи — дальше; с записью — восстановить и ту же команду заново; панель уже работает — не ждать", async () => {
  const root = join(base, "open");
  const script = join(root, "command.mjs");
  const { record, resume: resumeFile, dir } = updatePaths(root);
  let server = false;
  const gate = (...args) => openGate({ root, argv: ["node", script, ...args], running: async () => server });
  put(script, 'process.exit(process.argv.includes("--liver-update-resumed") && process.argv.includes("--x") ? 7 : 1);\n');
  assert.equal(await gate(), null);
  const broke = (text) => { put(record, "{}"); put(resumeFile, text); };
  // Без отдельного Node эти же запуски делает Electron: переменная нужна в каждом.
  broke('process.exitCode = process.env.ELECTRON_RUN_AS_NODE === "1" ? 0 : 9;\n');
  assert.equal(await gate("--x"), 7);
  assert.equal(await gate("--liver-update-resumed"), null, "второй раз не пробует");
  broke(`process.exitCode = ${LIBS_LEFT};\n`);
  assert.equal(await gate("--x"), 7, "не вернулись только библиотеки — панель открывается");
  broke('import { rmSync } from "node:fs"; rmSync(new URL("update.json", import.meta.url)); process.exitCode = 1;\n');
  assert.equal(await gate("--x"), 7, "вернул кто-то другой, и записи уже нет — запуск продолжается");
  broke('console.error("подробности"); console.error("причина"); process.exitCode = 1;\n');
  const said = [];
  const real = console.error;
  console.error = (line) => said.push(line);
  try { assert.equal(await gate(), 1); } finally { console.error = real; }
  assert.deepEqual(said, ["причина"]);
  server = true;
  broke('import { writeFileSync } from "node:fs"; writeFileSync(new URL("argv", import.meta.url), [...process.argv.slice(2), process.env.ELECTRON_RUN_AS_NODE].join(" ")); process.exitCode = 1;\n');
  assert.equal(await gate(), null, "панель работает — человек попадает в неё сразу");
  for (const deadline = Date.now() + 30_000; !(existsSync(join(dir, "argv")) && readFileSync(join(dir, "argv"), "utf8")) && Date.now() < deadline;) await sleep(50);
  assert.equal(readFileSync(join(dir, "argv"), "utf8"), "--wait 0 1", "восстановление пробует рядом");
});

test("open.mjs: файлы панели от двух версий не загружаются, а восстановление всё равно идёт первым", async () => {
  const root = join(base, "mixed");
  const repo = join(import.meta.dirname, "..");
  for (const path of ["web-panel/open.mjs", "console-core/update-gate.mjs"]) { mkdirSync(dirname(join(root, path)), { recursive: true }); cpSync(join(repo, path), join(root, path)); }
  const panel = join(root, "web-panel", "open-panel.mjs");
  put(panel, 'import { absent } from "./other.mjs"; export const main = absent;\n');
  put(join(root, "web-panel", "other.mjs"), "export const old = 1;\n");
  put(updatePaths(root).record, "{}");
  put(updatePaths(root).resume, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(panel)}, "export const main = () => process.exit(process.argv.includes('--no-browser') ? 5 : 6); export const panelRunning = async () => false;");\n`);
  const { code, stderr } = await run([join(root, "web-panel", "open.mjs"), "--no-browser"], process.env);
  assert.equal(code, 5, stderr);
  const gate = readFileSync(join(repo, "console-core", "update-gate.mjs"), "utf8");
  assert.deepEqual([...gate.matchAll(/^import .* from "(.+)";$/gm)].filter(([, from]) => !from.startsWith("node:")), [], "ворота — только на Node");
  put(updatePaths(root).record, JSON.stringify({ node: "/нет/node" }));
  assert.deepEqual(nodePrograms(root), ["/нет/node", "node"]);
});

test("сообщение «Liver заканчивает обновление»: только если долго, и убирается", async () => {
  const shown = [];
  const start = (program, args) => { const entry = { program, args, killed: false }; shown.push(entry); return { on() {}, unref() {}, kill() { entry.killed = true; } }; };
  const command = (text) => ["show", [text], {}];
  noticeAfter("быстро", { afterMs: 50, command, start })();
  await sleep(150);
  assert.deepEqual(shown, []);
  const hide = noticeAfter("долго", { afterMs: 10, command, start });
  await sleep(150);
  hide();
  assert.deepEqual(shown, [{ program: "show", args: ["долго"], killed: true }]);
  const text = `"; $(x) 'y'`;
  const [, winArgs, winEnv] = noticeCommand(text, "win32", {});
  assert.ok(winEnv.LIVER_TEXT === text && !winArgs.join(" ").includes(text));
  for (const platform of ["darwin", "linux"]) assert.equal(noticeCommand(text, platform, {})[1].at(-1), text, "текст — отдельным параметром");
});

test("Windows: окно сообщения видно человеку, хотя PowerShell запущен скрытым", { skip: !(process.platform === "win32" && process.env.LIVER_REAL_ELEVATION_TESTS === "1") && "окно на экране — только на машине GitHub" }, async () => {
  let pid = 0;
  const hide = noticeAfter("проверка", { afterMs: 0, start: (...args) => { const child = spawn(args[0], args[1], { ...args[2], windowsHide: true }); pid = child.pid; return child; } });
  try {
    const title = () => execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).MainWindowTitle`], { windowsHide: true, encoding: "utf8", env: windowsPowerShellEnv() }).trim();
    let got = "";
    await sleep(200);
    for (const deadline = Date.now() + 60_000; got !== "Liver" && Date.now() < deadline;) { got = title(); await sleep(300); }
    assert.equal(got, "Liver");
  } finally { hide(); }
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
test("отдельного Node нет — восстанавливает сам Electron: сторож и resume.sh", { skip: !existsSync(electron) && "Electron не установлен" }, async () => {
  const variable = process.env.ELECTRON_RUN_AS_NODE;
  delete process.env.ELECTRON_RUN_AS_NODE;
  try {
    for (const how of process.platform === "win32" ? ["watch"] : ["watch", "shell"]) {
      const at = await broken();
      const { dir, record, shell } = updatePaths(at.root);
      const release = await openUpdateRecord(at.root, JSON.parse(readFileSync(record, "utf8")), { node: { program: electron, electron: true } });
      assert.equal(JSON.parse(readFileSync(record, "utf8")).node, electron);
      if (how === "shell") execFileSync("/bin/sh", [shell, "--wait", "120000"], { windowsHide: true, env: at.env, timeout: 120_000 });
      release();
      for (const deadline = Date.now() + 120_000; existsSync(dir) && Date.now() < deadline;) await sleep(200);
      assert.equal(existsSync(dir), false, how);
      assert.deepEqual(state(at.root), OLD, how);
    }
  } finally { if (variable !== undefined) process.env.ELECTRON_RUN_AS_NODE = variable; }
});

test("программа Liver: с записью отдаёт восстановление и выходит, не загружая своих модулей", { skip: !existsSync(electron) && "Electron не установлен" }, async () => {
  const root = join(base, "program");
  const appDir = join(root, "desktop");
  put(join(appDir, "package.json"), '{ "name": "t", "type": "module", "main": "start.mjs" }\n');
  cpSync(join(import.meta.dirname, "..", "desktop", "start.mjs"), join(appDir, "start.mjs"));
  mkdirSync(join(root, "console-core"));
  cpSync(join(import.meta.dirname, "..", "console-core", "update-gate.mjs"), join(root, "console-core", "update-gate.mjs"));
  put(join(appDir, "main.mjs"), 'import { app } from "electron"; import { writeFileSync } from "node:fs"; writeFileSync(new URL("main", import.meta.url), ""); app.exit(0);\n');
  put(join(appDir, "rights.mjs"), "export const settleRights = async () => false;\n");
  put(updatePaths(root).resume, 'import { writeFileSync } from "node:fs"; writeFileSync(new URL("argv.json", import.meta.url), JSON.stringify([...process.argv.slice(2), process.env.ELECTRON_RUN_AS_NODE])); process.send("ready");\n');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const start = async (...args) => { await exited(spawn(electron, [appDir, ...args], { env, stdio: "ignore", windowsHide: true }), { timeoutMs: 60_000 }); };
  const argv = join(updatePaths(root).dir, "argv.json");
  // Записан Node, которого уже нет (найдётся другой), и сам Electron — отдельного Node не было.
  for (const node of [join(root, "нет-такого-node"), electron]) {
    rmSync(argv, { force: true });
    put(updatePaths(root).record, JSON.stringify({ node }));
    await start("--mine");
    for (const deadline = Date.now() + 30_000; !existsSync(argv) && Date.now() < deadline;) await sleep(100);
    const got = JSON.parse(readFileSync(argv, "utf8"));
    assert.deepEqual([got[0], got[2], ...got.slice(-2)], ["--wait-pid", "--open", "--mine", "1"], node);
  }
  assert.equal(existsSync(join(appDir, "main")), false);
  await start("--liver-update-resumed");
  assert.ok(existsSync(join(appDir, "main")), "после восстановления — сама программа");
});
