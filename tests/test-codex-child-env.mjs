// Токен бота не виден командам Codex (codex-bridge/child-env.mjs): настоящий код моста и
// настоящий Codex с ВЫДУМАННЫМ токеном. Вход в аккаунт не нужен, к модели запросов нет.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";

import { childEnv, commandEnvArgs, takeApprovedAccess, takeBotToken } from "../codex-bridge/child-env.mjs";
import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { bridgeSource } from "./helpers/bridge-source.mjs";

const FAKE = "FAKE-TOKEN-12345";
const bridgeDir = new URL("../codex-bridge/", import.meta.url);
const bridge = bridgeSource;

test("токен забирается один раз, в любом регистре; остальное окружение цело", () => {
  const env = { A: "1", TELEGRAM_BOT_TOKEN: ` ${FAKE} `, Telegram_Bot_Token: "второй" };
  assert.equal(takeBotToken(env), FAKE);
  assert.deepEqual(env, { A: "1" });
  assert.equal(takeBotToken(env), "");
  const source = { A: "1", telegram_bot_token: FAKE };
  assert.deepEqual(childEnv(source, { B: "2", TELEGRAM_BOT_TOKEN: FAKE }), { A: "1", B: "2" });
  assert.equal(source.telegram_bot_token, FAKE, "исходное окружение не меняется");
  const approved = { A: "1", TELEGRAM_APPROVED_ACCESS: "{}" };
  assert.deepEqual(childEnv(approved), { A: "1" }, "список допущенных командам не виден");
  assert.equal(takeApprovedAccess(approved), "{}");
  assert.deepEqual([approved, takeApprovedAccess(approved)], [{ A: "1" }, ""]);
});

test("мост забирает токен до всего остального и нигде не отдаёт окружение целиком", () => {
  assert.equal(bridge.match(/takeBotToken\(\)/g)?.length, 1);
  const taken = bridge.indexOf("const token = takeBotToken();");
  const body = bridge.slice(bridge.indexOf("const appDir ="));
  assert.ok(taken > 0 && taken < bridge.indexOf("const appDir ="), "раньше любого кода моста");
  assert.ok(!body.includes("takeBotToken"));
  for (const file of readdirSync(bridgeDir).filter((name) => name.endsWith(".mjs") && name !== "child-env.mjs")) {
    const text = readFileSync(new URL(file, bridgeDir), "utf8");
    assert.doesNotMatch(text, /process\.env\.TELEGRAM_BOT_TOKEN/, file);
    assert.doesNotMatch(text, /env: (process\.env\b|\{ ?\.\.\.process\.env)/, file);
    // Без env программа унаследовала бы всё: у каждого запуска окружение задано явно.
    const spawns = text.match(/\b(?:spawn|execFile)\(/g)?.length ?? 0;
    assert.equal(text.match(/env: childEnv\(/g)?.length ?? 0, spawns, `${file}: у каждого запуска — childEnv`);
  }
});

test("app-server получает окружение без токена, даже если он снова появился", async () => {
  // Настоящий AppServerClient (codex-bridge/app-server-client.mjs); запуск перехватывается
  // подменой spawn до загрузки модуля, как в tests/fixtures/codex-redirect.mjs.
  const calls = [];
  class Started extends Error {}
  const realSpawn = childProcess.spawn;
  childProcess.spawn = (program, args, options) => { calls.push(options); throw new Started(); };
  syncBuiltinESMExports();
  const saved = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = FAKE;
  process.env.LIVER_TEST_MARKER = "1";
  try {
    const { defineAppServerClient } = await import(`../codex-bridge/app-server-client.mjs?child-env-${Date.now()}`);
    const AppServerClient = defineAppServerClient({ requestTimeoutMs: 1000, approvalPolicy: "never", runtime: { stopping: false } });
    await assert.rejects(new AppServerClient("codex", ".", () => {}).start(), Started);
  } finally {
    childProcess.spawn = realSpawn;
    syncBuiltinESMExports();
    if (saved === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = saved;
    delete process.env.LIVER_TEST_MARKER;
  }
  assert.equal(calls[0].env.LIVER_TEST_MARKER, "1", "остальное окружение — как есть");
  assert.ok(!Object.keys(calls[0].env).some((name) => name.toUpperCase() === "TELEGRAM_BOT_TOKEN"), "токена в окружении app-server нет");
});

/** Что печатает команда, исполненная настоящим Codex с таким окружением. */
async function commandOutput(env, root, args = []) {
  const cwd = join(root, "cwd");
  const child = spawn(bundledCodexPath(), ["app-server", "--stdio", "--disable", "shell_snapshot", ...args], { cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const closed = new Promise((done) => child.once("close", done));
  const pending = new Map();
  let next = 1;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const entry = !message.method && pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message)); else entry.resolve(message.result);
  });
  child.once("close", () => { for (const entry of pending.values()) entry.reject(new Error("app-server вышел")); });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  try {
    await request("initialize", { clientInfo: { name: "agent_console_test", title: "test", version: "0" }, capabilities: { experimentalApi: true } });
    child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
    const command = process.platform === "win32" ? ["cmd.exe", "/d", "/c", "set"] : ["/usr/bin/env"];
    // Без песочницы: проверяется только окружение, файлов команда не трогает.
    const result = await request("command/exec", { command, cwd, sandboxPolicy: { type: "dangerFullAccess" }, timeoutMs: 30_000 });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  } finally {
    child.kill();
    await closed;
  }
}

const skip = !existsSync(bundledCodexPath()) && "нет Codex моста (npm ci в codex-bridge)";
test("настоящий Codex: команда не видит токен, а прочее окружение видит", { skip, timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-child-env-"));
  try {
    for (const dir of ["cwd", "codex-home"]) mkdirSync(join(root, dir));
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/TOKEN|SECRET|KEY|^CODEX|^CLAUDE/i.test(name))),
      CODEX_HOME: join(root, "codex-home"), TELEGRAM_BOT_TOKEN: FAKE, PROBE_MARKER: "marker-visible",
    };
    const safe = await commandOutput(childEnv(env), root);
    assert.ok(safe.includes("marker-visible"), "команда исполнилась и окружение получила");
    assert.ok(!safe.includes(FAKE), "токена нет");
    // Негатив-контроль. Если Codex сам начнёт скрывать токен, это не сбой, но знать стоит.
    if (!(await commandOutput(env, root)).includes(FAKE)) t.diagnostic("этот Codex сам не отдаёт токен командам");
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (error) { t.diagnostic(`временная папка не убрана: ${root} (${error.code})`); }
  }
});

test("мост передаёт Codex список переменных для команд; прокси — только при включённой сети", () => {
  assert.match(bridge, /\.\.\.commandEnvArgs\(\{ network: permissions \? permissions\.network === true : networkAccess \|\| sandbox === "danger-full-access" \}\)/);
  const names = (options) => JSON.parse(commandEnvArgs(options).at(-1).split("include_only=")[1]);
  assert.ok(!names().includes("HTTPS_PROXY") && names({ network: true }).includes("HTTPS_PROXY"));
  // Шаблон шире одного семейства вернул бы ключи; единственный допустимый — LC_*.
  assert.deepEqual(names({ network: true }).filter((name) => /[*?[]/.test(name)), ["LC_*"]);
  for (const name of names({ network: true })) assert.doesNotMatch(name, /TOKEN|SECRET|PASSW|API|CREDENTIAL|_KEY|^(OPENAI|CODEX|TELEGRAM|AWS|GITHUB)/, name);
});

test("настоящий Codex: ключи и пароли из окружения командам не видны, нужное — видно", { skip, timeout: 240_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-command-env-"));
  try {
    for (const dir of ["cwd", "codex-home"]) mkdirSync(join(root, dir));
    const secrets = {
      OPENAI_API_KEY: "fake-secret-1", DATABASE_URL: "postgres://u:fake-secret-2@h/db", GITHUB_PAT: "fake-secret-3",
      CLAUDE_CODE_MESSAGING_TOKEN: "fake-secret-4", UNKNOWN_THING: "fake-secret-5", AGENT_CONSOLE_EXTRA: "fake-secret-6",
    };
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/TOKEN|SECRET|KEY|PROXY|^CODEX|^CLAUDE/i.test(name))),
      ...secrets, CODEX_HOME: join(root, "codex-home"), HTTPS_PROXY: "http://u:proxy-pass@h:1", AGENT_PROJECT_DIR: "project-visible", Lc_Test: "lc-visible",
    };
    const offline = await commandOutput(childEnv(env), root, commandEnvArgs());
    assert.doesNotMatch(offline, /fake-secret|proxy-pass/);
    assert.match(offline, /project-visible/);
    assert.match(offline, /lc-visible/, "имена — без учёта регистра, LC_* — шаблон");
    assert.match(offline, /^PATH=./im);
    const online = await commandOutput(childEnv(env), root, commandEnvArgs({ network: true }));
    assert.match(online, /proxy-pass/);
    assert.doesNotMatch(online, /fake-secret/);
    assert.equal((await commandOutput(childEnv(env), root)).match(/fake-secret-\d/g)?.length, Object.keys(secrets).length, "негатив-контроль: без списка видно всё");
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (error) { t.diagnostic(`временная папка не убрана: ${root} (${error.code})`); }
  }
});
