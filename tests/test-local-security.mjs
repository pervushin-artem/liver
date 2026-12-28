// Защита от агента на слабой модели (движок local, trust "weak"):
// - команды владельца (guard-cli, model-cli, сервер моделей, правка реестра без кода) ему
//   отказывают по движку сессии (console-core/caller.mjs), агентам Codex и Claude — нет;
// - лаунчеры ставят сессии движок (AGENT_CONSOLE_ENGINE), мост пропускает его командам;
// - план изоляции: на Linux и macOS каталог консоли (с model-server и security) и токены Claude
//   закрыты на чтение, на Windows запрета чтения в профиле нет (песочница его не исполняет);
// - Windows, настоящая песочница Codex без elevated: запрет чтения ACL на её SID чтение НЕ
//   закрывает (маркер ограничен только на запись), а канал управления сервера моделей — труба,
//   и к ней из песочницы не подключиться, даже прочитав control.key.
import "./fixtures/clean-agent-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ENGINE_ENV, refuseWeakCaller, weakCaller } from "../console-core/caller.mjs";
import { normalizeConfig } from "../console-core/config.mjs";
import { ENGINE_TABLE } from "../console-core/engines.mjs";
import { translator } from "../console-core/i18n.mjs";
import { codexIsolationPlan } from "../console-core/isolation.mjs";
import { codexBridgeEnv } from "../console-core/launch-codex.mjs";
import { sharedEnv } from "../console-core/launch-claude-shared.mjs";
import { editsWithoutCode } from "../console-core/registry-edit.mjs";
import { beginEnrollment, confirmEnrollment, setReach } from "../console-core/guard.mjs";
import { base32Decode, totp } from "../console-core/totp.mjs";
import { stateDirOf } from "../console-core/paths.mjs";
import { configFile, controlEndpoint, readModelServer, stopModelServer, tokenFile } from "../console-core/model-server/index.mjs";
import { runDaemon } from "../console-core/model-server/daemon.mjs";
import { commandEnvArgs } from "../codex-bridge/child-env.mjs";
import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const GUARD_CLI = join(ROOT, "console-core", "guard-cli.mjs");
const MODEL_CLI = join(ROOT, "console-core", "model-cli.mjs");
const FAKE = join(ROOT, "tests", "fixtures", "fake-llama.mjs");
const GiB = 1024 ** 3;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const refusalTexts = (params) => ["ru", "en"].map((lang) => translator(lang)("cli.caller.weak_refused", params));

function world(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "local-sec-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = (...parts) => join(root, ...parts);
  const env = {
    AGENT_CONSOLE_HOME: at("data", "panel"), AGENT_CONSOLE_CLAUDE_CHANNELS: at("data", "agents", "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: at("data", "agents", "codex"), AGENT_CONSOLE_SECRETARY_HOME: at("data", "secretary"),
    CODEX_HOME: at("codex-home"), USERPROFILE: root, HOME: root,
  };
  for (const dir of [env.AGENT_CONSOLE_HOME, env.AGENT_CONSOLE_CLAUDE_CHANNELS, env.AGENT_CONSOLE_CODEX_CHANNELS, env.CODEX_HOME, at("work", "a"), at("work", "b")]) mkdirSync(dir, { recursive: true });
  const registry = {
    version: 1,
    projects: [{ id: "a", name: "A", workDir: at("work", "a") }, { id: "b", name: "B", workDir: at("work", "b") }],
    agents: [
      { id: "helper", engine: "local", project: "a", defaultModel: "tiny-q4" },
      { id: "coder", engine: "codex", project: "a" },
      { id: "writer", engine: "claude", project: "b" },
    ],
  };
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify(registry));
  return { root, at, env, config: normalizeConfig(registry) };
}

function cli(script, w, extra, ...args) {
  const env = { ...process.env, ...w.env, ...extra };
  const out = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8", input: "", timeout: 60_000, windowsHide: true });
  return { status: out.status, text: `${out.stdout}${out.stderr}` };
}

// --- 1. кто вызывает ------------------------------------------------------------------------

test("weakCaller: слабый — по движку сессии или по агенту реестра; Codex, Claude и владелец — нет", (t) => {
  const w = world(t);
  assert.equal(ENGINE_TABLE.local.trust, "weak");
  const env = (extra) => ({ ...w.env, ...extra });
  assert.deepEqual(weakCaller(env({ [ENGINE_ENV]: "local" })), { id: "", engine: "local" }, "движок сессии слабый — и без id");
  assert.deepEqual(weakCaller(env({ AGENT_CONSOLE_AGENT_ID: "helper" })), { id: "helper", engine: "local" }, "id слабого агента — и без движка");
  assert.deepEqual(weakCaller(env({ AGENT_CONSOLE_AGENT_ID: "helper", [ENGINE_ENV]: "codex" })), { id: "helper", engine: "local" }, "подменить одну переменную мало");
  assert.deepEqual(weakCaller(env({ AGENT_CONSOLE_AGENT_ID: "coder", [ENGINE_ENV]: "local" }))?.engine, "local");
  for (const extra of [{}, { AGENT_CONSOLE_AGENT_ID: "coder", [ENGINE_ENV]: "codex" }, { AGENT_CONSOLE_AGENT_ID: "writer", [ENGINE_ENV]: "claude" }, { AGENT_CONSOLE_AGENT_ID: "nobody" }, { [ENGINE_ENV]: "future-engine" }]) {
    assert.equal(weakCaller(env(extra)), null, JSON.stringify(extra));
  }
  assert.equal(weakCaller({ AGENT_CONSOLE_AGENT_ID: "helper" }, { config: null }), null, "реестр не прочитался — решает переменная движка");
  assert.throws(() => refuseWeakCaller("guard-cli grant", env({ [ENGINE_ENV]: "local" })), (e) => e.key === "cli.caller.weak_refused" && e.params.command === "guard-cli grant");
  for (const lang of ["ru", "en"]) {
    for (const key of ["cli.caller.weak_refused", "cli.caller.agent_refused"]) assert.notEqual(translator(lang)(key, { command: "x", agent: "y", engine: "z" }), key);
  }
});

test("guard-cli: слабому агенту — отказ на всё, что меняет (grant, approve, reach, registry, revert, enroll, verify, enforce), показ — можно", (t) => {
  const w = world(t);
  const weakEnv = { AGENT_CONSOLE_AGENT_ID: "helper", [ENGINE_ENV]: "local" };
  const refusals = [
    ["grant", "coder", "--user", "42", "--code", "000000"],
    ["approve", "coder", "--code", "000000"],
    ["reach", "helper", "computer", "--code", "000000"],
    ["registry", "agent", "coder", "--name", "x", "--code", "000000"],
    ["registry", "project", "a", "--isolated", "off", "--code", "000000"],
    ["revert", "coder"],
    ["snapshot", "--code", "000000"],
    ["enroll", "--confirm", "000000"],
    ["verify", "--code", "000000"],
    ["enforce", "--kind", "codex-registry", "--id", "coder"],
  ];
  for (const args of refusals) {
    const { status, text } = cli(GUARD_CLI, w, weakEnv, ...args);
    assert.notEqual(status, 0, `${args[0]}: отказ кодом выхода`);
    const command = `guard-cli ${args[0]}`;
    assert.ok(refusalTexts({ command, agent: "helper", engine: "local" }).some((line) => text.includes(line)), `${args[0]}: отказ слабому — текстом ключа\n${text}`);
  }
  // Только по id (переменную движка сняли) — всё равно отказ: агент найден в реестре.
  const byId = cli(GUARD_CLI, w, { AGENT_CONSOLE_AGENT_ID: "helper" }, "grant", "coder", "--user", "42", "--code", "000000");
  assert.ok(refusalTexts({ command: "guard-cli grant", agent: "helper", engine: "local" }).some((line) => byId.text.includes(line)), byId.text);
  // Показ слабому можно.
  for (const args of [["status"], ["registry", "show"], ["help"]]) {
    const { status, text } = cli(GUARD_CLI, w, weakEnv, ...args);
    assert.equal(status, 0, `${args.join(" ")}\n${text}`);
    for (const line of refusalTexts({ command: `guard-cli ${args[0]}`, agent: "helper", engine: "local" })) assert.ok(!text.includes(line), text);
  }
});

test("guard-cli: агентам Codex и Claude и владельцу — прежнее поведение (неверный код — отказ кодом, не по движку)", (t) => {
  const w = world(t);
  for (const extra of [{ AGENT_CONSOLE_AGENT_ID: "coder", [ENGINE_ENV]: "codex" }, { AGENT_CONSOLE_AGENT_ID: "writer", [ENGINE_ENV]: "claude" }, {}]) {
    const { status, text } = cli(GUARD_CLI, w, extra, "grant", "coder", "--user", "42", "--code", "000000");
    assert.notEqual(status, 0, "2FA не включена — изменение не проходит");
    for (const line of refusalTexts({ command: "guard-cli grant", agent: extra.AGENT_CONSOLE_AGENT_ID ?? "—", engine: extra[ENGINE_ENV] ?? "" })) assert.ok(!text.includes(line), `${JSON.stringify(extra)}: не отказ по движку\n${text}`);
    assert.equal(cli(GUARD_CLI, w, extra, "status").status, 0);
  }
});

test("model-cli и сервер моделей: отказ слабому; сервер моделей — любому агенту, по id или по движку", async (t) => {
  const w = world(t);
  const model = cli(MODEL_CLI, w, { [ENGINE_ENV]: "local" }, "set", "coder", "gpt-x");
  assert.notEqual(model.status, 0);
  assert.ok(refusalTexts({ command: "model-cli set", agent: "—", engine: "local" }).some((line) => model.text.includes(line)), model.text);
  const { runCli } = await import("../console-core/model-server/cli.mjs");
  for (const extra of [{ [ENGINE_ENV]: "local" }, { [ENGINE_ENV]: "codex" }, { AGENT_CONSOLE_AGENT_ID: "coder" }]) {
    const lines = [];
    assert.equal(await runCli(["issue-key", "--agent", "coder"], { ...w.env, ...extra }, { out: (x) => lines.push(x), err: (x) => lines.push(x) }), 1, JSON.stringify(extra));
    assert.ok(lines.join("").includes(translator("ru")("cli.caller.agent_refused", { command: "model-server issue-key" })), lines.join(""));
  }
});

test("правка реестра без кода («весь компьютер»): слабому агенту — нет, даже с уровнем и из своего процесса", (t) => {
  const w = world(t);
  const t0 = 1_900_000_000_000;
  const { secret } = beginEnrollment(w.env, { ownerUserId: "1001", now: t0 });
  const key = base32Decode(secret);
  confirmEnrollment(w.env, totp(key, t0 / 1000), t0);
  setReach(["helper", "coder"], "computer", totp(key, (t0 + 30_000) / 1000), { env: w.env, now: t0 + 30_000 });
  const fleet = { running: true, agents: [{ key: "local:helper", state: "working", pid: 500 }, { key: "codex:coder", state: "working", pid: 600 }] };
  assert.equal(editsWithoutCode({ env: { ...w.env, AGENT_CONSOLE_AGENT_ID: "coder", [ENGINE_ENV]: "codex" }, ancestors: [900, 600], fleet }), true, "агент Codex — как прежде");
  assert.equal(editsWithoutCode({ env: { ...w.env, AGENT_CONSOLE_AGENT_ID: "helper", [ENGINE_ENV]: "local" }, ancestors: [900, 500], fleet }), false, "слабому — только кодом");
  assert.equal(editsWithoutCode({ env: { ...w.env, AGENT_CONSOLE_AGENT_ID: "helper" }, ancestors: [900, 500], fleet }), false, "и без переменной движка");
});

// --- 2. метка движка в окружении -------------------------------------------------------------

test("лаунчеры ставят сессии движок, мост пропускает его командам (и только имя, не ключи)", (t) => {
  const w = world(t);
  const names = JSON.parse(commandEnvArgs().find((arg) => arg.startsWith("shell_environment_policy.include_only=")).split("=").slice(1).join("="));
  assert.ok(names.includes(ENGINE_ENV) && names.includes("AGENT_CONSOLE_AGENT_ID"));
  for (const id of ["helper", "coder"]) {
    const agent = w.config.agents.find((a) => a.id === id);
    const project = w.config.projects.find((p) => p.id === agent.project);
    const env = codexBridgeEnv({ agent, project, promptFile: "", plan: { permissionsJson: "", writableRootsJson: "" }, agentDir: stateDirOf(agent, w.env) }, { users: ["1001"], accessStatic: false, env: w.env });
    assert.equal(env[ENGINE_ENV], agent.engine, id);
  }
  const writer = w.config.agents.find((a) => a.id === "writer");
  const claude = sharedEnv({ agent: writer, project: w.config.projects[1], stateDir: w.at("state") }, { access: null, env: { ...w.env, [ENGINE_ENV]: "local" } });
  assert.equal(claude[ENGINE_ENV], "claude", "лаунчер Claude, поднятый из сессии слабого агента, не наследует его движок");
  const ps = readFileSync(join(ROOT, "agents", "codex", "launch.ps1"), "utf8");
  assert.match(ps, /AGENT_CONSOLE_ENGINE\s*=\s*\[string\]\(Get-EngineInfo \$agent\.Engine\)\.id/, "лаунчер Codex на PowerShell — тоже");
  assert.match(readFileSync(join(ROOT, "agents", "claude", "launch.ps1"), "utf8"), /\$env:AGENT_CONSOLE_ENGINE = /);
});

// --- 3. план изоляции -----------------------------------------------------------------------

test("изоляция агента на локальной модели: Linux и macOS — каталог консоли (model-server, security) и токены Claude закрыты на чтение", (t) => {
  const w = world(t);
  mkdirSync(join(w.env.AGENT_CONSOLE_CLAUDE_CHANNELS, "writer"), { recursive: true });
  const linux = codexIsolationPlan(w.config, "helper", { env: w.env, platform: "linux" });
  const none = linux.profile.filesystem.filter(([, mode]) => mode === "none").map(([path]) => path);
  const closed = (path) => none.some((dir) => path === dir || path.startsWith(`${dir}\\`) || path.startsWith(`${dir}/`));
  for (const path of [join(w.env.AGENT_CONSOLE_HOME, "model-server", "control.key"), join(w.env.AGENT_CONSOLE_HOME, "security"), join(w.env.AGENT_CONSOLE_HOME, "config.json")]) {
    assert.ok(closed(path), `закрыто на чтение: ${path}\n${none.join("\n")}`);
  }
  assert.ok(closed(join(stateDirOf(w.config.agents.find((a) => a.id === "writer"), w.env), ".env")), "токен бота Claude");
  assert.ok(closed(join(w.root, ".claude", ".credentials.json")), "вход Claude Code");
  // Windows: в профиле запрета чтения нет (иначе Codex команды не запускает), честное предупреждение.
  const win = codexIsolationPlan(w.config, "helper", { env: w.env, platform: "win32" });
  assert.ok(!win.profile.filesystem.some(([, mode]) => mode === "none"));
  assert.deepEqual([...win.problemKeys, ...win.warningKeys], ["isolation.problem.unelevated_reads"]);
});

// --- 4. Windows: настоящая песочница без elevated --------------------------------------------

const codex = (() => { try { return bundledCodexPath(); } catch { return ""; } })();
const liveSkip = process.platform !== "win32" ? "только Windows" : !codex || !existsSync(codex) ? "нет Codex моста (npm ci в codex-bridge)" : false;

/** Команда в песочнице Codex без elevated (та, что даёт мост агенту local). → stdout. */
function sandboxed(s, ...command) {
  const out = spawnSync(codex, ["sandbox", "-c", 'windows.sandbox="unelevated"', "-c", 'sandbox_mode="workspace-write"', ...command], {
    cwd: s.work, env: { ...process.env, CODEX_HOME: s.codexHome }, encoding: "utf8", timeout: 90_000, windowsHide: true,
  });
  return `${out.stdout ?? ""}`;
}

/** Явный запрет чтения (deny ACE) на папку для SID — только доступные права, без SACL. */
function denyRead(path, sids) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$dir = Get-Item -LiteralPath $env:PROBE_DIR",
    "$acl = $dir.GetAccessControl('Access')",
    "foreach ($s in ($env:PROBE_SIDS -split ',')) { $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new($s), 'ReadAndExecute', 'ContainerInherit, ObjectInherit', 'None', 'Deny')) }",
    "$dir.SetAccessControl($acl)",
    "[Console]::Out.Write('ok')",
  ].join("; ");
  const exe = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Command", script], { env: { ...windowsPowerShellEnv(), PROBE_DIR: path, PROBE_SIDS: sids.join(",") }, encoding: "utf8", windowsHide: true });
}

test("Windows, песочница без elevated: запрет чтения ACL на её SID чтение не закрывает; труба канала управления — закрыта, хотя control.key читается",
  { skip: liveSkip, timeout: 180_000 }, async (t) => {
    // CODEX_HOME вне системной временной папки Codex только предупреждает — работает и так.
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "local-sandbox-")));
    // Папку убирает последний шаг: после остановки демона (движок держит свою папку).
    let cleaned = false;
    const clean = () => { if (!cleaned) { cleaned = true; rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } };
    t.after(() => { try { clean(); } catch { /* демон ещё держит — уберёт его шаг */ } });
    const s = { work: join(root, "work"), codexHome: join(root, "codex-home"), secret: join(root, "secret") };
    for (const dir of Object.values(s)) mkdirSync(dir, { recursive: true });
    writeFileSync(join(s.secret, "note.txt"), "PROBE-SECRET");
    const probe = join(root, "probe.mjs");
    writeFileSync(probe, [
      'import http from "node:http"; import { readFileSync } from "node:fs";',
      "const [mode, a, b] = process.argv.slice(2);",
      'if (mode === "read") { try { console.log("READ:" + readFileSync(a, "utf8").trim()); } catch (e) { console.log("READ-FAIL:" + e.code); } }',
      'if (mode === "control") {',
      '  let key = ""; try { key = readFileSync(b, "utf8").trim(); console.log("KEY-READ"); } catch (e) { console.log("KEY-FAIL:" + e.code); }',
      '  const req = http.request({ socketPath: a, path: "/control/status", method: "POST", headers: { host: "liver-model-control", authorization: "Bearer " + key, "content-length": 2 } },',
      '    (res) => { console.log("CONTROL:" + res.statusCode); res.resume(); });',
      '  req.on("error", (e) => console.log("CONTROL-FAIL:" + e.code)); req.end("{}");',
      "}",
    ].join("\n"));

    // Первый запуск: Codex заводит SID песочницы (cap_sid в CODEX_HOME).
    assert.match(sandboxed(s, process.execPath, probe, "read", join(s.secret, "note.txt")), /READ:PROBE-SECRET/, "песочница без elevated читает папку владельца");
    const sids = JSON.parse(readFileSync(join(s.codexHome, "cap_sid"), "utf8"));
    const all = [...new Set([sids.workspace, sids.readonly, ...Object.values(sids.workspace_by_cwd ?? {}), ...Object.values(sids.writable_root_by_path ?? {})].filter(Boolean))];
    assert.ok(all.length >= 2, JSON.stringify(sids));
    assert.equal(denyRead(s.secret, all), "ok");
    assert.equal(readFileSync(join(s.secret, "note.txt"), "utf8"), "PROBE-SECRET", "владелец читает");
    // Маркер песочницы ограничен только на запись (WRITE_RESTRICTED): её SID проверяются лишь при
    // записи. Стало «READ-FAIL» — Codex начал закрывать чтение: пересмотреть docs/БЕЗОПАСНОСТЬ.md.
    assert.match(sandboxed(s, process.execPath, probe, "read", join(s.secret, "note.txt")), /READ:PROBE-SECRET/,
      "запрет чтения на SID песочницы чтение не закрывает (если это изменилось — обновить БЕЗОПАСНОСТЬ.md и изоляцию)");

    // Настоящий демон сервера моделей с поддельным движком: канал управления — труба.
    const data = join(root, "data");
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CODEX|OPENAI|FAKE_LLAMA_|LIVER_)/i.test(name))),
      AGENT_CONSOLE_HOME: join(data, "panel"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(data, "agents", "claude"),
      AGENT_CONSOLE_CODEX_CHANNELS: join(data, "agents", "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(data, "secretary"),
      AGENT_CONSOLE_MODEL_ENGINE_RUNNER: "node",
    };
    const engineDir = join(data, "runtime", "llama", "b1-vulkan");
    mkdirSync(engineDir, { recursive: true });
    copyFileSync(FAKE, join(engineDir, "llama-server.mjs"));
    writeFileSync(join(engineDir, "installed.json"), JSON.stringify({ version: 1, build: "b1", backend: "vulkan", target: "test", server: "llama-server.mjs", files: { "llama-server.mjs": sha(readFileSync(FAKE)) } }));
    mkdirSync(join(data, "runtime", "models"), { recursive: true });
    writeFileSync(join(data, "runtime", "models", "tiny-Q4.gguf"), "GGUF fake weights");
    mkdirSync(join(data, "panel", "model-server"), { recursive: true });
    writeFileSync(configFile(env), JSON.stringify({ enabled: true, engine: "b1-vulkan", model: "tiny-Q4.gguf", template: "qwen35-panel", contextSize: 16384 }));
    const hw = { platform: "win32", cpu: { physicalCores: 8, logicalCores: 16 }, memory: { totalBytes: 32 * GiB, availableBytes: 20 * GiB }, gpus: [{ name: "Test GPU", vendor: "nvidia", integrated: false, vramBytes: 16 * GiB }] };
    const daemon = await runDaemon({ env, hardware: hw, onExitHook: false, engineOptions: { backoffMs: [100], pollMs: 50, healthMs: 200, memoryMs: 60_000 } });
    t.after(async () => { await daemon.stop?.().catch(() => {}); await stopModelServer(env).catch(() => {}); cleaned = false; clean(); });
    let endpoint = null;
    for (let i = 0; i < 100 && !endpoint; i++) { endpoint = readModelServer(env).alive ? controlEndpoint(readModelServer(env)) : null; if (!endpoint) await sleep(100); }
    assert.ok(endpoint?.socketPath, "канал управления на Windows — труба");

    // Владелец (этот процесс) подключается; песочница ключ читает, но подключиться не может.
    const owner = await new Promise((done) => {
      const child = spawn(process.execPath, [probe, "control", endpoint.socketPath, tokenFile(env)], { windowsHide: true });
      let out = ""; child.stdout.on("data", (c) => { out += c; }); child.on("close", () => done(out));
    });
    assert.match(owner, /CONTROL:200/, owner);
    const inside = sandboxed(s, process.execPath, probe, "control", endpoint.socketPath, tokenFile(env));
    assert.match(inside, /KEY-READ/, "control.key песочнице читаем (запрет чтения она не исполняет)");
    assert.match(inside, /CONTROL-FAIL:(EPERM|EACCES)/, `к трубе из песочницы не подключиться\n${inside}`);
  });
