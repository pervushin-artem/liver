// Смена движка агента (console-core/engine-switch.mjs): тот же бот, люди, роль и история чата.
import { AGENT_ENV } from "./fixtures/clean-agent-env.mjs";   // первым: окружение сессии агента не участвует
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { changeEngine, changeEngineText, closeFromCodexSandboxes, switchAgentEngine, switchedRecord } from "../console-core/engine-switch.mjs";
import { beginEnrollment, confirmEnrollment, getApproval, readProjection, writeApproval } from "../console-core/guard.mjs";
import { base32Decode, totp } from "../console-core/totp.mjs";
import { codexTokenPath } from "../console-core/codex-token.mjs";
import { DEFAULT_CLAUDE_MODEL, loadConfig, saveConfig } from "../console-core/config.mjs";
import { readInbox } from "../console-core/timers.mjs";
import { startRequestFile } from "../console-core/timers-store.mjs";

const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "42";
const T0 = 1_900_000_000_000;

function sandbox(agent) {
  const root = mkdtempSync(join(tmpdir(), "ac-engine-"));
  const env = {
    ...AGENT_ENV,
    AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "channels"), AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"),
    AGENT_CONSOLE_SECRETARY_HOME: join(root, "secretary"), LIVER_DATA_DIR: join(root, "data"), USERPROFILE: root, HOME: root,
  };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1, projects: [{ id: "life", name: "Дом", workDir: join(root, "w") }],
    agents: [{ id: "smm", project: "life", purpose: "СММщик", role: "публикует", ...agent }],
  }));
  const claudeDir = join(root, "channels", "smm");
  const codexDir = join(root, "codex", "smm");
  // Токен Codex в проверке — файлом рядом: настоящий формат (DPAPI, secrets) держит test-codex-token.
  const tokens = {
    writeToken: (dir, token) => writeFileSync(join(dir, "token.test"), token),
    readToken: (a, dir) => (a.engine === "codex" ? (existsSync(join(dir, "token.test")) ? readFileSync(join(dir, "token.test"), "utf8") : "") : readFileSync(join(dir, ".env"), "utf8").split("=")[1].trim()),
    alive: () => false,
    platform: "linux",
  };
  return { root, env, claudeDir, codexDir, tokens, cleanup: () => removeTestDir(root) };
}

const message = (id, text, mine = false) => JSON.stringify({ id, at: new Date(T0 + id * 1000).toISOString(), ...(mine ? { mine: true } : { from: "owner" }), text });
const access = (dir, extra = {}) => writeFileSync(join(dir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER], groups: {}, pending: {}, ...extra }));

function claudeAgent(dir) {
  mkdirSync(join(dir, "chat-log"), { recursive: true });
  writeFileSync(join(dir, ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
  access(dir);
  writeFileSync(join(dir, "session.id"), "s-1");
  writeFileSync(join(dir, "model.txt"), "claude-opus-5-5");
  writeFileSync(join(dir, "chat-log", `${OWNER}.jsonl`), [message(1, "Сделай пост про турнир"), message(2, "Готово, жду да", true)].join("\n") + "\n");
  writeFileSync(join(dir, "panel-schedule.json"), JSON.stringify({ version: 1, jobs: [{ Id: "j", Cron: "0 9 * * *", Prompt: "Проверь комментарии", Recurring: true }] }));
}

function codexAgent(dir) {
  mkdirSync(join(dir, "state", "chat-log"), { recursive: true });
  mkdirSync(join(dir, "chat-log"), { recursive: true });
  writeFileSync(join(dir, "token.test"), TOKEN);
  access(dir);
  writeFileSync(join(dir, "state", "chat-log", `${OWNER}.jsonl`), [message(1, "Сними обучающее видео"), JSON.stringify({ event: "edit", id: 1, text: "Сними обучающее видео с экрана" })].join("\n") + "\n");
  // Прежняя часть ленты — после ротации.
  writeFileSync(join(dir, "state", "chat-log", `${OWNER}.jsonl.1`), message(0, "С чего всё началось") + "\n");
  // Копия письма коллеги, записанная прежней версией мимо state.
  writeFileSync(join(dir, "chat-log", `${OWNER}.jsonl`), message(2, "📩 Сообщение от агента «Монтажёр»", true) + "\n");
  writeFileSync(join(dir, "state", "schedule.json"), JSON.stringify({ version: 1, crons: [{ owner: dir, expression: "0 12 * * 1", timezone: "Europe/Moscow", prompt: "Отчёт за неделю" }, { owner: "panel-timers", expression: "* * * * *", prompt: "не своё" }], wakeups: [], locks: {} }));
}

test("Claude → Codex: тот же бот, люди, группы и история; сессия Claude отложена, токен не лежит открытым", () => {
  const s = sandbox({ engine: "claude", defaultModel: "claude-opus-5-5", chatRouting: { mode: "per-chat", unaddressed: "first-responder" }, browser: true });
  try {
    claudeAgent(s.claudeDir);
    // Группы у моста Codex есть (docs/ЧАТЫ.md): группа переходит вместе с людьми.
    access(s.claudeDir, { groups: { "-100": { requireMention: true, allowFrom: [OWNER] } } });
    const result = switchAgentEngine("smm", "codex", { env: s.env, now: new Date(T0), ...s.tokens });
    const agent = loadConfig(join(s.env.AGENT_CONSOLE_HOME, "config.json")).agents[0];
    assert.equal(agent.engine, "codex");
    assert.equal(agent.defaultModel, "gpt-6.2-sol");
    assert.equal(agent.enabled, true);
    assert.equal(agent.purpose, "СММщик");
    // Режим чатов и адресат в группе — прежние: «сессия на чат» есть и у моста Codex.
    assert.deepEqual([agent.chatRouting.mode, agent.chatRouting.unaddressed], ["per-chat", "first-responder"]);
    assert.equal(agent.browser, undefined);
    assert.equal(existsSync(s.claudeDir), false);
    assert.equal(readFileSync(join(s.codexDir, "token.test"), "utf8"), TOKEN);
    assert.equal(existsSync(join(s.codexDir, ".env")), false, "токен открытым текстом в каталоге Codex");
    assert.deepEqual(JSON.parse(readFileSync(join(s.codexDir, "access.json"), "utf8")).allowFrom, [OWNER]);
    assert.deepEqual(JSON.parse(readFileSync(join(s.codexDir, "access.json"), "utf8")).groups, { "-100": { requireMention: true, allowFrom: [OWNER] } });
    assert.match(readFileSync(join(s.codexDir, "state", "chat-log", `${OWNER}.jsonl`), "utf8"), /Сделай пост про турнир/);
    assert.equal(existsSync(join(s.codexDir, "chat-log", `${OWNER}.jsonl`)), false);
    const aside = readdirSync(s.codexDir).find((n) => n.startsWith("previous-claude-"));
    assert.ok(aside, "сессия Claude отложена, а не стёрта");
    assert.equal(readFileSync(join(s.codexDir, aside, "session.id"), "utf8"), "s-1");
    assert.equal(result.approval, "off");
    assert.match(result.handover, /^\[Панель агентов\] Владелец перевёл тебя с движка Claude на Codex/);
    assert.match(result.handover, /Сделай пост про турнир/);
    assert.match(result.handover, new RegExp(`chat_id ${OWNER}`), "новый движок знает, куда писать владельцу");
    assert.match(result.handover, /0 9 \* \* \* — Проверь комментарии/);
  } finally { s.cleanup(); }
});

test("Codex → Claude: история из обоих мест одним архивом, правка на месте, своё расписание — в письме", () => {
  const s = sandbox({ engine: "codex", defaultModel: "gpt-5.6-sol", effort: "high", sandbox: "workspace-write" });
  try {
    codexAgent(s.codexDir);
    const result = switchAgentEngine("smm", "claude", { env: s.env, now: new Date(T0), ...s.tokens });
    const agent = loadConfig(join(s.env.AGENT_CONSOLE_HOME, "config.json")).agents[0];
    assert.equal(agent.engine, "claude");
    assert.equal(agent.defaultModel, DEFAULT_CLAUDE_MODEL);
    assert.equal(agent.effort, undefined);
    assert.equal(agent.sandbox, undefined);
    assert.match(readFileSync(join(s.claudeDir, ".env"), "utf8"), new RegExp(`TELEGRAM_BOT_TOKEN=${TOKEN}`));
    assert.equal(readFileSync(join(s.claudeDir, "model.txt"), "utf8"), DEFAULT_CLAUDE_MODEL);
    assert.equal(existsSync(join(s.claudeDir, "state")), false, "состояние моста отложено");
    const log = readFileSync(join(s.claudeDir, "chat-log", `${OWNER}.jsonl`), "utf8");
    assert.match(log, /Монтажёр/);
    assert.match(log.split("\n")[0], /С чего всё началось/, "прежняя часть — впереди");
    assert.equal(existsSync(join(s.claudeDir, "chat-log", `${OWNER}.jsonl.1`)), false);
    assert.match(result.handover, /Сними обучающее видео с экрана/, "правка применена после слияния");
    assert.match(result.handover, /0 12 \* \* 1 \(Europe\/Moscow\) — Отчёт за неделю/);
    assert.doesNotMatch(result.handover, /не своё/, "задания таймеров панели остаются у панели");
  } finally { s.cleanup(); }
});

test("живой агент, нет токена, тот же движок — отказ, ничего не тронуто", () => {
  const s = sandbox({ engine: "claude" });
  try {
    claudeAgent(s.claudeDir);
    const before = readFileSync(join(s.env.AGENT_CONSOLE_HOME, "config.json"), "utf8");
    assert.throws(() => switchAgentEngine("smm", "codex", { env: s.env, ...s.tokens, alive: () => true }), (e) => e.key === "registry.engine.alive");
    assert.throws(() => switchAgentEngine("smm", "claude", { env: s.env, ...s.tokens }), (e) => e.key === "registry.engine.same");
    access(s.claudeDir);
    assert.throws(() => switchAgentEngine("smm", "codex", { env: s.env, ...s.tokens, readToken: () => "" }), (e) => e.key === "registry.engine.no_token");
    assert.throws(() => switchAgentEngine("smm", "codex", { env: s.env, ...s.tokens, model: "Bad Model" }), (e) => e.key === "registry.model.bad_codex");
    assert.equal(readFileSync(join(s.env.AGENT_CONSOLE_HOME, "config.json"), "utf8"), before);
    assert.ok(existsSync(join(s.claudeDir, ".env")));
    assert.equal(existsSync(s.codexDir), false);
  } finally { s.cleanup(); }
});

test("токен не зашифровался — не сдвинуто ничего", () => {
  const s = sandbox({ engine: "claude" });
  try {
    claudeAgent(s.claudeDir);
    const before = loadConfig(join(s.env.AGENT_CONSOLE_HOME, "config.json"));
    assert.throws(() => switchAgentEngine("smm", "codex", { env: s.env, ...s.tokens, writeToken: () => { throw new Error("DPAPI"); } }), /DPAPI/);
    assert.deepEqual(loadConfig(join(s.env.AGENT_CONSOLE_HOME, "config.json")), before);
    assert.ok(existsSync(join(s.claudeDir, ".env")), "каталог на месте, агент Claude цел");
    assert.equal(existsSync(s.codexDir), false);
  } finally { s.cleanup(); }
});

test("2FA: одобрение переходит, только если список тот же, что одобрен кодом", () => {
  for (const drift of [false, true]) {
    const s = sandbox({ engine: "claude" });
    try {
      claudeAgent(s.claudeDir);
      const { secret } = beginEnrollment(s.env, { ownerUserId: OWNER, now: T0 });
      confirmEnrollment(s.env, totp(base32Decode(secret), T0 / 1000), T0);
      writeApproval(s.env, "claude", "smm", readProjection("claude", "smm", { env: s.env }).projection, "test", T0);
      if (drift) access(s.claudeDir, { allowFrom: [OWNER, "6666"] });
      const result = switchAgentEngine("smm", "codex", { env: s.env, now: new Date(T0), ...s.tokens });
      assert.equal(result.approval, drift ? "needed" : "carried");
      assert.equal(Boolean(getApproval(s.env, "codex-registry", "smm")?.valid), !drift);
      assert.match(changeEngineText(result), drift ? /ждёт подтверждения кодом/ : /одобрение перешло/);
    } finally { s.cleanup(); }
  }
});

test("целиком: письмо новому движку в его очередь и просьба поднять; выключенный остаётся выключенным", async () => {
  for (const enabled of [true, false]) {
    const s = sandbox({ engine: "codex", enabled });
    try {
      codexAgent(s.codexDir);
      const result = await changeEngine("smm", "claude", { env: s.env, now: new Date(T0), ...s.tokens });
      assert.equal(loadConfig(join(s.env.AGENT_CONSOLE_HOME, "config.json")).agents[0].enabled, enabled);
      const inbox = readInbox("smm", s.env);
      assert.equal(inbox.length, 1);
      assert.match(inbox[0].prompt, /перевёл тебя с движка Codex на Claude/);
      assert.equal(existsSync(startRequestFile("smm", s.env)), enabled);
      assert.match(changeEngineText(result), /теперь на Claude/);
    } finally { s.cleanup(); }
  }
  const s = sandbox({ engine: "claude" });
  try {
    claudeAgent(s.claudeDir);
    await changeEngine("smm", "codex", { env: s.env, now: new Date(T0), ...s.tokens });
    const schedule = JSON.parse(readFileSync(join(s.codexDir, "state", "schedule.json"), "utf8"));
    assert.equal(schedule.wakeups.length, 1, "мост Codex берёт письмо своим планировщиком");
    assert.match(schedule.wakeups[0].prompt, /с движка Claude на Codex/);
  } finally { s.cleanup(); }
});

test("запись на новом движке: модель по умолчанию нового, поля Codex — только у Codex, chatRouting общий у обоих — остаётся", () => {
  const routing = { mode: "shared", unaddressed: "first-responder" };
  const codex = switchedRecord({ id: "a", engine: "claude", defaultModel: "claude-opus-5-5", chatRouting: routing, browser: false, extra: 1 }, "codex", { codex: { effort: "low" } });
  assert.deepEqual([codex.engine, codex.defaultModel, codex.effort, codex.extra, "browser" in codex], ["codex", "gpt-6.2-sol", "low", 1, false]);
  assert.deepEqual(codex.chatRouting, routing, "адресат в группе — тот же у обоих движков");
  const claude = switchedRecord({ id: "a", engine: "codex", defaultModel: "gpt-5.6-sol", effort: "high", sandbox: "read-only" }, "claude", { model: "claude-sonnet-5-5" });
  assert.deepEqual([claude.engine, claude.defaultModel, "effort" in claude, "sandbox" in claude], ["claude", "claude-sonnet-5-5", false, false]);
});

test("Windows: перенесённый в Claude каталог сразу закрыт от песочниц Codex; на Linux и macOS — не нужно", () => {
  const calls = [];
  const run = (program, args) => { calls.push([program, ...args]); return { status: 0 }; };
  assert.equal(closeFromCodexSandboxes("D:\\a\\smm", { platform: "win32", run }), true);
  assert.match(calls[0][0], /icacls\.exe$/i);
  assert.deepEqual(calls[0].slice(1), ["D:\\a\\smm", "/deny", "CodexSandboxUsers:(OI)(CI)(R)", "/Q"]);
  for (const platform of ["linux", "darwin"]) assert.equal(closeFromCodexSandboxes("/a/smm", { platform, run }), false);
  assert.equal(calls.length, 1);
});

/** Все файлы папки: путь → содержимое. */
function tree(root) {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name)).sort().map((file) => [file, readFileSync(file, "utf8")]));
}
const registryOf = (s) => join(s.env.AGENT_CONSOLE_HOME, "config.json");
const editRegistry = (s, change) => { const config = loadConfig(registryOf(s)); change(config); saveConfig(config, registryOf(s)); };

test("сбой посреди переноса Claude → Codex: сессия, архив чата, токены и запись в реестре — прежние", () => {
  const s = sandbox({ engine: "claude" });
  try {
    claudeAgent(s.claudeDir);
    // session.id и model.txt уже отложены, когда файл расписания не встаёт: его место занято папкой.
    const stamp = new Date(T0).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    mkdirSync(join(s.claudeDir, `previous-claude-${stamp}`, "panel-schedule.json", "x"), { recursive: true });
    const before = tree(s.claudeDir);
    const registry = loadConfig(registryOf(s));
    const writeToken = (dir, token, { env }) => { mkdirSync(dirname(codexTokenPath(dir, { env })), { recursive: true }); writeFileSync(codexTokenPath(dir, { env }), token); };
    assert.throws(() => switchAgentEngine("smm", "codex", { env: s.env, now: new Date(T0), ...s.tokens, writeToken }));
    assert.deepEqual(tree(s.claudeDir), before);
    assert.equal(existsSync(codexTokenPath(s.claudeDir, { env: s.env })), false, "токен Codex убран");
    assert.equal(existsSync(s.codexDir), false);
    assert.deepEqual(loadConfig(registryOf(s)), registry, "агент снова включён");
  } finally { s.cleanup(); }
});

/** run, пока переименование в to отказывает «занято» первые times раз. → сколько отказов было. */
function whileBusy(to, times, run) {
  const original = fs.renameSync;
  let fired = 0;
  fs.renameSync = (from, target) => {
    if (target === to && fired < times) { fired += 1; throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); }
    return original(from, target);
  };
  syncBuiltinESMExports();
  try { run(); } finally { fs.renameSync = original; syncBuiltinESMExports(); }
  return fired;
}
/** Смена, которую срывает последняя запись: агенту посреди переноса сменили проект. */
const conflicting = (s) => () => switchAgentEngine("smm", "codex", { env: s.env, now: new Date(T0), ...s.tokens, writeToken: (dir, token) => {
  s.tokens.writeToken(dir, token);
  editRegistry(s, (c) => { c.projects.push({ ...c.projects[0], id: "work" }); c.agents[0].project = "work"; });
} });

test("каталог на обратном пути занят на миг — возвращается повтором, агент снова включён", () => {
  const s = sandbox({ engine: "claude" });
  try {
    claudeAgent(s.claudeDir);
    const fired = whileBusy(s.claudeDir, 3, () => assert.throws(conflicting(s), (e) => e.key === "registry.config.conflict"));
    assert.equal(fired, 3);
    assert.equal(readFileSync(join(s.claudeDir, "session.id"), "utf8"), "s-1");
    assert.equal(existsSync(s.codexDir), false);
    assert.equal(loadConfig(registryOf(s)).agents[0].enabled, true);
  } finally { s.cleanup(); }
});

test("каталог не вернулся — агент остаётся выключенным, ошибка говорит, что и где", () => {
  const s = sandbox({ engine: "claude" });
  try {
    claudeAgent(s.claudeDir);
    whileBusy(s.claudeDir, Infinity, () => assert.throws(conflicting(s), (e) => e.key === "registry.undo.agent_off" && e.params.id === "smm" && e.params.paths === s.codexDir && e.cause.key === "registry.config.conflict"));
    assert.equal(readFileSync(join(s.codexDir, "session.id"), "utf8"), "s-1", "остальное возвращено в самом каталоге");
    const [agent] = loadConfig(registryOf(s)).agents;
    assert.deepEqual([agent.engine, agent.enabled], ["claude", false]);
  } finally { s.cleanup(); }
});

test("сбой записи реестра Codex → Claude: всё на месте, чужая правка цела, запрет песочницам снят", () => {
  const s = sandbox({ engine: "codex", defaultModel: "gpt-5.6-sol" });
  try {
    codexAgent(s.codexDir);
    writeFileSync(join(s.codexDir, "state", "thread.json"), JSON.stringify({ at: join(s.codexDir, "state") }));
    const before = tree(s.codexDir);
    const acl = [];
    // Каталог закрывается последним перед токеном: в этот миг другой процесс меняет агенту проект.
    const runAcl = (_program, args) => {
      acl.push(args[1]);
      if (args[1] === "/deny") editRegistry(s, (c) => { c.projects.push({ ...c.projects[0], id: "work" }); c.agents[0].project = "work"; });
      return { status: 0 };
    };
    assert.throws(() => switchAgentEngine("smm", "claude", { env: s.env, now: new Date(T0), ...s.tokens, platform: "win32", runAcl }), (e) => e.key === "registry.config.conflict");
    assert.deepEqual(acl, ["/deny", "/remove:d"]);
    assert.deepEqual(tree(s.codexDir), before, "состояние моста, оба архива и пути в записях — прежние, .env нет");
    assert.equal(existsSync(s.claudeDir), false);
    const [agent] = loadConfig(registryOf(s)).agents;
    assert.deepEqual([agent.engine, agent.enabled, agent.project], ["codex", true, "work"]);
  } finally { s.cleanup(); }
});

test("правка реестра из другого места посреди переноса не теряется", () => {
  const s = sandbox({ engine: "claude" });
  try {
    claudeAgent(s.claudeDir);
    const writeToken = (dir, token) => {
      s.tokens.writeToken(dir, token);
      editRegistry(s, (c) => { c.agents[0].role = "новая роль"; c.agents.push({ id: "other", project: "life", engine: "claude" }); });
    };
    switchAgentEngine("smm", "codex", { env: s.env, now: new Date(T0), ...s.tokens, writeToken });
    const { agents } = loadConfig(registryOf(s));
    assert.deepEqual(agents.map((a) => [a.id, a.engine, a.enabled]), [["smm", "codex", true], ["other", "claude", true]]);
    assert.equal(agents[0].role, "новая роль");
  } finally { s.cleanup(); }
});

test("между движками одного моста (Codex → Local) архив чата остаётся у агента, а не в отложенном", () => {
  const s = sandbox({ engine: "codex" });
  try {
    codexAgent(s.codexDir);
    const file = join(s.env.AGENT_CONSOLE_HOME, "model-server", "config.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ enabled: true, engine: "b1", model: "tiny-q4.gguf", template: "qwen35" }));
    const result = switchAgentEngine("smm", "local", { env: s.env, now: new Date(T0), ...s.tokens, readToken: () => TOKEN });
    assert.match(readFileSync(join(s.codexDir, "state", "chat-log", `${OWNER}.jsonl`), "utf8"), /обучающее видео[^]*Монтажёр/);
    assert.match(result.handover, /Сними обучающее видео с экрана/);
  } finally { s.cleanup(); }
});
