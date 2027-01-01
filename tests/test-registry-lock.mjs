// Правка реестра из нескольких процессов (updateRegistry в console-core/config.mjs) и откат
// операций, которые переносят папки (console-core/undo-journal.mjs). «Другой процесс» правит
// реестр в строго заданный миг — из подмены, которую операция зовёт между чтением и записью.
import "./fixtures/clean-agent-env.mjs";   // первым: окружение сессии агента не участвует
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { saveAgentChanges } from "../console-core/agent-place.mjs";
import { addAgent, addProject, emptyConfig, loadConfig, saveConfig, updateAgent, updateProject, updateRegistry } from "../console-core/config.mjs";
import { beginEnrollment, confirmEnrollment } from "../console-core/guard.mjs";
import { applyCodexImport, planCodexImport } from "../console-core/migrate-codex.mjs";
import { LIVER_MARKER, configPath, consoleHome, desktopDir } from "../console-core/paths.mjs";
import { createClaudeAgent } from "../console-core/provision.mjs";
import { editAgent, editProject } from "../console-core/registry-edit.mjs";
import { base32Decode, totp } from "../console-core/totp.mjs";
import { undoJournal } from "../console-core/undo-journal.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const T0 = 1_900_000_000_000;
const REPO = fileURLToPath(new URL("..", import.meta.url));

/** Реестр: проекты one и two, агент bot в one; layout — каталоги агентов по проектам в папке Liver профиля. */
function world(run, { layout = false } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "reg-lock-")));
  const at = (...parts) => join(root, ...parts);
  const env = { USERPROFILE: root, HOME: root, CODEX_HOME: at("codex-home") };
  if (layout) {
    const data = join(desktopDir(env), "Liver", "data");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, LIVER_MARKER), JSON.stringify({ version: 1, layout: 2 }));
    env.data = data;
  } else {
    Object.assign(env, { AGENT_CONSOLE_HOME: at("home"), AGENT_CONSOLE_CLAUDE_CHANNELS: at("channels"), AGENT_CONSOLE_CODEX_CHANNELS: at("codex") });
  }
  const path = configPath(env);
  let config = addProject(emptyConfig(), { id: "one", name: "Один", workDir: at("work", "one") });
  config = addProject(config, { id: "two", name: "Два", workDir: at("work", "two") });
  saveConfig(addAgent(config, { id: "bot", project: "one" }), path);
  /** Правка из другого процесса: целиком своя, без участия проверяемой операции. */
  const elsewhere = (fn) => saveConfig(fn(loadConfig(path)), path);
  try { return run({ root, at, env, path, elsewhere, read: () => loadConfig(path) }); } finally { removeTestDir(root); }
}
const addOther = (config) => addAgent(config, { id: "other", project: "two" });
const ids = (config) => config.agents.map((a) => a.id);
const once = (fn) => { let done = false; return () => { if (!done) { done = true; fn(); } }; };
/** Код владельца для editProject и editAgent. */
function owner(env) {
  const { secret } = beginEnrollment(env, { ownerUserId: "1001", now: T0 });
  const key = base32Decode(secret);
  confirmEnrollment(env, totp(key, T0 / 1000), T0);
  return { code: totp(key, T0 / 1000 + 30), now: T0 + 30_000 };
}

test("updateRegistry: под замком, неизменённое не пишется, сбой fn ничего не меняет", () => world(({ path, read }) => {
  const saved = updateRegistry((config) => {
    assert.ok(existsSync(`${path}.lock`), "чтение и запись — под замком");
    return addOther(config);
  }, path);
  assert.deepEqual(saved, read());
  assert.deepEqual(ids(saved), ["bot", "other"]);
  assert.ok(!existsSync(`${path}.lock`));

  const spaced = `${JSON.stringify(read())}\n\n`;
  writeFileSync(path, spaced);
  updateRegistry((config) => ({ ...config }), path);
  updateRegistry(() => null, path);
  assert.throws(() => updateRegistry(() => { throw new Error("отказ"); }, path), /отказ/);
  assert.throws(() => updateRegistry((config) => ({ ...config, agents: [...config.agents, config.agents[0]] }), path), (e) => e.key === "registry.config.not_saved");
  assert.equal(readFileSync(path, "utf8"), spaced, "файл не переписан");
  assert.ok(!existsSync(`${path}.lock`), "замок снят и после сбоя");
}));

test("updateRegistry: реестра нет — fn получает null и может завести первый", () => world(({ at }) => {
  const path = at("fresh", "config.json");
  assert.equal(updateRegistry((config) => { assert.equal(config, null); return null; }, path), null);
  assert.ok(!existsSync(path));
  updateRegistry((config) => config ?? emptyConfig(), path);
  assert.deepEqual(loadConfig(path), emptyConfig());
}));

test("продукт пишет реестр только через updateRegistry", () => {
  const files = execFileSync("git", ["ls-files", "-z", "*.mjs", "*.js", "*.cjs"], { cwd: REPO, encoding: "utf8", windowsHide: true }).split("\0").filter((f) => f && !f.startsWith("tests/"));
  assert.ok(files.includes("web-panel/server-agents.mjs"), "обход видит продукт");
  const users = files.filter((f) => /\bsaveConfig\b/.test(readFileSync(join(REPO, f), "utf8")));
  assert.deepEqual(users, ["console-core/config.mjs"]);
});

test("перенос папки проекта: агент, заведённый посреди переноса, остаётся в реестре", () => world(({ at, env, elsewhere, read }) => {
  const { code, now } = owner(env);
  const interrupt = once(() => elsewhere(addOther));
  const fleet = { running: true, get agents() { interrupt(); return []; } };
  editProject("one", { workDir: at("work", "moved"), move: true }, code, { env, now, fleet });
  assert.deepEqual(ids(read()), ["bot", "other"]);
  assert.equal(read().projects[0].workDir, at("work", "moved"));
  assert.ok(existsSync(at("work", "moved")) && !existsSync(at("work", "one")));
}));

test("перенос папки проекта: запись не состоялась — папка снова на месте", () => {
  const cases = {
    "папку сменили из другого места": [(w) => w.elsewhere((c) => updateProject(c, "one", { workDir: w.at("work", "two") })), "registry.config.conflict"],
    "проект убрали": [(w) => w.elsewhere((c) => ({ ...c, agents: [], projects: c.projects.slice(1) })), "registry.project.missing"],
    "реестр испортили": [(w) => writeFileSync(w.path, "{ битый"), "registry.config.bad_json"],
  };
  for (const [name, [change, key]] of Object.entries(cases)) world((w) => {
    writeFileSync(w.at("work", "one", "notes.txt"), "x");
    const { code, now } = owner(w.env);
    let after;
    const interrupt = once(() => { change(w); after = readFileSync(w.path, "utf8"); });
    const fleet = { running: true, get agents() { interrupt(); return []; } };
    assert.throws(() => editProject("one", { workDir: w.at("work", "moved"), move: true }, code, { env: w.env, now, fleet }), (e) => e.key === key, name);
    assert.ok(existsSync(w.at("work", "one", "notes.txt")) && !existsSync(w.at("work", "moved")), name);
    assert.equal(readFileSync(w.path, "utf8"), after, `${name}: чужая правка не перезаписана`);
  });
});

test("имя агента (guard-cli registry): правка ложится на реестр с диска, а не на прежний снимок", () => world(({ env, elsewhere, read }) => {
  const { code, now } = owner(env);
  // Код проверяется между чтением и записью: его приведение к строке — миг другого процесса.
  const slow = { toString: () => { elsewhere(addOther); return code; } };
  editAgent("bot", { name: "Новое имя" }, slow, { env, now });
  assert.deepEqual(read().agents.map((a) => a.purpose), ["Новое имя", "other"]);
}));

test("новый агент: реестр, изменённый, пока писались его файлы, сохранён; занятый id — отказ", () => world(({ env, elsewhere, read }) => {
  const make = (id, change) => createClaudeAgent({ id, project: "one", token: TOKEN }, { env, changeAccess: change });
  make("fresh", () => elsewhere(addOther));
  assert.deepEqual(ids(read()), ["bot", "other", "fresh"]);
  assert.throws(() => make("late", () => elsewhere((c) => addAgent(c, { id: "late", project: "two", purpose: "чужой" }))), (e) => e.key === "registry.agent.exists");
  assert.equal(read().agents.find((a) => a.id === "late").purpose, "чужой");
}));

test("смена проекта агента: право проверяется для записи на диске, сбой возвращает каталог", () => world(({ env, elsewhere, read }) => {
  const dir = (project) => join(env.data, "projects", project, "bot");
  const log = join("chat-log", "1.jsonl");
  const line = JSON.stringify({ file: join(dir("one"), "inbox", "a") });
  mkdirSync(join(dir("one"), "chat-log"), { recursive: true });
  writeFileSync(join(dir("one"), log), line);

  // Между проверкой и записью агента изменили: правку решает уже новая запись.
  const seen = [];
  const check = (agent) => {
    seen.push(agent.browser);
    if (seen.length === 1) elsewhere((c) => updateAgent(c, "bot", { browser: true }));
    else throw new Error("нужен код");
  };
  assert.throws(() => saveAgentChanges("bot", { project: "two" }, { env, check }), /нужен код/);
  assert.deepEqual(seen, [false, true]);
  assert.equal(readFileSync(join(dir("one"), log), "utf8"), line, "каталог на месте, пути в записях прежние");
  assert.ok(!existsSync(join(env.data, "projects", "two")), "пустая папка проекта не осталась");
  assert.equal(read().agents[0].project, "one");

  // Проект сменили из другого места: каталог переехал бы мимо записи.
  const conflict = once(() => elsewhere((c) => updateAgent(addProject(c, { id: "three", workDir: env.USERPROFILE }), "bot", { project: "three" })));
  assert.throws(() => saveAgentChanges("bot", { project: "two" }, { env, check: conflict }), (e) => e.key === "registry.config.conflict");
  assert.ok(existsSync(join(dir("one"), log)) && !existsSync(dir("two")));
  assert.equal(read().agents[0].project, "three", "чужая правка не перезаписана");
}, { layout: true }));

test("перенос старых агентов Codex: один не встал на место — все папки и файлы прежние", () => world(({ at, env, path }) => {
  const outside = join(env.data, "projects", "_outside");
  for (const id of ["a-one", "a-two"]) {
    mkdirSync(join(outside, id), { recursive: true });
    writeFileSync(join(outside, id, "role.md"), "роль");
    writeFileSync(join(outside, id, "agent.json"), JSON.stringify({ workspace: at("work", "one"), roleFile: "role.md", allowedUserId: "7" }));
  }
  const plan = planCodexImport({ env, path });
  assert.deepEqual(plan.items.map((i) => i.action), ["add", "add"]);
  mkdirSync(join(env.data, "projects", "one", "a-two"), { recursive: true });
  const before = readFileSync(path, "utf8");
  assert.throws(() => applyCodexImport(plan, { env, path }), (e) => e.key === "registry.place.busy");
  assert.equal(readFileSync(path, "utf8"), before);
  for (const id of ["a-one", "a-two"]) {
    assert.deepEqual(readdirSync(join(outside, id)).sort(), ["agent.json", "role.md"], id);
    assert.ok(!existsSync(join(consoleHome(env), "agents", id, "prompt.md")), id);
  }
  assert.ok(!existsSync(join(env.data, "projects", "one", "a-one")));
}, { layout: true }));

test("журнал отката: в обратном порядке; сбой шага не отменяет остальные и назван в ошибке", () => world(({ at }) => {
  mkdirSync(at("from"));
  writeFileSync(at("from", "f"), "раз");
  const journal = undoJournal();
  journal.rename(at("from"), at("deep", "er", "to"));
  journal.keep(at("deep", "er", "to", "f"));
  writeFileSync(at("deep", "er", "to", "f"), "два");
  journal.keep(at("deep", "er", "to", "new"));
  writeFileSync(at("deep", "er", "to", "new"), "");
  const cause = new Error("сбой записи");
  assert.throws(() => journal.fail(cause), (e) => e === cause, "всё вернулось — исходная ошибка");
  assert.equal(readFileSync(at("from", "f"), "utf8"), "раз");
  assert.deepEqual(readdirSync(at("from")), ["f"]);
  assert.ok(!existsSync(at("deep")), "созданные для переноса папки убраны");

  const second = undoJournal();
  second.rename(at("from"), at("to"));
  second.add("X:/stuck", () => { throw new Error("занята"); });
  assert.throws(() => second.fail(cause), (e) => e.key === "registry.undo.partial" && e.cause === cause && e.params.paths === "X:/stuck" && /сбой записи/.test(e.message));
  assert.ok(existsSync(at("from", "f")), "остальное вернулось");
}));
