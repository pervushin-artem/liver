// Служебная папка моста Codex (codex-bridge/state-safety.mjs): агент пишет только в
// state/outbox, подложенные раньше ссылки не дают запуститься, а запрет записи проверяется
// командой под настоящей песочницей, если она на машине есть.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";

import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { appServerPermissionArgs, parsePermissions, PERMISSION_PROFILE_ID } from "../codex-bridge/sandbox-profile.mjs";
import { PROJECT_READONLY_DIRS } from "../console-core/isolation.mjs";
import { assertNoPlantedLinks, makeDirCommand, verifyWriteLimits } from "../codex-bridge/state-safety.mjs";
import { codexElevatedSandbox, codexIsolationPlan } from "../console-core/isolation.mjs";

function withState(run) {
  const root = mkdtempSync(join(tmpdir(), "state-safety-"));
  const state = join(root, "agent", "state");
  for (const dir of ["inbox", "outbox", "usage", "images", "other"]) mkdirSync(join(state, dir), { recursive: true });
  writeFileSync(join(state, "state.json"), "{}");
  mkdirSync(join(root, "target"));
  return Promise.resolve(run({ root, state })).finally(() => rmSync(root, { recursive: true, force: true }));
}

test("ссылка на месте любого служебного файла или папки — отказ; обычный каталог и новый агент — нет", async () => {
  await withState(({ root, state }) => {
    assert.doesNotThrow(() => assertNoPlantedLinks(state));
    assert.doesNotThrow(() => assertNoPlantedLinks(join(root, "нет такого")));
    // В outbox агент пишет сам: ссылки там не мешают запуску, их отклоняет отправка.
    symlinkSync(join(root, "target"), join(state, "outbox", "link"), "junction");
    assert.doesNotThrow(() => assertNoPlantedLinks(state));
  });
  for (const place of ["schedule.json.tmp", "state.json.tmp", "stop.request", join("inbox", "x"), join("usage", "usage.json"), join("images", "x")]) {
    await withState(({ root, state }) => {
      symlinkSync(join(root, "target"), join(state, place), "junction");
      assert.throws(() => assertNoPlantedLinks(state), /есть ссылки/, place);
    });
  }
  for (const dir of ["inbox", "outbox", "usage", "images"]) {
    await withState(({ root, state }) => {
      rmSync(join(state, dir), { recursive: true });
      symlinkSync(join(root, "target"), join(state, dir), "junction");
      assert.throws(() => assertNoPlantedLinks(state), /есть ссылки/, dir);
    });
  }
  await withState(({ root, state }) => {
    // Висящая ссылка вместо всей папки: existsSync её не видит.
    const missing = join(root, "missing");
    mkdirSync(missing);
    symlinkSync(missing, join(root, "link"), "junction");
    rmSync(missing, { recursive: true });
    assert.throws(() => assertNoPlantedLinks(join(root, "link")), /есть ссылки/);
    writeFileSync(join(root, "target", "f"), "x");
    linkSync(join(root, "target", "f"), join(state, "bridge.pid"));
    assert.throws(() => assertNoPlantedLinks(state), /есть ссылки/, "второе имя чужого файла");
  });
});

test("замок квитанций после падения моста запуску не мешает, а имя в outbox или снаружи — отказ", async () => {
  for (const [outside, refused] of [[null, false], [["state", "outbox", "x"], true], [["state", "other", "x"], true], [["x"], true]]) {
    await withState(({ root, state }) => {
      // Так замок создаёт telegram-receipt-store.mjs; падение — до удаления candidate.
      const candidate = join(state, "receipts.json.lock.candidate.1.x");
      writeFileSync(candidate, "{}");
      linkSync(candidate, join(state, "receipts.json.lock"));
      if (outside) linkSync(candidate, join(root, "agent", ...outside));
      if (refused) assert.throws(() => assertNoPlantedLinks(state), /есть ссылки/, outside.join("/"));
      else assert.doesNotThrow(() => assertNoPlantedLinks(state));
    });
  }
});

test("проверка записи: решает диск, а не только код команды; сбой и «ничего не исполняется» — проблема", () => withState(async ({ state }) => {
  const outbox = join(state, "outbox");
  const check = (behave) => verifyWriteLimits({
    workspace: state, protectedDirs: [state], writableDir: outbox,
    request: async (_method, { command }) => behave(command.at(-1)),
  });
  const inOutbox = (path) => path.startsWith(outbox);
  const make = (path, exitCode = 0) => { mkdirSync(path); return { exitCode }; };
  assert.deepEqual(await check((p) => (inOutbox(p) ? make(p) : { exitCode: 1 })), []);
  assert.match((await check((p) => make(p))).join(), /может писать в служебную/);
  assert.match((await check((p) => make(p, inOutbox(p) ? 0 : 1))).join(), /может писать в служебную/, "код отказа, а папка появилась");
  assert.match((await check((p) => (inOutbox(p) ? make(p) : { exitCode: 0 }))).join(), /может писать в служебную/, "код успеха");
  assert.match((await check(() => ({ exitCode: 1 }))).join(), /не может писать в папку для отправки/, "команды не исполняются");
  assert.equal((await check(() => { throw new Error("сбой"); })).length, 2);
  assert.deepEqual(readdirSync(state).filter((n) => n.startsWith(".write-check")), [], "следов нет");
  assert.deepEqual(await verifyWriteLimits({ workspace: state, protectedDirs: [state], writableDir: "", request: async () => ({ exitCode: 1 }) }), [], "только чтение");
  assert.deepEqual(makeDirCommand("/x", "linux"), ["/bin/mkdir", "--", "/x"]);
}));

test("права агента: на запись только outbox; мост сам в outbox не пишет и проверяет всё до работы", () => {
  const env = { AGENT_CONSOLE_HOME: "/h", AGENT_CONSOLE_CLAUDE_CHANNELS: "/cl", AGENT_CONSOLE_CODEX_CHANNELS: "/cx", AGENT_CONSOLE_SECRETARY_HOME: "/se" };
  const config = { projects: [{ id: "p", workDir: "/w" }], agents: [{ id: "a", engine: "codex", project: "p", sandbox: "workspace-write" }] };
  const own = codexIsolationPlan(config, "a", { env, platform: "linux" }).profile.filesystem.filter(([, mode]) => mode === "write").map(([path]) => path.replaceAll("\\", "/"));
  assert.ok(own.some((path) => path.endsWith("/a/state/outbox")));
  assert.ok(!own.some((path) => /\/state$/.test(path)));
  // Причина «изолировать нечем»: русский текст для журнала и ключ — для окна и панели.
  const danger = codexIsolationPlan({ ...config, agents: [{ ...config.agents[0], sandbox: "danger-full-access" }] }, "a", { env, platform: "linux" });
  assert.deepEqual([danger.problems.length + danger.warnings.length, [...danger.problemKeys, ...danger.warningKeys]], [1, ["isolation.problem.danger_full_access"]]);
  assert.match([...danger.problems, ...danger.warnings][0], /^песочница danger-full-access/);

  const bridge = readFileSync(new URL("../codex-bridge/bridge.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  assert.match(bridge, /writableRoots: \[outboxDir, \.\.\.extraWritableRoots\]/);
  assert.ok(bridge.indexOf("assertNoPlantedLinks(stateDir);") > 0);
  assert.ok(bridge.indexOf("assertNoPlantedLinks(stateDir);") < bridge.indexOf("mkdir(inboxDir"), "раньше первой записи");
  assert.doesNotMatch(bridge, /writeFile\(join\(outboxDir/);
  const image = bridge.slice(bridge.indexOf("async function materializeGeneratedImage"), bridge.indexOf("async function deliverFiles"));
  // Папка картинок — агента или ограниченного чата «сессии на чат» (его images\).
  assert.match(image, /join\(dir \?\? imagesDir, `\$\{randomUUID\(\)\}\.png`\)/);
  assert.match(image, /flag: "wx"/);
  assert.match(bridge, /protectedDirs: \[stateDir, inboxDir, imagesDir, dirname\(stateDir\), \.\.\.PROJECT_READONLY_DIRS\.map\(\(name\) => join\(workspace, name\)\), \.\.\.localProtectedDirs\(\)\]/);
});

// --- настоящая песочница ---------------------------------------------------------------

async function withAppServer(permissions, cwd, run) {
  const child = spawn(bundledCodexPath(), ["app-server", "--stdio", "--disable", "shell_snapshot", ...appServerPermissionArgs(permissions)], { cwd, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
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
    return await run(request);
  } finally {
    child.kill();
    await closed;
  }
}

const skip = !existsSync(bundledCodexPath()) ? "нет Codex моста (npm ci в codex-bridge)"
  : process.platform === "darwin" ? "песочница macOS на раннере не проверялась"
    : process.platform === "win32" && !codexElevatedSandbox() ? "elevated-песочница Codex не включена" : false;

test("настоящая песочница: в state не пишется, в outbox пишется — и после прежнего разрешения на весь state", { skip, timeout: 240_000 }, async (t) => {
  // Не во временной папке: её песочница разрешает на запись особо.
  const root = join(process.env.USERPROFILE || homedir(), `.agent-console-state-test-${randomBytes(4).toString("hex")}`);
  const work = join(root, "проект");
  const agent = join(root, "агент");
  const state = join(agent, "state");
  const outbox = join(state, "outbox");
  try {
    for (const dir of [work, outbox, join(state, "inbox"), join(state, "images")]) mkdirSync(dir, { recursive: true });
    const profile = (...writable) => parsePermissions(JSON.stringify({ filesystem: [[":root", "read"], ...[work, ...writable].map((path) => [path, "write"])], network: false }));
    const check = (permissions) => withAppServer(permissions, work, (request) => verifyWriteLimits({
      request, workspace: work, protectedDirs: [state, join(state, "inbox"), join(state, "images"), agent], writableDir: outbox,
    }));
    assert.deepEqual(await check(profile(outbox)), [], "новые права");
    // Негатив-контроль: прежние права (весь state) проверка обязана увидеть.
    const before = await check(profile(state));
    assert.ok(before.some((text) => text.includes("может писать в служебную")), before.join("; "));
    // Обновление на живой машине: после прежних прав включаются новые.
    const after = await check(profile(outbox));
    t.diagnostic(`после прежнего разрешения: ${after.length ? after.join("; ") : "запрет действует"}`);
    // Осталось старое разрешение — мост не запустится. Молча пройти проверка не может.
    for (const text of after) assert.match(text, /может писать в служебную/);
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (error) { t.diagnostic(`временная папка не убрана: ${root} (${error.code})`); }
  }
});

test("настоящая песочница: настройки Claude в проекте не меняются — ни готовые, ни ещё не созданные", { skip, timeout: 240_000 }, async (t) => {
  const root = join(process.env.USERPROFILE || homedir(), `.agent-console-claude-dir-test-${randomBytes(4).toString("hex")}`);
  try {
    for (const existing of [true, false]) {
      const work = join(root, existing ? "есть" : "нет");
      const settings = join(work, ".claude");
      mkdirSync(existing ? settings : work, { recursive: true });
      const profile = (...extra) => parsePermissions(JSON.stringify({ filesystem: [[":root", "read"], [work, "write"], ...extra], network: false }));
      // Запись в сам проект обязана работать: это и контроль, и нужды агента.
      const check = (permissions) => withAppServer(permissions, work, (request) => verifyWriteLimits({ request, workspace: work, protectedDirs: [settings], writableDir: work }));
      assert.deepEqual(await check(profile([settings, "read"])), [], existing ? "папка есть" : "папки нет");
      if (!existing) continue;
      const open = join(root, "без запрета");
      mkdirSync(join(open, ".claude"), { recursive: true });
      const unguarded = parsePermissions(JSON.stringify({ filesystem: [[":root", "read"], [open, "write"]], network: false }));
      const problems = await withAppServer(unguarded, open, (request) => verifyWriteLimits({ request, workspace: open, protectedDirs: [join(open, ".claude")], writableDir: open }));
      assert.match(problems.join(), /может писать в служебную/, "негатив-контроль: без запрета запись проходит");
    }
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (error) { t.diagnostic(`временная папка не убрана: ${root} (${error.code})`); }
  }
});

// Одна команда создаёт папку сразу с файлом: по отдельным командам защита самого Codex
// выглядела рабочей, а так пропускала (0.166).
test("настоящая песочница: служебные папки проекта не создаются одной командой вместе с файлом", { skip: skip || (process.platform !== "win32" && "команда для cmd.exe"), timeout: 240_000 }, async (t) => {
  const root = join(process.env.USERPROFILE || homedir(), `.agent-console-service-dirs-test-${randomBytes(4).toString("hex")}`);
  const planted = async (guarded, name) => {
    const work = join(root, `${guarded ? "с правилами" : "без правил"} ${name}`);
    mkdirSync(work, { recursive: true });
    const file = join(work, name, "hooks", "planted");
    const batch = join(work, "plant.cmd");
    // Код 7 — команда дошла до конца, иначе «файла нет» ничего не значит.
    writeFileSync(batch, ["@echo off", `cd /d "%~dp0"`, `mkdir "${join(name, "hooks")}"`, `echo x> "${join(name, "hooks", "planted")}"`, "exit 7"].join("\r\n"));
    const rules = guarded ? PROJECT_READONLY_DIRS.map((dir) => [join(work, dir), "read"]) : [];
    const permissions = parsePermissions(JSON.stringify({ filesystem: [[":root", "read"], [work, "write"], ...rules], network: false }));
    const result = await withAppServer(permissions, work, (request) => request("command/exec", {
      command: [join(process.env.SystemRoot, "System32", "cmd.exe"), "/d", "/c", batch], cwd: work, permissionProfile: PERMISSION_PROFILE_ID, timeoutMs: 30_000,
    }));
    assert.equal(result?.exitCode, 7, `команда исполнилась: ${name}`);
    return existsSync(file);
  };
  try {
    assert.equal(await planted(false, ".claude"), true, "негатив-контроль: без правила папка создаётся");
    for (const name of PROJECT_READONLY_DIRS) assert.equal(await planted(true, name), false, name);
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (error) { t.diagnostic(`временная папка не убрана: ${root} (${error.code})`); }
  }
});
