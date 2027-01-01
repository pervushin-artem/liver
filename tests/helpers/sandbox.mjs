// Песочница тестов Node: грузится до самого теста (node --import ./tests/helpers/sandbox.mjs
// --test …; так идут шаги «Node tests» в .github/workflows/checks.yml и tools/portable-tests.mjs).
//
// 1. Каждый процесс теста получает свои временные каталоги панели: все переменные путей
//    AGENT_CONSOLE_* (SANDBOX_PATHS) ведут внутрь новой папки в системном TEMP. Тест, который
//    забыл задать свой каталог панели, пишет туда, а не в живые данные машины. Другие указатели
//    на живое (CODEX_HOME, TELEGRAM_STATE_DIR сессии агента, профиль) песочница не трогает:
//    их снимают tests/fixtures/clean-agent-env.mjs и tests/helpers/clean-machine.mjs. Значения ставятся
//    всегда, а не «если не заданы»: у агента панели они ведут в живое, а унаследованная от
//    процесса-запускателя песочница была бы общей у всех файлов тестов.
// 2. На выходе — проверка: настоящий каталог данных (каталог консоли, каталоги агентов,
//    секретари, папка Liver на рабочем столе, прежние места), которого до теста не было,
//    появился — тест красный. Каталоги, которые уже были, не сверяются: на машине
//    разработчика в них пишет работающая панель, и отличить её запись от записи теста нельзя;
//    на чистой машине CI их нет, и там проверка полная.
// 3. Панель не запускается через задачу Планировщика заданий (LIVER_ELEVATION=off,
//    console-core/elevation.mjs): тесты не трогают задачи этой машины.
// 4. Песочница убирается на выходе. Не убралась — предупреждение (держит файл живой потомок).
// 5. Вывод самого теста в stdout (console.log, process.stdout.write) уходит в stderr. stdout
//    процесса теста — канал отчёта node --test: сообщения v8.serialize подряд, и разборщик Node 22
//    (FileTest в internal/test_runner/runner) ищет чужой текст только перед первым сообщением
//    куска. Текст между двумя сообщениями одного куска он читает как сообщение и падает «Unable
//    to deserialize cloned data due to invalid or unsupported version» — весь файл красный, хотя
//    проверки прошли (test-codex-inbound.mjs на Linux и macOS: мост пишет «[голос] …»). Отчёт
//    (куски с заголовком v8 0xFF 0x0F) идёт в stdout как прежде. Только в процессе файла теста
//    (NODE_TEST_CONTEXT=child-v8 и главный модуль test-*.mjs): потомки теста, унаследовавшие
//    переменную, и их stdout, который тест читает, не трогаются.
// 6. Проверки закончились, а процесс файла теста не выходит дольше HELD_MS — файл красный. Держит
//    забытое: таймер срока, который не снят, вопрос без ответа, незакрытый сервер. Проверки от этого
//    зелёные, а прогон ждёт по часам. В сообщении — что держало (process.getActiveResourcesInfo).
// 7. Процесс файла теста не ходит в настоящий Telegram: fetch к api.telegram.org — отказ сети сразу
//    и красный файл. Продукт такой отказ переживает молча (имя собеседника, отметка «печатает»),
//    поэтому неподменённый запрос видно только здесь. Тест подменяет fetch или сам метод.
//
// Тест задаёт свои значения поверх, как и прежде: песочница — страховка, а не замена.
// tests/fixtures/clean-agent-env.mjs снимает и её переменные (они AGENT_*): такие тесты сами
// строят окружение целиком, проверка на выходе (2) остаётся.

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Serializer } from "node:v8";

/** Переменные путей панели → имя внутри песочницы. */
export const SANDBOX_PATHS = Object.freeze({
  AGENT_CONSOLE_HOME: "panel",
  AGENT_CONSOLE_SECRETARY_HOME: "secretary",
  AGENT_CONSOLE_CLAUDE_CHANNELS: "claude",
  AGENT_CONSOLE_CODEX_CHANNELS: "codex",
  AGENT_CONSOLE_CLAUDE_JSON: "claude.json",
  AGENT_CONSOLE_PLUGIN_HOME: "plugin-home",
  AGENT_CONSOLE_VOICE_DIR: "voice",
});
/** Корень песочницы этого процесса (для потомков и разбора упавшего теста). */
export const SANDBOX_ENV = "LIVER_TEST_SANDBOX";

/** Настоящие каталоги данных для окружения env (без подмен AGENT_CONSOLE_*). */
export async function realDataRoots(env) {
  const base = Object.fromEntries(Object.entries(env).filter(([name]) => !Object.hasOwn(SANDBOX_PATHS, name)));
  const paths = await import("../../console-core/paths.mjs");
  const roots = new Set();
  const add = (fn) => { try { const dir = fn(); if (dir) roots.add(resolve(dir)); } catch { /* место не вычисляется — нечего сверять */ } };
  add(() => paths.consoleHome(base));
  add(() => paths.secretaryRoot(base));
  add(() => paths.claudeChannelsRoot(base));
  add(() => paths.codexChannelsRoot(base));
  add(() => paths.liverDataTarget(base));
  for (const dir of Object.values(paths.legacyDataDirs(base))) roots.add(resolve(dir));
  return [...roots].sort();
}

/**
 * Каталоги, которых не было (before — снимок missing), а теперь есть. Прежний каталог панели
 * только с папкой run — не данные: там сокеты замков мостов на Linux и macOS
 * (console-core/platform/posix-lease.mjs, всегда в настоящем профиле).
 */
export function createdRoots(missing, exists = existsSync, list = readdirSync) {
  return missing.filter((dir) => {
    if (!exists(dir)) return false;
    try { return list(dir).join() !== "run"; } catch { return true; }
  });
}

/** Поставить песочницу в env: новая папка, все пути — внутрь неё. Возвращает корень. */
export function enterSandbox(env = process.env) {
  const root = mkdtempSync(join(tmpdir(), "liver-test-sandbox-"));
  env[SANDBOX_ENV] = root;
  for (const [name, part] of Object.entries(SANDBOX_PATHS)) env[name] = join(root, part);
  env.LIVER_ELEVATION = "off";
  return root;
}

// --- при загрузке ----------------------------------------------------------------------

const original = { ...process.env };
const roots = await realDataRoots(original);
const missing = roots.filter((dir) => !existsSync(dir));
const sandbox = enterSandbox(process.env);

/** Заголовок v8.serialize этой версии Node (0xFF и номер формата, в Node 22 — 0x0F). */
const V8_HEADER = (() => { const s = new Serializer(); s.writeHeader(); return s.releaseBuffer(); })();
/** Кусок отчёта node --test: сообщение v8.serialize начинается заголовком V8_HEADER. */
export const isReportChunk = (chunk) => chunk instanceof Uint8Array && chunk.length >= V8_HEADER.length && V8_HEADER.every((byte, i) => chunk[i] === byte);

/** Процесс файла теста под node --test (не потомок теста и не сам запускатель). */
export const isTestFileProcess = (env = process.env, argv = process.argv) => env.NODE_TEST_CONTEXT === "child-v8" && /^test-.*\.mjs$/.test(basename(String(argv[1] ?? "")));

/** stdout процесса теста: отчёт — как есть, остальное — в stderr (пункт 5). */
export function keepReportChannel(stdout = process.stdout, stderr = process.stderr) {
  const write = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => (isReportChunk(chunk) ? write(chunk, ...rest) : stderr.write(chunk, ...rest));
}

/** Сколько процесс файла теста может не выходить после последней проверки (пункт 6). */
const HELD_MS = Number(process.env.LIVER_TEST_HELD_MS) || 10_000;
const faults = [];

/** Пункт 6: срок идёт от последнего куска отчёта; сработал и нового куска до выхода нет — держали зря. */
function watchHeldExit() {
  const write = process.stdout.write.bind(process.stdout);
  let timer = null;
  let held = null;
  process.stdout.write = (chunk, ...rest) => {
    if (isReportChunk(chunk)) {
      clearTimeout(timer);
      held = null;
      timer = setTimeout(() => { held = process.getActiveResourcesInfo(); }, HELD_MS);
      timer.unref();
    }
    return write(chunk, ...rest);
  };
  // Первый beforeExit — раньше, чем node:test допишет итог файла: его куски срок не сбросят.
  process.once("beforeExit", () => {
    if (held) faults.push(`проверки закончились, а процесс теста не выходил дольше ${HELD_MS / 1000} с. Держало: ${held.join(", ") || "неизвестно"}. Снимите таймер, ответьте на запрос, закройте сервер (docs/РАЗРАБОТКА.md, «Уборка за тестом»)`);
  });
}

/** Пункт 7: запрос к настоящему Telegram — отказ сети и строка к выходу (без адреса: в нём токен). */
function refuseTelegram() {
  const real = globalThis.fetch;
  let refused = false;
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!/^https?:\/\/api\.telegram\.org(?:[:/]|$)/i.test(url)) return real(input, init);
    if (!refused) faults.push(`запрос к настоящему Telegram (${url.split(/[/?]/).at(-1)}): подмените fetch или метод, который его шлёт`);
    refused = true;
    return Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("тесты не ходят в Telegram"), { code: "ENETUNREACH" }) }));
  };
}

if (isTestFileProcess()) {
  keepReportChannel();
  watchHeldExit();
  refuseTelegram();
}

process.on("exit", () => {
  for (const fault of faults) process.stderr.write(`\n[sandbox] ${fault}\n`);
  if (faults.length) process.exitCode = 1;
  const touched = createdRoots(missing);
  if (touched.length) {
    process.stderr.write(`\n[sandbox] пока шёл тест, появился настоящий каталог данных (docs/ЭТАЛОН-КОДА.md, «Тесты не трогают живые данные»):\n${touched.map((d) => `  ${d}`).join("\n")}\n`);
    process.exitCode = 1;
  }
  try { rmSync(sandbox, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch (error) {
    process.stderr.write(`[sandbox] песочница не убрана: ${sandbox}: ${error.message}\n`);
  }
});
