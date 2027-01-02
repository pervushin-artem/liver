// Журналы панели (console-core/log-file.mjs и panel/log-file.ps1): одна ротация на всех. Предел и
// число частей, ни одна строка не теряется при нескольких писателях, оборванная ротация не съедает
// архив, журнал, который держит чужой вывод, обрезается на месте; чтение с конца — через границу
// частей и только сколько нужно; из журнала событий безопасности старое уходит не молча.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createLevelLog } from "../codex-bridge/bridge-log.mjs";
import { logEvent } from "../console-core/guard.mjs";
import { LOG_MAX_BYTES, appendLog, followLog, linesFromEnd, trimHeldLog } from "../console-core/log-file.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { bytesRead, withFs } from "./helpers/fs-fault.mjs";
import { measure, parseArgs } from "../tools/measure-storage.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
async function inTemp(run) {
  const dir = mkdtempSync(join(tmpdir(), "log-file-"));
  try { await run(dir, join(dir, "logs", "a.log")); } finally { removeTestDir(dir); }
}
const text = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const parts = (file, n) => Array.from({ length: n + 1 }, (_, i) => text(i ? `${file}.${i}` : file));

test("предел: больше него — в .1, дальше по частям; старшая пропадает, каталог заводится сам", () => inTemp((dir, file) => {
  for (const line of ["1111\n", "2222\n", "3333\n", "4444\n", "5555\n"]) appendLog(file, line, { maxBytes: 4, keep: 3 });
  assert.deepEqual(parts(file, 4), ["5555\n", "4444\n", "3333\n", "2222\n", null]);
  appendLog(file, "6\n", { maxBytes: 5, keep: 3 });
  assert.equal(text(file), "5555\n6\n", "ровно предел — ещё не ротация");
  assert.deepEqual(readdirSync(join(dir, "logs")).filter((n) => n.includes("lock")), [], "замок ротации снят");
  assert.equal(LOG_MAX_BYTES, 1024 * 1024);
}));

test("журнал занят посреди ротации: строка записана, при повторах архив не сдвигается ещё раз", () => inTemp((_dir, file) => {
  for (const line of ["1111\n", "2222\n", "3333\n"]) appendLog(file, line, { maxBytes: 4, keep: 3 });
  const busy = (original) => (from, to) => { if (from === file) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); return original(from, to); };
  withFs("renameSync", busy, () => { for (const line of ["4444\n", "5555\n", "6666\n"]) appendLog(file, line, { maxBytes: 4, keep: 3 }); });
  const all = parts(file, 3).join("");
  for (const line of ["1111", "2222", "3333", "4444", "5555", "6666"]) assert.ok(all.includes(line), line);
  appendLog(file, "7777\n", { maxBytes: 4, keep: 3 });
  assert.deepEqual(parts(file, 1), ["7777\n", "3333\n4444\n5555\n6666\n"], "освободился — ротация доведена");
}));

test("журнал занят на миг — строка дописана повтором; запись об ушедшей части не удалась — сама строка на месте", () => inTemp((_dir, file) => {
  const busy = () => Object.assign(new Error("EBUSY"), { code: "EBUSY" });
  let refusals = 2;
  withFs("appendFileSync", (original) => (...args) => { if (refusals-- > 0) throw busy(); return original(...args); }, () => appendLog(file, "1111\n"));
  assert.ok(text(file) === "1111\n" && refusals < 0, `${refusals}`);
  for (const line of ["2222\n", "3333\n"]) appendLog(file, line, { maxBytes: 4 });
  const onDrop = () => "ушло\n";
  withFs("appendFileSync", (original) => (path, data, ...rest) => { if (data === "ушло\n") throw busy(); return original(path, data, ...rest); }, () => appendLog(file, "4444\n", { maxBytes: 4, onDrop }));
  assert.deepEqual(parts(file, 1), ["4444\n", "3333\n"]);
  assert.throws(() => withFs("appendFileSync", () => () => { throw busy(); }, () => appendLog(file, "5\n")), /EBUSY/, "не освободился — решает тот, кто пишет");
}));

test("следить за журналом: только дописанное, остаток прежней части, недописанная строка — потом, чужой файл — с этого места", () => inTemp((dir) => {
  const file = join(dir, "a.log");
  const rotate = () => renameSync(file, `${file}.1`);
  const next = followLog(file, { maxBytes: 1000 });
  assert.deepEqual(next(), [], "журнала ещё нет");
  writeFileSync(file, "раз\nдв");
  assert.deepEqual([next(), next()], [["раз"], []]);
  appendFileSync(file, "а\nтри\nобор");
  assert.deepEqual(next(), ["два", "три"]);
  appendFileSync(file, "вано\nчетыре\nхвост");
  rotate();
  writeFileSync(file, "новая\n");
  assert.deepEqual([next(), next()], [["оборвано", "четыре", "новая"], []]);
  appendFileSync(file, `${"я".repeat(1000)}\n`);
  assert.deepEqual(next(), [], "больше предела — с этого места");
  appendFileSync(file, "дальше\n");
  assert.deepEqual(next(), ["дальше"]);
  writeFileSync(file, "x\n");
  assert.deepEqual(next(), [], "обрезан и переписан — с этого места");
  assert.deepEqual(followLog(file, { maxBytes: 1000 })(), [], "следят с этого мига");
}));

test("несколько процессов пишут и ротируют один журнал — ни одна строка не потеряна", { timeout: 120_000 }, () => inTemp(async (_dir, file) => {
  const url = pathToFileURL(join(root, "console-core", "log-file.mjs")).href;
  const code = `const { appendLog } = await import(${JSON.stringify(url)}); const [file, tag] = process.argv.slice(1);`
    + ' for (let i = 0; i < 300; i++) appendLog(file, `${tag}-${i} ${"x".repeat(40)}\\n`, { maxBytes: 3000, keep: 60 });';
  await Promise.all(["a", "b", "c"].map((tag) => new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, file, tag], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", fail);
    child.on("exit", (status) => (status === 0 ? done() : fail(new Error(err || `exit ${status}`))));
  })));
  const ids = [...linesFromEnd(file, { keep: 60 })].map((line) => line.split(" ")[0]);
  assert.equal(new Set(ids).size, 900);
  assert.equal(ids.length, 900, "и без повторов");
  assert.ok(existsSync(`${file}.5`), "ротация шла");
}));

test("журнал открыт чужим выводом: копия в .1, обрезка на месте, вывод пишется дальше в тот же файл", () => inTemp((dir) => {
  const file = join(dir, "service.log");
  assert.equal(trimHeldLog(file), false, "нет журнала — нечего делать");
  const fd = openSync(file, "a");
  try {
    writeSync(fd, "старое\n");
    assert.equal(trimHeldLog(file, { maxBytes: 100 }), false);
    assert.equal(trimHeldLog(file, { maxBytes: 3 }), true);
    writeSync(fd, "новое\n");
  } finally { closeSync(fd); }
  assert.deepEqual(parts(file, 1), ["новое\n", "старое\n"]);
}));

test("чтение с конца: через границы кусков и частей, кириллица и длинные строки целы, лишнее не читается", () => inTemp((dir) => {
  const file = join(dir, "a.log");
  const lines = Array.from({ length: 5000 }, (_, i) => `${i} ${"щ".repeat(i % 97)}`);
  lines[2500] = `2500 ${"длинная ".repeat(20_000)}`;
  writeFileSync(`${file}.1`, `${lines.slice(0, 3000).join("\n")}\n`);
  writeFileSync(file, `${lines.slice(3000).join("\n")}\n\nбез перевода`);
  assert.deepEqual([...linesFromEnd(file)], ["без перевода", ...lines.toReversed()]);
  const read = bytesRead(() => { for (const line of linesFromEnd(file)) if (line.startsWith("4990 ")) break; });
  assert.ok(read <= 64 * 1024, `прочитано ${read}`);
  assert.deepEqual([...linesFromEnd(join(dir, "нет"))], []);
  // Журнал ушёл в .1, пока его читали: прочитанное второй раз не отдаётся.
  writeFileSync(file, "x\ny\n");
  const seen = [];
  for (const line of linesFromEnd(file)) { if (!seen.length) appendLog(file, "z\n", { maxBytes: 1 }); seen.push(line); }
  assert.deepEqual(seen, ["y", "x"]);
}));

test("журнал с уровнем (роутер, мост) и события безопасности — с тем же пределом; ушедшее названо", () => inTemp((dir) => {
  const router = join(dir, "router.log");
  writeFileSync(router, "x".repeat(LOG_MAX_BYTES + 1));
  createLevelLog(router, "[router]", { stream: { write() { /* не печатать */ } } }).warn("строка");
  assert.match(text(router), /^\[[^\]]+\] warn: \[router\] строка\n$/);
  assert.equal(text(`${router}.1`).length, LOG_MAX_BYTES + 1);

  const env = { AGENT_CONSOLE_HOME: dir };
  const events = join(dir, "security", "events.log");
  for (let i = 1; i <= 12; i++) logEvent(env, { type: "approved", id: `n${i}` }, { maxBytes: 10 });
  const first = JSON.parse(text(events).split("\n")[0]);
  assert.deepEqual([first.type, first.events], ["log-dropped", 1]);
  assert.ok(first.from && first.from === first.to, "за какое время");
  const kept = [...linesFromEnd(events, { keep: 20 })].map((l) => JSON.parse(l)).filter((e) => e.type === "approved").map((e) => e.id);
  assert.deepEqual(kept, Array.from({ length: 11 }, (_, i) => `n${12 - i}`), "хранятся текущая и десять прежних частей");
}));

test("замер чтений и записей (tools/measure-storage.mjs): без изменений — ни одной записи, лента — только хвост", async () => {
  const { found, received, tick, beat, sweep } = await measure({ ...parseArgs([]), mb: 2 });
  assert.deepEqual([tick, beat, sweep].map((spent) => spent.writes), [0, 0, 0]);
  assert.ok(received.writes === 1 && Math.max(received.read, found.read) <= 128 * 1024, JSON.stringify({ received, found }));
});

test("сценарии PowerShell: предел и замок ротации — те же", () => {
  const ps = readFileSync(join(root, "panel", "log-file.ps1"), "utf8");
  assert.match(ps, /\[long\]\$MaxBytes = 1MB/);
  assert.equal(LOG_MAX_BYTES, 1024 * 1024);
  const node = readFileSync(join(root, "console-core", "log-file.mjs"), "utf8");
  assert.ok(ps.includes('"$Path.rotate.lock"') && node.includes("`${file}.rotate.lock`"));
  // Своей ротации у сценариев нет.
  const own = ["agents/claude/launch.ps1", "agents/codex/launch.ps1", "agents/secretary/launch.ps1", "panel/agent-status.ps1", "panel/supervisor-wake-sleep.ps1", "panel/wake-agent.ps1"]
    .filter((name) => { const source = readFileSync(join(root, name), "utf8"); return !/\b(?:Add-LogText|Limit-LogFile|Invoke-LoggedProgram)\b/.test(source) || /\.Length -gt (?:\d+MB|\$script:)/.test(source); });
  assert.deepEqual(own, []);
});

test("PowerShell исполнением: Limit-LogFile и вывод программы в журналы", { skip: process.platform !== "win32" && "только Windows: PowerShell 5.1" }, () => inTemp((dir) => {
  const q = (path) => `'${path.replaceAll("'", "''")}'`;
  const script = join(dir, "t.ps1");
  const child = join(dir, "child.mjs");
  writeFileSync(child, 'console.log("out-1 вывод"); console.error("err-1 сбой"); console.error(""); console.log("out-2"); process.exitCode = 7;\n');
  const [log, held, locked, out, err] = ["a.log", "held.log", "locked.log", "out.log", "err.log"].map((name) => join(dir, name));
  writeFileSync(log, "новое"); writeFileSync(`${log}.1`, "прежнее");
  writeFileSync(held, "новое"); writeFileSync(`${held}.1`, "прежнее");
  writeFileSync(locked, "новое"); writeFileSync(`${locked}.rotate.lock`, "");
  writeFileSync(out, "x".repeat(LOG_MAX_BYTES + 1));
  writeFileSync(script, `\ufeff$ErrorActionPreference = 'Continue'
. ${q(join(root, "panel", "log-file.ps1"))}
Limit-LogFile ${q(log)} 100
if ([IO.File]::Exists(${q(log)}) -eq $false) { 'рано' }
Limit-LogFile ${q(log)} 3
$stream = New-Object IO.FileStream(${q(held)}, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
Limit-LogFile ${q(held)} 3
$stream.Dispose()
Limit-LogFile ${q(locked)} 3
try { [Console]::OutputEncoding = [Text.Encoding]::GetEncoding(437) } catch { }
Invoke-LoggedProgram ${q(process.execPath)} @(${q(child)}) -ErrorLog ${q(err)} -OutLog ${q(out)}
"code=$LASTEXITCODE"
`, "utf8");
  const printed = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { encoding: "utf8", env: windowsPowerShellEnv(process.env), windowsHide: true });
  assert.equal(printed.trim(), "code=7");
  assert.deepEqual(parts(log, 1), [null, "новое"]);
  assert.deepEqual(parts(held, 1), ["новое", "прежнее"], "занятый журнал и его архив целы");
  assert.deepEqual(parts(locked, 1), ["новое", null], "ротирует другой процесс");
  assert.deepEqual([text(out), text(`${out}.1`).length], ["out-1 вывод\r\nout-2\r\n", LOG_MAX_BYTES + 1]);
  assert.equal(text(err), "err-1 сбой\r\n\r\n", "пустая строка stderr — пустая");
  // Node уважает замок сценария, а сценарий — замок Node: файл один.
  appendFileSync(`${held}.rotate.lock`, "");
  appendLog(held, "ещё\n", { maxBytes: 3 });
  assert.equal(text(held), "новоеещё\n");
}));

test("PowerShell исполнением: Read-SharedText читает журнал, пока его держит открытым на запись другой", { skip: process.platform !== "win32" && "только Windows: PowerShell 5.1" }, () => inTemp((dir) => {
  const q = (path) => `'${path.replaceAll("'", "''")}'`;
  const [script, log] = ["r.ps1", "held.log"].map((name) => join(dir, name));
  writeFileSync(log, "первая\nвторая\n");
  const from = Buffer.byteLength("первая\n");
  writeFileSync(script, `\ufeff$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
. ${q(join(root, "panel", "log-file.ps1"))}
$writer = New-Object IO.FileStream(${q(log)}, [IO.FileMode]::Append, [IO.FileAccess]::Write, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
try { $null = [IO.File]::ReadAllText(${q(log)}); 'обычное чтение прошло' } catch { 'обычное чтение: занят' }
ConvertTo-Json -Compress @((Read-SharedText ${q(log)}), (Read-SharedText ${q(log)} ${from}), (Read-SharedText ${q(log)} 1000))
$writer.Dispose()
try { $null = Read-SharedText ${q(join(dir, "no.log"))}; 'нет файла — молча' } catch { 'нет файла — исключение' }
`, "utf8");
  const printed = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { encoding: "utf8", env: windowsPowerShellEnv(process.env), windowsHide: true }).trim().split(/\r?\n/);
  assert.deepEqual([printed[0], JSON.parse(printed[1]), printed[2]], ["обычное чтение: занят", ["первая\nвторая\n", "вторая\n", ""], "нет файла — исключение"]);
}));

test("Node и PowerShell разом пишут в один журнал через ротацию — ни одна строка не потеряна и не затёрта", { skip: process.platform !== "win32" && "только Windows: PowerShell 5.1", timeout: 120_000 }, () => inTemp(async (dir) => {
  const file = join(dir, "launch.log");
  const go = join(dir, "go");
  writeFileSync(file, `${"x".repeat(LOG_MAX_BYTES - 20_000)}\n`); // одна ротация — примерно посередине
  const url = pathToFileURL(join(root, "console-core", "log-file.mjs")).href;
  const node = `import { existsSync } from "node:fs"; const { appendLog } = await import(${JSON.stringify(url)}); const [file, go] = process.argv.slice(1);`
    + ' console.log("ready"); while (!existsSync(go)) await new Promise((r) => setTimeout(r, 5));'
    + ' for (let i = 0; i < 300; i++) { appendLog(file, `node-${i} строка ${"y".repeat(40)}\\n`); await new Promise((r) => setTimeout(r, 1)); }';
  const script = join(dir, "w.ps1");
  writeFileSync(script, `\ufeffparam($File, $Go)
$ErrorActionPreference = 'Stop'
. '${join(root, "panel", "log-file.ps1").replaceAll("'", "''")}'
[Console]::Out.WriteLine('ready')
while (-not [IO.File]::Exists($Go)) { Start-Sleep -Milliseconds 5 }
for ($i = 0; $i -lt 300; $i++) { Add-LogText $File ("ps-$i строка " + ('z' * 40) + "\`n") }
`, "utf8");
  const run = (program, args, env) => {
    const child = spawn(program, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env });
    let err = "";
    child.stderr.on("data", (d) => { err += d; });
    return { ready: new Promise((r) => child.stdout.once("data", r)), done: new Promise((done, fail) => { child.on("error", fail); child.on("exit", (code) => (code === 0 ? done() : fail(new Error(err || `exit ${code}`)))); }) };
  };
  const ps = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, file, go];
  const all = [run(process.execPath, ["--input-type=module", "-e", node, file, go], process.env), run(windowsProgram("powershell.exe"), ps, windowsPowerShellEnv(process.env))];
  const finished = Promise.all(all.map((child) => child.done));
  await Promise.race([finished, Promise.all(all.map((child) => child.ready))]);
  writeFileSync(go, "");
  await finished;
  const lines = [...linesFromEnd(file)].filter((line) => !line.startsWith("x"));
  assert.equal(lines.length, 600);
  for (const [who, tail] of [["node", "y"], ["ps", "z"]]) for (let i = 0; i < 300; i++) assert.ok(lines.includes(`${who}-${i} строка ${tail.repeat(40)}`), `${who}-${i}`);
  assert.ok(existsSync(`${file}.1`), "ротация была");
}));
