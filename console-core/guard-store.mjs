// Хранилище 2FA и одобренных списков (guard.mjs): файлы каталога security, его права
// (только текущий пользователь), межпроцессная блокировка, ключ и подпись HMAC, журнал
// событий, тексты данными { key, params }. Общее для guard.mjs, guard-totp.mjs и guard-kinds.mjs.

import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { withFileLock } from "./file-lock.mjs";
import { stripBom, writeFileAtomic } from "./fsutil.mjs";
import { appendLog } from "./log-file.mjs";
import { windowsPowerShellEnv } from "./winps.mjs";
import { TextError, translator } from "./i18n.mjs";
import { securityDir } from "./paths.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { hasPosixModes } from "./platform/files.mjs";

export const FILES = {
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
export const ru = () => translator("ru");

/** Фраза { key, params } на языке t; вложенные фразы в params переводит сам t (i18n.js). */
export function renderText(item, t = ru()) {
  return typeof item === "string" ? item : t(item.key, item.params);
}
export const renderAll = (items, t) => items.map((item) => renderText(item, t));
export const text = (key, params = {}) => ({ key, params });

export function file(env, name) {
  return join(securityDir(env), FILES[name]);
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
  if (hasPosixModes()) { chmodSync(path, 0o700); return; }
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
//
// Замок — общий (file-lock.mjs): брошенный снимается строго один раз, свой — по жетону. Имя
// файла и срок 10 с — те же, что у процессов прежней версии: она держит тот же файл пустым и
// чужой снимает по этому же возрасту. Внутри — только правка файлов каталога security.

/** alive — жив ли процесс, державший замок (подмена — для тестов гонки). */
export function withLock(env, fn, { alive } = {}) {
  ensureSecurityDir(env);
  return withFileLock(file(env, "lock"), fn, { timeoutMs: 5000, staleMs: 10_000, alive, busy: () => new TextError("guard.error.store_busy") });
}

// --- Ключ подписи --------------------------------------------------------------

export function readKey(env) {
  const path = file(env, "key");
  if (!existsSync(path)) return null;
  const hex = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new TextError("guard.error.key_corrupt");
  return Buffer.from(hex, "hex");
}

export function ensureKey(env) {
  const existing = readKey(env);
  if (existing) return existing;
  ensureSecurityDir(env);
  const key = randomBytes(32);
  writeFileAtomic(file(env, "key"), `${key.toString("hex")}\n`);
  return key;
}

export function signature(key, value) {
  return createHmac("sha256", key).update(`agent-console-access|${canonical(value)}`).digest("hex");
}

export function signatureValid(key, value, sig) {
  const expected = Buffer.from(signature(key, value), "hex");
  const given = Buffer.from(String(sig ?? ""), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Журнал событий безопасности хранится с запасом: текущая часть и десять прежних по 1 МБ
// (events.log.1 … .10) — около 50 тысяч событий, при обычной работе годы. Исчезает старшее не
// молча: на её месте в журнале остаётся строка log-dropped — сколько событий ушло и за какие дни.
const EVENTS_KEEP = 10;
const eventLine = (event) => `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;

function droppedEvents(path) {
  let lines = [];
  try { lines = stripBom(readFileSync(path, "utf8")).split("\n").filter(Boolean); } catch { /* не прочиталась — скажем, что ушла, без счёта */ }
  const at = (line) => { try { return JSON.parse(line).at ?? null; } catch { return null; } };
  return eventLine({ type: "log-dropped", events: lines.length, from: at(lines[0] ?? ""), to: at(lines.at(-1) ?? "") });
}

export function logEvent(env, event, { maxBytes } = {}) {
  try { appendLog(file(env, "events"), eventLine(event), { maxBytes, keep: EVENTS_KEEP, onDrop: droppedEvents }); } catch { /* журнал вспомогательный */ }
}
