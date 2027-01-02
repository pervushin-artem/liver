// Испытание новой версии (console-core/update-trial.mjs, web-panel/server-trial.mjs): поставленная версия, которая
// не подтвердила, что работает, возвращается — настоящим git и настоящими процессами: «сервер» новой версии
// остановлен, прежняя версия запущена, владельцу сказано один раз. Подтвердила, остановлена человеком, прежний
// сервер ещё жив — версия остаётся.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { notifyOwner } from "../console-core/owner-notice.mjs";
import { clearStopMark, writeStopMark } from "../console-core/panel-stop-mark.mjs";
import { runsScript, runsScriptWindows, scriptProcesses } from "../console-core/platform/own-scripts.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { openGate } from "../console-core/update-gate.mjs";
import { readProblems, updatePaths } from "../console-core/update-journal.mjs";
import { acceptTrial, readTrial, rejectVersion, rejectedVersion, watchTrial } from "../console-core/update-trial.mjs";
import { applyUpdate } from "../console-core/update.mjs";
import { createSteadyCount } from "../web-panel/server-trial.mjs";
import { exited, removeTestDir } from "./helpers/cleanup.mjs";

const base = mkdtempSync(join(tmpdir(), "ac-update-trial-"));
after(() => removeTestDir(base));
const git = (cwd, ...args) => execFileSync("git", args, { windowsHide: true, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

/** Программа двух версий. «Сервер» живёт, пока не убьют; перезапуск и сообщение владельцу пишут, что их звали. */
const template = join(base, "template");
{
  const work = join(base, "work");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  git(work, "config", "user.email", "test@example.com");
  git(work, "config", "user.name", "t");
  git(work, "config", "core.autocrlf", "false");
  const mark = (name, value) => `import { appendFileSync } from "node:fs";\nappendFileSync(new URL("../../${name}", import.meta.url), ${value} + "\\n");\n`;
  const version = (number, libs) => {
    put(join(work, "VERSION"), `${number}\n`);
    put(join(work, "web-panel", "server.mjs"), "setInterval(() => {}, 1000);\n");
    put(join(work, "web-panel", "restart.mjs"), mark("restarted", `"${number}"`));
    put(join(work, "console-core", "owner-notice.mjs"), mark("told", "process.argv.slice(2).join(' ')"));
    put(join(work, "codex-bridge", "package.json"), "{}\n");
    put(join(work, "codex-bridge", "package-lock.json"), `${libs}\n`);
    put(join(work, ".gitignore"), "node_modules\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", number);
    git(work, "tag", "-a", `v${number}`, "-m", number);
  };
  version("1.0.0", "libs 1");
  version("1.1.0", "libs 2");
  git(base, "clone", "-q", "-c", "core.autocrlf=false", work, template);
  git(template, "reset", "-q", "--hard", "v1.0.0");
  put(join(template, "codex-bridge", "node_modules", "version"), "libs 1\n");
}

let count = 0;
/** Поставить v1.1.0 с испытанием. → папка программы, каталог панели и порт её метки «остановлена». */
async function installed({ trial = true } = {}) {
  const dir = join(base, `i${++count}`);
  const at = { dir, root: join(dir, "app"), home: join(dir, "home"), port: 1000 + count, from: null, to: null };
  cpSync(template, at.root, { recursive: true });
  put(join(at.home, "web-panel.json"), JSON.stringify({ port: at.port }));
  at.from = git(at.root, "rev-parse", "HEAD");
  await applyUpdate("v1.1.0", {
    env: { ...process.env, AGENT_CONSOLE_HOME: at.home, LIVER_UPDATE_LOGIN: "off" }, root: at.root, trial,
    prepareParts: async () => {}, installHost: async () => {}, desktopInstalled: () => true, selfCheck: async () => {},
    installLibs: async (_dir, cwd) => put(join(cwd, "node_modules", "version"), readFileSync(join(cwd, "package-lock.json"), "utf8")),
  });
  at.to = git(at.root, "rev-parse", "HEAD");
  assert.notEqual(at.to, at.from);
  if (trial) await dropWatcher(at.root);
  return at;
}
const lockOwner = (root) => { try { return JSON.parse(readFileSync(updatePaths(root).lock, "utf8")).pid; } catch { return 0; /* замка нет или он ещё пишется */ } };
/** Настоящий сторож обновления ждал бы конца этого процесса: убить его — как пропажа питания, дальше сторожит сам тест. */
async function dropWatcher(root) {
  for (const deadline = Date.now() + 60_000; ; await sleep(50)) {
    const pid = lockOwner(root);
    if (pid && pid !== process.pid) {
      process.kill(pid, "SIGKILL");
      while (pidAlive(pid)) await sleep(50);
      rmSync(updatePaths(root).lock, { force: true }); // замок мёртвого снимают не сразу (file-lock.mjs)
      return;
    }
    assert.ok(Date.now() < deadline, "после обновления испытание сторожит отдельный процесс");
  }
}
const libs = ({ root }) => readFileSync(join(root, "codex-bridge", "node_modules", "version"), "utf8").trim();
const lines = (at, name) => (existsSync(join(at.dir, name)) ? readFileSync(join(at.dir, name), "utf8").trim().split("\n") : []);
/** Сторож — прежний код из копии, как в жизни. */
async function watch(at, options = {}, argv = ["--trial"]) {
  const { resumeUpdate } = await import(pathToFileURL(join(updatePaths(at.root).code, "console-core", "update-recover.mjs")).href);
  return resumeUpdate({ root: at.root, argv, watch: { limitMs: 300, stepMs: 50, stoppedMs: 500, applierAlive: () => false, ...options } });
}

test("версия не подтвердила, что работает: её сервер остановлен, прежняя — целиком и запущена, владельцу сказано один раз", async () => {
  const at = await installed();
  assert.deepEqual([existsSync(updatePaths(at.root).record), readTrial(at.root).to, libs(at)], [false, at.to, "libs 2"]);
  const server = spawn(process.execPath, [join(at.root, "web-panel", "server.mjs")], { windowsHide: true, stdio: "ignore" });
  const gone = exited(server, { timeoutMs: 120_000, what: "сервер новой версии" });
  assert.equal(await watch(at), 0);
  await gone;
  assert.deepEqual([git(at.root, "rev-parse", "HEAD"), libs(at), git(at.root, "status", "--porcelain")], [at.from, "libs 1", ""]);
  assert.deepEqual(lines(at, "restarted"), ["1.0.0"], "запущена прежняя версия");
  assert.equal(lines(at, "told").length, 1);
  assert.match(lines(at, "told")[0], /^update\.reverted \{"current":"1\.0+","tag":"1\.1/);
  assert.deepEqual(readProblems(at.home).map(({ key }) => key), ["update.reverted"]);
  assert.ok(rejectedVersion(at.home, at.to), "сама панель её больше не поставит");
  assert.equal(existsSync(updatePaths(at.root).dir), false, "папка обновления убрана");
});

test("возврат оборвался — его доводит любой следующий запуск с теми же словами", async () => {
  const at = await installed();
  const { record, trial } = updatePaths(at.root);
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(trial, "utf8")), reverted: true }));
  assert.equal(await watch(at, {}, ["--wait", "5000"]), 0);
  assert.deepEqual([git(at.root, "rev-parse", "HEAD"), libs(at), existsSync(updatePaths(at.root).dir)], [at.from, "libs 1", false]);
  assert.deepEqual(readProblems(at.home).map(({ key }) => key), ["update.reverted"]);
  assert.ok(rejectedVersion(at.home, at.to));
});

test("возврат не закончился с первого раза: версия уже отвергнута, владельцу сказано; отказ обновиться испытания не отменяет", async () => {
  const at = await installed();
  const options = { env: { AGENT_CONSOLE_HOME: at.home }, root: at.root };
  await assert.rejects(applyUpdate("v1.1.0", options), { key: "update.not_newer" });
  assert.ok(readTrial(at.root), "испытание осталось");
  let rejected = null;
  const told = [];
  const code = await watchTrial(at.root, {
    limitMs: 100, stepMs: 20, applierAlive: () => false, start: async () => {}, tell: async () => { told.push(1); },
    stop: async () => { rejected = rejectedVersion(at.home, at.to); },
    restore: async () => ({ code: 3, whole: true, done: null }), // библиотеки держит другая программа
  });
  assert.deepEqual([code, rejected, told.length], [3, true, 1]);
});

test("запись испытания не прочиталась — это не «испытания нет»", () => {
  const root = join(base, "unreadable");
  mkdirSync(updatePaths(root).trial, { recursive: true }); // папка вместо файла: чтение падает на всех системах
  assert.throws(() => readTrial(root));
  assert.equal(readTrial(join(base, "нет")), null);
});

test("подтвердила — остаётся, папка обновления убрана; пока идёт испытание, второе обновление не начинается", async () => {
  const at = await installed();
  rejectVersion(at.home, at.to); // прежде не работала, а теперь поставлена кнопкой и работает
  const watching = watch(at, { limitMs: 60_000 });
  while (lockOwner(at.root) !== process.pid) await sleep(20);
  await assert.rejects(applyUpdate("v1.1.0", { env: { AGENT_CONSOLE_HOME: at.home }, root: at.root }), { key: "update.busy" });
  acceptTrial(at.root, at.home);
  assert.equal(await watching, 0);
  assert.deepEqual([git(at.root, "rev-parse", "HEAD"), libs(at), existsSync(updatePaths(at.root).dir)], [at.to, "libs 2", false]);
  assert.deepEqual([lines(at, "restarted"), lines(at, "told"), rejectedVersion(at.home, at.to)], [[], [], false]);

  const alone = await installed();
  acceptTrial(alone.root, alone.home);
  assert.equal(existsSync(updatePaths(alone.root).dir), false, "сторожа нет — прибирает сама версия");
});

test("судить нечего: панель остановил человек или прежний сервер ещё не вышел", async () => {
  const at = await installed();
  writeStopMark(at.port, "stop");
  try { assert.equal(await watch(at), 0); } finally { clearStopMark(at.port); }
  assert.deepEqual([git(at.root, "rev-parse", "HEAD"), Boolean(readTrial(at.root))], [at.to, true], "испытание продолжит следующий запуск");

  const starting = await installed();
  writeStopMark(starting.port, "stop");
  setTimeout(() => clearStopMark(starting.port), 300).unref();
  assert.equal(await watch(starting, { stoppedMs: 20_000 }), 0);
  assert.equal(git(starting.root, "rev-parse", "HEAD"), starting.from, "метку снял запуск панели — версию судят");

  let alive = true;
  let over = false;
  const watching = watch(at, { applierAlive: () => alive }).then(() => { over = true; });
  await sleep(1500);
  assert.equal(over, false, "срок не идёт, пока перезапуска не было");
  alive = false;
  await watching;
  assert.equal(git(at.root, "rev-parse", "HEAD"), at.from);
});

test("без испытания (установка, панель не запущена) обновление заканчивается сразу", async () => {
  const at = await installed({ trial: false });
  assert.equal(existsSync(updatePaths(at.root).dir), false);
});

test("сторож пропал вместе с питанием — запуск панели ставит его снова", async () => {
  const root = join(base, "gate");
  const { trial, resume } = updatePaths(root);
  put(resume, 'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("seen", import.meta.url), process.argv.slice(2).join(" "));\n');
  const seen = join(dirname(resume), "seen");
  assert.equal(await openGate({ root, argv: [], running: async () => false }), null);
  await sleep(1000);
  assert.equal(existsSync(seen), false, "испытания нет — ничего не запускается");
  put(trial, "{}");
  assert.equal(await openGate({ root, argv: [], running: async () => false }), null);
  for (const deadline = Date.now() + 30_000; !(existsSync(seen) && readFileSync(seen, "utf8")) && Date.now() < deadline;) await sleep(50);
  assert.equal(readFileSync(seen, "utf8"), "--trial");
});

test("подтверждает только устойчивая работа: сервер отвечает, служба новая и ведёт обход", () => {
  let time = 0;
  const run = (steps, options = {}) => { const step = createSteadyCount({ now: () => time, ...options }); return steps.map((one) => step(one)); };
  const pass = (n, pid = 2) => ({ server: true, service: { pid, writtenAt: n } });
  const six = [1, 2, 3, 4, 5, 6];
  assert.deepEqual(run(six.map((n) => pass(n))), [false, false, false, false, false, true]);
  assert.ok(!run(six.map(() => pass(1))).includes(true), "служба жива, но обхода не ведёт");
  assert.ok(!run(six.map((n) => ({ ...pass(n), server: n !== 4 }))).includes(true), "сервер не ответил — счёт заново");
  assert.ok(!run(six.map((n) => (n === 4 ? { server: true, service: null } : pass(n)))).includes(true), "службы не стало");
  assert.ok(!run(six.map((n) => pass(n, n < 4 ? 2 : 3))).includes(true), "служба перезапускается по кругу");
  assert.ok(!run(six.map((n) => pass(n, 1)), { old: 1 }).includes(true), "отвечает ещё прежняя служба");
  const late = createSteadyCount({ old: 1, now: () => time });
  time = 3 * 60_000;
  assert.ok(six.map((n) => late(pass(n, 1))).includes(true), "прежняя не выходит сама — новая версия ни при чём");
});

test("процесс, который выполняет файл, узнаётся; упоминание файла в чужой команде — нет", async () => {
  assert.ok(runsScript("/usr/bin/node /a b/web-panel/server.mjs --x", "/a b/web-panel/server.mjs"));
  assert.ok(runsScript("/Applications/A b/Electron /x/server.mjs", "/x/server.mjs"));
  for (const command of ["vim /x/server.mjs", "sh -c node /x/server.mjs", "node /x/server.mjs.bak", "node --check /x/server.mjs", "/x/server.mjs"]) assert.ok(!runsScript(command, "/x/server.mjs"), command);
  const own = ["C:\\A b\\web-panel\\server.mjs"];
  assert.ok(runsScriptWindows('"C:\\n o\\node.exe" "c:\\a B\\web-panel\\server.mjs" --x', own));
  assert.ok(runsScriptWindows('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\\A b\\web-panel\\server.mjs" -Headless', own));
  for (const command of ['powershell.exe -Command "Get-Content \'C:\\A b\\web-panel\\server.mjs\'"', 'node.exe x.mjs "C:\\A b\\web-panel\\server.mjs"', ""]) assert.ok(!runsScriptWindows(command, own), command);
  const script = join(base, "папка 1", "alive.mjs");
  put(script, "setInterval(() => {}, 1000);\n");
  const child = spawn(process.execPath, [script], { windowsHide: true, stdio: "ignore" });
  const gone = exited(child, { timeoutMs: 60_000, what: "процесс проверки" });
  try {
    await sleep(500);
    assert.deepEqual(scriptProcesses([script]), [child.pid]);
    assert.deepEqual(scriptProcesses([join(base, "другой.mjs")]), []);
  } finally { child.kill("SIGKILL"); await gone; }
  assert.equal(pidAlive(child.pid), false);
});

test("сообщение владельцу: один бот, сбой одного — другой, без дублей и без круга", async () => {
  const env = { AGENT_CONSOLE_HOME: join(base, "notice") };
  const agents = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const attempt = async (kinds, rounds = 1) => {
    const sent = [];
    let round = 0;
    const ok = await notifyOwner("update.reverted", { current: "1", tag: "2" }, { env, agents, target: (agent) => agent.id, wait: async () => { round++; }, send: async (id, text) => {
      sent.push(id);
      assert.match(text, /Liver/);
      const kind = (round < rounds && kinds[id]) || (kinds[id] === "always" ? "network" : null);
      if (kind) throw Object.assign(new Error(kind), { kind });
    } });
    return [ok, sent.join("")];
  };
  assert.deepEqual(await attempt({}), [true, "a"]);
  assert.deepEqual(await attempt({ a: "nobody" }), [true, "ab"]);
  assert.deepEqual(await attempt({ a: "uncertain" }), [true, "a"], "могло дойти — второго не шлём");
  assert.deepEqual(await attempt({ a: "nobody", b: "nobody", c: "refused" }), [false, "abc"], "повтор ничего не даст");
  assert.deepEqual(await attempt({ a: "network", b: "network", c: "network" }), [true, "abca"], "сети ещё не было — повтор");
  assert.deepEqual(await attempt({ a: "always", b: "always", c: "always" }, 0), [false, "abc".repeat(4)], "повторов — с пределом");
});
