// Таблица возможностей движков (console-core/engines.json, engines.mjs и panel/engines.ps1).
//
// Держит четыре вещи:
//   1. форму таблицы: у каждого движка все поля и только они, типы и значения из допустимых;
//   2. что значения claude и codex — ровно то поведение, что было до таблицы (каждое
//      поле сверено с тем местом, которое по нему решает);
//   3. что неизвестный движок отвергается во входных точках, а не становится Claude;
//   4. что PowerShell-сторона отвечает теми же значениями, а нового сравнения
//      `engine === "codex"` мимо таблицы в коде не появилось.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  DEFAULT_ENGINE, ENGINES, EngineError, ENGINE_FIELDS, ENGINE_TABLE, engineIdOf, engineOf, engineTableForPage, guardKindOf, guardKindsOf,
  chatsDirOf, isEngine, knownEngine, perChatAgent, routerStatusPath,
} from "../console-core/engines.mjs";
import {
  CODEX_EFFORTS, CODEX_FIELDS, DEFAULT_CLAUDE_MODEL, DEFAULT_CODEX_MODEL, ENGINES as CONFIG_ENGINES, addAgent, checkChatRouting, defaultModelFor,
  effortIssue, emptyConfig, modelIssue, normalizeConfig, promptTemplate, updateAgent, validateConfig,
} from "../console-core/config.mjs";
import { CODEX_DM_POLICIES, DM_POLICIES, checkAccessForEngine, readAccess } from "../console-core/access.mjs";
import { chatLogRoot } from "../console-core/chat-log.mjs";
import { limitService } from "../console-core/usage-limit.mjs";
import { panelKeyOf, switchedRecord } from "../console-core/engine-switch.mjs";
import { stateDirOf } from "../console-core/paths.mjs";
import { createAgent } from "../console-core/provision.mjs";
import { AGENT_KINDS, parseAgentKey, validateCommand } from "../console-core/agent-status.mjs";
import { messageOf, translator } from "../console-core/i18n.mjs";
import { claudeEffortArgs } from "../console-core/claude-models.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { listFleet } from "../console-core/service/fleet.mjs";
import { listGuardedAgents } from "../console-core/guard.mjs";
import { startServer } from "../web-panel/server.mjs";
import { launchAuthorization } from "../web-panel/auth.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8").replace(/^\uFEFF/, "");
const unsupported = (engine) => (error) => error?.key === "registry.agent.engine_unsupported" && error.params?.engine === engine;

// --- 1. форма -------------------------------------------------------------------------------

test("таблица: движки claude, codex, local и deepseek, у каждого все поля и только они", () => {
  assert.deepEqual(ENGINES, ["claude", "codex", "local", "deepseek"]);
  assert.deepEqual(CONFIG_ENGINES, ENGINES, "config.mjs отдаёт тот же список");
  assert.equal(DEFAULT_ENGINE, "claude", "агент без поля engine — Claude, как в реестрах первых версий");
  const raw = JSON.parse(read("console-core/engines.json"));
  assert.deepEqual(Object.keys(raw).sort(), ["default", "engines"]);
  for (const entry of raw.engines) {
    assert.deepEqual(Object.keys(entry).sort(), [...ENGINE_FIELDS].sort(), `${entry.id}: поля`);
    for (const key of ["id", "label", "service", "harness", "guardKind", "tokenStore", "runtimeSubdir", "pidFile", "channelsEnv", "defaultModel", "account", "authFailureKind", "defaultDmPolicy", "trust", "modelSource"]) {
      assert.equal(typeof entry[key], "string", `${entry.id}.${key}`);
    }
    for (const key of ["needsLogin", "hasSubscriptionUsage", "pairing", "groups", "perChat", "replyTool", "timerInbox", "timerCli", "liveModelSwitch", "wake", "voiceInput", "photoInput", "imageGen", "webSearch"]) {
      assert.equal(typeof entry[key], "boolean", `${entry.id}.${key}`);
    }
    for (const key of ["ownFiles", "registryFields", "efforts", "dmPolicies"]) assert.ok(Array.isArray(entry[key]), `${entry.id}.${key}`);
    assert.ok(["claude", "codex"].includes(entry.harness), `${entry.id}: ведущий — из известных`);
    assert.ok(["env-file", "codex-token"].includes(entry.tokenStore));
    assert.ok(["catalog", "cache", "installed", "api"].includes(entry.modelSource));
    assert.ok(["strong", "weak"].includes(entry.trust));
    assert.ok(entry.maxConcurrency === null || (Number.isInteger(entry.maxConcurrency) && entry.maxConcurrency > 0));
    assert.ok(entry.dmPolicies.every((p) => DM_POLICIES.includes(p)), `${entry.id}: политики лички — из DM_POLICIES`);
    assert.ok(entry.dmPolicies.includes(entry.defaultDmPolicy));
    assert.equal(entry.pairing, entry.dmPolicies.includes("pairing"), `${entry.id}: pairing = есть политика pairing`);
    assert.equal(entry.chatsGuardKind === null, !entry.perChat, `${entry.id}: полномочия чатов — только у «сессии на чат»`);
    assert.match(entry.channelsEnv, /^AGENT_CONSOLE_[A-Z]+_CHANNELS$/);
  }
  assert.ok(Object.isFrozen(ENGINE_TABLE.codex) && Object.isFrozen(ENGINE_TABLE.codex.efforts), "таблица только для чтения");
  assert.deepEqual(engineTableForPage(), JSON.parse(JSON.stringify(ENGINE_TABLE)), "странице — вся таблица");
});

// --- 2. значения = прежнее поведение ---------------------------------------------------------

test("claude и codex: значения таблицы — прежнее поведение каждого места", () => {
  const { claude, codex } = ENGINE_TABLE;
  // Модели и поля реестра (config.mjs).
  assert.equal(defaultModelFor("claude"), "claude-opus-5-6");
  assert.equal(defaultModelFor("codex"), "gpt-6.2-sol");
  assert.equal(DEFAULT_CLAUDE_MODEL, claude.defaultModel);
  assert.equal(DEFAULT_CODEX_MODEL, codex.defaultModel);
  assert.deepEqual([...CODEX_EFFORTS], ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
  assert.deepEqual([...CODEX_FIELDS], ["effort", "sandbox", "networkAccess", "approvalPolicy", "allowNoIsolation", "chatRouting"]);
  assert.deepEqual([...claude.registryFields], ["chatRouting", "browser", "effort"]);
  assert.deepEqual([...claude.efforts], ["low", "medium", "high", "xhigh", "max"], "шкала claude --effort");
  assert.deepEqual([claude.defaultEffort, codex.defaultEffort, ENGINE_TABLE.local.defaultEffort, ENGINE_TABLE.deepseek.defaultEffort], [null, "high", null, null]);
  assert.equal(modelIssue("codex", "any-new-model"), null, "Codex: модели из кэша — по форме имени");
  assert.equal(modelIssue("claude", "any-new-model").key, "registry.model.unknown", "Claude: только каталог");
  assert.equal(claude.modelSource, "catalog");
  assert.equal(codex.modelSource, "cache");
  // Доступ (access.mjs): дефолт пустого файла, политики, группы.
  assert.equal(readAccess(join(tmpdir(), "нет-такого-каталога-engines"), { engine: "claude" }).dmPolicy, "pairing");
  assert.equal(readAccess(join(tmpdir(), "нет-такого-каталога-engines"), { engine: "codex" }).dmPolicy, "allowlist");
  assert.deepEqual([...CODEX_DM_POLICIES], ["allowlist", "disabled"]);
  const groups = { dmPolicy: "allowlist", allowFrom: [], groups: { "-100": {} } };
  assert.doesNotThrow(() => checkAccessForEngine("claude", groups));
  assert.doesNotThrow(() => checkAccessForEngine("claude", { dmPolicy: "pairing", groups: {} }));
  // Группы у движков под мостом Codex есть (docs/ЧАТЫ.md); слабой модели (local) — только со списком
  // тех, кто может писать: открытую группу её уговорит любой участник.
  for (const engine of ["codex", "deepseek", "local"]) assert.doesNotThrow(() => checkAccessForEngine(engine, { ...groups, groups: { "-100": { allowFrom: ["7"] } } }), engine);
  assert.doesNotThrow(() => checkAccessForEngine("codex", groups), "открытая группа у Codex — риск в полосе, а не отказ");
  assert.throws(() => checkAccessForEngine("local", groups), (e) => e.key === "registry.access.weak_open_group" && e.params.id === "-100");
  assert.throws(() => checkAccessForEngine("local", { ...groups, groups: { "-100": { allowFrom: [] } } }), (e) => e.key === "registry.access.weak_open_group");
  assert.throws(() => checkAccessForEngine("codex", { dmPolicy: "pairing", groups: {} }), (e) => e.key === "registry.access.codex_no_pairing");
  // Где что лежит у движка.
  assert.equal(chatLogRoot("claude", join("x", "a")), join("x", "a"));
  assert.equal(chatLogRoot("codex", join("x", "a")), join("x", "a", "state"));
  assert.equal(claude.pidFile, "bot.pid");
  assert.equal(codex.pidFile, "state/bridge.pid");
  assert.deepEqual([...claude.ownFiles], ["session.id", "model.txt", "router", "chats", "bot.pid", "panel-schedule.json"]);
  assert.deepEqual([...codex.ownFiles], ["state"]);
  assert.equal(claude.channelsEnv, "AGENT_CONSOLE_CLAUDE_CHANNELS");
  assert.equal(codex.channelsEnv, "AGENT_CONSOLE_CODEX_CHANNELS");
  // Виды 2FA и ключи панели.
  assert.equal(guardKindOf("claude"), "claude");
  assert.equal(guardKindOf("codex"), "codex-registry");
  assert.deepEqual(guardKindsOf({ engine: "claude", chatRouting: { mode: "shared" } }), ["claude"]);
  assert.deepEqual(guardKindsOf({ engine: "claude", chatRouting: { mode: "per-chat" } }), ["claude", "claude-chats"]);
  assert.deepEqual(guardKindsOf({ engine: "codex", chatRouting: { mode: "per-chat" } }), ["codex-registry", "claude-chats"], "профили чатов Codex — под той же 2FA");
  assert.deepEqual(guardKindsOf({ engine: "codex", chatRouting: { mode: "shared" } }), ["codex-registry"]);
  assert.equal(panelKeyOf({ engine: "codex", id: "a" }), "codex:a");
  assert.equal(panelKeyOf({ engine: "claude", id: "a" }), "claude:a");
  for (const engine of ["codex", "deepseek", "local"]) assert.equal(perChatAgent({ engine, chatRouting: { mode: "per-chat" } }), true, engine);
  assert.equal(perChatAgent({ engine: "codex", chatRouting: { mode: "shared" } }), false);
  assert.equal(perChatAgent({ engine: "claude", chatRouting: { mode: "per-chat" } }), true);
  // Подписи.
  assert.equal(limitService("claude"), "Claude");
  assert.equal(limitService("codex"), "ChatGPT");
  assert.equal(limitService(undefined), "Claude", "лимит без движка — Claude, как раньше");
  // Роль и ответы: у Codex нет reply, команды таймеров в памятке — только у Claude.
  assert.match(promptTemplate({ purpose: "п", engine: "codex" }), /./);
  assert.notEqual(promptTemplate({ purpose: "п", engine: "codex" }), promptTemplate({ purpose: "п", engine: "claude" }));
  assert.deepEqual([claude.replyTool, claude.timerCli, claude.timerInbox, claude.liveModelSwitch, claude.wake, claude.perChat, claude.groups], [true, true, true, true, true, true, true]);
  assert.deepEqual([codex.replyTool, codex.timerCli, codex.timerInbox, codex.liveModelSwitch, codex.wake, codex.perChat, codex.groups], [false, false, false, false, false, true, true]);
  for (const id of ["codex", "deepseek", "local"]) {
    assert.equal(ENGINE_TABLE[id].groups, true, `${id}: группы — у моста Codex`);
    assert.ok(ENGINE_TABLE[id].registryFields.includes("chatRouting"), `${id}: адресат в группе настраивается`);
  }
  // Нормализация реестра: поля своего движка.
  const config = normalizeConfig({ projects: [], agents: [{ id: "a" }, { id: "b", engine: "codex" }] });
  assert.equal(config.agents[0].engine, "claude");
  assert.equal(config.agents[0].defaultModel, "claude-opus-5-6");
  assert.ok("chatRouting" in config.agents[0] && !("effort" in config.agents[0]));
  assert.equal(config.agents[1].effort, "high");
  // Прежний агент под мостом Codex остаётся в общем режиме и в своей беседе; «сессия на чат» —
  // только явным выбором.
  assert.equal(config.agents[1].chatRouting.mode, "shared");
  assert.equal(normalizeConfig({ projects: [], agents: [{ id: "b", engine: "codex", chatRouting: { mode: "per-chat", unaddressed: "none" } }] }).agents[0].chatRouting.mode, "per-chat");
  assert.equal(normalizeConfig({ projects: [], agents: [{ id: "b", engine: "codex", chatRouting: { mode: "per-chat", unaddressed: "none" } }] }).agents[0].chatRouting.unaddressed, "none");
  for (const engine of ["codex", "deepseek", "local"]) assert.doesNotThrow(() => checkChatRouting({ mode: "per-chat" }, engine), engine);
  assert.doesNotThrow(() => checkChatRouting({ mode: "per-chat" }, "claude"));
  assert.doesNotThrow(() => checkChatRouting({ mode: "shared", unaddressed: "first-responder" }, "local"));
  // Виды строк флота.
  assert.deepEqual([...AGENT_KINDS], ["claude", "codex", "local", "deepseek", "secretary"]);
  assert.deepEqual(parseAgentKey("codex:a"), { kind: "codex", name: "a" });
  assert.equal(parseAgentKey("nova:a"), null);
});

// --- 3. неизвестный движок — отказ -----------------------------------------------------------

function tempRegistry() {
  const dir = mkdtempSync(join(tmpdir(), "ac-engines-"));
  const env = {
    ...cleanEnv(dir), AGENT_CONSOLE_HOME: join(dir, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(dir, "secretary"),
  };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  const workDir = join(dir, "work");
  mkdirSync(workDir, { recursive: true });
  const config = { ...emptyConfig(), projects: [{ id: "alpha", name: "A", workDir }] };
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify(config));
  return { dir, env, path: join(env.AGENT_CONSOLE_HOME, "config.json"), config: normalizeConfig(config) };
}

test("ступень рассуждения — по шкале своего движка: проверка, умолчание, флаг Claude, смена движка", () => {
  for (const id of ENGINES) {
    const caps = ENGINE_TABLE[id];
    assert.equal(caps.registryFields.includes("effort"), caps.efforts.length > 0, `${id}: поле effort — ровно у движка со шкалой`);
    assert.ok(caps.defaultEffort === null || caps.efforts.includes(caps.defaultEffort), `${id}: умолчание — из шкалы`);
    for (const effort of caps.efforts) assert.equal(effortIssue(id, effort), null, `${id}: ${effort}`);
    // Поле на шкале (fieldScales) — поле реестра движка, шкала — список той же таблицы.
    for (const [field, scale] of Object.entries(caps.fieldScales)) {
      assert.ok(caps.registryFields.includes(field) && Array.isArray(caps[scale]), `${id}: ${field} → ${scale}`);
    }
    assert.equal("effort" in caps.fieldScales, caps.registryFields.includes("effort"), `${id}: ступень — на шкале`);
  }
  assert.equal(effortIssue("claude", "ultra").key, "registry.agent.unknown_effort", "у Claude нет ultra");
  assert.equal(effortIssue("claude", ""), null, "у Claude пусто — умолчание Claude Code");
  assert.equal(effortIssue("codex", "").key, "registry.agent.unknown_effort", "у Codex умолчание своё — пусто не ступень");
  assert.equal(effortIssue("local", "high").key, "registry.agent.unknown_effort", "у модели этой машины шкалы нет");

  const base = { projects: [{ id: "alpha", name: "A", workDir: "/w" }], agents: [] };
  const config = normalizeConfig({ ...base, agents: [
    { id: "c1", engine: "claude", project: "alpha", effort: "max" }, { id: "c2", engine: "claude", project: "alpha", effort: "ultra" },
    { id: "l1", engine: "local", project: "alpha", effort: "high" }, { id: "x1", engine: "codex", project: "alpha" },
  ] });
  assert.deepEqual(config.agents.map((a) => a.effort), ["max", undefined, undefined, "high"], "чужое шкале и у движка без шкалы — поля нет; у Codex — его умолчание");
  assert.ok(!("effort" in config.agents[1]) && !("effort" in config.agents[2]));
  const set = updateAgent(config, "c2", { effort: "low" });
  assert.equal(set.agents.find((a) => a.id === "c2").effort, "low");
  assert.ok(!("effort" in updateAgent(set, "c2", { effort: "" }).agents.find((a) => a.id === "c2")), "«По умолчанию» снимает поле");
  assert.throws(() => updateAgent(config, "c1", { effort: "ultra" }), (e) => e.key === "registry.agent.unknown_effort");
  assert.equal(addAgent(normalizeConfig(base), { id: "c3", engine: "claude", project: "alpha", effort: "xhigh" }).agents[0].effort, "xhigh");
  assert.throws(() => addAgent(normalizeConfig(base), { id: "c3", engine: "claude", project: "alpha", effort: "minimal" }), (e) => e.key === "registry.agent.unknown_effort");

  // Флаг claude --effort — только ступень из шкалы; нет — флага нет.
  assert.deepEqual(claudeEffortArgs("claude", "max"), ["--effort", "max"]);
  for (const effort of [undefined, "", "ultra", "max --x"]) assert.deepEqual(claudeEffortArgs("claude", effort), [], String(effort));
  assert.deepEqual(claudeEffortArgs("nova", "max"), [], "неизвестный движок — без флага");

  // Смена движка: ступень другой шкалы не переносится — новый движок начинает со своего умолчания.
  assert.ok(!("effort" in switchedRecord({ id: "a", engine: "codex", effort: "high" }, "claude")));
  assert.equal(normalizeConfig({ ...base, agents: [switchedRecord({ id: "a", engine: "claude", project: "alpha", effort: "max" }, "codex")] }).agents[0].effort, "high");
});

test("неизвестный движок отвергается во входных точках, а не становится Claude", () => {
  assert.throws(() => engineOf("nova"), unsupported("nova"));
  assert.throws(() => engineOf("nova"), { message: translator("ru")("registry.agent.engine_unsupported", { engine: "nova" }) }, "текст отказа — из словаря");
  assert.equal(messageOf(new EngineError("nova"), translator("en")), translator("en")("registry.agent.engine_unsupported", { engine: "nova" }));
  assert.equal(isEngine("nova"), false);
  assert.equal(knownEngine("nova"), null);
  assert.equal(knownEngine(""), null, "в разборе чужих данных пустой — не движок");
  assert.equal(engineOf("").id, "claude", "в реестре пустой — Claude");
  assert.equal(engineOf(undefined).id, "claude");
  assert.throws(() => engineOf("toString"), unsupported("toString"), "свойства объекта — не движки");
  assert.throws(() => engineIdOf({ engine: "nova" }), unsupported("nova"));
  assert.throws(() => stateDirOf({ id: "a", engine: "nova" }), unsupported("nova"), "каталог неизвестного движка — не каталог Claude");
  assert.throws(() => modelIssue("nova", "m"), unsupported("nova"));
  assert.throws(() => defaultModelFor("nova"), unsupported("nova"));
  assert.throws(() => checkAccessForEngine("nova", { dmPolicy: "allowlist", groups: {} }), unsupported("nova"));
  assert.throws(() => limitService("nova"), unsupported("nova"));
  assert.throws(() => guardKindOf("nova"), unsupported("nova"));
  assert.throws(() => validateCommand({ action: "chat-stop", target: "secretary:a", value: "dm-1" }), (e) => e.key === "registry.command.need_claude_agent");
  assert.doesNotThrow(() => validateCommand({ action: "chat-stop", target: "codex:a", value: "dm-1" }), "у моста Codex — «сессия на чат»");

  const { dir, env, path, config } = tempRegistry();
  try {
    assert.throws(() => addAgent(config, { id: "x", engine: "nova", project: "alpha" }), unsupported("nova"));
    assert.throws(() => createAgent({ id: "x", engine: "nova", project: "alpha", token: "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }, { env, path }), unsupported("nova"));
    assert.equal(JSON.parse(readFileSync(path, "utf8")).agents.length, 0, "ничего не заведено");
    const claudeAgent = addAgent(config, { id: "c", engine: "claude", project: "alpha" }).agents[0];
    assert.throws(() => switchedRecord(claudeAgent, "nova"), unsupported("nova"));
    assert.throws(() => switchedRecord(claudeAgent, ""), unsupported(""), "смена движка — только на названный движок");
    assert.throws(() => updateAgent(normalizeConfig({ ...config, agents: [{ id: "u", engine: "nova", project: "alpha" }] }), "u", { role: "r" }), unsupported("nova"));
    // Реестр из более новой версии читается, но сохранить его нельзя: проблема названа.
    const newer = normalizeConfig({ ...config, agents: [{ id: "n", engine: "nova", project: "alpha" }] });
    assert.equal(newer.agents[0].engine, "nova");
    assert.ok(!("chatRouting" in newer.agents[0]) && !("effort" in newer.agents[0]), "полей чужого движка у него нет");
    assert.equal(newer.agents[0].defaultModel, "");
    assert.ok(validateConfig(newer).some((p) => p.includes("nova")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("агент неизвестного движка в реестре не роняет изоляцию, таймеры и вид реестра остальных", async () => {
  const { codexIsolationPlan, claudeDenyRules } = await import("../console-core/isolation.mjs");
  const { resolveAgent } = await import("../console-core/timers.mjs");
  const { registryView } = await import("../console-core/registry-edit.mjs");
  const { dir, env, config } = tempRegistry();
  try {
    const betaDir = join(dir, "beta"); mkdirSync(betaDir, { recursive: true });
    const raw = { ...config, projects: [{ ...config.projects[0], isolated: true }, { id: "beta", name: "B", workDir: betaDir, isolated: true }],
      agents: [{ id: "cx", engine: "codex", project: "alpha" }, { id: "cl", engine: "claude", project: "alpha" }, { id: "nw", engine: "nova", project: "beta" }] };
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify(raw));
    const newer = normalizeConfig(raw);
    assert.doesNotThrow(() => codexIsolationPlan(newer, "cx", { env }), "Codex соседнего проекта запускается");
    assert.doesNotThrow(() => claudeDenyRules(newer, "cl", { env }), "Claude соседнего проекта запускается");
    const agent = resolveAgent("nw", env);
    assert.equal(agent.engine, "nova");
    assert.equal(agent.stateDir, null, "каталога нет — срабатывание запишет «нет адаптера», обход таймеров идёт дальше");
    assert.doesNotThrow(() => registryView({ env, caller: { kind: "operator" } }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function call(port, method, path, { body, headers = {} } = {}) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { Host: `127.0.0.1:${port}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: "manual",
  }).then(async (res) => ({ status: res.status, headers: res.headers, json: await res.json().catch(() => null) }));
}

test("веб-панель: агент с неизвестным движком не заводится, страница получает таблицу", async () => {
  const { dir, env } = tempRegistry();
  const secret = "engines-test-secret-1234567890";
  const { server, port } = await startServer({ env, port: 0, secret, ...cleanPanelOptions() });
  try {
    const issued = await call(port, "POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(secret).header } });
    const url = new URL(issued.json.url);
    const res = await call(port, "GET", url.pathname + url.search);
    const cookie = res.headers.get("set-cookie").split(";")[0];
    const csrf = /#k=([A-Za-z0-9_-]+)$/.exec(res.headers.get("location"))[1];
    const headers = { Cookie: cookie, "X-CSRF-Token": csrf, Origin: `http://127.0.0.1:${port}` };
    const state = await call(port, "GET", "/api/state", { headers });
    assert.deepEqual(state.json.engineCaps, engineTableForPage());
    const created = await call(port, "POST", "/api/agents", { headers, body: { id: "x", engine: "nova", project: "alpha", token: "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
    assert.equal(created.status, 400);
    assert.match(created.json.error, /nova/);
    assert.equal((await call(port, "GET", "/api/state", { headers })).json.agents.length, 0);
    // Реестр более новой версии с незнакомым движком: панель работает, агента не показывает
    // и действий с ним не принимает; служба Linux и macOS его не поднимает.
    const path = join(env.AGENT_CONSOLE_HOME, "config.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), agents: [{ id: "n", engine: "nova", project: "alpha" }] }));
    const newer = await call(port, "GET", "/api/state", { headers });
    assert.equal(newer.status, 200);
    assert.deepEqual(newer.json.agents, []);
    const action = await call(port, "PUT", "/api/agents/n/token", { headers, body: { token: "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
    assert.equal(action.status, 400);
    assert.match(action.json.error, /nova/);
    assert.deepEqual(listFleet({ env, consoles: () => true }).filter((a) => a.name === "n"), []);
    assert.deepEqual(listGuardedAgents(env).filter((a) => a.id === "n"), []);
  } finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("пути роутера чатов и чатов: у Claude — прежние (в каталоге агента), у движков под мостом Codex — в state", () => {
  const dir = join("agent-home");
  assert.equal(routerStatusPath(dir, "claude"), join(dir, "router", "status.json"));
  assert.equal(chatsDirOf(dir, "claude"), join(dir, "chats"));
  assert.equal(chatsDirOf(dir, "claude", "dm-7"), join(dir, "chats", "dm-7"));
  for (const id of ENGINES.filter((e) => ENGINE_TABLE[e].runtimeSubdir)) {
    assert.equal(routerStatusPath(dir, id), join(dir, ENGINE_TABLE[id].runtimeSubdir, "router", "status.json"));
    assert.equal(chatsDirOf(dir, id, "grp-5"), join(dir, ENGINE_TABLE[id].runtimeSubdir, "chats", "grp-5"));
  }
  assert.throws(() => routerStatusPath(dir, "nova"), /nova/);
});

// --- 4. PowerShell-зеркало и защита от новых сравнений ---------------------------------------

test("PowerShell: panel/engines.ps1 отвечает той же таблицей, неизвестный движок — отказ", { skip: process.platform !== "win32" && "только Windows: PowerShell 5.1" }, () => {
  const { dir, env } = tempRegistry();
  try {
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
      projects: [{ id: "alpha", name: "A", workDir: join(dir, "work") }],
      agents: [{ id: "c", project: "alpha" }, { id: "x", engine: "codex", project: "alpha" }, { id: "n", engine: "nova", project: "alpha" }],
    }));
    const script = join(dir, "probe.ps1");
    // Подписи строк — кодами: файл пишется без опоры на кодировку консоли.
    writeFileSync(script, `\uFEFF$ErrorActionPreference = 'Stop'
. '${join(root, "panel", "agent-config.ps1").replace(/'/g, "''")}'
. '${join(root, "panel", "agent-panel-timers.ps1").replace(/'/g, "''")}'
$out = [ordered]@{}
$out.ids = @(Get-EngineIds)
$out.table = @(Get-EngineIds | ForEach-Object { Get-EngineInfo $_ })
$out.defaultId = [string](Get-EngineInfo '').id
$out.knownLocal = [bool](Test-EngineKnown 'nova')
try { Get-EngineInfo 'nova' | Out-Null; $out.localError = '' } catch { $out.localError = [string]$_.Exception.Message }
$config = Read-AgentConsoleConfig
$out.models = @($config.Agents | ForEach-Object { [string]$_.DefaultModel })
$out.engines = @($config.Agents | ForEach-Object { [string]$_.Engine })
try { Get-AgentStateDir ($config.Agents | Where-Object Id -eq 'n') | Out-Null; $out.stateDirError = '' } catch { $out.stateDirError = [string]$_.Exception.Message }
$provider = ([string][char]0x041F) + 'ровайдер'
$rows = @(
  [pscustomobject]@{ Kind = 'codex' },
  ([pscustomobject]@{} | Add-Member -NotePropertyName $provider -NotePropertyValue 'Claude' -PassThru),
  [pscustomobject]@{ Kind = 'secretary' }
)
$out.rows = @($rows | ForEach-Object { $e = Get-RowEngine $_; if ($e) { [string]$e.id } else { '' } })
$out.timers = @($rows | ForEach-Object { [bool](Test-RowSupportsTimers $_) })
$out.routerStatus = @(Get-EngineIds | ForEach-Object { Get-EngineRouterStatusPath 'C:\\agent' (Get-EngineInfo $_) })
$out.chatsDirs = @(Get-EngineIds | ForEach-Object { Get-EngineChatsDir 'C:\\agent' (Get-EngineInfo $_) })
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$out | ConvertTo-Json -Depth 6 -Compress
`, "utf8");
    const raw = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
      encoding: "utf8", env: windowsPowerShellEnv({ ...env, AGENT_CONSOLE_LANG: "en" }), windowsHide: true,
    });
    const out = JSON.parse(raw.trim().split(/\r?\n/).pop());
    assert.deepEqual(out.ids, ENGINES);
    const asArray = (v) => (v === null || v === undefined ? [] : [].concat(v));
    for (const [i, id] of ENGINES.entries()) {
      for (const field of ENGINE_FIELDS) {
        const js = ENGINE_TABLE[id][field];
        const ps = out.table[i][field];
        if (Array.isArray(js)) assert.deepEqual(asArray(ps), [...js], `${id}.${field}`);
        else assert.deepEqual(ps, js, `${id}.${field}`);
      }
    }
    assert.equal(out.defaultId, DEFAULT_ENGINE);
    assert.equal(out.knownLocal, false);
    assert.match(out.localError, /nova/);
    assert.deepEqual(out.engines, ["claude", "codex", "nova"]);
    assert.deepEqual(out.models, [defaultModelFor("claude"), defaultModelFor("codex"), ""], "модель по умолчанию — из таблицы, у неизвестного — никакой");
    assert.match(out.stateDirError, /nova/, "каталог неизвестного движка — отказ, а не каталог Claude");
    assert.deepEqual(out.rows, ["codex", "claude", ""]);
    assert.deepEqual(out.timers, [true, true, false]);
    // Роутер чатов и чаты — те же пути, что у Node (routerStatusPath, chatsDirOf).
    assert.deepEqual(out.routerStatus, ENGINES.map((id) => routerStatusPath("C:\\agent", id)));
    assert.deepEqual(out.chatsDirs, ENGINES.map((id) => chatsDirOf("C:\\agent", id)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Где искать сравнения: весь код, кроме самой таблицы, тестов и зависимостей.
const SCAN_DIRS = ["console-core", "codex-bridge", "claude-router", "web-panel", "install", "agents", "secretary-bridge", "tools", "desktop", "console-host", "panel"];
function codeFiles(dir, ext) {
  const out = [];
  const walk = (rel) => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (ext.test(entry.name)) out.push(path);
    }
  };
  if (existsSync(join(root, dir))) walk(dir);
  return out;
}
const isComment = (line) => /^\s*(\/\/|\*|\/\*|#)/.test(line);

// Сравнения, которые остаются: это не возможность движка, а его имя — подпись, вход в
// аккаунт его поставщика, формат его собственных файлов или проверка «этот лаунчер — для
// этого движка». Каждая запись должна находить свою строку (устаревшая — ошибка).
const JS_ALLOWED = [
  { file: "console-core/activity-feed.mjs", text: 't(engine === "codex" ? "activity.error.codex"', why: "формат разобранной записи (rollout Codex), не агент" },
  { file: "console-core/agent-session.mjs", text: 'agent?.engine !== "claude") throw', why: "настройки сессии claude — только для агента Claude" },
  { file: "console-core/agent-status.mjs", text: 'a.limit?.engine === "codex" || a.kind === "codex"', why: "разбор снимка супервизора: чей лимит в его данных" },
  { file: "console-core/guard-kinds.mjs", text: 'kind === "claude" || kind === "codex-registry"', why: "виды списков 2FA, не движки" },
  { file: "console-core/guard.mjs", text: 'if (kind === "claude") {', why: "виды списков 2FA, не движки" },
  { file: "console-core/guard.mjs", text: 'kind === "codex" && registeredCodex', why: "вид «Codex старой схемы» 2FA" },
  { file: "console-core/guard.mjs", text: 'kind !== "claude" && kind !== "codex-registry"', why: "виды списков 2FA, не движки" },
  { file: "console-core/migrate-codex.mjs", text: 'existing.engine === "codex" ? t("cli.migrate.in_registry")', why: "перенос агентов Codex старой схемы" },
  { file: "web-panel/public/app-state.js", text: 'kind === "codex" && acc.available === false', why: "аккаунт поставщика: программа Codex не найдена" },
  { file: "web-panel/public/app-wizard.js", text: 'kind === "codex" && acc?.available === false', why: "аккаунт поставщика: программа Codex не найдена" },
  { file: "web-panel/public/app-wizard.js", text: 'kind === "codex" ? t("account.connect_chatgpt")', why: "подпись входа поставщика" },
  { file: "web-panel/public/app-state.js", text: 'if (kind === "codex") {', why: "вход в ChatGPT — своя вкладка браузера" },
  { file: "web-panel/public/app-state.js", text: 'kind === "codex" ? t("account.connected_chatgpt")', why: "подпись входа поставщика" },
  { file: "web-panel/public/app-wizard.js", text: 'selected: wizard.draft.engine === "claude"', why: "выбор движка в мастере — по имени" },
  { file: "web-panel/public/app-wizard.js", text: 'selected: wizard.draft.engine === "codex"', why: "выбор движка в мастере — по имени" },
  { file: "web-panel/public/app-wizard.js", text: 'const selected = d.engine === "deepseek";', why: "выбор движка в мастере — по имени" },
  { file: "web-panel/public/app-wizard.js", text: 'const selected = d.engine === "local";', why: "выбор движка в мастере — по имени" },
  { file: "codex-bridge/local-model.mjs", text: 'if (engine === "deepseek") {', why: "формат своего файла: облачный шлюз DeepSeek — свой раздел в состоянии сервера моделей" },
  { file: "web-panel/public/dash.js", text: 'd.engine === "codex" ? "wizard.problem.connect_codex"', why: "подпись входа поставщика" },
];
// Имена движков — из таблицы: новый движок попадает в проверку сам.
const ENGINE_NAMES = ENGINES.map((id) => id.replace(/[^a-z0-9-]/g, "")).join("|");
const JS_RE = new RegExp(`\\b(engine|kind)\\b\\s*[!=]==\\s*["'](${ENGINE_NAMES})["']|["'](${ENGINE_NAMES})["']\\s*[!=]==\\s*[\\w.?]*\\b(engine|kind)\\b`);

const PS_ALLOWED = [
  { file: "agents/claude/launch.ps1", text: "$agent.Engine -ne 'claude'", why: "лаунчер Claude проверяет, что агент — его" },
  { file: "panel/launch-all.ps1", text: "$(if ($item.Kind -eq 'Claude') { $item.Bot.Dir }", why: "ключ строки запуска: у записей Claude и Codex разная форма" },
];
const PS_RE = new RegExp(`\\b(Engine|Kind|Провайдер)\\s+-c?(eq|ne)\\s+'(${ENGINE_NAMES})'`, "i");

const LIST_RE = new RegExp(`\\[\\s*["'](${ENGINE_NAMES})["'](\\s*,\\s*["'](${ENGINE_NAMES})["'])+\\s*\\]`);

function strayComparisons(files, re, allowed) {
  const used = new Set();
  const stray = [];
  for (const file of files) {
    read(file).split(/\r?\n/).forEach((line, i) => {
      if (isComment(line) || !re.test(line)) return;
      const hit = allowed.findIndex((a) => a.file === file && line.includes(a.text));
      if (hit < 0) stray.push(`${file}:${i + 1}: ${line.trim()}`);
      else used.add(hit);
    });
  }
  return { stray, stale: allowed.filter((_, i) => !used.has(i)).map((a) => `${a.file}: ${a.text}`) };
}

test("нет сравнений с именем движка мимо таблицы (JS)", () => {
  const files = SCAN_DIRS.flatMap((d) => codeFiles(d, /\.(mjs|js)$/)).filter((f) => f !== "console-core/engines.mjs");
  assert.ok(files.includes("web-panel/server.mjs") && files.includes("web-panel/public/app.js"));
  // Негатив-контроль: каждое имя из таблицы ловится, не только первые два.
  for (const id of ENGINES) {
    assert.ok(JS_RE.test(`if (agent.engine === "${id}")`) && JS_RE.test(`"${id}" !== kind`), id);
    assert.ok(PS_RE.test(`if ($agent.Engine -eq '${id}')`), id);
  }
  assert.ok(LIST_RE.test(`const all = [${ENGINES.map((id) => `"${id}"`).join(", ")}];`));
  const { stray, stale } = strayComparisons(files, JS_RE, JS_ALLOWED);
  assert.deepEqual(stray, [], "решение по движку — полем console-core/engines.json, а не сравнением с его именем");
  assert.deepEqual(stale, [], "запись списка исключений больше ничего не находит — убрать её");
  // И списков движков, набранных руками.
  const lists = files.filter((f) => f !== "install/move-to-projects.mjs").filter((f) => read(f).split(/\r?\n/).some((l) => !isComment(l) && LIST_RE.test(l)));
  assert.deepEqual(lists, [], "список движков — ENGINES из engines.mjs");
});

test("нет сравнений с именем движка мимо таблицы (PowerShell)", () => {
  const files = SCAN_DIRS.flatMap((d) => codeFiles(d, /\.ps1$/));
  assert.ok(files.includes("panel/launch-all.ps1"));
  const { stray, stale } = strayComparisons(files, PS_RE, PS_ALLOWED);
  assert.deepEqual(stray, [], "решение по движку — полем таблицы (panel/engines.ps1), а не сравнением с его именем");
  assert.deepEqual(stale, []);
});
