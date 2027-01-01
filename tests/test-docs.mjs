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
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { normalizeConfig } from "../console-core/config.mjs";
import { diagrams } from "../tools/readme-diagrams.mjs";
import { bridgeSource } from "./helpers/bridge-source.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8").replace(/^\uFEFF/, "");
const AGENT_STATES = JSON.parse(read("console-core/agent-states.json")).states;
const PANEL_ACTIONS = JSON.parse(read("console-core/panel-actions.json")).actions;

const DOCS_DIR = "docs";
const docFiles = () => readdirSync(join(root, DOCS_DIR), { recursive: true }).map((f) => `${DOCS_DIR}/${f.replaceAll("\\", "/")}`).filter((f) => f.endsWith(".md")).sort();
/** Всё, что читает человек или агент как документацию. */
const READMES = ["README.md", "README.ru.md"];
const allDocs = () => [...READMES, "CONTRIBUTING.md", "SECURITY.md", ...docFiles(), "console-core/agent-guide.md"];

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

/** Картинки документа — markdown и HTML (<img>, <source> в <picture>): [{ src, alt }]; у <source> alt нет. */
export function imagesOf(source) {
  const text = source.replace(/`[^`\n]*`/g, ""); // `<img>` в коде — не картинка
  const markdown = [...text.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g)].map((m) => ({ src: m[2], alt: m[1] }));
  const html = [...text.matchAll(/<(img|source)\b[^>]*>/g)].map(([tag, name]) => ({
    src: /\bsrc(?:set)?="([^"]+)"/.exec(tag)?.[1] ?? "", alt: name === "source" ? null : /\balt="([^"]*)"/.exec(tag)?.[1] ?? "",
  }));
  return [...markdown, ...html];
}

/** Картинка без файла или без описания словами. Внешние адреса (значки shields.io) — не файлы. */
export function imageProblems(file, text, exists = existsSync) {
  return imagesOf(text).flatMap(({ src, alt }) => [
    ...(alt === "" ? [`${file}: нет описания (alt) у ${src}`] : []),
    ...(/^https:\/\//.test(src) || exists(resolve(root, dirname(file), decodeURI(src))) ? [] : [`${file}: нет картинки ${src}`]),
  ]);
}

test("каждый документ docs/ есть в указателе на обоих языках, ни одна ссылка и картинка не битая", () => {
  const docs = docFiles();
  assert.ok(docs.includes("docs/ЧАТЫ.md") && docs.includes("docs/en/how-it-works.md"), "обход не сломан");
  for (const [index, skip] of [["docs/README.md", /^docs\/en\//], ["docs/en/README.md", /^docs\/(README|КАК-ЭТО-РАБОТАЕТ)\.md$/]]) {
    const linked = new Set([...read(index).matchAll(/\]\(([^)#\s]+\.md)/g)].map((m) => relative(root, resolve(root, dirname(index), decodeURI(m[1]))).replaceAll("\\", "/")));
    assert.deepEqual(docs.filter((f) => f !== index && !skip.test(f) && !linked.has(f)), [], `документ без ссылки из ${index}`);
  }
  for (const [name, index] of [["README.md", "docs/en/README.md"], ["README.ru.md", "docs/README.md"]]) {
    const readme = read(name);
    assert.ok(readme.slice(0, 400).includes(`](${READMES.find((n) => n !== name)})`), `${name}: в начале — переход на другой язык`);
    assert.ok(readme.includes(`](${index})`), `${name}: ссылка на указатель`);
    assert.ok(imagesOf(readme).some(({ src }) => src.startsWith("docs/images/panel-")), `${name}: есть снимок панели`);
  }
  assert.deepEqual(allDocs().flatMap((f) => [...linkProblems(f, read(f)), ...imageProblems(f, read(f))]), []);
  assert.ok(linkProblems("README.md", "[x](docs/НЕТ.md)").length === 1, "негатив-контроль: битая ссылка видна");
  assert.deepEqual(imageProblems("README.md", '![](docs/images/panel-en.png) <source srcset="docs/images/no.svg"> <img src="docs/images/no.png" alt="x">'),
    ["README.md: нет описания (alt) у docs/images/panel-en.png", "README.md: нет картинки docs/images/no.svg", "README.md: нет картинки docs/images/no.png"], "негатив-контроль");
});

test("картинки docs/images: лишних нет, схемы — те, что рисует tools/readme-diagrams.mjs", () => {
  const used = new Set(allDocs().flatMap((f) => imagesOf(read(f)).map(({ src }) => src.split("images/")[1])));
  for (const [, name] of read("site/index.html").matchAll(/images\/([\w.-]+)/g)) used.add(name);
  used.add("social-preview.png"); // загружают в настройки репозитория: docs/РАЗРАБОТКА.md, «Документация»
  const files = readdirSync(join(root, "docs", "images"));
  assert.deepEqual(files.filter((f) => !used.has(f)), [], "картинку никто не показывает");
  const drawn = diagrams();
  assert.deepEqual(files.filter((f) => f.endsWith(".svg")).sort(), Object.keys(drawn).sort());
  for (const [name, text] of Object.entries(drawn)) {
    assert.equal(read(`docs/images/${name}`).replaceAll("\r\n", "\n"), text, `${name}: перерисуйте — node tools/readme-diagrams.mjs`);
  }
});

/** Строение документа, общее для двух языков: уровни заголовков, картинки, таблицы, шаги, вставки кода. */
export function outline(text) {
  const plain = text.replace(/^ *```[\s\S]*?^ *```/gm, (block) => `\`\`\`${/```(\w*)/.exec(block)[1]}`);
  return plain.split(/\r?\n/).flatMap((line) => {
    const heading = /^(#+) /.exec(line);
    if (heading) return [heading[1]];
    if (/^\s*\|/.test(line)) return [`строка таблицы, колонок ${line.replaceAll("\\|", "").split("|").length - 2}`];
    if (/^\s*\d+\. /.test(line)) return ["шаг"];
    if (/^\s*- /.test(line)) return ["пункт"];
    if (/^```/.test(line.trim())) return [line.trim()];
    return imagesOf(line).map(({ src }) => `картинка ${src.replace(/^.*images\//, "").replace(/-(en|ru)(?=[-.])/, "")}`);
  });
}

test("русский и английский документ пары — одного строения: разделы, картинки, таблицы, шаги", () => {
  for (const [en, ru] of [["README.md", "README.ru.md"], ["docs/en/README.md", "docs/README.md"], ["docs/en/how-it-works.md", "docs/КАК-ЭТО-РАБОТАЕТ.md"]]) {
    assert.ok(outline(read(en)).length > 15, `${en}: разбор не сломан`);
    assert.deepEqual(outline(read(ru)), outline(read(en)), `${ru} разошёлся с ${en}`);
    for (const [file, other] of [[en, "ru"], [ru, "en"]]) {
      assert.deepEqual(imagesOf(read(file)).filter(({ src }) => src.includes(`-${other}.`) || src.includes(`-${other}-`)).map(({ src }) => `${file}: ${src}`), [], "картинка другого языка");
    }
  }
  // Для двух языков в одном файле — те же половины.
  for (const file of ["CONTRIBUTING.md", "SECURITY.md"]) {
    const [first, second] = read(file).split(/^(?=# )/m);
    assert.ok(first && second, `${file}: английская и русская части`);
    assert.deepEqual(outline(second), outline(first), file);
  }
  assert.notDeepEqual(outline("## A\n\n- x\n"), outline("## A\n\n- x\n\n## B\n"), "негатив-контроль");
});

/** Подробный документ начинается с ответа «для кого» и ссылок на соседние; у длинного — содержание. */
export function introProblems(file, text, { contents = false } = {}) {
  const lines = text.split(/\r?\n/);
  const problems = [];
  if (!/^# /.test(lines[0])) problems.push(`${file}: первая строка — название`);
  if (!/^> Для /.test(lines[2] ?? "")) problems.push(`${file}: нет «Для кого» под названием`);
  if (!/^> Рядом: .*\]\(README\.md\)$/.test(lines[4] ?? "")) problems.push(`${file}: нет ссылок на соседние документы`);
  if (contents) {
    const sections = text.replace(/^```[\s\S]*?^```/gm, "").split(/\r?\n/).filter((l) => l.startsWith("## ")).map((l) => l.slice(3));
    const listed = section(text, "Содержание").split(/\r?\n/).filter((l) => l.startsWith("- ")).map((l) => /^- \[(.+)\]\(#[^)]+\)$/.exec(l)?.[1]);
    if (sections.slice(1).join("\n") !== listed.join("\n")) problems.push(`${file}: «Содержание» не совпадает с разделами`);
  }
  return problems;
}

test("каждый подробный документ говорит, для кого он, и ведёт к соседним; у длинных — содержание", () => {
  const detailed = docFiles().filter((f) => !/README\.md$|how-it-works|КАК-ЭТО-РАБОТАЕТ/.test(f));
  const long = ["docs/ЧАТЫ.md", "docs/АРХИТЕКТУРА.md", "docs/БЕЗОПАСНОСТЬ.md"];
  assert.deepEqual(detailed.flatMap((f) => introProblems(f, read(f), { contents: long.includes(f) })), []);
  assert.equal(introProblems("x.md", "# X\n\nтекст").length, 2, "негатив-контроль");
  assert.equal(introProblems("x.md", "# X\n\n> Для всех\n>\n> Рядом: [всё](README.md)\n\n## Содержание\n\n- [A](#a)\n\n## A\n\n## B\n", { contents: true }).length, 1, "негатив-контроль");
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

// --- имена файлов и разделов ---------------------------------------------------------------

/** Файлы, которые документы называют, а в репозитории их нет и быть не должно. */
const FOREIGN_FILES = new Map(Object.entries({
  "server.ts": "Telegram-плагин Claude",
  "prompt.md": "роль агента, в каталоге данных",
  "agents/main-seo/prompt.md": "роль агента в примере реестра",
  "agents/main-artist/prompt.md": "роль агента в примере реестра",
  "menu.md": "файл проекта в примере ленты",
  "CLAUDE.md": "файл проекта владельца",
  "memory/MEMORY.md": "память Claude Code",
  "liver-setup/install/install.mjs": "папка, в которую склонировали репозиторий",
  ".liver-update/resume.mjs": "запуск восстановления: его пишет само обновление в папку программы",
  ".liver-update/resume.sh": "то же для Linux и macOS",
  ".liver-update/resume.mjs.cmd": "то же для входа в Windows, когда отдельного Node нет",
}));
const FILE_NAME_RE = /(?<![\p{L}\p{N}_<>$%{}.~/\\:*@-])(?:\.{1,2}[\\/])*((?:[\w.*-]+[\\/])*[\w*-][\w.*-]*\.(?:mjs|cjs|js|ts|rs|ps1|psm1|py|cs|sh|cmd|bat|iss|ya?ml|html|css|md|json))(?![\p{L}\p{N}_*<\\/-]|\.\w)/gu;
/** Расширения, с которыми живут и файлы данных: такое имя сверяется, только если путь — от каталога репозитория. */
const DATA_FILE = /\.json$/;

/** Имена файлов кода и документов в тексте, через «/», без повторов. */
export function fileNamesIn(text, topDirs) {
  return [...new Set([...text.matchAll(FILE_NAME_RE)].map((m) => m[1].replaceAll("\\", "/"))
    .filter((name) => !name.includes("Node.js") && (!DATA_FILE.test(name) || topDirs.has(name.split("/")[0]))))];
}
/** Есть ли в files файл с таким именем или концом пути; «*» — любая часть имени. */
function fileNamed(name, files) {
  if (!name.includes("*")) return files.some((f) => f === name || f.endsWith(`/${name}`));
  const re = new RegExp(`(?:^|/)${name.replace(/[.]/g, "\\.").replace(/\*/g, "[^/]*")}$`);
  return files.some((f) => re.test(f));
}

test("каждый файл, названный в документах и README, есть в репозитории; чужие — списком с причиной", () => {
  const files = trackedFiles();
  const topDirs = new Set(files.filter((f) => f.includes("/")).map((f) => f.split("/")[0]));
  const missing = (text) => fileNamesIn(text, topDirs).filter((name) => !fileNamed(name, files));
  const found = allDocs().flatMap((doc) => missing(read(doc)).map((name) => ({ doc, name })));
  assert.deepEqual(found.filter(({ name }) => !FOREIGN_FILES.has(name)).map(({ doc, name }) => `${doc}: ${name}`), []);
  const named = new Set(found.map(({ name }) => name));
  assert.deepEqual([...FOREIGN_FILES.keys()].filter((name) => !named.has(name)), [], "исключение больше не нужно — убрать строку");
  // Негатив-контроль.
  assert.deepEqual(missing("есть `console-core/ids.mjs`, `panel\\launch-all.ps1`, `ids.mjs` и tests/test-platform-*.mjs; нет `tests/test-gone.mjs`, `gone.ps1`, `docs/x-*.md` и `console-core/gone.json`"),
    ["tests/test-gone.mjs", "gone.ps1", "docs/x-*.md", "console-core/gone.json"]);
  assert.deepEqual(missing("данные `state.json`, `agents/<id>/launch.ps1`, Node.js"), [], "данные, подстановки и названия — не файлы репозитория");
});

const plainText = (markdown) => markdown.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "").trim();
const headingsOf = (text) => text.split(/\r?\n/).map((l) => /^#+ (.+)$/.exec(l)?.[1]).filter(Boolean).map(plainText);
/** Якорь заголовка, как его строит GitHub. */
const anchorOf = (heading) => heading.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

/**
 * Чем можно сослаться на место документа: заголовок (без номера; можно без хвоста в скобках и без
 * части после двоеточия) или жирное начало абзаца, пункта, строки таблицы.
 */
export function sectionNames(text) {
  const names = new Set();
  for (const heading of headingsOf(text)) {
    const name = heading.replace(/^\d+\. /, "");
    for (const form of [name, name.replace(/ \([^()]*\)$/, ""), name.split(": ")[0]]) names.add(form);
  }
  for (const line of text.split(/\r?\n/)) {
    const lead = /^\s*(?:- |\d+\. |\| )?\*\*(.+?)\*\*/.exec(line)?.[1];
    if (lead) names.add(plainText(lead).replace(/[.:,]$/, ""));
  }
  return names;
}

const QUOTED = "«(?:[^«»]|«[^«»]*»)+»";
const SECTIONS_AFTER = `((?:,? (?:раздел[а-я]* )?(?:и )?${QUOTED})+)`;
const DOC_LINK_SECTION = new RegExp(`\\]\\(((?:docs/)?[^)#\\s/]+\\.md)\\)${SECTIONS_AFTER}`, "gu");
const CODE_DOC_SECTION = new RegExp(`(docs[\\\\/][^\\s"'\`)\\],;:«»]+?\\.md)${SECTIONS_AFTER}`, "gu");
const namesCache = new Map();
function namesOf(doc) {
  if (!namesCache.has(doc)) namesCache.set(doc, sectionNames(read(doc)));
  return namesCache.get(doc);
}

/** Ссылки «документ, «раздел»» на раздел, которого в документе нет. */
export function sectionProblems(file, text, { link = false } = {}) {
  const flat = text.replace(/\r?\n[ \t]*\r?\n/g, " ¶ ") // новый абзац — уже не про ссылку
    .replace(/\s*\r?\n\s*(?:(?:\/\/|\*|#)\s*)?/g, " ");
  const problems = [];
  for (const [, target, sections] of flat.matchAll(link ? DOC_LINK_SECTION : CODE_DOC_SECTION)) {
    const path = target.replaceAll("\\", "/");
    const doc = link && file.startsWith("docs/") ? `docs/${path}` : path;
    if (!existsSync(join(root, doc))) continue; // битую ссылку называет своя проверка
    for (const quoted of sections.match(new RegExp(QUOTED, "gu"))) {
      if (!namesOf(doc).has(plainText(quoted.slice(1, -1)))) problems.push(`${file}: в ${doc} нет раздела ${quoted}`);
    }
  }
  return problems;
}

/** Якоря ссылок (`X.md#раздел`, `#раздел`), которых в документе нет. */
export function anchorProblems(file, text) {
  return [...text.matchAll(/\]\(([^)\s#]*)#([^)\s]+)\)/g)].flatMap(([, target, anchor]) => {
    if (/^[a-z]+:/i.test(target)) return [];
    const doc = target ? resolve(root, dirname(file), decodeURI(target)) : join(root, file);
    if (!existsSync(doc) || !doc.endsWith(".md")) return [];
    const anchors = headingsOf(target ? readFileSync(doc, "utf8") : text).map(anchorOf);
    return anchors.includes(decodeURI(anchor)) ? [] : [`${file}: нет заголовка ${target}#${anchor}`];
  });
}

test("каждая ссылка на раздел документа — из документов и из кода — ведёт на существующий", () => {
  const docs = allDocs();
  assert.deepEqual(docs.flatMap((f) => [...sectionProblems(f, read(f), { link: true }), ...anchorProblems(f, read(f))]), []);
  const code = trackedFiles().filter((f) => /\.(mjs|js|cjs|ps1|cmd|sh|py|cs|yml)$/.test(f) && f !== "tests/test-docs.mjs");
  assert.deepEqual(code.flatMap((f) => sectionProblems(f, read(f))), []);
  // Негатив-контроль.
  const own = "docs/ЭТАЛОН-КОДА.md";
  assert.deepEqual(sectionProblems(own, "[x](ЧАТЫ.md), «Таймеры» и «Нет\nтакого»", { link: true }), [`${own}: в docs/ЧАТЫ.md нет раздела «Нет такого»`]);
  assert.equal(sectionProblems("x.mjs", "// см. docs/ЧАТЫ.md, «Нет\n// такого раздела»").length, 1);
  assert.deepEqual(sectionProblems(own, "[x](ЧАТЫ.md)\n\n«Кавычки в новом абзаце»", { link: true }), []);
  assert.deepEqual(anchorProblems(own, "# Раз, два\n[a](#раз-два) [b](#три) [c](ЧАТЫ.md#нет)"), [`${own}: нет заголовка #три`, `${own}: нет заголовка ЧАТЫ.md#нет`]);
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
