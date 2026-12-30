// Правка реестра (console-core/registry-edit.mjs, guard-cli registry …): без кода и с
// неверным кодом — ничего не меняется; агент с «весь компьютер» правит без кода, если
// команда — потомок его процесса; показ — только то, что агенту открыто;
// перенос папки — только при остановленных агентах проекта и вместе с разговорами.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, readPrompt } from "../console-core/config.mjs";
import { beginEnrollment, confirmEnrollment, setReach } from "../console-core/guard.mjs";
import { claudeProjectKey } from "../console-core/isolation.mjs";
import { configPath } from "../console-core/paths.mjs";
import { ancestorsIn, parsePidTable } from "../console-core/platform/processes.mjs";
import { editAgent, editProject, editsWithoutCode, registryView } from "../console-core/registry-edit.mjs";
import { base32Decode, totp } from "../console-core/totp.mjs";

const T0 = 1_900_000_000_000;
const CLI = fileURLToPath(new URL("../console-core/guard-cli.mjs", import.meta.url));

function world({ t0 = T0 } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "regedit-")));
  const at = (...parts) => join(root, ...parts);
  const env = {
    AGENT_CONSOLE_HOME: at("home"), AGENT_CONSOLE_CLAUDE_CHANNELS: at("channels"), AGENT_CONSOLE_CODEX_CHANNELS: at("codex"),
    AGENT_CONSOLE_SECRETARY_HOME: at("secretary"), CODEX_HOME: at("codex-home"), USERPROFILE: root, HOME: root,
  };
  for (const dir of ["home/agents/a-bot", "channels/a-bot", "codex", "secretary", "codex-home", "work/a", "work/b"]) mkdirSync(at(...dir.split("/")), { recursive: true });
  writeFileSync(at("work", "a", "notes.txt"), "x");
  writeFileSync(at("channels", "a-bot", ".env"), "TELEGRAM_BOT_TOKEN=123:SECRET-TOKEN\n");
  writeFileSync(at("home", "agents", "a-bot", "prompt.md"), "Старая роль\n");
  writeFileSync(at("home", "config.json"), JSON.stringify({
    version: 1,
    projects: [{ id: "a", name: "Тест", workDir: at("work", "a") }, { id: "b", name: "B", workDir: at("work", "b"), isolated: true }],
    agents: [{ id: "a-bot", engine: "claude", project: "a", purpose: "chat-test-1" }, { id: "b-bot", engine: "claude", project: "b" }],
  }));
  const { secret } = beginEnrollment(env, { ownerUserId: "1001", now: t0 });
  const key = base32Decode(secret);
  confirmEnrollment(env, totp(key, t0 / 1000), t0);
  let clock = t0;
  const next = () => { clock += 30_000; return { code: totp(key, clock / 1000), now: clock }; };
  return { root, at, env, key, next, cleanup: () => removeTestDir(root) };
}
const config = (w) => loadConfig(configPath(w.env));
const fleet = (agents) => ({ running: true, agents });

test("правка проекта и агента: без кода и с неверным кодом — ничего, верным — записано", () => {
  const w = world();
  try {
    const before = readFileSync(configPath(w.env), "utf8");
    assert.throws(() => editProject("a", { name: "Дом" }, "", { env: w.env, now: w.next().now }), /код/i);
    assert.throws(() => editProject("a", { name: "Дом" }, "000000", { env: w.env, now: w.next().now }), /код/i);
    assert.equal(readFileSync(configPath(w.env), "utf8"), before, "реестр не тронут");
    const ok = w.next();
    editProject("a", { name: "Дом" }, ok.code, { env: w.env, now: ok.now });
    assert.equal(config(w).projects.find((p) => p.id === "a").name, "Дом");
    assert.throws(() => editProject("a", { name: "Ещё" }, ok.code, { env: w.env, now: ok.now + 1 }), /код/i, "тот же код второй раз не проходит");

    const prompt = w.at("role.md");
    writeFileSync(prompt, "Помощник по быту. Задачи — в переписке.\n");
    assert.throws(() => editAgent("a-bot", { name: "Помощник", promptFile: prompt }, "111111", { env: w.env, now: w.next().now }), /код/i);
    assert.equal(readPrompt(config(w), "a-bot", w.env), "Старая роль\n");
    const ok2 = w.next();
    editAgent("a-bot", { name: "Помощник", role: "быт", promptFile: prompt }, ok2.code, { env: w.env, now: ok2.now });
    const agent = config(w).agents.find((a) => a.id === "a-bot");
    assert.deepEqual([agent.purpose, agent.role], ["Помощник", "быт"]);
    assert.equal(readPrompt(config(w), "a-bot", w.env), "Помощник по быту. Задачи — в переписке.\n");
    assert.throws(() => editAgent("a-bot", {}, w.next().code, { env: w.env }), /нет изменений/, "пустая правка — отказ, код не тратится зря");
  } finally { w.cleanup(); }
});

test("показ: агенту — свой проект, с «весь компьютер» — все; токенов нет", () => {
  const w = world();
  try {
    const own = registryView({ env: w.env, caller: { kind: "agent", id: "a-bot" } });
    assert.deepEqual(own.map((p) => p.id), ["a"]);
    assert.throws(() => registryView({ env: w.env, caller: { kind: "agent", id: "a-bot" }, project: "b" }), /весь компьютер/);
    const ok = w.next();
    setReach(["a-bot"], "computer", ok.code, { env: w.env, now: ok.now });
    const all = registryView({ env: w.env, caller: { kind: "agent", id: "a-bot" } });
    assert.deepEqual(all.map((p) => p.id), ["a", "b"]);
    assert.equal(all[0].agents[0].prompt, "Старая роль\n");
    assert.doesNotMatch(JSON.stringify(all), /SECRET-TOKEN|access\.json/);
    assert.deepEqual(registryView({ env: w.env, caller: { kind: "operator" } }).map((p) => p.id), ["a", "b"]);
  } finally { w.cleanup(); }
});

test("изоляция проекта: включить — без кода, выключить — только кодом; показ следует ей", () => {
  const w = world();
  try {
    const asAgent = { kind: "agent", id: "a-bot" };
    assert.deepEqual(registryView({ env: w.env, caller: asAgent }).map((p) => p.id), ["a"], "изолированный проект не виден");
    const before = readFileSync(configPath(w.env), "utf8");
    assert.throws(() => editProject("b", { isolated: false }, "", { env: w.env, now: w.next().now }), /код/i);
    assert.throws(() => editProject("b", { isolated: false }, "000000", { env: w.env, now: w.next().now }), /код/i);
    assert.equal(readFileSync(configPath(w.env), "utf8"), before, "реестр не тронут");
    const ok = w.next();
    editProject("b", { isolated: false }, ok.code, { env: w.env, now: ok.now });
    assert.equal(config(w).projects.find((p) => p.id === "b").isolated, false);
    assert.deepEqual(registryView({ env: w.env, caller: asAgent }).map((p) => p.id), ["a", "b"], "открытый проект виден");
    // Сузить — без кода; вместе с другой правкой — уже кодом.
    assert.throws(() => editProject("a", { isolated: true, name: "Х" }, "", { env: w.env, now: w.next().now }), /код/i);
    editProject("a", { isolated: true }, "", { env: w.env, now: w.next().now });
    assert.equal(config(w).projects.find((p) => p.id === "a").isolated, true);
    assert.deepEqual(registryView({ env: w.env, caller: { kind: "agent", id: "b-bot" } }).map((p) => p.id), ["b"], "симметрично");
    assert.throws(() => editProject("a", { isolated: true }, "", { env: w.env }), /нет изменений/);
    assert.throws(() => editProject("a", { isolated: "yes" }, "", { env: w.env, now: w.next().now }), (e) => e.key === "registry.project.bad_isolated");
  } finally { w.cleanup(); }
});

test("перенос папки: только при остановленных агентах проекта, разговоры — вместе с папкой", () => {
  const w = world();
  try {
    const to = w.at("work", "home");
    const talks = join(w.root, ".claude", "projects", claudeProjectKey(w.at("work", "a")));
    mkdirSync(talks, { recursive: true });
    writeFileSync(join(talks, "s1.jsonl"), "{}\n");
    const busy = fleet([{ key: "claude:a-bot", state: "idle", pid: 42 }]);
    assert.throws(() => editProject("a", { workDir: to, move: true }, w.next().code, { env: w.env, fleet: busy }), /a-bot/);
    assert.throws(() => editProject("a", { workDir: to, move: true }, w.next().code, { env: w.env, fleet: { running: false, agents: [] } }), /служба/i);
    assert.ok(existsSync(w.at("work", "a", "notes.txt")) && !existsSync(to), "папка на месте");
    assert.throws(() => editProject("a", { workDir: to }, w.next().code, { env: w.env }), /--move/, "без --move папка должна уже быть");
    const ok = w.next();
    const result = editProject("a", { name: "Дом", workDir: to, move: true }, ok.code, {
      env: w.env, now: ok.now, fleet: fleet([{ key: "claude:a-bot", state: "sleeping", pid: null }, { key: "claude:b-bot", state: "working", pid: 7 }]),
    });
    assert.ok(result.transcripts);
    assert.ok(existsSync(join(to, "notes.txt")) && !existsSync(w.at("work", "a")));
    assert.ok(existsSync(join(w.root, ".claude", "projects", claudeProjectKey(to), "s1.jsonl")), "разговоры перенесены");
    assert.equal(config(w).projects.find((p) => p.id === "a").workDir, to);
    mkdirSync(w.at("work", "taken"));
    assert.throws(() => editProject("a", { workDir: w.at("work", "taken"), move: true }, w.next().code, { env: w.env, fleet: fleet([]) }), /уже есть/);
  } finally { w.cleanup(); }
});

test("команда registry: show без кода, project и agent — только с кодом", () => {
  const w = world({ t0: Date.now() });
  try {
    const run = (extra, ...args) => spawnSync(process.execPath, [CLI, ...args], { windowsHide: true, env: { ...process.env, AGENT_CONSOLE_AGENT_ID: "", ...w.env, ...extra }, encoding: "utf8" });
    const shown = run({ AGENT_CONSOLE_AGENT_ID: "a-bot" }, "registry", "show", "a");
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /a-bot/);
    assert.match(shown.stdout, /Старая роль/);
    assert.doesNotMatch(shown.stdout, /b-bot|SECRET/);
    const denied = run({}, "registry", "project", "a", "--name", "X", "--code", "000000");
    assert.notEqual(denied.status, 0);
    assert.equal(config(w).projects[0].name, "Тест");
    const code = totp(w.key, (Date.now() + 30_000) / 1000);
    const ok = run({}, "registry", "project", "a", "--name", "Дом", "--code", code);
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.equal(config(w).projects[0].name, "Дом");
    const noDir = run({}, "registry", "project", "a", "--move", "--code", "123456");
    assert.notEqual(noDir.status, 0);
    // --isolated on — без кода (stdin закрыт: спроси команда код, она бы упала).
    const isolate = run({}, "registry", "project", "a", "--isolated", "on");
    assert.equal(isolate.status, 0, isolate.stderr + isolate.stdout);
    assert.equal(config(w).projects[0].isolated, true);
    const open = run({}, "registry", "project", "a", "--isolated", "off", "--code", "000000");
    assert.notEqual(open.status, 0);
    assert.equal(config(w).projects[0].isolated, true, "выключить без верного кода нельзя");
    assert.notEqual(run({}, "registry", "project", "a", "--isolated", "maybe").status, 0);
  } finally { w.cleanup(); }
});

test("уровень «весь компьютер»: агент правит реестр без кода, но только из своего процесса", () => {
  const w = world();
  try {
    const prompt = w.at("role.md");
    writeFileSync(prompt, "Новая роль\n");
    const agentEnv = { ...w.env, AGENT_CONSOLE_AGENT_ID: "a-bot" };
    const live = fleet([{ key: "claude:a-bot", state: "working", pid: 500 }]);
    const mine = { ancestors: [900, 500, 1], fleet: live };
    assert.equal(editsWithoutCode({ env: agentEnv, ...mine }), false, "без уровня — код нужен");
    assert.throws(() => editAgent("b-bot", { promptFile: prompt }, "", { env: agentEnv, trust: mine }), /код/i);
    const ok = w.next();
    setReach(["a-bot"], "computer", ok.code, { env: w.env, now: ok.now });
    assert.equal(editsWithoutCode({ env: agentEnv, ...mine }), true);
    // Чужой процесс назвался этим агентом: его предки — не процесс агента.
    const spoof = { ancestors: [900, 77, 1], fleet: live };
    assert.equal(editsWithoutCode({ env: agentEnv, ...spoof }), false, "переменной одной не верим");
    assert.throws(() => editAgent("b-bot", { promptFile: prompt }, "", { env: agentEnv, trust: spoof }), /код/i);
    assert.equal(editsWithoutCode({ env: agentEnv, ancestors: [900, 500], fleet: fleet([{ key: "claude:a-bot", state: "sleeping", pid: null }]) }), false, "агента нет в снимке — код");
    assert.equal(editsWithoutCode({ env: agentEnv, ancestors: null, fleet: live }), false, "процессы не узнать — код");
    assert.equal(editsWithoutCode({ env: w.env, ...mine }), false, "владелец в консоли — кодом");
    editAgent("b-bot", { name: "Бухгалтер", promptFile: prompt }, "", { env: agentEnv, trust: mine });
    assert.equal(config(w).agents.find((a) => a.id === "b-bot").purpose, "Бухгалтер");
    assert.equal(readPrompt(config(w), "b-bot", w.env), "Новая роль\n");
    editProject("b", { name: "Работа" }, "", { env: agentEnv, trust: mine });
    assert.equal(config(w).projects.find((p) => p.id === "b").name, "Работа");
    const log = readFileSync(join(w.env.AGENT_CONSOLE_HOME, "security", "events.log"), "utf8");
    assert.match(log, /"by":"reach:a-bot"/, "в журнале — кто правил");
  } finally { w.cleanup(); }
});

test("предки процесса: по таблице pid → ppid, без петель", () => {
  const table = parsePidTable("  10 5\r\n5 2\n2 0\nмусор\n7 7\n");
  assert.deepEqual(ancestorsIn(table, 10), [5, 2]);
  assert.deepEqual(ancestorsIn(table, 7), [], "сам себе родитель — не петля");
  assert.deepEqual(ancestorsIn(table, 99), []);
});
