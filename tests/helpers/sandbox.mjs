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
//
// Тест задаёт свои значения поверх, как и прежде: песочница — страховка, а не замена.
// tests/fixtures/clean-agent-env.mjs снимает и её переменные (они AGENT_*): такие тесты сами
// строят окружение целиком, проверка на выходе (2) остаётся.

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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

process.on("exit", () => {
  const touched = createdRoots(missing);
  if (touched.length) {
    process.stderr.write(`\n[sandbox] пока шёл тест, появился настоящий каталог данных (docs/ЭТАЛОН-КОДА.md, «Тесты не трогают живые данные»):\n${touched.map((d) => `  ${d}`).join("\n")}\n`);
    process.exitCode = 1;
  }
  try { rmSync(sandbox, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch (error) {
    process.stderr.write(`[sandbox] песочница не убрана: ${sandbox}: ${error.message}\n`);
  }
});
