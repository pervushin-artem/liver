// Запуск и снятие процесса со всем, что он запустил (console-core/platform/process-tree.mjs): выбор
// и запасной путь — на данных на любой системе; на Windows — настоящая обёртка с заданием
// (tree-job-win.cs), настоящие процессы: каналы и код выхода, внук без родителя, чужая программа с
// номером родителя из дерева, служба панели под агентом, смерть запустившего, задание агента
// снаружи, отказ обёртки. Снимаются только процессы, которые тест запустил сам.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { jobTargets, killBeforeExit, killTree, prepareTree, programFile, spawnTree, takeSnapshotOnce, wrappedSpawn, wrapperPid } from "../console-core/platform/process-tree.mjs";
import { createTreeJobTool, findCsc, treeJobToolPath } from "../console-core/platform/tree-job-tool.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { spread, summary } from "../tools/measure-tree.mjs";
import { exited, pidGone, removeTestDir } from "./helpers/cleanup.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const TREE = pathToFileURL(join(repo, "console-core", "platform", "process-tree.mjs")).href;
const windowsOnly = { skip: process.platform !== "win32" && "только Windows", timeout: 180_000 };
const HOLD = "setInterval(() => {}, 1000);";

const members = (pids, rows) => `JOB ${pids.join(" ")}\n${rows.map(([pid, ppid, command]) => [pid, ppid, 1, 1, "x.exe", command].join("\t")).join("\n")}\nEND private\n`;

/** Поддельная обёртка: ответы по порядку; calls — что у неё спросили. */
function fakeRun(...answers) {
  const calls = [];
  const run = (path, args, options) => { calls.push(args); assert.ok(options.timeout > 0, "срок есть у каждого вопроса"); return answers.shift() ?? { status: 0, stdout: "NONE\n" }; };
  return { run, calls };
}
const ok = (stdout) => ({ status: 0, stdout });

/** Обёртка для spawnTree без сборки: путь (или null) и всё, что о ней сказано. */
function fakeTool(path) {
  const said = [];
  return { said, path: () => path, prepare: async () => path, fail: (text) => said.push(["fail", text]), report: (kind, text) => said.push([kind, text]), setLog() {} };
}
const failed = () => { throw new Error("снимка нет"); };
/** Снять по заданию: сбой снимка killTree не роняет, поэтому запасной путь виден по флагу. */
function killByJob(child) {
  let fallback = false;
  killTree(child, { snapshot: () => { fallback = true; return []; } });
  assert.equal(fallback, false, "снято по заданию, а не по снимку");
}

/** Служба панели для настоящих процессов: скрипт по её пути, который только ждёт. */
const PANEL_DIR = mkdtempSync(join(tmpdir(), "liver-panel-"));
const PANEL_SCRIPT = join(PANEL_DIR, "web-panel", "server.mjs");
before(async () => {
  mkdirSync(dirname(PANEL_SCRIPT));
  writeFileSync(PANEL_SCRIPT, HOLD);
  await prepareTree();
});
after(() => removeTestDir(PANEL_DIR));

test("кого снять: участники задания; службы панели и всё под ними — нет; сама программа — всегда", () => {
  const rows = [
    [10, 1, "liver-job.exe run claude"], [11, 10, "claude --add-dir C:\\app\\install\\setup.mjs"], [12, 11, "node chat-mcp.mjs"],
    [13, 99, "node orphan.js"], [14, 98, "powershell -File C:\\app\\panel\\launch-all.ps1"], [15, 14, "node child.js"], [50, 12, "discord.exe"],
  ];
  const picked = jobTargets(members([11, 12, 13, 14, 15], rows), 10);
  assert.deepEqual(picked.targets, [11, 12, 13], "внук без родителя — участник; программа с командой, похожей на службу, — тоже");
  assert.deepEqual(picked.spared.sort(), [14, 15]);
  assert.ok(!picked.targets.includes(50), "не участник, хоть и ребёнок участника по номеру");
  assert.deepEqual(jobTargets("JOB \nEND private\n", 10), { targets: [], spared: [] });
});

test("команда агента, где назван путь службы, снимается; окно Windows Terminal со вкладками — нет", () => {
  const role = "claude --append-system-prompt \"смотри console-host/start.mjs\"";
  const rows = [[10, 1, "liver-job.exe run node"], [11, 10, "node router.mjs"], [12, 11, role], [13, 12, "git diff console-host/start.mjs"], [14, 12, "node --check web-panel/server.mjs"],
    [20, 97, '"C:\\Program Files\\WindowsApps\\T\\WindowsTerminal.exe" -w x'], [21, 20, "powershell -File C:\\x\\any.ps1"]];
  const picked = jobTargets(members([11, 12, 13, 14, 20, 21], rows), 10);
  assert.deepEqual([picked.targets, picked.spared.sort()], [[11, 12, 13, 14], [20, 21]]);
});

test("чужой агент под службой, которая уже вышла: его лаунчер, всё под ним и участники его задания живут", () => {
  const launcher = [20, 97, 'powershell.exe -NoProfile -File "C:\\a b\\agents\\codex\\launch.ps1" -AgentId other'];
  const rows = [[10, 1, "liver-job.exe run claude"], [11, 10, "claude"], [12, 96, "node orphan-of-session.js"], launcher, [21, 20, "node bridge.mjs"], [22, 95, "node orphan-of-other.js"]];
  const text = members([11, 12, 20, 21, 22], rows).replace("\n", "\nNESTED 20 20 21 22\n");
  const picked = jobTargets(text, 10);
  assert.deepEqual([picked.targets, picked.spared.sort()], [[11, 12], [20, 21, 22]]);
  assert.deepEqual(jobTargets(members([11, 12, 20, 21, 22], rows), 10).targets, [11, 12, 22], "негатив-контроль: без задания сирота чужого агента не узнаётся");
});

test("остановка на Windows: всё задание разом; есть служба панели — по номерам участников", () => {
  const killed = [];
  const at = (run, bound = false) => ({ platform: "win32", run, tree: { path: "w.exe", bound, report: (kind, text) => assert.fail(text) }, kill: (pid) => killed.push(pid), snapshot: () => assert.fail("снимок не нужен") });
  const all = fakeRun(ok(members([11, 12], [[11, 10, "claude"], [12, 11, "node"]])), ok("DONE\n"));
  killTree({ pid: 10 }, at(all.run));
  assert.deepEqual(all.calls, [["members", "10"], ["kill", "10", "all"]]);
  assert.deepEqual(killed.splice(0), [10], "по номеру — только обёртка");

  const panel = [14, 98, "powershell -File C:\\app\\panel\\launch-all.ps1"];
  const some = fakeRun(ok(members([11, 14], [[11, 10, "claude"], panel])), ok("DONE\n"), ok(members([14], [panel])));
  killTree({ pid: 10 }, at(some.run));
  assert.deepEqual(some.calls, [["members", "10"], ["kill", "10", "11"], ["members", "10"]], "служба панели не названа ни разу");
  assert.deepEqual(killed.splice(0), [10]);

  const none = fakeRun();
  killTree({ pid: 10 }, at(none.run, true));
  assert.deepEqual([none.calls, killed.splice(0)], [[], [10]], "bound: снята обёртка — остальное снимает система");
});

test("обёртка не ответила или упала на любом круге, задания нет — запасной путь по снимку и строка в журнал; уже вышедший не трогается", () => {
  const rows = [{ pid: 10, ppid: 1, created: 5 }, { pid: 11, ppid: 10, created: 6 }, { pid: 60, ppid: 11, created: 1 }];
  const listed = ok(members([11], [[11, 10, "claude"]]));
  const withPanel = ok(members([11, 14], [[11, 10, "claude"], [14, 98, "node web-panel/server.mjs"]]));
  const timeout = { error: new Error("ETIMEDOUT"), status: null };
  for (const answers of [[timeout], [{ status: 127, stdout: "" }], [ok("NONE\n")], [ok("мусор")], [listed, timeout], [withPanel, timeout], [withPanel, ok("DONE\n"), timeout], [withPanel, ok("DONE\n"), { status: 127, stdout: "" }]]) {
    const killed = [];
    const said = [];
    killTree({ pid: 10 }, { platform: "win32", run: fakeRun(...answers).run, tree: { path: "w.exe", bound: false, report: (kind) => said.push(kind) }, snapshot: () => rows, kill: (pid) => killed.push(pid) });
    assert.deepEqual([killed, said], [[11, 10], ["stop"]], JSON.stringify(answers));
  }
  const gone = [];
  killTree({ pid: 10 }, { platform: "win32", run: fakeRun(withPanel, ok("DONE\n"), ok("NONE\n")).run, tree: { path: "w.exe", bound: false, report: (kind, text) => assert.fail(text) }, snapshot: failed, kill: (pid) => gone.push(pid) });
  assert.deepEqual(gone, [10], "задание ушло после первого круга — снято");
  for (const gone of [{ exitCode: 0 }, { exitCode: null, signalCode: "SIGTERM" }]) {
    killTree({ pid: 10, ...gone }, { platform: "win32", snapshot: () => assert.fail("номер уже мог достаться другому"), kill: () => assert.fail("не наш") });
  }
});

test("запасной путь щадит службы панели и чужих агентов, а с bound — никого; нет снимка — снят сам процесс, причина в журнале", () => {
  const row = (pid, ppid, command) => ({ pid, ppid, created: pid, command });
  const rows = [row(10, 1, "claude"), row(11, 10, "node chat-mcp.mjs"), row(12, 11, "node C:\\app\\web-panel\\server.mjs"), row(13, 12, "node child.js"), row(14, 11, "powershell -File C:\\app\\agents\\claude\\launch.ps1 -AgentId x")];
  const stop = (tree, snapshot = () => rows) => { const killed = []; killTree({ pid: 10 }, { platform: "win32", tree, snapshot, kill: (pid) => killed.push(pid) }); return killed; };
  const said = [];
  const report = (kind) => said.push(kind);
  assert.deepEqual(stop({ path: null, bound: false, report }), [11, 10]);
  assert.deepEqual(stop({ path: null, bound: true, report }).sort(), [10, 11, 12, 13, 14]);
  assert.deepEqual(said, []);
  assert.deepEqual(stop({ path: null, bound: false, report }, failed), [10]);
  assert.deepEqual(said, ["snapshot"]);
});

test("разовый снимок: собранной обёрткой; не собрана — собрать; не вышло — запасным путём", async () => {
  const text = "7\t1\t5\t1\tx.exe\tx\nEND private\n";
  const spare = [{ pid: 9 }];
  const take = async (options) => {
    const calls = [];
    const rows = await takeSnapshotOnce({
      env: {}, toolPath: () => "built.exe", exists: () => true, fallback: () => spare, ...options,
      tool: { prepare: async () => { calls.push("prepare"); return options.prepared ?? null; } },
      run: async (path, args) => { calls.push([path, ...args].join(" ")); return options.answer ?? ok(text); },
    });
    return [calls, rows.map((row) => row.pid)];
  };
  assert.deepEqual(await take({}), [["built.exe snapshot"], [7]]);
  assert.deepEqual(await take({ exists: () => false, prepared: "new.exe" }), [["prepare", "new.exe snapshot"], [7]]);
  assert.deepEqual(await take({ exists: () => false }), [["prepare"], [9]], "собрать нельзя");
  assert.deepEqual(await take({ answer: { error: new Error("срок"), status: null } }), [["built.exe snapshot"], [9]]);
});

test("Windows: разовый снимок настоящий — в нём сам тест с тем же временем запуска", windowsOnly, async () => {
  const [first, second] = [await takeSnapshotOnce(), await takeSnapshotOnce({ exists: () => false, tool: { prepare: async () => null } })];
  const self = (rows) => rows.find((row) => row.pid === process.pid)?.created;
  assert.ok(self(first) > 0);
  assert.equal(self(second), self(first), "запасной путь даёт то же время: по нему сверяют, тот ли процесс");
});

test("какой файл запустит обёртка: тот же, что Node; пакетный файл, путь от текущей папки и ненайденное — самому Node", () => {
  const files = new Set(["C:\\a\\tool.cmd", "C:\\b\\tool.exe", "C:\\b\\only.cmd", "C:\\b\\py3.12.exe", "C:\\b\\two.com", "C:\\b\\two.exe", "C:\\b\\plain"]);
  const find = (program) => programFile(program, { PATH: '"C:\\a";relative;C:\\b' }, (file) => files.has(file));
  assert.equal(find("tool"), "C:\\b\\tool.exe");
  assert.equal(find("two"), "C:\\b\\two.com", ".com раньше .exe");
  assert.equal(find("py3.12"), "C:\\b\\py3.12.exe", "точка в имени — не расширение программы");
  assert.equal(find("C:\\b\\tool"), "C:\\b\\tool.exe", "полный путь — по тем же правилам");
  assert.equal(find("C:/b/tool.exe"), "C:\\b\\tool.exe");
  for (const other of ["tool.cmd", "C:\\b\\only.cmd", "only", "C:\\b\\plain", ".\\tool.exe", "b\\tool", "нет"]) assert.equal(find(other), null, other);
});

test("запуск: Linux и macOS — своей группой, Windows без обёртки — как есть; окна нет нигде", () => {
  const calls = [];
  const run = (program, args, options) => { calls.push([program, args, options]); return { pid: 5, on() {} }; };
  spawnTree("/bin/x", ["a"], { stdio: "ignore", bound: true }, { platform: "linux", run });
  assert.deepEqual(calls.shift(), ["/bin/x", ["a"], { stdio: "ignore", windowsHide: true, detached: true }]);
  const none = fakeTool(null);
  const child = spawnTree("p.exe", ["a"], { env: { A: "1" }, panelEnv: { AGENT_CONSOLE_HOME: "x" } }, { platform: "win32", run, find: () => "p.exe", tool: none });
  assert.deepEqual(calls.shift(), ["p.exe", ["a"], { env: { A: "1" }, windowsHide: true }], "panelEnv процессу не уходит");
  assert.equal(wrapperPid(child), null);
  assert.deepEqual(none.said, [], "почему обёртки нет, говорит она сама");
  const unknown = fakeTool("w.exe");
  spawnTree("tool.cmd", [], { env: {} }, { platform: "win32", run, find: () => null, tool: unknown });
  assert.equal(calls.shift()[0], "tool.cmd", "не .exe — обёртка не берётся");
  assert.equal(unknown.said[0][0], "program");

  assert.deepEqual(wrappedSpawn("w.exe", "p.exe", ["a b"], { cwd: "d" }), { program: "w.exe", args: ["run", "p.exe", "a b"], options: { cwd: "d" } });
  assert.deepEqual(wrappedSpawn("C:\\a b\\w.exe", "C:\\cmd.exe", ["claude", "--tools", '""'], { shell: true }, true), {
    program: "C:\\a b\\w.exe", args: ["bound", '"C:\\cmd.exe"', "/d", "/s", "/c", '"claude --tools """'], options: { argv0: '"C:\\a b\\w.exe"', windowsVerbatimArguments: true },
  }, "строка cmd — как у Node с shell: true");
});

test("обёртка не запустилась (антивирус, запрет) — та же программа без неё, ошибки вызывающий не видит, журнал видит", () => {
  const denied = new Error("UNKNOWN");
  for (const refuse of [() => { throw denied; }, () => ({ pid: undefined, on: (name, listener) => { assert.equal(name, "error"); listener(denied); } })]) {
    const programs = [];
    const tool = fakeTool("w.exe");
    const run = (program) => { programs.push(program); return program === "w.exe" ? refuse() : { pid: 7 }; };
    const child = spawnTree("p.exe", [], {}, { platform: "win32", run, find: () => "p.exe", tool });
    assert.deepEqual([programs, child.pid, wrapperPid(child)], [["w.exe", "p.exe"], 7, null]);
    assert.match(tool.said.map(([kind, text]) => `${kind} ${text}`).join(), /^fail does not start: UNKNOWN$/);
  }
});

test("не запустилась и сама программа или строка на пределе — обёртка не виновата и служит дальше", async () => {
  /** Отказ, как у Node: child без pid, а 'error' — после возврата spawn. */
  const refused = (code) => { const child = new EventEmitter(); process.nextTick(() => child.emit("error", Object.assign(new Error(code), { code }))); return child; };
  const start = async (wrapper, plain) => {
    const tool = fakeTool("w.exe");
    const child = spawnTree("p.exe", [], {}, { platform: "win32", run: (program) => (program === "w.exe" ? wrapper() : plain()), find: () => "p.exe", tool });
    const error = child.pid === undefined ? await new Promise((done) => child.once("error", done)) : null;
    await new Promise((done) => setImmediate(done));
    return [error?.code ?? null, tool.said.map(([kind]) => kind)];
  };
  assert.deepEqual(await start(() => refused("ENOENT"), () => refused("ENOENT")), ["ENOENT", []], "нет рабочей папки: ошибка — вызывающему");
  assert.deepEqual(await start(() => refused("EACCES"), () => ({ pid: 7 })), [null, ["fail"]], "негатив-контроль: программа запустилась — дело в обёртке");
  assert.deepEqual(await start(() => refused("ENAMETOOLONG"), () => ({ pid: 7 })), [null, ["program"]], "не вошёл только путь обёртки");
  const tool = fakeTool("w.exe");
  assert.throws(() => spawnTree("p.exe", [], {}, { platform: "win32", run: () => { throw new Error("ENAMETOOLONG"); }, find: () => "p.exe", tool }), /ENAMETOOLONG/);
  assert.deepEqual(tool.said, []);
});

test("подготовка: ожидание прерывает остановка — и начатое, и ещё не начатое", async () => {
  const never = { prepare: () => new Promise(() => {}), setLog() {} };
  const stop = new AbortController();
  let ended = false;
  const waiting = prepareTree({ signal: stop.signal, waitMs: 60_000 }, { platform: "win32", tool: never }).then(() => { ended = true; });
  await new Promise((done) => setImmediate(done));
  assert.equal(ended, false, "негатив-контроль: без остановки ждёт");
  stop.abort();
  await waiting;
  await prepareTree({ signal: stop.signal, waitMs: 60_000 }, { platform: "win32", tool: never });
});

test("подготовка: исходник обёртки не читается (идёт обновление) — после срока попытка повторяется и удаётся", async () => {
  let time = 0;
  let busy = true;
  const said = [];
  const tool = createTreeJobTool({ env: {}, now: () => time, exists: () => true, run: async () => ({ status: 7 }), log: (text) => said.push(text),
    toolPath: () => { if (busy) throw new Error("EBUSY: tree-job-win.cs"); return "w.exe"; } });
  assert.equal(await tool.prepare(), null);
  assert.match(said.join("\n"), /EBUSY: tree-job-win\.cs/);
  busy = false;
  assert.equal(await tool.prepare(), null, "до срока — без неё");
  time += 24 * 3600_000;
  assert.equal(await tool.prepare(), "w.exe");
  assert.equal(tool.path(), "w.exe");
});

test("подготовка: не блокирует и ждёт не дольше срока; пока не готова — null и одна строка; одна на всех; неудача — повтор не раньше срока", async () => {
  const home = mkdtempSync(join(tmpdir(), "liver-tool-"));
  try {
    const said = [];
    let time = 0;
    let finish;
    const calls = [];
    const env = { AGENT_CONSOLE_HOME: join(home, "panel"), SystemRoot: home };
    const run = (file) => { calls.push(file); return new Promise((done) => { finish = done; }); };
    const slow = createTreeJobTool({ env, exists: () => true, now: () => time, run });
    await prepareTree({ log: (text) => said.push(text), waitMs: 20 }, { platform: "win32", tool: slow });
    assert.deepEqual([slow.path(), slow.path(), calls.length], [null, null, 1], "проба одна");
    assert.equal(said.length, 1);
    assert.match(said[0], /not ready yet/);
    const waiting = slow.prepare();
    finish({ status: 7 });
    assert.equal(await waiting, treeJobToolPath(env));
    assert.equal(slow.path(), treeJobToolPath(env));
    slow.fail("denied");
    assert.equal(slow.path(), null, "не запустилась — до срока без неё");
    assert.equal(calls.length, 1);
    time += 24 * 3600_000;
    assert.equal(slow.path(), null);
    assert.equal(calls.length, 2, "через срок — новая попытка");
    finish({ status: 1, stderr: "denied" });
    assert.equal(await slow.prepare(), null);
    assert.match(said.at(-1), /probe exit 1: denied/);

    const warned = [];
    const bare = createTreeJobTool({ env, now: () => time, log: (text) => warned.push(text), run: () => assert.fail("собирать нечем") });
    assert.equal(await bare.prepare(), null);
    assert.equal(await bare.prepare(), null);
    assert.equal(warned.length, 1, warned.join("\n"));
    assert.match(warned[0], /no \.NET Framework compiler/);
    assert.match(findCsc({ env: { SystemRoot: "R" }, arch: "arm64", exists: () => true }), /FrameworkArm64/);
    assert.match(findCsc({ env: { SystemRoot: "R" }, arch: "x64", exists: () => true }), /Framework64/);
    await prepareTree({ log: () => assert.fail("только Windows") }, { platform: "linux", tool: { prepare: () => assert.fail("только Windows") } });
  } finally { removeTestDir(home); }
});

test("killBeforeExit: запущенный с bound снимает только ребёнка — остальное снимет система", () => {
  const calls = [];
  killBeforeExit({ pid: 1, kill: () => calls.push("kill") }, { env: { LIVER_BOUND_JOB: "1" } });
  assert.deepEqual(calls, ["kill"]);
});

test("замер обёртки: середина, худшее и строки таблицы", () => {
  assert.deepEqual(spread([30, 10, 20.4]), { median: 20, max: 30 });
  const text = summary({ start: { direct: [40], wrapped: [60] }, stop: { snapshot: [300], job: [70], bound: [0.2] }, privateBytes: 1024 * 1024, workingSet: 2.5 * 1024 * 1024, firstUse: 900 });
  assert.match(text, /\| First output of node \| 40 ms \(max 40\) \| 60 ms \(max 60\) \|/);
  assert.match(text, /private 1\.0 MB, working set 2\.5 MB/);
});

// --- Windows: настоящая обёртка -----------------------------------------------------------

/** Запустить программу через обёртку; нет обёртки — красный тест, а не запасной путь. */
function wrappedChild(args, options = {}) {
  const child = spawnTree(process.execPath, args, { windowsHide: true, ...options });
  assert.equal(wrapperPid(child), child.pid, "процесс — в обёртке");
  return child;
}

/** Первая строка stdout — JSON. */
async function firstLine(child) {
  let text = "";
  child.stdout.setEncoding("utf8");
  while (!text.includes("\n")) {
    const chunk = await new Promise((done, fail) => { child.stdout.once("data", done); child.once("exit", (code) => fail(new Error(`вышел (${code}) до ответа: ${text}`))); });
    text += chunk;
  }
  return JSON.parse(text.slice(0, text.indexOf("\n")));
}

/** Снять оставшихся: только номера, которые тест получил от своих процессов. */
const sweep = (pids) => { for (const pid of pids) if (pid) { try { process.kill(pid); } catch { /* уже вышел */ } } };

test("Windows: обёртка собрана один раз, аргументы, окружение, папка, каналы, IPC и код выхода доходят как есть", windowsOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), "liver tree ё-"));
  try {
    const args = ["", "a b", 'кавычка " внутри', "хвост\\", "%PATH%", "^&|"];
    const child = wrappedChild(["-e", `
      let input = ""; process.stdin.on("data", (d) => input += d).on("end", () => process.send({ args: process.argv.slice(1), cwd: process.cwd(), mark: process.env.MARK, bound: process.env.LIVER_BOUND_JOB ?? null, input }));
      process.on("message", (m) => { console.log("out " + m); console.error("err " + m); process.exit(m); });`, "--", ...args],
    { cwd: dir, env: { ...process.env, MARK: "метка", LIVER_BOUND_JOB: "чужая" }, stdio: ["pipe", "pipe", "pipe", "ipc"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const reply = new Promise((done) => child.once("message", done));
    child.stdin.end("привет");
    assert.deepEqual(await reply, { args, cwd: dir, mark: "метка", bound: null, input: "привет" });
    const closed = new Promise((done) => child.once("close", done));
    child.send(42);
    assert.equal(await closed, 42);
    assert.deepEqual([out.trim(), err.trim()], ["out 42", "err 42"]);
    assert.ok(existsSync(treeJobToolPath()), "место — от каталога панели");
  } finally { removeTestDir(dir); }
});

test("Windows: программа закрыла свой канал — родитель видит это, не дожидаясь её выхода", windowsOnly, async () => {
  // Канал сверх трёх: номера 0–2 libuv на Windows не закрывает.
  const child = wrappedChild(["-e", `require("fs").closeSync(4); process.disconnect(); ${HOLD}`], { stdio: ["ignore", "ignore", "ignore", "ipc", "pipe"] });
  try {
    await Promise.all([new Promise((done) => { child.stdio[4].once("end", done); child.stdio[4].resume(); }), new Promise((done) => child.once("disconnect", done))]);
    assert.equal(child.exitCode, null, "сам ещё работает");
  } finally { killTree(child); await exited(child); }
});

test("Windows: пробел и кириллица в пути обёртки и программы; пакетный файл без shell — тот же отказ, что без обёртки", windowsOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), "liver папка ё-"));
  try {
    const panelEnv = { ...process.env, AGENT_CONSOLE_HOME: join(dir, "панель моя", "panel") };
    await prepareTree({ panelEnv, log: (text) => assert.fail(text) });
    const program = join(dir, "моя программа.exe");
    copyFileSync(process.execPath, program);
    for (const file of [program, program.slice(0, -".exe".length)]) {
      const child = spawnTree(file, ["-e", "console.log(JSON.stringify([process.execPath, process.argv[1]])); process.exit(5)", "а б"], { panelEnv, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
      assert.equal(wrapperPid(child), child.pid, "в обёртке");
      let out = "";
      child.stdout.on("data", (d) => { out += d; });
      assert.equal(await new Promise((done) => child.once("close", done)), 5);
      assert.deepEqual(JSON.parse(out), [program, "а б"]);
    }
    const batch = join(dir, "x.cmd");
    writeFileSync(batch, "@exit 0\r\n");
    const refusal = (start) => { try { start(); } catch (error) { return error.code; } return null; };
    const plain = refusal(() => spawn(batch, ["a&b"], { stdio: "ignore", windowsHide: true }));
    assert.ok(plain, "негатив-контроль: Node отказывает");
    assert.equal(refusal(() => spawnTree(batch, ["a&b"], { panelEnv, stdio: "ignore", windowsHide: true })), plain);
  } finally { removeTestDir(dir); }
});

test("Windows: служба, поднятая из сессии, запустила другого агента и вышла — остановка сессии его не трогает", windowsOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-other-"));
  const file = (...parts) => { mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true }); return join(dir, ...parts); };
  const q = (text) => `'${text.replace(/'/g, "''")}'`;
  const answer = join(dir, "seen.json");
  // Лаунчер другого агента: своё задание, как у настоящего, и сирота в нём.
  const orphan = file("orphan.cjs");
  writeFileSync(orphan, `const c = require("child_process").spawn(process.execPath, ["-e", "${HOLD}"], { stdio: "ignore", windowsHide: true, detached: true }); require("fs").writeFileSync(process.argv[2], String(c.pid)); c.unref();`);
  const launcher = file("agents", "claude", "launch.ps1");
  writeFileSync(launcher, `\uFEFF$ErrorActionPreference = 'Stop'
. ${q(join(repo, "panel", "agent-job.ps1"))}
Import-AgentJobTypes
$job = [LiverAgentJob]::Enter()
& ${q(process.execPath)} ${q(orphan)} ${q(join(dir, "orphan.txt"))}
[IO.File]::WriteAllText(${q(`${answer}.tmp`)}, (@{ launcher = $PID; orphan = [int](Get-Content ${q(join(dir, "orphan.txt"))}) } | ConvertTo-Json -Compress))
Move-Item ${q(`${answer}.tmp`)} ${q(answer)}
Start-Sleep 600
`);
  const service = file("panel", "launch-all.ps1");
  writeFileSync(service, `\uFEFFStart-Process powershell.exe -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ${q(`"${launcher}"`)}, '-AgentId', 'other')
$until = (Get-Date).AddSeconds(90)
while (-not (Test-Path ${q(answer)}) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 100 }
`);
  const child = wrappedChild(["-e", `const s = require("child_process").spawn(${JSON.stringify(windowsProgram("powershell.exe"))}, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ${JSON.stringify(service)}], { stdio: "ignore", windowsHide: true });
    s.on("exit", () => console.log(JSON.stringify({ program: process.pid, service: s.pid }))); ${HOLD}`], { stdio: ["ignore", "pipe", "ignore"], env: windowsPowerShellEnv() });
  let other = {};
  try {
    const seen = await firstLine(child);
    other = JSON.parse(readFileSync(answer, "utf8"));
    assert.ok(!pidAlive(seen.service) && pidAlive(other.launcher) && pidAlive(other.orphan), "служба вышла, агент работает");
    killByJob(child);
    assert.ok(await pidGone(seen.program), "сессия снята");
    await exited(child);
    assert.ok(pidAlive(other.launcher), "другой агент жив");
    assert.ok(pidAlive(other.orphan), "и его процесс без родителя — тоже");
  } finally {
    killTree(child);
    sweep([other.launcher, other.orphan]);
    for (const pid of [other.launcher, other.orphan]) if (pid) await pidGone(pid);
    removeTestDir(dir);
  }
});

// Программа → средний процесс, который поднимает внука и сразу выходит (или «служба панели»).
const orphanScript = (extra = "") => `
  const { spawn } = require("child_process");
  const middle = spawn(process.execPath, ["-e", ${JSON.stringify(`const c = require("child_process").spawn(process.execPath, ["-e", "${HOLD}"], { stdio: "ignore", windowsHide: true, detached: true }); console.log(c.pid); c.unref();`)}], { windowsHide: true });
  let text = ""; middle.stdout.on("data", (d) => text += d);
  middle.on("close", () => { ${extra} console.log(JSON.stringify({ program: process.pid, orphan: Number(text), panel: typeof panel === "undefined" ? null : panel.pid })); });
  ${HOLD}`;
const PANEL_CHILD = `var panel = spawn(process.execPath, [${JSON.stringify(PANEL_SCRIPT)}], { stdio: "ignore", windowsHide: true, detached: true });`;

test("Windows: снимается и внук, чей родитель вышел; служба панели, поднятая агентом, живёт", windowsOnly, async () => {
  for (const panel of [false, true]) {
    const child = wrappedChild(["-e", orphanScript(panel ? PANEL_CHILD : "")], { stdio: ["ignore", "pipe", "ignore"] });
    let seen = {};
    try {
      seen = await firstLine(child);
      assert.ok(pidAlive(seen.orphan) && (!panel || pidAlive(seen.panel)));
      killByJob(child);
      assert.ok(await pidGone(seen.program), "программа снята");
      assert.ok(await pidGone(seen.orphan), "внук без родителя снят");
      await exited(child);
      if (panel) assert.ok(pidAlive(seen.panel), "служба панели живёт");
    } finally { killTree(child); sweep([seen.orphan, seen.panel]); }
  }
});

test("Windows: нет рабочей папки — ошибка вызывающему, а следующий запуск снова в обёртке", windowsOnly, async () => {
  const lost = spawnTree(process.execPath, ["-e", ""], { cwd: join(PANEL_DIR, "нет такой"), stdio: "ignore", windowsHide: true });
  assert.equal((await new Promise((done) => lost.once("error", done))).code, "ENOENT");
  await exited(wrappedChild(["-e", ""], { stdio: "ignore" }));
});

// Супервизор открывает агентов вкладками одного окна (panel/supervisor-launch.ps1). Окно и его
// вкладка — настоящие, поэтому только на машине GitHub: на экране владельца проверки окон не открывают.
// Terminal держит все окна одним процессом: если он уже работал, вкладка — в нём, и снимать его нельзя
// (в нём идёт и сам прогон на GitHub) — снимается только вкладка. Окно, которого до сессии не было,
// здесь поэтому не проверяется: его щадит образец WindowsTerminal.exe в agent-owner.json.
const terminals = () => [...spawnSync(windowsProgram("tasklist.exe"), ["/FI", "IMAGENAME eq WindowsTerminal.exe", "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true }).stdout.matchAll(/^"WindowsTerminal\.exe","(\d+)"/gim)].map((m) => Number(m[1]));
test("Windows Terminal, открытый из сессии: её остановка не закрывает окно и вкладки", { ...windowsOnly, skip: windowsOnly.skip || (process.env.GITHUB_ACTIONS !== "true" && "только на GitHub: открывает окно") }, async (t) => {
  const found = spawnSync(windowsProgram("where.exe"), ["wt.exe"], { encoding: "utf8", windowsHide: true });
  if (found.status !== 0) { t.skip("на этой машине нет Windows Terminal"); return; }
  const before = terminals();
  t.diagnostic(`Windows Terminal before the test: ${before.length}`);
  const dir = mkdtempSync(join(tmpdir(), "liver-wt-"));
  const answer = join(dir, "tab.json");
  const script = join(dir, "tab.ps1");
  writeFileSync(script, `\uFEFF$parent = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
$name = (Get-CimInstance Win32_Process -Filter "ProcessId=$parent").Name
[IO.File]::WriteAllText('${answer}.tmp', (@{ tab = $PID; window = $parent; name = $name } | ConvertTo-Json -Compress))
Move-Item '${answer}.tmp' '${answer}'
Start-Sleep 600
`);
  const child = wrappedChild(["-e", `const wt = require("child_process").spawn("wt.exe", ["-w", "liver-test-${process.pid}", "new-tab", "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ${JSON.stringify(script)}], { stdio: "ignore", windowsHide: true });
    wt.on("error", (error) => console.log(JSON.stringify({ error: error.message }))).on("exit", (code) => console.log(JSON.stringify({ code }))); ${HOLD}`], { stdio: ["ignore", "pipe", "ignore"], env: windowsPowerShellEnv() });
  let seen = {};
  try {
    t.diagnostic(`wt.exe: ${JSON.stringify(await firstLine(child))}`);
    for (const end = Date.now() + 60_000; !existsSync(answer) && Date.now() < end;) await new Promise((done) => setTimeout(done, 200));
    if (!existsSync(answer)) { t.skip("Windows Terminal на этой машине вкладку не открыл"); return; }
    seen = JSON.parse(readFileSync(answer, "utf8"));
    const members = spawnSync(treeJobToolPath(), ["members", String(child.pid)], { encoding: "utf8", windowsHide: true }).stdout.split("\n")[0].split(" ").map(Number);
    t.diagnostic(`window ${seen.name}: in the session job — ${members.includes(seen.window)}, its tab — ${members.includes(seen.tab)}`);
    killByJob(child);
    await exited(child);
    await new Promise((done) => setTimeout(done, 1000));
    assert.ok(pidAlive(seen.window) && pidAlive(seen.tab), "окно и вкладка живы");
  } finally {
    killTree(child);
    sweep([seen.tab, ...terminals().filter((pid) => pid === seen.window && !before.includes(pid))]);
    if (seen.tab) await pidGone(seen.tab);
    removeTestDir(dir);
  }
});

test("Windows: чужая программа с номером родителя из дерева, но вне задания, живёт", windowsOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-foreign-"));
  const script = join(dir, "foreign.ps1");
  // Участник запускает программу с выходом из задания (CREATE_BREAKAWAY_FROM_JOB): её родитель по
  // номеру — участник, и старше неё, так что обход по номерам и времени снял бы её.
  writeFileSync(script, `\uFEFFAdd-Type @'
using System; using System.Runtime.InteropServices;
public static class Foreign {
  [StructLayout(LayoutKind.Sequential)] struct Si { public int cb; public IntPtr a, b, c; public int d, e, f, g, h, i, j, k; public short l, m; public IntPtr n, o, p, q; }
  [StructLayout(LayoutKind.Sequential)] struct Pi { public IntPtr h, t; public int pid, tid; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string app, string line, IntPtr a, IntPtr b, bool inherit, uint flags, IntPtr env, string dir, ref Si si, out Pi pi);
  public static int Start(string line) { var si = new Si(); si.cb = Marshal.SizeOf(typeof(Si)); Pi pi;
    if (!CreateProcessW(null, line, IntPtr.Zero, IntPtr.Zero, false, 0x01000000 | 0x08000000, IntPtr.Zero, null, ref si, out pi)) throw new Exception("CreateProcess " + Marshal.GetLastWin32Error());
    return pi.pid; }
}
'@
$foreign = [Foreign]::Start('"${process.execPath}" -e "${HOLD}"')
[Console]::Out.WriteLine((@{ parent = $PID; foreign = $foreign } | ConvertTo-Json -Compress))
Start-Sleep 600
`);
  const child = spawnTree(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
    { windowsHide: true, stdio: ["ignore", "pipe", "inherit"], env: windowsPowerShellEnv() });
  let seen = {};
  try {
    assert.ok(wrapperPid(child));
    seen = await firstLine(child);
    killByJob(child);
    assert.ok(await pidGone(seen.parent), "участник снят");
    await exited(child);
    assert.ok(pidAlive(seen.foreign), "чужая программа жива");
  } finally { killTree(child); sweep([seen.foreign]); assert.ok(!seen.foreign || await pidGone(seen.foreign)); removeTestDir(dir); }
});

test("Windows: обёртка не отвечает на остановку — запасной путь снимает процесс и потомков", windowsOnly, async () => {
  const child = wrappedChild(["-e", `const c = require("child_process").spawn(process.execPath, ["-e", "${HOLD}"], { stdio: "ignore", windowsHide: true }); console.log(JSON.stringify({ child: c.pid, program: process.pid })); ${HOLD}`], { stdio: ["ignore", "pipe", "ignore"] });
  let seen = {};
  try {
    seen = await firstLine(child);
    killTree(child, { run: () => ({ error: new Error("ETIMEDOUT"), status: null }) });
    assert.ok(await pidGone(seen.program) && await pidGone(seen.child));
  } finally { killTree(child); sweep([seen.child]); }
});

/** Процесс, который запускает дерево и ждёт: его снимают, как сняли бы роутер или демон. */
const callerScript = (bound) => `import(${JSON.stringify(TREE)}).then(async ({ prepareTree, spawnTree, wrapperPid }) => {
  await prepareTree();
  const child = spawnTree(process.execPath, ["-e", ${JSON.stringify(orphanScript(PANEL_CHILD))}], { stdio: ["ignore", "pipe", "ignore"], bound: ${bound} });
  if (!wrapperPid(child)) process.exit(9);
  child.stdout.pipe(process.stdout); });`;

test("Windows: запустивший убит — программа уходит с ним; с bound уходит всё, без него службы панели живут", windowsOnly, async () => {
  for (const bound of [false, true]) {
    const caller = spawn(process.execPath, ["-e", callerScript(bound)], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    let seen = {};
    try {
      seen = await firstLine(caller);
      caller.kill("SIGKILL");
      await exited(caller);
      assert.ok(await pidGone(seen.program), "программа не осталась сиротой");
      if (bound) assert.ok(await pidGone(seen.orphan) && await pidGone(seen.panel), "bound: и всё, что она запустила");
      else assert.ok(pidAlive(seen.panel), "служба панели живёт");
    } finally { caller.kill(); sweep([seen.program, seen.orphan, seen.panel]); }
  }
});

test("Windows: внутри задания агента — своё задание вложено, снимается только оно, а участники видны и агенту", windowsOnly, () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-nested-"));
  try {
    const node = join(dir, "caller.mjs");
    writeFileSync(node, `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
import { killTree, prepareTree, spawnTree, wrapperPid } from ${JSON.stringify(TREE)};
import { exited, pidGone } from ${JSON.stringify(pathToFileURL(join(repo, "tests", "helpers", "cleanup.mjs")).href)};
await prepareTree();
const neighbour = spawn(process.execPath, ["-e", "${HOLD}"], { stdio: "ignore", windowsHide: true });
const child = spawnTree(process.execPath, ["-e", ${JSON.stringify(orphanScript())}], { stdio: ["ignore", "pipe", "ignore"] });
const seen = JSON.parse(await new Promise((done) => child.stdout.once("data", (d) => done(String(d)))));
writeFileSync("seen.json", JSON.stringify({ ...seen, wrapped: Boolean(wrapperPid(child)), caller: process.pid }));
await new Promise((done) => { process.stdin.once("data", done); });
let fallback = false;
killTree(child, { snapshot: () => { fallback = true; return []; } });
const gone = await pidGone(seen.program) && await pidGone(seen.orphan); await exited(child);
let alive = true; try { process.kill(neighbour.pid, 0); } catch { alive = false; }
neighbour.kill();
console.log(JSON.stringify({ gone, fallback, neighbour: alive })); process.exit(0);`);
    const script = join(dir, "job.ps1");
    writeFileSync(script, `\uFEFF$ErrorActionPreference = 'Stop'
. '${join(repo, "panel", "agent-job.ps1").replace(/'/g, "''")}'
Import-AgentJobTypes
$job = [LiverAgentJob]::Enter()
$info = New-Object Diagnostics.ProcessStartInfo '${process.execPath}', 'caller.mjs'
$info.WorkingDirectory = '${dir}'; $info.UseShellExecute = $false; $info.CreateNoWindow = $true
$info.RedirectStandardInput = $true; $info.RedirectStandardOutput = $true
$p = [Diagnostics.Process]::Start($info)
$until = (Get-Date).AddSeconds(90)
while (-not (Test-Path '${join(dir, "seen.json")}') -and (Get-Date) -lt $until -and -not $p.HasExited) { Start-Sleep -Milliseconds 100 }
Start-Sleep -Milliseconds 200
$members = @([LiverAgentJob]::Members($job))
$p.StandardInput.WriteLine('go')
$answer = $p.StandardOutput.ReadToEnd()
[IO.File]::WriteAllText('${join(dir, "out.json")}', (@{ members = $members; answer = $answer } | ConvertTo-Json -Compress))
`);
    const out = spawnSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { encoding: "utf8", windowsHide: true, timeout: 150_000, env: windowsPowerShellEnv() });
    assert.equal(out.status, 0, `${out.stdout}${out.stderr}`);
    const seen = JSON.parse(readFileSync(join(dir, "seen.json"), "utf8"));
    const result = JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));
    assert.equal(seen.wrapped, true);
    for (const pid of [seen.program, seen.orphan]) assert.ok(result.members.includes(pid), "участник и задания агента: остановка агента снимет его");
    assert.deepEqual(JSON.parse(result.answer), { gone: true, fallback: false, neighbour: true });
  } finally { removeTestDir(dir); }
});

test("Windows: сборка новой версии убирает только заведомо старое — работающая прежняя и чужой черновик остаются", windowsOnly, async () => {
  const home = mkdtempSync(join(tmpdir(), "liver-tool-"));
  try {
    const env = { ...process.env, AGENT_CONSOLE_HOME: join(home, "panel") };
    const tool = createTreeJobTool({ env, log: (text) => assert.fail(text) });
    const path = await tool.prepare();
    assert.equal(path, treeJobToolPath(env));
    const put = (name, ageMs) => { const file = join(dirname(path), name); writeFileSync(file, "x"); const at = new Date(Date.now() - ageMs); utimesSync(file, at, at); return file; };
    const hour = 3600_000;
    const kept = [put("liver-job-1111111111111111.exe", 24 * hour), put("liver-job-1111111111111111.5.tmp.exe", 60_000)];
    const old = [put("liver-job-0000000000000000.exe", 60 * 24 * hour), put("liver-job-0000000000000000.5.tmp.exe", 5 * hour)];
    removeTestDir(path);
    assert.equal(await tool.prepare(), path, "файл пропал — собран снова");
    assert.deepEqual([kept.map(existsSync), old.map(existsSync)], [[true, true], [false, false]]);
  } finally { removeTestDir(home); }
});
