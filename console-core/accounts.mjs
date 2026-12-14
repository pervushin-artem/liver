// Аккаунты провайдеров: подключена ли панель к Claude и к ChatGPT (Codex) и сколько
// лимита осталось.
//
// Запрос владельца (23.11.2026): в шапке рядом с лимитом Claude — лимит Codex, а если
// аккаунт не подключён, вместо лимита кнопка «Подключить», открывающая вход.
//
// Источники — документированные интерфейсы самих инструментов, без чтения их
// файлов с секретами:
//   Claude — `claude auth status` (JSON: loggedIn, subscriptionType); расход — снимок
//            строки состояния (usage.mjs), его пишут сами агенты;
//   Codex  — `codex app-server`: account/read (вход и тариф) и account/rateLimits/read
//            (окна 5 ч и неделя). Это тот же исполняемый файл, что у моста Codex, и тот
//            же вход (%USERPROFILE%\.codex): подключил здесь — подключены все агенты Codex.
// Вход: Claude — окно консоли с `claude auth login` (он сам откроет браузер); Codex —
// account/login/start даёт ссылку входа ChatGPT, панель открывает её во вкладке,
// а процесс app-server ждёт завершения входа (account/login/completed).
//
// Почта и id аккаунтов наружу не отдаются: панель показывает только «подключено» и
// тариф — скриншот шапки не должен раскрывать, чей это аккаунт.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { bundledCodexPath } from "../codex-bridge/codex-binary.mjs";
import { pluginInstalled } from "./claude-setup.mjs";
import { TextError, panelTranslator } from "./i18n.mjs";
import { windowsProgram } from "./platform/exec-search.mjs";
import { createConsoles } from "./platform/consoles.mjs";
import { claudeProgram, nodeChildEnv } from "./platform/programs.mjs";

/** Сессия tmux со входом Claude на Linux и macOS: её видно вкладкой в полосе консолей Liver. */
export const CLAUDE_LOGIN_SESSION = "login-claude";

/**
 * Где идёт `claude auth login`. Windows — своё окно консоли. Linux и macOS — сессия tmux
 * панели (как консоли агентов), её экран и ввод — в полосе консолей окна Liver; окна
 * терминала там у панели нет. Нет tmux — понятная ошибка, а не падение сервера.
 */
export function defaultOpenLogin({ env = process.env, platform = process.platform, consoles = createConsoles(), spawnImpl = spawn } = {}) {
  // Вход — последний шаг подготовки: сначала она ставит, чего не хватает (claude-setup.mjs).
  const command = [process.execPath, fileURLToPath(new URL("./claude-setup.mjs", import.meta.url))];
  if (platform === "win32") {
    return (title) => {
      const child = spawnImpl(windowsProgram("cmd.exe"), ["/c", "start", `"${title}"`, "cmd", "/k", `""${command[0]}" "${command[1]}""`], { env: nodeChildEnv(childEnv(env)), windowsHide: false, detached: true, stdio: "ignore", shell: false, windowsVerbatimArguments: true });
      child.once("error", () => {});   // окно не открылось — ответ панели уже ушёл, сервер не падает
      child.unref();
    };
  }
  return () => {
    if (!consoles.available()) throw new TextError("registry.accounts.no_tmux");
    consoles.stop(CLAUDE_LOGIN_SESSION);   // прежний вход, брошенный на полпути
    consoles.start(CLAUDE_LOGIN_SESSION, { cwd: homedir(), command, width: 120, height: 30 });
  };
}

// Система без Codex не должна ронять всю панель при импорте: пути нет — нет и входа.
export const CODEX_EXE = (() => { try { return bundledCodexPath(); } catch { return ""; } })();

const CLAUDE_TTL_MS = 5 * 60_000;
const CODEX_TTL_MS = 2 * 60_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const OPENAI_AUTH_PREFIX = "https://auth.openai.com/";

/** Ответ `claude auth status` → {connected, plan}. Непонятный ответ — «не подключено». */
export function parseClaudeStatus(text) {
  try {
    const raw = JSON.parse(String(text ?? ""));
    const connected = raw?.loggedIn === true;
    return { connected, plan: connected ? planLabel(raw.subscriptionType) : "" };
  } catch {
    return { connected: false, plan: "" };
  }
}

function planLabel(value) {
  const plan = String(value ?? "").trim();
  return plan ? plan[0].toUpperCase() + plan.slice(1) : "";
}

/** Окно лимита Codex → форма снимка Claude (used_percentage, resets_at в секундах). */
function codexWindow(raw) {
  const used = Number(raw?.usedPercent);
  if (!Number.isFinite(used)) return null;
  const resets = Number(raw?.resetsAt);
  return { used_percentage: Math.round(used * 10) / 10, resets_at: Number.isFinite(resets) ? resets : null, expired: false };
}

/**
 * Ответ account/rateLimits/read → {five_hour, seven_day} в той же форме, что расход
 * Claude: шапка рисует оба одной функцией. Окно узнаётся по длительности (300 мин,
 * 10080 мин), а не по месту: primary/secondary — порядок, а не смысл.
 */
export function codexUsageFrom(result) {
  const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (!limits || typeof limits !== "object") return null;
  const usage = { five_hour: null, seven_day: null };
  for (const raw of [limits.primary, limits.secondary]) {
    if (!raw) continue;
    const window = codexWindow(raw);
    if (!window) continue;
    const minutes = Number(raw.windowDurationMins);
    if (minutes >= 7 * 24 * 60 - 60) usage.seven_day ??= window;
    else if (minutes > 0 && minutes <= 24 * 60) usage.five_hour ??= window;
  }
  return usage.five_hour || usage.seven_day ? usage : null;
}

/** Ответ account/read → {connected, plan}. */
export function parseCodexAccount(result) {
  const account = result?.account;
  const connected = Boolean(account && typeof account === "object" && account.type);
  return { connected, plan: connected ? planLabel(account.planType) : "" };
}

/** Окружение для дочерних процессов: без переменных сессии Claude Code (иначе «дочерняя» сессия). */
function childEnv(env) {
  const clean = { ...env };
  for (const key of Object.keys(clean)) if (/^CLAUDE_?CODE|^CLAUDECODE$/i.test(key)) delete clean[key];
  return clean;
}

function runText(command, args, { env, spawnImpl = spawn, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawnImpl(command, args, { env: childEnv(env), windowsHide: true, shell: process.platform === "win32" && !/\.exe$/i.test(command) });
    } catch { resolve(""); return; }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* уже вышел */ } resolve(out); }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => { out += chunk; });
    child.on("error", () => { clearTimeout(timer); resolve(""); });
    child.on("close", () => { clearTimeout(timer); resolve(out); });
  });
}

/**
 * Минимальный клиент app-server Codex (JSON-RPC по строкам stdio) — тот же протокол,
 * что у моста (codex-bridge/bridge.mjs, AppServerClient).
 */
export function openCodexAppServer({ exe = CODEX_EXE, env = process.env, spawnImpl = spawn, cwd } = {}) {
  const child = spawnImpl(exe, ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: childEnv(env), cwd });
  const pending = new Map();
  const listeners = new Set();
  let nextId = 1;
  let closed = false;
  const failAll = (error) => { for (const p of pending.values()) p.reject(error); pending.clear(); };
  child.on("error", (error) => { closed = true; failAll(error); });
  child.on("exit", () => { closed = true; failAll(new TextError("registry.accounts.server_exited")); });
  child.stderr?.on("data", () => {});
  const write = (message) => { if (!closed && child.stdin?.writable) child.stdin.write(`${JSON.stringify(message)}\n`); };
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const p = pending.get(message.id);
      if (!p) return;
      pending.delete(message.id);
      if (message.error) p.reject(message.error.message != null ? new Error(message.error.message) : new TextError("registry.accounts.server_error"));
      else p.resolve(message.result);
      return;
    }
    if (message.id !== undefined && message.method === "currentTime/read") {
      write({ id: message.id, result: { currentTimeAt: Math.floor(Date.now() / 1000) } });
      return;
    }
    if (message.id !== undefined && message.method) { write({ id: message.id, error: { code: -32601, message: "method not supported" } }); return; }
    if (message.method) for (const listener of listeners) listener(message);
  });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    if (closed) { reject(new TextError("registry.accounts.server_not_running")); return; }
    const id = nextId++;
    pending.set(id, { resolve, reject });
    write({ method, id, params });
  });
  return {
    request,
    onNotification(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async initialize() {
      await request("initialize", { clientInfo: { name: "liver_panel", title: "Liver panel", version: "1.0.0" }, capabilities: { experimentalApi: true, requestAttestation: false } });
      write({ method: "initialized", params: {} });
    },
    close() { closed = true; try { child.kill(); } catch { /* уже вышел */ } },
    get closed() { return closed; },
  };
}

/** key — ключ словаря текста ошибки по истечении срока. */
function withTimeout(promise, ms, key) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new TextError(key)), ms); })]).finally(() => clearTimeout(timer));
}

/**
 * Аккаунты для веб-панели. Всё тяжёлое (запуск CLI) кэшируется: шапка спрашивает
 * раз в 30 секунд, а `claude auth status` и app-server стоят секунду-две.
 * Зависимости внедряются — тесты подменяют их без настоящих CLI.
 */
export function createAccounts({
  env = process.env,
  clock = () => Date.now(),
  // Тот же claude, что у агентов (~/.local/bin, если там): ярлык и автозапуск дают PATH без него.
  claudeStatus = () => runText(claudeProgram({ home: homedir() }), ["auth", "status"], { env }),
  plugin = () => pluginInstalled({ env }),
  codexExe = CODEX_EXE,
  openCodex = (options) => openCodexAppServer({ exe: codexExe, env, ...options }),
  openLogin = defaultOpenLogin({ env }),
} = {}) {
  let claudeCache = null;
  let codexCache = null;
  let codexLogin = null;

  async function claude(force) {
    if (!force && claudeCache && clock() - claudeCache.at < CLAUDE_TTL_MS) return claudeCache.value;
    const account = parseClaudeStatus(await claudeStatus());
    // Без плагина Telegram агент Claude не услышит сообщений: «Подключить» доставит его.
    const value = plugin() ? account : { connected: false, plan: "" };
    claudeCache = { at: clock(), value };
    return value;
  }

  async function codex(force) {
    if (!force && codexCache && clock() - codexCache.at < CODEX_TTL_MS) return codexCache.value;
    let value = { connected: false, plan: "", usage: null, available: existsSync(codexExe) };
    if (value.available) {
      const server = openCodex({});
      try {
        await withTimeout(server.initialize(), 20_000, "registry.accounts.no_answer");
        const account = parseCodexAccount(await withTimeout(server.request("account/read", { refreshToken: false }), 20_000, "registry.accounts.no_answer"));
        value = { ...value, ...account };
        if (account.connected) {
          try { value.usage = codexUsageFrom(await withTimeout(server.request("account/rateLimits/read"), 20_000, "registry.accounts.no_answer")); }
          catch { value.usage = null; }
        }
      } catch { /* не ответил — «не подключено», кнопка входа честнее пустоты */ }
      finally { server.close(); }
    }
    codexCache = { at: clock(), value };
    return value;
  }

  return {
    async status({ force = false } = {}) {
      const [c, x] = await Promise.all([claude(force).catch(() => ({ connected: false, plan: "" })), codex(force).catch(() => ({ connected: false, plan: "", usage: null }))]);
      return { claude: c, codex: { ...x, loginPending: Boolean(codexLogin) } };
    },

    /** Консоль со входом Claude: CLI сам откроет страницу в браузере. */
    loginClaude() {
      claudeCache = null;
      // Заголовок окна консоли видит владелец — на языке панели.
      openLogin(panelTranslator(env)("registry.accounts.claude_window"));
      return { opened: true, inLiver: process.platform !== "win32" };
    },

    /** Ссылка входа ChatGPT. Процесс app-server ждёт завершения входа до 10 минут. */
    async loginCodex() {
      if (codexLogin) return { authUrl: codexLogin.authUrl };
      if (!existsSync(codexExe)) throw new TextError("registry.accounts.codex_missing");
      const server = openCodex({});
      try {
        await withTimeout(server.initialize(), 20_000, "registry.accounts.no_answer");
        const started = await withTimeout(server.request("account/login/start", { type: "chatgpt" }), 20_000, "registry.accounts.no_answer");
        const authUrl = String(started?.authUrl ?? "");
        if (!authUrl.startsWith(OPENAI_AUTH_PREFIX)) throw new TextError("registry.accounts.bad_login_url");
        const finish = () => { clearTimeout(timer); server.close(); codexLogin = null; codexCache = null; };
        const timer = setTimeout(finish, LOGIN_TIMEOUT_MS);
        timer.unref?.();
        server.onNotification((message) => { if (message.method === "account/login/completed") finish(); });
        codexLogin = { authUrl, loginId: started.loginId };
        return { authUrl };
      } catch (error) {
        server.close();
        throw error;
      }
    },
  };
}
