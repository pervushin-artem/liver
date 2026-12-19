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

/**
 * Чем текст отличается от пересобранного — только вид отличия и номер строки, без самих
 * данных: причина попадает в журнал лаунчера, а в файле — настройки и история человека.
 */
/** Вид символа, который одна сторона экранирует, а другая пишет как есть, — без самого символа. */
function escapeKind(text, rebuilt, i) {
  const [escaped, plain, who] = text[i] === "\\" ? [text, rebuilt, "в файле"] : [rebuilt, text, "у JSON.stringify"];
  const sequence = escaped.slice(i, i + 6);
  const code = plain.codePointAt(i) ?? -1;
  const what = /^\\u[dD][89abAB]/.test(sequence) && code > 0xffff ? "символ вне BMP (эмодзи) парой \\uD8xx"
    : /^\\u[dD][89a-fA-F]/.test(sequence) ? "одиночная суррогатная половина"
    : code === 0x2028 || code === 0x2029 ? "U+2028/U+2029"
    : code >= 0 && code < 0x20 ? "управляющий символ"
    : code >= 0x7f ? "не-ASCII символ через \\u"
    : `«${sequence.slice(0, 2)}»`;
  return `${what} ${who}${/[A-F]/.test(sequence.slice(2)) ? ", заглавные hex" : ""}`;
}

export function roundTripDifference(text, rebuilt) {
  let i = 0;
  while (i < text.length && i < rebuilt.length && text[i] === rebuilt[i]) i++;
  const line = text.slice(0, i).split("\n").length;
  const a = text[i] ?? "", b = rebuilt[i] ?? "";
  const numeric = (c) => /[\d.eE+-]/.test(c);
  const kind = a === "\r" || b === "\r" ? "переводы строк CRLF"
    : /[\d.]/.test(text[i - 1] ?? "") && (numeric(a) || numeric(b)) ? "запись чисел"
    : /[ \t\n]/.test(a) || /[ \t\n]/.test(b) ? "отступы или пробелы"
    : a === "\\" || b === "\\" ? `экранирование символов: ${escapeKind(text, rebuilt, i)}`
    : "порядок или состав ключей";
  return `${kind}, строка ${line}`;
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
  const rebuilt = JSON.stringify(data, null, 2);
  // Не собирается байт-в-байт — целиком не переписываем, но правка одного ключа на месте
  // ещё возможна (trustedText): так и было на настоящем профиле, где часть строк записана
  // через \uXXXX (19.12.2026).
  const inexact = rebuilt === trimmed ? "" : `${path} не собирается обратно байт-в-байт (${roundTripDifference(trimmed, rebuilt)}) — переписывать не буду, чтобы не изменить чужие данные`;
  return { raw, data, inexact, prefix: raw.slice(0, raw.length - body.length), suffix: body.slice(trimmed.length) };
}

const KEY_FORMS = (key) => {
  const plain = JSON.stringify(key);
  const escape = (upper) => plain.replace(/[\u007f-\uffff]/g, (c) => { const hex = c.charCodeAt(0).toString(16).padStart(4, "0"); return `\\u${upper ? hex.toUpperCase() : hex}`; });
  return [...new Set([plain, escape(false), escape(true)])];
};

/**
 * Правка на месте: текст файла остаётся как есть, меняется только запись нашей папки
 * (новая — вставкой в начало projects, имеющаяся — флагом). Результат принимается, только
 * если разобранный он равен разобранному исходнику с одним этим ключом: иначе null.
 * Отступ — 2, как пишет Claude Code; другого вида файл просто не правится.
 */
export function trustedText(text, data, key) {
  const expected = structuredClone(data);
  if (!expected.projects || typeof expected.projects !== "object" || Array.isArray(expected.projects)) return null;
  const entry = expected.projects[key];
  // Новая запись встаёт первой в projects — и в ожидаемом, и в тексте: порядок сверяется тоже.
  if (entry === undefined) expected.projects = { [key]: { hasTrustDialogAccepted: true }, ...expected.projects };
  else if (entry && typeof entry === "object" && !Array.isArray(entry)) entry.hasTrustDialogAccepted = true;
  else return null;

  let next = null;
  if (entry === undefined) {
    const head = text.match(/\n {2}"projects": \{(\}|\r?\n)/g);
    if (head?.length !== 1) return null;
    const at = text.indexOf(head[0]) + head[0].indexOf("{") + 1;
    const nl = text.includes("\r\n") ? "\r\n" : "\n";
    const empty = head[0].endsWith("}");
    const item = `${nl}    ${JSON.stringify(key)}: {${nl}      "hasTrustDialogAccepted": true${nl}    }`;
    next = text.slice(0, at) + item + (empty ? `${nl}  ` : ",") + text.slice(at);
  } else {
    for (const form of KEY_FORMS(key)) {
      const open = text.indexOf(`\n    ${form}: {`);
      if (open < 0) continue;
      const close = text.indexOf("\n    }", open + 1);
      if (close < 0) return null;
      const block = text.slice(open, close);
      const flag = block.replace(/"hasTrustDialogAccepted": false/, '"hasTrustDialogAccepted": true');
      next = flag !== block ? text.slice(0, open) + flag + text.slice(close) : null;
      break;
    }
  }
  if (next === null) return null;
  try { return JSON.stringify(JSON.parse(stripBom(next))) === JSON.stringify(expected) ? next : null; } catch { return null; }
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
    // Не собирается байт-в-байт — только правка одного ключа на месте, иначе не пишем.
    const inPlace = before.inexact ? trustedText(before.raw, before.data, key) : null;
    if (before.inexact && inPlace === null) return out("error", before.inexact, { key, workDir });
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

    const text = inPlace ?? `${before.prefix}${JSON.stringify(data, null, 2)}${before.suffix}`;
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
