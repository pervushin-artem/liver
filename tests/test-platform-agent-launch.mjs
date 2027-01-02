// Запуск агентов (console-core/platform/agent-launch.mjs): командные строки Windows — ровно
// tests/fixtures/agent-launch-lines.json и у Node (на каждой системе), и у panel/supervisor-launch.ps1
// (исполнением на Windows); исходы вкладок, держателя, окна и секретаря — на подставных процессах;
// на Windows — настоящие лаунчеры-заглушки, которые переживают убитую службу; на Linux и macOS —
// тот же вызов, лаунчер своей группой процессов.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { holderDir, holderNotStarted, launcherArgs } from "../console-core/agent-launchers.mjs";
import { authCachePath } from "../console-core/channel-veto.mjs";
import { launchAgents } from "../console-core/platform/agent-launch.mjs";
import { findTerminal, holderLine, launchOnWindows, secretaryLine, terminalLine, windowLine } from "../console-core/platform/agent-launch-win.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { words } from "../console-core/platform/command-line.mjs";
import { pathDirs } from "../console-core/platform/paths.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { LOG_MAX_BYTES } from "../console-core/log-file.mjs";
import { longLivedNode } from "../console-core/platform/programs.mjs";
import { apartScript, psQuote, startApart } from "../console-core/platform/start-process.mjs";
import { isAgentLauncher } from "../console-core/reap-targets.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = join(repo, "tests", "fixtures", "agent-launch-lines.json");
const golden = JSON.parse(readFileSync(fixturePath, "utf8"));
const windowsOnly = process.platform !== "win32" && "лаунчеры PowerShell есть только на Windows";
const posixOnly = process.platform === "win32" && "лаунчеры на Node — только на Linux и macOS";
// Видимое окно — только на машине GitHub, как в tests/Test-AgentConsoleIsolation.ps1.
const windowOnly = windowsOnly || (!process.env.GITHUB_ACTIONS && !process.env.LIVER_TEST_WINDOWS && "открывает окно на экране");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function until(check, ms, what) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`не дождались: ${what}`);
    await sleep(100);
  }
}

// --- командные строки ----------------------------------------------------------------------

test("Node: командные строки — золотые, и по ним узнаётся лаунчер", () => {
  for (const agent of golden.agents) {
    assert.equal(terminalLine([agent], golden.root), agent.terminal);
    assert.equal(holderLine(agent, golden.root), agent.holder);
    assert.equal(windowLine(agent, golden.root), agent.window);
    assert.ok(isAgentLauncher(`"C:\\n\\node.exe" ${agent.holder}`), agent.holder);
    const tab = agent.terminal.slice(agent.terminal.indexOf("powershell.exe"));
    assert.ok(isAgentLauncher(tab), tab);
  }
  assert.equal(terminalLine(golden.agents, golden.root), golden.together, "все вкладки одним вызовом");
  for (const secretary of golden.secretaries) {
    assert.equal(secretaryLine(secretary, golden.root), secretary.hidden);
    assert.ok(isAgentLauncher(`powershell.exe ${secretary.hidden}`), secretary.hidden);
  }
});

/**
 * Команды строки wt, как их делит Terminal (AppCommandlineArgs.cpp): «;» в начале аргумента или не после
 * «\\» начинает новую команду, в каждом куске «\\;» — обратно «;».
 */
function terminalCommands(line) {
  const commands = [[]];
  const add = (arg) => commands.at(-1).push(arg.replaceAll("\\;", ";"));
  for (let rest of [...words(`wt.exe ${line}`)].slice(1)) {
    for (let cut = /^;|[^\\];/.exec(rest); cut; cut = /^;|[^\\];/.exec(rest)) {
      const at = cut.index + cut[0].length - 1;
      if (at) add(rest.slice(0, at));
      commands.push([]);
      rest = rest.slice(at + 1);
    }
    if (rest) add(rest);
  }
  return commands;
}

test("Windows Terminal: команд — сколько агентов, каждый аргумент вернулся знак в знак", () => {
  const [first, ...others] = terminalCommands(golden.together);
  assert.deepEqual(first.splice(0, 2), ["-w", "AgentConsole"]);
  const commands = [first, ...others];
  assert.equal(commands.length, golden.agents.length);
  golden.agents.forEach(({ kind, agent, title }, i) => {
    const launcher = ["powershell.exe", ...launcherArgs(kind, agent, golden.root)];
    assert.deepEqual(commands[i], ["new-tab", "--title", title, "--suppressApplicationTitle", ...launcher]);
    // Строку вкладки Terminal собирает заново: слово с пробелом — в кавычки, косые не удваивает.
    assert.deepEqual([...words(launcher.map((word) => (word.includes(" ") ? `"${word}"` : word)).join(" "))], launcher);
  });
  assert.equal(launcherArgs("codex-legacy", "D:\\", golden.root).at(-1), "D:\\", "корень диска — как есть");
  assert.ok(terminalCommands('new-tab --title "x;C:\\p\\evil.exe;y"').length > 1, "негатив-контроль: без экранирования — чужая команда");
});

test("PowerShell: супервизор даёт ровно те же строки", { skip: windowsOnly, timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-launch-lines-"));
  try {
    const q = (path) => path.replace(/'/g, "''");
    const script = join(dir, "lines.ps1");
    // Настоящие функции супервизора; подменены только запуск процесса, поиск wt и node и файлы лаунчеров.
    writeFileSync(script, `\uFEFF$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
. '${q(join(repo, "panel", "node-call.ps1"))}'
. '${q(join(repo, "panel", "supervisor-launch.ps1"))}'
$f = [IO.File]::ReadAllText('${q(fixturePath)}', [Text.Encoding]::UTF8) | ConvertFrom-Json
$claudeLauncher = $f.root + '\\agents\\claude\\launch.ps1'
$codexLauncher = $f.root + '\\agents\\codex\\launch.ps1'
$codexLegacyLauncher = $f.root + '\\agents\\codex\\launch-telegram-agent.ps1'
$secretaryLauncher = $f.root + '\\agents\\secretary\\launch.ps1'
$consoleHostStart = $f.root + '\\console-host\\start.mjs'
$agentWindowName = 'AgentConsole'
$mcpAuthCachePath = 'unused'
$script:mode = 'terminal'
$script:exitCode = 0
$script:lines = New-Object Collections.Generic.List[string]
function Get-ConsolesMode { $script:mode }
function Get-AgentConsoleHome { '${q(dir)}' }
function Clear-ChannelPluginAuthVeto { [pscustomobject]@{ Status = 'absent' } }
function Get-PanelText { 'text' }
function Get-Command($Name) { [pscustomobject]@{ Source = [string]$Name } }
function Test-Path($LiteralPath) { ([string]$LiteralPath).StartsWith([string]$f.root) }
function Start-ScrubbedProcess([string]$FileName, [string]$Arguments, [switch]$NoWindow) {
    $script:lines.Add($Arguments)
    $process = [pscustomobject]@{ Id = 1; HasExited = $true; ExitCode = $script:exitCode }
    $process | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { $true }
    return $process
}
function Read-Lines([scriptblock]$Body) { $script:lines.Clear(); & $Body 6>$null | Out-Null; , @($script:lines.ToArray()) }
$tabs = @(foreach ($a in $f.agents) {
    $launcher = switch ($a.kind) { 'claude' { $claudeLauncher } 'codex' { $codexLauncher } 'codex-legacy' { $codexLegacyLauncher } }
    $flag = if ($a.kind -eq 'codex-legacy') { '-AgentDir' } else { '-AgentId' }
    [pscustomobject]@{ Title = [string]$a.title; Launcher = $launcher; LauncherArguments = @($flag, [string]$a.agent) }
})
$terminal = @(foreach ($tab in $tabs) { (Read-Lines { Start-AgentTabs @($tab) })[0] })
$together = (Read-Lines { Start-AgentTabs $tabs })[0]
$script:exitCode = 1
$window = @(Read-Lines { Start-AgentTabs $tabs } | ForEach-Object { $_ } | Select-Object -Skip 1)
$script:exitCode = 0
$percent = @(Read-Lines { Start-AgentTabs @($tabs[0], [pscustomobject]@{ Title = 'p'; Launcher = $codexLegacyLauncher; LauncherArguments = @('-AgentDir', 'D:\\bots\\%USERNAME%') }) } | ForEach-Object { $_ })
$script:exitCode = 4
$script:mode = 'liver'
$holder = @(Read-Lines { Start-AgentTabs $tabs } | ForEach-Object { $_ })
$hidden = @(foreach ($s in $f.secretaries) { (Read-Lines { Start-SecretaryHidden ([string]$s.agent) })[0] })
ConvertTo-Json -InputObject ([ordered]@{ terminal = $terminal; together = $together; window = $window; holder = $holder; hidden = $hidden; percent = $percent }) -Depth 4 -Compress
`, "utf8");
    const out = JSON.parse(execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
      { encoding: "utf8", env: windowsPowerShellEnv(process.env), windowsHide: true, timeout: 90_000 }).trim().split("\n").pop());
    for (const field of ["terminal", "holder", "window"]) assert.deepEqual(out[field], golden.agents.map((agent) => agent[field]), field);
    assert.equal(out.together, golden.together);
    const percent = { kind: "codex-legacy", agent: "D:\\bots\\%USERNAME%", title: "p" };
    assert.deepEqual(out.percent, [windowLine(percent, golden.root), golden.agents[0].terminal], "«%ИМЯ%» — своим окном, остальные — вкладкой");
    assert.deepEqual(out.hidden, golden.secretaries.map((secretary) => secretary.hidden));
  } finally {
    removeTestDir(dir);
  }
});

test("строка PowerShell: типографские кавычки тоже удвоены", () => {
  assert.equal(psQuote("a'b\u2019c\u2018d\u201ae\u201bf\u201cg"), "'a''b\u2019\u2019c\u2018\u2018d\u201a\u201ae\u201b\u201bf\u201cg'");
  assert.match(apartScript("C:\\n\u2019\\node.exe", "x"), /-FilePath 'C:\\n\u2019\u2019\\node\.exe'/);
});

test("папки PATH: только полные пути, на Windows — без кавычек", () => {
  assert.deepEqual(pathDirs({ Path: 'C:\\a; "C:\\b c" ;rel;;D:\\d' }, "win32"), ["C:\\a", "C:\\b c", "D:\\d"]);
  assert.deepEqual(pathDirs({ PATH: "/a:rel::/b c" }, "linux"), ["/a", "/b c"]);
  assert.equal(findTerminal({ PATH: "C:\\a;C:\\b" }, (file) => file.startsWith("C:\\b")), "C:\\b\\wt.exe");
  assert.equal(findTerminal({ PATH: "C:\\a" }, () => false), null);
});

test("Node для держателя: свой, этого процесса, из PATH, и только потом Electron", () => {
  const from = (options) => longLivedNode({ platform: "win32", env: { PATH: "C:\\a;C:\\b" }, bundled: null, execPath: "C:\\x\\Liver.exe", electron: true, exists: () => false, ...options });
  assert.deepEqual(from({ bundled: "C:\\r\\node.exe" }), { program: "C:\\r\\node.exe", electron: false });
  assert.deepEqual(from({ execPath: "C:\\n\\node.exe", electron: false }), { program: "C:\\n\\node.exe", electron: false });
  assert.deepEqual(from({ exists: (file) => file.startsWith("C:\\b") }), { program: "C:\\b\\node.exe", electron: false });
  assert.deepEqual(from({}), { program: "C:\\x\\Liver.exe", electron: true });
});

test("вето снимается в папке самого CLI: на Windows — USERPROFILE, а не HOME от Git Bash", () => {
  const env = { HOME: "/h", USERPROFILE: "/u" };
  assert.equal(authCachePath(env, "win32"), join("/u", ".claude", "mcp-needs-auth-cache.json"));
  assert.equal(authCachePath(env, "linux"), join("/h", ".claude", "mcp-needs-auth-cache.json"));
});

// --- исходы на подставных процессах --------------------------------------------------------

const claude = { kind: "claude", agent: "dev-1", title: "Один" };
const codex = { kind: "codex", agent: "cx", title: "Два" };
const secretary = { kind: "secretary", agent: "C:\\data\\s" };

/** Окружение запуска: режим консолей, подставные процессы и журнал событий. */
function stage(mode, { exits = {}, held = () => ({ pid: 7, exitCode: 4 }) } = {}) {
  const home = mkdtempSync(join(tmpdir(), "liver-launch-"));
  writeFileSync(join(home, "settings.json"), JSON.stringify({ consoles: mode }));
  const events = [];
  const spawned = [];
  return {
    events, spawned, home, done: () => removeTestDir(home),
    options: {
      platform: "win32", root: golden.root, node: { program: "C:\\n\\node.exe", electron: false }, stepMs: 5, startMs: 60, waitMs: 60, windowWaitMs: 60,
      env: { AGENT_CONSOLE_HOME: home, PATH: "p", CLAUDECODE: "1", ANTHROPIC_API_KEY: "k", mcp_timeout: "1", ELECTRON_RUN_AS_NODE: "1", PSModulePath: "x", TELEGRAM_BOT_TOKEN: "t", CODEX_TELEGRAM_MODEL: "m", CODEX_HOME: "c", AGENT_CONSOLE_AGENT_ID: "other", AGENT_CONSOLE_CHAT_KEY: "1", AGENT_CONSOLE_HOSTED: "1", LIVER_AGENT_ID: "other" },
      terminal: () => "C:\\apps\\wt.exe", exists: () => true,
      clearVeto: () => { events.push("veto"); return { status: "clean" }; },
      spawnImpl: (file, args, options) => {
        const name = file.toLowerCase().endsWith("wt.exe") ? "wt" : "cmd";
        events.push(name);
        spawned.push({ file, args, options });
        const child = new EventEmitter();
        const code = exits[name] ?? 0;
        if (code === "throw") throw new Error("EPERM");
        if (code === "error") setImmediate(() => child.emit("error", new Error("ENOENT")));
        else if (code !== "hang") setImmediate(() => child.emit("exit", code));
        return child;
      },
      apart: (program, line, options) => {
        events.push(line.includes("--kind") ? "holder" : "secretary");
        spawned.push({ file: program, args: [line], options });
        return { pid: null, exitCode: null, problem: null, ended: false, stop: () => events.push("stop"), ...(line.includes("--kind") ? held(line) : { pid: 9 }) };
      },
    },
  };
}
const results = ({ agents }) => agents.map((answer) => `${answer.via}:${answer.result}`);

test("вкладки: один wt на всех, вето — до него, окружение чистое, ответы — по порядку", async () => {
  const s = stage("terminal");
  try {
    const answer = await launchAgents([claude, secretary, codex], s.options);
    assert.deepEqual(results(answer), ["terminal:started", "hidden:started", "terminal:started"]);
    assert.deepEqual(answer.veto, { status: "clean" });
    assert.equal(s.events[0], "veto");
    assert.equal(s.events.filter((e) => e === "wt").length, 1);
    const wt = s.spawned.find(({ file }) => file.endsWith("wt.exe"));
    assert.deepEqual(wt.args, [terminalLine([claude, codex], golden.root)]);
    assert.equal(wt.options.argv0, '"C:\\apps\\wt.exe"');
    assert.ok(wt.options.windowsVerbatimArguments && wt.options.detached, "строка — как есть; окно не уходит вместе со службой");
    for (const { options } of s.spawned) assert.deepEqual(Object.keys(options.env).sort(), ["AGENT_CONSOLE_HOME", "CODEX_HOME", "PATH"], "ни сессии Claude, ни переменных другого агента");
  } finally { s.done(); }
});

test("wt не сработал или его нет — окно на агента; wt ещё жив — второй раз не запускать", async () => {
  for (const [exits, terminal, problem] of [[{ wt: 1 }, true, /wt\.exe: exit 1/], [{ wt: "error" }, true, /ENOENT/], [{ wt: "throw" }, true, /EPERM/], [{}, false, /not found/]]) {
    const s = stage("terminal", { exits });
    try {
      const answer = await launchAgents([claude, codex], { ...s.options, ...(terminal ? {} : { terminal: () => null }) });
      assert.deepEqual(results(answer), ["window:started", "window:started"]);
      assert.match(answer.agents[0].problem, problem);
      const windows = s.spawned.filter(({ file }) => file.endsWith("cmd.exe"));
      assert.deepEqual(windows.map(({ args }) => args[0]), [claude, codex].map((agent) => windowLine(agent, golden.root)));
      assert.ok(windows.every(({ options }) => options.windowsHide && !options.detached));
    } finally { s.done(); }
  }
  for (const [exits, expected] of [[{ wt: "hang" }, "terminal:unknown"], [{ wt: 1, cmd: 1 }, "window:failed"], [{ wt: 1, cmd: "hang" }, "window:unknown"]]) {
    const s = stage("terminal", { exits });
    try { assert.deepEqual(results(await launchAgents([claude], s.options)), [expected]); } finally { s.done(); }
  }
});

test("«%ИМЯ%» в пути Terminal раскрыл бы — такому агенту своё окно, остальным вкладка", async () => {
  const s = stage("terminal");
  const legacy = (dir) => ({ kind: "codex-legacy", agent: `D:\\bots\\${dir}`, title: "%PATH%" });
  try {
    const answer = await launchAgents([claude, legacy("%USERNAME%"), legacy("100%")], s.options);
    assert.deepEqual(results(answer), ["terminal:started", "window:started", "terminal:started"]);
    const [cmd, wt] = s.spawned;
    assert.deepEqual([cmd.args, wt.args], [[windowLine(legacy("%USERNAME%"), golden.root)], [terminalLine([claude, legacy("100%")], golden.root)]]);
    s.spawned.length = 0;
    assert.deepEqual(results(await launchAgents([legacy("%A%")], s.options)), ["window:started"]);
    assert.equal(s.spawned.length, 1, "wt без вкладок не зовётся");
  } finally { s.done(); }
});

test("держатель: исходы по коду, файлу состояния и молчанию; окна не открываются никогда", async () => {
  const cases = [
    [{ pid: 7, exitCode: 2 }, "failed"], [{ pid: 7, exitCode: 3 }, "failed"], [{ pid: 7, exitCode: 5 }, "failed"],
    [{ pid: 7, exitCode: 1 }, "failed"], [{ pid: 7, exitCode: 4 }, "started", "running"], [{ pid: 7, exitCode: 0 }, "started", "exited"], [{ problem: "нет node" }, "failed"],
    [{ pid: 7 }, "unknown"], [{ ended: true }, "unknown"], [{}, "unknown"], [{ pid: 8 }, "started"],
  ];
  for (const [state, expected, detail] of cases) {
    const s = stage("liver", { held: () => state });
    try {
      // Файл состояния написал процесс 8; для остальных он — от прежнего держателя.
      const dir = holderDir("claude", "dev-1", s.options.env);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "holder.json"), JSON.stringify({ pid: 8 }));
      const answer = await launchAgents([claude], s.options);
      assert.deepEqual(results(answer), [`liver:${expected}`], JSON.stringify(state));
      assert.equal(answer.agents[0].detail, detail);
      assert.equal(answer.agents[0].pid, expected === "started" && !detail ? 8 : undefined);
      assert.deepEqual(s.events, ["veto", "holder", "stop"]);
    } finally { s.done(); }
  }
  assert.deepEqual([0, 1, 2, 3, 4, 5].filter(holderNotStarted), [1, 2, 3, 5]);
});

test("срок ответа держателя — с появления процесса; разом — не больше трёх на вызов", async () => {
  const s = stage("liver");
  try {
    let state;
    const slow = launchAgents([claude], { ...s.options, startMs: 60_000, waitMs: 60, apart: () => (state = { pid: null, exitCode: null, stop() {} }) });
    await sleep(300); // PowerShell ещё стартует: срок ответа уже прошёл бы
    state.pid = 8;
    const dir = holderDir("claude", "dev-1", s.options.env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "holder.json"), JSON.stringify({ pid: 8 }));
    assert.deepEqual(results(await slow), ["liver:started"]);
    let active = 0;
    let most = 0;
    const apart = (_program, line) => {
      most = Math.max(most, ++active);
      const started = { pid: null, exitCode: null, stop: () => { active--; } };
      setTimeout(() => { started.pid = 7; if (line.includes("--kind")) started.exitCode = 4; }, 20);
      return started;
    };
    const many = [1, 2, 3, 4].flatMap((n) => [{ ...claude, agent: `a-${n}` }, { ...secretary, agent: `C:\\s${n}` }]);
    const answer = await launchAgents(many, { ...s.options, startMs: 60_000, apart });
    assert.deepEqual(answer.agents.map((a) => a.result), many.map(() => "started"));
    assert.equal(most, 3);
  } finally { s.done(); }
});

test("отмена, неизвестный вид, нет лаунчера; секретарю вето не нужно", async () => {
  for (const mode of ["liver", "terminal"]) {
    const s = stage(mode);
    try {
      const answer = await launchAgents([claude, secretary], { ...s.options, signal: AbortSignal.abort() });
      assert.deepEqual(answer.agents.map((a) => a.result), ["cancelled", "cancelled"]);
      assert.deepEqual(s.events, [], "ничего не запущено, вето не тронуто");
    } finally { s.done(); }
  }
  const s = stage("liver");
  try {
    const answer = await launchAgents([{ kind: "toString", agent: "a", title: "" }, secretary], s.options);
    assert.deepEqual(answer.agents.map((a) => a.result), ["failed", "started"]);
    assert.equal(answer.veto, null);
    const missing = await launchAgents([claude], { ...s.options, exists: () => false });
    assert.match(missing.agents[0].problem, /launch\.ps1/);
    // Остановили, пока ждали держателя: он мог запуститься — «не знаю».
    const abort = new AbortController();
    const waiting = launchAgents([claude, codex, { ...claude, agent: "c" }, { ...claude, agent: "d" }], { ...s.options, waitMs: 60_000, signal: abort.signal, apart: () => ({ pid: 7, exitCode: null, stop() {} }) });
    setTimeout(() => abort.abort(), 20);
    assert.deepEqual((await waiting).agents.map((a) => a.result), ["unknown", "unknown", "unknown", "cancelled"], "очередь дальше не идёт");
  } finally { s.done(); }
});

test("startApart: ответ PowerShell читается по строкам, пришедшим кусками", async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), pid: 1, kill() {} });
  const state = startApart("p", "a", { env: {}, spawnImpl: () => child });
  for (const chunk of ["pi", "d 12", "\r\nexit 3\r", "\n"]) child.stdout.write(chunk);
  await until(() => state.exitCode !== null, 5000, "строки");
  assert.deepEqual([state.pid, state.exitCode, state.problem, state.ended], [12, 3, null, false]);
  const failed = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill() {} });
  const refused = startApart("p", "a", { env: {}, spawnImpl: () => failed });
  failed.emit("error", new Error("ENOENT"));
  assert.deepEqual([refused.problem, refused.ended], ["ENOENT", true]);
});

// --- настоящие процессы --------------------------------------------------------------------

/** Папка с лаунчерами-заглушками вместо копии Liver; живых заглушек снимает close(). */
function stubs() {
  const dir = mkdtempSync(join(tmpdir(), "liver; launch 'х’ "));
  const root = join(dir, "app");
  const report = (name) => join(dir, `${name}.json`);
  const put = (path, text) => { const file = join(root, ...path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  // Папка — от самого скрипта: вкладке уже открытого Terminal окружение службы может не достаться.
  // Вкладка закрывается, только когда программа вышла сама с кодом 0, — заглушка ждёт файла stop.
  const ps = (flag, name) => `\uFEFFparam([string]$${flag}, [switch]$Background)
$dir = [IO.Path]::GetFullPath("$PSScriptRoot\\..\\..\\..")
$report = "$dir\\${name}"
[IO.File]::WriteAllText("$report.tmp", (ConvertTo-Json -Compress @{ pid = $PID; agent = $${flag}; background = [bool]$Background; claude = [string]$env:CLAUDECODE; other = [string]$env:TELEGRAM_BOT_TOKEN }), (New-Object Text.UTF8Encoding $false))
[IO.File]::Move("$report.tmp", "$report.json")
$until = (Get-Date).AddSeconds(150)
while (-not [IO.File]::Exists("$dir\\stop") -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
exit 0
`;
  put(["agents", "claude", "launch.ps1"], ps("AgentId", "window-$AgentId"));
  put(["agents", "codex", "launch-telegram-agent.ps1"], ps("AgentDir", "legacy-$([IO.Path]::GetFileName($AgentDir)[0])"));
  put(["agents", "secretary", "launch.ps1"], ps("AgentDir", "secretary"));
  put(["console-host", "start.mjs"], `import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const agent = process.argv[process.argv.indexOf("--agent") + 1];
const [word, code] = agent.split("-");
if (word === "exit") process.exit(Number(code));
const write = (file, value) => { writeFileSync(file + ".tmp", JSON.stringify(value)); renameSync(file + ".tmp", file); };
write(join(process.env.STUB_DIR, word + ".json"), { pid: process.pid, args: process.argv.slice(2), claude: process.env.CLAUDECODE ?? "" });
if (word === "live") { const dir = join(process.env.AGENT_CONSOLE_HOME, "runtime", "consoles", "claude-" + agent); mkdirSync(dir, { recursive: true }); write(join(dir, "holder.json"), { pid: process.pid }); }
setTimeout(() => {}, 120_000);
`);
  const home = join(dir, "panel");
  mkdirSync(home);
  writeFileSync(join(home, "settings.json"), JSON.stringify({ consoles: "liver" }));
  const read = (name) => JSON.parse(readFileSync(report(name), "utf8"));
  return {
    dir, root, home, report, read,
    env: { ...process.env, AGENT_CONSOLE_HOME: home, STUB_DIR: dir, USERPROFILE: dir, CLAUDECODE: "1", TELEGRAM_BOT_TOKEN: "чужой" },
    async close() {
      writeFileSync(join(dir, "stop"), "");
      for (const name of readdirSync(dir).filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -5))) {
        const { pid } = read(name);
        const deadline = Date.now() + (name === "live" || name === "silent" ? 0 : 20_000);
        while (pidAlive(pid) && Date.now() < deadline) await sleep(100);
        if (pidAlive(pid)) process.kill(pid);
        await until(() => !pidAlive(pid), 10_000, `выход заглушки ${name}`);
      }
      removeTestDir(dir);
    },
  };
}

test("Windows: коды выхода настоящего держателя и молчащий держатель", { skip: windowsOnly, timeout: 170_000 }, async () => {
  const s = stubs();
  try {
    const codes = [2, 3, 4, 5, 1, 0];
    const { agents } = await launchOnWindows(codes.map((code) => ({ kind: "claude", agent: `exit-${code}`, title: "a" })), { env: s.env, root: s.root });
    assert.deepEqual(agents.map((a) => a.detail ?? a.result), ["failed", "failed", "running", "failed", "failed", "exited"], JSON.stringify(agents));
    const silent = await launchOnWindows([{ kind: "claude", agent: "silent-1", title: "a" }], { env: s.env, root: s.root, waitMs: 1000 });
    assert.deepEqual(results(silent), ["liver:unknown"]);
    await until(() => existsSync(s.report("silent")), 30_000, "молчащий держатель");
    const none = await launchOnWindows([{ kind: "claude", agent: "exit-0", title: "a" }], { env: s.env, root: s.root, node: { program: join(s.dir, "нет.exe"), electron: false } });
    assert.deepEqual(results(none), ["liver:failed"], "нет программы — точно не запущен");
  } finally { await s.close(); }
});

/** Запустить агентов из отдельной «службы» и убить её; ответ launchAgents. ready — чего ждать до убийства. */
async function launchAndKillService(s, agents, ready) {
  const url = pathToFileURL(join(repo, "console-core", "platform", "agent-launch.mjs")).href;
  const service = spawn(process.execPath, ["--input-type=module", "-e", `const { launchAgents } = await import(${JSON.stringify(url)});
console.log(JSON.stringify(await launchAgents(${JSON.stringify(agents)}, { root: ${JSON.stringify(s.root)}, waitMs: 60000 })));
setInterval(() => {}, 1000);`], { env: s.env, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  const gone = new Promise((done) => service.once("exit", done));
  try {
    const answer = await new Promise((done, fail) => {
      let text = "";
      service.stdout.on("data", (chunk) => { text += chunk; if (text.includes("\n")) done(JSON.parse(text)); });
      service.once("exit", () => fail(new Error(`служба вышла: ${text}`)));
    });
    await until(ready, 60_000, `лаунчеры после ${JSON.stringify(answer)}`);
    return answer;
  } finally {
    service.kill();
    await gone;
    await sleep(1500);
  }
}

test("Windows: держатель и секретарь переживают убитую службу, данные доходят ровно", { skip: windowsOnly, timeout: 170_000 }, async () => {
  const s = stubs();
  try {
    const title = "Код & «сборка» ’$(1)’ \"x\"; 100% \\";
    const agents = [{ kind: "claude", agent: "live-1", title }, { kind: "secretary", agent: `${s.dir}\\` }];
    const answer = await launchAndKillService(s, agents, () => existsSync(s.report("live")) && existsSync(s.report("secretary")));
    assert.deepEqual(results(answer), ["liver:started", "hidden:started"], JSON.stringify(answer));
    const [holder, hidden] = [s.read("live"), s.read("secretary")];
    assert.deepEqual([holder.pid, hidden.pid], answer.agents.map((a) => a.pid));
    assert.ok(pidAlive(holder.pid) && pidAlive(hidden.pid), "живы без службы");
    assert.deepEqual(holder.args, ["--kind", "claude", "--agent", "live-1", "--title", title]);
    assert.deepEqual([hidden.agent, hidden.background], [`${s.dir}\\`, true]);
    assert.deepEqual([holder.claude, hidden.claude], ["", ""], "переменные сессии Claude вычищены");
    assert.equal(hidden.other, "", "и токен другого агента");
  } finally { await s.close(); }
});

test("Windows Terminal: вкладки открылись и с «;» в заголовке и пути, «%ИМЯ%» — в своём окне, служба убита — живы", { skip: windowsOnly || (process.env.GITHUB_ACTIONS !== "true" && "только на GitHub: открывает окно"), timeout: 170_000 }, async (t) => {
  if (!findTerminal(process.env)) { t.skip("на этой машине нет Windows Terminal"); return; }
  const s = stubs();
  try {
    writeFileSync(join(s.home, "settings.json"), "{}");
    const agents = [{ kind: "claude", agent: "tab-1", title: `Код; сборка;${s.dir}\\нет.exe;y` }, { kind: "claude", agent: "tab-2", title: "Второй" }];
    const percent = (n) => ({ kind: "codex-legacy", agent: `${s.dir}\\${n}-%USERNAME%`, title: "%USERNAME%" });
    const answer = await launchAndKillService(s, [...agents, percent(1)], () => existsSync(s.report("legacy-1")) && agents.every(({ agent }) => existsSync(s.report(`window-${agent}`))));
    assert.deepEqual(results(answer), ["terminal:started", "terminal:started", "window:started"], JSON.stringify(answer));
    assert.equal(s.read("legacy-1").agent, percent(1).agent, "каталог дошёл знак в знак");
    // Нужен ли обход: что сделал бы с таким каталогом сам Terminal этой машины — в журнал, не в исход.
    const wt = findTerminal(process.env);
    spawn(wt, [terminalLine([percent(2)], s.root)], { windowsVerbatimArguments: true, argv0: `"${wt}"`, env: s.env, stdio: "ignore", windowsHide: true });
    await until(() => existsSync(s.report("legacy-2")), 40_000, "вкладка").then(
      () => t.diagnostic(`Terminal раскрыл «%ИМЯ%»: ${s.read("legacy-2").agent !== percent(2).agent}`), (error) => t.diagnostic(error.message));
    for (const { agent } of agents) {
      const tab = s.read(`window-${agent}`);
      assert.deepEqual([tab.agent, tab.claude], [agent, ""]);
      assert.ok(pidAlive(tab.pid), "вкладка жива без службы");
    }
  } finally { await s.close(); } // заглушки выходят сами — закрываются только их вкладки
});

test("Windows: без Windows Terminal агент — в своём окне", { skip: windowOnly, timeout: 120_000 }, async () => {
  const s = stubs();
  try {
    writeFileSync(join(s.home, "settings.json"), "{}");
    const answer = await launchOnWindows([{ kind: "claude", agent: "dev-1", title: "Окно & \"проверка\" %PATH%" }], { env: s.env, root: s.root, terminal: () => null });
    assert.deepEqual(results(answer), ["window:started"], JSON.stringify(answer));
    await until(() => existsSync(s.report("window-dev-1")), 60_000, "лаунчер в своём окне");
    const got = s.read("window-dev-1");
    assert.deepEqual([got.agent, got.claude], ["dev-1", ""]);
  } finally { await s.close(); }
});

test("Linux и macOS: тот же вызов — лаунчер своей группой, вывод в журналах, отмена", { skip: posixOnly, timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-launch-"));
  let pid = null;
  try {
    const script = join(dir, "launch.mjs");
    writeFileSync(script, 'console.log(process.argv[2], process.env.MARK); console.error("ошибка"); setTimeout(() => {}, 60_000);');
    const agent = { script, agent: "dev-1", stateDir: join(dir, "state"), errorLog: "launch.log", extraEnv: { MARK: "m" } };
    const cancelled = await launchAgents([agent], { signal: AbortSignal.abort() });
    assert.equal(cancelled.agents[0].result, "cancelled");
    assert.equal(existsSync(agent.stateDir), false);
    const answer = await launchAgents([agent]);
    assert.deepEqual([results(answer), answer.veto], [["hidden:started"], null]);
    pid = answer.agents[0].pid;
    const log = (name) => { try { return readFileSync(join(agent.stateDir, name), "utf8"); } catch { return ""; /* ещё не создан */ } };
    await until(() => log("bridge.log") && log("launch.log"), 20_000, "журналы");
    assert.deepEqual([log("bridge.log"), log("launch.log")], ["dev-1 m\n", "ошибка\n"]);
    process.kill(-pid, "SIGKILL"); // своя группа есть — иначе ESRCH
    pid = null;
    // Агент ещё пишет в журнал, а он вырос: копия в .1, сам обрезан; часть прежних версий (.old) убирает запуск.
    const big = "x".repeat(LOG_MAX_BYTES + 1);
    writeFileSync(join(agent.stateDir, "bridge.log"), big);
    writeFileSync(join(agent.stateDir, "bridge.log.old"), "старое");
    const second = await launchAgents([agent]);
    pid = second.agents[0].pid;
    await until(() => log("bridge.log"), 20_000, "журнал второго запуска");
    assert.deepEqual([log("bridge.log"), log("bridge.log.1") === big, existsSync(join(agent.stateDir, "bridge.log.old"))], ["dev-1 m\n", true, false]);
    process.kill(-pid, "SIGKILL");
    pid = null;
    writeFileSync(join(dir, "file"), "");
    const failed = await launchAgents([{ ...agent, stateDir: join(dir, "file") }]);
    assert.equal(failed.agents[0].result, "failed");
    assert.ok(failed.agents[0].problem);
  } finally {
    if (pid) process.kill(-pid, "SIGKILL");
    removeTestDir(dir);
  }
});
