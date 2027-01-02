// Правила эталона кода (docs/ЭТАЛОН-КОДА.md), которые проверяются по исходникам:
//   1. направления зависимостей между слоями — по импортам всех файлов JS;
//   2. кодировки: PowerShell с не-ASCII — UTF-8 с BOM, файлы для Node — без BOM;
//   3. наборы PowerShell убирают временные папки через Remove-TestTempDir, а не молча; ненайденная
//      команда роняет набор, функции супервизора берутся все сразу, а не поимённо;
//   4–10. сканеры исходников: решения по системе — через console-core/platform/; PowerShell
//      из Node — полным путём и с windowsPowerShellEnv(); один адрес Bot API; readJson и
//      pidAlive — в одном месте; пустой catch — с причиной; решения — по коду состояния;
//   11–13. размер файла кода; экспорты без потребителей и лишние экспорты; даты в комментариях.
//
// Отступления, которые ещё не исправлены, записаны здесь же списком исключений, у каждого —
// причина. Список только сокращается: запись, которая больше ничего не находит, — ошибка.
// Где отступлений много, список — храповик: число находок на файл; выросло — ошибка,
// уменьшилось — число поправить.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { codeOnly } from "./helpers/js-source.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Каталоги не из репозитория: библиотеки, установленные копии программ, сборки.
const SKIP = new Set(["node_modules", "runtime", "dist", "target"]);

/** Файлы репозитория (относительные пути через «/»), отобранные по имени. */
function repoFiles(pick, dir = "") {
  const out = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (SKIP.has(entry.name) || entry.name.startsWith(".")) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...repoFiles(pick, rel));
    else if (pick(rel)) out.push(rel);
  }
  return out;
}

// --- 1. слои ---------------------------------------------------------------------------

/**
 * Слой файла — по точному пути, первое совпадение. Порядок важен: службы лежат внутри
 * console-core/, но ядром не являются.
 */
const LAYERS = [
  ["службы", (f) => f.startsWith("console-core/service/")
    || /^console-core\/launch-[^/]+\.mjs$/.test(f) && f !== "console-core/launch-plan.mjs"
    || f === "console-core/launcher.mjs" || f === "console-core/claude-shim.mjs"
    || /^console-core\/model-server\/(daemon(-[^/]+)?|engine|guard)\.mjs$/.test(f)
    || /^(panel|agents)\//.test(f)],
  ["ядро", (f) => f.startsWith("console-core/")],
  ["мосты", (f) => /^(claude-router|codex-bridge|secretary-bridge)\//.test(f)],
  ["страница", (f) => f.startsWith("web-panel/public/")],
  ["веб-сервер", (f) => f.startsWith("web-panel/")],
  ["оболочка", (f) => /^(desktop|shell)\//.test(f)],
  ["консоли", (f) => f.startsWith("console-host/")],
  ["установщики", (f) => /^(install|tools)\//.test(f)],
];
export function layerOf(file) {
  return LAYERS.find(([, match]) => match(file))?.[0] ?? null;
}

// Разрешено кроме «любой слой → ядро» и «внутри своего слоя».
const ALLOWED = new Set([
  "службы→мосты",       // лаунчер загружает мост своего движка в свой процесс
  "веб-сервер→консоли", // сервер — клиент держателя консолей
]);

/** Нарушение направления зависимостей или null. */
export function edgeProblem(from, to) {
  const a = layerOf(from);
  const b = layerOf(to);
  if (!a || !b) return null;
  if (b === "ядро" && a !== "ядро") return null;
  if (a === b) {
    // Мосты одного уровня не берут код друг у друга: общее — в ядро.
    if (a === "мосты" && from.split("/")[0] !== to.split("/")[0]) return `мост ${from.split("/")[0]} импортирует мост ${to.split("/")[0]}`;
    return null;
  }
  if (ALLOWED.has(`${a}→${b}`)) return null;
  return `${a} импортирует ${b}`;
}

const IMPORT_RE = /(?:^|[\s;(}])(?:import|export)\s[^'"`;]*?from\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|^\s*import\s*["']([^"']+)["']|\brequire\(\s*["']([^"']+)["']\s*\)/gm;
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** Относительные импорты файла → пути целей, которые есть в репозитории. */
export function importsOf(file, src) {
  const out = [];
  for (const m of stripComments(src).matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (!spec.startsWith(".")) continue;
    const target = posix.normalize(posix.join(posix.dirname(file), spec));
    if (existsSync(join(root, target))) out.push(target);
  }
  return out;
}

// Отступления от направлений: каждое — общий код, который лежит не в своём слое. Чинится
// переносом модуля в ядро (или в свой слой), после чего запись отсюда удаляется.
const LAYER_EXCEPTIONS = [
  { from: "console-core/update.mjs", to: "install/install-desktop.mjs", why: "поиск и закрытие программы Liver лежат в установщике; их место — ядро" },
  { from: "claude-router/router.mjs", to: "codex-bridge/bridge-log.mjs", why: "журнал моста — общий код в мосте Codex; его место — ядро" },
  { from: "claude-router/router.mjs", to: "codex-bridge/bridge-instance-lease.mjs", why: "замок экземпляра моста — общий код в мосте Codex; его место — ядро" },
  { from: "claude-router/router-queue.mjs", to: "codex-bridge/voice-transcriber.mjs", why: "распознавание голоса — общий код в мосте Codex; его место — ядро" },
  { from: "codex-bridge/chat-sessions.mjs", to: "claude-router/chat-profiles.mjs", why: "профили чатов — общий код Telegram в роутере Claude; его место — ядро" },
  { from: "codex-bridge/bridge.mjs", to: "claude-router/loop-guard.mjs", why: "защита от петель ботов — общий код Telegram в роутере Claude; его место — ядро" },
  { from: "codex-bridge/bridge.mjs", to: "claude-router/owner-history.mjs", why: "история владельца — общий код Telegram в роутере Claude; его место — ядро" },
  { from: "codex-bridge/panel-tool-calls.mjs", to: "claude-router/owner-history.mjs", why: "история владельца — общий код Telegram в роутере Claude; его место — ядро" },
  { from: "codex-bridge/panel-tool-calls.mjs", to: "claude-router/pdf-render.mjs", why: "печать PDF — общий код в роутере Claude; его место — ядро" },
  { from: "codex-bridge/telegram-outbound.mjs", to: "claude-router/video-meta.mjs", why: "замер видео — общий код в роутере Claude; его место — ядро" },
  { from: "codex-bridge/computer-tools.mjs", to: "claude-router/computer.mjs", why: "управление компьютером — общий код в роутере Claude; его место — ядро" },
  { from: "install/move-app-to-liver.mjs", to: "web-panel/open-panel.mjs", why: "запуск панели после переноса — код веб-сервера; общее — в ядро" },
  { from: "install/move-to-liver.mjs", to: "web-panel/settings.mjs", why: "настройки панели лежат у веб-сервера; их место — ядро" },
  { from: "web-panel/open-panel.mjs", to: "install/install-desktop.mjs", why: "поиск программы Liver лежит в установщике; его место — ядро" },
  { from: "web-panel/open-panel.mjs", to: "install/move-to-projects.mjs", why: "раскладка по проектам лежит в установщике; её место — ядро" },
  { from: "web-panel/server-disk.mjs", to: "install/move-to-projects.mjs", why: "раскладка по проектам лежит в установщике; её место — ядро" },
  { from: "web-panel/server-lifecycle.mjs", to: "install/install-desktop.mjs", why: "поиск программы Liver лежит в установщике; его место — ядро" },
];

test("слои: каждый файл кода — в одном слое, ядро и службы различаются по пути", () => {
  assert.equal(layerOf("console-core/paths.mjs"), "ядро");
  assert.equal(layerOf("console-core/platform/programs.mjs"), "ядро");
  assert.equal(layerOf("console-core/launch-plan.mjs"), "ядро", "план запуска — расчёт, не лаунчер");
  assert.equal(layerOf("console-core/model-server/index.mjs"), "ядро", "клиент сервера моделей — ядро");
  for (const f of ["console-core/service/service.mjs", "console-core/launch-codex.mjs", "console-core/launcher.mjs", "console-core/model-server/daemon.mjs", "console-core/model-server/daemon-spend.mjs"]) assert.equal(layerOf(f), "службы", f);
  assert.equal(layerOf("web-panel/server.mjs"), "веб-сервер");
  assert.equal(layerOf("web-panel/public/app.js"), "страница");
  const files = repoFiles((f) => /\.(mjs|js|cjs)$/.test(f) && !f.startsWith("tests/"));
  assert.deepEqual(files.filter((f) => !layerOf(f)), [], "файл вне слоёв — допишите его каталог в LAYERS и в docs/ЭТАЛОН-КОДА.md");
});

test("зависимости между слоями — только разрешённые; отступления — списком с причиной", () => {
  const files = repoFiles((f) => /\.(mjs|js|cjs)$/.test(f) && !f.startsWith("tests/"));
  assert.ok(files.includes("console-core/paths.mjs") && files.includes("web-panel/server.mjs"), "обход не сломан");
  const used = new Set();
  const stray = [];
  let edges = 0;
  for (const file of files) {
    for (const target of importsOf(file, readFileSync(join(root, file), "utf8"))) {
      edges++;
      const problem = edgeProblem(file, target);
      if (!problem) continue;
      const hit = LAYER_EXCEPTIONS.findIndex((e) => e.from === file && e.to === target);
      if (hit < 0) stray.push(`${file} → ${target}: ${problem}`);
      else used.add(hit);
    }
  }
  assert.ok(edges > 300, "импорты находятся");
  assert.deepEqual(stray, [], "общее — в ядро (docs/ЭТАЛОН-КОДА.md, «Разрешённые направления зависимостей»)");
  assert.deepEqual(LAYER_EXCEPTIONS.filter((_, i) => !used.has(i)).map((e) => `${e.from} → ${e.to}`), [], "исключение больше не нужно — убрать его");
  for (const e of LAYER_EXCEPTIONS) assert.ok(e.why && edgeProblem(e.from, e.to), `${e.from} → ${e.to}: исключение — только для нарушения и с причиной`);
});

test("зависимости: негатив-контроль проверки", () => {
  assert.match(edgeProblem("console-core/paths.mjs", "web-panel/server.mjs"), /ядро импортирует веб-сервер/);
  assert.match(edgeProblem("console-core/paths.mjs", "console-core/service/service.mjs"), /ядро импортирует службы/);
  assert.match(edgeProblem("codex-bridge/bridge.mjs", "claude-router/router.mjs"), /мост codex-bridge импортирует мост claude-router/);
  assert.match(edgeProblem("web-panel/server.mjs", "codex-bridge/bridge.mjs"), /веб-сервер импортирует мосты/);
  assert.equal(edgeProblem("web-panel/server.mjs", "console-core/paths.mjs"), null);
  assert.equal(edgeProblem("console-core/launch-codex.mjs", "codex-bridge/bridge.mjs"), null, "лаунчер грузит свой мост");
  assert.equal(edgeProblem("codex-bridge/bridge.mjs", "codex-bridge/bridge-log.mjs"), null);
  // Импорт находится в любой форме, комментарий — нет.
  const src = [
    'import { a } from "../console-core/paths.mjs";',
    "import {\n  b,\n} from '../console-core/fsutil.mjs';",
    'export * from "../console-core/ids.mjs";',
    'const m = await import("../console-core/config.mjs");',
    '// import { x } from "../console-core/i18n.mjs";',
  ].join("\n");
  assert.deepEqual(importsOf("web-panel/x.mjs", src), ["console-core/paths.mjs", "console-core/fsutil.mjs", "console-core/ids.mjs", "console-core/config.mjs"]);
});

// --- 2. кодировки ----------------------------------------------------------------------

const BOM = [0xef, 0xbb, 0xbf];
const hasBom = (buf) => BOM.every((b, i) => buf[i] === b);
const nonAscii = (buf) => buf.some((b) => b > 0x7f);

// Файлы, где BOM нужен намеренно.
const BOM_EXCEPTIONS = [
  { file: "tests/fixtures/durable-schedule-powershell.json", why: "проверяет чтение JSON, который записал Windows PowerShell 5.1 (с BOM)" },
];

test("PowerShell с не-ASCII — UTF-8 с BOM: иначе Windows PowerShell 5.1 читает файл в ANSI", () => {
  const files = repoFiles((f) => /\.(ps1|psm1|psd1)$/i.test(f));
  assert.ok(files.includes("panel/launch-all.ps1"), "обход не сломан");
  const bad = files.filter((f) => { const buf = readFileSync(join(root, f)); return nonAscii(buf) && !hasBom(buf); });
  assert.deepEqual(bad, []);
  assert.ok(nonAscii(Buffer.from("Привет")) && !hasBom(Buffer.from("Привет")), "негатив-контроль");
});

test("файлы для Node и оболочки — без BOM (кроме намеренных)", () => {
  const files = repoFiles((f) => /\.(mjs|js|cjs|json|sh)$/.test(f));
  assert.ok(files.includes("console-core/engines.json"), "обход не сломан");
  const withBom = files.filter((f) => hasBom(readFileSync(join(root, f))));
  assert.deepEqual(withBom.filter((f) => !BOM_EXCEPTIONS.some((e) => e.file === f)), []);
  assert.deepEqual(BOM_EXCEPTIONS.filter((e) => !withBom.includes(e.file)).map((e) => e.file), [], "исключение больше не нужно — убрать его");
  assert.ok(hasBom(Buffer.from("\uFEFF{}")), "негатив-контроль");
});

// --- 3. уборка за собой в наборах PowerShell --------------------------------------------

// Молчаливое `Remove-Item -Recurse … -ErrorAction SilentlyContinue` оставляло папки в %TEMP%:
// PowerShell не удаляет папку, в которой стоит его текущее место (лаунчер в -DryRun переходит
// в рабочую папку агента), и молчит. Папки убирает Remove-TestTempDir
// (tests/helpers/TestTemp.ps1): уходит из папки, повторяет и считает неудачу провалом.
const SILENT = String.raw`(?:SilentlyContinue|-(?:ErrorAction|ea)\s+(?:Ignore|0)\b)`;
const SILENT_RECURSE = new RegExp(String.raw`\bRemove-Item\b[^\n]*-Recurse[^\n]*${SILENT}|\bRemove-Item\b[^\n]*${SILENT}[^\n]*-Recurse`, "i");

test("наборы PowerShell убирают временные папки через Remove-TestTempDir, а не молча", () => {
  const suites = repoFiles((f) => /^tests\/Test-[^/]+\.ps1$/.test(f));
  assert.ok(suites.includes("tests/Test-AgentConfig.ps1"), "обход не сломан");
  assert.deepEqual(suites.filter((f) => SILENT_RECURSE.test(readFileSync(join(root, f), "utf8"))), []);
  const users = suites.filter((f) => /\bRemove-TestTempDir\b/.test(readFileSync(join(root, f), "utf8")));
  assert.deepEqual(users.filter((f) => !/helpers\\TestTemp\.ps1/.test(readFileSync(join(root, f), "utf8"))), [], "Remove-TestTempDir без подключения помощника");
  for (const line of ["Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue", "Remove-Item $d -Recurse -ea 0", "Remove-Item $d -ErrorAction Ignore -Recurse"]) assert.ok(SILENT_RECURSE.test(line), `негатив-контроль: ${line}`);
  assert.ok(!SILENT_RECURSE.test("Remove-Item -LiteralPath $root -Recurse -Force"), "громкое удаление — не молчаливое");
});

// Вызов функции, которой нет, в PowerShell — ошибка в выводе, и набор идёт дальше: проверка зелёная, а
// настоящая функция не звалась. Поэтому первая строка кода каждого набора — tests/helpers/StrictCommands.ps1,
// а функции супервизора подключает целиком tests/helpers/SupervisorSource.ps1 (вырезанные по одной
// забывали тех, кого они зовут).
const STRICT = ". (Join-Path $PSScriptRoot 'helpers\\StrictCommands.ps1')";
const EXTRACTED = /\[scriptblock\]::Create\([^\n]*\.Extent\.Text/i;

test("ненайденная команда роняет любой набор PowerShell, функции супервизора не вырезаются поимённо", () => {
  const suites = repoFiles((f) => /^tests\/Test-[^/]+\.ps1$/.test(f));
  const text = (f) => readFileSync(join(root, f), "utf8").replace(/^\uFEFF/, "");
  const firstCode = (f) => text(f).split(/\r?\n/).find((line) => line.trim() && !line.startsWith("#"));
  assert.deepEqual(suites.filter((f) => firstCode(f) !== STRICT), [], `первая строка кода набора — ${STRICT}`);
  assert.deepEqual(suites.filter((f) => EXTRACTED.test(text(f))), [], "функции супервизора — из SupervisorSource.ps1 (Get-RealFunction)");
  assert.ok(EXTRACTED.test(". ([scriptblock]::Create($fn.Extent.Text))"), "негатив-контроль");
});

// Тесты Node убирают папки через removeTestDir (tests/helpers/cleanup.mjs): на Windows только
// что вышедший процесс ещё держит файлы (EBUSY, EPERM), и голый rmSync роняет зелёный тест в
// уборке. Свои — помощник и
// песочница (на выходе процесса, только предупреждение).
const BARE_REMOVE = /(?<![\w.$])(?:rmSync|rm)\([^\n]*\{\s*recursive:\s*true,\s*force:\s*true/;
const REMOVE_OWNERS = new Set(["tests/helpers/cleanup.mjs", "tests/helpers/sandbox.mjs"]);

test("тесты Node убирают папки через removeTestDir, а не голым rmSync или rm", () => {
  const files = repoFiles((f) => /^tests\/.+\.(?:mjs|cjs|js)$/.test(f) && !REMOVE_OWNERS.has(f));
  assert.ok(files.includes("tests/test-desktop-e2e.mjs"), "обход не сломан");
  assert.deepEqual(files.filter((f) => BARE_REMOVE.test(readFileSync(join(root, f), "utf8"))), []);
  const call = ["rmSync(root, { recursive", ": true, force: true })"].join("");
  assert.ok(BARE_REMOVE.test(call) && BARE_REMOVE.test(call.replace(" })", ", maxRetries: 5, retryDelay: 100 })")), "негатив-контроль");
  assert.ok(BARE_REMOVE.test(`await ${call.replace("rmSync", "rm")}`), "негатив-контроль: rm из node:fs/promises");
  assert.ok(!BARE_REMOVE.test(`fs.${call}`) && !BARE_REMOVE.test("removeTestDir(root)"), "чужой rmSync и помощник — не голые");
});

// Сервер панели в тесте — на чистой машине (tests/helpers/clean-machine.mjs): иначе он видит
// аккаунты, профиль, данные, железо и метки версий компьютера, где его запустили, и у
// разработчика проверяет не то, что в CI. Исключений нет; появится — сюда с причиной, и
// список только сокращается.
const PANEL_SERVER_NOT_CLEAN = new Map(Object.entries({}));

const startsPanel = (text) => /\b(startServer|createPanel)\(/.test(text) && /["']\.\.\/web-panel\/server\.mjs["']/.test(text);
const usesCleanMachine = (text) => /from "\.\/helpers\/clean-machine\.mjs"/.test(text);

test("сервер панели в тестах — на чистой машине; исключения — списком с причиной", () => {
  // Сам этот тест называет сервер в негатив-контроле, но его не поднимает.
  const files = repoFiles((f) => /^tests\/[^/]+\.mjs$/.test(f) && f !== "tests/test-code-standard.mjs").filter((f) => startsPanel(readFileSync(join(root, f), "utf8")));
  assert.ok(files.includes("tests/test-web-panel.mjs"), "обход не сломан");
  const unclean = files.filter((f) => !usesCleanMachine(readFileSync(join(root, f), "utf8")));
  assert.deepEqual(unclean.filter((f) => !PANEL_SERVER_NOT_CLEAN.has(f)), [], "новый тест с сервером панели — через tests/helpers/clean-machine.mjs");
  assert.deepEqual([...PANEL_SERVER_NOT_CLEAN.keys()].filter((f) => !unclean.includes(f)), [], "переведённый или удалённый тест — убрать из списка исключений");
  assert.ok(startsPanel('import { startServer } from "../web-panel/server.mjs";\nawait startServer({ env })') && !usesCleanMachine('import { x } from "../web-panel/server.mjs";'), "негатив-контроль");
});

// --- 4. сканеры исходников: общие помощники -----------------------------------------------

/** Текст файла: без BOM, переводы строк — LF (копия с CRLF — то же самое). */
const source = (file) => readFileSync(join(root, file), "utf8").replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
const lineAt = (text, index) => text.slice(0, index).split("\n").length;
const isJs = (f) => /\.(mjs|js|cjs)$/.test(f);
const isPs = (f) => /\.(ps1|psm1)$/i.test(f);
const isRust = (f) => f.endsWith(".rs");
// Чужой код, вложенный в репозиторий как есть: его правила — не наши.
const FOREIGN = new Set(["web-panel/public/xterm.js"]);
/** Код продукта: всё, кроме тестов и чужого. */
const productFiles = (pick) => repoFiles((f) => pick(f) && !f.startsWith("tests/") && !FOREIGN.has(f));

/** Текст PowerShell без комментариев (# и <# #>): комментарий — пробелами, так что и номера
 *  строк, и смещения прежние (silentCatches ищет причину в исходном тексте по смещению). */
function powershellCode(text) {
  return text.replace(/<#[\s\S]*?#>/g, (m) => m.replace(/[^\n]/g, " "))
    .split("\n").map((line) => line.replace(/(^|\s)(#.*)$/, (m, gap, comment) => gap + " ".repeat(comment.length))).join("\n");
}

/**
 * Сверка с храповиком: found — Map(файл → число находок), allowed — то же из списка исключений.
 * Возвращает два списка: что выросло или появилось (новое нарушение) и что устарело (находок
 * стало меньше — число в списке уменьшить, ноль — запись убрать). Оба должны быть пусты.
 */
export function ratchet(found, allowed) {
  const grew = [];
  const stale = [];
  for (const [file, n] of found) {
    const was = allowed.get(file) ?? 0;
    if (n > was) grew.push(`${file}: ${n} (разрешено ${was})`);
  }
  for (const [file, was] of allowed) {
    const n = found.get(file) ?? 0;
    if (n < was) stale.push(`${file}: ${n} вместо ${was} — уменьшить число в списке${n ? "" : " (убрать запись)"}`);
  }
  return { grew, stale };
}

test("храповик: рост и новый файл — нарушение, уменьшение — устаревшее исключение", () => {
  const allowed = new Map([["a.mjs", 2], ["b.mjs", 1]]);
  assert.deepEqual(ratchet(new Map([["a.mjs", 2], ["b.mjs", 1]]), allowed), { grew: [], stale: [] });
  assert.equal(ratchet(new Map([["a.mjs", 3], ["b.mjs", 1]]), allowed).grew.length, 1, "выросло");
  assert.equal(ratchet(new Map([["a.mjs", 2], ["b.mjs", 1], ["c.mjs", 1]]), allowed).grew.length, 1, "новый файл");
  assert.equal(ratchet(new Map([["a.mjs", 1], ["b.mjs", 1]]), allowed).stale.length, 1, "уменьшилось — поправить список");
  assert.match(ratchet(new Map([["a.mjs", 2]]), allowed).stale[0], /убрать запись/, "исправлено целиком");
});

// --- 5. решения по системе — через console-core/platform/ ------------------------------------

// «Все системы»: решение по системе принимает функция из console-core/platform/, а не своё
// сравнение с "win32", "darwin" или "linux" по коду. Считаются сравнения (===, !==, ==, !=,
// case) с именем системы в коде продукта; значение по умолчанию `platform = process.platform`
// решением не считается — это подача системы для проверок. Число на файл только уменьшается:
// решение перенесли в platform/ — уменьшить число.
const PLATFORM_DECISIONS = new Map(Object.entries({
  // Замок экземпляра: канал Windows или сокет; распознавание голоса: имена программ.
  "codex-bridge/bridge-instance-lease.mjs": 1,
  "codex-bridge/voice-transcriber.mjs": 2,
  // paths.mjs грузит обновление прежних версий (console-host/runtime.mjs → consoleHome): новое
  // имя из прежнего platform/paths.mjs в его процессе было бы ошибкой загрузки.
  "console-core/paths.mjs": 2,
  // Текст правки чужого плагина Telegram (строки его исходника), не код Liver.
  "console-core/plugin-patch-voice.mjs": 3,
  // Грузится обновлением прежних версий и берёт из ядра только давние имена (tests/test-console-host.mjs).
  "console-host/runtime.mjs": 3,
  // Проверки CI установочного файла: до загрузки установленной программы (и после её удаления)
  // кода ядра у них нет; прогон тестов не берёт exec-search.mjs (он меняет PATH детям).
  "tools/check-package.mjs": 3,
  "tools/portable-tests.mjs": 2,
  // Страница в браузере: модулей ядра у неё нет, систему ей сообщает сервер (поле platform).
  "web-panel/public/app-agent.js": 1,
  "web-panel/public/app-local-models.js": 1,
  "web-panel/public/app-settings.js": 1,
  "web-panel/public/app-wizard.js": 1,
  "web-panel/public/dash-agent.js": 2,
}));
const OS_NAME = String.raw`["'](?:win32|darwin|linux)["']`;
const PLATFORM_DECISION_RE = new RegExp(String.raw`(?:===?|!==?)\s*${OS_NAME}|${OS_NAME}\s*(?:===?|!==?)|\bcase\s+${OS_NAME}\s*:|\[\s*${OS_NAME}(?:\s*,\s*${OS_NAME})*\s*\]\s*\.includes\(|\bplatform\s*\.\s*startsWith\(`, "g");
// Не видит: сравнение с постоянной, таблицу { win32: … }[platform], регулярное выражение — ревью.
/** Число решений по имени системы в тексте JS (комментарии и регулярные выражения не в счёт). */
export const platformDecisions = (text) => (codeOnly(text, { strings: false }).match(PLATFORM_DECISION_RE) ?? []).length;

test("решения по системе — функциями console-core/platform/; старые — храповиком, только уменьшаются", () => {
  const files = productFiles(isJs).filter((f) => !f.startsWith("console-core/platform/"));
  assert.ok(files.includes("web-panel/server.mjs"), "обход не сломан");
  const found = new Map(files.map((f) => [f, platformDecisions(source(f))]).filter(([, n]) => n));
  assert.ok(found.get("console-host/runtime.mjs") > 0, "находки видны");
  const { grew, stale } = ratchet(found, PLATFORM_DECISIONS);
  assert.deepEqual(grew, [], "новое решение по системе — функцией из console-core/platform/ (docs/ЭТАЛОН-КОДА.md, «Все системы»)");
  assert.deepEqual(stale, [], "решение перенесли — поправить PLATFORM_DECISIONS");
  assert.equal(platformDecisions('if (process.platform === "win32") a(); switch (p) { case "linux": b(); }\nconst x = "darwin" !== os;\n["win32", "darwin"].includes(platform);\nprocess.platform.startsWith("win");'), 5, "негатив-контроль");
  assert.equal(platformDecisions('// if (platform === "win32")\nconst re = /=== "linux"/; function f(platform = process.platform) {}'), 0, "комментарий, регулярное выражение и подача по умолчанию — не решения");
});

// --- 6. Windows PowerShell из Node: полным путём и с windowsPowerShellEnv() ---------------------

// Имя программы строкой ("powershell.exe", "pwsh") — поиск по PATH, а не System32
// («Программы — полным путём»). Полный путь — windowsProgram("powershell.exe"). Здесь — код
// продукта и инструменты; сам поиск — console-core/platform/exec-search.mjs.
const POWERSHELL_BY_NAME = [
  { file: "console-core/platform/agent-launch-win.mjs", count: 1, why: "слово в командной строке wt и cmd, а не запуск из Node: строка — знак в знак как у panel/supervisor-launch.ps1, по ней обе службы узнают агентов друг друга" },
  { file: "console-core/guard-store.mjs", count: 1, why: "путь собран от systemTool (System32 по Windows API, не по SystemRoot из окружения) — защита каталога не доверяет переменным; перевести, когда windowsProgram сможет так же" },
  { file: "console-core/hardware.mjs", count: 1, why: "имя пробы в заметках о железе («powershell»), а не запуск: запускается windowsProgram" },
  { file: "tools/check-install.mjs", count: 1, why: "проверка установки на машине GitHub: файл копируется в RUNNER_TEMP и идёт без репозитория рядом, импортировать windowsProgram неоткуда" },
  { file: "tools/check-package.mjs", count: 1, why: "проверка пакета на машине GitHub: идёт без репозитория рядом, импортировать windowsProgram неоткуда" },
];
// Без учёта регистра; ровно "PowerShell" — имя инструмента Claude Code, а не программа.
const PS_LITERAL = /(["'`])(?:[^"'`\n]*[\\/])?(?:powershell|pwsh)(?:\.exe)?\1/gi;

/** Строки-имена PowerShell без пути (не внутри другой строки и не аргумент windowsProgram). */
export function powershellByName(text) {
  const kept = codeOnly(text, { strings: false });
  const blanked = codeOnly(text);
  const out = [];
  for (const m of kept.matchAll(PS_LITERAL)) {
    if (blanked[m.index] !== m[1] || /[\\/]/.test(m[0]) || m[0].slice(1, -1) === "PowerShell") continue;
    if (/\bwindowsProgram\(\s*$/.test(kept.slice(Math.max(0, m.index - 20), m.index))) continue;
    out.push(lineAt(text, m.index));
  }
  return out;
}

const CHILD_CALL = /(?<![\w$.])((?:[\w$]+\.)?(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|run|[\w$]*Impl))\s*\(/g;
/** Конец выражения в скобках/фигурных скобках от открывающей at; code — без строк и комментариев. */
function closing(code, at) {
  const open = code[at];
  const close = open === "(" ? ")" : "}";
  let depth = 0;
  for (let i = at; i < code.length; i++) {
    if (code[i] === open) depth++;
    else if (code[i] === close && --depth === 0) return i;
  }
  return code.length - 1;
}
/** Первый аргумент вызова: до запятой на верхнем уровне. */
function firstArgument(code, from, to) {
  let depth = 0;
  for (let i = from; i < to; i++) {
    if ("([{".includes(code[i])) depth++;
    else if (")]}".includes(code[i])) depth--;
    else if (code[i] === "," && depth === 0) return [from, i];
  }
  return [from, to];
}

/**
 * Запуски Windows PowerShell из JS: вызов (spawn, execFile, run…), первый аргумент которого —
 * PowerShell, или объект с полем file/program — PowerShell. Каждый — [{ line, clean }]: clean —
 * в вызове или объекте есть windowsPowerShellEnv(.
 */
export function powershellLaunches(text) {
  const code = codeOnly(text);
  const kept = codeOnly(text, { strings: false });
  // Переменные, которым присвоен PowerShell (const ps = windowsProgram("powershell.exe")), —
  // тоже упоминание: иначе запуск через них проходил бы мимо.
  const vars = [...kept.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*([^;\n]*)/g)].filter((m) => /powershell|pwsh/i.test(m[2])).map((m) => m[1]);
  const pattern = new RegExp(["powershell", "pwsh", ...vars.map((v) => String.raw`(?<![\w$.])${v.replace(/\$/g, "\\$")}(?![\w$])`)].join("|"), "i");
  const mentions = (a, b) => pattern.test(kept.slice(a, b));
  const out = [];
  for (const m of code.matchAll(CHILD_CALL)) {
    const open = m.index + m[0].length - 1;
    if (/function\s*$/.test(code.slice(Math.max(0, m.index - 12), m.index))) continue;
    const end = closing(code, open);
    if (/^\s*\{/.test(code.slice(end + 1, end + 40))) continue; // объявление метода
    const [a, b] = firstArgument(code, open + 1, end);
    if (!mentions(a, b)) continue;
    out.push({ line: lineAt(text, m.index), clean: /\bwindowsPowerShellEnv\(/.test(kept.slice(m.index, end + 1)) });
  }
  for (const m of code.matchAll(/\b(?:file|program)\s*:\s*/g)) {
    const valueEnd = firstArgument(code, m.index + m[0].length, code.length)[1];
    if (!mentions(m.index + m[0].length, Math.min(valueEnd, code.indexOf("\n", m.index) + 1 || code.length))) continue;
    let depth = 0;
    let start = m.index;
    for (; start >= 0; start--) {
      if (code[start] === "}") depth++;
      else if (code[start] === "{" && depth-- === 0) break;
    }
    if (start < 0) continue;
    out.push({ line: lineAt(text, m.index), clean: /\bwindowsPowerShellEnv\(/.test(kept.slice(start, closing(code, start) + 1)) });
  }
  return out;
}

// Запуски powershell.exe без windowsPowerShellEnv(): под pwsh 7 (шаг CI с shell: pwsh) 5.1
// унаследует чужой PSModulePath и не загрузит свои модули (console-core/winps.mjs). Число на
// файл только уменьшается. В коде продукта исключений нет.
const LEGACY_TEST_LAUNCH = "тест запускает powershell.exe без windowsPowerShellEnv(): из pwsh 7 у 5.1 не грузятся свои модули — перевести";
const POWERSHELL_WITHOUT_ENV = [
  { file: "tests/test-agent-status.mjs", count: 1, why: LEGACY_TEST_LAUNCH },
  { file: "tests/test-claude-shared.mjs", count: 1, why: LEGACY_TEST_LAUNCH },
  { file: "tests/test-codex-registry.mjs", count: 1, why: "негатив-контроль: нарочно отравленный PSModulePath воспроизводит сбой раннера" },
  { file: "tests/test-computer-lease.mjs", count: 2, why: LEGACY_TEST_LAUNCH },
  { file: "tests/test-computer.mjs", count: 4, why: LEGACY_TEST_LAUNCH },
  { file: "tests/test-console-host.mjs", count: 1, why: LEGACY_TEST_LAUNCH },
  { file: "tests/test-install.mjs", count: 2, why: LEGACY_TEST_LAUNCH },
  { file: "tests/test-outbound-file-snapshot.mjs", count: 1, why: LEGACY_TEST_LAUNCH },
  { file: "tests/test-package.mjs", count: 2, why: LEGACY_TEST_LAUNCH },
  { file: "tools/check-install.mjs", count: 1, why: "проверка установки на машине GitHub: идёт без репозитория рядом, импортировать windowsPowerShellEnv неоткуда; шаг — в powershell, не pwsh" },
  { file: "tools/check-package.mjs", count: 1, why: "проверка пакета на машине GitHub: идёт без репозитория рядом, импортировать windowsPowerShellEnv неоткуда" },
];

test("PowerShell из Node — полным путём (windowsProgram), не именем", () => {
  const files = productFiles(isJs).filter((f) => f !== "console-core/platform/exec-search.mjs");
  const found = new Map(files.map((f) => [f, powershellByName(source(f)).length]).filter(([, n]) => n));
  const { grew, stale } = ratchet(found, new Map(POWERSHELL_BY_NAME.map((e) => [e.file, e.count])));
  assert.deepEqual(grew, [], "powershell.exe по имени — windowsProgram(\"powershell.exe\") (docs/ЭТАЛОН-КОДА.md, «Программы — полным путём»)");
  assert.deepEqual(stale, [], "исключение больше не нужно — поправить POWERSHELL_BY_NAME");
  assert.ok(POWERSHELL_BY_NAME.every((e) => e.why), "у исключения — причина");
  assert.deepEqual(powershellByName('spawn("powershell.exe", []);\nconst o = { file: \'pwsh\' };\nexecFile("PowerShell.EXE");\njoin(dir, "v1.0", "powershell.exe");'), [1, 2, 3, 4], "негатив-контроль");
  assert.deepEqual(powershellByName('const TOOLS = ["Bash", "PowerShell"];'), [], "имя инструмента Claude Code — не программа");
  assert.deepEqual(powershellByName('spawn(windowsProgram("powershell.exe"), []);\nconst c = "Start-Process \'powershell.exe\'"; // "powershell"\nconst p = "C:\\\\x\\\\powershell.exe";'), [], "полный путь, команда внутри строки и комментарий — не имя");
});

test("каждый запуск powershell.exe из Node — с windowsPowerShellEnv(); старые — храповиком", () => {
  const files = repoFiles((f) => isJs(f) && !FOREIGN.has(f) && f !== "tests/test-code-standard.mjs");
  const all = files.map((f) => [f, powershellLaunches(source(f))]);
  assert.ok(all.flatMap(([, l]) => l).filter((l) => l.clean).length > 15, "запуски видны");
  const found = new Map(all.map(([f, l]) => [f, l.filter((x) => !x.clean).length]).filter(([, n]) => n));
  const { grew, stale } = ratchet(found, new Map(POWERSHELL_WITHOUT_ENV.map((e) => [e.file, e.count])));
  assert.deepEqual(grew, [], "запуск powershell.exe — с env: windowsPowerShellEnv(…) (docs/ЭТАЛОН-КОДА.md, «powershell.exe из Node — с windowsPowerShellEnv()»)");
  assert.deepEqual(stale, [], "запуск переведён — поправить POWERSHELL_WITHOUT_ENV");
  assert.ok(POWERSHELL_WITHOUT_ENV.every((e) => e.why && /^(tests|tools)\//.test(e.file)), "в коде продукта исключений нет; у исключения — причина");
  // Негатив-контроль: вызов, объект запуска и чистые формы.
  const dirty = (body) => powershellLaunches(body).filter((l) => !l.clean).length;
  assert.equal(dirty('execFileSync(windowsProgram("powershell.exe"), ["-Command", "x"], { windowsHide: true });'), 1);
  assert.equal(dirty('execFileSync(windowsProgram("powershell.exe"), ["-Command", "x"], { windowsHide: true, env: windowsPowerShellEnv() });'), 0);
  assert.equal(dirty('const POWERSHELL = () => x;\nrun(POWERSHELL(), ["-File", f], { env: process.env });'), 1);
  assert.equal(dirty('return { file: windowsProgram("powershell.exe"), args, env: { ...env } };'), 1, "объект запуска");
  assert.equal(dirty('return { file: windowsProgram("powershell.exe"), args, env: windowsPowerShellEnv(env) };'), 0);
  assert.equal(dirty('spawn(process.execPath, ["-e", "powershell"]);\nconst t = { file: "node" };'), 0, "PowerShell не программа запуска");
  assert.equal(powershellLaunches('spawn(powershell, ["-NoProfile"], { env: windowsPowerShellEnv(env) });').length, 1, "переменная с именем powershell — тоже запуск");
  assert.equal(dirty('const ps = windowsProgram("powershell.exe");\nspawn(ps, ["-NoProfile"], { env: process.env });'), 1, "через переменную с другим именем");
  assert.equal(dirty('const ps = windowsProgram("powershell.exe");\nspawn(ps, [], { env: windowsPowerShellEnv() });\nspawn(psx, []);'), 0);
});

// --- 7. один адрес Bot API ---------------------------------------------------------------------

// Адрес Bot API (api.telegram.org) — в одном модуле ядра: общий клиент Telegram
// console-core/telegram-api.mjs. Остальное — список копий с причиной; новая копия — красный
// тест. Тесты не в счёте: они подменяют адрес.
const TELEGRAM_API_HOME = "console-core/telegram-api.mjs";
const TELEGRAM_API_COPIES = [
  { file: "console-core/plugin-patch-tools.mjs", why: "текст вставки в чужой Telegram-плагин (Bun, grammy): скачивание вложения для chat_history — с того же адреса, куда ходит grammy плагина; наши модули он для сети не грузит" },
  { file: "console-core/plugin-patch-voice.mjs", why: "текст вставки в чужой Telegram-плагин (Bun, grammy): скачивание голосового и ролика — с того же адреса, куда ходит grammy плагина; наши модули он для сети не грузит" },
  { file: "panel/agent-sleep.ps1", why: "проба очереди спящего агента в супервизоре PowerShell: модуль Node ему не импортировать (P1: супервизор — на Node)" },
];
export const mentionsTelegramApi = (file, text) => /api\.telegram\.org/.test(isPs(file) ? powershellCode(text) : codeOnly(text, { strings: false }));

test("адрес Bot API — только в известных местах; новая копия — в общий клиент", () => {
  const files = productFiles((f) => isJs(f) || isPs(f)).filter((f) => mentionsTelegramApi(f, source(f)));
  assert.ok(files.includes(TELEGRAM_API_HOME), "адрес — в общем клиенте Telegram");
  assert.deepEqual(files.filter((f) => f !== TELEGRAM_API_HOME && !TELEGRAM_API_COPIES.some((e) => e.file === f)), [], "адрес api.telegram.org — через общий клиент Telegram (console-core/telegram-api.mjs)");
  assert.deepEqual(TELEGRAM_API_COPIES.filter((e) => !files.includes(e.file)).map((e) => e.file), [], "копию убрали — убрать из TELEGRAM_API_COPIES");
  assert.ok(mentionsTelegramApi("x.mjs", 'fetch(`https://api.telegram.org/bot${t}/getMe`)') && !mentionsTelegramApi("x.mjs", "// https://api.telegram.org"), "негатив-контроль");
  assert.ok(mentionsTelegramApi("x.ps1", "$u = 'https://api.telegram.org/bot'") && !mentionsTelegramApi("x.ps1", "# api.telegram.org"));
});

// Адрес метода собирается тоже только в общем клиенте: `/bot${токен}` в другом месте — это
// запрос мимо общего клиента (сроки, повтор, токен вне текста ошибки, подмена только в тестах)
// с адресом из переменной, который скан api.telegram.org не видит. Список — равенством.
const BOT_URL_COPIES = [
  { file: "console-core/plugin-patch-tools.mjs", why: "текст вставки в чужой Telegram-плагин: скачивание вложения своим fetch (см. TELEGRAM_API_COPIES)" },
  { file: "console-core/plugin-patch-voice.mjs", why: "текст вставки в чужой Telegram-плагин: скачивание вложения своим fetch (см. TELEGRAM_API_COPIES)" },
  { file: "panel/agent-sleep.ps1", why: "проба очереди спящего агента в супервизоре PowerShell (см. TELEGRAM_API_COPIES)" },
];
const BOT_URL_JS = /\/bot\\?\$\{|\/bot["'`]\s*\+|\/bot["'`]\s*\.concat\(/;
const BOT_URL_PS = /\/bot(?:\{\d+\}|\$|["']\s*\+)/;
export const buildsBotUrl = (file, text) => (isPs(file) ? BOT_URL_PS.test(powershellCode(text)) : BOT_URL_JS.test(codeOnly(text, { strings: false })));

test("адрес метода Bot API (/bot${токен}) собирает только общий клиент", () => {
  const files = productFiles((f) => isJs(f) || isPs(f)).filter((f) => buildsBotUrl(f, source(f)));
  assert.ok(files.includes(TELEGRAM_API_HOME), "обход не сломан: общий клиент собирает адрес");
  assert.deepEqual(files.filter((f) => f !== TELEGRAM_API_HOME && !BOT_URL_COPIES.some((e) => e.file === f)), [], "запрос к Bot API — через общий клиент console-core/telegram-api.mjs");
  assert.deepEqual(BOT_URL_COPIES.filter((e) => !files.includes(e.file)).map((e) => e.file), [], "копию убрали — убрать из BOT_URL_COPIES");
  // Негатив-контроль: адрес из переменной, без api.telegram.org — тоже копия.
  for (const bad of ["fetch(`${base}/bot${token}/sendMessage`)", "const u = `${api}/file/bot${t}/${p}`;", 'const u = base + "/bot" + token;', "const INSERT = `fetch(\\`https://x/file/bot\\${TOKEN}/\\`)`;"]) {
    assert.ok(buildsBotUrl("x.mjs", bad), bad);
  }
  assert.ok(buildsBotUrl("x.ps1", "$u = ('{1}/bot{0}/getMe' -f $Token, $base)") && buildsBotUrl("x.ps1", '$u = "$base/bot$Token/getMe"') && buildsBotUrl("x.ps1", "$u = $base + '/bot' + $Token"));
  assert.ok(!buildsBotUrl("x.mjs", "// `${base}/bot${token}`") && !buildsBotUrl("x.mjs", 'const robot = "bot";') && !buildsBotUrl("x.ps1", "# /bot{0}"));
});

// --- 8. помощники — в одном месте ------------------------------------------------------------

// Чтение JSON и проба «жив ли процесс» — только в console-core/fsutil.mjs и
// console-core/platform/processes.mjs: у чтения JSON четыре смысла (BOM снимается или нет, null,
// запасное значение или исключение), и у каждого своё имя: readJsonRequired, readJsonOptional,
// readJsonOrDefault, readJsonState. Три проверки: объявление с именем копии; помощник, чьё тело —
// сразу JSON.parse(readFileSync(…)) под любым именем; проба сигналом 0 (kill(pid, 0)). Исключения
// — списками с причиной, только сокращаются; лишняя запись — тоже красное.
const HELPER_HOMES = { readJson: "console-core/fsutil.mjs", pidAlive: "console-core/platform/processes.mjs" };
const HELPER_COPIES = [
  { file: "tests/test-workspace-trust.mjs", name: "readJson", why: "тест нарочно разбирает .claude.json без снятия BOM: метка в файле для Claude — тоже провал" },
];
const JSON_READER_COPIES = [
  { file: "console-core/voice-gpu.mjs", why: "readMark: третий ответ «broken» (испорчена отметка) — не null и не исключение" },
];
const LIVENESS_COPIES = [
  { file: "console-core/model-server/engine.mjs", why: "reapEngine: проба и сверка командной строки в одном try — вышел, значит снимать нечего" },
  { file: "console-core/service/real.mjs", why: "realProcesses.exists: EPERM здесь — «не наш» (номер выдан заново процессу другого пользователя), а не «жив»" },
];
const HELPER_NAMES = ["readJson", "pidAlive", "processAlive", "processIsAlive"];
export function helperDeclarations(text) {
  const code = codeOnly(text);
  const names = HELPER_NAMES.join("|");
  return [...code.matchAll(new RegExp(`\\bfunction\\s+(${names})\\b|\\b(?:const|let|var)\\s+(${names})\\s*=`, "g"))].map((m) => m[1] ?? m[2]);
}
const JSON_READER_RE = /(?:\bfunction\s*[\w$]*\s*\([^)]*\)\s*\{|=>)\s*\{?\s*(?:if\s*\([^;{}]*?\)\s*return\b[^;]*;\s*)?(?:try\s*\{\s*)?(?:return\s+)?JSON\.parse\(\s*(?:stripBom\(\s*)?readFileSync\(/;
/** Свой помощник чтения JSON: тело функции начинается с JSON.parse(readFileSync(…)). */
export const declaresJsonReader = (text) => JSON_READER_RE.test(codeOnly(text, { strings: false }));
/** Проба живости сигналом 0: kill(pid, 0). */
export const probesLiveness = (text) => /\bkill\(\s*(?:[^,()]|\([^()]*\))+,\s*0\s*\)/.test(codeOnly(text, { strings: false }));

test("readJson и pidAlive объявлены только в fsutil и platform; копии — списком", () => {
  const found = [];
  for (const f of repoFiles((x) => isJs(x) && !FOREIGN.has(x) && x !== "tests/test-code-standard.mjs")) {
    for (const name of helperDeclarations(source(f))) if (HELPER_HOMES[name] !== f) found.push(`${f}: ${name}`);
  }
  const listed = HELPER_COPIES.map((e) => `${e.file}: ${e.name}`);
  assert.deepEqual(found.filter((x) => !listed.includes(x)), [], "свой readJson или pidAlive — брать из console-core/fsutil.mjs и console-core/platform/processes.mjs");
  assert.deepEqual(listed.filter((x) => !found.includes(x)), [], "копию убрали — убрать из HELPER_COPIES");
  assert.deepEqual(helperDeclarations("function readJson(p) {}\nconst pidAlive = (p) => 1;\nconst processAlive = 2;\n// function readJson() {}\nreadJson(x);"), ["readJson", "pidAlive", "processAlive"], "негатив-контроль");
});

test("помощник чтения JSON под любым именем — только в fsutil; копии — списком", () => {
  const found = productFiles(isJs).filter((f) => f !== HELPER_HOMES.readJson && declaresJsonReader(source(f)));
  const listed = JSON_READER_COPIES.map((e) => e.file);
  assert.deepEqual(found.filter((f) => !listed.includes(f)), [], "свой помощник JSON.parse(readFileSync(…)) — взять readJsonRequired, readJsonOptional, readJsonOrDefault или readJsonState из console-core/fsutil.mjs");
  assert.deepEqual(listed.filter((f) => !found.includes(f)), [], "копию убрали — убрать из JSON_READER_COPIES");
  assert.ok(declaresJsonReader(source(HELPER_HOMES.readJson)), "обход не сломан: в fsutil помощник есть");
  for (const bad of [
    'const readMark = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };',
    'function loadIt(file) {\n  return JSON.parse(stripBom(readFileSync(file, "utf8")));\n}',
    'function readRaw(p) {\n  if (!existsSync(p)) return null;\n  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }\n}',
    'const m = (root) => JSON.parse(readFileSync(join(root, "m.json"), "utf8"));',
  ]) assert.ok(declaresJsonReader(bad), bad);
  for (const good of [
    'const data = JSON.parse(readFileSync(f, "utf8"));',
    'function f(p) { const t = readFileSync(p, "utf8"); return JSON.parse(t); }',
    '// const r = (f) => JSON.parse(readFileSync(f));',
    'const readMark = (f) => readJsonOrDefault(f, null);',
  ]) assert.ok(!declaresJsonReader(good), good);
});

test("проба «жив ли процесс» (kill(pid, 0)) — только pidAlive; копии — списком", () => {
  const found = productFiles(isJs).filter((f) => f !== HELPER_HOMES.pidAlive && probesLiveness(source(f)));
  const listed = LIVENESS_COPIES.map((e) => e.file);
  assert.deepEqual(found.filter((f) => !listed.includes(f)), [], "жив ли процесс — pidAlive из console-core/platform/processes.mjs (EPERM — жив, мёртв только ESRCH)");
  assert.deepEqual(listed.filter((f) => !found.includes(f)), [], "копию убрали — убрать из LIVENESS_COPIES");
  assert.ok(probesLiveness(source(HELPER_HOMES.pidAlive)), "обход не сломан: в processes.mjs проба есть");
  assert.ok(probesLiveness("try { process.kill(pid, 0); return true; } catch {}") && probesLiveness("process.kill(Number(x.pid), 0)"));
  assert.ok(!probesLiveness('process.kill(pid, "SIGKILL")') && !probesLiveness("// process.kill(pid, 0)") && !probesLiveness("kill(pid, 0.5)"));
});

// --- 9. пустой catch — только с причиной ---------------------------------------------------

// Ошибка, проглоченная молча, прячет сбой там, где сохраняется состояние. Пустой
// catch {} или .catch(() => {}) допустим только с комментарием-причиной внутри или в конце
// строки. Код продукта, JS и PowerShell. Старые — числом на файл, только уменьшаются.
const SILENT_CATCHES = new Map(Object.entries({
  "claude-router/computer-guard.mjs": 4,
  "claude-router/computer-overlay.mjs": 2,
  "claude-router/computer-win-native.ps1": 6,
  "claude-router/computer-win.ps1": 2,
  "claude-router/permission-relay.mjs": 3,
  "claude-router/router-inbound.mjs": 4,
  "claude-router/router.mjs": 1,
  "codex-bridge/app-server-lifecycle.mjs": 2,
  "codex-bridge/bridge-shutdown.mjs": 5,
  "codex-bridge/bridge.mjs": 3,
  "codex-bridge/turn-finalization.mjs": 1,
  "console-core/outbound-file-snapshot.mjs": 1,
  "codex-bridge/telegram-album-reply.mjs": 2,
  "codex-bridge/telegram-file-reply.mjs": 2,
  "codex-bridge/telegram-receipt-store.mjs": 2,
  "codex-bridge/thread-carryover.mjs": 1,
  "console-core/computer-lease.mjs": 1,
  "console-core/hardware.mjs": 1,
  "console-core/service/service.mjs": 1,
  "console-core/service/sleep.mjs": 1,
  "console-host/start.mjs": 1,
  "desktop/main.mjs": 1,
  "install/start-panel.ps1": 1,
  "panel/agent-config.ps1": 1,
  "panel/agent-instance.ps1": 3,
  "panel/agent-quit.ps1": 4,
  "panel/agent-schedule.ps1": 3,
  "panel/agent-status.ps1": 1,
  "panel/i18n.ps1": 1,
  "panel/launch-all.ps1": 4,
  "panel/supervisor-launch.ps1": 2,
  "panel/supervisor-rows.ps1": 1,
  "panel/supervisor-wake-sleep.ps1": 1,
  "secretary-bridge/bridge.mjs": 1,
  "web-panel/open-panel.mjs": 1,
  "web-panel/public/app-agent.js": 2,
  "web-panel/public/app-lifecycle.js": 2,
  "web-panel/public/app-local-models.js": 1,
  "web-panel/public/app-overview.js": 2,
  "web-panel/public/app-settings.js": 4,
  "web-panel/public/app-state.js": 1,
  "web-panel/public/app-wizard.js": 1,
  "web-panel/public/app.js": 3,
  "web-panel/public/terminals.js": 1,
  "web-panel/server-accounts.mjs": 1,
}));
const JS_EMPTY_CATCH = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|\.catch\(\s*(?:\(\s*[\w$]*\s*\)|[\w$]+)\s*=>\s*(?:\{\s*\}|undefined|null|void 0)\s*\)/g;
const PS_EMPTY_CATCH = /\bcatch\s*(?:\[[^\]\n]*\]\s*,?\s*)*\{\s*\}/gi;

/** Пустые catch без причины: номера строк. */
export function silentCatches(file, text) {
  const out = [];
  if (isPs(file)) {
    const code = powershellCode(text);
    for (const m of code.matchAll(PS_EMPTY_CATCH)) {
      const end = m.index + m[0].length;
      const eol = text.indexOf("\n", end);
      // Причина — комментарий внутри скобок (# или <# #>) или в конце строки.
      if (!/#/.test(text.slice(m.index, eol < 0 ? text.length : eol))) out.push(lineAt(text, m.index));
    }
    return out;
  }
  for (const m of codeOnly(text).matchAll(JS_EMPTY_CATCH)) {
    const end = m.index + m[0].length;
    const eol = text.indexOf("\n", end);
    const reason = /\/\/|\/\*/.test(text.slice(m.index, end)) || /^[\s;,)]*(?:\/\/|\/\*)/.test(text.slice(end, eol < 0 ? text.length : eol));
    if (!reason) out.push(lineAt(text, m.index));
  }
  return out;
}

test("пустой catch — только с комментарием-причиной; старые — храповиком", () => {
  const files = productFiles((f) => isJs(f) || isPs(f));
  const found = new Map(files.map((f) => [f, silentCatches(f, source(f)).length]).filter(([, n]) => n));
  const { grew, stale } = ratchet(found, SILENT_CATCHES);
  assert.deepEqual(grew, [], "пустой catch — с причиной в комментарии: catch { /* почему можно молчать */ } (docs/ЭТАЛОН-КОДА.md, «Ошибка не глотается молча»)");
  assert.deepEqual(stale, [], "причину вписали или ошибку обработали — поправить SILENT_CATCHES");
  assert.deepEqual(silentCatches("x.mjs", "try { a(); } catch {}\np.catch(() => {});\ntry { b(); } catch (e) { }\nq.catch(() => null);"), [1, 2, 3, 4], "негатив-контроль JS");
  assert.deepEqual(silentCatches("x.mjs", "try { a(); } catch { /* нет файла — норма */ }\np.catch(() => {}); // уже закрыт\nconst s = \"catch {}\";\ntry { b(); } catch (e) { log(e); }"), [], "с причиной, в строке и с обработкой — не пустые");
  assert.deepEqual(silentCatches("x.ps1", "try { a } catch {}\ntry { b } catch [System.IO.IOException] { }\ntry { c } catch { } # файла нет — норма\ntry { d } catch { Write-Warning $_ }\n# catch {}\ntry { e } catch {\n  # файла нет — норма\n}\ntry { f } catch { <# занят #> }"), [1, 2], "негатив-контроль PowerShell; причина внутри скобок — не пустой");
  // Комментарий выше по файлу не сдвигает поиск причины на чужую строку.
  assert.deepEqual(silentCatches("x.ps1", `$x = 1 # ${"y".repeat(30)} #z\ntry { a } catch { }\n`), [2], "комментарий строкой выше — не причина");
});

// --- 9а. журналы — через console-core/log-file.mjs и panel/log-file.ps1 ------------------------

// Дописывание в файл мимо общей ротации: журнал растёт без предела или заводит свой предел.
const APPENDS = new Map(Object.entries({
  "claude-router/chat-store.mjs": "короткая лента чата: последние 200 строк",
  "console-core/claude-shim.mjs": "launch.log держит вывод claude: предел ведёт служба (trimHeldLog)",
  "console-core/timers-events.mjs": "история таймеров агента: последние строки по числу",
  "desktop/main.mjs": "отчёт проверки окна, только в тестах",
  "web-panel/restart.mjs": "restart.log до загрузки модулей панели: сломанный импорт тоже виден",
  "shell/src/handover.rs": "одна строка-знак передающей программе во временный файл, который она и удаляет",
  "shell/src/platform/unix.rs": "window.log пишет программа на Rust, её предел и одна прошлая часть — shell/src/log.rs",
  "shell/src/platform/windows.rs": "window.log — то же, что на unix",
  "shell/src/report.rs": "отчёт проверки окна, только в тестах",
}));
export const appendsToFile = (file, text) => (isRust(file) ? /\.append\(true\)/.test(text.replace(/\/\/.*$/gm, "")) : isPs(file) ? /\bAdd-Content\b|::AppendAllText\(/.test(powershellCode(text)) : /\bappendFile(?:Sync)?\(/.test(codeOnly(text)));

test("дописывание в файл — через общую ротацию журналов; прочее — списком с причиной", () => {
  const files = productFiles((f) => (isJs(f) || isPs(f) || isRust(f)) && !f.startsWith("tools/") && !["console-core/log-file.mjs", "panel/log-file.ps1"].includes(f));
  const found = files.filter((f) => appendsToFile(f, source(f)));
  assert.deepEqual(found.filter((f) => !APPENDS.has(f)), [], "журнал — appendLog (console-core/log-file.mjs) или Add-LogText (panel/log-file.ps1)");
  assert.deepEqual([...APPENDS.keys()].filter((f) => !found.includes(f)), [], "больше не дописывает — убрать запись");
  assert.ok(appendsToFile("x.mjs", "appendFileSync(log, line);") && appendsToFile("x.ps1", "Add-Content -LiteralPath $log -Value 'x'"), "негатив-контроль");
  assert.ok(appendsToFile("x.rs", "File::options().append(true)") && !appendsToFile("x.rs", "// .append(true)\nmenu.append(&item)"));
  assert.ok(!appendsToFile("x.mjs", "// appendFileSync(log, line)") && !appendsToFile("x.ps1", "# Add-Content"));
});

// Чтение журнала, в который пишет другой процесс: ReadAllText и ReadAllLines запрещают чужую запись и падают
// «used by another process», а пока читают — теряет строку сам пишущий. То же с файлом, которого ждут от
// дочернего процесса: он появляется раньше, чем записан.
const LOCKED_READ = /::ReadAll(?:Text|Lines)\([^\n]*(?:\$\w*log\b|\.log\b)|\b(?:while|Wait-Until)\b[^\n]*::ReadAll(?:Text|Lines|Bytes)\(/i;
export const readsLiveFile = (text) => powershellCode(text).split("\n").some((line) => LOCKED_READ.test(line));

test("PowerShell читает журналы через Read-SharedText, ответ дочернего процесса — через Wait-ChildText", () => {
  const files = repoFiles((f) => isPs(f) && /^(?:panel|agents|install|tests)\//.test(f));
  assert.ok(files.includes("panel/agent-status.ps1") && files.includes("tests/Test-AgentLifecycle.ps1"), "обход не сломан");
  assert.deepEqual(files.filter((f) => readsLiveFile(readFileSync(join(root, f), "utf8"))), [], "журнал — Read-SharedText (panel/log-file.ps1), файл от дочернего процесса — Wait-ChildText (tests/helpers/ChildText.ps1)");
  for (const line of ["$t = [IO.File]::ReadAllText($waitLog)", "[IO.File]::ReadAllText((Join-Path $dir 'launch.log'))", "Wait-Until { [IO.File]::ReadAllText($ready) }"]) assert.ok(readsLiveFile(line), `негатив-контроль: ${line}`);
  for (const line of ["# [IO.File]::ReadAllText($log)", "[IO.File]::ReadAllText($catalogPath)", "Read-SharedText $log"]) assert.ok(!readsLiveFile(line), line);
});

// --- 10. решения — по коду состояния, не по русской подписи ------------------------------------

// Подпись состояния (console-core/agent-states.json, поле label) — для человека; решения
// принимаются по code. Сравнение с подписью ломается при её правке и на другом языке (T5).
const STATE_LABELS = JSON.parse(readFileSync(join(root, "console-core", "agent-states.json"), "utf8")).states.map((s) => s.label);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LABEL = `["'](?:${STATE_LABELS.map(escapeRe).join("|")})["']`;
const JS_LABEL_COMPARE = new RegExp(String.raw`(?:===?|!==?)\s*${LABEL}|${LABEL}\s*(?:===?|!==?)|\bcase\s+${LABEL}\s*:|\.(?:includes|startsWith|endsWith)\(\s*${LABEL}\s*\)`, "g");
const PS_LABEL_COMPARE = new RegExp(String.raw`-(?:c|i)?(?:eq|ne|like|notlike|match|notmatch|in|notin|contains|notcontains)\s+${LABEL}|${LABEL}\s+-(?:c|i)?(?:eq|ne|in|notin|contains|notcontains)\b|^\s*${LABEL}\s*\{`, "gim");
export function labelComparisons(file, text) {
  return (isPs(file) ? powershellCode(text).match(PS_LABEL_COMPARE) : codeOnly(text, { strings: false }).match(JS_LABEL_COMPARE)) ?? [];
}

test("решения по состоянию — по коду из agent-states.json, а не по русской подписи", () => {
  assert.ok(STATE_LABELS.includes("простаивает") && STATE_LABELS.length > 15, "подписи прочитаны");
  const files = productFiles((f) => isJs(f) || isPs(f));
  const found = files.flatMap((f) => labelComparisons(f, source(f)).map((m) => `${f}: ${m.trim()}`));
  assert.deepEqual(found, [], "сравнивать StateCode / state, а не подпись");
  assert.equal(labelComparisons("x.mjs", 'if (row.label === "простаивает") a();\nswitch (s) { case "спит": b(); }').length, 2, "негатив-контроль JS");
  assert.equal(labelComparisons("x.ps1", "if ($row.Статус -eq 'простаивает') { a }\nswitch ($s) {\n  'спит' { b }\n}").length, 2, "негатив-контроль PowerShell");
  assert.equal(labelComparisons("x.ps1", "# $row.Статус -eq 'простаивает'\nif ($row.StateCode -eq 'idle') { a }").length, 0);
});

// --- 11. размер файла — не больше MAX_LINES строк ------------------------------------------------

// «Размер и форма модулей» (docs/ЭТАЛОН-КОДА.md): файл кода продукта (JS, PowerShell и Rust) — не
// больше MAX_LINES строк. Файлы больше — списком с нынешним числом строк как потолком: потолок
// только опускается (файл вырос — ошибка; стал меньше — поправить число; стал не больше
// MAX_LINES — убрать запись). Тесты и чужой код (вложенные библиотеки) — вне правила.
const MAX_LINES = 800;
const VENDORED = (f) => FOREIGN.has(f) || /(^|\/)vendor\//.test(f);
const OVERSIZE = new Map(Object.entries({
}));

/** Число строк, как у wc -l и редактора: последний перевод строки новой строки не начинает. */
export function lineCount(text) {
  if (!text) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

test(`файл кода продукта — не больше ${MAX_LINES} строк; большие — храповиком, потолок только опускается`, () => {
  const files = productFiles((f) => (isJs(f) || isPs(f) || isRust(f)) && !VENDORED(f));
  const found = new Map(files.map((f) => [f, lineCount(source(f))]).filter(([, n]) => n > MAX_LINES));
  const { grew, stale } = ratchet(found, OVERSIZE);
  assert.deepEqual(grew, [], `файл больше ${MAX_LINES} строк вырос или появился: новое — отдельным модулем (docs/ЭТАЛОН-КОДА.md, «Размер и форма модулей»)`);
  assert.deepEqual(stale, [], "файл стал меньше — опустить потолок в OVERSIZE (не больше MAX_LINES — убрать запись)");
  assert.equal(lineCount("a\nb\n"), 2, "перевод строки в конце — не строка");
  assert.equal(lineCount("a\nb"), 2);
  assert.equal(lineCount(""), 0);
  assert.ok(VENDORED("web-panel/vendor/qrcode-generator.cjs") && VENDORED("web-panel/public/xterm.js") && !VENDORED("web-panel/server.mjs"), "чужой код — вне правила");
});

// --- 12. экспорты без потребителей --------------------------------------------------------------
//
// «Экспортируется только то, что зовут снаружи» («Размер и форма модулей»). Мёртв экспорт, имени
// которого нет ни в одном другом файле продукта и который не нужен и своему файлу: зовёт его только
// тест или никто. Сверяется имя, а не импорт: файл, назвавший его как угодно (динамический импорт,
// сценарий PowerShell, строка), — потребитель, поэтому живое мёртвым не назовут.
const TEST_ONLY_EXPORTS = new Map(Object.entries({
  "console-core/agent-history.mjs historyKeys": "полный список ключей истории — по нему тест сверяет словари",
  "console-core/console-input.mjs createConsoleInputs": "ввод в консоли для службы Node на Windows: пока его ведёт супервизор PowerShell",
  "console-core/paths.mjs claudeChannelsRoot": "песочнице тестов: настоящие каталоги данных, которых тест не должен коснуться",
  "console-core/platform/process-memory.mjs forTests": "разбор /proc на подставных файлах",
  "console-core/stop-request.mjs withdrawStop": "отзыв просьбы для службы Node на Windows: пока отзывает супервизор PowerShell",
  "console-core/timers-console.mjs markConsoleUnclear": "неясный ввод для службы Node на Windows: пока его отмечает супервизор PowerShell",
}));
const EXPORT_LIST_RE = /^export\s*\{[^}]*\}(?:\s*from\s*["'][^"']+["'])?;?/gm;
const EXPORT_RE = /^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([\w$]+)/gm;

/** Сценарии GitHub Actions (.yml) тоже зовут модули: их шаги — код вида node -e. */
const workflowFiles = () => readdirSync(join(root, ".github", "workflows")).map((name) => `.github/workflows/${name}`);

/** Экспорты без потребителей: sources — Map «файл продукта → текст». Возвращает «файл имя». */
export function deadExports(sources) {
  const words = new Map(); // файл → Map «имя → сколько раз»; перечни export { … } — не потребители
  const holders = new Map(); // имя → в скольких файлах
  for (const [file, text] of sources) {
    const code = isJs(file) ? codeOnly(text, { strings: false }).replace(EXPORT_LIST_RE, "") : text;
    const counts = new Map();
    for (const [word] of code.matchAll(/[A-Za-z_$][\w$]*/g)) counts.set(word, (counts.get(word) ?? 0) + 1);
    words.set(file, counts);
    for (const word of counts.keys()) holders.set(word, (holders.get(word) ?? 0) + 1);
  }
  return [...sources].filter(([file]) => isJs(file)).flatMap(([file, text]) => [...codeOnly(text, { strings: false }).matchAll(EXPORT_RE)]
    .map((m) => m[1]).filter((name) => words.get(file).get(name) === 1 && holders.get(name) === 1).map((name) => `${file} ${name}`));
}

test("экспорт без потребителей в продукте — удалить вместе с тестом на него; нужные тестам — списком с причиной", () => {
  const files = [...productFiles((f) => /\.(mjs|js|cjs|ps1|psm1|cmd|sh|html|iss)$/.test(f) && !VENDORED(f)), ...workflowFiles()];
  const dead = deadExports(new Map(files.map((f) => [f, source(f)])));
  assert.deepEqual(dead.filter((entry) => !TEST_ONLY_EXPORTS.has(entry)), [], "мёртвый экспорт (docs/ЭТАЛОН-КОДА.md, «Размер и форма модулей»)");
  assert.deepEqual([...TEST_ONLY_EXPORTS.keys()].filter((entry) => !dead.includes(entry)), [], "исключение больше не нужно — убрать строку");
  // Негатив-контроль: только объявлен, назван в комментарии, перечислен в чужом export { … } — мёртв.
  assert.deepEqual(deadExports(new Map([
    ["a.mjs", "export const gone = 1;\nexport function own() {}\nown();\nexport const used = 2;\nexport const dynamic = 3;\nexport class Listed {}\n"],
    ["b.mjs", 'import { used } from "./a.mjs"; // gone\nexport { Listed } from "./a.mjs";\nexport const fromPs = (await import("./a.mjs")).dynamic;\n'],
    ["c.ps1", "node -e 'import(\"./b.mjs\").then((m) => m.fromPs)'"],
  ])), ["a.mjs gone", "a.mjs Listed"]);
});

// Лишний экспорт: имя нужно только своему файлу (его нет ни в одном другом файле, включая тесты), или
// файл отдаёт дальше чужое имя, а в продукте его отсюда никто не берёт (тест берёт у родного модуля).
// Сверяются имена, как и выше: совпало с чужим — пропускается, нужное лишним не назовут. Старые —
// числом на файл, только уменьшаются.
const EXTRA_EXPORTS = new Map(Object.entries({
  "console-core/service/fleet.mjs": 1,
  "console-core/service/service.mjs": 2,
  "console-core/service/sleep.mjs": 1,
  "desktop/tray-menu.mjs": 2,
  "shell/answers.mjs": 1,
}));
const bracedNames = (list) => list.split(",").map((part) => part.trim()).filter(Boolean).map((part) => part.split(/\s+as\s+/).pop());

/** Лишние экспорты: product и tests — Map «файл → текст». Возвращает «файл имя». */
export function extraExports(product, tests = new Map()) {
  const code = new Map([...product, ...tests].map(([file, text]) => [file, isJs(file) ? codeOnly(text, { strings: false }) : text]));
  const words = new Map([...code].map(([file, text]) => [file, new Set(text.match(/[A-Za-z_$][\w$]*/g) ?? [])]));
  const neededBy = (files, file, name) => files.some((other) => other !== file && words.get(other).has(name));
  const everywhere = [...code.keys()];
  return [...product.keys()].filter(isJs).flatMap((file) => {
    const text = code.get(file);
    const own = [...text.matchAll(EXPORT_RE)].map((m) => m[1]).filter((name) => !neededBy(everywhere, file, name));
    const imported = new Set([...text.matchAll(/^import\s[^;"']*?\{([^}]*)\}\s*from/gm)].flatMap((m) => bracedNames(m[1])));
    const passed = [...text.matchAll(/^export\s*\{([^}]*)\}(\s*from)?/gm)].flatMap((m) => bracedNames(m[1]).filter((name) => m[2] || imported.has(name)));
    const callers = passed.length ? [...product.keys()].filter((other) => code.get(other).includes(posix.basename(file))) : [];
    return [...own, ...passed.filter((name) => !neededBy(callers, file, name))].map((name) => `${file} ${name}`);
  });
}

test("лишний экспорт — убрать слово export или повтор чужого имени; старые — храповиком", () => {
  const files = (pick) => new Map(repoFiles(pick).filter((f) => !VENDORED(f)).map((f) => [f, source(f)]));
  const product = files((f) => /\.(mjs|js|cjs|ps1|psm1|cmd|sh|html|iss|rs)$/.test(f) && !f.startsWith("tests/"));
  for (const f of workflowFiles()) product.set(f, source(f));
  const extra = extraExports(product, files((f) => /^tests\/.+\.(mjs|js|cjs|ps1)$/.test(f)));
  const found = new Map();
  for (const entry of extra) { const file = entry.split(" ")[0]; found.set(file, (found.get(file) ?? 0) + 1); }
  const { grew, stale } = ratchet(found, EXTRA_EXPORTS);
  assert.deepEqual(grew, [], `экспортируется только то, что зовут снаружи (docs/ЭТАЛОН-КОДА.md, «Размер и форма модулей»): ${extra.filter((entry) => grew.some((g) => g.startsWith(`${entry.split(" ")[0]}:`))).join(", ")}`);
  assert.deepEqual(stale, [], "лишний экспорт убрали — поправить EXTRA_EXPORTS");
  // Негатив-контроль: нужно только своему файлу; повтор, который берёт только тест, — лишние.
  // Нужное тесту, сценарию PowerShell и через динамический импорт — нет.
  assert.deepEqual(extraExports(new Map([
    ["a.mjs", "export const inner = 1;\nexport const forTest = inner;\nexport const forPs = 2;\nexport const late = 3;\n"],
    ["b.mjs", 'import { late, forPs } from "./a.mjs";\nexport { forTest } from "./a.mjs";\nexport { late, forPs };\n'],
    ["c.mjs", 'const { late } = await import("./b.mjs"); // forPs\n'],
    ["d.ps1", "node -e 'import(\"./a.mjs\").then((m) => m.forPs)'"],
  ]), new Map([["tests/t.mjs", 'import { forTest } from "../b.mjs";']])), ["a.mjs inner", "b.mjs forTest", "b.mjs forPs"]);
});

// --- 13. дневник в комментариях -----------------------------------------------------------------
//
// «Комментарий — о коде, какой он сейчас»: когда, кто и почему правил — в git. Признак дневника —
// полная дата в комментарии (ДД.ММ.ГГГГ, ГГГГ-ММ-ДД). Не дневник: момент с часом (2026-09-03T04:30
// или через пробел), часть имени файла и версия протокола. Дата без года неотличима от номера
// версии, имена и «раньше было» — ревью.
const DIARY_DATE = /(?<![\w.-])(?<!version[\s:"'`]{1,3})(?:\d{1,2}\.\d{2}\.20\d\d|20\d\d-\d\d-\d\d)(?![\w-]|\.\w|\s\d{1,2}:\d\d)/;
// PowerShell и Rust: # и <# #>, // и /* */ (в PowerShell — внутри вложенного C#).
const PS_COMMENT = /<#[\s\S]*?#>|(?:^|\s)#.*|(?:^|[\s;{}(),])\/\/.*|\/\*[\s\S]*?\*\//gm;
const RUST_COMMENT = /(?:^|[\s;{}(),])\/\/.*|\/\*[\s\S]*?\*\//gm;
const DIARY_DATES = new Map(Object.entries({
  // Текст модуля вшивается в Telegram-плагин: правка комментария сменила бы вставку у всех.
  "console-core/telegram-content.mjs": 1,
  // Дата — пример формата или условие проверки: перевод часов, пропущенный день, день недели.
  "codex-bridge/schedule-runner.mjs": 1,
  "panel/agent-panel-timers.ps1": 1,
  "tests/test-cron-schedule.mjs": 1,
  "tests/test-timer-words.mjs": 1,
  "tests/test-usage-limit.mjs": 1,
  "tests/test-web-dash.mjs": 1,
  // Старые.
  "console-core/service/restart-policy.mjs": 1,
  "console-core/service/service.mjs": 1,
  "console-core/service/sleep.mjs": 1,
  "desktop/main.mjs": 3,
  "desktop/server-watch.mjs": 1,
  "desktop/tray-menu.mjs": 3,
  "panel/wake-agent.ps1": 2,
}));

/** Комментарии файла одним текстом. В JS — разбором: «//» в строке или шаблоне — не комментарий. */
function commentsOf(file, text) {
  if (isPs(file) || isRust(file)) return (text.match(isPs(file) ? PS_COMMENT : RUST_COMMENT) ?? []).join("\n");
  const comments = [];
  codeOnly(text, { comments });
  return comments.join("\n");
}
/** Сколько строк комментариев с датой. */
export const diaryDates = (file, text) => commentsOf(file, text).split("\n").filter((line) => DIARY_DATE.test(line)).length;

test("дата правки или замера в комментарии — в git, а не в коде; старые — храповиком", () => {
  const files = repoFiles((f) => (isJs(f) || isPs(f) || isRust(f)) && !VENDORED(f));
  const found = new Map(files.map((f) => [f, diaryDates(f, source(f))]).filter(([, n]) => n));
  const { grew, stale } = ratchet(found, DIARY_DATES);
  assert.deepEqual(grew, [], "дата в комментарии: оставить причину и число замера, дату убрать (docs/ЭТАЛОН-КОДА.md)");
  assert.deepEqual(stale, [], "дат стало меньше — поправить число в DIARY_DATES");
  const day = "30.11.2026";
  const iso = "2026-11-30";
  for (const text of [`// решено ${day}`, `//${day}`, `/// ${iso}`, `/* (${day}) */`, `x(); /* ${iso} */`, `/**\n * проверка ${day}\n */`, `const u = "https://a/b"; // с ${day}`]) {
    assert.equal(diaryDates("a.mjs", text), 1, text);
    if (!text.includes("https")) assert.equal(diaryDates("a.rs", text), 1, `rs: ${text}`);
  }
  for (const text of [`# замер ${day}`, `#${iso}`, `<#\nрешено\n${day}\n#>`, `$x = 1 <# ${iso} #>`, `  // ${day} в C#`]) assert.equal(diaryDates("a.ps1", text), 1, text);
  for (const text of [
    `const at = "${day}"; const s = "// ${day}";`, `// вид ${iso}T04:30:00Z, версия 1.11.2026.4`, `// журнал chat-${iso}.jsonl и ${iso}.log`,
    "// anthropic-version 2023-06-01", "// anthropic-version: 2023-06-01", `// срок «${day} 18:00», «${iso} 17:05»`, "// Ubuntu 22.04, срок «31.10 15:00»",
  ]) assert.equal(diaryDates("a.mjs", text), 0, text);
});
