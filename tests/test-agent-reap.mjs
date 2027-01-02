// Процессы агента и их уборка (console-core/agent-reap.mjs, platform/agent-processes.mjs,
// panel/agent-job.ps1): выбор — на данных, остановка — с подменёнными действиями, в конце —
// настоящие короткие процессы: ребёнок и внук, ушедший от родителя (двойной fork на Linux и
// macOS, отцепленный процесс в задании на Windows). Чужие процессы не трогаются: метка у
// каждого прогона своя.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { killAndWait, removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AGENT_MARKER, LOCK_WAIT_MS, agentMarker, displayCommand, readReaped, reapJob, reapMarked, stopGroups, stopProcesses,
  validMarker,
} from "../console-core/agent-reap.mjs";
import { isPanelProcess, selectReapTargets } from "../console-core/reap-targets.mjs";
import { listMarkedProcesses, markerIn, parsePsTable } from "../console-core/platform/agent-processes.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const runMarker = () => `test-reap-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

test("метка: id агента, у секретаря — с приставкой; негодное имя — отказ, а не чужая метка", () => {
  assert.equal(AGENT_MARKER, "LIVER_AGENT_ID");
  assert.equal(agentMarker({ kind: "claude", id: "mail-1" }), "mail-1");
  assert.equal(agentMarker({ kind: "secretary", id: "sec" }), "secretary:sec");
  for (const id of ["", "a b", "../x", "x".repeat(65), "почта"]) assert.throws(() => agentMarker({ kind: "codex", id }), /bad id/, id);
  assert.ok(validMarker("secretary:x") && !validMarker("secretary:") && !validMarker("x;rm"));
  assert.equal(markerIn("A=1\0LIVER_AGENT_ID=mail\0B=2", AGENT_MARKER, "\0"), "mail");
  assert.equal(markerIn("node x.js PATH=/bin LIVER_AGENT_ID=mail HOME=/h", AGENT_MARKER, " "), "mail");
  assert.equal(markerIn("grep LIVER_AGENT_ID=other PATH=/bin LIVER_AGENT_ID=mail", AGENT_MARKER, " "), "mail", "macOS: окружение — после аргументов, берётся последнее");
  assert.equal(markerIn("XLIVER_AGENT_ID=mail", AGENT_MARKER, " "), null, "только целое имя переменной");
  assert.deepEqual(parsePsTable("  10     1 /bin/sh -c x\n  11 10 sleep 5\nмусор"), [{ pid: 10, ppid: 1, command: "/bin/sh -c x" }, { pid: 11, ppid: 10, command: "sleep 5" }]);
});

test("кого убрать: метка агента — да; службы панели и всё под ними — нет, если цепочка не дошла до лаунчера", () => {
  const processes = [
    { pid: 100, ppid: 1, command: "node launch-claude.mjs mail", marker: "mail" },
    { pid: 101, ppid: 100, command: "claude --resume", marker: "mail" },
    { pid: 102, ppid: 1, command: "python render.py", marker: "mail" }, // ушёл от родителя
    { pid: 103, ppid: 101, command: "node /app/web-panel/server.mjs", marker: "mail" }, // панель, поднятая агентом
    { pid: 104, ppid: 103, command: "node child-of-panel.js", marker: "mail" },
    { pid: 105, ppid: 1, command: "node /app/console-core/timers.mjs daemon", marker: "mail" },
    { pid: 106, ppid: 1, command: "sleep 9", marker: "other" },
    { pid: 107, ppid: 50, command: "bash", marker: "mail" },
  ];
  const { targets, spared } = selectReapTargets(processes, { owned: (p) => p.marker === "mail", keep: [107], roots: [100] });
  assert.deepEqual(targets.map((p) => p.pid), [101, 102]);
  assert.deepEqual(spared.map((p) => p.pid), [103, 104, 105]);
  assert.ok(isPanelProcess("powershell -File C:\\app\\panel\\launch-all.ps1 -Headless") && isPanelProcess("node console-core/service/service.mjs"));
  assert.ok(!isPanelProcess("node my-server.mjs"));
  assert.doesNotMatch(displayCommand(`curl -H "Authorization: Bearer sk-ant-oat01-${"A".repeat(40)}" x`), /AAAAAAAAAA/, "секрет в командной строке скрыт");
  assert.equal(displayCommand("x".repeat(500)).length, 160);
});

test("кого убрать на Windows: номер родителя у сироты достался службе моложе неё — сирота убирается; чужой агент под вышедшей службой — нет", async () => {
  const processes = [
    { pid: 100, ppid: 1, created: 10, command: "powershell -File C:\\app\\agents\\claude\\launch.ps1 -AgentId mail" },
    { pid: 101, ppid: 100, created: 20, command: "claude" },
    { pid: 102, ppid: 200, created: 30, command: "node orphan.js" }, // родитель вышел, его номер — у службы ниже
    { pid: 200, ppid: 101, created: 90, command: "node C:\\app\\panel\\launch-all.ps1" },
    { pid: 201, ppid: 200, created: 95, command: "node child-of-panel.js" },
    { pid: 300, ppid: 250, created: 40, command: 'powershell.exe -File "C:\\my app\\agents\\codex\\launch.ps1" -AgentId other' },
    { pid: 301, ppid: 300, created: 41, command: "node bridge.mjs" },
    { pid: 302, ppid: 260, created: 42, command: "node orphan-of-other.js" },
    { pid: 303, ppid: 261, created: 43, command: "node orphan-of-mail.js" },
    { pid: 310, ppid: 262, created: 44, command: "powershell.exe -NoProfile -Command \"& 'C:\\app\\agents\\claude\\launch.ps1' -AgentId byhand\"" }, // лаунчера выдаёт его задание
    { pid: 311, ppid: 310, created: 45, command: "claude" },
  ];
  const snapshot = `${processes.map((p) => [p.pid, p.ppid, p.created, 1, "x.exe", p.command].join("\t")).join("\n")}\nEND private\n`;
  const forced = [];
  const ops = { alive: (pid) => !forced.includes(pid), polite: () => false, force: (pid) => forced.push(pid) };
  const members = processes.map((p) => p.pid);
  const { spared } = await reapJob({ marker: "", members, snapshot, self: 100, jobs: "NESTED 300 300 301 302\nNESTED 310 310 311\n" }, { ops, graceMs: 0 });
  // 200 — потомок сессии самого лаунчера (100): цепочка дошла до корня, но сама служба панели щадится всегда.
  assert.deepEqual([forced, spared], [[101, 102, 303], [200, 201, 300, 301, 302, 310, 311]]);
});

test("остановка: сначала просьба, ждём срок, потом принудительно — и в ответе, кого пришлось", async () => {
  const alive = new Set([1, 2, 3]);
  const calls = [];
  const ops = {
    alive: (pid) => alive.has(pid),
    polite: (pid) => { calls.push(["polite", pid]); if (pid === 1) alive.delete(1); return pid !== 3; },
    force: (pid) => { calls.push(["force", pid]); alive.delete(pid); },
  };
  let waited = 0;
  const result = await stopProcesses([{ pid: 1, command: "a" }, { pid: 2, command: "b" }, { pid: 3, command: "c" }, { pid: 4, command: "gone" }],
    { ops, graceMs: 1000, stepMs: 100, wait: async (ms) => { waited += ms; } });
  assert.deepEqual(result, [{ pid: 1, command: "a", forced: false }, { pid: 2, command: "b", forced: true }, { pid: 3, command: "c", forced: true }]);
  assert.equal(waited, 1000, "упрямого ждут весь срок");
  assert.deepEqual(calls.filter(([kind]) => kind === "force").map(([, pid]) => pid), [2, 3]);
});

// Два агента: 10 → 11 → 12, сироты 13 (окно) и 14; служба панели 15; 20 → 21, сирота 22.
const GROUP_ROWS = [
  [10, 4, "powershell.exe -File C:\\app\\agents\\claude\\launch.ps1 -AgentId a"], [11, 10, "claude"], [12, 11, "node build.mjs"], [13, 90, "notepad.exe notes.txt"], [14, 91, "node orphan.mjs"],
  [15, 11, "powershell.exe -File C:\\app\\panel\\launch-all.ps1"], [20, 4, "powershell.exe -File C:\\app\\agents\\codex\\launch.ps1 -AgentId b"], [21, 20, "node bridge.mjs"], [22, 92, "ffmpeg -i a b"],
].map(([pid, ppid, command]) => ({ pid, ppid, created: pid, name: "x.exe", command }));
const GROUPS = [{ root: 11, launcher: 10, members: [10, 11, 12, 13, 14, 15], marker: "a" }, { root: 21, launcher: 20, members: [20, 21, 22], marker: "b" }];

/** Действия над выдуманными процессами: closes — кто закрывается по просьбе. */
function fakeOps({ closes = [], windowless = [] } = {}) {
  const alive = new Set(GROUP_ROWS.map((row) => row.pid));
  const calls = [];
  return { calls, alive, ops: {
    alive: (pid) => alive.has(pid),
    polite: async (pid) => { calls.push(`ask ${pid}`); if (closes.includes(pid)) alive.delete(pid); return !windowless.includes(pid); },
    force: (pid) => { calls.push(`kill ${pid}`); alive.delete(pid); },
  } };
}

test("остановка агентов одним вызовом: процесс и его дерево — сразу, сиротам — просьба и одна отсрочка на всех", async () => {
  const home = mkdtempSync(join(tmpdir(), "liver-groups-"));
  try {
    const env = { AGENT_CONSOLE_HOME: home };
    const { ops, calls, alive } = fakeOps({ closes: [13], windowless: [14] });
    const began = Date.now();
    const answer = await stopGroups(GROUPS, GROUP_ROWS, { env, ops, graceMs: 300 });
    assert.deepEqual(calls, ["kill 11", "kill 21", "kill 12", "ask 13", "ask 14", "ask 22", "kill 14", "kill 22"], "просьба — до снятия");
    assert.ok(Date.now() - began < 5_000, "ждут 22 не дольше отсрочки");
    assert.deepEqual([...alive], [10, 15, 20], "лаунчеры и служба панели живы");
    assert.deepEqual(answer.map(({ root, killed, spared }) => [root, killed.map((k) => `${k.pid}${k.forced ? "!" : ""}`), spared]), [[11, ["13", "14!"], [15]], [21, ["22!"], []]]);
    assert.deepEqual(readReaped("a", env).killed.map((k) => k.command), ["notepad.exe notes.txt", "node orphan.mjs"]);
    assert.deepEqual(readReaped("b", env).killed.map((k) => k.command), ["ffmpeg -i a b"]);
    const kept = fakeOps();
    await stopGroups(GROUPS, GROUP_ROWS, { env, ops: kept.ops, graceMs: 0, keep: [11, 12] });
    assert.ok(kept.alive.has(11) && kept.alive.has(12), "вызывающего не снимают никогда");
  } finally { removeTestDir(home); }
});

test("номер достался другому процессу между снимком и снятием — не трогается; свежего снимка нет — верим прежнему", async () => {
  const home = mkdtempSync(join(tmpdir(), "liver-recheck-"));
  try {
    const env = { AGENT_CONSOLE_HOME: home };
    const fresh = GROUP_ROWS.filter((row) => row.pid !== 14).map((row) => ([12, 21, 22].includes(row.pid) ? { ...row, created: 999 } : row));
    const groups = fakeOps();
    await stopGroups(GROUPS, GROUP_ROWS, { env, ops: groups.ops, graceMs: 0, recheck: async () => fresh });
    assert.deepEqual(groups.calls, ["kill 11", "ask 13", "kill 13"]);
    const snapshot = `${GROUP_ROWS.map((p) => [p.pid, p.ppid, p.created, 1, p.name, p.command].join("\t")).join("\n")}\nEND private\n`;
    const job = fakeOps();
    await reapJob({ marker: "a", members: [12, 13, 14], snapshot, self: 10, jobs: "" }, { env, ops: job.ops, graceMs: 0, recheck: async () => fresh });
    assert.deepEqual(job.calls, ["ask 13", "kill 13"], "и лаунчер при выходе");
    const blind = fakeOps();
    await stopGroups(GROUPS, GROUP_ROWS, { env, ops: blind.ops, graceMs: 0, recheck: async () => { throw new Error("Toolhelp"); } });
    assert.ok(blind.calls.includes("kill 12") && blind.calls.includes("kill 21"));
  } finally { removeTestDir(home); }
});

test("предел уборки: один файл, ожидание замка — предел с запасом, и оно длиннее самой уборки", () => {
  const owner = JSON.parse(readFileSync(join(repo, "console-core", "agent-owner.json"), "utf8"));
  assert.equal(LOCK_WAIT_MS, owner.cleanupLimitMs + owner.cleanupMarginMs);
  assert.ok(owner.graceMs < owner.cleanupLimitMs && owner.cleanupMarginMs > 0);
});

test("запись убранных: лаунчер и супервизор одной остановки складываются, прошлая остановка — нет", async () => {
  const home = mkdtempSync(join(tmpdir(), "liver-merge-"));
  try {
    const env = { AGENT_CONSOLE_HOME: home };
    const at = (time) => () => new Date(`2026-12-30T10:${time}Z`);
    const snapshot = `${GROUP_ROWS.map((p) => [p.pid, p.ppid, p.created, 1, p.name, p.command].join("\t")).join("\n")}\nEND private\n`;
    const reap = (members, now) => reapJob({ marker: "a", members, snapshot, self: 10, jobs: "" }, { env, ops: fakeOps().ops, graceMs: 0, now });
    const said = () => readReaped("a", env).killed.map((k) => k.command);
    await reap([12], at("00:00"));
    await stopGroups([GROUPS[0]], GROUP_ROWS, { env, ops: fakeOps().ops, graceMs: 0, now: at("05:00") });
    assert.deepEqual(said(), ["notepad.exe notes.txt", "node orphan.mjs"], "прошлая остановка не в счёт");
    await reap([12, 14], at("05:03"));
    assert.deepEqual(said(), ["notepad.exe notes.txt", "node build.mjs", "node orphan.mjs"], "записаны оба, повтор — один раз");
    await reap([10], at("05:04"));
    assert.equal(said().length, 3, "убирать было нечего — запись цела");
  } finally { removeTestDir(home); }
});

test("уборка по метке: убранные — в журнал и в запись для сообщения после паузы", async () => {
  const home = mkdtempSync(join(tmpdir(), "liver-reap-"));
  try {
    const env = { AGENT_CONSOLE_HOME: home };
    const alive = new Set([201, 202]);
    const list = () => [
      { pid: 200, ppid: 1, command: "uborshik", marker: null },
      { pid: 201, ppid: 1, command: "ffmpeg -i a b", marker: "mail" },
      { pid: 202, ppid: 1, command: "sleep 99", marker: "secretary:s" },
    ];
    const ops = { alive: (pid) => alive.has(pid), polite: (pid) => { alive.delete(pid); return true; }, force: () => assert.fail("вежливой просьбы хватило") };
    const lines = [];
    const { killed } = await reapMarked("mail", { env, list, ops, keep: [200], graceMs: 0, log: (l) => lines.push(l), now: () => new Date("2026-12-29T10:00:00Z") });
    assert.deepEqual(killed.map((k) => k.pid), [201]);
    assert.ok(alive.has(202), "чужая метка не тронута");
    assert.match(lines.join("\n"), /ffmpeg -i a b/);
    assert.deepEqual(readReaped("mail", env).killed.map((k) => k.command), ["ffmpeg -i a b"]);
    assert.equal(readReaped("secretary:s", env), null);
    assert.deepEqual((await reapMarked("bad marker!", { env, list, ops })).killed, [], "негодная метка — ничего");
  } finally { removeTestDir(home); }
});

// --- настоящие процессы -------------------------------------------------------------------

test("Linux и macOS: внук, ушедший от родителя (двойной fork), находится по метке и убирается", { skip: process.platform === "win32" && "задание Windows — в следующей проверке" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "liver-reap-real-"));
  const marker = runMarker();
  try {
    const pidFile = join(home, "grandchild.pid");
    // Внук — в подоболочке с &: подоболочка выходит сразу, внук остаётся сиротой (ppid 1).
    const child = spawn("/bin/sh", ["-c", `( sleep 60 & echo $! > "${pidFile}" ) ; exec sleep 60`], { env: { ...process.env, [AGENT_MARKER]: marker }, stdio: "ignore", detached: true, windowsHide: true });
    let grandchild = 0;
    for (let i = 0; i < 50 && !grandchild; i++) { await sleep(100); try { grandchild = Number(readFileSync(pidFile, "utf8").trim()); } catch { /* ещё нет */ } }
    assert.ok(grandchild > 0, "внук запущен");
    const marked = () => listMarkedProcesses(AGENT_MARKER).filter((p) => p.marker === marker).map((p) => p.pid);
    assert.deepEqual(marked().sort(), [child.pid, grandchild].sort());
    // Как после «Остановить»: группу сняли, внук — нет (он в группе, но покажем худший случай: группа уже мертва).
    process.kill(child.pid, "SIGKILL");
    await sleep(200);
    assert.ok(pidAlive(grandchild), "негатив-контроль: без уборки внук живёт");
    const { killed } = await reapMarked(marker, { env: { AGENT_CONSOLE_HOME: home }, graceMs: 2000 });
    assert.deepEqual(killed.map((k) => k.pid), [grandchild]);
    for (let i = 0; i < 20 && pidAlive(grandchild); i++) await sleep(100);
    assert.equal(pidAlive(grandchild), false, "внук убран");
    assert.deepEqual(marked(), [], "с меткой не осталось никого");
  } finally {
    for (const p of (() => { try { return listMarkedProcesses(AGENT_MARKER); } catch { return []; } })()) if (p.marker === marker) { try { process.kill(p.pid, "SIGKILL"); } catch { /* уже нет */ } }
    removeTestDir(home);
  }
});

test("Linux и macOS: служба панели в папке с пробелом узнаётся среди настоящих процессов, её файл в аргументе — нет", { skip: process.platform === "win32" && "командную строку Windows отдаёт в кавычках сама" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "liver reap мой-"));
  const marker = runMarker();
  const children = [];
  try {
    const service = join(home, "web-panel", "server.mjs");
    const work = join(home, "work.mjs");
    mkdirSync(dirname(service));
    for (const file of [service, work]) writeFileSync(file, "setInterval(() => {}, 1000);");
    for (const args of [[service], [work, service]]) children.push(spawn(process.execPath, args, { env: { ...process.env, [AGENT_MARKER]: marker }, stdio: "ignore", windowsHide: true }));
    const commands = () => { const rows = listMarkedProcesses(AGENT_MARKER); return children.map((child) => rows.find((p) => p.pid === child.pid && p.marker === marker)?.command ?? ""); };
    for (let i = 0; i < 50 && !commands().every((command) => command.includes("web-panel")); i++) await sleep(100);
    const seen = commands();
    assert.ok(isPanelProcess(seen[0]) && seen[1].includes("web-panel") && !isPanelProcess(seen[1]), JSON.stringify(seen));
  } finally {
    for (const child of children) await killAndWait(child, { signal: "SIGKILL" });
    removeTestDir(home);
  }
});

test("Windows: отцепленный внук в задании лаунчера убирается при выходе (panel/agent-job.ps1)", { skip: process.platform !== "win32" && "только Windows" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "liver-job-"));
  try {
    const pidFile = join(home, "pids.txt");
    const log = join(home, "launch.log");
    const script = join(home, "job.ps1");
    // Лаунчер: замок экземпляра (здесь — подставной), задание, ребёнок node, который
    // поднимает отцепленного внука и выходит. Затем — выход лаунчера (Exit-AgentJob).
    const childJs = join(home, "child.cjs");
    writeFileSync(childJs, "const { spawn } = require('node:child_process'); const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true }); g.unref(); console.log(g.pid);\n");
    writeFileSync(script, `\uFEFF$ErrorActionPreference = 'Stop'
. '${join(repo, "panel", "agent-job.ps1").replace(/'/g, "''")}'
$lock = [pscustomobject]@{ Acquired = $true }
Join-AgentJob $lock '${runMarker()}' '${log.replace(/'/g, "''")}'
if (-not $lock.Job) { throw 'no job' }
$psi = New-Object Diagnostics.ProcessStartInfo
$psi.FileName = '${process.execPath.replace(/'/g, "''")}'
$psi.Arguments = '"${childJs.replace(/'/g, "''")}"'
$psi.UseShellExecute = $false; $psi.CreateNoWindow = $true; $psi.RedirectStandardOutput = $true
$child = [Diagnostics.Process]::Start($psi)
$gpid = [int]($child.StandardOutput.ReadLine())
$child.WaitForExit()
[IO.File]::WriteAllText('${pidFile.replace(/'/g, "''")}', [string]$gpid)
Start-Sleep -Milliseconds 300
Exit-AgentJob $lock
`, "utf8");
    const ran = spawnSync(windowsProgram("powershell.exe"), ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { env: windowsPowerShellEnv(process.env), encoding: "utf8", windowsHide: true, timeout: 60_000 });
    assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
    const gpid = Number(readFileSync(pidFile, "utf8"));
    assert.ok(gpid > 0);
    for (let i = 0; i < 30 && pidAlive(gpid); i++) await sleep(100);
    const alive = pidAlive(gpid);
    if (alive) { try { process.kill(gpid); } catch { /* уже нет */ } }
    assert.equal(alive, false, `внук задания убран; журнал: ${(() => { try { return readFileSync(log, "utf8"); } catch { return "—"; } })()}`);
    assert.match(readFileSync(log, "utf8"), new RegExp(String(gpid)), "в журнале лаунчера — кого убрали");
  } finally { removeTestDir(home); }
});
