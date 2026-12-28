// Кто может командовать агентом: второй фактор и одобренные списки доступа.
//
// Зачем. Вписать агенту чужой Telegram id — значит отдать постороннему агента с
// ЕГО полными правами на машине. Раньше для этого хватало одной правки
// access.json: из веб-панели, из терминала, самим агентом своими инструментами.
// Теперь:
//
// 1. Любое изменение списка из панели (люди, группы, политика лички, новый
//    агент с допущенными) требует кода из приложения-аутентификатора владельца
//    (TOTP, RFC 6238). Без включённой 2FA список из панели не меняется вовсе;
//    исключение одно — «выключить личку» (аварийная остановка всегда безопасна).
// 2. Последний одобренный список каждого агента хранится здесь, подписанный
//    HMAC ключом этой машины. Лаунчер сверяет с ним текущий файл ПЕРЕД запуском:
//    - совпадает — запуск;
//    - стал УЖЕ (кого-то убрали, личку выключили) — принимается сам: сужение
//      никому не даёт доступа, а откат вернул бы доступ тому, кого убрали;
//    - стал ШИРЕ или другим — файл возвращается к одобренному, изменение
//      откладывается в security\pending, владелец получает сообщение, агент
//      поднимается со СТАРЫМ списком;
//    - одобренного нет, а в файле кто-то есть, или подпись не сходится — агент
//      не поднимается, пока владелец не одобрит.
//    Плагину Telegram лаунчер ставит TELEGRAM_ACCESS_MODE=static: список
//    читается один раз при старте, и правка посреди сессии не действует до
//    следующего запуска — а следующий запуск снова проходит сверку.
//
// ПРЕДЕЛ (честно, подробно — docs/БЕЗОПАСНОСТЬ.md): секрет TOTP и ключ подписи
// лежат на этой же машине. Процесс под той же учётной записью Windows прочитает
// их, как и токены ботов. Защита — от постороннего у веб-панели (кража сессии,
// CSRF), от человека у незаблокированной панели, от агента, который правит
// access.json своими инструментами по чужой просьбе (им это закрыто запретами
// --settings, а в обход — видно и откатывается при запуске). От вредоносной
// программы под вашей учётной записью она не защищает.

import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { engineOf, isEngine } from "./engines.mjs";
import { folderNameIssue, idIssue } from "./id-rules.mjs";
import { isLockContention, writeFileAtomic, stripBom } from "./fsutil.mjs";
import { windowsPowerShellEnv } from "./winps.mjs";
import { TextError, messageOf as messageOfText, panelTranslator, translator } from "./i18n.mjs";
import { agentStateDir, codexAgentStateDir, codexChannelsRoot, configPath, consoleHome, secretaryRoot, securityDir } from "./paths.mjs";
import { base32Decode, generateSecret, matchTotp, otpauthUri } from "./totp.mjs";
import { serviceText } from "./service-text.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке

export const MAX_FAILURES = 5;
export const LOCKOUT_MS = 15 * 60_000;
export const ENROLL_TTL_MS = 10 * 60_000;
export const ELEVATION_MS = 5 * 60_000;

const FILES = {
  totp: "totp.json",
  state: "totp-state.json",
  key: "guard.key",
  approved: "approved.json",
  enroll: "enroll-pending.json",
  pending: "pending",
  events: "events.log",
  lock: "guard.lock",
};

// Тексты — в словарях (locales/<язык>/core-guard.json). Изменения списков и
// замечания о виде файла собираются данными { key, params } (параметр-объект с key —
// вложенная фраза) и печатаются переводчиком того, кто смотрит. Подпись и отпечаток
// одобрения считаются по проекции, а не по тексту: язык на них не влияет.
const ru = () => translator("ru");

/** Фраза { key, params } на языке t; вложенные фразы в params переводит сам t (i18n.js). */
export function renderText(item, t = ru()) {
  return typeof item === "string" ? item : t(item.key, item.params);
}
const renderAll = (items, t) => items.map((item) => renderText(item, t));
const text = (key, params = {}) => ({ key, params });

function file(env, name) {
  return join(securityDir(env), FILES[name]);
}

function readJson(path) {
  if (!existsSync(path)) return null;
  return JSON.parse(stripBom(readFileSync(path, "utf8")));
}

/** Канонический JSON: ключи по алфавиту на всех уровнях. Подпись не должна
 *  зависеть от того, в каком порядке поля легли в объект. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

// --- Права на каталог ----------------------------------------------------------

// Системные программы — полным путём, а не поиском по PATH: подмена утилиты в
// PATH — лишний способ вмешаться (а из Git Bash первым находился whoami из
// coreutils с другим синтаксисом — включение 2FA падало; ревью 31.10.2026).
function systemTool(name) {
  return join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", name);
}

// Новый DACL целиком, а не правка старого. Прежде здесь был icacls /inheritance:r
// /grant:r: он снимает НАСЛЕДОВАННЫЕ записи и заменяет запись текущего
// пользователя, но ЯВНЫЕ записи других учётных записей, уже стоящие на каталоге,
// оставляет. Так и вышло на чистом раннере GitHub Actions: у каталога, созданного
// без наследуемых прав родителя, Windows ставит явные записи по умолчанию
// (SYSTEM, Администраторы) — и после «ограничения» их было три, а не одна. Любая
// явная запись для другой учётной записи (Пользователи, чужой SID) так и
// пережила бы ограничение каталога секретов.
//
// Поэтому DACL собирается с нуля — защищённый от наследования, ровно одна запись
// «полный доступ» текущему пользователю — и ставится одной операцией, а затем
// перечитывается и сверяется: не та одна запись — исключение, а не молчаливый успех.
// Только .NET, без командлетов (Set-Acl живёт в модуле, который под pwsh 7 не
// грузится, см. winps.mjs); путь — через переменную окружения, не в тексте команды.
const RESTRICT_DIR = [
  "$ErrorActionPreference = 'Stop'",
  "$path = $env:RESTRICT_DIR_PATH",
  "$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
  "$acl = [System.Security.AccessControl.DirectorySecurity]::new()",
  "$acl.SetAccessRuleProtection($true, $false)",
  "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($me, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit', [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow))",
  "[System.IO.Directory]::SetAccessControl($path, $acl)",
  "$check = [System.IO.Directory]::GetAccessControl($path)",
  "$rules = @($check.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))",
  "if (-not $check.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $me -or $rules[0].IsInherited -or $rules[0].AccessControlType -ne 'Allow') { throw 'ACL mismatch' }",
  "[Console]::Out.Write('ok')",
].join("; ");

/** Только текущий пользователь: наследование снято, одна запись «полный доступ».
 *  Не граница от вредоносной программы под той же учётной записью, но закрывает
 *  каталог от других пользователей машины и гостевых учётных записей. */
export function restrictToCurrentUser(path) {
  if (process.platform !== "win32") { chmodSync(path, 0o700); return; }
  let out = "";
  try {
    out = execFileSync(join(systemTool("WindowsPowerShell"), "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", RESTRICT_DIR], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 60_000,
      env: { ...windowsPowerShellEnv(), RESTRICT_DIR_PATH: resolve(path) },
    });
  } catch (cause) {
    throw Object.assign(new TextError("guard.error.acl_failed"), { cause });
  }
  if (out.trim() !== "ok") throw new TextError("guard.error.acl_failed");
}

const restricted = new Set();
export function ensureSecurityDir(env = process.env) {
  const dir = securityDir(env);
  mkdirSync(join(dir, FILES.pending), { recursive: true });
  if (!restricted.has(dir)) { restrictToCurrentUser(dir); restricted.add(dir); }
  return dir;
}

// --- Межпроцессная блокировка -----------------------------------------------
//
// Код проверяют и веб-панель, и консольная команда; одобрения пишут они же и
// лаунчер. Без блокировки два одновременных ввода одного кода оба прошли бы
// проверку «шаг больше последнего», и защита от повтора не сработала бы.

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function withLock(env, fn) {
  ensureSecurityDir(env);
  const path = file(env, "lock");
  const deadline = Date.now() + 5000;
  let fd = null;
  while (fd === null) {
    try { fd = openSync(path, "wx"); }
    catch (error) {
      if (!isLockContention(error)) throw error;
      // Блокировку упавшего процесса снимаем по возрасту: держат её миллисекунды.
      try { if (Date.now() - statSync(path).mtimeMs > 10_000) rmSync(path, { force: true }); } catch { /* исчезла сама */ }
      if (Date.now() > deadline) throw new TextError("guard.error.store_busy");
      sleepSync(25);
    }
  }
  try { return fn(); }
  finally { closeSync(fd); rmSync(path, { force: true }); }
}

// --- Ключ подписи --------------------------------------------------------------

function readKey(env) {
  const path = file(env, "key");
  if (!existsSync(path)) return null;
  const hex = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new TextError("guard.error.key_corrupt");
  return Buffer.from(hex, "hex");
}

function ensureKey(env) {
  const existing = readKey(env);
  if (existing) return existing;
  ensureSecurityDir(env);
  const key = randomBytes(32);
  writeFileAtomic(file(env, "key"), `${key.toString("hex")}\n`);
  return key;
}

function signature(key, value) {
  return createHmac("sha256", key).update(`agent-console-access|${canonical(value)}`).digest("hex");
}

function signatureValid(key, value, sig) {
  const expected = Buffer.from(signature(key, value), "hex");
  const given = Buffer.from(String(sig ?? ""), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// --- TOTP ---------------------------------------------------------------------

export function readTotpConfig(env = process.env) {
  const config = readJson(file(env, "totp"));
  if (!config?.secret) return null;
  return config;
}

/** Остались следы 2FA (одобрения, секрет или ключ) — значит, её включали. */
export function guardRemnants(env = process.env) {
  return ["approved", "totp", "key"].some((name) => existsSync(file(env, name)));
}

/** 2FA включена: есть и секрет, и ключ подписи. */
export function isEnrolled(env = process.env) {
  return Boolean(readTotpConfig(env)) && existsSync(file(env, "key"));
}

function readState(env) {
  return readJson(file(env, "state")) ?? { lastStep: -1, failures: 0, lockedUntil: 0 };
}

/**
 * Проверка кода владельца. Исходы различимы — вызывающий обязан понимать,
 * почему отказ: not-enrolled / locked / wrong / replay. Успех запоминает шаг,
 * поэтому тот же код второй раз не пройдёт. Пять промахов подряд — блокировка
 * на 15 минут, в том числе для правильного кода: подбор миллиона вариантов
 * по пять за четверть часа занял бы годы.
 */
export function verifyCode(env, code, now = Date.now()) {
  return withLock(env, () => {
    const config = readTotpConfig(env);
    if (!config || !existsSync(file(env, "key"))) return { ok: false, reason: "not-enrolled" };
    const state = readState(env);
    if (state.lockedUntil > now) return { ok: false, reason: "locked", until: state.lockedUntil };
    const key = base32Decode(config.secret);
    const step = matchTotp(key, code, now / 1000, { afterStep: state.lastStep ?? -1 });
    if (step === null) {
      const replay = matchTotp(key, code, now / 1000) !== null;
      const failures = (state.failures ?? 0) + 1;
      const locked = failures >= MAX_FAILURES;
      writeFileAtomic(file(env, "state"), `${JSON.stringify({
        lastStep: state.lastStep ?? -1, failures: locked ? 0 : failures, lockedUntil: locked ? now + LOCKOUT_MS : 0,
      })}\n`);
      logEvent(env, { type: "code-rejected", reason: replay ? "replay" : "wrong", locked });
      return { ok: false, reason: replay ? "replay" : "wrong", locked, until: locked ? now + LOCKOUT_MS : 0, left: locked ? 0 : MAX_FAILURES - failures };
    }
    writeFileAtomic(file(env, "state"), `${JSON.stringify({ lastStep: step, failures: 0, lockedUntil: 0 })}\n`);
    return { ok: true, step };
  });
}

function codeProblemText(result) {
  switch (result.reason) {
    case "not-enrolled": return text("guard.code.not_enrolled");
    case "locked": return text("guard.code.locked", { time: new Date(result.until).toLocaleTimeString("ru-RU") });
    case "replay": return text("guard.code.replay");
    default: return result.locked ? text("guard.code.wrong_locked") : text("guard.code.wrong", { left: result.left });
  }
}

/** Почему код не принят — на языке t (по умолчанию русский: консоль). */
export function codeProblem(result, t = ru()) {
  return renderText(codeProblemText(result), t);
}

function codeError(result) {
  const { key, params } = codeProblemText(result);
  return new TextError(key, params);
}

/** Код владельца обязателен: не принят — исключение с причиной (как у reach и grant). */
export function requireOwnerCode(env, code, now = Date.now()) {
  const check = verifyCode(env, String(code ?? ""), now);
  if (!check.ok) throw codeError(check);
}

/**
 * Первое включение поверх следов прежней 2FA — отказ. Если удалён только секрет или только
 * ключ, прежние одобрения (их подписывает guard.key) остались бы в силе, а новый секрет
 * получил бы тот, кто включил заново, — например, любой с сессией панели. Лаунчер
 * (panel/agent-config.ps1, Test-AgentAccessGuardEnrolled) по тем же следам считает 2FA
 * включённой и агентов не поднимает. Выход — удалить папку security целиком: одобрений не
 * останется, и каждого агента владелец одобрит заново (docs/БЕЗОПАСНОСТЬ.md).
 */
function refuseOverRemnants(env) {
  if (guardRemnants(env)) throw new TextError("guard.enroll.remnants", { dir: securityDir(env) });
}

/**
 * Первый шаг включения: новый секрет. Действует только после подтверждения
 * кодом (confirmEnrollment) — иначе опечатка при переписывании секрета
 * заперла бы владельца. Замена уже включённой 2FA — только с текущим кодом.
 */
export function beginEnrollment(env, { ownerUserId = "", account = "owner", currentCode = "", now = Date.now() } = {}) {
  if (isEnrolled(env)) {
    if (!currentCode) throw new TextError("guard.enroll.already");
    const check = verifyCode(env, currentCode, now);
    if (!check.ok) throw codeError(check);
  } else refuseOverRemnants(env);
  const owner = String(ownerUserId ?? "").trim();
  if (owner && !/^\d{1,20}$/.test(owner)) throw new TextError("guard.enroll.owner_invalid");
  ensureSecurityDir(env);
  const secret = generateSecret();
  writeFileAtomic(file(env, "enroll"), `${JSON.stringify({ secret, ownerUserId: owner, account, createdAt: now, attempts: 0 })}\n`);
  return { secret, uri: otpauthUri(secret, { account }) };
}

export function confirmEnrollment(env, code, now = Date.now()) {
  return withLock(env, () => {
    const pending = readJson(file(env, "enroll"));
    if (!pending?.secret) throw new TextError("guard.enroll.not_started");
    if (!isEnrolled(env)) refuseOverRemnants(env);
    if (now - pending.createdAt > ENROLL_TTL_MS) {
      rmSync(file(env, "enroll"), { force: true });
      throw new TextError("guard.enroll.expired");
    }
    const step = matchTotp(base32Decode(pending.secret), code, now / 1000);
    if (step === null) {
      const attempts = (pending.attempts ?? 0) + 1;
      if (attempts >= MAX_FAILURES) { rmSync(file(env, "enroll"), { force: true }); throw new TextError("guard.enroll.too_many"); }
      writeFileAtomic(file(env, "enroll"), `${JSON.stringify({ ...pending, attempts })}\n`);
      throw new TextError("guard.enroll.wrong_code");
    }
    // Ключ подписи переживает замену секрета: иначе все одобрения стали бы «подделанными».
    ensureKey(env);
    writeFileAtomic(file(env, "totp"), `${JSON.stringify({
      version: 1, secret: pending.secret, ownerUserId: pending.ownerUserId, account: pending.account, enrolledAt: new Date(now).toISOString(),
    }, null, 2)}\n`);
    writeFileAtomic(file(env, "state"), `${JSON.stringify({ lastStep: step, failures: 0, lockedUntil: 0 })}\n`);
    rmSync(file(env, "enroll"), { force: true });
    logEvent(env, { type: "enrolled" });
    return { ok: true };
  });
}

// --- Поверхности доступа агентов -----------------------------------------------
//
// Из файла берётся только то, что решает «кто может командовать агентом»
// (проекция). Остальное — оформление, незавершённые привязки — свободно меняется
// без одобрения: плагин сам пишет pending при каждом сообщении незнакомца.

const sortedUnique = (list) => [...new Set((Array.isArray(list) ? list : []).map((x) => String(x).trim()).filter(Boolean))].sort();

function projectClaude(raw) {
  const access = raw ?? {};
  const groups = {};
  for (const [id, group] of Object.entries(access.groups && typeof access.groups === "object" ? access.groups : {})) {
    groups[String(id)] = { requireMention: group?.requireMention !== false, allowFrom: sortedUnique(group?.allowFrom) };
  }
  return {
    dmPolicy: ["pairing", "allowlist", "disabled"].includes(access.dmPolicy) ? access.dmPolicy : "pairing",
    allowFrom: sortedUnique(access.allowFrom),
    groups,
    mentionPatterns: Array.isArray(access.mentionPatterns) ? sortedUnique(access.mentionPatterns) : [],
  };
}

/**
 * Поля, которые плагин прочитал бы НЕ так, как проекция. Плагин доверяет файлу:
 * `allowFrom.includes(id)` на СТРОКЕ — поиск подстроки («1001 6666» впускает
 * 6666), `requireMention ?? true` на 0 — «без упоминания», `mentionPatterns`
 * строкой — каждый символ как регулярное выражение. Проекция же отбросила бы
 * такие поля как пустые и назвала бы файл «сужением». Поэтому файл не того вида
 * сам по себе считается расширением и при запуске переписывается в канонический
 * вид — плагин читает ровно то, что сверили. Найдено ревью 31.10.2026.
 */
function claudeShapeProblems(raw) {
  const problems = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [text("guard.shape.not_object")];
  const ids = (list) => Array.isArray(list) && list.every((x) => typeof x === "string" && /^\d{1,20}$/.test(x));
  if (raw.dmPolicy !== undefined && !["pairing", "allowlist", "disabled"].includes(raw.dmPolicy)) problems.push(text("guard.shape.dm_policy"));
  if (raw.allowFrom !== undefined && !ids(raw.allowFrom)) problems.push(text("guard.shape.allow_from"));
  if (raw.groups !== undefined) {
    if (!raw.groups || typeof raw.groups !== "object" || Array.isArray(raw.groups)) problems.push(text("guard.shape.groups"));
    else for (const [gid, group] of Object.entries(raw.groups)) {
      if (!/^-\d{1,20}$/.test(gid)) problems.push(text("guard.shape.group_id", { group: gid }));
      if (!group || typeof group !== "object" || Array.isArray(group)) { problems.push(text("guard.shape.group_not_object", { group: gid })); continue; }
      if (group.requireMention !== undefined && typeof group.requireMention !== "boolean") problems.push(text("guard.shape.group_mention", { group: gid }));
      if (group.allowFrom !== undefined && !ids(group.allowFrom)) problems.push(text("guard.shape.group_allow_from", { group: gid }));
    }
  }
  if (raw.mentionPatterns !== undefined && !(Array.isArray(raw.mentionPatterns) && raw.mentionPatterns.every((p) => typeof p === "string"))) {
    problems.push(text("guard.shape.mention_patterns"));
  }
  return problems;
}
function applyClaude(raw, projection) {
  const next = { ...(raw ?? {}), dmPolicy: projection.dmPolicy, allowFrom: [...projection.allowFrom], pending: {} };
  const groups = {};
  for (const [id, group] of Object.entries(projection.groups)) {
    groups[id] = { ...((raw?.groups ?? {})[id] ?? {}), requireMention: group.requireMention, allowFrom: [...group.allowFrom] };
  }
  next.groups = groups;
  if (projection.mentionPatterns.length) next.mentionPatterns = [...projection.mentionPatterns];
  else delete next.mentionPatterns;
  return next;
}

/** Кто может писать агенту и при каких условиях. */
function compareClaude(approved, current) {
  if (canonical(approved) === canonical(current)) return "same";
  // «disabled» сам по себе списков не сужает: выключенная личка с дописанным
  // человеком, принятая как сужение, внесла бы его в одобренное, и он получил бы
  // доступ при следующем включении. Поэтому списки сравниваются всегда.
  const rank = { disabled: 0, allowlist: 1, pairing: 2 };
  let wider = false;
  if (rank[current.dmPolicy] > rank[approved.dmPolicy]) wider = true;
  if (current.allowFrom.some((id) => !approved.allowFrom.includes(id))) wider = true;
  for (const [id, group] of Object.entries(current.groups)) {
    const before = approved.groups[id];
    if (!before) { wider = true; continue; }
    if (before.requireMention && !group.requireMention) wider = true;
    // Пустой allowFrom группы у плагина — «любой участник».
    if (before.allowFrom.length > 0 && (group.allowFrom.length === 0 || group.allowFrom.some((u) => !before.allowFrom.includes(u)))) wider = true;
  }
  if (current.mentionPatterns.some((p) => !approved.mentionPatterns.includes(p))) wider = true;
  return wider ? "wider" : "narrower";
}

// --- Откат: только то, что разрешают И одобренное, И файл ------------------------------
//
// Откат целиком к одобренному возвращал и тех, кого владелец убрал, если в том же файле
// кого-то дописали: без кода, при каждом запуске (воспроизведено 01.12.2026). Общая часть
// никогда не шире одобренного, поэтому код ей не нужен. Часть файла, вид которой не
// разобрать, — не «всех убрали»: для неё берётся одобренное. raw — файл, из которого
// получена проекция current.
const common = (a, b) => a.filter((x) => b.includes(x));
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function meetClaude(approved, current, raw) {
  if (!isObject(raw)) return approved;
  const listed = (value) => value === undefined || Array.isArray(value);
  const rank = { disabled: 0, allowlist: 1, pairing: 2 };
  const policyKnown = raw.dmPolicy === undefined || raw.dmPolicy in rank;
  let { groups } = approved;
  if (raw.groups === undefined || isObject(raw.groups)) {
    groups = {};
    for (const [id, before] of Object.entries(approved.groups)) {
      const now = current.groups[id];
      if (!now) continue;
      const rawGroup = raw.groups[id];
      if (!isObject(rawGroup) || !listed(rawGroup.allowFrom)) { groups[id] = before; continue; }
      // Пустой allowFrom группы — «любой участник», поэтому пустое пересечение двух
      // непустых списков — это «никто»: группы быть не должно.
      const open = [before, now].filter((group) => group.allowFrom.length === 0).length;
      const allowFrom = open === 0 ? common(before.allowFrom, now.allowFrom) : [...before.allowFrom, ...now.allowFrom];
      if (open === 0 && allowFrom.length === 0) continue;
      groups[id] = { requireMention: before.requireMention || now.requireMention, allowFrom };
    }
  }
  return {
    dmPolicy: policyKnown && rank[current.dmPolicy] < rank[approved.dmPolicy] ? current.dmPolicy : approved.dmPolicy,
    allowFrom: listed(raw.allowFrom) ? common(approved.allowFrom, current.allowFrom) : approved.allowFrom,
    groups,
    mentionPatterns: listed(raw.mentionPatterns) ? common(approved.mentionPatterns, current.mentionPatterns) : approved.mentionPatterns,
  };
}

function meetChatProfiles(approved, current, raw) {
  return isObject(raw) && (raw.chats === undefined || isObject(raw.chats)) ? { full: common(approved.full, current.full) } : approved;
}

/** Что останется после отката. У одиночных полей общей части нет — одобренное. */
function revertPlan(kind, id, approved, { env, dir }) {
  const spec = kindOf(kind);
  const { path, raw, projection } = readProjection(kind, id, { env, dir });
  const target = spec.meet ? spec.meet(approved, projection, raw) : approved;
  // Страховка: ошибка в meet не должна расширить доступ.
  if (!["same", "narrower"].includes(spec.compare(approved, target))) throw new TextError("guard.revert.nothing");
  return {
    target,
    write() {
      writeFileAtomic(path, `${JSON.stringify(spec.apply(spec.read(path), target), null, 2)}\n`);
      // Сужение — в одобренное: иначе следующий откат вернул бы убранных.
      if (canonical(target) !== canonical(approved)) writeApproval(env, kind, id, target, "narrowing");
    },
  };
}

/** В списке есть кто-то (или любой — pairing). Выключенная личка не в счёт:
 *  люди в выключенном списке получат доступ, как только её включат. */
// --- Профили чатов агента Claude в режиме «сессия на чат» (docs/ЧАТЫ.md) ----------
// chats.json: { "chats": { "grp-123": { "profile": "full" } } }. Охраняется то, что
// РАСШИРЯЕТ доступ: список чатов с профилем full. Ограниченный профиль — умолчание, и
// запись «restricted» никому ничего не даёт, поэтому в проекцию не входит.
const CHAT_KEY_RE = /^(dm|grp)-\d{1,20}$/;
function projectChatProfiles(raw) {
  const chats = raw?.chats && typeof raw.chats === "object" ? raw.chats : {};
  return { full: Object.entries(chats).filter(([k, v]) => CHAT_KEY_RE.test(k) && v?.profile === "full").map(([k]) => k).sort() };
}
function chatProfileProblems(raw) {
  const problems = [];
  if (raw && typeof raw === "object" && raw.chats !== undefined && (typeof raw.chats !== "object" || Array.isArray(raw.chats))) problems.push(text("guard.shape.chats"));
  for (const [k, v] of Object.entries(raw?.chats && typeof raw.chats === "object" ? raw.chats : {})) {
    if (!CHAT_KEY_RE.test(k)) problems.push(text("guard.shape.chat_key", { chat: k }));
    else if (!["full", "restricted"].includes(v?.profile)) problems.push(text("guard.shape.chat_profile", { chat: k }));
  }
  return problems;
}
function applyChatProfiles(raw, projection) {
  const chats = raw?.chats && typeof raw.chats === "object" ? raw.chats : {};
  const kept = Object.fromEntries(Object.entries(chats).filter(([k, v]) => CHAT_KEY_RE.test(k) && v?.profile === "restricted"));
  for (const k of projection.full) kept[k] = { profile: "full" };
  return { ...(raw && typeof raw === "object" ? raw : {}), chats: kept };
}
function compareChatProfiles(approved, current) {
  if (canonical(approved) === canonical(current)) return "same";
  return current.full.every((k) => approved.full.includes(k)) ? "narrower" : "wider";
}

function grantsSomeone(kind, projection) {
  if (kind === "claude-chats") return projection.full.length > 0;
  if (kind === "claude" || kind === "codex-registry") {
    return projection.dmPolicy === "pairing" || projection.allowFrom.length > 0 || Object.keys(projection.groups).length > 0;
  }
  return Object.values(projection).some(Boolean);
}

/** Сравнение одиночных полей: стало пустым — уже, стало другим — шире. */
function compareFields(approved, current) {
  if (canonical(approved) === canonical(current)) return "same";
  for (const key of Object.keys(current)) if (current[key] && current[key] !== approved[key]) return "wider";
  return "narrower";
}

export const KINDS = {
  claude: {
    labelKey: "guard.kind.claude",
    source: (id, env) => join(agentStateDir(id, env), "access.json"),
    // Нет файла — дефолт плагина: pairing с пустым списком.
    read: (path) => (existsSync(path) ? readJson(path) : {}),
    project: projectClaude,
    problems: claudeShapeProblems,
    apply: applyClaude,
    compare: compareClaude,
    meet: meetClaude,
    tokenFrom: (path) => {
      const envFile = join(resolve(path, ".."), ".env");
      if (!existsSync(envFile)) return "";
      const line = stripBom(readFileSync(envFile, "utf8")).split(/\r?\n/).find((l) => l.startsWith("TELEGRAM_BOT_TOKEN="));
      return line ? line.slice("TELEGRAM_BOT_TOKEN=".length).trim() : "";
    },
    ownerReachable: (projection, owner) => projection.allowFrom.includes(owner),
  },
  codex: {
    labelKey: "guard.kind.codex",
    // id — имя прежней папки агента, а не id реестра (folderNameIssue).
    folderId: true,
    source: (id, env) => join(codexChannelsRoot(env), id, "agent.json"),
    read: (path) => readJson(path) ?? {},
    project: (raw) => ({ allowedUserId: String(raw?.allowedUserId ?? "").trim() }),
    apply: (raw, projection) => ({ ...raw, allowedUserId: projection.allowedUserId }),
    compare: compareFields,
    tokenFrom: () => "",   // токен Codex зашифрован DPAPI; лаунчер передаёт его сам
    ownerReachable: (projection, owner) => projection.allowedUserId === owner,
  },
  // Агент реестра под мостом Codex (codex, deepseek, local): access.json в его каталоге —
  // формат плагина Claude: личка по списку допущенных и группы, как у плагина. Спаривания
  // у моста нет: оно в этом файле — «нестандартный вид», мост его не исполнит, а одобрять
  // то, что не действует, значило бы одобрять неизвестно что. Нет файла — никого
  // (у моста нет спаривания), а не дефолт плагина. Агент старой схемы (вид codex,
  // agent.json) по-прежнему знает только личку одного человека.
  "codex-registry": {
    labelKey: "guard.kind.codex",
    source: (id, env) => join(codexAgentStateDir(id, env), "access.json"),
    read: (path) => (existsSync(path) ? readJson(path) : { dmPolicy: "allowlist", allowFrom: [], groups: {} }),
    project: projectClaude,
    problems: (raw) => {
      const problems = claudeShapeProblems(raw);
      if (raw && typeof raw === "object" && raw.dmPolicy === "pairing") problems.push(text("guard.shape.codex_pairing"));
      return problems;
    },
    apply: applyClaude,
    compare: compareClaude,
    meet: meetClaude,
    tokenFrom: () => "",   // токен Codex зашифрован DPAPI; лаунчер передаёт его сам
    ownerReachable: (projection, owner) => projection.allowFrom.includes(owner),
  },
  // Кому из чатов агента расширен профиль инструментов (режим «сессия на чат»: роутер Claude и
  // мост Codex). Токен — по движку агента в реестре: у агента Claude — его .env, у агента под
  // мостом Codex токен зашифрован, и его передаёт лаунчер (.env Claude с тем же id — чужой бот:
  // остался от прежнего движка). Нет файла — расширений нет: личка владельца full и без него,
  // остальные restricted.
  "claude-chats": {
    labelKey: "guard.kind.claude_chats",
    source: (id, env) => join(consoleHome(env), "agents", id, "chats.json"),
    read: (path) => (existsSync(path) ? readJson(path) : { chats: {} }),
    project: projectChatProfiles,
    problems: chatProfileProblems,
    apply: applyChatProfiles,
    compare: compareChatProfiles,
    meet: meetChatProfiles,
    tokenFrom: (path, env = process.env) => {
      const id = resolve(path, "..").split(/[\\/]/).pop();
      if (registryGuardKind(id, env) !== "claude") return "";
      const envFile = join(agentStateDir(id, env), ".env");
      if (!existsSync(envFile)) return "";
      const line = stripBom(readFileSync(envFile, "utf8")).split(/\r?\n/).find((l) => l.startsWith("TELEGRAM_BOT_TOKEN="));
      return line ? line.slice("TELEGRAM_BOT_TOKEN=".length).trim() : "";
    },
    // Адресат тревоги — владелец из 2FA; писал ли он боту, видно только по списку доступа
    // агента, а не по профилям. Не дошло — alertOwner честно вернёт причину.
    ownerReachable: () => true,
  },
  secretary: {
    labelKey: "guard.kind.secretary",
    folderId: true,
    source: (id, env) => join(secretaryRoot(env), id, "secretary.json"),
    read: (path) => readJson(path) ?? {},
    project: (raw) => ({
      businessOwnerUsername: String(raw?.businessOwnerUsername ?? "").trim().replace(/^@/, "").toLowerCase(),
      operatorChatId: String(raw?.operatorChatId ?? "").trim(),
      // Поле есть, только если задано: прежние одобрения остаются верными.
      ...(String(raw?.businessOwnerId ?? "").trim() ? { businessOwnerId: String(raw.businessOwnerId).trim() } : {}),
    }),
    apply: ({ businessOwnerId: _dropped, ...raw }, projection) => ({ ...raw, ...projection }),
    // Удаление businessOwnerId меняет обслуживаемый аккаунт, а не сужает доступ.
    compare: (approved, current) => (approved.businessOwnerId && !current.businessOwnerId ? "wider" : compareFields(approved, current)),
    tokenFrom: (path) => { try { return String(readJson(path)?.token ?? "").trim(); } catch { return ""; } },
    ownerReachable: (projection, owner) => projection.operatorChatId === owner,
  },
};

function kindOf(kind) {
  const spec = KINDS[kind];
  if (!spec) throw new TextError("guard.error.unknown_kind", { kind });
  return spec;
}

/** id, из которого строится путь: «..\\x», «a/b», «con» или пустой вывели бы файл за пределы
 *  корня. У агентов реестра — правило id (как stateDir в paths.mjs), у видов, чей id — имя
 *  прежней папки (folderId: Codex старой схемы, секретарь), — имя одной папки: такие имена
 *  старше правила id и бывают с заглавными и «_», и данные прошлых версий должны читаться. */
function checkPathId(id, folder) {
  const issue = folder ? folderNameIssue(id) : idIssue(id);
  if (issue) throw new TextError("guard.error.bad_id", { id: JSON.stringify(String(id ?? "")), reason: issue });
}

/** Каталог вне стандартного корня (лаунчер секретаря получает -AgentDir) — путь из него. */
function sourcePath(kind, id, env, dir) {
  const spec = kindOf(kind);
  if (!dir) {
    checkPathId(id, spec.folderId);
    return spec.source(id, env);
  }
  const name = { claude: "access.json", codex: "agent.json", "codex-registry": "access.json", "claude-chats": "chats.json", secretary: "secretary.json" }[kind];
  return join(resolve(dir), name);
}

export function readProjection(kind, id, { env = process.env, dir = "" } = {}) {
  const spec = kindOf(kind);
  const path = sourcePath(kind, id, env, dir);
  return { path, raw: spec.read(path), projection: spec.project(spec.read(path)) };
}

// --- Одобренные списки ------------------------------------------------------------

function approvalKey(kind, id) { return `${kind}:${id}`; }

function readApprovals(env) {
  const data = readJson(file(env, "approved"));
  return data?.entries && typeof data.entries === "object" ? data.entries : {};
}

export function getApproval(env, kind, id) {
  const entry = readApprovals(env)[approvalKey(kind, id)];
  if (!entry) return null;
  const key = readKey(env);
  const { sig, ...body } = entry;
  // Подпись связывает список с видом и id агента: чужое одобрение под своё имя не переносится.
  const valid = Boolean(key) && body.kind === kind && body.id === id && signatureValid(key, body, sig);
  return { ...body, valid };
}

export function writeApproval(env, kind, id, projection, how, now = Date.now()) {
  return withLock(env, () => {
    const key = readKey(env);
    if (!key) throw new TextError("guard.error.not_enrolled_approve");
    const entries = readApprovals(env);
    const body = { kind, id, projection, approvedAt: new Date(now).toISOString(), how };
    entries[approvalKey(kind, id)] = { ...body, sig: signature(key, body) };
    writeFileAtomic(file(env, "approved"), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
    logEvent(env, { type: "approved", kind, id, how });
    return body;
  });
}

// --- Уровень доступа агента к компьютеру --------------------------------------------
//
// «project» — только свой проект (по умолчанию). «computer» — весь компьютер: чужие проекты,
// папки и роли других агентов (просьба владельца 02.12.2026: «я даю задачу — агент должен
// мочь её выполнить»). Закрытым остаётся и при «computer» каталог панели (2FA, ключ подписи,
// реестр) и токены ботов со списками доступа: иначе агент выдал бы себе что угодно.
//
// Хранится одобрением с подписью, как списки доступа: «computer» в файле без подписи — это
// «project». Расширить — только кодом владельца; сузить можно без кода.
export const REACH_LEVELS = ["project", "computer"];

export function readReach(id, env = process.env) {
  const entry = getApproval(env, "reach", id);
  return entry?.valid && entry.projection?.level === "computer" ? "computer" : "project";
}

export function setReach(ids, level, code, { env = process.env, now = Date.now() } = {}) {
  if (!REACH_LEVELS.includes(level)) throw new TextError("guard.reach.bad_level", { level });
  if (!ids.length) throw new TextError("guard.change.nothing");
  if (level === "computer") {
    const check = verifyCode(env, code, now);
    if (!check.ok) throw codeError(check);
  }
  return ids.map((id) => writeApproval(env, "reach", id, { level }, level === "computer" ? "code" : "narrow", now));
}

/** Агента убрали: его уровень уходит с ним. Новый агент с тем же id начинает со своего
 *  проекта. Сужение — ключ и код не нужны. Возвращает, было ли что убирать. */
export function forgetReach(id, env = process.env) {
  if (!existsSync(file(env, "approved"))) return false;
  return withLock(env, () => {
    const entries = readApprovals(env);
    const key = approvalKey("reach", id);
    if (!(key in entries)) return false;
    delete entries[key];
    writeFileAtomic(file(env, "approved"), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
    logEvent(env, { type: "reach-forgotten", id });
    return true;
  });
}

// Имя отложенного — из id и при каталоге в аргументах (там id сам путь не строит): «..» и
// разделители вывели бы запись и удаление за пределы security\pending.
function pendingPath(env, kind, id) {
  checkPathId(id, true);
  return join(securityDir(env), FILES.pending, `${kind}-${id}.json`);
}

export function readPending(env, kind, id) {
  try { return readJson(pendingPath(env, kind, id)); } catch { return null; }
}

export function listPending(env = process.env) {
  const dir = join(securityDir(env), FILES.pending);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => { try { return readJson(join(dir, n)); } catch { return null; } }).filter(Boolean);
}

export function logEvent(env, event) {
  try {
    mkdirSync(securityDir(env), { recursive: true });
    appendFileSync(file(env, "events"), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  } catch { /* журнал вспомогательный */ }
}

/** Чем текущий список отличается от одобренного — данными { key, params }. */
export function describeChangeItems(kind, approved, current) {
  const lines = [];
  if (kind === "claude") {
    const a = approved ?? { dmPolicy: "—", allowFrom: [], groups: {}, mentionPatterns: [] };
    if (a.dmPolicy !== current.dmPolicy) lines.push(text("guard.change.dm_policy", { from: a.dmPolicy, to: current.dmPolicy }));
    const added = current.allowFrom.filter((x) => !a.allowFrom.includes(x));
    const removed = a.allowFrom.filter((x) => !current.allowFrom.includes(x));
    if (added.length) lines.push(text("guard.change.dm_added", { ids: added.join(", ") }));
    if (removed.length) lines.push(text("guard.change.dm_removed", { ids: removed.join(", ") }));
    for (const id of Object.keys(current.groups)) {
      if (!a.groups[id]) {
        const users = current.groups[id].allowFrom.join(", ");
        lines.push(text("guard.change.group_new", { group: id, users: users || text("guard.change.group_anyone") }));
      } else if (canonical(a.groups[id]) !== canonical(current.groups[id])) lines.push(text("guard.change.group_changed", { group: id }));
    }
    for (const id of Object.keys(a.groups)) if (!current.groups[id]) lines.push(text("guard.change.group_removed", { group: id }));
    if (canonical(a.mentionPatterns) !== canonical(current.mentionPatterns)) lines.push(text("guard.change.mention_patterns"));
  } else {
    // Поля бывают строками, списками и объектами: сравнивать по канону, а не по
    // ссылке, и печатать читаемо, а не «[object Object]».
    const blank = (v) => v == null || v === "" || (typeof v === "object" && !Object.keys(v).length);
    const show = (v) => (blank(v) ? "" : typeof v === "string" ? v : canonical(v));
    for (const field of Object.keys(current)) {
      const before = approved?.[field];
      if (blank(before) && blank(current[field])) continue;
      if (canonical(before ?? "") !== canonical(current[field])) lines.push(text("guard.change.field", { field, before: show(before), after: show(current[field]) }));
    }
  }
  return lines;
}

/** То же строками на языке t (по умолчанию русский). */
export function describeChange(kind, approved, current, t = ru()) {
  return renderAll(describeChangeItems(kind, approved, current), t);
}

const nonstandard = (problems) => problems.map((problem) => text("guard.change.nonstandard", { problem }));

/**
 * Отложенное изменение — разницей с НЫНЕШНИМ одобрением, на языке t. Сохранённое описание
 * устаревает: владелец убрал человека, а под «добавлен 9» одобрялось и его возвращение.
 * Замечания о виде файла относятся к самому изменению и берутся сохранённые.
 */
function describePending(kind, pending, approved, t) {
  if (!pending?.projection || typeof pending.projection !== "object") return pending;
  const shape = (Array.isArray(pending.changeItems) ? pending.changeItems : []).filter((item) => item?.key === "guard.change.nonstandard");
  const changeItems = [...shape, ...describeChangeItems(kind, approved, pending.projection)];
  return { ...pending, changeItems, changes: renderAll(changeItems, t) };
}

/**
 * Состояние доступа агента — только чтение. state:
 *   off         2FA не включена, ничего не сверяется;
 *   approved    совпадает с одобренным;
 *   narrowed    стал уже одобренного (при запуске примется сам);
 *   drift       стал шире / другим (при запуске откатится к одобренному);
 *   unapproved  одобренного нет, а доступ у кого-то есть (запуск не состоится);
 *   empty       одобренного нет, но и доступа ни у кого (примется сам);
 *   tampered    подпись одобрения не сходится (запуск не состоится);
 *   error       файл не читается.
 */
export function accessStatus(kind, id, { env = process.env, dir = "", t = ru() } = {}) {
  const spec = kindOf(kind);
  const base = { kind, id, enrolled: isEnrolled(env) };
  let current;
  try { current = readProjection(kind, id, { env, dir }); }
  catch (error) { return { ...base, state: "error", error: t("guard.status.unreadable", { error: messageOfText(error, t) }) }; }
  const pending = readPending(env, kind, id);
  const result = { ...base, source: current.path, current: current.projection, pending: describePending(kind, pending, null, t) };
  if (!base.enrolled) {
    // Следы включённой 2FA без самой 2FA: удалили секрет или ключ. Это не
    // «выключено», а «выключили в обход» — агент не поднимается, панель краснеет.
    if (guardRemnants(env)) return { ...result, state: "tampered", error: t("guard.status.files_deleted") };
    return { ...result, state: "off" };
  }
  let approval;
  try { approval = getApproval(env, kind, id); }
  catch (error) { return { ...result, state: "tampered", error: messageOfText(error, t) }; }
  const shape = kindOf(kind).problems ? kindOf(kind).problems(current.raw) : [];
  if (!approval) {
    const changeItems = [...nonstandard(shape), ...describeChangeItems(kind, null, current.projection)];
    return { ...result, state: shape.length || grantsSomeone(kind, current.projection) ? "unapproved" : "empty", changes: renderAll(changeItems, t), changeItems };
  }
  if (!approval.valid) return { ...result, state: "tampered", approved: approval.projection };
  result.pending = describePending(kind, pending, approval.projection, t);
  const problems = spec.problems ? spec.problems(current.raw) : [];
  const relation = problems.length ? "wider" : spec.compare(approval.projection, current.projection);
  const state = relation === "same" ? "approved" : relation === "narrower" ? "narrowed" : "drift";
  const changeItems = [...nonstandard(problems), ...describeChangeItems(kind, approval.projection, current.projection)];
  return { ...result, state, approved: approval.projection, approvedAt: approval.approvedAt, changes: renderAll(changeItems, t), changeItems };
}

// --- Сообщение владельцу ---------------------------------------------------------
//
// Через бота ЭТОГО же агента и только владельцу из настроек 2FA, причём лишь если
// владелец есть в ОДОБРЕННОМ списке агента (значит, он писал этому боту, и бот
// может ему ответить). Адресата нельзя брать из изменённого файла: тогда
// предупреждение получил бы как раз тот, кого вписали. Пишет панель, а не агент, — текст
// с пометкой «⚙️ Панель:» на языке панели (console-core/service-text.mjs).

export async function alertOwner(env, kind, id, message, { token = "", dir = "", fetchImpl = globalThis.fetch, t = ru() } = {}) {
  const owner = String(readTotpConfig(env)?.ownerUserId ?? "");
  if (!owner) return { sent: false, reason: t("guard.alert.no_owner") };
  const approval = getApproval(env, kind, id);
  if (!approval?.valid || !kindOf(kind).ownerReachable(approval.projection, owner)) {
    return { sent: false, reason: t("guard.alert.owner_not_approved") };
  }
  const botToken = token || kindOf(kind).tokenFrom(sourcePath(kind, id, env, dir), env);
  if (!botToken) return { sent: false, reason: t("guard.alert.no_token") };
  const api = String(env.AGENT_CONSOLE_TELEGRAM_API || "https://api.telegram.org").replace(/\/$/, "");
  try {
    const response = await fetchImpl(`${api}/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: owner, text: serviceText(message, panelTranslator(env)) }),
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok ? { sent: true } : { sent: false, reason: t("guard.alert.http", { status: response.status }) };
  } catch (error) {
    // Текст ошибки fetch может содержать адрес с токеном — наружу только класс.
    return { sent: false, reason: t("guard.alert.network", { error: error.name }) };
  }
}

// --- Решение лаунчера ----------------------------------------------------------

/**
 * Что делать лаунчеру. Возвращает { start, enforced, state, message, alert }.
 * enforced — 2FA включена: лаунчер ставит плагину статичный список.
 * dryRun — только решить, ничего не писать и не отправлять.
 */
export async function enforceAtLaunch(kind, id, { env = process.env, dir = "", token = "", dryRun = false, fetchImpl } = {}) {
  // Решение читает лаунчер (консоль) — по-русски; сообщение владельцу в Telegram —
  // на языке панели этой машины.
  const t = ru();
  const owner = panelTranslator(env);
  const status = accessStatus(kind, id, { env, dir, t });
  const spec = kindOf(kind);
  const agent = (tr) => `${tr(spec.labelKey)} ${id}`;
  const ownerChanges = () => renderAll(status.changeItems ?? [], owner).join("\n");
  const decision = { kind, id, state: status.state, enforced: status.enrolled, changes: status.changes ?? [] };
  const cli = "node console-core/guard-cli.mjs";
  const ref = `${kind}:${id}`;
  // Ровно сверенный список — строкой: PowerShell 5.1, разбирая и собирая JSON заново,
  // портит списки из одного элемента. Дальше — approved-access.mjs.
  const allow = (projection, rest) => ({ ...decision, start: true, snapshot: JSON.stringify(projection), ...rest });
  switch (status.state) {
    case "off":
      return { ...decision, start: true, message: t("guard.launch.off") };
    case "approved":
      return allow(status.current, { message: t("guard.launch.approved") });
    case "empty":
      if (!dryRun) writeApproval(env, kind, id, status.current, "empty");
      return allow(status.current, { message: t("guard.launch.empty") });
    case "narrowed": {
      if (dryRun) return allow(status.current, { message: t("guard.launch.narrowed_dry") });
      {
        const path = sourcePath(kind, id, env, dir);
        writeFileAtomic(path, `${JSON.stringify(spec.apply(spec.read(path), status.current), null, 2)}\n`);
      }
      writeApproval(env, kind, id, status.current, "narrowing");
      const alert = await alertOwner(env, kind, id,
        owner("guard.alert.narrowed", { agent: agent(owner), changes: ownerChanges() }), { token, dir, fetchImpl, t });
      return allow(status.current, { alert, message: t("guard.launch.narrowed") });
    }
    case "drift": {
      let plan;
      try {
        plan = revertPlan(kind, id, status.approved, { env, dir });
      } catch (error) {
        return { ...decision, start: false, message: t("guard.launch.revert_failed", { error: messageOfText(error, t) }) };
      }
      if (dryRun) return allow(plan.target, { message: t("guard.launch.drift_dry") });
      // Сначала отложить и предупредить, потом откатить: откат — запись в файл, и
      // если она не удастся, агент не поднимется (ниже), а изменение не потеряется.
      // changes — по-русски для консоли и старых версий; changeItems — для перевода.
      withLock(env, () => writeFileAtomic(pendingPath(env, kind, id), `${JSON.stringify({
        kind, id, projection: status.current, approved: status.approved, changes: status.changes, changeItems: status.changeItems, detectedAt: new Date().toISOString(),
      }, null, 2)}\n`));
      logEvent(env, { type: "drift-reverted", kind, id, changes: status.changes });
      const alert = await alertOwner(env, kind, id,
        owner("guard.alert.drift", { agent: agent(owner), changes: ownerChanges(), cli, ref }),
        { token, dir, fetchImpl, t });
      // Всё, что вместе с расширением убрали (людей, группы, личку целиком), остаётся
      // убранным: revertPlan оставляет только общее.
      try {
        plan.write();
      } catch (error) {
        return { ...decision, start: false, alert, message: t("guard.launch.revert_failed", { error: messageOfText(error, t) }) };
      }
      return allow(plan.target, { alert, message: t("guard.launch.drift") });
    }
    case "unapproved":
      if (!dryRun) {
        withLock(env, () => writeFileAtomic(pendingPath(env, kind, id), `${JSON.stringify({
          kind, id, projection: status.current, approved: null, changes: status.changes, changeItems: status.changeItems, detectedAt: new Date().toISOString(),
        }, null, 2)}\n`));
        logEvent(env, { type: "unapproved-blocked", kind, id });
      }
      return { ...decision, start: false, message: t("guard.launch.unapproved", { cli, ref }) };
    case "tampered":
      if (!dryRun) logEvent(env, { type: "tampered-blocked", kind, id });
      return { ...decision, start: false, message: status.error ? t("guard.launch.tampered_error", { error: status.error }) : t("guard.launch.tampered", { cli, ref }) };
    default:
      return { ...decision, start: false, message: status.error ?? t("guard.launch.unreadable") };
  }
}

// --- Действия владельца ---------------------------------------------------------

/** Одобрить отложенное изменение (или текущий файл, если отложенного нет). Нужен код и
 *  expect — отпечаток того, что человеку ПОКАЗАЛИ до ввода кода (approvalTarget). */
export function approveAccess(kind, id, code, { env = process.env, dir = "", now = Date.now(), expect } = {}) {
  if (!expect) throw new TextError("guard.approve.stale");
  const check = verifyCode(env, code, now);
  if (!check.ok) throw codeError(check);
  return approveAccessVerified(kind, id, { env, dir, now, expect });
}

/** То же без проверки кода — для веб-панели, где код уже проверен входом в
 *  режим изменения доступа (elevation). Вызывать только после проверки кода. Без
 *  отпечатка показанного не одобряется ничего. */
export function approveAccessVerified(kind, id, { env = process.env, dir = "", now = Date.now(), expect } = {}) {
  if (!isEnrolled(env)) throw new TextError("guard.approve.not_enrolled");
  const spec = kindOf(kind);
  const target = approvalTarget(kind, id, { env, dir });
  if (!target) throw new TextError("guard.approve.nothing");
  if (!expect || expect !== target.hash) throw new TextError("guard.approve.stale");
  const path = sourcePath(kind, id, env, dir);
  const projection = target.projection;
  // Файл всегда переписывается в канонический вид: плагин должен читать ровно
  // то, что одобрено (строка вместо списка и т. п. — см. claudeShapeProblems).
  writeFileAtomic(path, `${JSON.stringify(spec.apply(spec.read(path), projection), null, 2)}\n`);
  const body = writeApproval(env, kind, id, projection, "totp", now);
  rmSync(pendingPath(env, kind, id), { force: true });
  return body;
}

/** Отказаться от отложенного изменения и вернуть файл к одобренному. Код не нужен: это сужение. */
export function revertAccess(kind, id, { env = process.env, dir = "" } = {}) {
  const approval = getApproval(env, kind, id);
  if (!approval?.valid) throw new TextError("guard.revert.no_approval");
  const status = accessStatus(kind, id, { env, dir });
  const pending = Boolean(status.pending);
  // Без кода — только сужение. Файл переписывается (revertPlan) лишь тогда,
  // когда он ШИРЕ одобренного: «вернуть одобренный» поверх сужения (владелец
  // убрал человека в терминале) вернуло бы убранного без кода. Найдено ревью.
  if (status.state !== "drift" && !pending) throw new TextError("guard.revert.nothing");
  let result = approval.projection;
  if (status.state === "drift") {
    const plan = revertPlan(kind, id, approval.projection, { env, dir });
    plan.write();
    result = plan.target;
  }
  rmSync(pendingPath(env, kind, id), { force: true });
  logEvent(env, { type: "reverted", kind, id, rewrote: status.state === "drift" });
  return result;
}

/** Что именно одобрит approve: отложенное, а если его нет — текущий файл.
 *  hash — отпечаток агента, нынешнего одобрения и нового списка: показывающий шлёт тот,
 *  что ПОКАЗАЛ, и одобряется только он. Сменилось одобрение — другая и разница, поэтому
 *  прежний отпечаток не годится. */
export function approvalTarget(kind, id, { env = process.env, dir = "", t = ru() } = {}) {
  // Отпечаток — по проекции, а не по тексту changes: язык показа на него не влияет.
  const status = accessStatus(kind, id, { env, dir, t });
  let stamp;
  try { stamp = approvalStamp(env, kind, id); } catch (error) { stamp = `unreadable: ${error.message}`; }
  const target = (source, projection, changes) => ({ source, projection, changes: changes ?? [], hash: projectionHash({ kind, id, stamp, projection }) });
  if (status.pending?.projection) return target("pending", status.pending.projection, status.pending.changes);
  return status.current ? target("current", status.current, status.changes) : null;
}

export function projectionHash(projection) {
  return createHmac("sha256", "agent-console-projection").update(canonical(projection)).digest("hex").slice(0, 24);
}

/** Вид общего списка агента реестра (guardKind его движка) или null — агента нет. */
function registryGuardKind(id, env = process.env) {
  let agents = [];
  try { agents = readJson(configPath(env))?.agents; } catch { agents = []; }
  const agent = (Array.isArray(agents) ? agents : []).find((a) => String(a?.id) === String(id));
  return agent && isEngine(agent.engine) ? engineOf(agent.engine).guardKind : null;
}

/**
 * Все агенты, у которых есть поверхность доступа: реестр + Codex + секретари. rowKind — вид, по
 * которому агент стоит строкой в панели: у профилей чатов (claude-chats) — вид общего списка его
 * движка (claude у агента Claude, codex-registry у агента под мостом Codex), у остальных — свой.
 */
export function listGuardedAgents(env = process.env) {
  const agents = [];
  const registry = readJson(configPath(env));
  // Агент Codex реестра — вид codex-registry (его список — access.json); папка
  // с прежним agent.json у перенесённого агента остаётся, но её список больше
  // никто не исполняет, и сверять его значило бы требовать одобрения мёртвого.
  const registeredCodex = new Set();
  for (const agent of Array.isArray(registry?.agents) ? registry.agents : []) {
    if (!agent?.id) continue;
    // Виды сверки — по таблице движков: общий список и полномочия чатов, если движок их знает.
    // Агента незнакомого движка не поднимет ни один лаунчер — сверять у него нечего.
    if (!isEngine(agent.engine)) continue;
    const caps = engineOf(agent.engine);
    for (const kind of [caps.guardKind, caps.chatsGuardKind].filter(Boolean)) agents.push({ kind, id: String(agent.id), rowKind: caps.guardKind });
    if (caps.guardKind === "codex-registry") registeredCodex.add(String(agent.id));
  }
  for (const [kind, root, name] of [["codex", codexChannelsRoot(env), "agent.json"], ["secretary", secretaryRoot(env), "secretary.json"]]) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (kind === "codex" && registeredCodex.has(entry.name)) continue;
      if (entry.isDirectory() && existsSync(join(root, entry.name, name))) agents.push({ kind, id: entry.name, rowKind: kind });
    }
  }
  return agents;
}

/**
 * Разовая миграция: текущие списки всех агентов — одобренные. Повтор ничего не
 * меняет (одобренное и так совпадает). dryRun — показать, ничего не писать и кода не требовать.
 * expect — показанный план: набор агентов или любой список с тех пор изменился — отказ.
 */
export function snapshotAll({ env = process.env, code = "", dryRun = false, now = Date.now(), expect = null, t = ru() } = {}) {
  const plan = listGuardedAgents(env).map(({ kind, id }) => {
    try {
      const { projection } = readProjection(kind, id, { env });
      const approval = isEnrolled(env) ? getApproval(env, kind, id) : null;
      const same = approval?.valid && canonical(approval.projection) === canonical(projection);
      return { kind, id, projection, action: same ? "unchanged" : "approve" };
    } catch (error) {
      return { kind, id, action: "error", error: messageOfText(error, t) };
    }
  });
  if (dryRun) return plan;
  if (!isEnrolled(env)) throw new TextError("guard.snapshot.enroll_first");
  if (expect && canonical(expect) !== canonical(plan)) throw new TextError("guard.approve.stale");
  if (plan.some((p) => p.action === "approve")) {
    const check = verifyCode(env, code, now);
    if (!check.ok) throw codeError(check);
    for (const item of plan) {
      if (item.action !== "approve") continue;
      writeApproval(env, item.kind, item.id, item.projection, "migration", now);
      rmSync(pendingPath(env, item.kind, item.id), { force: true });
    }
  }
  return plan;
}

/** Вид агента и id из «kind:id» или голого id (ищется по всем видам). */
export function resolveAgentRef(ref, env = process.env) {
  const text = String(ref ?? "").trim();
  const match = /^(claude-chats|claude|codex-registry|codex|secretary):(.+)$/.exec(text);
  if (match) return { kind: match[1], id: match[2] };
  const found = listGuardedAgents(env).filter((a) => a.id === text);
  if (found.length === 1) return found[0];
  if (found.length > 1) throw new TextError("guard.ref.ambiguous", { id: text, options: found.map((f) => `${f.kind}:${f.id}`).join(", ") });
  throw new TextError("guard.ref.unknown", { id: text });
}

/** Аварийная остановка: личка выключена, списки — общая часть одобренного и файла (как
 *  при откате, meetClaude). Код не нужен: никому доступ это не даёт. Одобренное целиком
 *  вернуло бы группы и людей, которых убрали после одобрения (сужение принимается само). */
export function disableAccess(kind, id, { env = process.env } = {}) {
  if (kind !== "claude" && kind !== "codex-registry") throw new TextError("guard.disable.kind");
  const spec = kindOf(kind);
  const path = sourcePath(kind, id, env, "");
  const approval = isEnrolled(env) ? getApproval(env, kind, id) : null;
  const raw = spec.read(path);
  const current = spec.project(raw);
  // Одобренного нет (2FA выключена, агент новый) — списки остаются как есть,
  // меняется только политика: остановка не должна стирать, кому агент отвечал.
  // Одобренным такой список не становится: люди в нём не проверены.
  const base = approval?.valid ? spec.meet(approval.projection, current, raw) : current;
  const target = { ...base, dmPolicy: "disabled" };
  // Страховка: ошибка в meet не должна расширить одобренное.
  if (approval?.valid && !["same", "narrower"].includes(spec.compare(approval.projection, target))) throw new TextError("guard.revert.nothing");
  writeFileAtomic(path, `${JSON.stringify(spec.apply(raw, target), null, 2)}\n`);
  if (approval?.valid) {
    writeApproval(env, kind, id, target, "kill-switch");
    rmSync(pendingPath(env, kind, id), { force: true });
  }
  return target;
}

/** Отпечаток действующего одобрения: сменилось одобрение — сменился и он. */
function approvalStamp(env, kind, id) {
  const approval = getApproval(env, kind, id);
  return canonical(approval ? [approval.valid, approval.approvedAt ?? "", approval.projection] : null);
}

/**
 * Точный результат изменения — до кода и до записи. Основа — файл, прочитанный ОДИН раз и
 * сверенный с подписанным списком: он равен одобренному или уже него. Иначе — отказ: правка
 * «поверх» неодобренного изменения одобрила бы и его. Отложенное изменение сюда не входит.
 */
function planAccessChange(kind, id, transform, { env, dir = "" }) {
  if (!isEnrolled(env)) throw new TextError("guard.change.not_enrolled");
  const spec = kindOf(kind);
  const path = sourcePath(kind, id, env, dir);
  const stamp = approvalStamp(env, kind, id);
  const approval = getApproval(env, kind, id);
  const raw = spec.read(path);
  const base = spec.project(raw);
  const relation = approval?.valid ? spec.compare(approval.projection, base) : "";
  const clean = !(spec.problems?.(raw).length)
    && (approval ? ["same", "narrower"].includes(relation) : !grantsSomeone(kind, base));
  if (!clean) throw new TextError("guard.change.bypassed");
  const next = transform(spec.apply(raw, base));
  return { kind, id, path, stamp, base: canonical(raw), next, projection: spec.project(next) };
}

/** Записать и подписать ровно план; с тех пор что-то изменилось — отказ, и ничего не записано. */
function assertFresh(plan, env) {
  if (approvalStamp(env, plan.kind, plan.id) !== plan.stamp || canonical(kindOf(plan.kind).read(plan.path)) !== plan.base) {
    throw new TextError("guard.approve.stale");
  }
}

function commitAccessChange(plan, how, { env, now = Date.now() }) {
  const { kind, id, path } = plan;
  assertFresh(plan, env);
  writeFileAtomic(path, `${JSON.stringify(plan.next, null, 2)}\n`);
  // Подписан посчитанный список, а не перечитанный файл: правка, попавшая между
  // записью и подписью, останется неодобренной, и запуск её откатит.
  writeApproval(env, kind, id, plan.projection, how, now);
  return plan.projection;
}

/**
 * Изменение из панели: код уже проверен входом в режим изменения доступа.
 * transform получает список и возвращает новый. Возвращает новую проекцию. dir — каталог
 * нового агента: в реестре его ещё нет, и место по id не узнать.
 */
export function changeAccessApproved(kind, id, transform, { env = process.env, how = "panel", dir = "" } = {}) {
  return commitAccessChange(planAccessChange(kind, id, transform, { env, dir }), how, { env });
}

/**
 * То же одной командой с кодом (guard-cli grant). Код проверяется ДО записи: неверный,
 * повторный или заблокированный не меняет ни списка, ни одобрения, ни отложенного.
 * Раньше список менялся первым, а при неверном коде «откатывался» — и часть изменений
 * оставалась; верный код одобрял и чужую правку файла (30.11.2026).
 */
export function changeAccessWithCode(kind, id, code, transform, { env = process.env, now = Date.now() } = {}) {
  return changeManyWithCode([{ kind, id, transform }], code, { env, now })[0];
}

/**
 * Несколько изменений, у одного или разных агентов, одним кодом. Планы — до кода; не
 * сложился хоть один, неверный код или список успел измениться — не пишется ничего.
 * Возвращает новые проекции в том же порядке.
 */
export function changeManyWithCode(changes, code, { env = process.env, now = Date.now() } = {}) {
  if (!changes.length) throw new TextError("guard.change.nothing");
  const plans = changes.map(({ kind, id, transform }) => planAccessChange(kind, id, transform, { env }));
  const check = verifyCode(env, code, now);
  if (!check.ok) throw codeError(check);
  for (const plan of plans) assertFresh(plan, env);
  return plans.map((plan) => commitAccessChange(plan, "grant", { env, now }));
}

/**
 * Перенос агента Codex в реестр (install\import-codex-agents.mjs): одобренный
 * список прежней схемы — {allowedUserId} в agent.json — переносится на новый
 * access.json, если новый допускает РОВНО того же человека и только в личку. Это
 * не расширение доступа, а тот же человек в другом файле, поэтому кода не нужно.
 * Иначе (одобренного нет, подпись не сходится, люди разные) — ничего не пишется:
 * агент встанет «не одобрен», и владелец одобрит сам. Возвращает, что сделано.
 */
export function carryCodexApproval(id, { env = process.env, now = Date.now() } = {}) {
  if (!isEnrolled(env)) return { carried: false, reason: ru()("guard.carry.not_enrolled") };
  const legacy = getApproval(env, "codex", id);
  if (!legacy?.valid) return { carried: false, reason: ru()("guard.carry.no_legacy") };
  const current = readProjection("codex-registry", id, { env }).projection;
  const only = String(legacy.projection.allowedUserId ?? "");
  const same = only && current.dmPolicy !== "pairing" && current.allowFrom.length === 1 && current.allowFrom[0] === only
    && Object.keys(current.groups).length === 0;
  if (!same) return { carried: false, reason: ru()("guard.carry.mismatch") };
  writeApproval(env, "codex-registry", id, current, "migration", now);
  return { carried: true, reason: ru()("guard.carry.done") };
}
