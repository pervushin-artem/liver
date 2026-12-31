// Запуск и снятие процесса со всем, что он запустил (console-core/platform/process-tree.mjs): выбор
// и запасной путь — на данных на любой системе; на Windows — настоящая обёртка с заданием
// (tree-job-win.cs), настоящие процессы: каналы и код выхода, внук без родителя, чужая программа с
// номером родителя из дерева, служба панели под агентом, смерть запустившего, задание агента
// снаружи, отказ обёртки. Снимаются только процессы, которые тест запустил сам.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { jobTargets, killBeforeExit, killTree, programFile, spawnTree, wrappedSpawn, wrapperPid } from "../console-core/platform/process-tree.mjs";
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

test("остановка на Windows: всё задание разом; есть служба панели — по номерам участников", () => {
  const killed = [];
  const at = (run, job = { path: "w.exe", bound: false }) => ({ platform: "win32", run, job, kill: (pid) => killed.push(pid), snapshot: () => assert.fail("снимок не нужен") });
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
  killTree({ pid: 10 }, at(none.run, { path: "w.exe", bound: true }));
  assert.deepEqual([none.calls, killed.splice(0)], [[], [10]], "bound: снята обёртка — остальное снимает система");
});

test("обёртка не ответила, упала или задания нет — запасной путь по снимку; уже вышедший не трогается", () => {
  const rows = [{ pid: 10, ppid: 1, created: 5 }, { pid: 11, ppid: 10, created: 6 }, { pid: 60, ppid: 11, created: 1 }];
  const listed = ok(members([11], [[11, 10, "claude"]]));
  for (const answers of [[{ error: new Error("ETIMEDOUT"), status: null }], [{ status: 127, stdout: "" }], [ok("NONE\n")], [ok("мусор")], [listed, { error: new Error("ETIMEDOUT"), status: null }]]) {
    const killed = [];
    killTree({ pid: 10 }, { platform: "win32", run: fakeRun(...answers).run, job: { path: "w.exe", bound: false }, snapshot: () => rows, kill: (pid) => killed.push(pid) });
    assert.deepEqual(killed, [11, 10], JSON.stringify(answers));
  }
  for (const gone of [{ exitCode: 0 }, { exitCode: null, signalCode: "SIGTERM" }]) {
    killTree({ pid: 10, ...gone }, { platform: "win32", snapshot: () => assert.fail("номер уже мог достаться другому"), kill: () => assert.fail("не наш") });
  }
});

test("запуск: Linux и macOS — своей группой, Windows без обёртки — как есть; окна нет нигде", () => {
  const calls = [];
  const run = (program, args, options) => { calls.push([program, args, options]); return { pid: 5, on() {} }; };
  spawnTree("/bin/x", ["a"], { stdio: "ignore", bound: true }, { platform: "linux", run });
  assert.deepEqual(calls.shift(), ["/bin/x", ["a"], { stdio: "ignore", windowsHide: true, detached: true }]);
  const child = spawnTree(process.execPath, ["a"], { env: { A: "1" } }, { platform: "win32", run, findTool: () => null });
  assert.deepEqual(calls.shift(), [process.execPath, ["a"], { env: { A: "1" }, windowsHide: true }]);
  assert.equal(wrapperPid(child), null);
  const panelEnv = { AGENT_CONSOLE_HOME: "panel-of-test" };
  spawnTree(process.execPath, [], { env: {}, panelEnv }, { platform: "win32", run, findTool: (env) => { assert.equal(env, panelEnv, "обёртка — в каталоге этой панели"); return null; } });
  assert.deepEqual(calls.shift(), [process.execPath, [], { env: {}, windowsHide: true }], "panelEnv процессу не уходит");
  spawnTree("no-such-program", [], { env: {} }, { platform: "win32", run, findTool: () => assert.fail("нет программы — нет обёртки: ошибку даст сам запуск") });
  assert.equal(calls.shift()[0], "no-such-program");
  assert.equal(programFile(process.execPath), process.execPath);
  assert.equal(programFile(join(tmpdir(), "no-such-program")), null);

  assert.deepEqual(wrappedSpawn("w.exe", "p.exe", ["a b"], { cwd: "d" }), { program: "w.exe", args: ["run", "p.exe", "a b"], options: { cwd: "d" } });
  assert.deepEqual(wrappedSpawn("C:\\a b\\w.exe", "C:\\cmd.exe", ["claude", "--tools", '""'], { shell: true }, true), {
    program: "C:\\a b\\w.exe", args: ["bound", '"C:\\cmd.exe"', "/d", "/s", "/c", '"claude --tools """'], options: { argv0: '"C:\\a b\\w.exe"', windowsVerbatimArguments: true },
  }, "строка cmd — как у Node с shell: true");
});

test("обёртка не запустилась (антивирус, запрет) — та же программа без неё, ошибки вызывающий не видит", () => {
  for (const refuse of [() => { throw new Error("UNKNOWN"); }, () => ({ pid: undefined, on: (name) => assert.equal(name, "error") })]) {
    const programs = [];
    const run = (program) => { programs.push(program); return program === "w.exe" ? refuse() : { pid: 7 }; };
    const child = spawnTree(process.execPath, [], {}, { platform: "win32", run, findTool: () => "w.exe" });
    assert.deepEqual([programs, child.pid, wrapperPid(child)], [["w.exe", process.execPath], 7, null]);
  }
});

test("нет компилятора или проба не прошла — обёртки нет, причина сказана один раз, повтор не раньше срока", () => {
  const home = mkdtempSync(join(tmpdir(), "liver-tool-"));
  try {
    const warned = [];
    let time = 0;
    const env = { AGENT_CONSOLE_HOME: join(home, "panel"), SystemRoot: home };
    const tool = createTreeJobTool({ env, now: () => time, warn: (text) => warned.push(text), run: () => assert.fail("собирать нечем") });
    assert.equal(tool.get(), null);
    assert.equal(tool.get(), null);
    assert.equal(warned.length, 1, warned.join("\n"));
    time += 24 * 3600_000;
    assert.equal(tool.get(), null);
    assert.equal(warned.length, 2, "через срок — новая попытка");
    const broken = createTreeJobTool({ env, exists: () => true, warn: (text) => warned.push(text), run: () => ({ status: 1, stderr: "denied" }) });
    assert.equal(broken.get(), null);
    assert.match(warned.at(-1), /probe exit 1: denied/);
    assert.match(findCsc({ env: { SystemRoot: "R" }, arch: "arm64", exists: () => true }), /FrameworkArm64/);
    assert.match(findCsc({ env: { SystemRoot: "R" }, arch: "x64", exists: () => true }), /Framework64/);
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

// Программа → средний процесс, который поднимает внука и сразу выходит (или «служба панели»).
const orphanScript = (extra = "") => `
  const { spawn } = require("child_process");
  const middle = spawn(process.execPath, ["-e", ${JSON.stringify(`const c = require("child_process").spawn(process.execPath, ["-e", "${HOLD}"], { stdio: "ignore", windowsHide: true, detached: true }); console.log(c.pid); c.unref();`)}], { windowsHide: true });
  let text = ""; middle.stdout.on("data", (d) => text += d);
  middle.on("close", () => { ${extra} console.log(JSON.stringify({ program: process.pid, orphan: Number(text), panel: typeof panel === "undefined" ? null : panel.pid })); });
  ${HOLD}`;
const PANEL_CHILD = `var panel = spawn(process.execPath, ["-e", "${HOLD}", "C:/x/web-panel/server.mjs"], { stdio: "ignore", windowsHide: true, detached: true });`;

test("Windows: снимается и внук, чей родитель вышел; служба панели, поднятая агентом, живёт", windowsOnly, async () => {
  for (const panel of [false, true]) {
    const child = wrappedChild(["-e", orphanScript(panel ? PANEL_CHILD : "")], { stdio: ["ignore", "pipe", "ignore"] });
    let seen = {};
    try {
      seen = await firstLine(child);
      assert.ok(pidAlive(seen.orphan) && (!panel || pidAlive(seen.panel)));
      killTree(child, { snapshot: () => assert.fail("запасной путь не нужен") });
      assert.ok(await pidGone(seen.program), "программа снята");
      assert.ok(await pidGone(seen.orphan), "внук без родителя снят");
      await exited(child);
      if (panel) assert.ok(pidAlive(seen.panel), "служба панели живёт");
    } finally { killTree(child); sweep([seen.orphan, seen.panel]); }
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
    killTree(child, { snapshot: () => assert.fail("запасной путь не нужен") });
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
const callerScript = (bound) => `import(${JSON.stringify(TREE)}).then(({ spawnTree, wrapperPid }) => {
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
import { killTree, spawnTree, wrapperPid } from ${JSON.stringify(TREE)};
import { exited, pidGone } from ${JSON.stringify(pathToFileURL(join(repo, "tests", "helpers", "cleanup.mjs")).href)};
const neighbour = spawn(process.execPath, ["-e", "${HOLD}"], { stdio: "ignore", windowsHide: true });
const child = spawnTree(process.execPath, ["-e", ${JSON.stringify(orphanScript())}], { stdio: ["ignore", "pipe", "ignore"] });
const seen = JSON.parse(await new Promise((done) => child.stdout.once("data", (d) => done(String(d)))));
writeFileSync("seen.json", JSON.stringify({ ...seen, wrapped: Boolean(wrapperPid(child)), caller: process.pid }));
await new Promise((done) => { process.stdin.once("data", done); });
killTree(child, { snapshot: () => { throw new Error("fallback"); } });
const gone = await pidGone(seen.program) && await pidGone(seen.orphan); await exited(child);
let alive = true; try { process.kill(neighbour.pid, 0); } catch { alive = false; }
neighbour.kill();
console.log(JSON.stringify({ gone, neighbour: alive })); process.exit(0);`);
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
    assert.deepEqual(JSON.parse(result.answer), { gone: true, neighbour: true });
  } finally { removeTestDir(dir); }
});

test("Windows: прежняя версия обёртки убирается следующей сборкой", windowsOnly, () => {
  const home = mkdtempSync(join(tmpdir(), "liver-tool-"));
  try {
    const env = { ...process.env, AGENT_CONSOLE_HOME: join(home, "panel") };
    const tool = createTreeJobTool({ env, warn: (text) => assert.fail(text) });
    const path = tool.get();
    assert.equal(path, treeJobToolPath(env));
    const old = join(dirname(path), "liver-job-0000000000000000.exe");
    writeFileSync(old, "x");
    removeTestDir(path);
    assert.equal(tool.get(), path, "файл пропал — собран снова");
    assert.equal(existsSync(old), false, basename(old));
  } finally { removeTestDir(home); }
});
