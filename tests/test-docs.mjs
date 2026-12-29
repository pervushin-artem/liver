// Документация не расходится с кодом: каждое утверждение-перечень выводится из
// источника и сверяется с текстом РАВЕНСТВОМ.
//
// Перечни в документах (состояния агента, действия пульта, команды guard-cli и
// таймеров, поля реестра, переменные окружения, подстановки памятки агенту)
// устаревают молча: новое состояние в agent-states.json, новая команда в
// timers-cli.mjs или новая переменная в коде — и документ продолжает выглядеть
// полным. Поэтому здесь каждый набор вычисляется из кода и сравнивается с набором,
// вычисленным из документа, а не «каждый из кода есть в документе»: лишняя строка в
// документе (удалённое из кода) — тоже красный тест.
//
// У каждой проверки — негатив-контроль: та же функция на заведомо испорченном входе
// обязана найти расхождение. Без него зелёный тест ничего бы не доказывал.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { normalizeConfig } from "../console-core/config.mjs";
import { bridgeSource } from "./helpers/bridge-source.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8").replace(/^\uFEFF/, "");
const AGENT_STATES = JSON.parse(read("console-core/agent-states.json")).states;
const PANEL_ACTIONS = JSON.parse(read("console-core/panel-actions.json")).actions;

const DOCS_DIR = "docs";
const docFiles = () => readdirSync(join(root, DOCS_DIR)).filter((f) => f.endsWith(".md")).map((f) => `${DOCS_DIR}/${f}`);
/** Всё, что читает человек или агент как документацию. */
const READMES = ["README.md", "README.ru.md"];
const allDocs = () => [...READMES, ...docFiles(), "console-core/agent-guide.md"];

function trackedFiles() {
  return execFileSync("git", ["-C", root, "ls-files", "-z"], { windowsHide: true, encoding: "utf8" }).split("\0").filter(Boolean);
}

/** Текст раздела «## <заголовок>» до следующего заголовка того же или старшего уровня. */
function section(text, heading) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{2,3} /.test(l) && l.replace(/^#+ /, "").startsWith(heading));
  assert.ok(start >= 0, `нет раздела «${heading}»`);
  const level = lines[start].match(/^#+/)[0].length;
  let end = lines.findIndex((l, i) => i > start && /^#+ /.test(l) && l.match(/^#+/)[0].length <= level);
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join("\n");
}

/** Строки таблицы: массив ячеек без внешних «|». Шапка и разделитель пропускаются. */
function tableRows(text) {
  return text.split(/\r?\n/)
    .filter((l) => l.startsWith("|") && !/^\|[\s|:-]+\|$/.test(l))
    .map((l) => l.replace(/\\\|/g, "\u0000").slice(1, -1).split("|").map((c) => c.replace(/\u0000/g, "|").trim()))
    .slice(1);
}

const firstCode = (cell) => (cell.match(/`([^`]+)`/) ?? [])[1] ?? "";
const allCodes = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const sorted = (iterable) => [...new Set(iterable)].sort();

// --- состояния ------------------------------------------------------------------

export function stateProblems(docText, states) {
  const rows = tableRows(section(docText, "Состояния агента"));
  const documented = new Map(rows.map((r) => [firstCode(r[0]), r]));
  const problems = [];
  const codes = new Set(states.map((s) => s.code));
  for (const s of states) {
    const row = documented.get(s.code);
    if (!row) { problems.push(`состояние ${s.code} не описано`); continue; }
    if (!row[1].startsWith(s.label)) problems.push(`состояние ${s.code}: подпись «${row[1]}», в каталоге «${s.label}»`);
    if (!row[2] || !row[3]) problems.push(`состояние ${s.code}: нет «что значит» или «что делать»`);
  }
  for (const code of documented.keys()) if (!codes.has(code)) problems.push(`описано несуществующее состояние ${code}`);
  return problems;
}

test("каждое состояние agent-states.json описано в ЭКСПЛУАТАЦИЯ.md — и только они", () => {
  const doc = read("docs/ЭКСПЛУАТАЦИЯ.md");
  assert.deepEqual(stateProblems(doc, AGENT_STATES), []);
  // Негатив-контроль: новое состояние в каталоге и удалённая строка документа — обе видны.
  assert.ok(stateProblems(doc, [...AGENT_STATES, { code: "brand-new", label: "новое" }]).some((p) => p.includes("brand-new")));
  const withoutIdle = doc.split(/\r?\n/).filter((l) => !l.startsWith("| `idle`")).join("\n");
  assert.ok(stateProblems(withoutIdle, AGENT_STATES).some((p) => p.includes("idle")));
});

// --- действия -------------------------------------------------------------------

const KEY_NAMES = { Enter: "Enter", Spacebar: "Space", Escape: "Esc", UpArrow: "↑", DownArrow: "↓" };

export function actionProblems(docText, actions) {
  const rows = tableRows(section(docText, "Действия"));
  const documented = new Map(rows.map((r) => [firstCode(r[0]), r]));
  const problems = [];
  const ids = new Set(actions.map((a) => a.id));
  for (const a of actions) {
    const row = documented.get(a.id);
    if (!row) { problems.push(`действие ${a.id} не описано`); continue; }
    if (row[1] !== a.label) problems.push(`действие ${a.id}: кнопка «${row[1]}», в каталоге «${a.label}»`);
    const keys = allCodes(row[2]);
    for (const key of a.consoleKeys) if (!keys.includes(KEY_NAMES[key] ?? key)) problems.push(`действие ${a.id}: не названа клавиша ${key}`);
    if (!row[3]) problems.push(`действие ${a.id}: не сказано, что делает`);
  }
  for (const id of documented.keys()) if (!ids.has(id)) problems.push(`описано несуществующее действие ${id}`);
  return problems;
}

test("каждое действие panel-actions.json описано в ЭКСПЛУАТАЦИЯ.md с кнопкой и клавишей — и только они", () => {
  const doc = read("docs/ЭКСПЛУАТАЦИЯ.md");
  assert.deepEqual(actionProblems(doc, PANEL_ACTIONS), []);
  assert.ok(actionProblems(doc, [...PANEL_ACTIONS, { id: "start-all", label: "Все", consoleKeys: ["A"] }]).some((p) => p.includes("start-all")));
  const renamed = PANEL_ACTIONS.map((a) => (a.id === "wake" ? { ...a, label: "Будить" } : a));
  assert.ok(actionProblems(doc, renamed).some((p) => p.includes("wake")));
  const rekeyed = PANEL_ACTIONS.map((a) => (a.id === "restart" ? { ...a, consoleKeys: ["F5"] } : a));
  assert.ok(actionProblems(doc, rekeyed).some((p) => p.includes("F5")));
});

// --- команды CLI ------------------------------------------------------------------

/** Подкоманды из `case "x":` в главном switch файла. */
export function switchCases(source) {
  return sorted([...source.matchAll(/case "([a-z-]+)":/g)].map((m) => m[1]).filter((c) => c !== "help" && c !== "--help"));
}

/** Команды из первой ячейки таблицы раздела: первое слово каждого `кода`. */
function documentedCommands(docText, heading) {
  return sorted(tableRows(section(docText, heading)).flatMap((r) => allCodes(r[0]).map((c) => c.split(/\s+/)[0])));
}

test("каждая команда guard-cli описана в БЕЗОПАСНОСТЬ.md и в её help — и только они", () => {
  const source = read("console-core/guard-cli.mjs");
  const cases = switchCases(source);
  assert.ok(cases.includes("enroll") && cases.includes("enforce"), "разбор switch не сломан");
  assert.deepEqual(documentedCommands(read("docs/БЕЗОПАСНОСТЬ.md"), "Команды"), cases);
  const usage = source.slice(source.indexOf("const USAGE"), source.indexOf("`;", source.indexOf("const USAGE")));
  for (const command of cases) assert.match(usage, new RegExp(`^\\s+${command}\\b`, "m"), `help не называет ${command}`);
  // Негатив-контроль: новая ветка switch видна как расхождение.
  assert.notDeepEqual(switchCases(`${source}\ncase "rotate": {}`), cases);
});

test("каждая команда timers.mjs описана в ТАЙМЕРЫ.md, и «только владелец» — ровно OPERATOR_ONLY", () => {
  const source = read("console-core/timers-cli.mjs");
  const cases = switchCases(source);
  const doc = read("docs/ТАЙМЕРЫ.md");
  const heading = "Команда `timers.mjs`";
  assert.deepEqual(documentedCommands(doc, heading), cases);
  const operatorOnly = sorted(JSON.parse(source.match(/const OPERATOR_ONLY = new Set\((\[[^\]]*\])\)/)[1]));
  const markedOperator = sorted(tableRows(section(doc, heading)).filter((r) => r[1] === "только владелец")
    .flatMap((r) => allCodes(r[0]).map((c) => c.split(/\s+/)[0])));
  assert.deepEqual(markedOperator, operatorOnly);
  // Агентские команды названы и в help команды (его видит агент).
  const usage = source.slice(source.indexOf("const USAGE"), source.indexOf("`;", source.indexOf("const USAGE")));
  for (const command of cases.filter((c) => !operatorOnly.includes(c))) assert.match(usage, new RegExp(`\\b${command}\\b`), `help не называет ${command}`);
  assert.notDeepEqual(switchCases(`${source}\ncase "snooze": {}`), cases);
});

test("флаги агента для timers.mjs в ТАЙМЕРЫ.md = AGENT_ALLOWED_FLAGS", () => {
  const source = read("console-core/timers-cli.mjs");
  const allowed = sorted(JSON.parse(source.match(/AGENT_ALLOWED_FLAGS = Object\.freeze\((\[[^\]]*\])\)/)[1]));
  const flagsIn = (doc) => sorted(allCodes((doc.split(/\r?\n/).find((l) => l.startsWith("Флаги агента:")) ?? "")).map((c) => c.replace(/^--/, "")));
  const doc = read("docs/ТАЙМЕРЫ.md");
  assert.deepEqual(flagsIn(doc), allowed);
  assert.notDeepEqual(flagsIn(doc.replace("`--limit`", "`--limit`, `--prompt-file`")), allowed, "негатив-контроль");
});

// --- ссылки и файлы -------------------------------------------------------------------

export function linkProblems(file, text, exists = (p) => existsSync(p)) {
  const problems = [];
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = m[1].split("#")[0];
    if (!target || /^[a-z]+:/i.test(target)) continue;
    if (!exists(resolve(root, dirname(file), decodeURI(target)))) problems.push(`${file}: битая ссылка ${m[1]}`);
  }
  return problems;
}

test("лицензия AGPL-3.0: текст в LICENSE, раздел в обоих README, та же в package.json моста", () => {
  assert.match(read("LICENSE").slice(0, 200), /GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3, 19 November 2007/);
  for (const name of READMES) assert.match(read(name), /\[GNU Affero General Public License v3\.0\]\(LICENSE\)/, name);
  const pkg = JSON.parse(read("codex-bridge/package.json"));
  assert.deepEqual([pkg.license, pkg.private], ["AGPL-3.0-or-later", true], "мост не публикуется в npm по ошибке");
});

test("каждый документ docs/ указан в README на обоих языках, и ни одна ссылка документации не битая", () => {
  for (const name of READMES) {
    const readme = read(name);
    const linked = new Set([...readme.matchAll(/\]\((docs\/[^)#\s]+\.md)/g)].map((m) => decodeURI(m[1])));
    assert.deepEqual(docFiles().filter((f) => !linked.has(f)), [], `документ без ссылки из ${name}`);
    const other = READMES.find((n) => n !== name);
    assert.ok(readme.slice(0, 400).includes(`](${other})`), `${name}: в начале — переход на другой язык`);
    const images = [...readme.matchAll(/!\[[^\]]+\]\(([^)]+)\)/g)].map((m) => m[1]);
    assert.ok(images.length > 0, `${name}: есть снимок панели (node tools/readme-screenshots.mjs)`);
    // Значки (shields.io) — внешние адреса; локальные картинки должны лежать в репозитории.
    for (const image of images.filter((i) => !/^https:\/\//.test(i))) assert.ok(existsSync(join(root, image)), `${name}: нет файла ${image}`);
    assert.ok(images.some((i) => !/^https:\/\//.test(i)), `${name}: есть локальный снимок`);
  }
  assert.deepEqual(allDocs().flatMap((f) => linkProblems(f, read(f))), []);
  assert.ok(linkProblems("README.md", "[x](docs/НЕТ.md)").length === 1, "негатив-контроль: битая ссылка видна");
});

export function docRefProblems(file, text) {
  return [...text.matchAll(/docs[\\/]([^\s"'`)\],;:«»]+?\.md)/g)]
    .filter((m) => !existsSync(join(root, "docs", m[1]))).map((m) => `${file}: docs/${m[1]}`);
}

test("код ссылается только на существующие документы", () => {
  // Сам этот файл держит образцы битых ссылок для негатив-контролей — не код.
  const code = trackedFiles().filter((f) => /\.(mjs|js|ps1|cmd|json)$/.test(f) && f !== "tests/test-docs.mjs");
  assert.deepEqual(code.flatMap((f) => docRefProblems(f, read(f))), []);
  assert.equal(docRefProblems("x.mjs", "// см. docs/НЕТ-ТАКОГО.md и docs/ТАЙМЕРЫ.md").length, 1, "негатив-контроль");
});

// --- устаревшее ------------------------------------------------------------------------

// Чего в системе больше нет: документ, который это называет, учит неверному.
const REMOVED = [
  { what: "команда start-all", re: /start-all/i },
  { what: "кнопка «Запустить всех»", re: /Запустить всех/i },
  { what: "лаунчер на каждого бота", re: /agents[\\/]claude[\\/](<[^>]+>|[a-z0-9-]+)[\\/]launch\.ps1/i },
  { what: "удалённая инструкция usage-instructions.md", re: /usage-instructions\.md/ },
  { what: "удалённые README Codex", re: /README-TELEGRAM-AGENTS|codex-bridge[\\/]README/ },
  { what: "несуществующий путь CLI Codex", re: /@openai[\\/]codexin/ },
  { what: "«перезапустить панель» вместо супервизора", re: /перезапустить панель/i },
  { what: "расчёт сроков panel/schedule-due.mjs (сроки считает команда durable-schedule.mjs)", re: /schedule-due\.mjs/ },
];

export function removedMentions(text) {
  return REMOVED.filter((r) => r.re.test(text)).map((r) => r.what);
}

test("документация не называет удалённое", () => {
  const problems = allDocs().flatMap((f) => removedMentions(read(f)).map((w) => `${f}: ${w}`));
  assert.deepEqual(problems, []);
  // Негатив-контроль: каждый шаблон ловит свой образец.
  const samples = ["start-all", "нажмите «Запустить всех»", "agents\\claude\\mail\\launch.ps1", "usage-instructions.md",
    "agents/codex/README-TELEGRAM-AGENTS.md", "node_modules/@openai/codexin/codex.js", "Перезапустить панель", "panel/schedule-due.mjs"];
  assert.deepEqual(samples.map((s) => removedMentions(s).length), samples.map(() => 1));
  assert.deepEqual(removedMentions("agents\\claude\\launch.ps1 -AgentId <id>"), [], "общий лаунчер не считается удалённым");
});

// --- реестр и окружение --------------------------------------------------------------

function documentedFields(docText) {
  return sorted(tableRows(section(docText, "Схема `config.json`")).map((r) => firstCode(r[0])).filter(Boolean));
}

function registryFields() {
  const sample = normalizeConfig({
    projects: [{ id: "p", workDir: "C:\\p" }],
    agents: [{ id: "a", project: "p" }, { id: "b", project: "p", engine: "codex" }],
  });
  const fields = Object.keys(sample).filter((k) => k !== "projects" && k !== "agents");
  for (const k of Object.keys(sample.projects[0])) fields.push(`projects[].${k}`);
  for (const a of sample.agents) for (const k of Object.keys(a)) fields.push(`agents[].${k}`);
  // Что читает PowerShell-сторона (Read-AgentConsoleConfig) сверх нормализации ядра.
  const ps = read("panel/agent-config.ps1");
  const body = ps.slice(ps.indexOf("function Read-AgentConsoleConfig"), ps.indexOf("function Test-AgentId"));
  for (const m of body.matchAll(/\$p\.([a-zA-Z]+)/g)) fields.push(`projects[].${m[1]}`);
  for (const m of body.matchAll(/\$a\.([a-zA-Z]+)/g)) fields.push(`agents[].${m[1]}`);
  for (const m of body.matchAll(/\$raw\.([a-zA-Z]+)/g)) if (m[1] !== "projects" && m[1] !== "agents") fields.push(m[1]);
  return sorted(fields);
}

test("поля реестра в КОНФИГУРАЦИЯ.md — ровно те, что знают ядро и PowerShell", () => {
  const fields = registryFields();
  assert.ok(fields.includes("projects[].dataDir") && fields.includes("agents[].allowNoIsolation"), "вывод полей не сломан");
  const doc = read("docs/КОНФИГУРАЦИЯ.md");
  assert.deepEqual(documentedFields(doc), fields);
  // Негатив-контроль: строка, пропавшая из документа, видна.
  const withoutDataDir = doc.split(/\r?\n/).filter((l) => !l.startsWith("| `projects[].dataDir`")).join("\n");
  assert.notDeepEqual(documentedFields(withoutDataDir), fields);
});

const envNamesIn = (text) => [...text.matchAll(/\bAGENT_CONSOLE_[A-Z_]+\b/g)].map((m) => m[0]);
export function codeEnvNames(files) { return sorted(files.flatMap((f) => envNamesIn(read(f)))); }

test("переменные AGENT_CONSOLE_* в коде = таблица переменных в КОНФИГУРАЦИЯ.md", () => {
  const code = trackedFiles().filter((f) => /\.(mjs|js|ps1|cmd)$/.test(f) && !f.startsWith("tests/"));
  const names = codeEnvNames(code);
  const documented = sorted(tableRows(section(read("docs/КОНФИГУРАЦИЯ.md"), "Переменные окружения")).map((r) => firstCode(r[0])));
  assert.deepEqual(documented, names);
  assert.ok(names.includes("AGENT_CONSOLE_HOME") && names.length > 5, "вывод из кода не сломан");
  assert.notDeepEqual(sorted([...names, ...envNamesIn("process.env.AGENT_CONSOLE_NEW_KNOB")]), documented, "негатив-контроль");
});

test("список тестов в РАЗРАБОТКА.md = файлы тестов в tests/", () => {
  const onDisk = sorted(readdirSync(join(root, "tests")).filter((f) => /^(test-.*\.mjs|Test-.*\.ps1)$/.test(f)).map((f) => `tests/${f}`));
  const doc = read("docs/РАЗРАБОТКА.md");
  const documented = sorted(tableRows(section(doc, "Что проверяет каждый набор")).map((r) => firstCode(r[0])).filter((c) => c.startsWith("tests/")));
  assert.deepEqual(documented, onDisk);
  assert.ok(onDisk.includes("tests/test-docs.mjs") && onDisk.includes("tests/Test-AgentConfig.ps1"), "вывод с диска не сломан");
});

/** Пути tests/… в тексте: `tests/x.mjs`, `tests/Test-X.ps1`, шаблон `tests/test-x-*.mjs`. */
export function testPathsIn(text) {
  return [...new Set([...text.matchAll(/tests\/[A-Za-z0-9_.*\/-]+\.(?:mjs|ps1|json)/g)].map((m) => m[0]))];
}
const testPathExists = (path) => {
  if (!path.includes("*")) return existsSync(join(root, path));
  const dir = path.slice(0, path.lastIndexOf("/"));
  const re = new RegExp(`^${path.slice(dir.length + 1).replace(/[.]/g, "\\.").replace(/\*/g, ".*")}$`);
  return existsSync(join(root, dir)) && readdirSync(join(root, dir)).some((f) => re.test(f));
};

test("каждый тест, названный в ЭТАЛОН-КОДА.md, существует", () => {
  const named = testPathsIn(read("docs/ЭТАЛОН-КОДА.md"));
  assert.ok(named.includes("tests/test-docs.mjs") && named.length > 10, "разбор не сломан");
  assert.deepEqual(named.filter((p) => !testPathExists(p)), [], "правило держит несуществующий тест");
  assert.deepEqual(testPathsIn("держат `tests/test-docs.mjs` и tests/test-gone.mjs").filter((p) => !testPathExists(p)), ["tests/test-gone.mjs"], "негатив-контроль");
  assert.ok(testPathExists("tests/test-platform-*.mjs") && !testPathExists("tests/test-nothing-*.mjs"), "шаблон");
});

// --- памятка агенту ----------------------------------------------------------------

test("памятка агенту: подстановки шаблона = подстановки Get-AgentGuide, блоки — только claude/codex", () => {
  const template = read("console-core/agent-guide.md");
  const ps = read("panel/agent-config.ps1");
  const body = ps.slice(ps.indexOf("function Get-AgentGuide"), ps.indexOf("# --- ", ps.indexOf("function Get-AgentGuide")));
  const inTemplate = sorted([...template.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((m) => m[1]));
  const inRenderer = sorted([...body.matchAll(/'\{\{([A-Z_]+)\}\}'/g)].map((m) => m[1]));
  assert.deepEqual(inTemplate, inRenderer);
  const opens = [...template.matchAll(/\{\{#([a-z]+)\}\}/g)].map((m) => m[1]);
  const closes = [...template.matchAll(/\{\{\/([a-z]+)\}\}/g)].map((m) => m[1]);
  assert.deepEqual(opens, closes, "каждый блок закрыт тем же движком");
  assert.deepEqual(sorted(opens), ["claude", "codex"]);
  // Негатив-контроль: подстановка, которую функция не знает, видна.
  assert.notDeepEqual(sorted([...inTemplate, "OWNER_NAME"]), inRenderer);
});

test("памятку получают все лаунчеры агентов, каждый — для своего движка", () => {
  const expected = {
    "agents/claude/launch.ps1": "claude",
    "agents/codex/launch.ps1": "codex",
    "agents/codex/launch-telegram-agent.ps1": "codex",
  };
  for (const [file, engine] of Object.entries(expected)) {
    const text = read(file);
    const calls = [...text.matchAll(/Get-AgentGuide -Engine (\w+)/g)].map((m) => m[1]);
    assert.deepEqual(calls, [engine], file);
  }
  // Codex — именно в переменной моста, Claude — именно в системном промпте.
  assert.match(read("agents/codex/launch.ps1"), /AGENT_CONSOLE_EXTRA_INSTRUCTIONS = \(Get-AgentGuide -Engine codex/);
  assert.match(read("agents/codex/launch-telegram-agent.ps1"), /AGENT_CONSOLE_EXTRA_INSTRUCTIONS = Get-AgentGuide -Engine codex/);
  assert.match(read("agents/claude/launch.ps1"), /\$appendSystemPrompt = Get-AgentGuide -Engine claude/);
  assert.match(bridgeSource, /process\.env\.AGENT_CONSOLE_EXTRA_INSTRUCTIONS/);
});
