// Токен бота агента Codex.
//
// Linux и macOS: <каталог консоли>/secrets/codex/<id>.token, 0600 в каталоге 0700. Открытым
// текстом, потому что связки ключей на серверах нет. Именно в каталоге консоли, а не в
// каталоге агента: все агенты — один пользователь, 0600 их друг от друга не закрывает, а
// каталоги агентов Codex песочница оставляет читаемыми (isolation.mjs). Каталог консоли
// закрыт для чтения всем агентам. Песочницу danger-full-access это не ограничивает.
//
// Windows: token.dpapi в каталоге состояния агента.
// Формат — тот же, что всегда писал лаунчер Codex: вывод ConvertFrom-SecureString,
// то есть строка, зашифрованная DPAPI ключом ТЕКУЩЕЙ учётной записи Windows. Её
// не расшифрует ни другой пользователь машины, ни песочница Codex (она исполняет
// команды модели под своей учётной записью CodexSandboxOffline — проверено
// исполнением 31.10.2026: ConvertTo-SecureString в песочнице падает).
//
// Шифрует сам PowerShell: у Node нет доступа к DPAPI. Токен идёт ему через stdin,
// а не аргументом: аргументы процесса видны любому процессу того же пользователя.
// Значение токена отсюда не возвращается и в текст ошибки не попадает.

import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { basename, join, resolve } from "node:path";

import { writeFileAtomic } from "./fsutil.mjs";
import { isPlausibleBotToken } from "./envfile.mjs";
import { TextError } from "./i18n.mjs";
import { consoleHome } from "./paths.mjs";
import { securePrivateDir } from "./private-dirs.mjs";
import { windowsPowerShellEnv } from "./winps.mjs";
import { windowsProgram } from "./platform/exec-search.mjs";
import { secretsViaDpapi } from "./platform/files.mjs";

const ENCRYPT = [
  "$ErrorActionPreference = 'Stop'",
  "$plain = [Console]::In.ReadToEnd().Trim()",
  "ConvertTo-SecureString $plain -AsPlainText -Force | ConvertFrom-SecureString",
].join("; ");

const DECRYPT = [
  "$ErrorActionPreference = 'Stop'",
  "$secure = [Console]::In.ReadToEnd().Trim() | ConvertTo-SecureString",
  "[Console]::Out.Write((New-Object Net.NetworkCredential('', $secure)).Password)",
].join("; ");

/**
 * Зашифровать строку DPAPI текущей учётной записи (Windows). Значение — через stdin. → hex
 * или null (не вышло). Им же шифруется ключ облачного поставщика (console-core/deepseek.mjs).
 */
export function dpapiProtect(value, { powershell = windowsProgram("powershell.exe"), env = process.env } = {}) {
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", ENCRYPT], {
    input: String(value), encoding: "utf8", windowsHide: true, timeout: 60_000, env: windowsPowerShellEnv(env),
  });
  const encrypted = String(result.stdout ?? "").trim();
  return result.status === 0 && /^[0-9a-f]{16,}$/i.test(encrypted) ? encrypted : null;
}

/** Расшифровать то, что дал dpapiProtect. → строка или "" (не вышло). */
export function dpapiUnprotect(encrypted, { powershell = windowsProgram("powershell.exe"), env = process.env } = {}) {
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", DECRYPT], {
    input: String(encrypted).trim(), encoding: "utf8", windowsHide: true, timeout: 60_000, env: windowsPowerShellEnv(env),
  });
  return result.status === 0 ? String(result.stdout ?? "").trim() : "";
}

/**
 * То же, что dpapiUnprotect, но без остановки процесса: PowerShell на Windows поднимается до
 * минуты, а демон сервера моделей в это время обслуживает шлюзы. → строка или "".
 */
export function dpapiUnprotectAsync(encrypted, { powershell = windowsProgram("powershell.exe"), env = process.env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (value) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    let child;
    try {
      child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-Command", DECRYPT], { windowsHide: true, env: windowsPowerShellEnv(env), stdio: ["pipe", "pipe", "ignore"] });
    } catch { resolve(""); return; }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* уже вышел */ } finish(""); }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { if (out.length < 64 * 1024) out += chunk; });
    child.on("error", () => finish(""));
    child.on("close", (code) => finish(code === 0 ? out.trim() : ""));
    child.stdin.on("error", () => { /* вышел раньше, чем прочёл */ });
    child.stdin.end(String(encrypted).trim());
  });
}

export function codexTokenPath(stateDir, { env = process.env, platform = process.platform } = {}) {
  if (secretsViaDpapi(platform)) return join(stateDir, "token.dpapi");
  const id = basename(resolve(stateDir));
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new TextError("registry.token.bad_dir", { id });
  return join(consoleHome(env), "secrets", "codex", `${id}.token`);
}

/**
 * Токен на Linux и macOS; нет файла — пусто. Ссылка, чужой файл или права шире 0600 —
 * ошибка: токен могли прочитать или подменить. Проверяется уже открытый файл.
 */
export function readCodexToken(stateDir, { env = process.env, platform = process.platform } = {}) {
  if (secretsViaDpapi(platform)) throw new TextError("registry.token.windows_launcher");
  const path = codexTokenPath(stateDir, { env, platform });
  let fd;
  // NONBLOCK: подложенный именованный канал иначе подвесил бы открытие.
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if (error.code === "ENOENT") return "";
    if (error.code === "ELOOP") throw new TextError("files.error.not_private", { path });
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (info.uid !== process.getuid()) throw new TextError("files.error.foreign_owner", { path });
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw new TextError("files.error.not_private", { path });
    return readFileSync(fd, "utf8").trim();
  } finally { closeSync(fd); }
}

export function hasCodexToken(stateDir, { env = process.env, platform = process.platform } = {}) {
  if (!secretsViaDpapi(platform)) {
    // Панели нужен ответ «есть или нет»; причину отказа покажет запуск агента.
    try { return isPlausibleBotToken(readCodexToken(stateDir, { env, platform })); } catch { return false; }
  }
  const path = codexTokenPath(stateDir, { env, platform });
  return existsSync(path) && /^[0-9a-f]{16,}$/i.test(readFileSync(path, "ascii").trim());
}

/** Токен для отправки от имени бота самой панелью; на Windows расшифровывается под тем же пользователем. */
export function openCodexToken(stateDir, { powershell = windowsProgram("powershell.exe"), env = process.env, platform = process.platform } = {}) {
  if (!secretsViaDpapi(platform)) return readCodexToken(stateDir, { env, platform });
  if (!hasCodexToken(stateDir, { env, platform })) return "";
  const token = dpapiUnprotect(readFileSync(codexTokenPath(stateDir, { env, platform }), "ascii"), { powershell, env });
  return isPlausibleBotToken(token) ? token : "";
}

/**
 * То же, что openCodexToken, но расшифровка на Windows — без остановки процесса (dpapiUnprotectAsync):
 * панель в это время отвечает другим страницам.
 */
export async function openCodexTokenAsync(stateDir, { powershell = windowsProgram("powershell.exe"), env = process.env, platform = process.platform } = {}) {
  if (!secretsViaDpapi(platform)) return readCodexToken(stateDir, { env, platform });
  if (!hasCodexToken(stateDir, { env, platform })) return "";
  const token = await dpapiUnprotectAsync(readFileSync(codexTokenPath(stateDir, { env, platform }), "ascii"), { powershell, env });
  return isPlausibleBotToken(token) ? token : "";
}

/** Записать токен (на Windows — зашифровав). powershell — для проверок (подмена исполняемого). */
export function writeCodexToken(stateDir, token, { powershell = windowsProgram("powershell.exe"), env = process.env, platform = process.platform } = {}) {
  const value = String(token ?? "").trim();
  if (!isPlausibleBotToken(value)) throw new TextError("registry.token.bad_format");
  if (!secretsViaDpapi(platform)) {
    const path = codexTokenPath(stateDir, { env, platform });
    for (const dir of [consoleHome(env), join(consoleHome(env), "secrets"), join(consoleHome(env), "secrets", "codex")]) securePrivateDir(dir);
    writeFileAtomic(path, `${value}\n`);
    return { tokenSet: true };
  }
  // Окружение без PSModulePath: из-под pwsh иначе не грузится модуль с ConvertTo-SecureString
  // (console-core/winps.mjs). stderr не показывается: в нём мог бы оказаться сам токен.
  const encrypted = dpapiProtect(value, { powershell, env });
  if (!encrypted) throw new TextError("registry.token.dpapi_failed");
  writeFileAtomic(codexTokenPath(stateDir, { env, platform }), `${encrypted}\n`);
  return { tokenSet: true };
}
