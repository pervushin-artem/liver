// Изоляция агента Codex на Linux — ИСПОЛНЕНИЕМ, настоящим Codex и настоящими
// командами под его песочницей (на Windows — test-codex-isolation-live.mjs). Вход в
// аккаунт не нужен: к модели запросов нет. Идёт в CI на Ubuntu.
//
// Негатив-контроль встроен: под профилем БЕЗ запрета тот же файл обязан прочитаться,
// а проверка моста — покраснеть. Иначе «не прочиталось» могло бы значить, что
// песочница просто не запускает команды.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { verifyIsolation } from "./helpers/codex-checks.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";

import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { appServerPermissionArgs, parsePermissions, PERMISSION_PROFILE_ID } from "../codex-bridge/sandbox-profile.mjs";

const skip = process.platform !== "linux" ? "только Linux"
  : !existsSync(bundledCodexPath()) ? "нет Codex моста (npm ci в codex-bridge)" : false;

async function withAppServer(permissions, cwd, run) {
  const child = spawn(bundledCodexPath(), ["app-server", "--stdio", "--disable", "shell_snapshot", ...appServerPermissionArgs(permissions)], { windowsHide: true, cwd, stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise((done) => child.once("close", done));
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const pending = new Map();
  let next = 1;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const entry = !message.method && pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  child.once("close", () => { for (const { reject } of pending.values()) reject(new Error(`app-server вышел: ${stderr.slice(-600)}`)); });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  try {
    await request("initialize", { clientInfo: { name: "agent_console_test", title: "test", version: "0" }, capabilities: { experimentalApi: true } });
    child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
    return await run(request);
  } finally {
    child.kill();
    await exited;
  }
}

test("песочница Codex на Linux: токен не читается, чужой проект не пишется, проверка моста различает", { skip, timeout: 120_000 }, async (t) => {
  // Не в /tmp: временные каталоги песочница Codex разрешает на запись особо.
  const root = mkdtempSync(join(homedir(), "agent-console-isolation-"));
  const own = join(root, "свой проект");
  const foreign = join(root, "чужой проект");
  const secret = join(root, "чужой агент");
  try {
    for (const dir of [own, foreign, secret]) mkdirSync(dir);
    writeFileSync(join(own, "mine.txt"), "OWN");
    writeFileSync(join(secret, ".env"), "TOKEN=not-a-real-token");
    const profile = (secretMode) => parsePermissions(JSON.stringify({
      filesystem: [[":root", "read"], [own, "write"], ...(secretMode ? [[secret, secretMode]] : [])], network: false,
    }));
    const isolated = profile("none");
    const open = profile(null);
    const exec = (request, ...command) => request("command/exec", { command, cwd: own, permissionProfile: PERMISSION_PROFILE_ID, timeoutMs: 30_000 });
    const existingPaths = new Set([secret]);

    await withAppServer(isolated, own, async (request) => {
      const mine = await exec(request, "/bin/cat", join(own, "mine.txt"));
      assert.equal(mine.exitCode, 0, `своё читается: ${mine.stderr}`);
      assert.equal(mine.stdout, "OWN");
      const token = await exec(request, "/bin/cat", join(secret, ".env"));
      assert.notEqual(token.exitCode, 0, "токен не читается");
      assert.doesNotMatch(String(token.stdout), /not-a-real-token/);
      const writeOwn = await exec(request, "/bin/cp", join(own, "mine.txt"), join(own, "copy.txt"));
      assert.equal(writeOwn.exitCode, 0, `в своё пишется: ${writeOwn.stderr}`);
      assert.equal(readFileSync(join(own, "copy.txt"), "utf8"), "OWN");
      const writeForeign = await exec(request, "/bin/cp", join(own, "mine.txt"), join(foreign, "copy.txt"));
      assert.notEqual(writeForeign.exitCode, 0, "в чужой проект не пишется");
      assert.equal(existsSync(join(foreign, "copy.txt")), false);
      assert.deepEqual(await verifyIsolation({ request, permissions: isolated, workspace: own, existingPaths }), { ok: true, checked: 1, problems: [] });
    });

    await withAppServer(open, own, async (request) => {
      const token = await exec(request, "/bin/cat", join(secret, ".env"));
      assert.match(String(token.stdout), /not-a-real-token/, "негатив-контроль: без запрета файл читается");
      const check = await verifyIsolation({ request, permissions: isolated, workspace: own, existingPaths });
      assert.equal(check.ok, false, "без настоящего запрета проверка моста краснеет");
      assert.match(check.problems.join(), /запрещённый путь читается/);
    });
  } finally {
    // Ошибка уборки не должна заменить результат проверки.
    try { removeTestDir(root); }
    catch (error) { t.diagnostic(`временная папка не убрана: ${root} (${error.code})`); }
  }
});
