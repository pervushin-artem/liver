// Страница агента и мастер нового агента в настоящем окне программы Liver (Electron без показа на
// экране), 1440 и 760 px (широкое и узкое окно), по-русски и по-английски. Панель — настоящий сервер на временных
// данных: два проекта, четыре агента (Claude работает, Claude спит, ChatGPT простаивает, Claude
// «сессия на чат» закрыт), кэш моделей Codex — подставной, getMe Telegram — подменён.
// Что держит на странице агента: под заголовком — только проект и «Claude» / «ChatGPT», id и
// папка — под свёрнутым «Подробнее» с «Копировать»; в открытом виде нет id, путей, ключей
// словаря, сырых значений Codex («workspace-write», «never», «high»…), «Codex», «chat id» и
// «user id»; модель — одна, в «Основном» (в «Сейчас» выбора нет); кнопки «Сейчас» по состоянию
// (работает — «Остановить» и «Перезапустить», спит — «Разбудить», закрыт — «Запустить»),
// главная кнопка — одна на карточку; полоса разделов; «Опасные действия» — последней; бот —
// «@имя» и «Заменить бота», поле токена — под свёрнутым «Заменить токен»; люди доступа — с
// именами; ошибка — простыми словами. Мастер: каждый шаг без прокрутки вбок и сырого текста,
// «Шаг N из 7» виден и в узком окне, шаг «Подписка», «Дальше» — главная кнопка, ошибка шага —
// словами; на шаге доступа — «Вы (42)» плашкой, на проверке — «только вы», «@бот», название и
// описание — разными строками.
//
// Нужен Electron из desktop/node_modules (npm ci в desktop); его нет — тест пропускается.
// LIVER_E2E_AP_SHOTS=<папка> — снимки: страница агента — в <папка>/agentpage, мастер — в
// <папка>/wizard; LIVER_E2E_AP_TAG — приставка имён (по умолчанию «ap»).

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { launchAuthorization } from "../web-panel/auth.mjs";
import { startServer } from "../web-panel/server.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";
import { translator } from "../console-core/i18n.mjs";
import { beginEnrollment, confirmEnrollment } from "../console-core/guard.mjs";
import { base32Decode, totp } from "../console-core/totp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = join(ROOT, "desktop", "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");
const HARNESS = join(ROOT, "tests", "fixtures", "desktop-e2e.cjs");
const skip = !existsSync(ELECTRON) ? "нет Electron (npm ci в desktop)"
  : process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? "нет экрана (Linux без DISPLAY)" : false;
const SHOTS = process.env.LIVER_E2E_AP_SHOTS || "";
const TAG = (process.env.LIVER_E2E_AP_TAG || "ap").replace(/[^\w-]/g, "");
const token = (n) => `${100000000 + n}:${"A".repeat(35)}`;
const BOT = "helper_test_bot";
const OWNER = "5550001";   // свой Telegram id владельца (задан при включении 2FA)

// Агенты: id, движок, проект, название, состояние в снимке службы. Id — с цифрами, чтобы
// не совпасть со словами текста: виден id — тест это заметит.
const AGENTS = [
  { id: "planner-a1", engine: "claude", project: "home", purpose: "Планировщик дня", role: "держит план", state: "working", label: "работает", pid: true },
  { id: "producer-b2", engine: "claude", project: "video", purpose: "Продюсер канала", state: "sleeping", label: "спит" },
  { id: "cutter-c3", engine: "codex", project: "video", purpose: "Монтажёр", state: "idle", label: "простаивает", pid: true },
  { id: "mailer-d4", engine: "claude", project: "home", purpose: "Почтовый помощник", state: "closed", label: "закрыт", perChat: true },
];
const CODEX_MODELS = { models: [{ slug: "gpt-test-9", display_name: "GPT-Test 9", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }] }] };

async function prepare(env) {
  const { addProject, emptyConfig, loadConfig, saveConfig } = await import("../console-core/config.mjs");
  const { createAgent } = await import("../console-core/provision.mjs");
  const { configPath } = await import("../console-core/paths.mjs");
  const path = configPath(env);
  let config = emptyConfig();
  config = addProject(config, { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "home") });
  config = addProject(config, { id: "video", name: "Канал", workDir: join(env.AGENT_CONSOLE_HOME, "..", "video") });
  saveConfig(config, path);
  for (const [i, a] of AGENTS.entries()) {
    createAgent({ id: a.id, engine: a.engine, project: a.project, purpose: a.purpose, role: a.role ?? "", token: token(i), allowedUsers: a.perChat ? ["42", "777"] : ["42"], prompt: "роль",
      ...(a.engine === "codex" ? { defaultModel: "gpt-test-9" } : {}) }, { env, path, writeToken: () => {} });
  }
  const saved = loadConfig(path);
  for (const a of AGENTS.filter((x) => x.perChat)) saved.agents.find((x) => x.id === a.id).chatRouting = { mode: "per-chat", unaddressed: "all" };
  saveConfig(saved, path);
  mkdirSync(env.CODEX_HOME, { recursive: true });
  writeFileSync(join(env.CODEX_HOME, "models_cache.json"), JSON.stringify(CODEX_MODELS));
}

// pid, которого не бывает (на Windows pid кратны 4, на Linux предел — 4194304): «служба не работает».
const DEAD_PID = 4194303;

function writeService(env, servicePid = process.pid) {
  const now = new Date().toISOString();
  mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime"), { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "runtime", "status.json"), JSON.stringify({
    version: 1, supervisor: { pid: servicePid, mode: "headless", startedAt: now }, writtenAt: now,
    // У «сессии на чат» служба пишет и её чаты: подпись лички — имя человека (его берёт карточка доступа).
    agents: AGENTS.map((a) => ({ key: `${a.engine}:${a.id}`, kind: a.engine, name: a.purpose, state: a.state, label: a.label, since: now, lastActivity: now, ...(a.pid ? { pid: process.pid } : {}),
      ...(a.perChat ? { chats: [{ key: "dm-777", label: "friend_test", state: "sleeping", lastActivity: now }] } : {}) })),
  }));
}

const fakeAccounts = () => ({ status: async () => ({ claude: { installed: true, connected: true, plan: "max" }, codex: { installed: true, connected: true, plan: "plus" } }) });
// Telegram подменён: getMe любого токена правильной формы — бот BOT.
const fakeFetch = async (url) => (String(url).includes("api.telegram.org")
  ? new Response(JSON.stringify({ ok: true, result: { is_bot: true, username: BOT, first_name: "Helper" } }), { status: 200, headers: { "content-type": "application/json" } })
  : globalThis.fetch(url));

async function inApp(routes, { lang, afterRoute, width, height, shotDir = "", enrolled = false, waitMs = 2500, servicePid = process.pid }) {
  const home = mkdtempSync(join(tmpdir(), "ac-ap-"));
  const env = { ...cleanEnv(home), CODEX_HOME: join(home, "codex-home") };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: lang, consoles: "liver" }));
  await prepare(env);
  if (enrolled) {
    const now = Date.now();
    const { secret } = beginEnrollment(env, { ownerUserId: OWNER, now });
    confirmEnrollment(env, totp(base32Decode(secret), now / 1000), now);
  }
  writeService(env, servicePid);
  const service = setInterval(() => writeService(env, servicePid), 4000);
  const secret = "ap-e2e-secret-0123456789abcdef";
  const server = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {}, accounts: fakeAccounts(), fetchImpl: fakeFetch });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } });
    const url = (await response.json()).url;
    const jobFile = join(home, "job.json"), reportFile = join(home, "report.json");
    const capture = SHOTS && shotDir ? join(SHOTS, shotDir, `${TAG}-page-{i}.png`) : undefined;
    if (capture) mkdirSync(dirname(capture), { recursive: true });
    writeFileSync(jobFile, JSON.stringify({ url, routes, waitMs, afterRoute, capture, width, height }));
    await promisify(execFile)(ELECTRON, [HARNESS, jobFile, reportFile], { windowsHide: true, timeout: 280_000 });
    const { pages } = JSON.parse(readFileSync(reportFile, "utf8"));
    // Окно не дошло до страниц (desktop-e2e.cjs, «(load)») — его ошибка в тексте отказа.
    assert.deepEqual(pages.map((p) => p.route), routes, `открылись все страницы: ${pages.filter((p) => p.route === "(load)").map((p) => p.errors.join(" | ")).join("; ")}`);
    return pages;
  } finally {
    clearInterval(service);
    server.server.closeAllConnections?.();
    await new Promise((resolve) => server.server.close(resolve));
    removeTestDir(home);
  }
}
const problems = (pages) => pages.filter((p) => p.errors.length).map((p) => `${p.route}: ${p.errors.join(" | ")}`);

// Общие проверки страницы: шире окна, сырой текст, ключи словаря, технические значения.
const PAGE_HELPERS = `
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (what) => window.__e2e.push(location.hash + ": " + what);
  const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(120); } return false; };
  const visible = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const noOverflow = (where) => {
    const d = document.documentElement;
    if (d.scrollWidth > d.clientWidth + 1) fail(where + ": страница шире окна " + d.scrollWidth + " > " + d.clientWidth);
    const main = document.querySelector("main");
    for (const el of main.querySelectorAll("*")) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width && r.right > window.innerWidth + 1) { fail(where + ": вылезает " + el.tagName + "." + el.className + " «" + (el.textContent || "").trim().slice(0, 40) + "» " + Math.round(r.right) + " > " + window.innerWidth); break; }
    }
  };
  // Технические строки, которым не место на виду (правило владельца: они — под «Подробнее»).
  const TECH = [/\\bnull\\b/, /\\bundefined\\b/, /NaN/, /\\[object /, /\\{[a-z_]+\\}/, /\\b(agent|chat|codex|access|wizard|isolation|browser|common|guard|dash|engine)\\.[a-z_]+/,
    /Codex/, /workspace-write|danger-full-access|read-only|on-request|untrusted|\\bxhigh\\b/, /chat id|user id/i, /UTF-8/, /промпт|\\bprompt\\b/i, /claude-(opus|sonnet|fable)-/, /gpt-test-9/, /ac-ap-/, /[A-Za-z]:\\\\/, /\\/(tmp|home|Users)\\//];
  const plain = (where, root) => {
    const text = (root.innerText || "").replace(/\\s+/g, " ");
    for (const re of TECH) { const m = text.match(re); if (m) { fail(where + ": на виду технический текст «" + m[0] + "»: …" + text.slice(Math.max(0, m.index - 60), m.index + 60) + "…"); } }
    for (const o of root.querySelectorAll("option")) if (/^[a-z]+(-[a-z]+)*$/.test(o.textContent.trim())) fail(where + ": вариант выбора — сырое значение «" + o.textContent + "»");
  };
  const plainError = (where, text) => {
    if (!text || !text.trim()) { fail(where + ": ошибки не видно"); return; }
    if (/Error|HTTP|\\b[45]\\d\\d\\b|ECONN|stack|\\bat \\w+ \\(|\\b[a-z_]+\\.[a-z_]+\\.[a-z_]+|\\{[a-z_]+\\}/.test(text)) fail(where + ": ошибка не словами: " + text);
  };
`;

/** Страница агента: что видно, что спрятано, кнопки по состоянию. */
function agentScenario(lang, width) {
  const tr = translator(lang);
  const T = {
    details: tr("common.details"), wakeUp: tr("agent.live.wake_up"), connectBot: tr("agent.token.save"),
    replaceToken: tr("agent.token.replace_token"), danger: tr("agent.danger.title"),
    claude: "Claude", chatgpt: "ChatGPT", home: "Дом", video: "Канал",
  };
  const narrow = width < 1000;
  return `(async () => {${PAGE_HELPERS}
    const T = ${JSON.stringify(T)};
    const id = decodeURIComponent(location.hash.slice("#/agent/".length).split("?")[0]);
    const shot = (name) => { console.log("__e2e_shot:${TAG}-${lang}-${width}-" + id + "-" + name); return pause(1300); };
    if (!await until(() => document.getElementById("agent-live") && document.getElementById("agent-settings"))) { fail("страница агента не загрузилась"); return; }
    await pause(900);
    const main = document.querySelector("main");
    noOverflow("страница агента");
    plain("страница агента", main);
    if (new RegExp("\\\\b" + id + "\\\\b").test(main.innerText)) fail("id агента на виду");
    // Под заголовком — проект и подписка; id и папка — под «Подробнее» с копированием.
    const lead = document.querySelector("main .agent-lead");
    if (!lead) fail("нет строки под заголовком");
    else {
      const want = (id === "cutter-c3" ? T.chatgpt : T.claude);
      if (!lead.innerText.includes(want)) fail("под заголовком нет «" + want + "»: " + lead.innerText);
      if (!lead.innerText.includes(id === "producer-b2" || id === "cutter-c3" ? T.video : T.home)) fail("под заголовком нет проекта: " + lead.innerText);
    }
    const tech = document.querySelector("main details.agent-tech");
    if (!tech || tech.open || !tech.querySelector("summary").textContent.includes(T.details)) fail("нет свёрнутого «Подробнее» с id и папкой");
    else if (!tech.textContent.includes(id) || tech.querySelectorAll("[data-copy]").length < 2) fail("в «Подробнее» нет id и папки с «Копировать»");
    // Модель — одна, в «Основном».
    const live = document.getElementById("agent-live");
    if (live.querySelector("select")) fail("в «Сейчас» — выбор модели");
    const models = main.querySelectorAll('select[name="defaultModel"]');
    if (models.length !== 1 || !models[0].closest("#agent-settings")) fail("выбор модели не один или не в «Основном»: " + models.length);
    // Ступень рассуждения у Claude — в «Основном»: «По умолчанию» и пять ступеней, не задана — «По умолчанию».
    const effort = document.querySelector('#agent-settings select[name="effort"]');
    if (id !== "cutter-c3" && (!effort || effort.options.length !== 6 || effort.value !== "")) fail("у агента Claude нет выбора ступени с «По умолчанию»: " + (effort ? effort.options.length + " " + effort.value : "нет"));
    // Кнопки «Сейчас» по состоянию.
    const acts = [...live.querySelectorAll("button[data-action]")].map((b) => b.dataset.action + (b.classList.contains("primary") ? "*" : ""));
    const expect = { "planner-a1": "stop,restart", "producer-b2": "start*", "cutter-c3": "stop,restart", "mailer-d4": "start*" }[id];
    if (acts.join() !== expect) fail("кнопки «Сейчас»: " + acts.join() + " вместо " + expect);
    if (id === "producer-b2" && live.querySelector('[data-action="start"]')?.textContent !== T.wakeUp) fail("у спящего — не «" + T.wakeUp + "»");
    if (!live.querySelector('[data-act="log"]')) fail("нет кнопки «Журнал»");
    // Главная кнопка — не больше одной на карточку.
    for (const card of main.querySelectorAll(".card")) {
      const primaries = [...card.querySelectorAll("button.primary, a.btn.primary")].filter((b) => visible(b) && !b.closest("details:not([open])"));
      if (primaries.length > 1) fail("в карточке «" + (card.querySelector("h2")?.textContent || card.id) + "» главных кнопок: " + primaries.length);
    }
    // Полоса разделов ведёт к разделам; «Опасные действия» — последними.
    const nav = main.querySelector(".sec-nav");
    if (!nav) fail("нет полосы разделов");
    else for (const b of nav.querySelectorAll("button[data-to]")) if (!document.getElementById(b.dataset.to)) fail("раздел полосы не найден: " + b.dataset.to);
    const cards = [...main.querySelectorAll(":scope > .card, :scope > form.card, :scope > div.card")];
    const last = cards[cards.length - 1];
    if (!last || last.id !== "agent-danger" || !last.querySelector("h2").textContent.includes(T.danger)) fail("последней — не «" + T.danger + "»: " + (last && last.id));
    // Бот: «@имя»; поле токена — под свёрнутым «Заменить токен». Без токена (у агента ChatGPT
    // фикстуры токен не записан) — поле на виду и главная кнопка «Подключить бота».
    const bot = document.getElementById("agent-token");
    if (id === "cutter-c3") {
      if (bot.querySelector("details") || !visible(bot.querySelector('input[type="password"]'))) fail("без токена поле спрятано");
      if (bot.querySelector("button.primary")?.textContent !== T.connectBot) fail("без токена нет «" + T.connectBot + "»");
    } else {
      if (!await until(() => bot.innerText.includes("@${BOT}"))) fail("бот без «@имени»: " + bot.innerText);
      const replace = bot.querySelector("details");
      if (!replace || replace.open || !replace.querySelector("summary").textContent.includes(T.replaceToken) || !replace.querySelector('input[type="password"]')) fail("поле токена не под «" + T.replaceToken + "»");
    }
    // Доступ: люди — с именами, свой id — «вы».
    const access = document.getElementById("access");
    if (!await until(() => access.querySelector(".chip"))) fail("в доступе нет людей");
    const chips = [...access.querySelectorAll(".chip")].map((c) => c.innerText.replace(/\\s+/g, " "));
    if (id === "mailer-d4" && !chips.some((c) => c.includes("@friend_test") && c.includes("777"))) fail("человек без имени: " + chips.join(" | "));
    // Ошибка — словами: добавить в доступ не число.
    const userInput = access.querySelector('input[name="userId"]');
    if (userInput) {
      userInput.value = "abc";
      access.querySelector('[data-act="add-user"]').click();
      if (!await until(() => !document.getElementById("toast").hidden)) fail("ошибки добавления не видно");
      else plainError("ошибка добавления", document.getElementById("toast").textContent);
      document.getElementById("toast").hidden = true;
    } else fail("нет поля добавления человека");
    window.scrollTo(0, 0);
    await pause(200);
    if (${SHOTS ? "true" : "false"}) {
      const step = Math.round(window.innerHeight * 0.85);
      const total = Math.min(document.documentElement.scrollHeight, step * ${narrow ? 8 : 6});
      let n = 0;
      for (let y = 0; y < total; y += step) { window.scrollTo(0, y); await pause(150); await shot(String(n++).padStart(2, "0")); }
      // Раскрытое «Подробнее» — тоже снимком.
      window.scrollTo(0, 0); if (tech) tech.open = true; await pause(150); await shot("details"); if (tech) tech.open = false;
    }
  })()`;
}

const AGENT_ROUTES = AGENTS.map((a) => `/agent/${a.id}`);
for (const lang of ["ru", "en"]) for (const width of [1440, 760]) {
  test(`${lang}, ${width} px: страница агента — проект и подписка под заголовком, техническое под «Подробнее», одна модель, кнопки по состоянию`, { skip, timeout: 300_000 }, async () => {
    const pages = await inApp(AGENT_ROUTES, { lang, width, height: 900, afterRoute: agentScenario(lang, width), shotDir: "agentpage", waitMs: 2000 });
    assert.deepEqual(problems(pages), [], "ошибки на странице");
  });
}

/** Мастер: проходит все шаги, на каждом — проверки и снимок. */
function wizardScenario(lang, width) {
  const tr = translator(lang);
  const T = {
    stepOf: (n) => tr("wizard.step_of", { step: n, total: 7 }), engineStep: tr("wizard.step.engine"), next: tr("wizard.next"),
    you: tr("access.you_chip", { id: OWNER }), onlyYou: tr("wizard.review.only_you"), nameProblem: tr("wizard.problem.name"),
    old: lang === "ru" ? "Провайдер" : "Provider",
  };
  const steps = [1, 2, 3, 4, 5, 6, 7].map((n) => T.stepOf(n));
  return `(async () => {${PAGE_HELPERS}
    const T = ${JSON.stringify({ ...T, stepOf: undefined, steps })};
    const shot = (name) => { console.log("__e2e_shot:${TAG}-${lang}-${width}-" + name); return pause(1300); };
    if (!await until(() => document.querySelector(".wz-card"))) { fail("мастер не открылся"); return; }
    await pause(400);
    const main = document.querySelector("main");
    const primary = () => [...main.querySelectorAll(".wz-foot button.primary")].filter(visible);
    const check = async (n, name) => {
      await pause(250);
      noOverflow("шаг " + n);
      plain("шаг " + n, main);
      const count = main.querySelector(".wz-count");
      if (!visible(count) || !count.textContent.includes(T.steps[n - 1])) fail("шаг " + n + ": не видно «" + T.steps[n - 1] + "»: " + (count && count.textContent));
      if (primary().length !== 1) fail("шаг " + n + ": главных кнопок " + primary().length);
      if (n !== 2 && main.querySelector(".wz-error")) fail("шаг " + n + ": ошибка " + main.querySelector(".wz-error").textContent);
      await shot(String(n) + "-" + name);
    };
    const next = async () => { primary()[0].click(); await pause(350); };
    // 1. Подписка.
    if (main.innerText.includes(T.old)) fail("шаг 1 называется «" + T.old + "»");
    if (![...main.querySelectorAll(".wz-steps li")][0]?.textContent.includes(T.engineStep)) fail("первый шаг полосы: " + main.querySelector(".wz-steps li")?.textContent);
    await check(1, "engine");
    main.querySelector(".choice").click();
    await pause(200);
    await next();
    // 2. Название: без названия — ошибка словами.
    await next();
    const err = main.querySelector(".wz-error");
    if (!err || err.textContent !== T.nameProblem) fail("ошибка шага названия: " + (err && err.textContent));
    else plainError("шаг 2", err.textContent);
    await shot("2-name-error");
    const purpose = main.querySelector("input.big");
    purpose.value = "Помощник по почте"; purpose.dispatchEvent(new Event("input"));
    const role = main.querySelector("textarea");
    role.value = "разбирает входящие"; role.dispatchEvent(new Event("input"));
    await check(2, "name");
    await next();
    // 3. Проект.
    await check(3, "project");
    await next();
    // 4. Бот: токен проверяется у Telegram (подменён).
    const tokenInput = main.querySelector('input[type="password"]');
    tokenInput.value = "123456789:${"B".repeat(35)}"; tokenInput.dispatchEvent(new Event("input"));
    if (!await until(() => main.querySelector(".wz-check.ok"))) fail("токен не проверился");
    await check(4, "bot");
    await next();
    // 5. Кто пишет: свой id — плашкой «Вы (42)».
    const chips = [...main.querySelectorAll(".wz-users .chip")].map((c) => c.innerText.replace(/\\s+/g, " "));
    if (!chips.some((c) => c.includes(T.you))) fail("нет плашки «" + T.you + "»: " + chips.join(" | "));
    // Как узнать Telegram id — прямо на шаге (владелец, 28.12).
    if (!main.innerText.includes("@userinfobot")) fail("на шаге «Кто пишет» нет подсказки, как узнать Telegram id");
    // Вставленный список id — все разом; не id — ошибка словами, ничего не добавлено.
    const addInput = () => main.querySelector(".wz-label input");
    const userChips = () => [...main.querySelectorAll(".wz-users .chip")];
    addInput().value = "1234567, 7654321 abc";
    main.querySelector('[data-act="add-user"]').click();
    await pause(200);
    const wrong = main.querySelector(".wz-error");
    if (!wrong) fail("не id в списке — ошибки не видно");
    else plainError("ошибка id", wrong.textContent);
    if (userChips().length !== 1) fail("с ошибкой в списке что-то добавилось");
    addInput().value = "1234567, 7654321";
    main.querySelector('[data-act="add-user"]').click();
    await pause(200);
    if (userChips().length !== 3) fail("вставленный список — не все id: " + userChips().map((c) => c.innerText).join(" | "));
    for (const id of ["1234567", "7654321"]) {
      userChips().find((c) => c.innerText.includes(id))?.querySelector("button")?.click();
      await pause(150);
    }
    if (userChips().length !== 1) fail("плашки не убираются");
    await check(5, "access");
    await next();
    // 6. Модель.
    await check(6, "model");
    await next();
    // 7. Проверка: «только вы», «@бот», название и описание — разными строками.
    if (!await until(() => main.querySelector(".sum"))) { fail("нет шага проверки"); return; }
    const sum = main.querySelector(".sum");
    const rows = [...sum.querySelectorAll(".sum-row")].map((r) => r.querySelector("dd").textContent);
    if (!rows.includes(T.onlyYou)) fail("кто пишет — не «" + T.onlyYou + "»: " + rows.join(" | "));
    if (!rows.includes("@${BOT}")) fail("бот — не «@${BOT}»: " + rows.join(" | "));
    if (!rows.includes("Помощник по почте") || !rows.includes("разбирает входящие")) fail("название и описание — не разными строками: " + rows.join(" | "));
    await check(7, "review");
  })()`;
}

for (const lang of ["ru", "en"]) for (const width of [1440, 760]) {
  test(`${lang}, ${width} px: мастер — шаг «Подписка», «Шаг N из 7» на виду, своя плашка «Вы», на проверке — «только вы» и «@бот»`, { skip, timeout: 300_000 }, async () => {
    const pages = await inApp(["/new-agent?fresh=1"], { lang, width, height: 900, afterRoute: wizardScenario(lang, width), shotDir: "wizard", enrolled: true, waitMs: 2000 });
    assert.deepEqual(problems(pages), [], "ошибки на странице");
  });
}

// «Сохранить и перезапустить»: не перезапустили — сказано почему. Служба не работает (pid
// службы в снимке — несуществующий) — ошибкой; агент не запущен — подсказкой.
function restartScenario(lang, want, error) {
  const text = translator(lang)(want);
  return `(async () => {${PAGE_HELPERS}
    if (!await until(() => document.querySelector('#agent-prompt [data-act="save-restart"]'))) { fail("нет «Сохранить и перезапустить»"); return; }
    await pause(600);
    document.querySelector('#agent-prompt [data-act="save-restart"]').click();
    const toastEl = document.getElementById("toast");
    if (!await until(() => !toastEl.hidden && toastEl.textContent)) { fail("после «Сохранить и перезапустить» ничего не сказано"); return; }
    if (toastEl.textContent !== ${JSON.stringify(text)}) fail("сказано не то: " + toastEl.textContent);
    if (toastEl.classList.contains("error") !== ${error}) fail("не тот вид сообщения: " + toastEl.className);
    plainError("сообщение о перезапуске", toastEl.textContent);
  })()`;
}
for (const lang of ["ru", "en"]) {
  test(`${lang}: «Сохранить и перезапустить» без службы и у незапущенного агента — сказано, почему перезапуска не было`, { skip, timeout: 300_000 }, async () => {
    const down = await inApp(["/agent/planner-a1"], { lang, width: 1440, height: 900, afterRoute: restartScenario(lang, "agent.prompt.saved_no_service", true), servicePid: DEAD_PID });
    assert.deepEqual(problems(down), [], "служба не работает");
    const asleep = await inApp(["/agent/producer-b2"], { lang, width: 1440, height: 900, afterRoute: restartScenario(lang, "agent.prompt.saved_not_running", false) });
    assert.deepEqual(problems(asleep), [], "агент не запущен");
  });
}
