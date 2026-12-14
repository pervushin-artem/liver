// Аккаунты провайдеров (console-core/accounts.mjs): подключено ли, тариф и лимиты Codex.
// Настоящие CLI не запускаются: claude auth status и app-server Codex подменены.
import { basename } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { codexUsageFrom, createAccounts, parseClaudeStatus, parseCodexAccount } from "../console-core/accounts.mjs";

test("claude auth status: вход и тариф, почта наружу не попадает", () => {
  const status = parseClaudeStatus(JSON.stringify({ loggedIn: true, subscriptionType: "max", email: "someone@example.com" }));
  assert.deepEqual(status, { connected: true, plan: "Max" });
  assert.deepEqual(parseClaudeStatus(JSON.stringify({ loggedIn: false })), { connected: false, plan: "" });
  assert.deepEqual(parseClaudeStatus("не JSON"), { connected: false, plan: "" }, "непонятный ответ — не подключено");
  assert.deepEqual(parseClaudeStatus(""), { connected: false, plan: "" });
});

test("лимиты Codex: окно узнаётся по длительности, а не по месту", () => {
  const usage = codexUsageFrom({ rateLimits: {
    primary: { usedPercent: 6, windowDurationMins: 10080, resetsAt: 1795555131 },
    secondary: { usedPercent: 12.34, windowDurationMins: 300, resetsAt: 1795467150 },
  } });
  assert.equal(usage.seven_day.used_percentage, 6);
  assert.equal(usage.seven_day.resets_at, 1795555131);
  assert.equal(usage.five_hour.used_percentage, 12.3);
  // Отдельный лимит codex важнее общего.
  const byId = codexUsageFrom({ rateLimits: { primary: { usedPercent: 99, windowDurationMins: 300 } }, rateLimitsByLimitId: { codex: { primary: { usedPercent: 1, windowDurationMins: 300 } } } });
  assert.equal(byId.five_hour.used_percentage, 1);
  assert.equal(codexUsageFrom({}), null);
  assert.equal(codexUsageFrom({ rateLimits: { primary: { usedPercent: "x" } } }), null);
});

test("account/read Codex: вход ChatGPT и тариф без почты", () => {
  assert.deepEqual(parseCodexAccount({ account: { type: "chatgpt", email: "a@b.c", planType: "plus" } }), { connected: true, plan: "Plus" });
  assert.deepEqual(parseCodexAccount({ account: null, requiresOpenaiAuth: true }), { connected: false, plan: "" });
});

/** Поддельный app-server: отвечает на запросы по таблице. */
function fakeCodex(answers, log = []) {
  return () => {
    const listeners = new Set();
    return {
      async initialize() { log.push("initialize"); },
      async request(method, params) { log.push(method); const a = answers[method]; if (a instanceof Error) throw a; return typeof a === "function" ? a(params) : a; },
      onNotification(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      emit(message) { for (const fn of listeners) fn(message); },
      close() { log.push("close"); },
      listeners,
    };
  };
}

test("статус: оба подключены — тариф и лимит Codex; кэш не дёргает CLI на каждый запрос", async () => {
  let now = 0;
  let claudeCalls = 0;
  const log = [];
  const accounts = createAccounts({
    plugin: () => true,
    clock: () => now,
    codexExe: process.execPath, // существующий файл вместо codex.exe
    claudeStatus: async () => { claudeCalls++; return JSON.stringify({ loggedIn: true, subscriptionType: "pro" }); },
    openCodex: fakeCodex({
      "account/read": { account: { type: "chatgpt", planType: "plus" } },
      "account/rateLimits/read": { rateLimits: { primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: 10 } } },
    }, log),
  });
  const first = await accounts.status();
  assert.deepEqual(first.claude, { connected: true, plan: "Pro" });
  assert.equal(first.codex.connected, true);
  assert.equal(first.codex.plan, "Plus");
  assert.equal(first.codex.usage.five_hour.used_percentage, 3);
  assert.ok(log.includes("close"), "app-server закрыт после опроса");
  await accounts.status();
  assert.equal(claudeCalls, 1, "второй запрос — из кэша");
  now += 6 * 60_000;
  await accounts.status();
  assert.equal(claudeCalls, 2, "кэш истёк — спросили снова");
  await accounts.status({ force: true });
  assert.equal(claudeCalls, 3, "«обновить» спрашивает сразу");
});

test("статус: Codex не вошёл или не отвечает — «не подключено», без падения", async () => {
  const notLogged = createAccounts({ codexExe: process.execPath, claudeStatus: async () => "", openCodex: fakeCodex({ "account/read": { account: null } }) });
  const s = await notLogged.status();
  assert.equal(s.claude.connected, false);
  assert.equal(s.codex.connected, false);
  assert.equal(s.codex.usage, null);
  // Вход есть, а плагина Telegram нет: агент Claude молчал бы — значит, ещё не подключено.
  const noPlugin = createAccounts({ plugin: () => false, codexExe: "нет", claudeStatus: async () => JSON.stringify({ loggedIn: true, subscriptionType: "pro" }) });
  assert.equal((await noPlugin.status()).claude.connected, false);
  const broken = createAccounts({ codexExe: process.execPath, claudeStatus: async () => "", openCodex: fakeCodex({ "account/read": new Error("сбой") }) });
  assert.equal((await broken.status()).codex.connected, false);
  const missing = createAccounts({ codexExe: "C:\\нет\\codex.exe", claudeStatus: async () => "" });
  assert.equal((await missing.status()).codex.available, false, "Codex не установлен — так и сказано");
});

test("вход Codex: ссылка только на auth.openai.com, повторный клик — та же ссылка, завершение закрывает процесс", async () => {
  const log = [];
  let server;
  const open = fakeCodex({ "account/login/start": { type: "chatgpt", loginId: "L1", authUrl: "https://auth.openai.com/oauth/authorize?x=1" } }, log);
  // Первый открытый процесс — вход; следующие (опрос статуса) — отдельные.
  const accounts = createAccounts({ codexExe: process.execPath, claudeStatus: async () => "", openCodex: () => { const s = open(); server ??= s; return s; } });
  const { authUrl } = await accounts.loginCodex();
  assert.equal(authUrl, "https://auth.openai.com/oauth/authorize?x=1");
  assert.equal((await accounts.loginCodex()).authUrl, authUrl, "второй клик не запускает второй вход");
  assert.equal((await accounts.status()).codex.loginPending, true);
  server.emit({ method: "account/login/completed", params: { loginId: "L1", success: true } });
  assert.ok(log.includes("close"), "после входа процесс закрыт");

  const phishing = createAccounts({ codexExe: process.execPath, claudeStatus: async () => "", openCodex: fakeCodex({ "account/login/start": { authUrl: "https://evil.example/login" } }) });
  await assert.rejects(phishing.loginCodex(), /неожиданную ссылку/);
});

test("вход Claude: консоль с claude auth login, заголовок на языке панели", () => {
  const opened = [];
  const accounts = createAccounts({ claudeStatus: async () => "", openLogin: (title) => opened.push(title) });
  assert.equal(accounts.loginClaude().opened, true);
  assert.equal(opened.length, 1);
  assert.match(opened[0], /^Liver/);
});

test("вход Claude на Linux и macOS — в tmux панели (вкладка в окне Liver); без tmux — понятный отказ, сервер не падает", async () => {
  const { defaultOpenLogin, CLAUDE_LOGIN_SESSION } = await import("../console-core/accounts.mjs");
  const calls = [];
  const consoles = { available: () => true, stop: (n) => calls.push(["stop", n]), start: (n, o) => calls.push(["start", n, o.command.slice(1).map((file) => basename(file))]) };
  defaultOpenLogin({ platform: "linux", consoles })("заголовок");
  assert.deepEqual(calls, [["stop", CLAUDE_LOGIN_SESSION], ["start", CLAUDE_LOGIN_SESSION, ["claude-setup.mjs"]]]);
  const none = defaultOpenLogin({ platform: "darwin", consoles: { available: () => false } });
  assert.throws(() => none("заголовок"), (e) => e.key === "registry.accounts.no_tmux" || /tmux/.test(e.message));
});

test("вход Claude на Windows: окно cmd; ошибка запуска не роняет сервер", async () => {
  const { defaultOpenLogin } = await import("../console-core/accounts.mjs");
  const { EventEmitter: Emitter } = await import("node:events");
  const spawned = [];
  const spawnImpl = (file, args) => { const child = new Emitter(); child.unref = () => {}; spawned.push([file, args]); setImmediate(() => child.emit("error", new Error("ENOENT"))); return child; };
  defaultOpenLogin({ platform: "win32", spawnImpl })("Liver — вход");
  await new Promise((r) => setTimeout(r, 10));   // необработанный 'error' уронил бы процесс теста
  assert.match(spawned[0][0], /cmd\.exe$/i);
  assert.match(spawned[0][1].at(-1), /^"".+" ".+claude-setup\.mjs""$/, "пути с пробелами (Program Files) — в кавычках");
});

// EventEmitter импортирован для совместимости с будущими проверками процесса.
void EventEmitter;
