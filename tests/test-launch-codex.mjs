// Лаунчер Codex для Linux и macOS (console-core/launch-codex.mjs) и замки экземпляра
// (agent-lease.mjs). Мост подменён, токен выдуманный, к Telegram и модели запросов нет.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { AgentAlreadyRunningError, acquireAgentLease } from "../console-core/agent-lease.mjs";
import { writeCodexToken } from "../console-core/codex-token.mjs";
import { allowedUsers, applyBridgeEnv, launchCodex, prepareCodexLaunch } from "../console-core/launch-codex.mjs";

const TOKEN = "123456789:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const POSIX = process.platform !== "win32";
const skip = !POSIX && "только Linux и macOS";

async function withWorld(run) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "launch-cx-")));
  const env = {
    AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(root, "secretary"),
    CODEX_HOME: join(root, "codex-home"), USERPROFILE: root, CODEX_TELEGRAM_STALE: "от другого агента",
  };
  const agentDir = join(root, "codex", "a-cx");
  for (const dir of [join(root, "work"), join(root, "data"), agentDir, join(root, "home", "agents", "a-cx")]) mkdirSync(dir, { recursive: true });
  const config = {
    version: 1, projects: [{ id: "a", workDir: join(root, "work"), dataDir: join(root, "data") }],
    agents: [{ id: "a-cx", engine: "codex", project: "a", purpose: "Художник", promptFile: "agents/a-cx/prompt.md", networkAccess: true }, { id: "a-bot", engine: "claude", project: "a" }],
  };
  const save = () => writeFileSync(join(root, "home", "config.json"), JSON.stringify(config));
  const prompt = join(root, "home", "agents", "a-cx", "prompt.md");
  const access = (value) => writeFileSync(join(agentDir, "access.json"), JSON.stringify(value));
  save();
  writeFileSync(prompt, "Ты художник.");
  access({ allowFrom: ["111", "222"] });
  // Сокеты — в коротком каталоге: временная папка macOS почти исчерпывает предел их пути.
  const runDir = POSIX ? mkdtempSync(join(homedir(), ".lc-")) : join(root, "run");
  const steps = [];
  const launch = (extra = {}) => launchCodex("a-cx", {
    env, codexPath: process.execPath, log: (text) => steps.push(`log:${text}`),
    acquire: async (dir, token) => { const lease = await acquireAgentLease(dir, token, { runDir }); steps.push("lock"); return { release: async () => { steps.push("unlock"); await lease.release(); } }; },
    enforce: async (kind, id, options) => { steps.push(`guard:${kind}:${id}:${options.token === TOKEN}`); return { start: true, enforced: true, state: "approved", snapshot: '{"allowFrom":["111"]}' }; },
    loadBridge: async () => { steps.push("bridge"); }, openConsole: () => false, ...extra,
  });
  try { await run({ root, env, config, save, prompt, access, agentDir, runDir, steps, launch }); } finally {
    rmSync(root, { recursive: true, force: true });
    if (POSIX) rmSync(runDir, { recursive: true, force: true });
  }
}

test("непригодный агент отклоняется с причиной ещё до записи на диск", () => withWorld(({ root, env, config, save, prompt }) => {
  const cases = [
    ["нет", /./, () => {}], ["../a-cx", /./, () => {}], ["a-none", /нет агента/, () => {}], ["a-bot", /не Codex/, () => {}],
    ["a-cx", /выключен/, (c) => { c.agents[0].enabled = false; }],
    ["a-cx", /нет рабочей папки/, (c) => { c.projects[0].workDir = join(root, "нет"); }],
    ["a-cx", /нет рабочей папки/, (c) => { c.projects[0].workDir = prompt; }],
    ["a-cx", /внутри каталога панели/, (c) => { c.projects[0].workDir = join(root, "home", "agents"); }],
    ["a-cx", /изоляция проекта невозможна/, (c) => { c.projects.push({ id: "b", workDir: join(root, "b"), isolated: true }); c.agents[0].sandbox = "danger-full-access"; }],
  ];
  const original = structuredClone(config);
  for (const [id, reason, change] of cases) {
    Object.assign(config, structuredClone(original));
    change(config);
    save();
    assert.throws(() => prepareCodexLaunch(id, { env }), reason, `${id} ${reason}`);
  }
  config.agents[0].allowNoIsolation = true;
  save();
  if (POSIX) assert.equal(prepareCodexLaunch("a-cx", { env }).plan.permissionsJson, "", "осознанный отказ от изоляции");
  Object.assign(config, structuredClone(original));
  save();
  writeFileSync(prompt, "﻿ \n");
  assert.throws(() => prepareCodexLaunch("a-cx", { env }), /нет роли/);
  assert.equal(existsSync(join(root, "codex", "a-cx", "state")), false);
}));

test("допущенные: только номера; никого (ни лички, ни групп) или файл испорчен — отказ; только группы — можно", () => withWorld(({ agentDir, access }) => {
  assert.deepEqual(allowedUsers(agentDir), ["111", "222"]);
  // Агент только для групп — как агент Claude с тем же access.json: лички нет, мост поднимается.
  access({ allowFrom: [], groups: { "-100": { requireMention: true, allowFrom: ["111"] } } });
  assert.deepEqual(allowedUsers(agentDir), []);
  for (const bad of [{}, { allowFrom: [] }, { allowFrom: ["abc", "-1"] }, { allowFrom: "111" }, { allowFrom: [], groups: { "100": {} } }, { allowFrom: [], groups: [] }]) {
    access(bad);
    assert.throws(() => allowedUsers(agentDir), /нет допущенных/, JSON.stringify(bad));
  }
  writeFileSync(join(agentDir, "access.json"), "{broken");
  assert.throws(() => allowedUsers(agentDir));
}));

test("окружение моста: чужие и пустые переменные снимаются", () => {
  const env = { KEEP: "1", CODEX_TELEGRAM_OLD: "x", codex_telegram_mixed: "x", AGENT_PROJECT_DATA_DIR: "чужая" };
  applyBridgeEnv({ CODEX_TELEGRAM_MODEL: "m", AGENT_PROJECT_DATA_DIR: "" }, TOKEN, env);
  assert.deepEqual(env, { KEEP: "1", CODEX_TELEGRAM_MODEL: "m", TELEGRAM_BOT_TOKEN: TOKEN });
});

test("на Windows этот лаунчер не работает: замки там другие", () => withWorld(async ({ launch, steps }) => {
  await assert.rejects(launch({ platform: "win32" }), /launch\.ps1/);
  assert.deepEqual(steps, []);
}));

test("порядок: замок, сверка доступа, мост; после моста замок свободен", { skip }, () => withWorld(async ({ env, agentDir, steps, launch, access }) => {
  await assert.rejects(launch(), /нет токена/);
  writeCodexToken(agentDir, TOKEN, { env });
  // Сверка возвращает список к одобренному: мост обязан получить уже исправленный.
  const guard = async () => { steps.push("guard"); access({ allowFrom: ["777"] }); return { start: true, enforced: true, state: "drift", message: "возвращён", snapshot: '{"allowFrom":["777"]}' }; };
  await launch({ enforce: guard, loadBridge: async () => {
    steps.push("bridge");
    assert.equal(env.TELEGRAM_ALLOWED_USER_ID, "777");
    assert.equal(env.TELEGRAM_BOT_TOKEN, TOKEN);
    assert.equal(env.CODEX_TELEGRAM_ACCESS_STATIC, "1");
    assert.equal(env.TELEGRAM_APPROVED_ACCESS, '{"allowFrom":["777"]}');
    assert.equal(env.CODEX_TELEGRAM_STALE, undefined);
    assert.ok(JSON.parse(env.CODEX_TELEGRAM_PERMISSIONS).filesystem.some(([path, mode]) => path === env.AGENT_CONSOLE_HOME && mode === "none"));
    await assert.rejects(launch(), AgentAlreadyRunningError);
  } });
  assert.deepEqual(steps, ["lock", "guard", "log:Доступ: возвращён", "bridge", "unlock"]);
  steps.length = 0;
  await launch();
  assert.deepEqual(steps, ["lock", "guard:codex-registry:a-cx:true", "bridge", "unlock"]);
}));

test("отказ сверки, нет допущенных, сбой моста — мост не работает, замок свободен", { skip }, () => withWorld(async ({ env, agentDir, steps, launch, access }) => {
  writeCodexToken(agentDir, TOKEN, { env });
  await assert.rejects(launch({ enforce: async () => ({ start: false, state: "tampered", message: "подделка" }) }), /доступ: подделка/);
  await assert.rejects(launch({ enforce: async () => { throw new Error("сбой сверки"); } }), /сбой сверки/);
  await assert.rejects(launch({ enforce: async () => ({ start: true, enforced: true, state: "approved" }) }), /не вернула одобренный список/);
  access({ allowFrom: [] });
  await assert.rejects(launch(), /нет допущенных/);
  assert.ok(!steps.includes("bridge"));
  access({ allowFrom: ["111"] });
  await assert.rejects(launch({ loadBridge: async () => { throw new Error("мост упал"); } }), /мост упал/);
  await assert.rejects(launch({ codexPath: join(agentDir, "нет") }), /нет Codex/);
  await launch();
  assert.equal(steps.filter((s) => s === "lock").length, steps.filter((s) => s === "unlock").length);
}));

test("замки: тот же каталог и тот же бот заняты, другой бот — нет; токен сменили — бот тот же", { skip }, () => withWorld(async ({ root, agentDir, runDir }) => {
  const other = join(root, "codex", "other");
  mkdirSync(other);
  const first = await acquireAgentLease(agentDir, TOKEN, { runDir });
  const busy = (reason) => (error) => error instanceof AgentAlreadyRunningError && error.reason === reason;
  await assert.rejects(acquireAgentLease(agentDir, "999:другой", { runDir }), busy("dir"));
  await assert.rejects(acquireAgentLease(other, "123456789:новый", { runDir }), busy("bot"));
  const second = await acquireAgentLease(other, "999:другой", { runDir });
  await second.release();
  await first.release();
  await (await acquireAgentLease(other, TOKEN, { runDir })).release();
  await assert.rejects(acquireAgentLease(other, "без номера", { runDir }), /не похож/);
}));

test("владелец замка убит SIGKILL — замок свободен", { skip, timeout: 30_000 }, () => withWorld(async ({ agentDir, runDir }) => {
  const module = new URL("../console-core/agent-lease.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `const { acquireAgentLease } = await import(${JSON.stringify(module)}); await acquireAgentLease(...process.argv.slice(1, 3), { runDir: process.argv[3] }); console.log("held"); setInterval(() => {}, 1000)`,
    agentDir, TOKEN, runDir], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise((done) => child.once("exit", done));
  await new Promise((done, fail) => { child.stdout.once("data", done); child.once("exit", () => fail(new Error("замок не взят"))); });
  await assert.rejects(acquireAgentLease(agentDir, TOKEN, { runDir }), AgentAlreadyRunningError);
  child.kill("SIGKILL");
  await exited;
  await (await acquireAgentLease(agentDir, TOKEN, { runDir })).release();
}));

test("токен, поставленный внутри процесса, не виден в /proc/<pid>/environ", { skip: process.platform !== "linux" && "только Linux" }, async () => {
  const read = async (env, code) => {
    const child = spawn(process.execPath, ["-e", `${code}; console.log("ready"); setInterval(() => {}, 1000)`], { windowsHide: true, env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "inherit"] });
    const exited = new Promise((done) => child.once("exit", done));
    await new Promise((done) => child.stdout.once("data", done));
    try { return readFileSync(`/proc/${child.pid}/environ`, "utf8"); } finally { child.kill("SIGKILL"); await exited; }
  };
  assert.ok(!(await read({}, `process.env.TELEGRAM_BOT_TOKEN = ${JSON.stringify(TOKEN)}`)).includes(TOKEN));
  // Негатив-контроль: переданный при запуске виден, даже если процесс его удалил.
  assert.ok((await read({ TELEGRAM_BOT_TOKEN: TOKEN }, "delete process.env.TELEGRAM_BOT_TOKEN")).includes(TOKEN));
});

// macOS и Linux (16.12.2026, аудит систем): у агента Codex консоль — журнал моста в tmux.
test("консоль Codex: журнал моста в сессии codex-<id>, прежняя заменяется, закрывается с лаунчером; без tmux — без неё", async () => {
  const { openCodexConsole } = await import("../console-core/launch-codex.mjs");
  const calls = [];
  let atExit = null;
  const consoles = { available: () => true, stop: (n) => calls.push(["stop", n]), start: (n, o) => calls.push(["start", n, o]) };
  assert.equal(openCodexConsole("cx", "/s/a/launch.log", { consoles, onExit: (fn) => { atExit = fn; } }), true);
  assert.deepEqual(calls, [["stop", "codex-cx"], ["start", "codex-cx", { cwd: dirname("/s/a/launch.log"), command: ["tail", "-n", "200", "-F", "/s/a/launch.log"] }]]);
  atExit();
  assert.deepEqual(calls.at(-1), ["stop", "codex-cx"]);
  assert.equal(openCodexConsole("cx", "/l", { consoles: { available: () => false } }), false);
  assert.equal(openCodexConsole("cx", "/l", { consoles: { available: () => true, stop() {}, start() { throw new Error("tmux упал"); } }, onExit() {} }), false, "мост работает и без консоли");
});
