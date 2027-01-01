// Каталоги агентов по проектам: data/projects/<проект>/<агент> (console-core/paths.mjs),
// переезд и откат (install/move-to-projects.mjs), перенос агента в другой проект. Временный
// профиль, служба не участвует.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { rewritePaths, saveAgentChanges } from "../console-core/agent-place.mjs";
import { loadConfig, removeAgent, saveConfig } from "../console-core/config.mjs";
import { accessStatus, readProjection } from "../console-core/guard.mjs";
import { claudeDenyRules, codexIsolationPlan, isolationParts } from "../console-core/isolation.mjs";
import { listFleet } from "../console-core/service/fleet.mjs";
import { translator } from "../console-core/i18n.mjs";
import { agentStateDir, codexAgentStateDir, configPath, projectsRoot, stateDirOrProblem } from "../console-core/paths.mjs";
import { privateRoots } from "../console-core/private-dirs.mjs";
import { createAgent } from "../console-core/provision.mjs";
import { launchAuthorization } from "../web-panel/auth.mjs";
import { startServer } from "../web-panel/server.mjs";
import { moveToProjects, planProjects, recoverMove, rollbackProjects, settleMove } from "../install/move-to-projects.mjs";
import { unfinishedMove } from "../console-core/move-pending.mjs";
import { ensureSupervisor } from "../console-core/supervisor.mjs";
import { openPanel } from "../web-panel/open-panel.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { cleanPanelOptions, cleanProfileEnv } from "./helpers/clean-machine.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = `1234567890:${"A".repeat(35)}`;

function profile(marker = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "liver-projects-")));
  // Без каталогов панели в окружении: данные — в папке Liver профиля, как у владельца.
  const env = cleanProfileEnv(home);
  const data = join(home, "Desktop", "Liver", "data");
  const put = (rel, text) => { const p = join(data, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, typeof text === "string" ? text : JSON.stringify(text)); };
  put("liver-data.json", { version: 1, ...marker });
  for (const id of ["one", "two"]) mkdirSync(join(home, "work", id), { recursive: true });
  mkdirSync(join(data, "panel"));
  saveConfig({
    version: 1, projects: ["one", "two"].map((id) => ({ id, name: id, workDir: join(home, "work", id), ...(id === "two" ? { isolated: true } : {}) })),
    agents: [
      { id: "bot", engine: "claude", project: "one" }, { id: "bot-two", engine: "claude", project: "two" },
      { id: "coder", engine: "codex", project: "one" },
    ],
  }, configPath(env));
  return { home, env, data, put, has: (rel) => existsSync(join(data, rel)), read: (rel) => readFileSync(join(data, rel), "utf8"), done: () => removeTestDir(home) };
}
async function withProfile(marker, fn) { const p = profile(marker); try { await fn(p); } finally { p.done(); } }

function fill(p) {
  const old = (id) => join(p.data, "agents", "claude", id);
  p.put("agents/claude/bot/session.id", "s-1");
  p.put("agents/claude/bot/access.json", { dmPolicy: "allowlist", allowFrom: ["1"], note: old("bot") });
  p.put("agents/claude/bot/inbox/photo.jpg", "jpg");
  p.put("agents/claude/bot/chat-log/1.jsonl", `${JSON.stringify({ id: 1, file: join(old("bot"), "inbox", "photo.jpg") })}\n${JSON.stringify({ id: 2, file: join(old("bot-two"), "x") })}\n`);
  p.put("agents/claude/bot-two/session.id", "s-2");
  p.put("agents/claude/removed/session.id", "s-3");
  p.put("agents/claude/wake.log", "log");
  p.put("agents/codex/coder/state/state.json", { threadId: "t", image: join(p.data, "agents", "codex", "coder", "state", "images", "a.png") });
  p.put("agents/codex/removed/agent.json", {});
}

test("переезд: каждый агент — в папке своего проекта, содержимое то же, пути в записях новые", () => withProfile({}, (p) => {
  fill(p);
  assert.equal(projectsRoot(p.env), null);
  assert.equal(agentStateDir("bot", p.env), join(p.data, "agents", "claude", "bot"));
  moveToProjects({ env: p.env });
  assert.equal(agentStateDir("bot", p.env), join(p.data, "projects", "one", "bot"));
  assert.equal(agentStateDir("bot-two", p.env), join(p.data, "projects", "two", "bot-two"));
  assert.equal(codexAgentStateDir("coder", p.env), join(p.data, "projects", "one", "coder"));
  assert.equal(p.read("projects/one/bot/session.id"), "s-1");
  const lines = p.read("projects/one/bot/chat-log/1.jsonl").trim().split("\n").map((l) => JSON.parse(l).file);
  assert.equal(readFileSync(lines[0], "utf8"), "jpg", "вложение из архива чата открывается");
  assert.equal(lines[1], join(p.data, "projects", "two", "bot-two", "x"), "id с общим началом не перепутан");
  assert.equal(JSON.parse(p.read("projects/one/coder/state/state.json")).image, join(p.data, "projects", "one", "coder", "state", "images", "a.png"));
  assert.match(JSON.parse(p.read("projects/one/bot/access.json")).note, /agents/, "подписанный список доступа не переписывается");
  assert.ok(p.has("projects/_outside/removed_claude/session.id") && p.has("projects/_outside/removed/agent.json"), "убранные из реестра не потеряны");
  assert.ok(p.has("panel/wake.log") && !p.has("agents"), "прежней папки не осталось");
  assert.match(planProjects({ env: p.env }).problems.join(), /уже разложены/);

  writeFileSync(join(agentStateDir("bot", p.env), "session.id"), "s-new");
  rollbackProjects({ env: p.env });
  assert.equal(projectsRoot(p.env), null);
  assert.equal(p.read("agents/claude/bot/session.id"), "s-new", "откат — с нынешними данными");
  assert.ok(p.has("agents/codex/coder/state/state.json") && p.has("agents/codex/removed/agent.json") && p.has("agents/claude/removed/session.id") && !p.has("projects"));
  assert.match(p.read("agents/claude/bot/chat-log/1.jsonl"), /agents.+claude.+photo/);
}));

test("сбой посреди переезда — всё на прежних местах", () => withProfile({}, (p) => {
  fill(p);
  const before = p.read("agents/claude/bot/chat-log/1.jsonl");
  assert.throws(() => moveToProjects({ env: p.env, finish: () => { throw new Error("сбой"); } }), /сбой/);
  assert.equal(projectsRoot(p.env), null);
  assert.equal(p.read("agents/claude/bot/chat-log/1.jsonl"), before);
  assert.ok(p.has("agents/codex/coder/state/state.json") && !p.has("projects/one/bot"));
  p.put("projects/one/bot/x", "чужое");
  assert.throws(() => moveToProjects({ env: p.env }), /уже есть/);
  assert.ok(p.has("agents/claude/bot/session.id"));
}));

test("питание пропало посреди переезда: следующий запуск возвращает каталоги или дописывает пути", () => withProfile({}, (p) => {
  fill(p);
  const pairs = planProjects({ env: p.env }).moves.map((m) => [m.from, m.to]);
  const dead = 2 ** 30;
  // До метки: один каталог уже переехал, а запущенный агент создал на старом месте пустой.
  mkdirSync(dirname(pairs[0][1]), { recursive: true });
  renameSync(pairs[0][0], pairs[0][1]);
  mkdirSync(pairs[0][0]);
  p.put("projects-move.pending.json", { pid: dead, layout: 2, pairs });
  assert.equal(recoverMove({ env: p.env }), true);
  assert.ok(readdirSync(pairs[0][0]).length > 0 && !p.has("projects") && !p.has("projects-move.pending.json"), "настоящий каталог на месте");
  // После метки: каталоги на новых местах, записи ещё со старыми путями.
  for (const [from, to] of pairs) { mkdirSync(dirname(to), { recursive: true }); renameSync(from, to); }
  p.put("liver-data.json", { layout: 2 });
  p.put("projects-move.pending.json", { pid: dead, layout: 2, pairs });
  recoverMove({ env: p.env });
  assert.match(p.read("projects/one/bot/chat-log/1.jsonl"), /projects.+photo/);
  assert.equal(recoverMove({ env: p.env }), false);
}));

test("папка не вернулась — ошибка об этом, её возвращает следующий запуск, по одному", () => withProfile({}, (p) => {
  fill(p);
  const pairs = planProjects({ env: p.env }).moves.map((m) => [m.from, m.to]);
  const original = fs.renameSync;
  const patch = (fn) => { fs.renameSync = fn; syncBuiltinESMExports(); };
  try {
    patch((from, to) => {
      if (from === pairs.at(-1)[0] || to === pairs[0][0]) throw Object.assign(new Error("EIO"), { code: "EIO" });
      return original(from, to);
    });
    assert.throws(() => moveToProjects({ env: p.env }), (e) => e.code === "stranded" && e.params.paths === pairs[0][1]);
    assert.ok(!existsSync(pairs[0][0]) && p.has("projects-move.pending.json"));
    patch((from, to) => {
      assert.throws(() => recoverMove({ env: p.env, waitMs: 0 }), /уже заканчивает/);
      return original(from, to);
    });
    assert.equal(recoverMove({ env: p.env }), true);
  } finally { patch(original); }
  for (const [from] of pairs) assert.ok(existsSync(from), from);
  assert.ok(!p.has("projects") && !p.has("projects-move.pending.json") && !p.has("move.lock"));
}));

test("каталоги не вернулись — панель и служба не поднимаются; следующий запуск возвращает их с новыми данными", () => withProfile({}, async (p) => {
  fill(p);
  const pairs = planProjects({ env: p.env }).moves.map((m) => [m.from, m.to]);
  const codex = join(p.data, "agents", "codex");
  const moved = pairs.filter(([from]) => dirname(from) === codex);
  for (const [from, to] of moved) { mkdirSync(dirname(to), { recursive: true }); renameSync(from, to); }
  writeFileSync(join(moved[0][1], "new.txt"), "новое");
  p.put("projects-move.pending.json", { pid: 0, layout: 2, pairs });
  // Вернуть некуда: на месте папки агентов — файл.
  rmSync(codex, { recursive: true });
  writeFileSync(codex, "");
  assert.throws(() => settleMove({ env: p.env }), /оборвался|interrupted/);
  let started = 0;
  const count = () => { started += 1; throw new Error("не должен запускаться"); };
  await assert.rejects(openPanel({ env: p.env, settings: { port: 1, secret: "s" }, stopMarkDir: p.home, fetchImpl: async () => { throw new Error("нет"); }, startServer: count, openBrowser: false }), /оборвался|interrupted/);
  assert.equal(await ensureSupervisor({ env: p.env, status: { running: false }, spawnImpl: count, platform: "linux" }), "held");
  assert.equal(started, 0);
  rmSync(codex);
  settleMove({ env: p.env });
  assert.equal(unfinishedMove(p.env), null);
  for (const [from] of pairs) assert.ok(existsSync(from), from);
  assert.equal(readFileSync(join(moved[0][0], "new.txt"), "utf8"), "новое");
  // Метка уже новая — папки на местах, остались записи: панели это не мешает.
  p.put("liver-data.json", { layout: 2 });
  p.put("projects-move.pending.json", { pid: 0, layout: 2, pairs });
  assert.equal(unfinishedMove(p.env), null);
}));

test("под работающим агентом не переезжает", () => withProfile({}, (p) => {
  fill(p);
  p.put("agents/claude/bot/bot.pid", String(process.pid));
  assert.throws(() => moveToProjects({ env: p.env }), /ещё работают: bot$/);
  assert.ok(p.has("agents/claude/bot/session.id") && !p.has("projects"));
}));

test("новому агенту другого движка не достаются токен и доступ убранного", () => withProfile({ layout: 2 }, (p) => {
  p.put("projects/one/reborn/.env", "TELEGRAM_BOT_TOKEN=x");
  p.put("projects/one/reborn/access.json", { dmPolicy: "allowlist", allowFrom: ["111"], groups: {} });
  const { stateDir } = createAgent({ id: "reborn", engine: "codex", project: "one", token: TOKEN, allowedUsers: ["42"], prompt: "роль" }, { env: p.env, writeToken: () => {} });
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "access.json"), "utf8")).allowFrom, ["42"]);
  assert.ok(!existsSync(join(stateDir, ".env")) && p.has("projects/_outside/reborn_claude/.env"));
}));

test("id проекта из реестра проверяется при чтении: «..» не выводит каталог агента за пределы projects", () => withProfile({ layout: 2 }, (p) => {
  assert.equal(agentStateDir("bot", p.env), join(p.data, "projects", "one", "bot"));
  // config.json правили руками, мимо проверки записи (saveConfig).
  const registry = JSON.parse(readFileSync(configPath(p.env), "utf8"));
  for (const bad of ["..\\..\\x", "../../x", "..", "One", "a/b"]) {
    registry.agents.find((a) => a.id === "bot").project = bad;
    writeFileSync(configPath(p.env), JSON.stringify(registry));
    assert.throws(() => agentStateDir("bot", p.env), (e) => e.key === "registry.id.charset" || e.key === "registry.id.reserved", bad);
    assert.throws(() => codexAgentStateDir("coder", p.env, bad), (e) => Boolean(e.key), `${bad}: и названный явно`);
  }
  assert.equal(agentStateDir("bot-two", p.env), join(p.data, "projects", "two", "bot-two"), "годные проекты других агентов читаются как прежде");
}));

// id агента — имя каталога: проверяется в самом построителе пути тем же правилом, что
// Test-AgentId в panel\agent-config.ps1 (tests/Test-AgentPaths.ps1), в обеих раскладках.
test("негодный id агента не строит путь: исключение ключом словаря, а не каталог вне корня", async () => {
  for (const marker of [{}, { layout: 2 }]) await withProfile(marker, (p) => {
    for (const bad of ["..\\x", "../x", "..", "a/b", "Bot", "con", "", "a".repeat(65)]) {
      for (const build of [agentStateDir, codexAgentStateDir]) {
        assert.throws(() => build(bad, p.env, "one"), (e) => e.key === "registry.agent.bad_id" && e.params.name === JSON.stringify(bad), `${JSON.stringify(marker)} ${JSON.stringify(bad)}`);
      }
    }
    assert.ok(agentStateDir("bot", p.env).endsWith(join("", "bot")), "негатив-контроль: годный id — путь");
  });
});

test("негодный id агента в списке всех агентов: причина ключом словаря и без путей", () => withProfile({ layout: 2 }, (p) => {
  // Реестр такого агента не загружает (loadConfig); stateDirOrProblem зовут и с записью
  // целиком — ответ тот же, что у PowerShell (Get-AgentStateDirOrProblem).
  const found = stateDirOrProblem({ id: "../escape", engine: "claude", project: "one" }, p.env);
  assert.deepEqual(found, { stateDir: null, problem: { key: "registry.agent.bad_id", params: { name: JSON.stringify("../escape") } } });
  for (const lang of ["ru", "en"]) {
    const text = translator(lang)(found.problem.key, found.problem.params);
    assert.ok(text.includes('"../escape"') && !/registry\.agent/.test(text), `${lang}: ${text}`);
  }
  assert.equal(stateDirOrProblem({ id: "bot", engine: "claude", project: "one" }, p.env).stateDir, join(p.data, "projects", "one", "bot"), "негатив-контроль");
}));

test("каталог агента не определить по другой причине: она ключом словаря, на языке смотрящего", () => withProfile({ layout: 2 }, (p) => {
  const found = stateDirOrProblem({ id: "bot", engine: "nope", project: "one" }, p.env);
  assert.equal(found.stateDir, null);
  assert.equal(found.problem.key, "registry.agent.no_state_dir");
  assert.equal(found.problem.params.name, "bot");
  assert.deepEqual([found.problem.params.error.key, found.problem.params.error.params], ["registry.agent.engine_unsupported", { engine: "nope" }], "причина — ключом словаря");
  const cyrillic = /[\u0400-\u04FF]/;
  const inEnglish = translator("en")(found.problem.key, found.problem.params);
  assert.ok(inEnglish.includes("nope") && !cyrillic.test(inEnglish), inEnglish);
  assert.ok(cyrillic.test(translator("ru")(found.problem.key, found.problem.params)));
}));

// Сверка доступа такого агента в панели: причина — на языке панели, без английской вставки
// из текста исключения (ключ словаря переводит смотрящий).
test("негодный проект агента: сверка доступа говорит причину на языке панели", () => withProfile({ layout: 2 }, (p) => {
  const registry = JSON.parse(readFileSync(configPath(p.env), "utf8"));
  registry.agents.find((a) => a.id === "bot").project = "../../x";
  writeFileSync(configPath(p.env), JSON.stringify(registry));
  const cyrillic = /[\u0400-\u04FF]/;
  const inEnglish = accessStatus("claude", "bot", { env: p.env, t: translator("en") });
  assert.equal(inEnglish.state, "error");
  assert.ok(!cyrillic.test(inEnglish.error) && !/registry\.id\./.test(inEnglish.error), inEnglish.error);
  const inRussian = accessStatus("claude", "bot", { env: p.env, t: translator("ru") });
  assert.ok(cyrillic.test(inRussian.error) && !/bad project|registry\.id\./.test(inRussian.error), inRussian.error);
  assert.equal(accessStatus("claude", "bot-two", { env: p.env }).state, "off", "негатив-контроль: агент с годным проектом сверяется");
}));

// Один агент с негодным проектом (config.json правили руками) — сломан только он: список службы,
// изоляция других и страница панели работают, у него путей нет, а причина — простыми словами.
test("негодный проект одного агента не роняет список: он — с причиной и без путей, остальные работают", () => withProfile({ layout: 2 }, async (p) => {
  // Каталог агента с прежнего, годного проекта остался: его токен закрыт и дальше.
  p.put("projects/one/bot/.env", "TELEGRAM_BOT_TOKEN=x");
  const registry = JSON.parse(readFileSync(configPath(p.env), "utf8"));
  registry.agents.find((a) => a.id === "bot").project = "../../x";
  writeFileSync(configPath(p.env), JSON.stringify(registry));
  const config = loadConfig(configPath(p.env));

  const fleet = Object.fromEntries(listFleet({ env: p.env, consoles: () => true }).map((a) => [a.name, a]));
  assert.deepEqual(Object.keys(fleet).sort(), ["bot", "bot-two", "coder"]);
  assert.equal(fleet.bot.stateDir, null, "путей у сломанного нет");
  assert.deepEqual(fleet.bot.problem, { key: "registry.agent.bad_project", params: { name: "bot", project: JSON.stringify("../../x") } });
  assert.equal(fleet["bot-two"].stateDir, join(p.data, "projects", "two", "bot-two"));
  assert.equal(fleet["bot-two"].problem, null);
  for (const lang of ["ru", "en"]) {
    const text = translator(lang)(fleet.bot.problem.key, fleet.bot.problem.params);
    assert.match(text, /^bot: .*"\.\.\/\.\.\/x"/, lang);
    assert.doesNotMatch(text, /registry\.agent/, lang);
  }

  // Сам он fail-closed: своего расчёта изоляции нет — лаунчер откажет.
  assert.throws(() => isolationParts(config, "bot", { env: p.env }), (e) => String(e.key).startsWith("registry.id."));
  // Другим его возможные каталоги закрыты: изолированному проекту two — как чужой агент,
  // песочнице Codex — как каталог Claude с токеном.
  const { deny } = claudeDenyRules(config, "bot-two", { env: p.env });
  assert.ok(deny.some((r) => r.endsWith("/projects/one/bot/**)")), deny.join("\n"));
  const plan = codexIsolationPlan(config, "coder", { env: p.env });
  assert.ok(plan.denied.some((d) => d.toLowerCase() === join(p.data, "projects", "one", "bot").toLowerCase()), plan.denied.join("\n"));

  // Страница панели: строка агента — с причиной, остальные — как обычно.
  const secret = "s".repeat(43);
  const { server, port } = await startServer({ env: p.env, port: 0, secret, ...cleanPanelOptions(), startProjectsMove: () => {} });
  try {
    const base = `http://127.0.0.1:${port}`;
    const { url } = await (await fetch(`${base}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } })).json();
    const enter = await fetch(url, { redirect: "manual" });
    const headers = { Cookie: enter.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": enter.headers.get("location").split("#k=")[1], Origin: base };
    const response = await fetch(`${base}/api/state`, { headers });
    assert.equal(response.status, 200);
    const agents = Object.fromEntries((await response.json()).agents.map((a) => [a.id, a]));
    assert.match(agents.bot.problem, /^bot: /);
    assert.equal(agents.bot.stateDir, null);
    assert.equal(agents["bot-two"].stateDir, join(p.data, "projects", "two", "bot-two"));
    assert.equal(agents["bot-two"].problem, undefined);
  } finally { server.close(); server.closeAllConnections?.(); }
}));

test("пути: удвоенные, прямые черты; похожее имя не задето", () => {
  const pairs = [["C:\\d\\agents\\claude\\bot", "C:\\d\\projects\\one\\bot"]];
  assert.equal(rewritePaths('{"a":"C:\\\\d\\\\agents\\\\claude\\\\bot\\\\x","b":"C:/d/agents/claude/bot/y","c":"C:/d/agents/claude/bot-two/y"}', pairs),
    '{"a":"C:\\\\d\\\\projects\\\\one\\\\bot\\\\x","b":"C:/d/projects/one/bot/y","c":"C:/d/agents/claude/bot-two/y"}');
});

test("новый агент — сразу в папке проекта; смена проекта переносит каталог; вернули убранного — он находит своё", () => withProfile({ layout: 2 }, (p) => {
  const make = (id, project) => createAgent({ id, engine: "claude", project, token: TOKEN, allowedUsers: ["42"], prompt: "роль" }, { env: p.env });
  assert.equal(make("fresh", "one").stateDir, join(p.data, "projects", "one", "fresh"));
  assert.deepEqual(readProjection("claude", "fresh", { env: p.env }).projection.allowFrom, ["42"], "сверка доступа смотрит в ту же папку");
  p.put("projects/one/fresh/chat-log/1.jsonl", JSON.stringify({ file: join(p.data, "projects", "one", "fresh", "inbox", "a") }));
  saveAgentChanges("fresh", { project: "two" }, { env: p.env });
  assert.match(p.read("projects/two/fresh/chat-log/1.jsonl"), /projects.+two.+fresh/, "пути в архиве чата — новые");
  assert.equal(loadConfig(configPath(p.env)).agents.find((a) => a.id === "fresh").project, "two");
  assert.equal(agentStateDir("fresh", p.env), join(p.data, "projects", "two", "fresh"));
  assert.ok(p.has("projects/two/fresh/.env") && !p.has("projects/one/fresh"));
  // Место занято — реестр не меняется.
  p.put("projects/one/fresh/x", "чужое");
  assert.throws(() => saveAgentChanges("fresh", { project: "one" }, { env: p.env }), /занято/i);
  assert.equal(loadConfig(configPath(p.env)).agents.find((a) => a.id === "fresh").project, "two");
  rmSync(join(p.data, "projects", "one", "fresh"), { recursive: true });
  p.put("projects/two/fresh/session.id", "s-9");
  saveConfig(removeAgent(loadConfig(configPath(p.env)), "fresh"), configPath(p.env));
  make("fresh", "one");
  assert.equal(p.read("projects/one/fresh/session.id"), "s-9");
}));

test("запреты и закрытые каталоги охватывают папки всех проектов", () => withProfile({ layout: 2 }, (p) => {
  const { deny } = claudeDenyRules(loadConfig(configPath(p.env)), "bot", { env: p.env });
  for (const leaf of [".env", "access.json", "agent.json"]) assert.ok(deny.some((r) => r.startsWith("Edit(") && r.endsWith(`/data/projects/*/*/${leaf})`)), leaf);
  assert.ok(deny.some((r) => r.startsWith("Read(") && r.endsWith("/data/projects/*/*/.env)")), "токены закрыты и на чтение");
  for (const leaf of ["access.json", "agent.json"]) assert.ok(!deny.some((r) => r.startsWith("Read(") && r.endsWith(`/data/projects/*/*/${leaf})`)), `${leaf} читается`);
  assert.ok(deny.some((r) => r.endsWith("/projects/two/bot-two/**)")), "чужой проект закрыт целиком");
  assert.ok(!deny.some((r) => r.endsWith("/projects/one/coder/**)")), "свой проект — как прежде");
  assert.ok(privateRoots(p.env).includes(join(p.data, "projects")));
}));

test("кнопка в панели: предлагается только прежней раскладке, запускает переезд один раз", () => withProfile({}, async (p) => {
  fill(p);
  let started = 0;
  const secret = "s".repeat(43);
  const { server, port } = await startServer({ env: p.env, port: 0, secret, ...cleanPanelOptions(), startProjectsMove: () => { started++; } });
  try {
    const base = `http://127.0.0.1:${port}`;
    const { url } = await (await fetch(`${base}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } })).json();
    const enter = await fetch(url, { redirect: "manual" });
    const headers = { Cookie: enter.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": enter.headers.get("location").split("#k=")[1], Origin: base, "Content-Type": "application/json" };
    const call = async (method) => { const r = await fetch(`${base}/api/layout`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) }); return [r.status, await r.json()]; };
    assert.equal((await fetch(`${base}/api/layout`)).status, 401);
    const [, view] = await call("GET");
    assert.deepEqual([view.available, view.agents, view.problems, view.moving, view.error], [true, 5, [], false, ""]);
    p.put("projects/one/bot/x", "чужое");
    assert.equal((await call("POST"))[0], 409, "место занято — не запускается");
    rmSync(join(p.data, "projects"), { recursive: true });
    assert.equal((await call("POST"))[0], 200);
    assert.equal((await call("POST"))[0], 409, "второй раз — нет");
    assert.equal(started, 1);
    p.put("panel/projects-move.json", { ok: false, error: "папка занята" });
    assert.equal((await call("GET"))[1].error, "папка занята");
    moveToProjects({ env: p.env });
    assert.deepEqual((await call("GET"))[1], { available: false }, "разложено — карточки нет");
  } finally { server.close(); server.closeAllConnections?.(); }
}));

test("PowerShell называет те же места и те же запреты", { skip: process.platform === "win32" ? false : "только Windows" }, () => withProfile({ layout: 2 }, (p) => {
  const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; . '${join(ROOT, "panel", "agent-config.ps1")}'; $c = Read-AgentConsoleConfig; ConvertTo-Json -Compress -Depth 4 @{ bot = (Get-ClaudeAgentStateDir 'bot'); two = (Get-AgentStateDir $c.Agents[1]); coder = (Get-CodexAgentStateDir 'coder'); none = (Get-ClaudeAgentStateDir 'none'); deny = @((Get-ProjectIsolationRules $c 'bot').Deny) }`;
  const ps = JSON.parse(execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { windowsHide: true, env: windowsPowerShellEnv(p.env), encoding: "utf8" }));
  assert.equal(ps.bot, agentStateDir("bot", p.env));
  assert.equal(ps.two, agentStateDir("bot-two", p.env));
  assert.equal(ps.coder, codexAgentStateDir("coder", p.env));
  assert.equal(ps.none, agentStateDir("none", p.env));
  const node = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { claudeDenyRules } from ${JSON.stringify(pathToFileURL(join(ROOT, "console-core", "isolation.mjs")).href)};
    import { loadConfig } from ${JSON.stringify(pathToFileURL(join(ROOT, "console-core", "config.mjs")).href)};
    process.stdout.write(JSON.stringify(claudeDenyRules(loadConfig(), "bot").deny));`], { windowsHide: true, env: p.env, encoding: "utf8" });
  assert.deepEqual([...ps.deny].sort(), JSON.parse(node).sort());
}));
