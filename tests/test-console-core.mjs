// Ядро реестра агентов (console-core) — проверки исполнением на временных
// каталогах. Живое состояние (%USERPROFILE%\.claude\channels, .agent-console)
// не трогается: все пути идут через AGENT_CONSOLE_* во временную папку.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { updateAccess } from "./helpers/access.mjs";
import {
  accessRisks, accessWarnings, addAgent, addProject, createClaudeAgent, emptyConfig, hasBotToken, idFromName, idProblem,
  isValidId, loadConfig, normalizeConfig, normalizeGroupId, readAccess, readBotToken, readPrompt, saveConfig,
  updateAgent, updateProject, validateConfig, withAllowedUser, withGroup, withoutAllowedUser,
  withoutGroup, writeBotToken, writePrompt, consoleHome, agentStateDir,
} from "../console-core/index.mjs";

const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "ac-core-"));
  const env = { AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "channels"), USERPROFILE: root };
  return { root, env, path: join(root, "home", "config.json"), done: () => removeTestDir(root) };
}

test("id: строчная латиница, цифры и дефис — остальное отвергается", () => {
  for (const ok of ["seo", "telegram-x-seo", "a1", "home-2"]) assert.equal(isValidId(ok), true, ok);
  for (const bad of ["", "SEO", "a_b", "-a", "a-", "a--b", "../x", "агент", "a b", "x".repeat(65), "con", "nul", "aux", "prn", "com1", "lpt9"]) {
    assert.notEqual(idProblem(bad), "", JSON.stringify(bad));
  }
  assert.throws(() => normalizeGroupId("123"), /отрицательное/);
  assert.equal(normalizeGroupId(" -1001 "), "-1001");
});

test("реестр: сохранение и чтение дают то же самое, неизвестные поля живут", () => {
  const s = sandbox();
  try {
    let config = { ...emptyConfig(), future: { keep: true } };
    config = addProject(config, { id: "alpha", name: "Альфа", workDir: join(s.root, "w", "alpha") });
    assert.equal(existsSync(join(s.root, "w", "alpha")), true, "рабочая папка создана");
    config = addAgent(config, { id: "alpha-seo", project: "alpha", purpose: "SEO", role: "SEO-контент", defaultModel: "claude-opus-5-5" });
    saveConfig(config, s.path);

    const raw = readFileSync(s.path);
    assert.notEqual(raw[0], 0xef, "без BOM");
    const back = loadConfig(s.path);
    assert.deepEqual(back, config);
    assert.deepEqual(back.future, { keep: true });
    assert.equal(back.agents[0].promptFile, "agents/alpha-seo/prompt.md");
    assert.equal(back.agents[0].enabled, true);
    assert.equal(back.projects[0].isolation, "shared-user");
    assert.deepEqual(readdirSync(join(s.root, "home")), ["config.json"], "временных файлов не осталось");
  } finally { s.done(); }
});

test("реестр: дубли, чужой проект и неизвестная модель не сохраняются", () => {
  const s = sandbox();
  try {
    let config = addProject(emptyConfig(), { id: "p", workDir: join(s.root, "p") });
    assert.throws(() => addProject(config, { id: "p", workDir: s.root }), /уже есть/);
    assert.throws(() => addAgent(config, { id: "a", project: "nope" }), /нет проекта/);
    assert.throws(() => addAgent(config, { id: "a", project: "p", defaultModel: "gpt" }), /модель/);
    assert.throws(() => addAgent(config, { id: "A!", project: "p" }), /латиница/);
    config = addAgent(config, { id: "a", project: "p" });
    assert.throws(() => addAgent(config, { id: "a", project: "p" }), /уже есть/);
    const broken = { ...config, agents: [...config.agents, { ...config.agents[0] }] };
    assert.match(validateConfig(broken).join(), /дважды/);
    assert.throws(() => saveConfig(broken, s.path), /не сохранён/);
    assert.equal(existsSync(s.path), false);
  } finally { s.done(); }
});

test("реестр: выключение агента и правка полей", () => {
  let config = addProject(emptyConfig(), { id: "p", workDir: tmpdir() }, { createDir: false });
  config = addAgent(config, { id: "a", project: "p" });
  config = updateAgent(config, "a", { enabled: false });
  assert.equal(config.agents[0].enabled, false);
  config = updateAgent(config, "a", { purpose: "Почта", defaultModel: "claude-fable-5-1", id: "hijack" });
  assert.equal(config.agents[0].id, "a", "id менять нельзя");
  assert.equal(config.agents[0].purpose, "Почта");
  assert.throws(() => updateAgent(config, "a", { project: "nope" }), /нет проекта/);
});

test("промпт: UTF-8, LF, пустой не принимается", () => {
  const s = sandbox();
  try {
    let config = addProject(emptyConfig(), { id: "p", workDir: join(s.root, "p") });
    config = addAgent(config, { id: "a", project: "p" });
    const path = writePrompt(config, "a", "Роль: «почта».\r\nВторая строка", s.env);
    assert.equal(path, join(consoleHome(s.env), "agents", "a", "prompt.md"));
    assert.equal(readFileSync(path, "utf8"), "Роль: «почта».\nВторая строка\n");
    assert.equal(readPrompt(config, "a", s.env), "Роль: «почта».\nВторая строка\n");
    assert.throws(() => writePrompt(config, "a", "  \n", s.env), /пустой/);
  } finally { s.done(); }
});

test(".env: без BOM, без CR, прочие строки сохраняются, токен наружу не уходит", () => {
  const s = sandbox();
  try {
    const dir = join(s.root, "state");
    mkdirSync(dir);
    writeFileSync(join(dir, ".env"), "﻿TELEGRAM_BOT_TOKEN=old\r\nOTHER=1\r\n");
    const result = writeBotToken(dir, TOKEN);
    assert.deepEqual(result, { tokenSet: true }, "в ответе нет значения");
    const bytes = readFileSync(join(dir, ".env"));
    assert.notEqual(bytes[0], 0xef, "без BOM");
    assert.equal(bytes.includes(0x0d), false, "без CR");
    assert.equal(bytes.toString("utf8"), `TELEGRAM_BOT_TOKEN=${TOKEN}\nOTHER=1\n`);
    // Разбор ровно как в плагине: split('\n') + /^(\w+)=(.*)$/.
    const parsed = Object.fromEntries(bytes.toString("utf8").split("\n")
      .map((l) => l.match(/^(\w+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
    assert.equal(parsed.TELEGRAM_BOT_TOKEN, TOKEN);
    assert.equal(hasBotToken(dir), true);
    // То же правило у супервизора и лаунчера Windows — panel/agent-token.ps1 (tests/Test-AgentSleep.ps1, Test-AgentInstance.ps1).
    writeFileSync(join(dir, ".env"), " TELEGRAM_BOT_TOKEN=1:a\nTELEGRAM_BOT_TOKEN = 1:a\nTELEGRAM_BOT_TOKEN= 1:a\nTELEGRAM_BOT_TOKEN=\n");
    assert.deepEqual([hasBotToken(dir), readBotToken(dir)], [false, ""], "пробелы вокруг «=» плагин не понимает — токена нет");
    let message = "";
    try { writeBotToken(dir, "secret-but-wrong"); } catch (error) { message = error.message; }
    assert.ok(message && !message.includes("secret-but-wrong"), "текст ошибки не содержит введённого значения");
  } finally { s.done(); }
});

test("access.json: pending и неизвестные поля сохраняются, запись атомарная", () => {
  const s = sandbox();
  try {
    const dir = join(s.root, "state");
    mkdirSync(dir);
    const original = {
      dmPolicy: "pairing", allowFrom: ["111"], groups: {},
      pending: { abcde: { senderId: "9", chatId: "9" } }, ackReaction: "👀", futureField: [1, 2],
    };
    writeFileSync(join(dir, "access.json"), "﻿" + JSON.stringify(original));

    updateAccess(dir, (a) => withGroup(withAllowedUser(a, "222"), "-100500"));
    const after = JSON.parse(readFileSync(join(dir, "access.json"), "utf8"));   // с BOM бросило бы
    assert.deepEqual(after.pending, original.pending);
    assert.equal(after.ackReaction, "👀");
    assert.deepEqual(after.futureField, [1, 2]);
    assert.deepEqual(after.allowFrom, ["111", "222"]);
    assert.deepEqual(after.groups["-100500"], { requireMention: true, allowFrom: ["111", "222"] },
      "по умолчанию — люди лички и только по упоминанию");
    assert.deepEqual(readdirSync(dir), ["access.json"], "временных файлов не осталось");

    updateAccess(dir, (a) => withoutGroup(withoutAllowedUser(a, "111"), "-100500"));
    const final = readAccess(dir);
    assert.deepEqual(final.allowFrom, ["222"]);
    assert.deepEqual(final.groups, {});
    assert.deepEqual(final.pending, original.pending);
    assert.throws(() => withAllowedUser(final, "abc"), /user id/);
  } finally { s.done(); }
});

test("access.json: нечитаемый файл не затирается молчаливым дефолтом", () => {
  const s = sandbox();
  try {
    const dir = join(s.root, "state");
    mkdirSync(dir);
    writeFileSync(join(dir, "access.json"), "{broken");
    assert.throws(() => updateAccess(dir, (a) => withAllowedUser(a, "1")));
    assert.equal(readFileSync(join(dir, "access.json"), "utf8"), "{broken");
  } finally { s.done(); }
});

test("access.json: правка заведённой группы без списка не подменяет её людей списком лички", () => {
  const base = { dmPolicy: "allowlist", allowFrom: ["1", "2", "3"], groups: {}, pending: {} };
  const curated = withGroup(base, "-5", { allowFrom: ["1"] });
  const toggled = withGroup(curated, "-5", { requireMention: false });
  assert.deepEqual(toggled.groups["-5"], { requireMention: false, allowFrom: ["1"] });
  assert.deepEqual(withGroup(base, "-6").groups["-6"].allowFrom, ["1", "2", "3"], "новая группа — люди лички");
});

test("проект: относительная рабочая папка при правке становится абсолютной", () => {
  const config = addProject(emptyConfig(), { id: "p", workDir: join(tmpdir(), "abs") }, { createDir: false });
  const changed = updateProject(config, "p", { workDir: "rel\dir", dataDir: "data" });
  assert.equal(changed.projects[0].workDir, resolve("rel\dir"));
  assert.equal(changed.projects[0].dataDir, resolve("data"));
});

test("проект: «только свои файлы» (isolated) — по умолчанию выключено, только да или нет", () => {
  const config = addProject(emptyConfig(), { id: "p", workDir: join(tmpdir(), "abs") }, { createDir: false });
  assert.equal(config.projects[0].isolated, false);
  assert.equal(normalizeConfig({ projects: [{ id: "q", workDir: "/q", isolated: "true" }] }).projects[0].isolated, false, "строка — не включение");
  assert.equal(updateProject(config, "p", { isolated: true }).projects[0].isolated, true);
  assert.equal(addProject(emptyConfig(), { id: "p", workDir: join(tmpdir(), "abs"), isolated: true }, { createDir: false }).projects[0].isolated, true);
  assert.throws(() => updateProject(config, "p", { isolated: "on" }), (e) => e.key === "registry.project.bad_isolated");
});

test("access.json: предупреждения о группах говорят о последствиях", () => {
  const open = withGroup({ dmPolicy: "allowlist", allowFrom: [], groups: {}, pending: {} }, "-1", { requireMention: false });
  const text = accessWarnings(open).join(" ");
  assert.match(text, /ЛЮБОЙ участник/);
  assert.match(text, /без упоминания/);
  assert.match(text, /yes <код>/);
  assert.deepEqual(accessWarnings({ dmPolicy: "allowlist", allowFrom: ["1"], groups: {}, pending: {} }), []);
  assert.deepEqual(accessRisks(open), [accessWarnings(open).find((w) => /ЛЮБОЙ участник/.test(w))], "риск один — пустой список группы");
});

test("access.json: группа по белому списку без упоминания — пояснения есть, рисков нет", () => {
  const listed = withGroup({ dmPolicy: "allowlist", allowFrom: ["1", "2"], groups: {}, pending: {} }, "-1", { requireMention: false, allowFrom: ["1"] });
  assert.equal(accessWarnings(listed).length, 3);
  assert.deepEqual(accessRisks(listed), []);
});

test("заведение агента: роль, токен, доступ, и реестр — последним", () => {
  const s = sandbox();
  try {
    saveConfig(addProject(emptyConfig(), { id: "home", name: "Дом", workDir: join(s.root, "home-work") }), s.path);
    assert.throws(() => createClaudeAgent({ id: "home-bot", project: "home" }, { env: s.env, path: s.path }), /нужен токен/);
    assert.equal(loadConfig(s.path).agents.length, 0, "без токена агент в реестр не попал");

    createClaudeAgent({ id: "home-bot", project: "home", purpose: "Дом", token: TOKEN, allowedUsers: ["42"] },
      { env: s.env, path: s.path });
    const stateDir = agentStateDir("home-bot", s.env);
    assert.equal(stateDir, join(s.root, "channels", "home-bot"));
    assert.equal(hasBotToken(stateDir), true);
    assert.deepEqual(readAccess(stateDir), { dmPolicy: "allowlist", allowFrom: ["42"], groups: {}, pending: {} });
    const config = loadConfig(s.path);
    assert.equal(config.agents[0].id, "home-bot");
    assert.match(readPrompt(config, "home-bot", s.env), /проекта «Дом»/);
  } finally { s.done(); }
});

test("id из названия: транслит, занятые и имена устройств обходятся, результат — допустимый id", () => {
  assert.equal(idFromName("Мой дом"), "moy-dom");
  assert.equal(idFromName("Помощник по почте!"), "pomoshchnik-po-pochte");
  assert.equal(idFromName("Щука Ёж"), "shchuka-ezh");
  assert.equal(idFromName("Дом", { taken: ["dom", "dom-2"] }), "dom-3");
  assert.equal(idFromName("con"), "con-1", "имя устройства Windows — не каталог");
  assert.equal(idFromName("  ", { fallback: "agent" }), "agent");
  assert.equal(idFromName("😀 🙂", { fallback: "project" }), "project");
  for (const name of ["Дом", "a".repeat(200), "Ёлка-палка", "Work 2", "-x-"]) assert.equal(idProblem(idFromName(name)), "", name);
});

test("заготовка роли: без пустых мест «агент «»» и «роль — .»", async () => {
  const { promptTemplate } = await import("../console-core/config.mjs");
  const full = promptTemplate({ purpose: "Почта", role: "разбирает входящие.", projectName: "Дом" });
  assert.match(full, /агент «Почта» проекта «Дом»/);
  assert.match(full, /Чем ты занимаешься: разбирает входящие\.\n/);
  const empty = promptTemplate({ purpose: "", role: "", projectName: "" });
  assert.doesNotMatch(empty, /«»|— \.|: \./);
  assert.match(promptTemplate({ purpose: "Код", engine: "codex", projectName: "П" }), /Codex/);
});
