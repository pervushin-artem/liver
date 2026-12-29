// Аккаунты и мастер нового агента в веб-панели: вход в Claude и ChatGPT, расход лимита,
// фоновая установка Claude Code, проверка токена бота у Telegram, имя бота агента, роль по
// шаблону и проверка id.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { codexTokenPath, idProblem, promptTemplate, readBotToken, readUsage } from "../console-core/index.mjs";
import { engineOf } from "../console-core/engines.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { createTelegramApi } from "../console-core/telegram-api.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { HttpError } from "./server-errors.mjs";

const BOT_TOKEN_RE = /^\d{5,12}:[A-Za-z0-9_-]{30,}$/;

/** accounts, fetchImpl, openToken — подмены createPanel (web-panel/server.mjs). */
export function createAccountRoutes({ env, clock, tr, findAgent }, { accounts, fetchImpl, openToken }) {
  // Claude Code и плагин Telegram — тоже часть установки (console-core/claude-setup.mjs --prepare):
  // нет — ставятся при запуске в фоне, без окон; не вышло (нет сети) — повтор через час.
  // Пока ставятся, «Подключить» ждёт: два установщика разом в одну папку не пускаем.
  const CLAUDE_RETRY_MS = 3600_000;
  let claudePrep = null;
  let claudeRetry = null;
  function startClaudePrepare() {
    clearTimeout(claudeRetry);
    if (claudePrep) return;
    const script = fileURLToPath(new URL("../console-core/claude-setup.mjs", import.meta.url));
    try { claudePrep = spawn(process.execPath, [script, "--prepare"], { env, stdio: "ignore", windowsHide: true }); }
    catch { claudePrep = null; return; }
    const done = (code) => {
      claudePrep = null;
      if (code !== 0) { claudeRetry = setTimeout(startClaudePrepare, CLAUDE_RETRY_MS); claudeRetry.unref?.(); }
    };
    claudePrep.once("error", () => done(1));
    claudePrep.once("exit", (code) => done(code));
  }

  const routes = [
    ["POST", /^\/api\/prompt-template$/, (body) => ({ prompt: promptTemplate(body, panelTranslator(env)) })],
    ["POST", /^\/api\/validate-id$/, (body) => ({ problem: idProblem(body.id, panelTranslator(env)) })],

    // Аккаунты провайдеров (console-core/accounts.mjs): подключено ли и сколько лимита.
    // Claude — расход из снимка строки состояния, Codex — из app-server.
    ["GET", /^\/api\/accounts$/, async () => accountsView(await accounts.status())],
    ["POST", /^\/api\/accounts\/refresh$/, async () => accountsView(await accounts.status({ force: true }))],
    ["POST", /^\/api\/accounts\/claude\/login$/, () => {
      if (claudePrep) throw new HttpError(409, tr("claude.setup.preparing"));
      return accounts.loginClaude();
    }],
    ["POST", /^\/api\/accounts\/codex\/login$/, () => accounts.loginCodex()],

    // Мастер нового агента: токен проверяется у самого Telegram (getMe) — человек сразу
    // видит имя своего бота, а опечатка не всплывает только после «Создать». Токен
    // уходит только в Telegram (console-core/telegram-api.mjs) и в ответе не возвращается.
    ["POST", /^\/api\/telegram\/check-token$/, async (body) => {
      const { permanent, ...view } = await checkBotToken(String(body?.token ?? "").trim());
      return view;
    }],
    // Страница агента: имя бота агента (getMe по сохранённому токену). Токен в ответ не уходит.
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/bot$/, async (_, [id]) => agentBot(id)],
  ];

  // Имя бота помнится 10 минут по отпечатку сохранённого токена: страница агента не спрашивает
  // Telegram на каждом открытии, а замена токена (другой отпечаток) спрашивает сразу. Токен
  // Codex на Windows зашифрован, и отпечаток у него — файла (размер, время, номер), поэтому
  // запомненный ответ не требует расшифровки; расшифровка — только при промахе и без остановки
  // сервера (openCodexTokenAsync). Помнятся ответ Telegram «бот такой-то» и «такого токена нет»
  // (401/404); без связи, 429 и сбой Telegram — нет: следующее открытие спросит снова.
  const botNames = new Map();
  function storedBotToken(agent, stateDir) {
    if (engineOf(agent.engine).tokenStore !== "codex-token") {
      const token = readBotToken(stateDir);
      return token ? { key: createHash("sha256").update(token).digest("hex"), open: async () => token } : null;
    }
    let info;
    try { info = statSync(codexTokenPath(stateDir, { env })); } catch { return null; }
    if (!info.isFile()) return null;
    return { key: `file:${info.size}:${info.mtimeMs}:${info.ino}`, open: () => openToken(stateDir, { env }) };
  }
  // Несколько открытий страницы, пока ответа ещё нет, ждут один и тот же запрос (одна расшифровка).
  const botAsking = new Map();
  async function agentBot(id) {
    const { agent, stateDir } = findAgent(id);
    const stored = storedBotToken(agent, stateDir);
    if (!stored) return { ok: false, missing: true };
    const known = botNames.get(id);
    if (known?.key === stored.key && clock() - known.at < 10 * 60_000) return known.view;
    const asking = botAsking.get(id);
    if (asking?.key === stored.key) return asking.promise;
    const promise = askBot(id, stored).finally(() => { if (botAsking.get(id)?.promise === promise) botAsking.delete(id); });
    botAsking.set(id, { key: stored.key, promise });
    return promise;
  }
  async function askBot(id, stored) {
    const token = await stored.open();
    if (!token) return { ok: false, missing: true };
    const check = await checkBotToken(token);
    const view = check.ok ? { ok: true, username: check.username, name: check.name, unchecked: check.unchecked === true } : { ok: false, error: check.error };
    if ((check.ok && !check.unchecked) || check.permanent) botNames.set(id, { key: stored.key, at: clock(), view });
    else botNames.delete(id);
    return view;
  }

  function accountsView(status) {
    const usage = readUsage(env);
    return {
      claude: { ...status.claude, usage: usage ? { five_hour: usage.five_hour, seven_day: usage.seven_day, stale: usage.stale, age_minutes: usage.age_minutes } : null },
      codex: status.codex,
    };
  }

  /** permanent — ответ не изменится сам (неверный формат, 401/404): его можно помнить; наружу не уходит. */
  async function checkBotToken(token) {
    if (!BOT_TOKEN_RE.test(token)) return { ok: false, error: tr("server.token_shape"), permanent: true };
    try {
      const res = await createTelegramApi(token, { fetchImpl }).request("getMe", undefined, { timeoutMs: 10_000 });
      const data = await res.json().catch(() => null);
      if (data?.ok && data.result?.is_bot) return { ok: true, username: String(data.result.username ?? ""), name: String(data.result.first_name ?? "") };
      if (res.status === 401 || res.status === 404) return { ok: false, error: tr("server.token_unknown"), permanent: true };
      return { ok: false, error: tr("server.token_unconfirmed") };
    } catch {
      // Нет сети — не повод не дать завести агента: формат верный, проверит запуск.
      return { ok: true, username: "", name: "", unchecked: true };
    }
  }

  return { startClaudePrepare, routes };
}
