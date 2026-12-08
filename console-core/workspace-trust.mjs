// Доверие Claude Code к рабочей папке проекта из реестра.
//
// Зачем. В папке, которой Claude Code ещё не доверяют, он при старте показывает
// диалог «Is this a project you created or one you trust?» и ждёт клавишу. Агент
// панели живёт в фоновой вкладке, а владелец работает удалённо — диалог никто не
// видит, агент молча висит (так и было с первым агентом нового проекта). Решение
// владельца 02.11.2026: панель сама отмечает доверенной рабочую папку проекта,
// заведённого в реестре, — проекты попадают туда только по его просьбе.
//
// Где Claude Code хранит доверие: %USERPROFILE%\.claude.json (или
// %CLAUDE_CONFIG_DIR%\.claude.json), projects["C:/путь/к/папке"].hasTrustDialogAccepted.
// Ключ — путь с прямыми слэшами и заглавной буквой диска: так его пишет сам Claude
// Code, запущенный из PowerShell (Set-Location поднимает букву диска), — сверено с
// уже доверенными папками владельца.
//
// Файл — живое состояние: его переписывает КАЖДАЯ работающая сессия Claude Code.
// Поэтому запись — минимальное слияние, а не «прочитал, поправил, сохранил»:
// - перечитать непосредственно перед записью и менять ОДИН ключ (запись проекта
//   заводится только с этим ключом, если её нет);
// - текст обязан разбираться и собираться обратно байт-в-байт (JSON.stringify с
//   отступом 2, как пишет Claude Code), иначе не пишем вовсе: так переписывание
//   гарантированно не меняет ничего, кроме нашего ключа (большие числа, порядок,
//   форматирование);
// - атомарно: временный файл рядом + переименование;
// - прямо перед переименованием файл перечитывается: изменился — начинаем заново
//   с новым содержимым; после — перечитывается и ключ проверяется;
// - ключ уже true — не пишем ничего.
//
// Границы (что НЕ доверяется никогда): путь не из реестра (путь аргументом не
// принимается вовсе — только id агента или проекта), несуществующая папка, корень
// диска, профиль пользователя и всё, что его содержит (C:\Users): доверие у Claude
// Code наследуется вложенными папками, и такая отметка доверяла бы всему профилю.

import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

import { loadConfig } from "./config.mjs";
import { stripBom } from "./fsutil.mjs";
import { configPath } from "./paths.mjs";
import { isPathWithin } from "./platform/paths.mjs";

const MAX_ATTEMPTS = 6;

/** Где Claude Code хранит доверие к папкам. AGENT_CONSOLE_CLAUDE_JSON — для тестов. */
export function claudeJsonPath(env = process.env) {
  const override = String(env.AGENT_CONSOLE_CLAUDE_JSON ?? "").trim();
  if (override) return resolve(override);
  const configDir = String(env.CLAUDE_CONFIG_DIR ?? "").trim();
  if (configDir) return join(resolve(configDir), ".claude.json");
  return join(env.USERPROFILE || homedir(), ".claude.json");
}

/**
 * Ключ папки в projects{} без хвостового слэша. На Windows — прямые слэши и заглавная буква
 * диска. На Linux и macOS обратный слэш — обычный знак имени: замена дала бы ключ другой папки.
 */
export function trustKey(dir, platform = process.platform) {
  // resolve сам убирает хвостовой слэш у всего, кроме корня.
  if (platform !== "win32") return posix.resolve(dir);
  return win32.resolve(dir).replace(/\\/g, "/").replace(/^([a-z]):/, (_, d) => `${d.toUpperCase()}:`);
}

/** Почему папке нельзя доверять; пустая строка — можно. */
export function trustRefusal(dir, env = process.env) {
  if (!String(dir ?? "").trim()) return "у проекта нет рабочей папки";
  const full = resolve(dir);
  if (parse(full).root.replace(/[\\/]+$/, "").toLowerCase() === full.replace(/[\\/]+$/, "").toLowerCase()) {
    return `${full} — корень диска, ему не доверяем`;
  }
  const profile = env.USERPROFILE || homedir();
  if (profile && isPathWithin(profile, full)) {
    return `${full} — профиль пользователя или папка над ним, ей не доверяем (доверие наследуют все вложенные папки)`;
  }
  if (!existsSync(full)) return `папки ${full} нет`;
  if (!statSync(full).isDirectory()) return `${full} — не папка`;
  return "";
}

/** Рабочая папка проекта агента (или самого проекта) — только из реестра. */
export function registryWorkDir(config, { agentId = "", projectId = "" } = {}) {
  if (!config) return { problem: "нет реестра агентов" };
  let pid = projectId;
  if (agentId) {
    const agent = config.agents.find((a) => a.id === agentId);
    if (!agent) return { problem: `в реестре нет агента ${agentId}` };
    pid = agent.project;
  }
  const project = config.projects.find((p) => p.id === pid);
  if (!project) return { problem: `в реестре нет проекта ${pid || "(не задан)"}` };
  return { project, workDir: project.workDir };
}

function readState(path) {
  const raw = readFileSync(path, "utf8");
  const body = stripBom(raw);
  const trimmed = body.replace(/\s+$/, "");
  let data;
  try {
    data = JSON.parse(trimmed);
  } catch (error) {
    return { raw, problem: `${path} не разбирается как JSON (${error.message}) — не трогаю` };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { raw, problem: `${path}: не объект — не трогаю` };
  if (JSON.stringify(data, null, 2) !== trimmed) {
    return { raw, problem: `${path} не собирается обратно байт-в-байт — переписывать не буду, чтобы не изменить чужие данные` };
  }
  return { raw, data, prefix: raw.slice(0, raw.length - body.length), suffix: body.slice(trimmed.length) };
}

export function isKeyTrusted(data, key) {
  const projects = data?.projects;
  return Boolean(projects && typeof projects === "object" && projects[key]?.hasTrustDialogAccepted === true);
}

/**
 * Отметить рабочую папку проекта доверенной. Вход — только id агента или проекта.
 * beforeCommit — только для тестов: зовётся между записью временного файла и
 * последней сверкой, чтобы проверить гонку с другой сессией исполнением.
 * Возвращает { state, message, key, workDir, path }, state:
 *   already — уже доверена, файл не тронут; trusted — отмечена сейчас;
 *   would-trust — dryRun, отметили бы; refused — папке не доверяем (причина в message);
 *   skipped — запись неуместна (тестовый каталог консоли без своего .claude.json,
 *   нет файла Claude Code); error — не получилось (файл не разобран, гонка не сошлась).
 */
export function ensureProjectTrusted({ agentId = "", projectId = "", env = process.env, dryRun = false, attempts = MAX_ATTEMPTS, beforeCommit = null } = {}) {
  const path = claudeJsonPath(env);
  const out = (state, message, extra = {}) => ({ state, message, path, ...extra });
  let config;
  try {
    config = loadConfig(configPath(env));
  } catch (error) {
    return out("error", error.message);
  }
  const found = registryWorkDir(config, { agentId, projectId });
  if (found.problem) return out("refused", found.problem);
  const workDir = found.workDir;
  const refusal = trustRefusal(workDir, env);
  if (refusal) return out("refused", refusal, { workDir });
  const key = trustKey(workDir);
  // Каталог консоли подменён (тесты), а файл Claude Code — нет: временный реестр
  // не вправе раздавать доверие в настоящем профиле.
  if (String(env.AGENT_CONSOLE_HOME ?? "").trim() && !String(env.AGENT_CONSOLE_CLAUDE_JSON ?? "").trim()) {
    return out("skipped", "каталог консоли подменён, а AGENT_CONSOLE_CLAUDE_JSON не задан — настоящий .claude.json не трогаю", { key, workDir });
  }
  if (!existsSync(path)) return out("skipped", `нет ${path} — Claude Code ещё не запускался, доверие спросит он сам`, { key, workDir });

  for (let attempt = 0; attempt < attempts; attempt++) {
    const before = readState(path);
    if (before.problem) return out("error", before.problem, { key, workDir });
    if (isKeyTrusted(before.data, key)) {
      return out(attempt === 0 ? "already" : "trusted", attempt === 0 ? `папка ${key} уже доверена` : `папка ${key} отмечена доверенной`, { key, workDir });
    }
    if (dryRun) return out("would-trust", `папка ${key} была бы отмечена доверенной`, { key, workDir });

    const data = before.data;
    if (!data.projects || typeof data.projects !== "object" || Array.isArray(data.projects)) {
      if (data.projects !== undefined) return out("error", `${path}: projects — не объект, не трогаю`, { key, workDir });
      data.projects = {};
    }
    const entry = data.projects[key];
    if (entry && typeof entry === "object" && !Array.isArray(entry)) entry.hasTrustDialogAccepted = true;
    else if (entry === undefined) data.projects[key] = { hasTrustDialogAccepted: true };
    else return out("error", `${path}: запись проекта ${key} — не объект, не трогаю`, { key, workDir });

    const text = `${before.prefix}${JSON.stringify(data, null, 2)}${before.suffix}`;
    const tmp = `${path}.agent-console-${process.pid}-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, text, { encoding: "utf8" });
    try {
      if (beforeCommit) beforeCommit(attempt);
      // Последняя сверка перед подменой: другая сессия успела переписать файл —
      // наш текст собран из устаревшего, начинаем заново.
      if (readFileSync(path, "utf8") !== before.raw) continue;
      renameSync(tmp, path);
    } catch (error) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code)) return out("error", `${path}: ${error.message}`, { key, workDir });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (attempt + 1));
      continue;
    } finally {
      rmSync(tmp, { force: true });
    }
    // Проверка исполнением: перечитываем и ищем ключ. Нет его — файл переписали
    // между подменой и чтением, идём на следующий круг.
    const after = readState(path);
    if (!after.problem && isKeyTrusted(after.data, key)) return out("trusted", `папка ${key} отмечена доверенной`, { key, workDir });
  }
  return out("error", `${path} всё время меняется другими сессиями — доверие не отмечено за ${attempts} попыток`, { key, workDir });
}

/** Только чтение: доверена ли папка проекта агента (для панели). null — не узнать. */
export function isAgentWorkDirTrusted({ agentId, env = process.env } = {}) {
  try {
    const found = registryWorkDir(loadConfig(configPath(env)), { agentId });
    if (found.problem) return null;
    const path = claudeJsonPath(env);
    if (!existsSync(path)) return null;
    const state = readState(path);
    if (!state.data) {
      // Не собирается байт-в-байт — для записи помеха, для чтения нет.
      try { return isKeyTrusted(JSON.parse(stripBom(state.raw)), trustKey(found.workDir)); } catch { return null; }
    }
    return isKeyTrusted(state.data, trustKey(found.workDir));
  } catch {
    return null;
  }
}

// CLI: node console-core/workspace-trust.mjs ensure --agent <id> [--dry-run] [--json]
//      node console-core/workspace-trust.mjs check --agent <id>   → true | false | unknown
function main(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] ?? "" : "";
  };
  const agentId = flag("--agent");
  if (!agentId || !["ensure", "check"].includes(command)) {
    process.stderr.write("использование: workspace-trust.mjs ensure|check --agent <id> [--dry-run] [--json]\n");
    return 2;
  }
  if (command === "check") {
    const trusted = isAgentWorkDirTrusted({ agentId });
    process.stdout.write(`${trusted === null ? "unknown" : String(trusted)}\n`);
    return 0;
  }
  const result = ensureProjectTrusted({ agentId, dryRun: rest.includes("--dry-run") });
  // JSON только ASCII: Windows PowerShell 5.1 читает вывод node в кодировке консоли.
  if (rest.includes("--json")) process.stdout.write(`${JSON.stringify(result).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`);
  else process.stdout.write(`${result.state}: ${result.message}\n`);
  return result.state === "error" ? 1 : 0;
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (invokedDirectly) process.exitCode = main(process.argv.slice(2));
