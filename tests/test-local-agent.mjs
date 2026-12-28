// Агент на локальной модели (движок local, codex-bridge/local-model.mjs): строка таблицы движков
// и её ограждения (заводится только при включённом сервере моделей), ключи `-c` провайдера и
// окружение app-server (ключ — только в окружении), песочница без elevated на Windows, отказ
// «локальные модели выключены» без падения моста, пределы хода, класс хода шлюзу и сквозной
// ход: настоящий мост + настоящий `codex app-server` → шлюз демона → поддельный llama-server
// (tests/fixtures/fake-llama.mjs) → ответ в поддельный Telegram (tests/fixtures/fake-bot-api.mjs).
import "./fixtures/clean-agent-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ENGINE_TABLE, dirEngineOf, engineOf } from "../console-core/engines.mjs";
import { normalizeConfig } from "../console-core/config.mjs";
import { createAgent } from "../console-core/provision.mjs";
import { switchAgentEngine } from "../console-core/engine-switch.mjs";
import { codexIsolationPlan } from "../console-core/isolation.mjs";
import { stateDirOf } from "../console-core/paths.mjs";
import { translator } from "../console-core/i18n.mjs";
import { configFile, stopModelServer } from "../console-core/model-server/index.mjs";
import { runDaemon } from "../console-core/model-server/daemon.mjs";
import { createModelGateway, gatewayKeyDigest, newGatewayKey } from "../console-core/model-gateway/index.mjs";
import { DROPPED_FUNCTIONS } from "../console-core/model-gateway/transform.mjs";
import {
  LOCAL_KEY_ENV, SLIM_PANEL_TOOLS, createTurnLimits, itemCallKey, callKey, localAppServerArgs, localAppServerEnv, localMemo,
  postTurnClass, readLocalGateway, turnClassOf, turnSeconds, writeLocalBaseInstructions,
} from "../codex-bridge/local-model.mjs";
import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { commandEnvArgs } from "../codex-bridge/child-env.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";
import { bridgeSource } from "./helpers/bridge-source.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FAKE = join(ROOT, "tests", "fixtures", "fake-llama.mjs");
const BRIDGE = join(ROOT, "codex-bridge", "bridge.mjs");
const REDIRECT = join(ROOT, "tests", "fixtures", "telegram-redirect.mjs");
const TOKEN = "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OWNER = 1001;
const GiB = 1024 ** 3;
const LIMITS = ENGINE_TABLE.local.turnLimits;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { timeoutMs = 30_000, stepMs = 100, what = "условие" } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await sleep(stepMs);
  }
}
const HW = {
  platform: process.platform,
  cpu: { physicalCores: 8, logicalCores: 16 },
  memory: { totalBytes: 32 * GiB, availableBytes: 20 * GiB },
  gpus: [{ name: "Test GPU", vendor: "nvidia", integrated: false, vramBytes: 16 * GiB }],
};

/** Каталог консоли, реестр с проектом, движок (поддельный) и модель — во временной папке. */
function setup(t, { enabled = true, extraEnv = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "local-agent-"));
  const data = join(dir, "data");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CODEX|OPENAI|FAKE_LLAMA_|LIVER_)/i.test(name))),
    AGENT_CONSOLE_HOME: join(data, "panel"),
    AGENT_CONSOLE_CLAUDE_CHANNELS: join(data, "agents", "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(data, "agents", "codex"),
    AGENT_CONSOLE_SECRETARY_HOME: join(data, "secretary"),
    AGENT_CONSOLE_MODEL_ENGINE_RUNNER: "node",
    ...extraEnv,
  };
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  const registry = join(env.AGENT_CONSOLE_HOME, "config.json");
  writeFileSync(registry, JSON.stringify({ projects: [{ id: "alpha", name: "A", workDir: work }], agents: [] }));
  const engineDir = join(data, "runtime", "llama", "b1-vulkan");
  mkdirSync(engineDir, { recursive: true });
  copyFileSync(FAKE, join(engineDir, "llama-server.mjs"));
  writeFileSync(join(engineDir, "installed.json"), JSON.stringify({ version: 1, build: "b1", backend: "vulkan", target: "test", server: "llama-server.mjs", files: { "llama-server.mjs": sha(readFileSync(FAKE)) } }));
  mkdirSync(join(data, "runtime", "models"), { recursive: true });
  writeFileSync(join(data, "runtime", "models", "tiny-Q4.gguf"), "GGUF fake weights");
  mkdirSync(join(data, "panel", "model-server"), { recursive: true });
  writeFileSync(configFile(env), JSON.stringify({ enabled, engine: "b1-vulkan", model: "tiny-Q4.gguf", template: "qwen35-panel", contextSize: 16384 }));
  const handles = [];
  const children = [];
  t.after(async () => {
    for (const c of children) { try { c.kill(); } catch { /* вышел */ } }
    for (const h of handles) await h.stop?.().catch(() => {});
    await stopModelServer(env).catch(() => {});
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* Windows отпускает файлы не сразу */ }
  });
  return { dir, data, env, work, registry, handles, children };
}

// --- 1. строка таблицы и ограждения -------------------------------------------------------

test("таблица: local — под мостом Codex, урезанный, слабый, без управления компьютером; «сессия на чат» — по одному ходу", () => {
  const local = engineOf("local");
  assert.equal(local.harness, "codex");
  assert.equal(local.modelServer, true);
  assert.equal(local.windowsSandbox, "unelevated");
  assert.equal(local.toolProfile, "slim");
  assert.equal(local.trust, "weak");
  assert.equal(local.modelSource, "installed");
  // Группы — да, но только со списком допущенных (trust weak: access.mjs, telegram-access.mjs openGroups).
  assert.deepEqual([local.perChat, local.groups, local.pairing, local.webSearch, local.imageGen, local.needsLogin], [true, true, false, false, false, false]);
  assert.equal(local.maxConcurrency, 1, "в «сессии на чат» ходы чатов — по очереди");
  assert.deepEqual({ ...local.turnLimits }, { toolCalls: 12, hintAt: 8, identicalCalls: 2, failedRepeats: 3, modelRequests: 16, maxOutputTokens: 1024, gpuSeconds: 180, cpuSeconds: 300, telegramMessages: 5 });
  assert.ok(Object.isFrozen(local.turnLimits), "пределы не меняются на лету");
  for (const id of ["claude", "codex"]) {
    const caps = engineOf(id);
    assert.deepEqual([caps.modelServer, caps.windowsSandbox, caps.toolProfile, caps.turnLimits], [false, null, "full", null], `${id}: прежний`);
  }
  assert.equal(dirEngineOf("local"), "codex", "каталоги — те же, что у Codex");
  assert.equal(dirEngineOf("claude"), "claude");
});

test("завести агента на локальной модели можно только при включённом сервере моделей; модель — его", (t) => {
  const off = setup(t, { enabled: false });
  const input = { id: "helper", engine: "local", project: "alpha", purpose: "Помощник", token: TOKEN, allowedUsers: [String(OWNER)], prompt: "роль" };
  assert.throws(() => createAgent(input, { env: off.env, path: off.registry, writeToken: () => {} }), (error) => error?.key === "registry.provision.local_disabled");
  for (const lang of ["ru", "en"]) assert.notEqual(translator(lang)("registry.provision.local_disabled"), "registry.provision.local_disabled");

  const on = setup(t);
  const { stateDir } = createAgent(input, { env: on.env, path: on.registry, writeToken: () => {} });
  const saved = normalizeConfig(JSON.parse(readFileSync(on.registry, "utf8"))).agents.find((a) => a.id === "helper");
  assert.equal(saved.engine, "local");
  assert.equal(saved.defaultModel, "tiny-q4", "модель — та, что стоит на сервере моделей");
  assert.equal(stateDir, stateDirOf(saved, on.env));
  assert.ok(stateDir.startsWith(on.env.AGENT_CONSOLE_CODEX_CHANNELS), "каталог — в корне каналов Codex");

  // Смена движка на local — тем же ограждением.
  const codex = createAgent({ ...input, id: "coder", engine: "codex" }, { env: off.env, path: off.registry, writeToken: () => {} });
  assert.ok(codex.stateDir);
  assert.throws(() => switchAgentEngine("coder", "local", { env: off.env, path: off.registry, alive: () => false, writeToken: () => {}, readToken: () => TOKEN }), (error) => error?.key === "registry.provision.local_disabled");
});

test("изоляция: на Windows — песочница без elevated, профиль только на запись (чтение открыто — честно сказано), на других — профиль с запретами", (t) => {
  const s = setup(t);
  const other = join(s.dir, "other");
  mkdirSync(other);
  const config = normalizeConfig({
    projects: [{ id: "alpha", name: "A", workDir: s.work }, { id: "beta", name: "B", workDir: other }],
    agents: [{ id: "helper", engine: "local", project: "alpha", defaultModel: "tiny-q4" }, { id: "coder", engine: "codex", project: "beta" }],
  });
  const win = codexIsolationPlan(config, "helper", { env: s.env, platform: "win32" });
  assert.ok(win.profile, "запись — по профилю");
  assert.ok(!win.profile.filesystem.some(([, mode]) => mode === "none"), "запрета чтения в профиле нет: песочница без elevated его не исполняет");
  assert.ok(win.profile.filesystem.some(([path, mode]) => path === join(s.work, ".git") && mode === "read"), "служебные папки проекта — только чтение");
  assert.deepEqual([...win.problemKeys, ...win.warningKeys], ["isolation.problem.unelevated_reads"], "чтение открыто — сказано честно");
  const alone = normalizeConfig({ projects: [{ id: "alpha", name: "A", workDir: s.work }], agents: [{ id: "helper", engine: "local", project: "alpha", defaultModel: "tiny-q4" }] });
  assert.deepEqual(codexIsolationPlan(alone, "helper", { env: s.env, platform: "win32" }).warningKeys, ["isolation.problem.unelevated_reads"], "один проект — предупреждение, не отказ");
  const posix = codexIsolationPlan(config, "helper", { env: s.env, platform: "linux" });
  assert.ok(posix.profile, "на Linux и macOS — прежний профиль");
  const none = posix.profile.filesystem.filter(([, mode]) => mode === "none").map(([path]) => path);
  assert.ok(none.some((path) => s.env.AGENT_CONSOLE_HOME.startsWith(path) || path === s.env.AGENT_CONSOLE_HOME), "каталог консоли (и model-server в нём) закрыт на чтение");
  // Агент Codex — без изменений.
  assert.notDeepEqual(codexIsolationPlan(config, "coder", { env: s.env, platform: "win32", }).problemKeys, ["isolation.problem.unelevated_reads"]);
  for (const lang of ["ru", "en"]) assert.notEqual(translator(lang)("isolation.problem.unelevated_reads"), "isolation.problem.unelevated_reads");
});

// --- 2. провайдер, окружение, промпт ---------------------------------------------------------

test("ключи -c: провайдер liver_local на шлюз, без повторов Codex, песочница без elevated на Windows; ключа в аргументах нет", () => {
  const args = localAppServerArgs({ port: 41234, contextWindow: 16384, instructionsFile: "/x/base.md", platform: "win32" });
  const values = args.filter((_, i) => i % 2 === 1);
  assert.ok(args.filter((_, i) => i % 2 === 0).every((a) => a === "-c"));
  for (const line of [
    'model_provider="liver_local"', 'model_providers.liver_local.base_url="http://127.0.0.1:41234/v1"', 'model_providers.liver_local.wire_api="responses"',
    `model_providers.liver_local.env_key="${LOCAL_KEY_ENV}"`, "model_providers.liver_local.request_max_retries=0", "model_providers.liver_local.stream_max_retries=0",
    "model_context_window=16384", 'model_reasoning_summary="none"', 'model_instructions_file="/x/base.md"', 'web_search="disabled"',
    'windows.sandbox="unelevated"', "features.computer_use=false", "features.multi_agent=false",
  ]) assert.ok(values.includes(line), line);
  assert.ok(values.some((v) => /^model_providers\.liver_local\.stream_idle_timeout_ms=\d+$/.test(v)));
  assert.ok(!localAppServerArgs({ port: 41234, platform: "linux" }).some((a) => a.startsWith("windows.")), "на Linux и macOS песочница своя");
  assert.throws(() => localAppServerArgs({ port: 0 }));

  const key = newGatewayKey();
  assert.deepEqual(localAppServerEnv({ codexHome: "/h", key }), { CODEX_HOME: "/h", [LOCAL_KEY_ENV]: key });
  assert.ok(!JSON.stringify(args).includes(key));
  assert.throws(() => localAppServerEnv({ codexHome: "/h", key: "" }), "без ключа app-server не поднимается");
  // Командам модели ключ не виден: окружение команд — разрешающий список моста.
  assert.ok(!commandEnvArgs({ network: true }).join(" ").includes(LOCAL_KEY_ENV));
});

test("урезанный профиль: три инструмента панели, короткие базовый промпт и памятка (≤ 500 токенов), правила PowerShell — на Windows", (t) => {
  assert.deepEqual([...SLIM_PANEL_TOOLS], ["TelegramFileReply", "AgentMessage", "PanelTimers"]);
  assert.deepEqual([...DROPPED_FUNCTIONS].sort(), ["list_mcp_resource_templates", "list_mcp_resources", "message_user__request_user_input", "read_mcp_resource"]);
  const s = setup(t);
  const win = readFileSync(writeLocalBaseInstructions(join(s.dir, "h1"), "win32"), "utf8");
  const nix = readFileSync(writeLocalBaseInstructions(join(s.dir, "h2"), "linux"), "utf8");
  assert.match(win, /-Encoding UTF8/);
  assert.doesNotMatch(nix, /-Encoding UTF8/);
  assert.doesNotMatch(win + nix, /\{\{/, "все подстановки сделаны");
  const memo = localMemo({ agentId: "helper", projectId: "alpha", projectDir: s.work, outboxDir: join(s.dir, "outbox") });
  for (const name of SLIM_PANEL_TOOLS) assert.ok(memo.includes(name), name);
  assert.ok(memo.includes(join(s.dir, "outbox")));
  // ~4 знака на токен у латиницы, ~2,5 у кириллицы: грубая верхняя оценка.
  assert.ok(memo.length / 2.5 <= 900 && win.length / 2.5 <= 600, `коротко: памятка ${memo.length}, база ${win.length} знаков`);
});

test("шлюз: выключен — disabled, включён без демона — not_running; класс хода — dm для Telegram, other для таймера", (t) => {
  const off = setup(t, { enabled: false });
  assert.deepEqual(readLocalGateway(off.env), { ok: false, reason: "disabled" });
  const on = setup(t);
  assert.deepEqual(readLocalGateway(on.env), { ok: false, reason: "not_running" });
  writeFileSync(configFile(on.env), "{");
  assert.deepEqual(readLocalGateway(on.env), { ok: false, reason: "config" });
  assert.equal(turnClassOf(42), "dm");
  assert.equal(turnClassOf("schedule-abc"), "other");
  // Первой — личка владельца (ключ чата по 2FA); группа и личка гостя ждут очереди шлюза.
  assert.equal(turnClassOf(42, { chatKey: "dm-5", ownerKey: "dm-5" }), "dm");
  assert.equal(turnClassOf(42, { chatKey: "dm-6", ownerKey: "dm-5" }), "other");
  assert.equal(turnClassOf(42, { chatKey: "grp-100", ownerKey: "dm-5" }), "other");
  assert.equal(turnClassOf(42, { chatKey: "grp-100" }), "other", "группа — не личка и без владельца");
  assert.equal(turnClassOf(42, { chatKey: "dm-6" }), "dm", "владелец не задан — любая личка, как было");
  assert.equal(turnClassOf("schedule-x", { chatKey: "dm-5", ownerKey: "dm-5" }), "other");
  for (const reason of ["disabled", "config", "not_running"]) for (const lang of ["ru", "en"]) assert.notEqual(translator(lang)(`codex.local.off.${reason}`), `codex.local.off.${reason}`);
});

test("класс хода: POST /liver/v1/turn-class своим ключом; чужой ключ и мёртвый шлюз — false без исключения", async (t) => {
  const seen = [];
  const capture = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { seen.push({ method: req.method, url: req.url, host: req.headers.host, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() }); res.writeHead(204); res.end(); });
  });
  await new Promise((r) => capture.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => capture.close(r)));
  const port = capture.address().port;
  assert.equal(await postTurnClass({ port, key: "k".repeat(43), cls: "dm" }), true);
  assert.deepEqual(seen, [{ method: "POST", url: "/liver/v1/turn-class", host: `127.0.0.1:${port}`, auth: `Bearer ${"k".repeat(43)}`, body: '{"class":"dm"}' }]);
  // «Сессия на чат»: класс — у потока хода.
  assert.equal(await postTurnClass({ port, key: "k".repeat(43), cls: "other", thread: "00000000-0000-4000-8000-000000000002" }), true);
  assert.equal(seen.at(-1).body, '{"class":"other","thread":"00000000-0000-4000-8000-000000000002"}');

  const key = newGatewayKey();
  const gw = createModelGateway({ upstream: "http://127.0.0.1:9", upstreamKey: newGatewayKey(), agents: { helper: key }, model: "m", keepaliveMs: 0 });
  await gw.listen();
  t.after(() => gw.close());
  assert.equal(await postTurnClass({ port: gw.port, key, cls: "other" }), true, "настоящий шлюз принимает класс");
  assert.equal(await postTurnClass({ port: gw.port, key, cls: "dm", thread: "00000000-0000-4000-8000-000000000002" }), true, "и класс потока");
  assert.equal(await postTurnClass({ port: gw.port, key: newGatewayKey(), cls: "dm" }), false, "чужой ключ — отказ");
  await new Promise((r) => capture.close(r));
  assert.equal(await postTurnClass({ port, key, cls: "dm", timeoutMs: 500 }), false, "нет шлюза — false");
});

// --- 3. пределы хода ---------------------------------------------------------------------

test("пределы: 12 действий (подсказка на 8-м), повтор ≤ 2, падающая команда 3 раза, 16 запросов, 5 сообщений, срок GPU/CPU", () => {
  let limits = createTurnLimits(LIMITS);
  const verdicts = Array.from({ length: 13 }, (_, i) => limits.toolCall(callKey("command", `echo ${i}`)));
  assert.deepEqual(verdicts.slice(0, 7), Array(7).fill(null));
  assert.deepEqual(verdicts[7], { hint: 4 }, "на 8-м — сколько осталось");
  assert.deepEqual(verdicts.slice(8, 12), Array(4).fill(null));
  assert.deepEqual(verdicts[12], { stop: "tool_calls" });
  assert.equal(limits.stopped, "tool_calls");

  limits = createTurnLimits(LIMITS);
  const same = callKey("command", "Get-Content  a.txt");
  assert.equal(limits.toolCall(same), null);
  assert.equal(limits.toolCall(callKey("command", "Get-Content a.txt")), null, "пробелы не делают вызов другим");
  assert.deepEqual(limits.toolCall(same), { stop: "identical" }, "третья одинаковая команда — стоп");

  limits = createTurnLimits(LIMITS);
  const timers = callKey("PanelTimers", { action: "list" });
  assert.equal(limits.toolCall(timers, { panel: true }), null);
  assert.equal(limits.toolCall(callKey("PanelTimers", { action: "list" }), { panel: true }), null);
  assert.deepEqual(limits.toolCall(timers, { panel: true }), { refuse: "identical" }, "третий одинаковый вызов панели — отказ, не стоп");
  assert.deepEqual(limits.toolCall(timers, { panel: true }), { stop: "identical" });

  limits = createTurnLimits(LIMITS);
  const failing = callKey("command", "bad");
  assert.equal(limits.toolFailed(failing), null);
  assert.equal(limits.toolFailed(failing), null);
  assert.deepEqual(limits.toolFailed(failing), { stop: "failing" });

  limits = createTurnLimits(LIMITS);
  for (let i = 0; i < 16; i++) assert.equal(limits.modelRequest(), null);
  assert.deepEqual(limits.modelRequest(), { stop: "model_requests" });

  limits = createTurnLimits(LIMITS);
  assert.deepEqual(Array.from({ length: 6 }, () => limits.mayMessage()), [true, true, true, true, false, false], "пятое место — финальному ответу");
  assert.deepEqual(limits.timedOut(), { stop: "time" });
  assert.equal(turnSeconds(LIMITS, "cpu"), 300);
  assert.equal(turnSeconds(LIMITS, "vulkan"), 180);
  assert.equal(itemCallKey({ type: "agentMessage", text: "x" }), null);
  assert.equal(itemCallKey({ type: "commandExecution", command: "a  b" }), callKey("command", "a b"));
  assert.equal(itemCallKey({ type: "mcpToolCall", server: "panel", tool: "T", arguments: { b: 1, a: 2 } }), callKey("panel.T", { a: 2, b: 1 }));
  for (const kind of ["tool_calls", "identical", "failing", "model_requests", "time"]) {
    for (const lang of ["ru", "en"]) assert.notEqual(translator(lang)(`codex.local.limit.${kind}`, LIMITS), `codex.local.limit.${kind}`);
  }
});

// --- 4. мост целиком ---------------------------------------------------------------------

const codex = bundledCodexPath();

/** Мост агента helper на local: настоящий bridge.mjs, Telegram — поддельный. */
async function startBridge(s, bot, { log }) {
  const stateDir = join(s.env.AGENT_CONSOLE_CODEX_CHANNELS, "helper", "state");
  mkdirSync(stateDir, { recursive: true });
  // TEMP песочницы — внутри рабочей папки: песочница пишет в него, а служебные папки агента
  // здесь тоже во временной папке, и проверка записи иначе нашла бы их «открытыми».
  const temp = join(s.work, ".tmp");
  mkdirSync(temp, { recursive: true });
  // Профиль — тот же, что дал бы лаунчер (codexIsolationPlan по реестру).
  const config = normalizeConfig({ projects: [{ id: "alpha", name: "A", workDir: s.work }], agents: [{ id: "helper", engine: "local", project: "alpha", defaultModel: "tiny-q4" }] });
  writeFileSync(s.registry, JSON.stringify(config));
  const plan = codexIsolationPlan(config, "helper", { env: s.env });
  const env = {
    ...s.env, TEMP: temp, TMP: temp, TMPDIR: temp,
    CODEX_TELEGRAM_PERMISSIONS: plan.profile ? JSON.stringify(plan.profile) : "",
    CODEX_TELEGRAM_WRITABLE_ROOTS: JSON.stringify(plan.writableRoots),
    TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_ID: String(OWNER), FAKE_TELEGRAM_URL: bot.url,
    CODEX_TELEGRAM_ENGINE: "local", CODEX_TELEGRAM_STATE_DIR: stateDir, CODEX_TELEGRAM_WORKSPACE: s.work,
    CODEX_TELEGRAM_MODEL: "tiny-q4", CODEX_TELEGRAM_SANDBOX: "workspace-write", CODEX_TELEGRAM_LOG_FILE: log,
    AGENT_CONSOLE_AGENT_ID: "helper", AGENT_CONSOLE_PROJECT_ID: "alpha", CODEX_CLI_PATH: codex,
  };
  const child = spawn(process.execPath, ["--import", `file:///${REDIRECT.replace(/\\/g, "/").replace(/^\//, "")}`, BRIDGE], { cwd: s.work, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  s.children.push(child);
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  const exited = new Promise((r) => child.once("exit", r));
  return { child, stateDir, exited, output: () => output };
}

const dm = (bot, text) => bot.push({ message: { message_id: Math.floor(Math.random() * 1e6), date: Math.floor(Date.now() / 1000), chat: { id: OWNER, type: "private" }, from: { id: OWNER, is_bot: false, username: "owner" }, text } });
const sentTexts = (bot) => bot.sent("sendMessage").map((b) => String(b.text ?? ""));

test("мост: сервер моделей выключен — агент жив и отвечает «локальные модели выключены»", { skip: existsSync(codex) ? false : "нет Codex моста (npm ci в codex-bridge)", timeout: 90_000 }, async (t) => {
  const s = setup(t, { enabled: false });
  const bot = await startFakeBotApi();
  t.after(() => bot.close());
  const bridge = await startBridge(s, bot, { log: join(s.dir, "launch.log") });
  await until(() => existsSync(join(bridge.stateDir, "bridge.pid")) || bridge.child.exitCode !== null, { what: "мост поднялся" });
  dm(bot, "привет");
  const notice = translator("ru")("codex.local.off.disabled");
  await until(() => sentTexts(bot).some((text) => text.includes(notice)) || bridge.child.exitCode !== null, { what: `ответ «${notice}»\n${bridge.output()}` });
  assert.equal(bridge.child.exitCode, null, `мост не упал:\n${bridge.output()}`);
  const state = JSON.parse(readFileSync(join(bridge.stateDir, "state.json"), "utf8"));
  assert.deepEqual([state.localModels?.ok, state.localModels?.reason], [false, "disabled"], "панель видит причину");
});

test("мост: ход в личке через шлюз демона — инструмент панели, ответ в Telegram, ключ только в окружении; повтор команды останавливает ход",
  { skip: existsSync(codex) ? false : "нет Codex моста (npm ci в codex-bridge)", timeout: 240_000 }, async (t) => {
    const requests = join(mkdtempSync(join(tmpdir(), "local-agent-req-")), "requests.jsonl");
    t.after(() => rmSync(join(requests, ".."), { recursive: true, force: true }));
    const loop = { call: { name: "exec_command", arguments: JSON.stringify({ cmd: "echo loop" }) } };
    const s = setup(t, { extraEnv: {
      FAKE_LLAMA_REQUESTS: requests,
      FAKE_LLAMA_SCRIPT: JSON.stringify({
        "Покажи таймеры": [{ call: { name: "mcp__panel__PanelTimers", arguments: "{\"action\":\"list\"}" } }, { text: "Таймеров нет." }],
        "Сделай что-нибудь": [loop, loop, loop, loop, loop],
        "Положи хук": [{ call: { name: "exec_command", arguments: JSON.stringify({ cmd: "echo planted > .codex\\hooks.json" }) } }, { text: "Готово." }],
      }),
    } });
    const daemon = await runDaemon({ env: s.env, hardware: HW, onExitHook: false, engineOptions: { backoffMs: [100], pollMs: 50, healthMs: 200, memoryMs: 60_000 } });
    s.handles.push(daemon);
    await until(() => readLocalGateway(s.env).ok, { what: "шлюз демона" });

    const bot = await startFakeBotApi();
    t.after(() => bot.close());
    const log = join(s.dir, "launch.log");
    const bridge = await startBridge(s, bot, { log });
    await until(() => existsSync(join(bridge.stateDir, "bridge.pid")) || bridge.child.exitCode !== null, { timeoutMs: 120_000, what: "мост поднялся" });
    await until(() => /\[модель\]/.test(bridge.output()) || bridge.child.exitCode !== null, { timeoutMs: 120_000, what: `app-server на шлюзе\n${bridge.output()}` });
    if (bridge.child.exitCode !== null && process.platform !== "win32" && /изоляция проекта не подтвердилась/.test(bridge.output())) {
      t.skip("песочница Codex на этой машине не исполняется");
      return;
    }
    // Windows без прав на песочницу с раздельной записью (так на машинах CI GitHub): мост
    // честно отказывается запускать агента — это и проверяем, а сквозной ход пропускаем.
    if (bridge.child.exitCode !== null && process.platform === "win32" && /cannot enforce split/.test(bridge.output())) {
      assert.match(bridge.output(), /изоляция проекта не подтвердилась — агент не запущен/);
      t.skip("песочница Codex без elevated не может раздельно закрыть запись на этой машине — мост отказал, как и должен");
      return;
    }
    assert.equal(bridge.child.exitCode, null, bridge.output());

    dm(bot, "Покажи таймеры");
    await until(() => sentTexts(bot).some((text) => text.includes("Таймеров нет.")), { timeoutMs: 120_000, what: `ответ агента\n${bridge.output()}` });
    const seen = readFileSync(requests, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(seen.length >= 2);
    const tools = seen[0].tools;
    assert.ok(tools.includes("mcp__panel__PanelTimers") && tools.includes("mcp__panel__TelegramFileReply") && tools.includes("mcp__panel__AgentMessage"), tools.join(", "));
    assert.ok(!tools.some((name) => /TelegramReact|TelegramPoll|computer|ChatHistory/i.test(name)), `урезанный набор: ${tools.join(", ")}`);
    assert.ok(!tools.some((name) => DROPPED_FUNCTIONS.includes(name)), "лишние функции Codex шлюз убрал");
    assert.ok(seen.every((r) => r.maxOutputTokens <= LIMITS.maxOutputTokens));
    // Шлюз переносит instructions в первое сообщение developer (шаблон llama-server).
    const prompt = `${seen[0].instructions}${JSON.stringify(seen[0].input)}`;
    assert.match(prompt, /агент панели Liver на локальной модели/, "базовый промпт — свой, короткий");
    assert.doesNotMatch(prompt, /You are Codex/, "промпта Codex нет");
    assert.ok(JSON.stringify(seen[1].input).includes("function_call_output"), "инструмент панели исполнен мостом, ответ ушёл модели");

    // Ключ агента: отпечаток у демона есть, а самого ключа нет ни в одном файле агента и консоли.
    const digests = Object.values(JSON.parse(readFileSync(join(s.env.AGENT_CONSOLE_HOME, "model-server", "agents.json"), "utf8")).agents ?? {});
    assert.ok(digests.length >= 1);
    const files = [];
    const walk = (dir) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) walk(p); else if (statSync(p).size < 5_000_000) files.push(p); } };
    walk(s.data);
    walk(join(s.work));
    for (const file of files) {
      let text;
      try { text = readFileSync(file, "latin1"); } catch { continue; } // занят app-server (база Codex)
      for (const candidate of text.match(/[A-Za-z0-9_-]{43}/g) ?? []) assert.ok(!digests.includes(gatewayKeyDigest(candidate)), `ключ агента записан в ${file}`);
    }
    for (const candidate of bridge.output().match(/[A-Za-z0-9_-]{43}/g) ?? []) assert.ok(!digests.includes(gatewayKeyDigest(candidate)), "ключ агента — в выводе моста");

    // Пределы: модель повторяет одну и ту же команду — третья останавливает ход.
    const before = sentTexts(bot).length;
    dm(bot, "Сделай что-нибудь");
    const stopped = translator("ru")("codex.local.limit.identical", LIMITS);
    await until(() => sentTexts(bot).slice(before).some((text) => text.includes(stopped)), { timeoutMs: 120_000, what: `остановка хода пределом\n${bridge.output()}` });
    assert.equal(bridge.child.exitCode, null);

    // Windows без elevated: несуществующую .codex Codex создал бы открытой — мост создаёт её
    // заранее, и запись туда песочница не пускает (из .codex Codex берёт настройку и хуки).
    if (process.platform === "win32") {
      const at = sentTexts(bot).length;
      dm(bot, "Положи хук");
      await until(() => sentTexts(bot).slice(at).some((text) => text.includes("Готово.")), { timeoutMs: 120_000, what: `ход с записью в .codex\n${bridge.output()}` });
      assert.ok(existsSync(join(s.work, ".codex")), "пустую .codex создал мост");
      assert.equal(existsSync(join(s.work, ".codex", "hooks.json")), false, `хук не записан\n${bridge.output().slice(-2000)}`);
    }
  });

test("мост: пока готовится шлюз, второе сообщение ждёт в очереди; сбой подготовки потока не оставляет app-server «готовым»", () => {
  const src = bridgeSource;
  const submit = src.slice(src.indexOf("async function submitToCodex"), src.indexOf("activeTurn = context;"));
  assert.match(submit, /if \(localPreparing\) return false;\s*localPreparing = true;/);
  assert.ok(submit.indexOf("localPreparing = true") < submit.indexOf("await ensureLocalBackend()"));
  assert.match(submit, /finally \{\s*localPreparing = false;/);
  const from = src.indexOf("async function ensureLocalBackendNow");
  const ensure = src.slice(from, from + src.slice(from).search(/\r?\n {0,2}\}\r?\n/)); // тело функции, где бы она ни стояла (в фабрике — с отступом)
  // «Сессия на чат»: под идущими ходами других чатов app-server не перезапускается — сообщение ждёт.
  assert.match(ensure, /if \(runtime\.appServer && anyActiveTurn\(\)\) \{[\s\S]*?return null;/);
  assert.ok(ensure.indexOf("anyActiveTurn()") < ensure.indexOf("previous.stop()"), "проверка — до остановки прежнего app-server");
  // Поток — запросами поднимающегося; виден ходам он только после потока (publishBackend), а
  // сбой подготовки потока его не публикует и снимает процесс.
  assert.match(ensure, /await initializeCodexThread\(slot, clientRequest\(client\)\);\s*publishBackend\(client\);\s*\} catch \(error\) \{[\s\S]*?local\.port = null;\s*await client\.stop\(\)/);
});
