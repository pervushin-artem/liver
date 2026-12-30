// Общие правила лаунчеров Linux и macOS (console-core/launcher.mjs) и лаунчеры Claude по
// чатам и секретаря. Роутер и мост подменены, токены выдуманные. Codex — test-launch-codex.mjs.
import { APPROVED_ACCESS, readApproved, setApproved } from "../console-core/approved-access.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { AgentAlreadyRunningError } from "../console-core/agent-lease.mjs";
import { launchClaudeChats, prepareClaudeChats } from "../console-core/launch-claude-chats.mjs";
import { launchSecretary } from "../console-core/launch-secretary.mjs";
import { resolveLaunchAgent, waitForStop, withGuardedLaunch } from "../console-core/launcher.mjs";
import { Secretary, loadConfig, startSecretary } from "../secretary-bridge/bridge.mjs";

const TOKEN = "123456789:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const SESSION = "11111111-2222-3333-4444-555555555555";
const ok = { start: true, state: "approved", enforced: true, snapshot: '{"allowFrom":["1"]}' };
// Лаунчер Windows отклоняет сам; остальная его логика от системы не зависит и
// проверяется везде с подменёнными замком и сверкой.
const platform = "linux";

function guard(steps, decisions = {}) {
  return {
    acquire: async (dir, token) => { steps.push(`lock:${token === TOKEN}`); return { release: async () => { steps.push("unlock"); } }; },
    enforce: async (kind, id, { dir, token }) => { steps.push(`guard:${kind}:${id}${dir ? ":dir" : ""}:${token === TOKEN}`); return decisions[kind] ?? ok; },
    log: (text) => steps.push(`log:${text}`),
  };
}

async function withWorld(run) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "launchers-")));
  const at = (...parts) => join(root, ...parts);
  const env = {
    AGENT_CONSOLE_HOME: at("home"), AGENT_CONSOLE_CLAUDE_CHANNELS: at("claude"), AGENT_CONSOLE_CODEX_CHANNELS: at("codex"),
    AGENT_CONSOLE_SECRETARY_HOME: at("secretary"), AGENT_CONSOLE_CLAUDE_JSON: at("claude.json"), USERPROFILE: root,
  };
  const config = {
    version: 1, projects: [{ id: "a", workDir: at("work"), dataDir: at("data") }, { id: "b", workDir: at("other") }],
    agents: [{ id: "a-bot", engine: "claude", project: "a", purpose: "Почта", chatRouting: { mode: "per-chat" } }, { id: "b-bot", engine: "claude", project: "b" }],
  };
  for (const dir of ["work", "other", "home/agents/a-bot", "claude/a-bot", "secretary/sec"]) mkdirSync(at(...dir.split("/")), { recursive: true });
  const save = () => writeFileSync(at("home", "config.json"), JSON.stringify(config));
  save();
  writeFileSync(at("home", "agents", "a-bot", "prompt.md"), "Ты почтальон.");
  writeFileSync(at("claude", "a-bot", ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
  try { await run({ at, env, config, save }); } finally { removeTestDir(root); }
}

test("порядок: замок, все сверки по очереди, работа, замок свободен", async () => {
  const steps = [];
  const checks = [{ kind: "claude", id: "a" }, { kind: "claude-chats", id: "a" }];
  const result = await withGuardedLaunch({ ...guard(steps, { claude: { ...ok, state: "drift", message: "возвращён" } }), stateDir: ".", token: TOKEN, checks }, async (decisions) => {
    steps.push(`work:${decisions.map((d) => d.state)}`);
    return 7;
  });
  assert.equal(result, 7);
  assert.deepEqual(steps, ["lock:true", "guard:claude:a:true", "log:Доступ: возвращён", "guard:claude-chats:a:true", "work:drift,approved", "unlock"]);
});

test("отказ любой сверки, непонятный ответ и сбой — работа не начинается, замок свободен", async () => {
  const checks = [{ kind: "claude", id: "a" }, { kind: "claude-chats", id: "a" }];
  for (const kind of ["claude", "claude-chats"]) {
    for (const answer of [{ start: false, state: "tampered", message: "подделка" }, {}, { start: "yes" }]) {
      const steps = [];
      await assert.rejects(withGuardedLaunch({ ...guard(steps, { [kind]: answer }), stateDir: ".", token: TOKEN, checks }, () => assert.fail("работа началась")), /^Error: доступ: /);
      assert.equal(steps.at(-1), "unlock");
    }
  }
  const steps = [];
  await assert.rejects(withGuardedLaunch({ ...guard(steps), enforce: async () => undefined, stateDir: ".", token: TOKEN, checks }, () => assert.fail()), /не ответила/);
  await assert.rejects(withGuardedLaunch({ ...guard(steps), stateDir: ".", token: "", checks }, () => assert.fail()), /нет токена/);
  await assert.rejects(withGuardedLaunch({ ...guard(steps), stateDir: ".", token: TOKEN, checks }, async () => { throw new Error("сбой работы"); }), /сбой работы/);
  assert.equal(steps.filter((s) => s.startsWith("lock")).length, steps.filter((s) => s === "unlock").length);
});

test("остановка: по первому сигналу, повторный не мешает, ошибка не теряется", async () => {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const source = new EventEmitter();
    let stops = 0;
    const waiting = waitForStop(async () => { stops++; }, { source });
    source.emit(signal);
    source.emit("SIGTERM");
    await waiting;
    assert.equal(stops, 1);
  }
  const source = new EventEmitter();
  const waiting = waitForStop(() => { throw new Error("не остановился"); }, { source });
  source.emit("SIGTERM");
  await assert.rejects(waiting, /не остановился/);
});

test("Claude по чатам: две сверки, общая сессия отложена, роутер получает точную спецификацию", () => withWorld(async ({ at, env }) => {
  writeFileSync(at("claude", "a-bot", "session.id"), SESSION);
  const steps = [];
  let spec;
  const router = { stop: async () => { steps.push("stop"); }, drained: new Promise(() => {}) };
  await launchClaudeChats("a-bot", {
    env, platform, ...guard(steps, { claude: ok, "claude-chats": { ...ok, snapshot: '{"full":[]}' } }),
    trust: () => { steps.push("trust"); return { state: "trusted" }; },
    loadRouter: async () => ({ readToken: (dir) => (dir === at("claude", "a-bot") ? TOKEN : ""), runRouter: async (s) => { steps.push("router"); spec = s; return router; } }),
    wait: async (stop) => { steps.push("wait"); await stop(); },
  });
  assert.deepEqual(steps, ["lock:true", "guard:claude:a-bot:true", "guard:claude-chats:a-bot:true", "trust", "router", "wait", "stop", "unlock"]);
  assert.equal(readFileSync(at("claude", "a-bot", "session.shared.id"), "utf8"), SESSION);
  assert.equal(existsSync(at("claude", "a-bot", "session.id")), false);
  assert.equal(spec.accessStatic, true);
  assert.deepEqual([env.TELEGRAM_APPROVED_ACCESS, env.TELEGRAM_APPROVED_CHATS], [ok.snapshot, '{"full":[]}'], "роутер получает ровно сверенное");
  assert.equal(spec.rolePrompt, "Ты почтальон.");
  assert.equal(spec.effort, "", "ступень не задана — пусто, сессии без флага --effort");
  assert.deepEqual(spec.sessionEnv, { AGENT_CONSOLE_AGENT_ID: "a-bot", AGENT_CONSOLE_ENGINE: "claude", AGENT_CONSOLE_PROJECT_ID: "a", AGENT_PROJECT_DIR: at("work"), AGENT_PROJECT_DATA_DIR: at("data") });
  assert.ok(spec.baseSettings.permissions.deny.length > 0);
  const text = JSON.stringify(spec);
  assert.ok(!text.includes(TOKEN) && !/owner/i.test(Object.keys(spec).join()), "ни токена, ни владельца");
}));

test("Claude по чатам: отказ сверки профилей не трогает сессию; общий режим и чужой вид — отказ", () => withWorld(async ({ at, env, config, save }) => {
  writeFileSync(at("claude", "a-bot", "session.id"), SESSION);
  const steps = [];
  const options = {
    env, platform, ...guard(steps, { "claude-chats": { start: false, state: "unapproved", message: "не одобрено" } }),
    trust: () => assert.fail("до одобрения ничего не меняется"),
    loadRouter: async () => ({ readToken: () => TOKEN, runRouter: () => assert.fail("роутер запущен") }),
  };
  await assert.rejects(launchClaudeChats("a-bot", options), /не одобрено/);
  assert.equal(readFileSync(at("claude", "a-bot", "session.id"), "utf8"), SESSION);
  assert.equal(existsSync(at("claude", "a-bot", "model.txt")), false);
  await assert.rejects(launchClaudeChats("a-bot", { ...options, platform: "win32" }), /launch\.ps1/);
  config.agents[0].chatRouting.mode = "shared";
  save();
  assert.throws(() => prepareClaudeChats("a-bot", { env }), /общем режиме/);
  assert.throws(() => resolveLaunchAgent("a-bot", "codex", { env }), /не Codex/);
}));

test("секретарь: сверка по каталогу, настройки читаются после неё, падение — ошибка", () => withWorld(async ({ at, env }) => {
  const dir = at("secretary", "sec");
  const steps = [];
  const options = { env, platform, ...guard(steps), wait: async (stop) => { steps.push("wait"); await stop(); } };
  await assert.rejects(launchSecretary(dir, options), /нет настроек секретаря/);
  writeFileSync(join(dir, "secretary.json"), JSON.stringify({ token: TOKEN, operatorChatId: "999" }));
  let seen;
  await launchSecretary(dir, {
    ...options,
    enforce: async (...args) => { writeFileSync(join(dir, "secretary.json"), JSON.stringify({ token: TOKEN, operatorChatId: "111" })); return guard(steps).enforce(...args); },
    loadSecretary: async () => ({ startSecretary: (d) => { seen = JSON.parse(readFileSync(join(d, "secretary.json"), "utf8")).operatorChatId; return { running: new Promise(() => {}), stop: async () => { steps.push("stop"); } }; } }),
  });
  assert.equal(seen, "111", "мост получил возвращённые настройки");
  assert.equal(env.TELEGRAM_APPROVED_ACCESS, ok.snapshot);
  assert.deepEqual(steps, ["lock:true", "guard:secretary:sec:dir:true", "wait", "stop", "unlock"]);
  steps.length = 0;
  const crashed = (running) => launchSecretary(dir, { ...options, wait: () => new Promise(() => {}), loadSecretary: async () => ({ startSecretary: () => ({ running, stop: async () => {} }) }) });
  await assert.rejects(crashed(Promise.reject(new Error("сбой"))), /сбой/);
  await assert.rejects(crashed(Promise.resolve()), /неожиданно остановился/);
  assert.equal(steps.filter((s) => s === "unlock").length, 2);
}));

test("сверенный список: ставится, снимается без 2FA, без него — отказ", () => {
  const env = { [APPROVED_ACCESS]: "чужой" };
  setApproved(APPROVED_ACCESS, { start: true, enforced: false }, env);
  assert.deepEqual(env, {}, "унаследованное от другого агента снято");
  assert.throws(() => setApproved(APPROVED_ACCESS, { start: true, enforced: true }, env), /не вернула/);
  setApproved(APPROVED_ACCESS, ok, env);
  assert.deepEqual(readApproved(APPROVED_ACCESS, env), { allowFrom: ["1"] });
  for (const bad of [undefined, "", "{", "null", "[]", "5"]) assert.equal(readApproved(APPROVED_ACCESS, { [APPROVED_ACCESS]: bad }), null, String(bad));
});

test("секретарь: владелец и аккаунт — из сверки, остальное из файла", () => withWorld(async ({ at }) => {
  const dir = at("secretary", "sec");
  // Поправили после сверки: и оператора, и id аккаунта, которого в одобренном нет.
  writeFileSync(join(dir, "secretary.json"), JSON.stringify({ token: TOKEN, operatorChatId: "666", businessOwnerUsername: "evil", businessOwnerId: "666", model: "m" }));
  const pick = ({ operatorChatId, businessOwnerUsername, businessOwnerId, model }) => [operatorChatId, businessOwnerUsername, businessOwnerId, model];
  const approved = { [APPROVED_ACCESS]: JSON.stringify({ operatorChatId: "111", businessOwnerUsername: "owner" }) };
  assert.deepEqual(pick(loadConfig(dir, approved)), ["111", "owner", "", "m"]);
  assert.deepEqual(pick(loadConfig(dir, {})), ["666", "evil", "666", "m"], "негатив-контроль: без 2FA действует файл");
  assert.throws(() => loadConfig(dir, { [APPROVED_ACCESS]: "{" }), /повреждены/);
}));

test("остановка секретаря отменяет ответы и подготовку и убирает bridge.pid", () => withWorld(async ({ at }) => {
  const dir = at("secretary", "sec");
  writeFileSync(join(dir, "secretary.json"), JSON.stringify({ token: TOKEN, knowledgeDir: dir }));
  const run = Secretary.prototype.run;
  Secretary.prototype.run = () => new Promise(() => {});
  try {
    const service = startSecretary(dir);
    assert.equal(readFileSync(join(dir, "bridge.pid"), "utf8"), String(process.pid));
    let cancelled = 0;
    service.secretary.timers.set("1", setTimeout(() => assert.fail("ответ после остановки"), 30));
    service.secretary.running.set("2", { cancel: () => { cancelled++; } });
    await service.stop();
    assert.equal(cancelled, 1);
    assert.equal(service.secretary.timers.size + service.secretary.running.size, 0);
    assert.equal(existsSync(join(dir, "bridge.pid")), false);
    service.secretary.replan("1");
    assert.equal(service.secretary.timers.size, 0, "после остановки новое не планируется");
    await new Promise((done) => setTimeout(done, 60));
  } finally { Secretary.prototype.run = run; }
}));

const launchers = ["launch-codex.mjs", "launch-claude-chats.mjs", "launch-claude-shared.mjs", "launch-secretary.mjs"];
test("из командной строки: причина и код 1; import ничего не запускает", () => withWorld(async ({ env }) => {
  for (const name of launchers) {
    const file = fileURLToPath(new URL(`../console-core/${name}`, import.meta.url));
    for (const args of [[], ["нет-такого"], ["a", "b"]]) {
      const r = spawnSync(process.execPath, [file, ...args], { env: { ...process.env, ...env }, encoding: "utf8", windowsHide: true, timeout: 30_000 });
      assert.equal(r.status, 1, `${name} ${args}: ${r.stderr}`);
      assert.match(r.stderr, /^Агент не запущен: /m);
    }
  }
}));

test("каждый лаунчер идёт через общие правила и не обходит их", () => {
  const dir = new URL("../console-core/", import.meta.url);
  assert.deepEqual(readdirSync(dir).filter((name) => /^launch-.*\.mjs$/.test(name) && name !== "launch-plan.mjs").sort(), [...launchers].sort(), "новый лаунчер — в этот список");
  for (const name of launchers) {
    const text = readFileSync(new URL(name, dir), "utf8");
    for (const rule of ["refuseOnWindows(", "withGuardedLaunch(", "securePrivateRoots(", "await runLauncher("]) assert.ok(text.includes(rule), `${name}: ${rule}`);
    assert.doesNotMatch(text, /enforceAtLaunch|acquireAgentLease|child_process/, name);
  }
  assert.ok(new AgentAlreadyRunningError("bot") instanceof Error);
});
