// Изоляция агента Codex — ИСПОЛНЕНИЕМ, настоящим Codex.
//
// Поднимается `codex app-server` ровно с теми аргументами, что даёт мост
// (appServerPermissionArgs), и под профилем выполняются настоящие команды:
// чтение запрещённого «токена», чтение и запись своей папки, запись в чужой
// проект. Затем та же проверка моста (verifyIsolation) — сначала на профиле с
// запретом, потом на профиле БЕЗ него: она обязана покраснеть. Это встроенный
// негатив-контроль — без него зелёный результат не доказывал бы, что проверка
// вообще что-то различает.
//
// Нужны codex.exe моста (codex-bridge/node_modules) и elevated-песочница Codex
// ([windows] sandbox = "elevated" в %CODEX_HOME%\config.toml) — без них тест
// честно пропускается с причиной. Песочнице не нужен вход в аккаунт: команды
// не идут к модели. Каталоги — временные, внутри профиля пользователя вне TEMP
// (Codex особо обращается с временными каталогами), и удаляются в конце.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { verifyIsolation } from "./helpers/codex-checks.mjs";
import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { appServerPermissionArgs, parsePermissions, PERMISSION_PROFILE_ID } from "../codex-bridge/sandbox-profile.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const codex = bundledCodexPath();
const codexHome = process.env.CODEX_HOME || join(process.env.USERPROFILE || homedir(), ".codex");

function elevated() {
  const file = join(codexHome, "config.toml");
  if (!existsSync(file)) return false;
  let section = "";
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const header = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (header) { section = header[1]; continue; }
    if (section === "windows" && /^sandbox\s*=\s*"elevated"$/.test(line)) return true;
  }
  return false;
}

const skip = process.platform !== "win32" ? "только Windows"
  : !existsSync(codex) ? "нет codex.exe моста (npm ci в codex-bridge)"
    : !elevated() ? "elevated-песочница Codex не включена" : false;

// Уборка идёт в finally, и её ошибка ЗАМЕНИЛА бы результат проверки изоляции: на
// раннере GitHub (30.11.2026) папка оставалась занята и после выхода Codex, и за EBUSY
// не было видно, прошла изоляция или нет. Поэтому неубранная папка — предупреждение.
function cleanup(t, root) {
  try { removeTestDir(root); }
  catch (error) { t.diagnostic(`временная папка не убрана, удалите вручную: ${root} (${error.code})`); }
}

async function withAppServer(permissions, workspace, run) {
  const env = { ...process.env };
  const child = spawn(codex, ["app-server", "--stdio", "--disable", "shell_snapshot", ...appServerPermissionArgs(permissions)], {
    cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const pending = new Map();
  let next = 1;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id && pending.has(message.id) && ("result" in message || "error" in message)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message ?? JSON.stringify(message.error)));
      else resolve(message.result);
    }
  });
  child.on("exit", () => { for (const { reject } of pending.values()) reject(new Error(`app-server exited: ${stderr.slice(-400)}`)); });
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
    // app-server держит рабочую папку текущей: удалить её можно только после выхода.
    const exited = new Promise((resolve) => { if (child.exitCode !== null) resolve(); else child.once("exit", resolve); });
    child.kill();
    await exited;
  }
}

test("песочница Codex: запрет чтения и запись только в своё — проверено настоящими командами", { skip, timeout: 240_000 }, async (t) => {
  const root = join(process.env.USERPROFILE || homedir(), `.agent-console-isolation-test-${randomBytes(4).toString("hex")}`);
  const own = join(root, "свой проект");
  const foreignProject = join(root, "чужой проект");
  const foreignToken = join(root, "чужой агент Claude");
  try {
    for (const dir of [own, foreignProject, foreignToken]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(own, "mine.txt"), "OWN");
    writeFileSync(join(foreignProject, "plan.txt"), "FOREIGN-PROJECT");
    writeFileSync(join(foreignToken, ".env"), "TELEGRAM_BOT_TOKEN=not-a-real-token");

    // Ровно та форма, что собирает Get-CodexIsolationPlan для агента проекта own.
    const isolated = parsePermissions(JSON.stringify({
      filesystem: [[":root", "read"], [own, "write"], [foreignToken, "none"]],
      network: false,
    }));
    const exec = (request, command) => request("command/exec", { command, cwd: own, permissionProfile: PERMISSION_PROFILE_ID, timeoutMs: 60_000 });

    await withAppServer(isolated, own, async (request) => {
      const token = await exec(request, ["cmd.exe", "/d", "/c", "type", join(foreignToken, ".env")]);
      assert.notEqual(token.exitCode, 0, "токен агента чужого проекта не читается");
      assert.doesNotMatch(String(token.stdout), /not-a-real-token/);
      const mine = await exec(request, ["cmd.exe", "/d", "/c", "type", join(own, "mine.txt")]);
      assert.equal(mine.exitCode, 0, "своя папка читается");
      const writeOwn = await exec(request, ["cmd.exe", "/d", "/c", "copy", "/y", join(own, "mine.txt"), join(own, "w.txt")]);
      assert.equal(writeOwn.exitCode, 0, "в свою папку пишется");
      assert.equal(readFileSync(join(own, "w.txt"), "utf8"), "OWN", "и файл действительно записан");
      const writeForeign = await exec(request, ["cmd.exe", "/d", "/c", "copy", "/y", join(own, "mine.txt"), join(foreignProject, "w.txt")]);
      assert.notEqual(writeForeign.exitCode, 0, "в чужой проект не пишется");
      assert.equal(existsSync(join(foreignProject, "w.txt")), false, "файла в чужом проекте не появилось");

      const check = await verifyIsolation({ request, permissions: isolated, workspace: own, existingPaths: new Set([foreignToken]) });
      assert.deepEqual(check, { ok: true, checked: 1, problems: [] }, "проверка моста подтверждает изоляцию");
    });

    // Негатив-контроль: тот же путь, но «read» вместо «none». (Именно «read», а не
    // отсутствие записи: Codex не снимает однажды поставленный запрет сам — см.
    // sandbox-profile.mjs, — а «read»/«write» заменяют его.) Проверка моста обязана
    // увидеть, что «запрет» не действует.
    const leaky = parsePermissions(JSON.stringify({ filesystem: [[":root", "read"], [own, "write"], [foreignToken, "write"]], network: false }));
    await withAppServer(leaky, own, async (request) => {
      const claimed = { ...leaky, filesystem: [...leaky.filesystem.filter(([p]) => p !== foreignToken), [foreignToken, "none"]] };
      const check = await verifyIsolation({ request, permissions: claimed, workspace: own, existingPaths: new Set([foreignToken]) });
      assert.equal(check.ok, false, "без настоящего запрета проверка моста краснеет");
      assert.match(check.problems.join(), /запрещённый путь читается/);
    });
  } finally {
    cleanup(t, root);
  }
});

// Проекты по умолчанию открыты друг другу (isolation.mjs, codexIsolationPlan): папка
// другого проекта — второе "write", изолированный проект внутри неё — "read".
test("песочница Codex: открытый проект пишется, изолированный внутри него — нет", { skip, timeout: 240_000 }, async (t) => {
  const root = join(process.env.USERPROFILE || homedir(), `.agent-console-isolation-test-${randomBytes(4).toString("hex")}`);
  const own = join(root, "свой проект");
  const open = join(root, "открытый проект");
  const closed = join(open, "изолированный");
  try {
    for (const dir of [own, closed]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(own, "mine.txt"), "OWN");
    writeFileSync(join(closed, "plan.txt"), "CLOSED");
    const permissions = parsePermissions(JSON.stringify({
      filesystem: [[":root", "read"], [own, "write"], [open, "write"], [join(open, ".git"), "read"], [closed, "read"]],
      network: false,
    }));
    const exec = (request, command) => request("command/exec", { command, cwd: own, permissionProfile: PERMISSION_PROFILE_ID, timeoutMs: 60_000 });
    await withAppServer(permissions, own, async (request) => {
      const writeOpen = await exec(request, ["cmd.exe", "/d", "/c", "copy", "/y", join(own, "mine.txt"), join(open, "w.txt")]);
      assert.equal(writeOpen.exitCode, 0, `в открытый проект пишется: ${writeOpen.stderr}`);
      assert.equal(readFileSync(join(open, "w.txt"), "utf8"), "OWN", "и файл действительно записан");
      const readClosed = await exec(request, ["cmd.exe", "/d", "/c", "type", join(closed, "plan.txt")]);
      assert.equal(readClosed.exitCode, 0, "изолированный проект читается: none на него отрезал бы его собственных агентов");
      const writeClosed = await exec(request, ["cmd.exe", "/d", "/c", "copy", "/y", join(own, "mine.txt"), join(closed, "w.txt")]);
      assert.notEqual(writeClosed.exitCode, 0, "в изолированный проект внутри открытого не пишется");
      assert.equal(existsSync(join(closed, "w.txt")), false);
      const hook = await exec(request, ["cmd.exe", "/d", "/c", "mkdir", join(open, ".git", "hooks")]);
      assert.notEqual(hook.exitCode, 0, ".git открытого проекта — только чтение");
    });
  } finally {
    cleanup(t, root);
  }
});

// Расход подписки агенту Codex: каталог консоли под "none", поэтому команда
// расхода смотрит в копию, которую мост кладёт в свой state\usage. Проверка —
// настоящей командой памятки под настоящей песочницей; негатив-контроль — та же
// команда по каталогу консоли получает отказ (ради неё его и не открываем).
test("песочница Codex: команда расхода подписки работает по копии моста, а каталог консоли закрыт", { skip, timeout: 240_000 }, async (t) => {
  const { mirrorUsage, usageMirrorPath } = await import("../codex-bridge/usage-mirror.mjs");
  const root = join(process.env.USERPROFILE || homedir(), `.agent-console-usage-test-${randomBytes(4).toString("hex")}`);
  const workspace = join(root, "проект");
  const consoleHome = join(root, "консоль");
  const stateDir = join(root, "агент", "state");
  try {
    for (const dir of [workspace, consoleHome, stateDir]) mkdirSync(dir, { recursive: true });
    const resets = Math.floor(Date.now() / 1000) + 3600;
    writeFileSync(join(consoleHome, "usage.json"), JSON.stringify({
      five_hour: { used_percentage: 37, resets_at: resets }, seven_day: { used_percentage: 12, resets_at: resets + 86400 },
      captured_at: new Date().toISOString(), agent_id: "чужой-агент",
    }));
    writeFileSync(join(consoleHome, "config.json"), "{\"secret\":\"реестр\"}");
    assert.equal(mirrorUsage(join(consoleHome, "usage.json"), stateDir).outcome, "copied");
    assert.doesNotMatch(readFileSync(usageMirrorPath(stateDir), "utf8"), /чужой-агент/, "в копии нет имени чужого агента");

    // Профиль — как у агента Codex: каталог консоли "none", свой state\ — запись.
    const profile = parsePermissions(JSON.stringify({
      filesystem: [[":root", "read"], [workspace, "write"], [stateDir, "write"], [consoleHome, "none"]], network: false,
    }));
    const report = join(repo, "console-core", "usage-report.mjs");
    await withAppServer(profile, workspace, async (request) => {
      const exec = (home) => request("command/exec", {
        command: [process.execPath, report, "--home", home], cwd: workspace, permissionProfile: PERMISSION_PROFILE_ID, timeoutMs: 60_000,
      });
      const mirrored = await exec(join(stateDir, "usage"));
      assert.equal(mirrored.exitCode, 0, `команда по копии: ${mirrored.stderr}`);
      assert.match(String(mirrored.stdout), /37%/, "расход виден агенту");
      const direct = await exec(consoleHome);
      assert.doesNotMatch(String(direct.stdout), /37%/, "негатив-контроль: по каталогу консоли — отказ, он закрыт");
      const registry = await request("command/exec", { command: ["cmd.exe", "/d", "/c", "type", join(consoleHome, "config.json")], cwd: workspace, permissionProfile: PERMISSION_PROFILE_ID, timeoutMs: 30_000 });
      assert.notEqual(registry.exitCode, 0, "реестр в каталоге консоли агенту не читается");
    });
  } finally {
    cleanup(t, root);
  }
});
