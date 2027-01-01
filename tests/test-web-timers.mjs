// Страницы «Таймеры» и «Расписание» в настоящем окне программы Liver (Electron без показа на
// экране), в широком окне (1440 px) и узком (1000, 760 и 700 px: карточка рядом со списком,
// поверх списка и листом во всё окно), по-русски и по-английски:
// страница не шире окна, в строках нет сырых cron, номеров и ключей словаря (они — под
// «Подробнее»), окно таймера открывается со всех мест: со страницы «Таймеры», со страницы
// агента, из вкладки «Таймеры» карточки и щелчком по запуску в «Расписании».
// Данные выдуманные, во временной папке; служба подменена свежим снимком runtime/status.json.
//
// Нужен Electron из desktop/node_modules (npm ci в desktop); его нет — тест пропускается.
// LIVER_E2E_TM_SHOTS=<папка> — снимки окна туда (tm-<язык>-<ширина>-<номер>.png).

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

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = join(ROOT, "desktop", "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");
const HARNESS = join(ROOT, "tests", "fixtures", "desktop-e2e.cjs");
const skip = !existsSync(ELECTRON) ? "нет Electron (npm ci в desktop)"
  : process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? "нет экрана (Linux без DISPLAY)" : false;
const SHOTS = process.env.LIVER_E2E_TM_SHOTS || "";
const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

async function prepare(env) {
  const { addProject, emptyConfig, saveConfig } = await import("../console-core/config.mjs");
  const { createAgent } = await import("../console-core/provision.mjs");
  const { configPath, stateDirOf } = await import("../console-core/paths.mjs");
  const { addTimer } = await import("../console-core/timers.mjs");
  const path = configPath(env);
  saveConfig(addProject(emptyConfig(), { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "home") }), path);
  createAgent({ id: "planner", engine: "claude", project: "home", purpose: "Планировщик", token: TOKEN, allowedUsers: ["42"], prompt: "роль" }, { env, path, writeToken: () => {} });
  createAgent({ id: "mailer", engine: "claude", project: "home", purpose: "Почтовый помощник", token: `100000001:${"B".repeat(35)}`, allowedUsers: ["42"], prompt: "роль" }, { env, path, writeToken: () => {} });
  // Планировщик видит «Планировщика» запущенным (живой номер процесса бота — этот тест), как и
  // обзор; «Почтовый помощник» выключен. Заметка «Агент выключен — этот запуск пропустится» —
  // только у таймеров второго.
  const { loadConfig } = await import("../console-core/config.mjs");
  const planner = loadConfig(path).agents.find((a) => a.id === "planner");
  mkdirSync(stateDirOf(planner, env), { recursive: true });
  writeFileSync(join(stateDirOf(planner, env), "bot.pid"), String(process.pid));
  const operator = { kind: "operator" };
  const now = new Date();
  const add = (input, at = now) => addTimer(input, { env, caller: operator, now: at, origin: null });
  add({ agent: "planner", title: "Утренний план", prompt: "Пришли план дня", schedule: { kind: "cron", expression: "30 8 * * 1-5", timeZone: "" } });
  add({ agent: "planner", title: "Пульс в рабочее время", prompt: "Проверь задачи", schedule: { kind: "cron", expression: "*/15 9-18 * * 1-5" } });
  add({ agent: "mailer", title: "Почта", prompt: "Проверь почту и доложи", schedule: { kind: "interval", everyMinutes: 90 }, whenOffline: "start" });
  add({ agent: "mailer", title: "Сводка писем", prompt: "Собери сводку писем", schedule: { kind: "cron", expression: "0 19 * * *" } });
  const paused = add({ agent: "mailer", title: "Отчёт за неделю", prompt: "Собери отчёт", schedule: { kind: "cron", expression: "0 18 * * 5" } });
  const { updateTimer } = await import("../console-core/timers.mjs");
  updateTimer(paused.id, { enabled: false }, { env, caller: operator, now });
  // Заведён минуту назад со сроком в секунду: к открытию страницы срок давно прошёл.
  const earlier = new Date(now.getTime() - 60_000);
  add({ agent: "planner", title: "Закончившийся", prompt: "Старое задание", schedule: { kind: "interval", everyMinutes: 60 }, until: new Date(earlier.getTime() + 1000).toISOString() }, earlier);
}

function writeService(env) {
  const now = new Date().toISOString();
  mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime"), { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "runtime", "status.json"), JSON.stringify({
    version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt: now }, writtenAt: now,
    agents: [
      { key: "claude:planner", kind: "claude", name: "planner", state: "idle", label: "простаивает", since: now, lastActivity: now, pid: process.pid, chats: [] },
      { key: "claude:mailer", kind: "claude", name: "mailer", state: "stopped", label: "остановлен", since: now, lastActivity: now, chats: [] },
    ],
  }));
}

const fakeAccounts = () => ({ status: async () => ({ claude: { installed: true, connected: true, plan: "max" }, codex: { installed: true, connected: true, plan: "plus" } }) });

// Страница готова, когда нарисована нужная (app.js, routePath): сколько она рисуется, зависит от
// машины, а не от числа в тесте. Данные дожидается сам сценарий (until).
const DRAWN = 'typeof routePath !== "undefined" && routePath === route.split("?")[0]';

async function inApp(routes, { lang, afterRoute, width, height }) {
  const home = mkdtempSync(join(tmpdir(), "ac-tm-"));
  const env = cleanEnv(home);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: lang, consoles: "liver" }));
  await prepare(env);
  writeService(env);
  const service = setInterval(() => writeService(env), 5000);
  const secret = "tm-e2e-secret-0123456789abcdef";
  const server = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {}, accounts: fakeAccounts() });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } });
    const { url } = await response.json();
    const jobFile = join(home, "job.json"), reportFile = join(home, "report.json");
    const capture = SHOTS ? join(SHOTS, `tm-${lang}-${width}-{i}.png`) : undefined;
    if (capture) mkdirSync(SHOTS, { recursive: true });
    writeFileSync(jobFile, JSON.stringify({ url, routes, ready: DRAWN, waitMs: 200, afterRoute, capture, width, height }));
    await promisify(execFile)(ELECTRON, [HARNESS, jobFile, reportFile], { windowsHide: true, timeout: 150_000 });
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

// Пауза на снимок окна — только когда снимки просят.
const SHOT_MS = SHOTS ? 900 : 0;

// Сценарий на каждой странице. Ошибки — в window.__e2e (их собирает desktop-e2e.cjs).
const AFTER = `(async () => {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (what) => window.__e2e.push(what);
  const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = check(); if (v) return v; await pause(120); } return null; };
  const where = location.hash;
  for (const d of document.querySelectorAll("dialog[open]")) d.close();
  const noOverflow = (what) => {
    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) fail(what + ": страница шире окна " + doc.scrollWidth + " > " + doc.clientWidth);
    const scope = document.querySelector("dialog[open]") ?? document.querySelector("main");
    for (const el of scope.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > window.innerWidth + 1 && !el.closest(".xterm, select")) { fail(what + ": вылезает " + el.tagName + "." + el.className + " " + Math.round(r.right) + " > " + window.innerWidth); break; }
    }
  };
  const raw = (text, what) => {
    if (/\\bt-[0-9a-f]{8}\\b/.test(text)) fail(what + ": номер таймера в строке");
    if (/(^|\\s)(\\*\\/\\d+|\\d+) (\\*|\\d+[-,\\d]*) \\* \\* /.test(text)) fail(what + ": сырой cron в строке");
    if (/\\b\\d+m · /.test(text)) fail(what + ": сырой интервал в строке");
    if (/\\b(timer|when|schedule|common)\\.[a-z_]+\\b|undefined|NaN|\\bnull\\b/.test(text)) fail(what + ": сырой текст: " + text.replace(/\\s+/g, " ").slice(0, 200));
  };
  const dialogOpens = async (open, what) => {
    open();
    const dialog = await until(() => document.querySelector("dialog.timer-dialog[open]"));
    if (!dialog) { fail(what + ": окно таймера не открылось"); return; }
    await until(() => dialog.querySelector(".tmr-preview")?.textContent);
    if (!dialog.querySelector(".tmr-preview")?.textContent) fail(what + ": нет предпросмотра расписания");
    raw(dialog.querySelector(".tmr-preview").textContent, what + " (предпросмотр)");
    noOverflow(what + " (окно)");
    console.log("__e2e_shot:dialog");
    await pause(${SHOT_MS});
    dialog.close();
    await pause(150);
  };

  if (where.startsWith("#/timers")) {
    const rows = await until(() => document.querySelectorAll(".tmr-item").length >= 5 ? document.querySelectorAll(".tmr-item") : null);
    if (!rows) { fail("таймеры: строк меньше пяти"); return; }
    noOverflow("таймеры");
    for (const item of rows) raw(item.querySelector(".tmr").innerText, "строка " + item.querySelector("strong")?.textContent);
    // «Пропустится» — только у выключенного агента: у запущенного «Планировщика» заметки нет.
    const skipNote = (title) => [...rows].find((r) => r.querySelector("strong")?.textContent === title)?.querySelector(".tmr-when .hint.warn");
    if (skipNote("Утренний план")) fail("у запущенного агента — «этот запуск пропустится»");
    if (!skipNote("Сводка писем")) fail("у выключенного агента нет «этот запуск пропустится»");
    const ended = [...rows].find((r) => r.dataset.state === "ended");
    if (!ended) fail("закончившийся таймер не помечен");
    else if (!ended.querySelector('[data-act="extend"]') || ended.querySelector('[data-act="fire"]')) fail("у закончившегося главная кнопка — не «Продлить»");
    if (!/по будням в 8:30|on weekdays at 8:30\\sAM/.test(document.querySelector("main").innerText)) fail("нет расписания словами");
    // Подробности — под «Подробнее»: номер и сырое расписание там есть.
    rows[0].querySelector('[data-act="details"]').click();
    await pause(200);
    const more = rows[0].querySelector(".tmr-more");
    if (more.hidden || !/t-[0-9a-f]{8}/.test(more.innerText)) fail("в «Подробнее» нет номера таймера");
    console.log("__e2e_shot:list");
    await pause(${SHOT_MS});
    await dialogOpens(() => document.querySelector('main [data-act="new-timer"]').click(), "страница «Таймеры»");
    // «Изменить» из меню «⋯».
    const kebab = [...rows].find((r) => r.dataset.state === "on")?.querySelector('[data-act="more"]');
    if (kebab) {
      kebab.click();
      const edit = await until(() => [...document.querySelectorAll(".row-menu button")].find((b) => /^(Изменить|Edit)$/.test(b.textContent.trim())));
      if (!edit) fail("в меню «⋯» нет «Изменить»");
      else await dialogOpens(() => edit.click(), "меню «⋯» → Изменить");
    } else fail("нет действующего таймера с меню «⋯»");
  } else if (where.startsWith("#/schedule")) {
    const ev = await until(() => document.querySelector(".timeline button.ev[data-timer]"));
    if (!ev) { fail("расписание: нет запусков"); return; }
    noOverflow("расписание");
    raw(document.querySelector(".timeline").innerText, "расписание");
    console.log("__e2e_shot:schedule");
    await pause(${SHOT_MS});
    await dialogOpens(() => ev.click(), "расписание");
  } else if (where.startsWith("#/agent/")) {
    const card = await until(() => document.querySelector("#agent-timers .tmr-item") && document.getElementById("agent-timers"));
    if (!card) { fail("страница агента: нет таймеров"); return; }
    for (const item of card.querySelectorAll(".tmr-item")) raw(item.querySelector(".tmr").innerText, "страница агента");
    noOverflow("страница агента");
    await dialogOpens(() => card.querySelector('[data-act="new-timer"]').click(), "страница агента");
  } else {
    const tab = await until(() => document.querySelector('#agent-card [data-tab="timers"]'));
    if (!tab) { fail("карточка: нет вкладки «Таймеры»"); return; }
    tab.click();
    const item = await until(() => document.querySelector("#agent-card .tmr-item"));
    if (!item) { fail("карточка: таймеры не показались"); return; }
    for (const row of document.querySelectorAll("#agent-card .tmr-item")) raw(row.querySelector(".tmr").innerText, "карточка");
    noOverflow("карточка");
    await dialogOpens(() => document.querySelector('#agent-card [data-act="new-timer"]').click(), "карточка");
    if (!document.getElementById("agent-card")?.offsetParent && !location.hash.includes("agent=planner")) fail("окно таймера увело из карточки");
  }
})()`;

const ROUTES = ["/timers", "/schedule", "/agent/planner", "/?agent=planner"];
for (const lang of ["ru", "en"]) for (const [width, height] of [[1440, 900], [1000, 900], [760, 844], [700, 844]]) {
  test(`таймеры и расписание (${lang}, ${width} px): без вылезания, без сырых cron и номеров, окно таймера — отовсюду`, { skip, timeout: 170_000 }, async () => {
    const pages = await inApp(ROUTES, { lang, afterRoute: AFTER, width, height });
    const problems = pages.filter((p) => p.errors.length).map((p) => `${p.route}: ${p.errors.join(" | ")}`);
    assert.deepEqual(problems, []);
    assert.match(pages.find((p) => p.route === "/timers").text, lang === "ru" ? /Таймеры/ : /Timers/, "страница на языке панели");
  });
}
