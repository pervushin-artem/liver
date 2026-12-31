// Принудительная остановка агента одним именем на трёх системах (console-core/platform/agent-stop.mjs):
// Linux и macOS — сигнал группе; Windows — по заданию лаунчера, запасной путь по снимку, отказ без
// снимка — на данных с подставной обёрткой; на Windows — настоящий лаунчер в своём задании.
// Снимаются только процессы, которые тест запустил сам.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readReaped } from "../console-core/agent-reap.mjs";
import { createAgentSearch } from "../console-core/agent-search.mjs";
import { killAgent } from "../console-core/platform/agent-stop.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { createWindowsHelper } from "../console-core/platform/process-memory.mjs";
import { indexSnapshot, pidAlive } from "../console-core/platform/processes.mjs";
import { treeJobTool } from "../console-core/platform/tree-job-tool.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { exited, pidGone, removeTestDir } from "./helpers/cleanup.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const windowsOnly = { skip: process.platform !== "win32" && "только Windows", timeout: 180_000 };

test("Linux и macOS: группе; агент не глава группы — ему самому; не вышло и так — исключение", async () => {
  const sent = [];
  await killAgent({ process: { pid: 7 } }, { platform: "linux", signal: (...args) => sent.push(args) });
  await killAgent({ process: { pid: 7 } }, { platform: "darwin", signal: (...args) => { sent.push(args); if (args[0] < 0) throw new Error("нет группы"); } });
  assert.deepEqual(sent, [[-7, "SIGKILL"], [-7, "SIGKILL"], [7, "SIGKILL"]]);
  await assert.rejects(killAgent({ process: { pid: 7 } }, { platform: "linux", signal: () => { throw new Error("нет прав"); } }), /нет прав/);
});

// Лаунчер 10 → агент 11 → работа 12; 13 — сирота; 14 — супервизор, поднятый агентом, под ним 15 —
// лаунчер другого агента; 16 — чужая программа, чей умерший родитель носил номер 12.
const ROWS = [
  [9, 4, 1, "WindowsTerminal.exe"], [10, 9, 10, "powershell.exe -File C:\\app\\agents\\claude\\launch.ps1 -AgentId a"], [11, 10, 20, "claude.exe"], [12, 11, 30, "node build.mjs"],
  [13, 99, 31, "node orphan.mjs"], [14, 11, 32, "powershell.exe -File C:\\app\\panel\\launch-all.ps1"], [15, 14, 33, "powershell.exe -File C:\\app\\agents\\claude\\launch.ps1 -AgentId b"],
  [16, 12, 5, "discord.exe"],
];
const TARGET = { process: { pid: 11, created: 20 }, launcher: { pid: 10, created: 10 } };
const membersText = (pids, rows = ROWS) => `JOB ${pids.join(" ")}\n${rows.map(([pid, ppid, created, command]) => [pid, ppid, created, 1, "x.exe", command].join("\t")).join("\n")}\nEND private\n`;
const asRows = (rows) => rows.map(([pid, ppid, created, command]) => ({ pid, ppid, created, command, name: "x.exe" }));

async function stopWith({ answers = [], path = "job.exe", rows = ROWS, target = TARGET, snapshot = async () => asRows(rows), env = {} }) {
  const seen = { asked: [], did: [], said: [], snapshots: 0 };
  const run = async (_path, args, options) => {
    assert.ok(options.timeout > 0, "срок есть у каждого вопроса");
    seen.asked.push(args.join(" "));
    return answers.shift() ?? { status: 0, stdout: "NONE\n" };
  };
  const gone = new Set();
  const ops = { alive: (pid) => !gone.has(pid), polite: async (pid) => { seen.did.push(`ask ${pid}`); return true; }, force: (pid) => { seen.did.push(`kill ${pid}`); gone.add(pid); } };
  const tool = { prepare: async () => path, report: (kind, text) => seen.said.push(`${kind}: ${text}`) };
  await killAgent(target, { platform: "win32", env, tool, run, snapshot: () => { seen.snapshots++; return snapshot(); }, ops, graceMs: 100 });
  return seen;
}
const ok = (stdout) => ({ status: 0, stdout });

test("Windows: агент и его дерево — сразу, сирота задания — просьба и отсрочка; лаунчер, служба панели и другой агент живут", async () => {
  const home = mkdtempSync(join(tmpdir(), "liver-stop-"));
  try {
    const env = { AGENT_CONSOLE_HOME: home };
    const seen = await stopWith({ answers: [ok(membersText([10, 11, 12, 13, 14, 15]))], target: { ...TARGET, marker: "a" }, env });
    assert.deepEqual(seen, { asked: ["members 10", "members 10"], did: ["kill 11", "kill 12", "ask 13", "kill 13"], said: [], snapshots: 0 });
    assert.deepEqual(readReaped("a", env).killed.map((k) => k.command), ["node orphan.mjs"], "оборванное — в записи для сообщения после паузы");
  } finally { removeTestDir(home); }
});

test("Windows: процесс, рождённый между снимком и снятием, снимается вторым кругом; помощник лаунчера и пощажённые живут", async () => {
  // 17 — сирота 12, 18 — уборка, которую запустил сам лаунчер, 19 под ней.
  const after = [ROWS[1], ROWS[5], ROWS[6], [17, 12, 40, "node late.mjs"], [18, 10, 41, "node agent-reap.mjs job"], [19, 18, 42, "liver-job.exe snapshot"]];
  const seen = await stopWith({ answers: [ok(membersText([10, 11, 12, 14, 15])), ok(membersText([10, 14, 15, 17, 18, 19], after)), ok(membersText([10, 14, 15, 18, 19], after))] });
  assert.deepEqual(seen, { asked: ["members 10", "members 10", "members 10"], did: ["kill 11", "kill 12", "ask 17", "kill 17"], said: [], snapshots: 0 });
  const silent = await stopWith({ answers: [ok(membersText([10, 11, 12])), { status: null, error: new Error("срок") }] });
  assert.deepEqual(silent.did, ["kill 11", "kill 12"], "второй вопрос без ответа — агент всё равно снят");
  assert.equal(silent.said.length, 1);
});

test("Windows: задания нет, оно чужое или обёртка подвела — дерево по снимку: без служб панели и сирот с чужим родителем", async () => {
  const broken = [
    { answers: [ok("NONE\n")] }, { path: null }, { answers: [{ status: 1, stdout: "" }] }, { answers: [{ status: null, error: new Error("срок") }] },
    { answers: [ok(membersText([10, 12]))] }, // агент не участник
    { answers: [ok(membersText([10, 11], ROWS.map((row) => (row[0] === 10 ? [10, 9, 11, row[3]] : row))))] }, // номер лаунчера у другого процесса
  ];
  for (const options of broken) {
    const seen = await stopWith(options);
    assert.deepEqual(seen.did, ["kill 11", "kill 12"], JSON.stringify(options));
    assert.equal(seen.said.length, options.path === null ? 0 : 1, "почему нет обёртки, говорит её подготовка");
  }
  const noLauncher = await stopWith({ target: { process: TARGET.process, launcher: null } });
  assert.deepEqual([noLauncher.asked, noLauncher.did], [[], ["kill 11", "kill 12"]]);
});

test("Windows: часы перевели назад — агент «старше» лаунчера, но участник его задания: снимается по заданию", async () => {
  const rows = ROWS.map((row) => (row[0] === 10 ? [10, 9, 25, row[3]] : row));
  const seen = await stopWith({ rows, answers: [ok(membersText([10, 11, 12, 13], rows))], target: { ...TARGET, launcher: { pid: 10, created: 25 } } });
  assert.deepEqual([seen.did, seen.said], [["kill 11", "kill 12", "ask 13", "kill 13"], []]);
});

test("Windows: агент вышел, а номер достался другому — никого; снимка нет — исключение и никого", async () => {
  for (const created of [21, null]) {
    const seen = await stopWith({ rows: ROWS.map((row) => (row[0] === 11 ? [11, 10, created, "other.exe"] : row)) });
    assert.deepEqual(seen.did, []);
  }
  const ops = { alive: () => assert.fail("никого не трогать"), polite: () => assert.fail("никого не трогать"), force: () => assert.fail("никого не трогать") };
  await assert.rejects(killAgent({ process: TARGET.process }, { platform: "win32", tool: {}, ops, snapshot: async () => { throw new Error("помощник"); } }),
    (error) => error.key === "ps.quit.tree_unconfirmed" && error.params.pid === 11);
});

test("Windows: настоящий лаунчер — агент, его ребёнок и сирота сняты, служба панели жива, лаунчер выходит сам", windowsOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-kill-"));
  const at = (...parts) => { mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true }); return join(dir, ...parts); };
  const q = (text) => `'${text.replace(/'/g, "''")}'`;
  const HOLD = "setInterval(() => {}, 1000);";
  const service = at("web-panel", "server.mjs");
  writeFileSync(service, HOLD);
  const seenFile = join(dir, "seen.json");
  const leftFile = join(dir, "left");
  // Мост секретаря: по этому пути и каталогу его находит поиск агентов.
  const bridge = at("secretary-bridge", "bridge.mjs");
  writeFileSync(bridge, `import { spawn } from "node:child_process"; import { renameSync, writeFileSync } from "node:fs";
const hidden = { stdio: "ignore", windowsHide: true };
const child = spawn(process.execPath, ["-e", ${JSON.stringify(HOLD)}], hidden);
const panel = spawn(process.execPath, [${JSON.stringify(service)}], { ...hidden, detached: true });
const middle = spawn(process.execPath, ["-e", ${JSON.stringify(`const c = require("child_process").spawn(process.execPath, ["-e", "${HOLD}"], { stdio: "ignore", windowsHide: true, detached: true }); console.log(c.pid); c.unref();`)}], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
let text = ""; middle.stdout.on("data", (d) => { text += d; });
middle.on("close", () => { writeFileSync(${JSON.stringify(`${seenFile}.tmp`)}, JSON.stringify({ main: process.pid, child: child.pid, panel: panel.pid, orphan: Number(text) })); renameSync(${JSON.stringify(`${seenFile}.tmp`)}, ${JSON.stringify(seenFile)}); });
${HOLD}`);
  const launcher = at("agents", "secretary", "launch.ps1");
  writeFileSync(launcher, `\uFEFFparam([string]$AgentDir)
$ErrorActionPreference = 'Stop'
. ${q(join(repo, "panel", "agent-job.ps1"))}
Import-AgentJobTypes
$job = [LiverAgentJob]::Enter()
& ${q(process.execPath)} ${q(bridge)} $AgentDir
[IO.File]::WriteAllText(${q(leftFile)}, [string]$LASTEXITCODE)
`);
  const window = spawn(windowsProgram("powershell.exe"), ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcher, "-AgentDir", dir], { stdio: "ignore", windowsHide: true, env: windowsPowerShellEnv() });
  const helper = createWindowsHelper();
  let seen = {};
  try {
    for (const until = Date.now() + 90_000; !existsSync(seenFile) && Date.now() < until;) await new Promise((done) => setTimeout(done, 100));
    seen = JSON.parse(readFileSync(seenFile, "utf8"));
    const { rows } = await helper.take();
    const { primary } = createAgentSearch(indexSnapshot(rows)).secretary({ dir });
    assert.deepEqual([primary?.process.pid, primary?.launcher?.pid], [seen.main, window.pid], "поиск нашёл мост и его лаунчер");
    const said = [];
    treeJobTool().setLog((text) => said.push(text));
    await killAgent(primary, { snapshot: async () => { throw new Error("по снимку снимать не должны"); } });
    assert.deepEqual(said, [], "снято по заданию");
    for (const pid of [seen.main, seen.child, seen.orphan]) assert.ok(await pidGone(pid), "процесс агента снят");
    await exited(window);
    assert.ok(existsSync(leftFile), "лаунчер дошёл до конца сам");
    assert.ok(pidAlive(seen.panel), "служба панели, поднятая агентом, жива");
  } finally {
    helper.close();
    window.kill();
    for (const pid of Object.values(seen)) { try { process.kill(pid); } catch { /* уже вышел */ } }
    for (const pid of Object.values(seen)) await pidGone(pid);
    removeTestDir(dir);
  }
});
