// Модели Claude — одна таблица console-core/claude-models.json на Node, PowerShell и
// страницу: список для выбора, модель по умолчанию и подписи (нынешние и прошлые) у всех
// трёх одни. Агент на прошлой модели работает дальше и подписан ею; панель его не переводит.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";

import { CLAUDE_LEGACY_MODELS, CLAUDE_MODELS, claudeModelLabel, isClaudeModel } from "../console-core/claude-models.mjs";
import { DEFAULT_CLAUDE_MODEL, modelIssue } from "../console-core/config.mjs";
import { ENGINE_TABLE, engineTableForPage } from "../console-core/engines.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8").replace(/^\uFEFF/, "");
const psPath = (...parts) => join(root, ...parts).replace(/'/g, "''");
const all = [...CLAUDE_MODELS, ...CLAUDE_LEGACY_MODELS];
const labels = Object.fromEntries(all.map((m) => [m.id, m.label]));

test("таблица: id уникальны и в форме, у каждой модели подпись, у предлагаемых — пояснение на всех языках", () => {
  assert.ok(CLAUDE_MODELS.length > 0 && CLAUDE_LEGACY_MODELS.length > 0);
  assert.equal(new Set(all.map((m) => m.id)).size, all.length, "одна модель — в одном списке");
  for (const m of all) {
    assert.match(m.id, /^claude-[a-z0-9-]{3,40}$/, `${m.id}: форма, которую принимает команда «model» (agent-status.mjs)`);
    assert.ok(m.label, m.id);
  }
  for (const lang of readdirSync(join(root, "locales"))) {
    const web = JSON.parse(read(`locales/${lang}/web.json`));
    for (const m of CLAUDE_MODELS) assert.ok(m.note && web[m.note], `${lang}: пояснение ${m.id} (${m.note})`);
  }
});

test("модель по умолчанию — из предлагаемых, а не из прошлых", () => {
  assert.equal(DEFAULT_CLAUDE_MODEL, ENGINE_TABLE.claude.defaultModel);
  assert.ok(CLAUDE_MODELS.some((m) => m.id === DEFAULT_CLAUDE_MODEL));
  assert.match(DEFAULT_CLAUDE_MODEL, /opus/, "владелец держит агентов на Opus (config.mjs)");
});

test("Node: прошлая модель своя — проверка реестра её принимает, подпись — её", () => {
  for (const m of all) {
    assert.equal(isClaudeModel(m.id), true, m.id);
    assert.equal(modelIssue("claude", m.id), null, m.id);
    assert.equal(claudeModelLabel(m.id), m.label);
  }
  assert.equal(isClaudeModel("claude-x-unknown"), false);
  assert.equal(isClaudeModel(CLAUDE_MODELS[0].id.toUpperCase()), false, "сравнение точное, как в PowerShell");
  assert.equal(claudeModelLabel("claude-x-unknown"), "claude-x-unknown");
  assert.equal(modelIssue("claude", "claude-x-unknown").key, "registry.model.unknown");
});

// Где id моделей Claude набирать нельзя: продукт, кроме самой таблицы и таблицы движков.
// Секретарь — свой мост со своими настройками (secretary.json, model): его запасная модель
// записана в нём самом, и менять её молча значило бы перевести работающего секретаря.
const SCAN_DIRS = ["console-core", "panel", "web-panel", "claude-router", "codex-bridge", "agents", "install", "desktop", "console-host"];
const TABLES = new Set(["console-core/claude-models.json", "console-core/engines.json"]);
function productFiles(dir) {
  const out = [];
  const walk = (rel) => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (/\.(mjs|js|cjs|ps1|json)$/.test(entry.name) && !TABLES.has(path)) out.push(path);
    }
  };
  walk(dir);
  return out;
}

test("id моделей Claude не набраны в коде мимо таблицы: новая модель — одна правка JSON", () => {
  const files = SCAN_DIRS.flatMap(productFiles);
  assert.ok(files.includes("panel/launch-all.ps1") && files.includes("web-panel/public/app-wizard.js"), "обход не сломан");
  const re = /claude-(fable|opus|sonnet|haiku)-\d/;
  assert.ok(re.test(`'${DEFAULT_CLAUDE_MODEL}'`), "негатив-контроль");
  const stray = files.filter((f) => re.test(read(f)));
  assert.deepEqual(stray, [], "модели Claude — в console-core/claude-models.json, модель по умолчанию — в engines.json");
});

test("PowerShell: panel/claude-models.ps1 отвечает той же таблицей", { skip: process.platform !== "win32" && "только Windows: PowerShell 5.1" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-claude-models-"));
  try {
    const script = join(dir, "probe.ps1");
    const ids = all.map((m) => `'${m.id}'`).join(", ");
    writeFileSync(script, `\uFEFF$ErrorActionPreference = 'Stop'
. '${psPath("panel", "claude-models.ps1")}'
$out = [ordered]@{}
$out.choices = @(Get-ClaudeModelChoices | ForEach-Object { [string]$_.id })
$out.labels = [ordered]@{}
foreach ($id in @(${ids})) { $out.labels[$id] = Get-ClaudeModelLabel $id }
$out.known = @(@(${ids}) | ForEach-Object { [bool](Test-ClaudeModelKnown $_) })
$out.unknown = @([bool](Test-ClaudeModelKnown 'claude-x-unknown'), [bool](Test-ClaudeModelKnown '${CLAUDE_MODELS[0].id.toUpperCase()}'))
$out.unknownLabel = Get-ClaudeModelLabel 'claude-x-unknown'
$out.default = Get-ClaudeDefaultModel
$out.text = Get-ClaudeModelChoicesText
$out.keys = @(1..(@(Get-ClaudeModelChoices).Count + 1) | ForEach-Object { [string](Get-ClaudeModelByKey "D$_") })
$out.numpad = [string](Get-ClaudeModelByKey 'NumPad1')
$out.other = [string](Get-ClaudeModelByKey 'Escape')
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$out | ConvertTo-Json -Depth 4 -Compress
`, "utf8");
    const raw = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
      encoding: "utf8", env: windowsPowerShellEnv(process.env), windowsHide: true,
    });
    const out = JSON.parse(raw.trim().split(/\r?\n/).pop());
    assert.deepEqual(out.choices, CLAUDE_MODELS.map((m) => m.id), "те же модели в том же порядке");
    assert.deepEqual(out.labels, labels, "подписи нынешних и прошлых — те же");
    assert.deepEqual(out.known, all.map(() => true));
    assert.deepEqual(out.unknown, [false, false]);
    assert.equal(out.unknownLabel, "claude-x-unknown");
    assert.equal(out.default, DEFAULT_CLAUDE_MODEL);
    assert.equal(out.text, CLAUDE_MODELS.map((m, i) => `[${i + 1}] ${m.label}`).join(" | "));
    assert.deepEqual(out.keys, [...CLAUDE_MODELS.map((m) => m.id), ""], "цифра — модель по порядку, лишняя — ничего");
    assert.equal(out.numpad, CLAUDE_MODELS[0].id);
    assert.equal(out.other, "");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("лаунчер PowerShell: прошлую модель оставляет, незнакомую меняет на модель по умолчанию", { skip: process.platform !== "win32" && "только Windows: PowerShell 5.1" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-claude-runtime-"));
  try {
    const legacy = CLAUDE_LEGACY_MODELS[0].id;
    const run = (model) => {
      const raw = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
        // Как launch.ps1: функции таблицы движков уже подключены в его области (agent-config.ps1).
        `. '${psPath("panel", "agent-config.ps1")}'; $r = & '${psPath("panel", "agent-runtime.ps1")}' -AgentDir '${dir.replace(/'/g, "''")}' -DefaultModel '${model}' -ModelOnly; $r.Model`], {
        encoding: "utf8", env: windowsPowerShellEnv(process.env), windowsHide: true,
      });
      return [raw.trim().split(/\r?\n/).pop(), readFileSync(join(dir, "model.txt"), "utf8")];
    };
    assert.deepEqual(run(legacy), [legacy, legacy], "агент на прошлой модели остаётся на ней");
    assert.deepEqual(run("claude-x-unknown"), [legacy, legacy], "незнакомая в реестре — запас из model.txt");
    writeFileSync(join(dir, "model.txt"), "чужая");
    assert.deepEqual(run("claude-x-unknown"), [DEFAULT_CLAUDE_MODEL, DEFAULT_CLAUDE_MODEL], "ни одной знакомой — модель по умолчанию");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Тело функции страницы по имени: от объявления до парной закрывающей скобки. */
function pageFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `нет функции ${name}`);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`функция ${name} не закрыта`);
}

test("страница: выбор — нынешние модели, у агента на прошлой поле показывает её подписью, а не пусто", () => {
  const appState = read("web-panel/public/app-state.js");
  const code = [
    ...["engineCaps", "modelsFor", "modelEntry", "modelLabel"].map((name) => pageFunction(appState, name)),
    pageFunction(read("web-panel/public/app-agent.js"), "modelSelect"),
    pageFunction(read("web-panel/public/app-wizard.js"), "stepModel"),
  ].join("\n");
  const h = (tag, attrs = {}, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined) });
  // Каталог — как его отдаёт сервер (web-panel/server-state.mjs, /api/state; равенство держит
  // tests/test-web-panel.mjs).
  const state = { models: CLAUDE_MODELS, legacyModels: CLAUDE_LEGACY_MODELS, engineCaps: engineTableForPage(), codex: { models: [] } };
  const page = { h, t: (key) => `t:${key}`, state, wizard: { draft: { engine: "claude", model: "" }, error: "" },
    wzQuestion: () => [], choice: (o) => o };
  runInNewContext(code, page, { filename: "claude-models-page.js" });
  const options = (select) => select.children.map((o) => [o.attrs.value, o.children.join(""), o.attrs.selected]);

  const legacy = CLAUDE_LEGACY_MODELS[0];
  assert.equal(page.modelLabel(legacy.id), legacy.label);
  for (const m of CLAUDE_MODELS) assert.equal(page.modelLabel(m.id), m.label);
  assert.equal(page.modelLabel("claude-x-unknown"), "claude-x-unknown");

  const current = options(page.modelSelect(DEFAULT_CLAUDE_MODEL));
  assert.deepEqual(current.map(([id]) => id), CLAUDE_MODELS.map((m) => m.id), "прошлые не предлагаются");
  assert.deepEqual(current.filter(([, , selected]) => selected).map(([id]) => id), [DEFAULT_CLAUDE_MODEL]);

  const old = options(page.modelSelect(legacy.id));
  assert.deepEqual(old[0], [legacy.id, legacy.label, true], "своя прошлая модель — выбрана и подписана");
  assert.deepEqual(old.slice(1).map(([id]) => id), CLAUDE_MODELS.map((m) => m.id), "и только она из прошлых");

  // Мастер нового агента: нынешние модели по порядку, с пояснениями, выбрана модель по умолчанию.
  const step = page.stepModel(() => {});
  const choices = step.find((node) => node?.attrs?.role === "radiogroup").children;
  assert.deepEqual(choices.map((c) => c.title), CLAUDE_MODELS.map((m) => m.label));
  assert.deepEqual(choices.map((c) => c.note), CLAUDE_MODELS.map((m) => `t:${m.note}`));
  assert.deepEqual(choices.filter((c) => c.selected).map((c) => c.title), [CLAUDE_MODELS.find((m) => m.id === DEFAULT_CLAUDE_MODEL).label]);
});
