// Первая настройка панели из терминала: сервер без экрана, по SSH. Те же шаги и те же действия сервера панели, что
// у страницы (public/app-wizard.js, server-accounts.mjs, server-guard.mjs, server-agents.mjs); здесь — только
// вопросы. Сделанное не повторяется: команду запускают снова после обрыва связи и чтобы завести ещё одного агента.
//
// Входы — самих программ и для машины без браузера: Claude Code печатает ссылку и ждёт код, Codex — ссылку и код
// (device code). Токен бота и коды на экране не видны, в команды и журналы не попадают: ввод → запрос к серверу
// панели на 127.0.0.1.

import { spawn } from "node:child_process";

import { setupClaude } from "../console-core/claude-setup.mjs";
import { ENGINE_TABLE } from "../console-core/engines.mjs";
import { availableLanguages, panelTranslator } from "../console-core/i18n.mjs";
import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { createAsk } from "./cli-ask.mjs";
import { qrText } from "./qr.mjs";

/** Движки с подпиской, которую подключают входом; модели машины и DeepSeek включают на странице. */
const SIGN_IN = {
  claude: () => setupClaude(),
  codex: () => new Promise((done) => {
    const child = spawn(bundledCodexPath(), ["login", "--device-auth"], { stdio: "inherit", windowsHide: true });
    child.once("error", (error) => { console.error(error.message); done(false); });
    child.once("exit", (code) => done(code === 0));
  }),
};
const TELEGRAM_ID_RE = /^\d{3,15}$/;
const CODE_RE = /^\d{6}$/;
/** Запас: код с телефона действует пять минут и не должен кончиться посреди запроса. */
const CONFIRMED_LEFT_MS = 10_000;

/** request — сеанс панели (panel-session.mjs); loginOnly — только вход в подписку; asking, signIn — подмены в тестах. */
export async function runSetup({ env = process.env, request, loginOnly = false, out = console.log, asking = createAsk(), signIn = SIGN_IN }) {
  let t = panelTranslator(env);
  const say = (key, params) => out(t(key, params));
  const ask = (key, { params, ...options } = {}) => asking.ask(`${t(key, params)} `, options);
  const yes = async (key) => /^(y|yes|д|да)$/i.test(await ask(key));
  /** Спрашивать, пока ответ не подойдёт: check → принятое значение или null. */
  async function insist(key, check, { bad, ...options } = {}) {
    for (;;) {
      const value = check(await ask(key, options));
      if (value !== null) return value;
      say(bad);
    }
  }
  /** Сделать с ответом; сервер отказал — сказать почему и спросить снова. */
  async function retrying(work) {
    for (;;) {
      try { return await work(); } catch (error) {
        if (error.code === "closed") throw error;
        out(error.message);
      }
    }
  }

  async function language() {
    if ((await request("GET", "/api/i18n")).language) return;
    const languages = availableLanguages();
    out(languages.map(({ name }, at) => `  ${at + 1}. ${name}`).join("\n"));
    const chosen = await insist("host.setup.language", (text) => languages[Number(text) - 1] ?? null, { bad: "host.setup.bad_choice" });
    await request("PUT", "/api/language", { language: chosen.id });
    t = panelTranslator(env);
  }

  /** → движок, подписка которого подключена. */
  async function engine() {
    const ids = Object.keys(signIn);
    for (;;) {
      const accounts = await request("POST", "/api/accounts/refresh", {}, { timeoutMs: 120_000 });
      say("host.setup.engine_title");
      ids.forEach((id, at) => out(`  ${at + 1}. ${ENGINE_TABLE[id].label} — ${t(accounts[id]?.connected ? "host.setup.connected" : "host.setup.not_connected")}`));
      const id = ids[await insist("host.setup.engine", (text) => (ids[Number(text) - 1] ? Number(text) - 1 : null), { bad: "host.setup.bad_choice" })];
      if (accounts[id]?.connected) return id;
      say(`host.setup.sign_in_${id}`);
      if (!await asking.aside(() => signIn[id]())) { say("host.setup.sign_in_failed"); continue; }
      if ((await request("POST", "/api/accounts/refresh", {}, { timeoutMs: 120_000 }))[id]?.connected) return id;
      say("host.setup.sign_in_failed");
    }
  }

  const code = (key) => insist(key, (text) => (CODE_RE.test(text.replace(/\s+/g, "")) ? text.replace(/\s+/g, "") : null), { bad: "host.setup.bad_code" });
  const telegramId = () => insist("host.setup.owner", (text) => (TELEGRAM_ID_RE.test(text) ? text : null), { bad: "wizard.problem.user_digits" });

  /** Защита включена — действие ниже должно быть подтверждено кодом; подтверждение кончилось — спросить снова. */
  async function confirmed() {
    const { guard: now } = await request("GET", "/api/state");
    if (!now.enrolled || now.elevatedUntil > Date.now() + CONFIRMED_LEFT_MS) return;
    await retrying(async () => request("POST", "/api/elevate", { code: await code("host.setup.code") }));
  }

  /** Защита кодом с телефона: без неё список доступа открыт любому, кто получил сеанс панели. → Telegram id владельца. */
  async function guard() {
    const { guard: now } = await request("GET", "/api/state");
    if (!now.enrolled) {
      say("host.setup.guard_title");
      const owner = await telegramId();
      const started = await request("POST", "/api/guard/enroll", { ownerUserId: owner });
      out(qrText(started.uri));
      say("host.setup.guard_secret", { secret: started.secret });
      await retrying(async () => request("POST", "/api/guard/enroll/confirm", { code: await code("host.setup.code_first") }));
      say("host.setup.guard_done");
      return owner;
    }
    await confirmed();
    return (await request("GET", "/api/state")).guard.ownerUserId || telegramId();
  }

  async function project() {
    const { projects } = await request("GET", "/api/state");
    let name = "";
    if (projects.length) {
      out(projects.map(({ name, id }, at) => `  ${at + 1}. ${name || id}`).join("\n"));
      name = await ask("host.setup.project_choose");
      const chosen = projects[Number(name) - 1];
      if (chosen) return chosen.id;
    }
    return retrying(async () => {
      const wanted = name || await insist("host.setup.project_new", (text) => text || null, { bad: "wizard.problem.new_project" });
      name = ""; // не подошло — спросить другое
      return createProject(wanted, projects);
    });
  }
  async function createProject(name, before) {
    await confirmed();
    const known = new Set(before.map(({ id }) => id));
    return (await request("POST", "/api/projects", { name })).projects.find(({ id }) => !known.has(id)).id;
  }

  /** Токен виден только серверу панели: он спрашивает Telegram, чей это бот. */
  async function bot() {
    say("host.setup.bot_title");
    for (;;) {
      const token = await ask("host.setup.token", { hidden: true });
      const found = await request("POST", "/api/telegram/check-token", { token });
      if (!found.ok) { out(found.error); continue; }
      if (found.username) say("host.setup.bot_found", { username: found.username });
      return { token, username: found.username };
    }
  }

  async function agent() {
    const chosen = await engine();
    const purpose = await insist("host.setup.name", (text) => text || null, { bad: "wizard.problem.name" });
    const role = await ask("host.setup.role");
    const owner = await guard(); // до проекта: при включённой защите он тоже просит код
    const place = await project();
    const { token, username } = await bot();
    await confirmed();
    await request("POST", "/api/agents", { engine: chosen, project: place, purpose, role, defaultModel: ENGINE_TABLE[chosen].defaultModel, token, allowedUsers: [owner] });
    say("host.setup.done", { name: purpose, bot: username ? `@${username}` : t("host.setup.your_bot") });
  }

  try {
    await language();
    if (loginOnly) { await engine(); return; }
    const { agents } = await request("GET", "/api/state");
    if (agents.length && !await yes("host.setup.another")) return;
    await agent();
  } catch (error) {
    if (error.code !== "closed") throw error;
    out("");
    say("host.setup.interrupted");
  } finally { asking.close(); }
}
