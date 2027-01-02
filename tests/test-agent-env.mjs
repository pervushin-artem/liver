// Чужие переменные окружения (docs/БЕЗОПАСНОСТЬ.md): список console-core/agent-env.json один на Node и
// PowerShell. На Windows обе стороны исполняются на одном наборе имён, а процесс поднимает настоящий
// Start-ScrubbedProcess; лаунчер на Node убирает чужое сам — на всех системах.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { agentEnv, dropForeignEnv, scrubbedEnv } from "../console-core/platform/agent-env.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(repo, path), "utf8");
const rules = JSON.parse(read("console-core/agent-env.json"));
const windowsOnly = process.platform !== "win32" && "PowerShell супервизора — только на Windows";

// Что лаунчерам нужно от запустившего их: остаётся.
const NEEDED = ["CODEX_HOME", "AGENT_CONSOLE_HOME", "AGENT_CONSOLE_CLAUDE_CHANNELS", "AGENT_CONSOLE_CODEX_CHANNELS", "AGENT_CONSOLE_SECRETARY_HOME",
  "AGENT_CONSOLE_PYTHON", "AGENT_CONSOLE_LANG", "HTTPS_PROXY", "no_proxy", "CODEX_TELEGRAM_PYTHON", "CODEX_AGENT_TIMEZONE"];
// Каждый образец списка именем, строчными и — для начала имени — с продолжением; и похожие имена не из списка.
const samples = [...new Set([
  ...["agent", "starter", "session"].flatMap((group) => rules[group]).flatMap((p) => (p.endsWith("*") ? [`${p.slice(0, -1)}X1`, `${p.slice(0, -1)}y`.toLowerCase()] : [p, `${p}_X`])),
  "TELEGRAM_BOT_TOKEN", "MY_TELEGRAM_BOT_TOKEN", "codex_telegram_python", ...NEEDED,
].map((name) => [name.toUpperCase(), name]).filter(([upper], i, all) => all.findIndex(([other]) => other === upper) === i).map(([, name]) => name))];
const sampleEnv = Object.fromEntries(samples.map((name) => [name, "чужое"]));
const dropped = (() => { const env = { ...sampleEnv }; dropForeignEnv(env); return env; })();

test("список: имена заглавными, «*» только в конце, нужное лаунчерам остаётся", () => {
  for (const group of ["agent", "starter", "session", "keep"]) {
    assert.ok(rules[group].length, group);
    for (const pattern of rules[group]) assert.match(pattern, group === "keep" ? /^[A-Z][A-Z_]+$/ : /^[A-Z][A-Z_]+\*?$/);
  }
  const clean = scrubbedEnv(agentEnv(sampleEnv));
  for (const name of NEEDED) assert.ok(Object.keys(clean).some((left) => left.toUpperCase() === name.toUpperCase()), name);
  for (const name of ["TELEGRAM_BOT_TOKEN", "LIVER_AGENT_ID", "AGENT_CONSOLE_HOSTED", "AGENT_CONSOLE_ENGINE", "AGENT_CONSOLE_CHAT_KEY", "MCP_TIMEOUT"]) {
    assert.ok(name in sampleEnv && !(name in clean), name);
  }
  assert.ok("MY_TELEGRAM_BOT_TOKEN" in clean, "совпадает начало имени, а не середина");
  assert.ok("LIVER_AGENT_ID" in dropped && "AGENT_CONSOLE_HOSTED" in dropped, "данное запустившим лаунчер сам не убирает");
  assert.ok(!("TELEGRAM_BOT_TOKEN" in dropped));
});

test("лаунчер на Node, поднятый из сессии другого агента: чужого нет, метка своя", () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-agent-env-"));
  try {
    const script = join(dir, "launcher.mjs");
    writeFileSync(script, `import { runLauncher } from ${JSON.stringify(new URL("../console-core/launcher.mjs", import.meta.url).href)};
await runLauncher(import.meta.url, "id агента", async () => { console.log(JSON.stringify(process.env)); }, (id) => ({ kind: id === "s" ? "secretary" : "agent", id }));`);
    const run = (id) => JSON.parse(execFileSync(process.execPath, [script, id], { encoding: "utf8", windowsHide: true, env: { ...process.env, ...sampleEnv, LIVER_AGENT_ID: "other" } }));
    const env = run("mail");
    const seen = new Set(Object.keys(env).map((name) => name.toUpperCase()));
    for (const name of samples) assert.equal(seen.has(name.toUpperCase()), name in dropped, name);
    assert.equal(env.LIVER_AGENT_ID, "mail");
    assert.equal(run("s").LIVER_AGENT_ID, "secretary:s");
    assert.equal(run("не латиница").LIVER_AGENT_ID, undefined, "негодное имя — без метки, а не с чужой");
  } finally { removeTestDir(dir); }
});

test("каждый лаунчер убирает чужое, а у супервизора один путь запуска процесса", () => {
  for (const kind of readdirSync(join(repo, "agents"))) {
    for (const file of readdirSync(join(repo, "agents", kind)).filter((name) => /^launch.*\.ps1$/.test(name))) {
      assert.match(read(`agents/${kind}/${file}`), /^Clear-ForeignAgentEnv\b/m, `${kind}/${file}`);
    }
  }
  for (const name of readdirSync(join(repo, "console-core")).filter((file) => /^launch-.*\.mjs$/.test(file) && file !== "launch-plan.mjs")) {
    assert.match(read(`console-core/${name}`), /^await runLauncher\(.*=> \(\{ kind: /m, name);
  }
  const supervisor = read("panel/supervisor-launch.ps1");
  assert.equal(supervisor.match(/\[Diagnostics\.Process\]::Start|Start-Process\b/g).length, 1, "мимо Start-ScrubbedProcess агент получил бы чужое окружение");
  assert.doesNotMatch(read("agents/codex/launch-telegram-agent.ps1"), /ConvertTo-SecureString \$env:/, "токен из окружения в файл агента не пишется");
});

test("PowerShell убирает ровно то же, что Node: панель из сессии другого агента", { skip: windowsOnly, timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-agent-env-"));
  try {
    const q = (path) => path.replace(/'/g, "''");
    writeFileSync(join(dir, "names.mjs"), 'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], JSON.stringify(Object.keys(process.env)));\n');
    writeFileSync(join(dir, "run.ps1"), `\uFEFF$ErrorActionPreference = 'Stop'
. '${q(join(repo, "panel", "agent-env.ps1"))}'
. '${q(join(repo, "panel", "node-call.ps1"))}'
. '${q(join(repo, "panel", "supervisor-launch.ps1"))}'
# Супервизор: лаунчер-заглушка — настоящим Start-ScrubbedProcess.
$line = (@('${q(join(dir, "names.mjs"))}', '${q(join(dir, "supervisor.json"))}') | ForEach-Object { ConvertTo-CommandLineArgument $_ }) -join ' '
$process = Start-ScrubbedProcess '${q(process.execPath)}' $line -NoWindow
if (-not $process.WaitForExit(60000)) { $process.Kill(); throw 'заглушка не вышла' }
# Лаунчер сам: его дети.
Clear-ForeignAgentEnv
& '${q(process.execPath)}' '${q(join(dir, "names.mjs"))}' '${q(join(dir, "launcher.json"))}'
`, "utf8");
    execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(dir, "run.ps1")],
      { env: { ...windowsPowerShellEnv(process.env), ...sampleEnv }, windowsHide: true, timeout: 90_000 });
    const left = (file) => { const seen = new Set(JSON.parse(readFileSync(join(dir, file), "utf8")).map((name) => name.toUpperCase())); return samples.filter((name) => seen.has(name.toUpperCase())); };
    assert.deepEqual(left("supervisor.json"), Object.keys(scrubbedEnv(agentEnv(sampleEnv))));
    assert.deepEqual(left("launcher.json"), Object.keys(dropped));
  } finally { removeTestDir(dir); }
});
