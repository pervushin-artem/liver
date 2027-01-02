// Агенты Codex в реестре: ядро (заведение, правка, удаление, токен DPAPI, доступ,
// модели), перенос агентов старой схемы и веб-панель. Временные каталоги; живое
// состояние не трогается.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { updateAccess } from "./helpers/access.mjs";
import {
  addAgent, addProject, applyCodexImport, codexAgentStateDir, codexModels, createCodexAgent, emptyConfig,
  codexTokenPath, hasCodexToken, loadConfig, planCodexImport, readCodexToken, readAccess, readPrompt, removeAgent, saveConfig,
  updateAgent, validateConfig, withAllowedUser, withDmPolicy, withGroup, writeCodexToken,
} from "../console-core/index.mjs";
import { startServer } from "../web-panel/server.mjs";
import { PANEL_ACTIONS, validateCommand } from "../console-core/agent-status.mjs";
import { KINDS } from "../console-core/guard-kinds.mjs";
import {
  accessStatus, beginEnrollment, carryCodexApproval, confirmEnrollment, enforceAtLaunch, listGuardedAgents, readProjection,
  writeApproval,
} from "../console-core/guard.mjs";
import { base32Decode, totp } from "../console-core/totp.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { launchAuthorization } from "../web-panel/auth.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";

const TOKEN = "123456789:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const SECRET = "test-secret-value-codex-123456";

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "ac-codex-"));
  const env = {
    ...cleanEnv(root), AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"), CODEX_HOME: join(root, "codex-home"),
  };
  return { root, env, path: join(root, "home", "config.json"), done: () => removeTestDir(root) };
}

function withProject(s) {
  const config = addProject(emptyConfig(), { id: "alpha", name: "Альфа", workDir: join(s.root, "work") });
  saveConfig(config, s.path);
  return config;
}

const WINDOWS = process.platform === "win32";

/** Прочитать токен так же, как лаунчер: на Windows — настоящим DPAPI. */
function decryptLikeLauncher(stateDir, env = process.env) {
  if (!WINDOWS) return readCodexToken(stateDir, { env });
  const script = "$s = (Get-Content -LiteralPath $env:TOKEN_FILE -Raw).Trim() | ConvertTo-SecureString; $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($p))";
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, encoding: "utf8", env: windowsPowerShellEnv({ ...process.env, TOKEN_FILE: join(stateDir, "token.dpapi") }) });
  return r.stdout;
}

/** PSModulePath, как у node, запущенного из PowerShell 7: первым — модуль Security,
 *  который Windows PowerShell 5.1 загрузить не может (так на раннере GitHub Actions). */
function pwsh7ModulePath(root) {
  const dir = join(root, "pwsh7-modules", "Microsoft.PowerShell.Security");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "Microsoft.PowerShell.Security.psd1"), [
    "@{",
    "ModuleVersion = '7.0.0.0'",
    "CompatiblePSEditions = @('Core')",
    "PowerShellVersion = '7.0'",
    "CmdletsToExport = @('ConvertTo-SecureString', 'ConvertFrom-SecureString', 'Get-Acl', 'Set-Acl')",
    "}",
  ].join("\r\n"));
  return [join(root, "pwsh7-modules"), process.env.PSModulePath ?? ""].join(";");
}

test("реестр: агент Codex — свои поля, умолчания, проверка значений; движок не меняется", () => {
  const s = sandbox();
  try {
    let config = withProject(s);
    config = addAgent(config, { id: "alpha-cx", engine: "codex", project: "alpha", purpose: "Художник" });
    const cx = config.agents.find((a) => a.id === "alpha-cx");
    assert.deepEqual(
      { model: cx.defaultModel, effort: cx.effort, sandbox: cx.sandbox, net: cx.networkAccess, approval: cx.approvalPolicy, allow: cx.allowNoIsolation },
      { model: "gpt-6.2-sol", effort: "high", sandbox: "workspace-write", net: false, approval: "never", allow: false },
    );
    config = addAgent(config, { id: "alpha-dev", project: "alpha" });
    assert.equal("sandbox" in config.agents.find((a) => a.id === "alpha-dev"), false, "у агента Claude полей Codex нет");
    assert.deepEqual(validateConfig(config), []);

    assert.throws(() => addAgent(config, { id: "x1", engine: "codex", project: "alpha", effort: "turbo" }), /ступень/);
    assert.throws(() => addAgent(config, { id: "x2", engine: "codex", project: "alpha", sandbox: "none" }), /песочница/);
    assert.throws(() => addAgent(config, { id: "x3", engine: "codex", project: "alpha", defaultModel: "GPT 5" }), /модели Codex/);
    assert.throws(() => addAgent(config, { id: "x4", engine: "codex", project: "alpha", defaultModel: "claude-opus-5-5x y" }), /модели Codex/);
    assert.throws(() => addAgent(config, { id: "x5", engine: "gemini", project: "alpha" }), /не поддерживается/);

    // Смена режима чатов стирает агенту разговор — только с явным подтверждением.
    assert.throws(() => updateAgent(config, "alpha-dev", { chatRouting: { mode: "per-chat" } }), /новый разговор/);
    assert.equal(updateAgent(config, "alpha-dev", { chatRouting: { mode: "per-chat" }, confirmModeSwitch: true }).agents.find((a) => a.id === "alpha-dev").chatRouting.mode, "per-chat");
    assert.equal(updateAgent(config, "alpha-dev", { chatRouting: { unaddressed: "none" } }).agents.find((a) => a.id === "alpha-dev").chatRouting.unaddressed, "none", "прочие поля чатов — без подтверждения");

    // Браузер (14.11.2026): только у Claude, по умолчанию выключен, значение строго булево.
    assert.equal(config.agents.find((a) => a.id === "alpha-dev").browser, false, "браузер по умолчанию выключен");
    assert.equal(updateAgent(config, "alpha-dev", { browser: true }).agents.find((a) => a.id === "alpha-dev").browser, true);
    assert.equal(updateAgent(config, "alpha-dev", { browser: "yes" }).agents.find((a) => a.id === "alpha-dev").browser, false, "не true — выключено");
    assert.equal("browser" in updateAgent(config, "alpha-cx", { browser: true }).agents.find((a) => a.id === "alpha-cx"), false, "у Codex браузера через Chrome нет");

    const updated = updateAgent(config, "alpha-cx", { sandbox: "danger-full-access", networkAccess: true, effort: "ultra", defaultModel: "gpt-5.6-terra", allowNoIsolation: true });
    const after = updated.agents.find((a) => a.id === "alpha-cx");
    assert.deepEqual([after.sandbox, after.networkAccess, after.effort, after.defaultModel, after.allowNoIsolation], ["danger-full-access", true, "ultra", "gpt-5.6-terra", true]);
    assert.throws(() => updateAgent(config, "alpha-cx", { engine: "claude" }), /не меняется/);
    assert.throws(() => updateAgent(config, "alpha-dev", { defaultModel: "gpt-5.6-sol" }), /неизвестная модель/, "модель Codex агенту Claude не годится");
    assert.equal("sandbox" in updateAgent(config, "alpha-dev", { sandbox: "read-only" }).agents.find((a) => a.id === "alpha-dev"), false, "поля Codex агенту Claude не пишутся");

    saveConfig(updated, s.path);
    assert.deepEqual(loadConfig(s.path), updated, "сохранение и чтение дают то же самое");
    const removed = removeAgent(updated, "alpha-cx");
    assert.deepEqual(removed.agents.map((a) => a.id), ["alpha-dev"]);
    assert.throws(() => removeAgent(removed, "alpha-cx"), /нет агента/);
  } finally { s.done(); }
});

test("заведение агента Codex: роль, доступ без спаривания, токен DPAPI, реестр — последним", () => {
  const s = sandbox();
  try {
    withProject(s);
    assert.throws(() => createCodexAgent({ id: "alpha-cx", project: "alpha", token: TOKEN }, { env: s.env, path: s.path }), /допущенный/);
    assert.equal(loadConfig(s.path).agents.length, 0, "отказ — без записи в реестр");
    assert.throws(() => createCodexAgent({ id: "alpha-cx", project: "alpha", allowedUsers: ["111"] }, { env: s.env, path: s.path }), /токен/);

    createCodexAgent({ id: "alpha-cx", project: "alpha", purpose: "Художник", allowedUsers: ["111"], token: TOKEN }, { env: s.env, path: s.path });
    const stateDir = codexAgentStateDir("alpha-cx", s.env);
    assert.equal(stateDir, join(s.root, "codex", "alpha-cx"));
    assert.equal(hasCodexToken(stateDir, { env: s.env }), true);
    if (WINDOWS) {
      assert.equal(readFileSync(join(stateDir, "token.dpapi"), "ascii").includes(TOKEN), false, "токена открытым текстом нет");
    } else {
      assert.equal(existsSync(join(stateDir, "token.dpapi")), false);
      assert.equal(codexTokenPath(stateDir, { env: s.env }), join(s.root, "home", "secrets", "codex", "alpha-cx.token"), "вне каталога агента: его читают другие агенты Codex");
    }
    assert.equal(decryptLikeLauncher(stateDir, s.env), TOKEN, "лаунчер получит ровно этот токен");
    assert.deepEqual(readAccess(stateDir, { engine: "codex" }).allowFrom, ["111"]);
    assert.equal(readAccess(stateDir).dmPolicy, "allowlist");
    const config = loadConfig(s.path);
    assert.match(readPrompt(config, "alpha-cx", s.env), /агент «Художник».*Ты работаешь на Codex/);
    assert.doesNotMatch(readPrompt(config, "alpha-cx", s.env), /reply/, "у Codex нет инструмента reply");
  } finally { s.done(); }
});

test("токен на Linux и macOS: только свой закрытый файл; ссылка, широкие права и чужой вид — отказ", { skip: WINDOWS && "только Linux и macOS" }, () => {
  const s = sandbox();
  try {
    const options = { env: s.env };
    const dir = join(s.root, "codex", "x");
    assert.equal(readCodexToken(dir, options), "");
    assert.equal(hasCodexToken(dir, options), false);
    // Каталог, открытый раньше, закрывается при записи.
    mkdirSync(join(s.root, "home", "secrets"), { recursive: true });
    chmodSync(join(s.root, "home", "secrets"), 0o755);
    writeCodexToken(dir, TOKEN, options);
    const file = codexTokenPath(dir, options);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    for (const part of [["secrets"], ["secrets", "codex"], []]) assert.equal(statSync(join(s.root, "home", ...part)).mode & 0o777, 0o700, part.join("/"));
    assert.equal(readCodexToken(dir, options), TOKEN);

    const refused = () => {
      assert.throws(() => readCodexToken(dir, options), (error) => !error.message.includes(TOKEN));
      assert.equal(hasCodexToken(dir, options), false);
    };
    for (const mode of [0o640, 0o604, 0o620]) { chmodSync(file, mode); refused(); }
    rmSync(file);
    writeFileSync(join(s.root, "elsewhere"), TOKEN, { mode: 0o600 });
    symlinkSync(join(s.root, "elsewhere"), file);
    refused();
    rmSync(file);
    mkdirSync(file);
    chmodSync(file, 0o700);
    refused();
    rmSync(file, { recursive: true });
    assert.equal(spawnSync("mkfifo", ["-m", "600", file], { windowsHide: true }).status, 0);
    refused();
    for (const name of ["a b", "-x", "a.token"]) assert.throws(() => codexTokenPath(join(s.root, "codex", name), options), /недопустимое имя/);
  } finally { s.done(); }
});

test("токен Codex: неверный не пишется, сбой шифрования не даёт файла и не раскрывает токен", { skip: !WINDOWS && "шифрование — только Windows" }, () => {
  const s = sandbox();
  try {
    const dir = join(s.root, "codex", "x");
    assert.throws(() => writeCodexToken(dir, "abc"), /BotFather/);
    let error;
    try { writeCodexToken(dir, TOKEN, { powershell: join(s.root, "нет-такого.exe") }); } catch (e) { error = e; }
    assert.ok(error, "сбой — исключение, а не молчаливый успех");
    assert.equal(error.message.includes(TOKEN), false);
    assert.equal(existsSync(join(dir, "token.dpapi")), false);
  } finally { s.done(); }
});

test("токен Codex шифруется и под PSModulePath от PowerShell 7 (node запущен из pwsh)", { skip: process.platform !== "win32" }, (t) => {
  const s = sandbox();
  try {
    const PSModulePath = pwsh7ModulePath(s.root);
    const poisoned = { ...process.env, PSModulePath };
    // Сначала — что окружение действительно воспроизводит сбой раннера.
    const probe = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference = 'Stop'; ConvertTo-SecureString 'x' -AsPlainText -Force | Out-Null"], { windowsHide: true, encoding: "utf8", env: poisoned });
    // Сбой зависит от сборки Windows: где он не воспроизводится, проверять нечего — пропуск
    // с причиной, а не ложный отказ. На раннере CI он воспроизводится.
    if (probe.status === 0) { t.skip("здесь Windows PowerShell 5.1 загружает модуль и при таком PSModulePath — сбой не воспроизводится"); return; }
    const dir = join(s.root, "codex", "x");
    // Как на раннере: переменная — в окружении самого node, а не передана явно.
    const saved = process.env.PSModulePath;
    process.env.PSModulePath = PSModulePath;
    try { writeCodexToken(dir, TOKEN); } finally { process.env.PSModulePath = saved; }
    assert.equal(hasCodexToken(dir), true);
    assert.equal(decryptLikeLauncher(dir), TOKEN);
  } finally { s.done(); }
});

test("доступ Codex: спаривания нет — исключением, а не молча записанным правилом; группы — есть, у local только со списком", () => {
  const s = sandbox();
  try {
    const dir = join(s.root, "codex", "alpha-cx");
    mkdirSync(dir, { recursive: true });
    updateAccess(dir, (a) => withAllowedUser(a, "111"), { engine: "codex" });
    assert.deepEqual(readAccess(dir, { engine: "codex" }), { dmPolicy: "allowlist", allowFrom: ["111"], groups: {}, pending: {} });
    assert.throws(() => updateAccess(dir, (a) => withDmPolicy(a, "pairing"), { engine: "codex" }), /спаривания/);
    assert.equal(readAccess(dir).dmPolicy, "allowlist", "отказ ничего не записал");
    updateAccess(dir, (a) => withGroup(a, "-1001", { requireMention: false, allowFrom: [] }), { engine: "codex" });
    assert.deepEqual(readAccess(dir).groups, { "-1001": { requireMention: false, allowFrom: [] } }, "группа агента Codex — как у Claude");
    // Модель этой машины (trust weak): группа, где писать может любой, — отказ.
    const local = join(s.root, "codex", "alpha-local");
    mkdirSync(local, { recursive: true });
    updateAccess(local, (a) => withAllowedUser(a, "111"), { engine: "local" });
    assert.throws(() => updateAccess(local, (a) => withGroup(a, "-1001", { allowFrom: [] }), { engine: "local" }), (error) => error?.key === "registry.access.weak_open_group");
    updateAccess(local, (a) => withGroup(a, "-1001"), { engine: "local" });
    assert.deepEqual(readAccess(local).groups["-1001"].allowFrom, ["111"], "со списком допущенных — можно");
    updateAccess(dir, (a) => withDmPolicy(a, "disabled"), { engine: "codex" });
    assert.equal(readAccess(dir).dmPolicy, "disabled");
  } finally { s.done(); }
});

test("модели Codex — из кэша самого Codex; без кэша — модель по умолчанию", () => {
  const s = sandbox();
  try {
    assert.deepEqual(codexModels(s.env).map((m) => m.id), ["gpt-6.2-sol"]);
    mkdirSync(s.env.CODEX_HOME, { recursive: true });
    writeFileSync(join(s.env.CODEX_HOME, "models_cache.json"), JSON.stringify({ models: [
      { slug: "gpt-a", display_name: "GPT A", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "weird" }] },
      { slug: "hidden", visibility: "hide" },
    ] }));
    assert.deepEqual(codexModels(s.env), [{ id: "gpt-a", label: "GPT A", efforts: ["low", "high"] }]);
    writeFileSync(join(s.env.CODEX_HOME, "models_cache.json"), "{испорчен");
    assert.deepEqual(codexModels(s.env).map((m) => m.id), ["gpt-6.2-sol"], "испорченный кэш — не падение панели");
  } finally { s.done(); }
});

test("перенос агентов Codex старой схемы: план без записи, перенос, повтор ничего не дублирует", () => {
  const s = sandbox();
  try {
    let config = withProject(s);
    config = addProject(config, { id: "beta", workDir: join(s.root, "beta") });
    config = addAgent(config, { id: "taken", project: "alpha" });
    saveConfig(config, s.path);
    const channels = join(s.root, "codex");
    const roles = join(s.root, "roles");
    mkdirSync(roles, { recursive: true });
    writeFileSync(join(roles, "художник.md"), "\uFEFFРоль художника.\r\nВторая строка.\r\n");
    const legacy = (name, fields, files = {}) => {
      mkdirSync(join(channels, name), { recursive: true });
      writeFileSync(join(channels, name, "agent.json"), JSON.stringify(fields));
      for (const [file, text] of Object.entries(files)) writeFileSync(join(channels, name, file), text);
    };
    legacy("artist", {
      enabled: true, name: "Codex Художник", tabTitle: "Художник", role: "картинки", model: "gpt-5.6-sol", effort: "medium",
      sandbox: "danger-full-access", networkAccess: true, approvalPolicy: "never", workspace: join(s.root, "work"),
      runtime: "C:\\old\\codex-bridge", roleFile: join(roles, "художник.md"), allowedUserId: "4242",
    }, { "token.dpapi": "0123456789abcdef0123" });
    legacy("sub-dir", { workspace: join(s.root, "beta", "deep"), roleFile: "role.md", allowedUserId: "1" }, { "role.md": "роль" });
    legacy("orphan", { workspace: join(s.root, "elsewhere"), roleFile: "role.md", allowedUserId: "1" }, { "role.md": "роль" });
    legacy("taken", { workspace: join(s.root, "work"), roleFile: "role.md", allowedUserId: "1" }, { "role.md": "роль" });
    legacy("Bad_Name", { workspace: join(s.root, "work") });
    legacy("no-user", { workspace: join(s.root, "work"), roleFile: "role.md" }, { "role.md": "роль" });
    mkdirSync(join(channels, "whisper-small.lock"), { recursive: true });

    const before = readFileSync(s.path, "utf8");
    const plan = planCodexImport({ env: s.env, path: s.path });
    assert.equal(readFileSync(s.path, "utf8"), before, "план ничего не пишет");
    const by = Object.fromEntries(plan.items.map((i) => [i.id, i]));
    assert.deepEqual(plan.items.map((i) => i.id).sort(), ["Bad_Name", "artist", "no-user", "orphan", "sub-dir", "taken"]);
    assert.equal(by.artist.action, "add");
    assert.equal(by["sub-dir"].action, "add");
    assert.equal(by["sub-dir"].project, "beta", "проект — по рабочей папке, самый глубокий");
    assert.match(by["sub-dir"].notes.join(), /рабочей папке проекта/);
    assert.match(by.orphan.reason, /не принадлежит ни одному проекту/);
    assert.match(by.taken.reason, /занят агентом claude/);
    assert.match(by.Bad_Name.reason, /не годится как id/);
    assert.match(by["no-user"].reason, /allowedUserId/);

    const { added } = applyCodexImport(plan, { env: s.env, path: s.path });
    assert.equal(added, 2);
    const after = loadConfig(s.path);
    const artist = after.agents.find((a) => a.id === "artist");
    assert.deepEqual(
      [artist.engine, artist.project, artist.purpose, artist.role, artist.defaultModel, artist.effort, artist.sandbox, artist.networkAccess, artist.approvalPolicy, artist.enabled],
      ["codex", "alpha", "Художник", "картинки", "gpt-5.6-sol", "medium", "danger-full-access", true, "never", true],
    );
    assert.equal(readPrompt(after, "artist", s.env), "Роль художника.\nВторая строка.\n", "роль — дословно, без BOM и CR");
    assert.deepEqual(readAccess(join(channels, "artist")), { dmPolicy: "allowlist", allowFrom: ["4242"], groups: {}, pending: {} });
    assert.equal(readFileSync(join(channels, "artist", "token.dpapi"), "utf8"), "0123456789abcdef0123", "токен не тронут");
    assert.equal(JSON.parse(readFileSync(join(channels, "artist", "agent.json"), "utf8")).runtime, "C:\\old\\codex-bridge", "agent.json не тронут");

    const again = planCodexImport({ env: s.env, path: s.path });
    assert.equal(again.items.filter((i) => i.action === "add").length, 0, "повтор: добавлять нечего");
    assert.equal(again.items.find((i) => i.id === "artist").reason, "уже в реестре");
    const snapshot = readFileSync(s.path, "utf8");
    assert.equal(applyCodexImport(again, { env: s.env, path: s.path }).added, 0);
    assert.equal(readFileSync(s.path, "utf8"), snapshot, "повтор не меняет реестр");

    const forced = planCodexImport({ env: s.env, path: s.path, project: "beta" });
    assert.equal(forced.items.find((i) => i.id === "orphan").action, "add", "--project забирает агентов вне проектов");
  } finally { s.done(); }
});

test("перенос: CLI с --dry-run ничего не пишет", () => {
  const s = sandbox();
  try {
    withProject(s);
    mkdirSync(join(s.root, "codex", "a1"), { recursive: true });
    writeFileSync(join(s.root, "codex", "a1", "agent.json"), JSON.stringify({ workspace: join(s.root, "work"), roleFile: "r.md", allowedUserId: "7" }));
    writeFileSync(join(s.root, "codex", "a1", "r.md"), "роль");
    const before = readFileSync(s.path, "utf8");
    const cli = join(import.meta.dirname, "..", "install", "import-codex-agents.mjs");
    const dry = spawnSync(process.execPath, [cli, "--dry-run", "--home", s.env.AGENT_CONSOLE_HOME, "--codex-channels", join(s.root, "codex")], { windowsHide: true, encoding: "utf8" });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /\+ a1 → проект alpha/);
    assert.match(dry.stdout, /ничего не записано/);
    assert.equal(readFileSync(s.path, "utf8"), before);
    const real = spawnSync(process.execPath, [cli, "--home", s.env.AGENT_CONSOLE_HOME, "--codex-channels", join(s.root, "codex")], { windowsHide: true, encoding: "utf8" });
    assert.equal(real.status, 0, real.stderr);
    assert.equal(loadConfig(s.path).agents[0].id, "a1");
  } finally { s.done(); }
});

// --- веб-панель ------------------------------------------------------------------

function call(port, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: "127.0.0.1", port, method, path,
      headers: { Host: `127.0.0.1:${port}`, ...(payload ? { "Content-Type": "application/json" } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* не JSON */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function session(port) {
  const issued = await call(port, "POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(SECRET).header } });
  const url = new URL(issued.json.url);
  const res = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "GET", path: url.pathname + url.search, headers: { Host: `127.0.0.1:${port}` } }, resolve);
    req.on("error", reject);
    req.end();
  });
  res.resume();
  const cookie = res.headers["set-cookie"][0].split(";")[0];
  const csrf = /#k=([A-Za-z0-9_-]+)$/.exec(res.headers.location)[1];
  const headers = { Cookie: cookie, "X-CSRF-Token": csrf, Origin: `http://127.0.0.1:${port}` };
  return {
    get: (p) => call(port, "GET", p, { headers }),
    send: (method, p, body) => call(port, method, p, { body, headers }),
  };
}

test("веб-панель: агент Codex заводится, правится, видит доступ с группами и убирается; доступ — только с кодом 2FA", async () => {
  const s = sandbox();
  let now = 1_900_000_000_000;
  const { secret } = beginEnrollment(s.env, { now });
  const key = base32Decode(secret);
  confirmEnrollment(s.env, totp(key, now / 1000), now);
  const code = () => { now += 30_000; return totp(key, now / 1000); };
  const { server, port } = await startServer({ env: s.env, port: 0, secret: SECRET, ...cleanPanelOptions(), clock: () => now });
  try {
    const api = await session(port);
    assert.equal((await api.send("POST", "/api/projects", { id: "alpha", workDir: join(s.root, "work") })).status, 403, "новый проект при 2FA — по коду");
    assert.equal((await api.send("POST", "/api/elevate", { code: code() })).status, 200);
    assert.equal((await api.send("POST", "/api/projects", { id: "alpha", workDir: join(s.root, "work") })).status, 200);
    assert.equal((await api.send("POST", "/api/elevate/end")).status, 200);
    const body = {
      id: "alpha-cx", engine: "codex", project: "alpha", purpose: "Художник", token: TOKEN, allowedUsers: ["111"],
      effort: "medium", sandbox: "workspace-write", networkAccess: true,
    };
    const unelevated = await api.send("POST", "/api/agents", body);
    assert.equal(unelevated.status, 403, "агент Codex с допущенными без кода 2FA не заводится");
    assert.equal(existsSync(join(s.root, "codex", "alpha-cx", "access.json")), false, "и ничего не записано");
    assert.equal((await api.send("POST", "/api/elevate", { code: code() })).status, 200);
    const created = await api.send("POST", "/api/agents", body);
    assert.equal(created.status, 200, created.text);
    assert.equal(created.text.includes(TOKEN), false, "токен не уходит обратно");
    const agent = created.json.agents.find((a) => a.id === "alpha-cx");
    assert.deepEqual(
      [agent.key, agent.engine, agent.tokenSet, agent.alive, agent.effort, agent.sandbox, agent.networkAccess, agent.stateDir],
      ["codex:alpha-cx", "codex", true, false, "medium", "workspace-write", true, join(s.root, "codex", "alpha-cx")],
    );
    assert.equal(agent.access.guard.state, "approved", "заведённый с кодом список — одобрен (вид codex-registry)");
    assert.ok(created.json.codex.models.length >= 1 && created.json.codex.efforts.includes("ultra"));

    const patched = await api.send("PATCH", "/api/agents/alpha-cx", { sandbox: "read-only", effort: "high" });
    assert.equal(patched.json.agents.find((a) => a.id === "alpha-cx").sandbox, "read-only");
    assert.equal((await api.send("PATCH", "/api/agents/alpha-cx", { sandbox: "nope" })).status, 400);

    assert.equal((await api.send("PUT", "/api/agents/alpha-cx/access/dm-policy", { policy: "pairing" })).status, 400, "спаривания у Codex нет");
    const group = await api.send("PUT", "/api/agents/alpha-cx/access/groups/-1001", {});
    assert.equal(group.status, 200, group.text);
    assert.deepEqual(Object.keys(readAccess(join(s.root, "codex", "alpha-cx")).groups), ["-1001"], "группа у Codex — с кодом 2FA");
    assert.equal((await api.send("DELETE", "/api/agents/alpha-cx/access/groups/-1001")).status, 200);
    const added = await api.send("POST", "/api/agents/alpha-cx/access/users", { userId: "222" });
    assert.deepEqual(added.json.allowFrom, ["111", "222"]);
    assert.equal(added.json.guard.state, "approved", "правка с кодом — сразу одобрена");

    // Режим изменения доступа кончился — список Codex снова не меняется.
    assert.equal((await api.send("POST", "/api/elevate/end")).status, 200);
    const late = await api.send("POST", "/api/agents/alpha-cx/access/users", { userId: "333" });
    assert.equal(late.status, 403, "без кода доступ агента Codex не расширить");
    assert.deepEqual(readAccess(join(s.root, "codex", "alpha-cx")).allowFrom, ["111", "222"]);
    // Аварийная остановка — без кода, и у Codex тоже.
    const killed = await api.send("PUT", "/api/agents/alpha-cx/access/dm-policy", { policy: "disabled" });
    assert.equal(killed.status, 200, killed.text);
    assert.equal(readAccess(join(s.root, "codex", "alpha-cx")).dmPolicy, "disabled");

    // Другой бот — по коду 2FA, как и расширение доступа.
    assert.equal((await api.send("PUT", "/api/agents/alpha-cx/token", { token: TOKEN.replace("CCC", "DDD") })).status, 403);
    assert.equal((await api.send("POST", "/api/elevate", { code: code() })).status, 200);
    const token = await api.send("PUT", "/api/agents/alpha-cx/token", { token: TOKEN.replace("CCC", "DDD") });
    assert.equal(token.status, 200);
    assert.equal(decryptLikeLauncher(join(s.root, "codex", "alpha-cx"), s.env), TOKEN.replace("CCC", "DDD"), "замена токена — тем же способом");

    // Живого агента убрать нельзя: супервизор потерял бы его из виду.
    mkdirSync(join(s.root, "codex", "alpha-cx", "state"), { recursive: true });
    writeFileSync(join(s.root, "codex", "alpha-cx", "state", "bridge.pid"), String(process.pid));
    assert.equal((await api.get("/api/state")).json.agents[0].alive, true, "живость — по state\\bridge.pid моста");
    // Итог проверки изоляции: ключи моста — на языке панели (здесь он не выбран — английский),
    // мост прежней версии оставил только русский текст — он и виден.
    const stateJson = join(s.root, "codex", "alpha-cx", "state", "state.json");
    const isolation = { at: "2026-12-04T00:00:00Z", ok: false, checked: 1, problems: ["запрещённый путь читается: C:\\x"] };
    writeFileSync(stateJson, JSON.stringify({ isolation: { ...isolation, issues: [{ key: "isolation.problem.denied_readable", params: { path: "C:\\x" } }] } }));
    assert.deepEqual((await api.get("/api/state")).json.agents[0].bridge.isolation.problems, ["a banned path is readable: C:\\x"]);
    writeFileSync(stateJson, JSON.stringify({ isolation }));
    assert.deepEqual((await api.get("/api/state")).json.agents[0].bridge.isolation.problems, ["запрещённый путь читается: C:\\x"]);
    // Группы: карточка «Чаты» получает chatRouting агента (режим у моста — общий), а режим
    // приватности бота, замеченный мостом (getMe), — подсказкой у групп.
    // Группа на паузе петли ботов — с тем, когда финальный ответ не ушёл; без паузы — не видна.
    writeFileSync(stateJson, JSON.stringify({ isolation, botPrivacy: true, groupLoops: {
      "grp-100": { loopPaused: true, loopReason: "x", droppedAt: "2026-12-27T10:00:00.000Z" }, "grp-200": { loopPaused: false }, "dm-5": { loopPaused: true },
    } }));
    const view = (await api.get("/api/state")).json.agents[0];
    assert.equal(view.bridge.groupPrivacy, true);
    assert.deepEqual(view.bridge.groupPauses, [{ chat: "-100", droppedAt: "2026-12-27T10:00:00.000Z" }]);
    assert.equal(view.chatRouting.mode, "shared");
    rmSync(stateJson);
    assert.equal((await api.send("DELETE", "/api/agents/alpha-cx")).status, 409);
    rmSync(join(s.root, "codex", "alpha-cx", "state", "bridge.pid"));
    const removed = await api.send("DELETE", "/api/agents/alpha-cx");
    assert.equal(removed.status, 200);
    assert.equal(removed.json.agents.length, 0);
    assert.equal(hasCodexToken(join(s.root, "codex", "alpha-cx"), { env: s.env }), true, "токен остаётся на диске");
  } finally {
    server.close();
    s.done();
  }
});

// --- сверка доступа (console-core/guard.mjs) для агентов Codex реестра ------------

function enrollAt(env, now) {
  const { secret } = beginEnrollment(env, { now });
  confirmEnrollment(env, totp(base32Decode(secret), now / 1000), now);
}

test("сверка доступа: Codex реестра — вид codex-registry; расширение в обход панели откатывается", async () => {
  const s = sandbox();
  try {
    let config = withProject(s);
    config = addAgent(config, { id: "alpha-cx", engine: "codex", project: "alpha" });
    saveConfig(config, s.path);
    const dir = join(s.root, "codex", "alpha-cx");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: ["111"], groups: {}, pending: {} }));
    // Перенесённый агент со старым agent.json и неперенесённый агент старой схемы.
    writeFileSync(join(dir, "agent.json"), JSON.stringify({ allowedUserId: "111" }));
    mkdirSync(join(s.root, "codex", "legacy-cx"), { recursive: true });
    writeFileSync(join(s.root, "codex", "legacy-cx", "agent.json"), JSON.stringify({ allowedUserId: "111" }));
    assert.deepEqual(listGuardedAgents(s.env).map((a) => `${a.kind}:${a.id}`).sort(), ["claude-chats:alpha-cx", "codex-registry:alpha-cx", "codex:legacy-cx"],
      "перенесённый агент сверяется по access.json, а не по мёртвому agent.json; профили чатов — как у Claude, на случай «сессии на чат»");

    enrollAt(s.env, Date.now());
    const before = await enforceAtLaunch("codex-registry", "alpha-cx", { env: s.env, dryRun: false });
    assert.equal(before.start, false, "неодобренный список при 2FA — агент не поднимается");
    writeApproval(s.env, "codex-registry", "alpha-cx", readProjection("codex-registry", "alpha-cx", { env: s.env }).projection, "test");
    assert.equal((await enforceAtLaunch("codex-registry", "alpha-cx", { env: s.env })).state, "approved");

    // Агент (или кто угодно) дописал постороннего в access.json.
    writeFileSync(join(dir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: ["111", "666"], groups: {}, pending: {} }));
    const drift = await enforceAtLaunch("codex-registry", "alpha-cx", { env: s.env, fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true }) }) });
    assert.equal(drift.state, "drift");
    assert.equal(drift.start, true, "поднимается — но со СТАРЫМ списком");
    assert.deepEqual(readAccess(dir).allowFrom, ["111"], "посторонний убран из файла до запуска моста");

    // Группа, дописанная в файл в обход панели, — расширение доступа: видна и откатывается так же.
    writeFileSync(join(dir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: ["111"], groups: { "-1001": { requireMention: true, allowFrom: ["111"] } }, pending: {} }));
    assert.match(accessStatus("codex-registry", "alpha-cx", { env: s.env }).changes.join(), /groups: «» → «\{"-1001"/);
    const groupDrift = await enforceAtLaunch("codex-registry", "alpha-cx", { env: s.env, fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true }) }) });
    assert.equal(groupDrift.state, "drift");
    assert.deepEqual(readAccess(dir).groups, {}, "группа убрана из файла до запуска моста");
  } finally { s.done(); }
});

test("сверка доступа: профили чатов (claude-chats) — строка и токен по движку агента, а не всегда Claude", () => {
  const s = sandbox();
  try {
    let config = withProject(s);
    config = addAgent(config, { id: "alpha-cx", engine: "codex", project: "alpha", chatRouting: { mode: "per-chat" } });
    config = addAgent(config, { id: "alpha-cl", engine: "claude", project: "alpha" });
    saveConfig(config, s.path);
    // .env Claude с тем же id у агента Codex — остаток прежнего движка: его бот агенту уже не принадлежит.
    for (const [id, token] of [["alpha-cx", "1:STALE"], ["alpha-cl", "2:OWN"]]) {
      mkdirSync(join(s.root, "claude", id), { recursive: true });
      writeFileSync(join(s.root, "claude", id, ".env"), `TELEGRAM_BOT_TOKEN=${token}\n`);
    }
    const rows = Object.fromEntries(listGuardedAgents(s.env).map((a) => [`${a.kind}:${a.id}`, a.rowKind]));
    assert.equal(rows["claude-chats:alpha-cx"], "codex-registry", "тревога профилей чатов агента Codex — на его строку");
    assert.equal(rows["claude-chats:alpha-cl"], "claude");
    assert.equal(rows["codex-registry:alpha-cx"], "codex-registry");
    const chatsFile = (id) => join(s.env.AGENT_CONSOLE_HOME, "agents", id, "chats.json");
    assert.equal(KINDS["claude-chats"].tokenFrom(chatsFile("alpha-cx"), s.env), "", "токен агента Codex передаёт лаунчер, чужой .env не берётся");
    assert.equal(KINDS["claude-chats"].tokenFrom(chatsFile("alpha-cl"), s.env), "2:OWN");
    assert.equal(KINDS["claude-chats"].tokenFrom(chatsFile("nobody"), s.env), "", "агента нет в реестре — токена нет");
  } finally { s.done(); }
});

test("перенос: одобренный список старой схемы переносится, только если это тот же человек", () => {
  const s = sandbox();
  try {
    let config = withProject(s);
    config = addAgent(config, { id: "same", engine: "codex", project: "alpha" });
    config = addAgent(config, { id: "other", engine: "codex", project: "alpha" });
    saveConfig(config, s.path);
    for (const [id, legacyUser, newUsers] of [["same", "111", ["111"]], ["other", "111", ["111", "222"]]]) {
      const dir = join(s.root, "codex", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "agent.json"), JSON.stringify({ allowedUserId: legacyUser }));
      writeFileSync(join(dir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: newUsers, groups: {}, pending: {} }));
    }
    assert.equal(carryCodexApproval("same", { env: s.env }).carried, false, "без 2FA переносить нечего");
    enrollAt(s.env, Date.now());
    for (const id of ["same", "other"]) writeApproval(s.env, "codex", id, readProjection("codex", id, { env: s.env, dir: join(s.root, "codex", id) }).projection, "test");
    assert.equal(carryCodexApproval("same", { env: s.env }).carried, true);
    assert.equal(accessStatus("codex-registry", "same", { env: s.env }).state, "approved");
    assert.equal(carryCodexApproval("other", { env: s.env }).carried, false, "второй человек — не тот же список: нужен владелец");
    assert.equal(accessStatus("codex-registry", "other", { env: s.env }).state, "unapproved");
  } finally { s.done(); }
});

test("«Запустить всех» нет: ни в каталоге действий, ни в командах супервизора", () => {
  assert.equal(PANEL_ACTIONS.some((a) => a.id === "start-all"), false);
  assert.throws(() => validateCommand({ action: "start-all" }), /неизвестное действие/);
});

// Модель агента Claude хранится и в реестре, и в model.txt (его читает лаунчер). Смена
// одного реестра не действовала: агенты оставались на прежней модели (06.11.2026).
test("смена модели агента Claude доезжает до model.txt; новый агент — на Opus", async () => {
  const { setAgentModel, agentStateDir, DEFAULT_CLAUDE_MODEL } = await import("../console-core/index.mjs");
  const s = sandbox();
  try {
    saveConfig(addAgent(withProject(s), { id: "alpha-dev", project: "alpha" }), s.path);
    assert.equal(DEFAULT_CLAUDE_MODEL, "claude-opus-5-6");
    assert.equal(loadConfig(s.path).agents[0].defaultModel, "claude-opus-5-6");
    const dir = agentStateDir("alpha-dev", s.env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "model.txt"), "claude-sonnet-5-5");
    setAgentModel("alpha-dev", "claude-fable-5-2", { env: s.env, path: s.path });
    assert.equal(readFileSync(join(dir, "model.txt"), "utf8"), "claude-fable-5-2");
    assert.equal(loadConfig(s.path).agents[0].defaultModel, "claude-fable-5-2");
  } finally { s.done(); }
});
