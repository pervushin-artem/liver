// Доверие Claude Code к рабочей папке проекта (console-core/workspace-trust.mjs).
// Всё на временных каталогах: поддельный .claude.json через
// AGENT_CONSOLE_CLAUDE_JSON, реестр через AGENT_CONSOLE_HOME, профиль через
// USERPROFILE. Настоящий %USERPROFILE%\.claude.json не читается и не пишется.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { addAgent, addProject, emptyConfig, saveConfig } from "../console-core/index.mjs";
import { claudeJsonPath, ensureProjectTrusted, roundTripDifference, isAgentWorkDirTrusted, trustKey, trustRefusal } from "../console-core/workspace-trust.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "console-core", "workspace-trust.mjs");

// Образец живого файла: чужие ключи верхнего уровня, чужие проекты, вложенные
// объекты и массивы — всё это обязано пережить запись побайтно.
const SAMPLE = {
  numStartups: 332,
  installMethod: "native",
  oauthAccount: { accountUuid: "00000000-0000-0000-0000-000000000000", organizationRole: "admin" },
  tipsHistory: { "new-user-warmup": 7 },
  projects: {
    "C:/other/project": { allowedTools: [], hasTrustDialogAccepted: true, lastCost: 1.25, history: [{ display: "привет" }] },
  },
  cachedFlags: [1, 2, 3],
};

function sandbox({ claudeJson = SAMPLE } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ac-trust-"));
  const profile = join(root, "profile");
  const work = join(profile, "Работа", "alpha app");
  mkdirSync(work, { recursive: true });
  const env = {
    AGENT_CONSOLE_HOME: join(root, "home"),
    AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "channels"),
    AGENT_CONSOLE_CLAUDE_JSON: join(profile, ".claude.json"),
    USERPROFILE: profile,
  };
  let config = addProject(emptyConfig(), { id: "alpha", workDir: work }, { createDir: false });
  config = addAgent(config, { id: "alpha-dev", project: "alpha" });
  saveConfig(config, join(env.AGENT_CONSOLE_HOME, "config.json"));
  if (claudeJson !== null) writeFileSync(env.AGENT_CONSOLE_CLAUDE_JSON, JSON.stringify(claudeJson, null, 2), "utf8");
  return { root, profile, work, env, file: env.AGENT_CONSOLE_CLAUDE_JSON, done: () => removeTestDir(root) };
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const leftovers = (file) => readdirSync(dirname(file)).filter((n) => n.startsWith(".claude.json."));

test("ключ папки — как пишет Claude Code: прямые слэши, заглавная буква диска", () => {
  assert.equal(trustKey("c:\\Users\\x\\Работа\\proj\\", "win32"), "C:/Users/x/Работа/proj");
  assert.equal(trustKey("C:\\Users\\x\\Alpha main app", "win32"), "C:/Users/x/Alpha main app");
  for (const platform of ["linux", "darwin"]) {
    assert.equal(trustKey("/srv/Работа/proj/", platform), "/srv/Работа/proj");
    assert.equal(trustKey("/srv/a\\b", platform), "/srv/a\\b", "обратный слэш там — часть имени");
    assert.equal(trustKey("/", platform), "/");
  }
  assert.equal(claudeJsonPath({ USERPROFILE: resolve("u") }), join(resolve("u"), ".claude.json"));
  assert.equal(claudeJsonPath({ USERPROFILE: resolve("u"), CLAUDE_CONFIG_DIR: resolve("cfg") }), join(resolve("cfg"), ".claude.json"));
});

test("доверие ставится ОДНИМ ключом: всё остальное в файле нетронуто", () => {
  const s = sandbox();
  try {
    const result = ensureProjectTrusted({ agentId: "alpha-dev", env: s.env });
    assert.equal(result.state, "trusted", result.message);
    const key = trustKey(s.work);
    assert.equal(result.key, key);
    const after = readJson(s.file);
    // Равенство целиком: ожидаемое = образец + ровно одна новая запись.
    const expected = structuredClone(SAMPLE);
    expected.projects[key] = { hasTrustDialogAccepted: true };
    assert.deepEqual(after, expected);
    assert.equal(readFileSync(s.file, "utf8"), JSON.stringify(expected, null, 2), "формат Claude Code сохранён побайтно");
    assert.deepEqual(leftovers(s.file), [], "временных файлов не осталось");
    assert.equal(isAgentWorkDirTrusted({ agentId: "alpha-dev", env: s.env }), true);
  } finally { s.done(); }
});

test("существующая запись проекта: поля сохраняются, меняется только флаг", () => {
  const s = sandbox();
  try {
    const key = trustKey(s.work);
    const before = structuredClone(SAMPLE);
    before.projects[key] = { allowedTools: ["Read"], hasTrustDialogAccepted: false, lastSessionId: "abc" };
    writeFileSync(s.file, `${JSON.stringify(before, null, 2)}\n`, "utf8");
    assert.equal(isAgentWorkDirTrusted({ agentId: "alpha-dev", env: s.env }), false);
    assert.equal(ensureProjectTrusted({ agentId: "alpha-dev", env: s.env }).state, "trusted");
    const expected = structuredClone(before);
    expected.projects[key].hasTrustDialogAccepted = true;
    assert.equal(readFileSync(s.file, "utf8"), `${JSON.stringify(expected, null, 2)}\n`, "хвостовой перевод строки тоже сохранён");
  } finally { s.done(); }
});

test("папка уже доверена — файл не пишется вовсе", () => {
  const s = sandbox();
  try {
    const key = trustKey(s.work);
    const before = structuredClone(SAMPLE);
    before.projects[key] = { hasTrustDialogAccepted: true, x: 1 };
    writeFileSync(s.file, JSON.stringify(before, null, 2), "utf8");
    const old = new Date("2020-01-01T00:00:00Z");
    utimesSync(s.file, old, old);
    const text = readFileSync(s.file, "utf8");
    const result = ensureProjectTrusted({ agentId: "alpha-dev", env: s.env });
    assert.equal(result.state, "already");
    assert.equal(statSync(s.file).mtimeMs, old.getTime(), "время изменения прежнее — записи не было");
    assert.equal(readFileSync(s.file, "utf8"), text);
  } finally { s.done(); }
});

test("путь не из реестра не доверяется: только id агента или проекта", () => {
  const s = sandbox();
  try {
    const text = readFileSync(s.file, "utf8");
    for (const agentId of ["nobody", "../alpha-dev", s.work]) {
      const result = ensureProjectTrusted({ agentId, env: s.env });
      assert.equal(result.state, "refused", agentId);
    }
    assert.equal(ensureProjectTrusted({ projectId: "ghost", env: s.env }).state, "refused");
    // CLI пути не принимает: и ключа --dir, и позиционного пути у него нет.
    const out = execFileSync(process.execPath, [CLI, "ensure", "--agent", s.work, "--json"], { windowsHide: true, env: { ...process.env, ...s.env }, encoding: "utf8" });
    assert.equal(JSON.parse(out).state, "refused");
    let usage = 0;
    try { execFileSync(process.execPath, [CLI, "ensure", "--dir", s.work], { windowsHide: true, env: { ...process.env, ...s.env }, stdio: "pipe" }); }
    catch (error) { usage = error.status; }
    assert.equal(usage, 2, "--dir — не ключ CLI");
    assert.equal(readFileSync(s.file, "utf8"), text, "файл не тронут");
  } finally { s.done(); }
});

test("корень диска, профиль и папка над профилем, несуществующая папка — отказ", () => {
  const cases = [
    ["корень диска", (s) => parse(s.root).root],
    ["профиль", (s) => s.profile],
    ["папка над профилем", (s) => dirname(s.profile)],
    ["нет такой папки", (s) => join(s.profile, "nope")],
  ];
  for (const [name, dirOf] of cases) {
    const s = sandbox();
    try {
      let config = addProject(emptyConfig(), { id: "alpha", workDir: dirOf(s) }, { createDir: false });
      config = addAgent(config, { id: "alpha-dev", project: "alpha" });
      saveConfig(config, join(s.env.AGENT_CONSOLE_HOME, "config.json"));
      const text = readFileSync(s.file, "utf8");
      const result = ensureProjectTrusted({ agentId: "alpha-dev", env: s.env });
      assert.equal(result.state, "refused", `${name}: ${result.message}`);
      assert.equal(readFileSync(s.file, "utf8"), text, `${name}: файл не тронут`);
    } finally { s.done(); }
  }
  assert.notEqual(trustRefusal("C:\\", { USERPROFILE: "Z:\nobody" }), "", "корень — отказ и без профиля");
});

test("гонка: файл переписан другой сессией между чтением и записью — их правка цела", () => {
  const s = sandbox();
  try {
    let calls = 0;
    const result = ensureProjectTrusted({
      agentId: "alpha-dev",
      env: s.env,
      beforeCommit: () => {
        calls++;
        if (calls === 1) {
          // Другая сессия Claude Code сохранила свои данные в этот момент.
          const live = readJson(s.file);
          live.numStartups = 333;
          live.projects["C:/third"] = { hasTrustDialogAccepted: false };
          writeFileSync(s.file, JSON.stringify(live, null, 2), "utf8");
        }
      },
    });
    assert.equal(result.state, "trusted");
    assert.equal(calls, 2, "второй круг собран из свежего содержимого");
    const after = readJson(s.file);
    assert.equal(after.numStartups, 333, "правка соседней сессии не затёрта");
    assert.deepEqual(after.projects["C:/third"], { hasTrustDialogAccepted: false });
    assert.equal(after.projects[trustKey(s.work)].hasTrustDialogAccepted, true);
    assert.deepEqual(leftovers(s.file), []);
  } finally { s.done(); }
});

test("файл не собирается обратно байт-в-байт или не JSON — не пишем", () => {
  for (const text of ['{"a": 1.50, "projects": {}}', "{ broken", '{\n    "four": "spaces"\n}']) {
    const s = sandbox();
    try {
      writeFileSync(s.file, text, "utf8");
      const result = ensureProjectTrusted({ agentId: "alpha-dev", env: s.env });
      assert.equal(result.state, "error", text);
      assert.equal(readFileSync(s.file, "utf8"), text);
    } finally { s.done(); }
  }
});

test("не собирается байт-в-байт, но папка уже доверена — «уже доверена», файл не тронут", () => {
  const s = sandbox();
  try {
    const text = JSON.stringify({ n: 1.5, projects: { [trustKey(s.work)]: { hasTrustDialogAccepted: true } } }, null, 4);
    writeFileSync(s.file, text, "utf8");
    assert.equal(ensureProjectTrusted({ agentId: "alpha-dev", env: s.env }).state, "already");
    assert.equal(readFileSync(s.file, "utf8"), text);
  } finally { s.done(); }
});

test("причина «не собирается» — вид отличия и строка, без данных файла", () => {
  const cases = [['{\n    "secret": 1\n}', /^отступы или пробелы, строка 2$/], ['{\n  "secret": 1.50\n}', /^запись чисел, строка 2$/],
    ['{\n  "secret": 1,\n  "2": 3\n}', /^порядок или состав ключей, строка 2$/], ['{\n  "secret": "\\u00e9"\n}', /^экранирование символов: не-ASCII символ через \\u в файле, строка 2$/]];
  for (const [text, expected] of cases) {
    const reason = roundTripDifference(text, JSON.stringify(JSON.parse(text), null, 2));
    assert.match(reason, expected, text);
    assert.doesNotMatch(reason, /secret/);
  }
});

test("не собирается байт-в-байт (строки через \\u) — правка одного ключа на месте, остальное байт в байт", () => {
  const s = sandbox();
  try {
    const other = '    "C:/\\u0414\\u043e\\u043c": {\n      "hasTrustDialogAccepted": true\n    }';
    const text = `{\n  "name": "\\u00e9t\\u00e9",\n  "projects": {\n${other}\n  },\n  "n": 1\n}\n`;
    writeFileSync(s.file, text, "utf8");
    assert.equal(ensureProjectTrusted({ agentId: "alpha-dev", env: s.env, dryRun: true }).state, "would-trust");
    assert.equal(ensureProjectTrusted({ agentId: "alpha-dev", env: s.env }).state, "trusted");
    const after = readFileSync(s.file, "utf8");
    assert.equal(JSON.parse(after).projects[trustKey(s.work)].hasTrustDialogAccepted, true);
    assert.equal(after.replace(/\n {4}"[^\n]*": \{\n {6}"hasTrustDialogAccepted": true\n {4}\},/, ""), text, "чужие строки не тронуты");
    // Имеющаяся запись с false (ключ записан через \\u) — меняется только флаг.
    const key = trustKey(s.work);
    const escaped = JSON.stringify(key).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const withFalse = `{\n  "name": "\\u00e9",\n  "projects": {\n    ${escaped}: {\n      "allowedTools": [],\n      "hasTrustDialogAccepted": false\n    }\n  }\n}`;
    writeFileSync(s.file, withFalse, "utf8");
    assert.equal(ensureProjectTrusted({ agentId: "alpha-dev", env: s.env }).state, "trusted");
    assert.equal(readFileSync(s.file, "utf8"), withFalse.replace('"hasTrustDialogAccepted": false', '"hasTrustDialogAccepted": true'));
  } finally { s.done(); }
});

test("подменённый каталог консоли без своего .claude.json настоящий файл не трогает", () => {
  const s = sandbox();
  try {
    const env = { ...s.env };
    delete env.AGENT_CONSOLE_CLAUDE_JSON;
    const result = ensureProjectTrusted({ agentId: "alpha-dev", env });
    assert.equal(result.state, "skipped");
    assert.equal(result.path, join(s.profile, ".claude.json"));
    assert.equal(readFileSync(s.file, "utf8"), JSON.stringify(SAMPLE, null, 2));
  } finally { s.done(); }
});

test("dry-run ничего не пишет; CLI check и ensure отвечают ASCII-JSON", () => {
  const s = sandbox();
  try {
    const text = readFileSync(s.file, "utf8");
    assert.equal(ensureProjectTrusted({ agentId: "alpha-dev", env: s.env, dryRun: true }).state, "would-trust");
    assert.equal(readFileSync(s.file, "utf8"), text);
    const run = (...args) => execFileSync(process.execPath, [CLI, ...args], { windowsHide: true, env: { ...process.env, ...s.env }, encoding: "utf8" });
    assert.equal(run("check", "--agent", "alpha-dev").trim(), "false");
    const out = run("ensure", "--agent", "alpha-dev", "--json");
    assert.match(out, /^[\x00-\x7f]*$/, "вывод только ASCII");
    assert.equal(JSON.parse(out).state, "trusted");
    assert.equal(run("check", "--agent", "alpha-dev").trim(), "true");
    assert.equal(run("check", "--agent", "nobody").trim(), "unknown");
  } finally { s.done(); }
});

test("проверочный путь — тот же модуль, что зовёт лаунчер", () => {
  const launcher = readFileSync(resolve(dirname(CLI), "..", "panel", "agent-config.ps1"), "utf8");
  const fn = launcher.slice(launcher.indexOf("function Invoke-ClaudeWorkspaceTrust"));
  assert.ok(fn.includes("console-core\\workspace-trust.mjs") && fn.includes("@($cli, 'ensure', '--agent', $AgentId, '--json')"), "лаунчер передаёт только id агента");
  const claude = readFileSync(resolve(dirname(CLI), "..", "agents", "claude", "launch.ps1"), "utf8");
  const trustAt = claude.indexOf("Invoke-ClaudeWorkspaceTrust $AgentId");
  assert.ok(trustAt > 0 && trustAt < claude.indexOf("\nclaude $promptArgument"), "доверие ставится до запуска claude");
});
