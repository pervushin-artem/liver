// Запуск git для обновления и номера версии (update.mjs, code-version.mjs, install-finish.mjs).
//
// git — свой из установки (runtime, console-core/platform/bundled.mjs), если он есть, а не
// первый в PATH: у человека бывает свой git со своими настройками. Настройки, которые меняют
// вывод разбираемых команд, выключены всегда (GIT_SAFE_CONFIG): log.showSignature вставляет
// строки подписи в git log --format, color.ui=always — цвет, core.quotepath — кавычки.
//
// Сеть: на Windows git не берёт прокси системы — его передаёт gitProxyEnv
// (console-core/platform/git-proxy.mjs). Ошибку fetch разбирает
// isNetworkError: нет сети — повтор скоро, иное (метка, ссылка, права) — причина словами git.

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

import { bundledGit } from "./platform/bundled.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке

export { gitProxyEnv, windowsSystemProxy } from "./platform/git-proxy.mjs";

/** Перед каждой командой: вывод не зависит от настроек человека. */
export const GIT_SAFE_CONFIG = ["-c", "log.showSignature=false", "-c", "color.ui=never", "-c", "core.quotepath=off"];

/** git для копии в root: свой из её runtime, иначе из PATH. */
export const gitProgram = (root, options = {}) => bundledGit({ app: root, ...options }) ?? "git";

const gitEnv = (extra = {}) => ({ ...process.env, GIT_TERMINAL_PROMPT: "0", ...extra });
const run = promisify(execFile);

/** Асинхронный git в папке root: (args, {timeoutMs, env}) → stdout без концевых пробелов. */
export function gitRunner(root, { program = gitProgram(root), timeoutMs: defaultTimeout = 60_000 } = {}) {
  return async (args, { timeoutMs = defaultTimeout, env } = {}) => (await run(program, [...GIT_SAFE_CONFIG, ...args], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: gitEnv(env),
  })).stdout.trim();
}

/** То же синхронно, без вывода ошибок (номер версии для заголовка окна). */
export function gitRunnerSync(root, { program = gitProgram(root), timeoutMs = 15_000 } = {}) {
  return (args) => execFileSync(program, [...GIT_SAFE_CONFIG, ...args], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"], env: gitEnv(),
  }).trim();
}

// Ошибки сети: curl (через git-remote-https) пишет их по-английски всегда, а LC_ALL=C у fetch
// делает английскими и слова самого git.
const NETWORK_RE = new RegExp([
  "could not resolve (host|proxy)", "couldn't resolve", "temporary failure in name resolution", "name or service not known",
  "failed to connect", "couldn't connect", "connection (timed out|refused|reset|was reset|aborted)", "operation timed out",
  "timeout was reached", "timed out", "network is unreachable", "no route to host", "\\bssl", "\\btls\\b", "schannel", "gnutls",
  "certificate", "recv failure", "send failure", "empty reply", "transfer closed", "http/2 stream", "early eof",
  "remote end hung up", "rpc failed", "failure when receiving", "failed sending data", "operation too slow", "getaddrinfo", "unexpected disconnect", "proxy", "returned error: 5\\d\\d",
].join("|"), "i");

/** Сбой git из-за сети (нет связи, прокси, TLS, предел времени), а не из-за самой копии. */
export function isNetworkError(error) {
  if (error?.killed || error?.code === "ETIMEDOUT") return true;   // предел времени execFile
  if (error?.code === "ENOENT") return false;                        // нет самого git
  const text = String(error?.stderr ?? "").trim() || String(error?.message ?? error ?? "");
  return NETWORK_RE.test(text);
}

/** Причина словами git: строка fatal:/error: (или первая), без лишнего. */
export function gitReason(error) {
  const text = String(error?.stderr ?? "").trim() || String(error?.message ?? error ?? "");
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines[0] ?? "";
  return line.replace(/^(fatal|error):\s*/i, "").slice(0, 300);
}
