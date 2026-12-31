// Подготовка ответа секретаря (secretary-bridge/compose.mjs): модель читает переписку с
// посторонними, поэтому у неё нет инструментов, MCP и настроек владельца. Вместо claude —
// настоящий дочерний процесс-заглушка; запросов к модели нет.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { generationCommand, generationEnv, startGeneration } from "../secretary-bridge/compose.mjs";

test("команда: ни инструментов, ни MCP, ни настроек владельца, ни браузера — на любой системе", () => {
  for (const [platform, program] of [["win32", "C:\\bin\\claude.exe"], ["win32", "claude"], ["linux", "claude"], ["darwin", "/opt/claude"]]) {
    const { args, shell, program: used } = generationCommand("claude-opus-5-5", { platform, program });
    assert.equal(used, program);
    assert.equal(shell, platform === "win32" && program === "claude", "оболочка — только для claude.cmd");
    assert.deepEqual(args, ["-p", "--model", "claude-opus-5-5", "--tools", shell ? '""' : "", "--strict-mcp-config", "--setting-sources", "project,local", "--no-chrome"]);
  }
  for (const bad of ["x & calc", "x\"", "--tools", "", "a b", "$(x)", "x|y"]) assert.throws(() => generationCommand(bad), /недопустимое имя модели/, bad);
  assert.doesNotThrow(() => generationCommand("opus[1m]"));
});

test("пустой список инструментов доходит пустым аргументом и через оболочку Windows", { skip: process.platform !== "win32" && "только Windows" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "secretary-cmd-"));
  try {
    writeFileSync(join(dir, "echo.cjs"), "console.log(JSON.stringify(process.argv.slice(2)))");
    writeFileSync(join(dir, "claude.cmd"), `@"${process.execPath}" "%~dp0echo.cjs" %*\r\n`);
    const { args } = generationCommand("claude-opus-5-5", { platform: "win32", program: "claude" });
    const result = await startGeneration("x", { command: { program: `"${join(dir, "claude.cmd")}"`, args, shell: true }, parse: JSON.parse }).done;
    assert.equal(result[result.indexOf("--tools") + 1], "");
    assert.equal(result[result.indexOf("--tools") + 2], "--strict-mcp-config");
  } finally { removeTestDir(dir); }
});

test("окружение: токенов и переменных агентов нет, вход в Claude остаётся", () => {
  assert.deepEqual(generationEnv({
    PATH: "p", CLAUDE_CONFIG_DIR: "c", CLAUDE_CODE_OAUTH_TOKEN: "вход", ANTHROPIC_API_KEY: "вход",
    TELEGRAM_BOT_TOKEN: "x", telegram_state_dir: "x", CODEX_TELEGRAM_MODEL: "x", CHAT_SESSION_SECRET: "x", AGENT_PROJECT_DIR: "x",
    CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "x", CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_ENTRYPOINT: "x",
  }), { PATH: "p", CLAUDE_CONFIG_DIR: "c", CLAUDE_CODE_OAUTH_TOKEN: "вход", ANTHROPIC_API_KEY: "вход" });
});

const node = (code) => ({ program: process.execPath, args: ["-e", code], shell: false });

test("подготовка идёт в новой пустой папке вне репозитория, и после неё папки нет", async () => {
  const saved = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "выдуманный";
  try {
    const run = () => startGeneration("запрос: привет", {
      command: node(`let s = ""; process.stdin.on("data", (c) => s += c).on("end", () => console.log(JSON.stringify({
        cwd: process.cwd(), files: require("fs").readdirSync("."), mode: require("fs").statSync(".").mode & 0o777, input: s, token: process.env.TELEGRAM_BOT_TOKEN ?? null })))`),
      parse: JSON.parse,
    }).done;
    const [a, b] = await Promise.all([run(), run()]);
    for (const result of [a, b]) {
      assert.deepEqual(result.files, []);
      assert.equal(result.input, "запрос: привет");
      assert.equal(result.token, null);
      assert.ok(!resolve(result.cwd).startsWith(resolve(new URL("..", import.meta.url).pathname)));
      assert.equal(existsSync(result.cwd), false, "папка убрана");
      if (process.platform !== "win32") assert.equal(result.mode, 0o700);
    }
    assert.notEqual(a.cwd, b.cwd);
  } finally { if (saved === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = saved; }
});

test("сбои — ответом «не получилось», а не падением службы", async () => {
  assert.match((await startGeneration("x", { model: "x & calc" }).done).error, /недопустимое имя модели/);
  assert.equal((await startGeneration("x", { command: { program: join(tmpdir(), "нет-такой-программы"), args: [], shell: false } }).done).ok, false);
  // Процесс выходит, не читая большой запрос: запись в закрытый канал не роняет службу.
  assert.match((await startGeneration("x".repeat(5_000_000), { command: node("process.exit(3)") }).done).error, /кодом 3/);
});

test("отмена снимает и то, что запустил процесс", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "secretary-kill-"));
  const pidFile = join(dir, "pid");
  try {
    const generation = startGeneration("x", { command: node(`
      const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1000)`) });
    while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8")) await new Promise((done) => setTimeout(done, 50));
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    const alive = () => { try { process.kill(grandchild, 0); return true; } catch { return false; } };
    assert.ok(alive());
    generation.cancel();
    assert.deepEqual(await generation.done, { ok: false, cancelled: true });
    for (let i = 0; i < 100 && alive(); i++) await new Promise((done) => setTimeout(done, 50));
    assert.equal(alive(), false);
  } finally { removeTestDir(dir); }
});

test("секретарь запускает модель только этим способом", () => {
  const read = (name) => readFileSync(new URL(`../secretary-bridge/${name}`, import.meta.url), "utf8");
  assert.equal(read("compose.mjs").match(/\bspawnTree\(/g).length, 1);
  assert.doesNotMatch(read("compose.mjs"), /child_process/, "запуск — только через spawnTree");
  for (const name of ["bridge.mjs", "bridge-operator.mjs", "operator.mjs", "store.mjs", "pending.mjs", "incoming.mjs"]) assert.doesNotMatch(read(name), /child_process/, name);
  assert.doesNotMatch(read("bridge.mjs"), /command:/, "подмена команды — только для проверок");
});
