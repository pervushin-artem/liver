// Правила эталона кода (docs/ЭТАЛОН-КОДА.md), которые проверяются по исходникам:
//   1. направления зависимостей между слоями — по импортам всех файлов JS;
//   2. кодировки: PowerShell с не-ASCII — UTF-8 с BOM, файлы для Node — без BOM;
//   3. наборы PowerShell убирают временные папки через Remove-TestTempDir, а не молча.
//
// Отступления, которые ещё не исправлены, записаны здесь же списком исключений, у каждого —
// причина. Список только сокращается: запись, которая больше ничего не находит, — ошибка.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Каталоги не из репозитория: библиотеки, установленные копии программ, сборки.
const SKIP = new Set(["node_modules", "runtime", "dist"]);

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
    || /^console-core\/model-server\/(daemon|engine|guard)\.mjs$/.test(f)
    || /^(panel|agents)\//.test(f)],
  ["ядро", (f) => f.startsWith("console-core/")],
  ["мосты", (f) => /^(claude-router|codex-bridge|secretary-bridge)\//.test(f)],
  ["страница", (f) => f.startsWith("web-panel/public/")],
  ["веб-сервер", (f) => f.startsWith("web-panel/")],
  ["оболочка", (f) => f.startsWith("desktop/")],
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
  { from: "console-core/accounts.mjs", to: "codex-bridge/codex-binary.mjs", why: "поиск программы codex лежит в мосте Codex; его место — console-core/platform/" },
  { from: "console-core/agent-lease.mjs", to: "codex-bridge/posix-lease.mjs", why: "замок POSIX лежит в мосте Codex; его место — ядро" },
  { from: "console-core/durable-schedule.mjs", to: "codex-bridge/cron-schedule.mjs", why: "разбор cron лежит в мосте Codex; его место — ядро" },
  { from: "console-core/isolation.mjs", to: "codex-bridge/sandbox-profile.mjs", why: "перечень каталогов песочницы лежит в мосте Codex; его место — ядро (изоляция)" },
  { from: "console-core/platform/endpoint.mjs", to: "codex-bridge/posix-lease.mjs", why: "замок POSIX лежит в мосте Codex; его место — ядро" },
  { from: "console-core/timers.mjs", to: "codex-bridge/cron-schedule.mjs", why: "разбор cron лежит в мосте Codex; его место — ядро" },
  { from: "console-core/timers.mjs", to: "codex-bridge/schedule-store.mjs", why: "хранилище расписаний лежит в мосте Codex; его место — ядро" },
  { from: "console-core/update.mjs", to: "install/install-desktop.mjs", why: "поиск и закрытие программы Liver лежат в установщике; их место — ядро" },
  { from: "claude-router/router.mjs", to: "codex-bridge/bridge-log.mjs", why: "журнал моста — общий код в мосте Codex; его место — ядро" },
  { from: "claude-router/router.mjs", to: "codex-bridge/bridge-instance-lease.mjs", why: "замок экземпляра моста — общий код в мосте Codex; его место — ядро" },
  { from: "claude-router/router.mjs", to: "codex-bridge/outbound-file-snapshot.mjs", why: "правила исходящих файлов — общий код Telegram в мосте Codex; его место — ядро" },
  { from: "claude-router/router.mjs", to: "codex-bridge/voice-transcriber.mjs", why: "распознавание голоса — общий код в мосте Codex; его место — ядро" },
  { from: "claude-router/computer.mjs", to: "install/install-desktop.mjs", why: "поиск Electron лежит в установщике; его место — ядро" },
  { from: "claude-router/pdf-render.mjs", to: "install/install-desktop.mjs", why: "поиск Electron лежит в установщике; его место — ядро" },
  { from: "codex-bridge/agent-send-file.mjs", to: "claude-router/session-runner.mjs", why: "запуск сессии — общий код в роутере Claude; его место — ядро" },
  { from: "codex-bridge/bridge.mjs", to: "claude-router/chat-profiles.mjs", why: "профили чатов — общий код Telegram в роутере Claude; его место — ядро" },
  { from: "codex-bridge/bridge.mjs", to: "claude-router/loop-guard.mjs", why: "защита от петель ботов — общий код Telegram в роутере Claude; его место — ядро" },
  { from: "codex-bridge/bridge.mjs", to: "claude-router/owner-history.mjs", why: "история владельца — общий код Telegram в роутере Claude; его место — ядро" },
  { from: "codex-bridge/bridge.mjs", to: "claude-router/pdf-render.mjs", why: "печать PDF — общий код в роутере Claude; его место — ядро" },
  { from: "codex-bridge/bridge.mjs", to: "claude-router/video-meta.mjs", why: "замер видео — общий код в роутере Claude; его место — ядро" },
  { from: "codex-bridge/computer-tools.mjs", to: "claude-router/computer.mjs", why: "управление компьютером — общий код в роутере Claude; его место — ядро" },
  { from: "secretary-bridge/schedule.mjs", to: "codex-bridge/cron-schedule.mjs", why: "часовые пояса — общий код в мосте Codex; его место — ядро" },
  { from: "install/setup.mjs", to: "codex-bridge/codex-binary.mjs", why: "поиск программы codex лежит в мосте Codex; его место — console-core/platform/" },
  { from: "install/move-app-to-liver.mjs", to: "web-panel/open.mjs", why: "запуск панели после переноса — код веб-сервера; общее — в ядро" },
  { from: "install/move-to-liver.mjs", to: "web-panel/settings.mjs", why: "настройки панели лежат у веб-сервера; их место — ядро" },
  { from: "web-panel/open.mjs", to: "install/install-desktop.mjs", why: "поиск программы Liver лежит в установщике; его место — ядро" },
  { from: "web-panel/open.mjs", to: "install/move-to-projects.mjs", why: "раскладка по проектам лежит в установщике; её место — ядро" },
  { from: "web-panel/server.mjs", to: "install/install-desktop.mjs", why: "поиск программы Liver лежит в установщике; его место — ядро" },
  { from: "web-panel/server.mjs", to: "install/move-to-projects.mjs", why: "раскладка по проектам лежит в установщике; её место — ядро" },
];

test("слои: каждый файл кода — в одном слое, ядро и службы различаются по пути", () => {
  assert.equal(layerOf("console-core/paths.mjs"), "ядро");
  assert.equal(layerOf("console-core/platform/programs.mjs"), "ядро");
  assert.equal(layerOf("console-core/launch-plan.mjs"), "ядро", "план запуска — расчёт, не лаунчер");
  assert.equal(layerOf("console-core/model-server/index.mjs"), "ядро", "клиент сервера моделей — ядро");
  for (const f of ["console-core/service/service.mjs", "console-core/launch-codex.mjs", "console-core/launcher.mjs", "console-core/model-server/daemon.mjs"]) assert.equal(layerOf(f), "службы", f);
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
  assert.equal(edgeProblem("console-core/launch-codex.mjs", "codex-bridge/codex-binary.mjs"), null, "лаунчер грузит свой мост");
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

// Сервер панели в тесте — на чистой машине (tests/helpers/clean-machine.mjs): иначе он видит
// аккаунты, профиль, данные, железо и метки версий компьютера, где его запустили, и у
// разработчика проверяет не то, что в CI. Список ещё не переведённых только сокращается.
const PANEL_SERVER_NOT_CLEAN = new Map(Object.entries({
  "tests/test-activity-feed.mjs": "профиль — временный USERPROFILE, подмены аккаунтов и обновлений ещё не переведены на помощника",
  "tests/test-agent-history.mjs": "то же",
  "tests/test-agent-probe.mjs": "окружение — process.env с временными каталогами панели, помощник ещё не подключён",
  "tests/test-chat-view.mjs": "профиль — временный USERPROFILE, помощник ещё не подключён",
  "tests/test-codex-registry.mjs": "то же",
  "tests/test-computer-lease.mjs": "то же",
  "tests/test-deepseek.mjs": "окружение — process.env с временными каталогами панели, помощник ещё не подключён",
  "tests/test-engines.mjs": "профиль — временный USERPROFILE, помощник ещё не подключён",
  "tests/test-model-import.mjs": "окружение — process.env с временными каталогами панели, помощник ещё не подключён",
  "tests/test-model-install.mjs": "то же",
  "tests/test-move-progress.mjs": "профиль — временный USERPROFILE, помощник ещё не подключён",
  "tests/test-move-to-projects.mjs": "свой временный профиль с папкой Liver (раскладка по проектам), аккаунты и обновления ещё не подменены",
  "tests/test-voice-runtime.mjs": "окружение — process.env с временными каталогами панели, помощник ещё не подключён",
}));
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
