// Обзор, шапка, плашки и окна панели в настоящем окне программы Liver (Electron без показа на
// экране), в широком окне (1440 и 1200 px) и узком (1000, 940, 760 и 700 px), по-русски и по-английски. Панель — настоящий сервер на временных
// данных: два проекта, четыре агента (работает, простаивает без токена, спит, ChatGPT), 2FA не
// включена, на диске «новая версия». Служба подменена свежим runtime/status.json.
// Что держит: в окнах обновления, «Что исправлено» и «Остановить» нет текста «null»; шапка
// таблицы при открытой карточке не обрезана и не шире таблицы; в строке агента нет обрубка id
// (id — в подсказке строки и в «Подробнее» карточки), колонка «Модель» — «Claude Opus 5.5» и
// «ChatGPT · …»; нулевых счётчиков в шапке проекта нет; «нет токена» — «не подключён бот
// Telegram» с кнопкой «Подключить бота», она ведёт к карточке бота; кнопка плашки 2FA открывает
// включение (поле id и «Показать QR»), команда консоли — под «Для разработчика»; «Разбудить» у
// работающего агента нет; мастер не обещает невозможного; без входа — страница HTML на языке
// панели. Вбок страница не прокручивается. Шапка, ящик и карточка доходят до правого края окна
// (2560–700 px, короткая и длинная страница) — см. edgeScenario. «Проекты», «Место», «Доступ» и «Настройки» — см. pagesScenario.
//
// Нужен Electron из desktop/node_modules (npm ci в desktop); его нет — тест пропускается.
// LIVER_E2E_UX_SHOTS=<папка> — снимки окна туда (ux-<язык>-<ширина>-<номер>.png и окна).

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { launchAuthorization } from "../web-panel/auth.mjs";
import { startServer } from "../web-panel/server.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";
import { translator } from "../console-core/i18n.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = join(ROOT, "desktop", "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");
const HARNESS = join(ROOT, "tests", "fixtures", "desktop-e2e.cjs");
const skip = !existsSync(ELECTRON) ? "нет Electron (npm ci в desktop)"
  : process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? "нет экрана (Linux без DISPLAY)" : false;
const SHOTS = process.env.LIVER_E2E_UX_SHOTS || "";
const token = (n) => `${100000000 + n}:${"A".repeat(35)}`;

// Агенты: id, движок, проект, название, состояние в снимке службы.
const AGENTS = [
  { id: "planner", engine: "claude", project: "home", purpose: "Планировщик дня", state: "working", label: "работает" },
  { id: "mail", engine: "claude", project: "home", purpose: "Почтовый помощник", state: "idle", label: "простаивает", noToken: true },
  { id: "producer", engine: "claude", project: "video", purpose: "Продюсер канала", state: "sleeping", label: "спит" },
  { id: "cutter", engine: "codex", project: "video", purpose: "Монтажёр", state: "idle", label: "простаивает" },
];

async function prepare(env) {
  const { addProject, emptyConfig, saveConfig } = await import("../console-core/config.mjs");
  const { createAgent } = await import("../console-core/provision.mjs");
  const { configPath, stateDirOf } = await import("../console-core/paths.mjs");
  const path = configPath(env);
  let config = emptyConfig();
  config = addProject(config, { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "home") });
  config = addProject(config, { id: "video", name: "Канал", workDir: join(env.AGENT_CONSOLE_HOME, "..", "video") });
  saveConfig(config, path);
  for (const [i, a] of AGENTS.entries()) {
    createAgent({ id: a.id, engine: a.engine, project: a.project, purpose: a.purpose, token: token(i), allowedUsers: ["42"], prompt: "роль" }, { env, path, writeToken: () => {} });
    // Агент без токена: файл токена пустой (как после «Убрать токен»).
    if (a.noToken) writeFileSync(join(stateDirOf({ id: a.id, engine: a.engine }, env), ".env"), "");
  }
}

function writeService(env) {
  const now = new Date().toISOString();
  mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime"), { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "runtime", "status.json"), JSON.stringify({
    version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt: now }, writtenAt: now,
    agents: AGENTS.map((a) => ({ key: `${a.engine}:${a.id}`, kind: a.engine, name: a.purpose, state: a.state, label: a.label, since: now, lastActivity: now })),
  }));
}

const fakeAccounts = () => ({ status: async () => ({ claude: { installed: true, connected: true, plan: "max" }, codex: { installed: true, connected: true, plan: "plus" } }) });

async function inApp(routes, { lang, afterRoute, width, height, shot, login = true, waitMs = 2500 }) {
  const home = mkdtempSync(join(tmpdir(), "ac-ux-"));
  const env = cleanEnv(home);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: lang, consoles: "liver" }));
  await prepare(env);
  writeService(env);
  const service = setInterval(() => writeService(env), 5000);
  const secret = "ux-e2e-secret-0123456789abcdef";
  // codeChanged: на диске другая версия — плашка «Установлена новая версия».
  const server = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {}, accounts: fakeAccounts(), codeChanged: () => true });
  try {
    let url = `http://127.0.0.1:${server.port}/`;
    if (login) {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } });
      url = (await response.json()).url;
    }
    const jobFile = join(home, "job.json"), reportFile = join(home, "report.json");
    const capture = SHOTS && shot ? join(SHOTS, `ux-${shot}-{i}.png`) : undefined;
    if (capture) mkdirSync(SHOTS, { recursive: true });
    writeFileSync(jobFile, JSON.stringify({ url, routes, waitMs, afterRoute, capture, width, height }));
    await promisify(execFile)(ELECTRON, [HARNESS, jobFile, reportFile], { windowsHide: true, timeout: 170_000 });
    const { pages } = JSON.parse(readFileSync(reportFile, "utf8"));
    assert.deepEqual(pages.map((p) => p.route), routes, "открылись все страницы");
    return pages;
  } finally {
    clearInterval(service);
    server.server.closeAllConnections?.();
    await new Promise((resolve) => server.server.close(resolve));
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}
const problems = (pages) => pages.filter((p) => p.errors.length).map((p) => `${p.route}: ${p.errors.join(" | ")}`);

/** Сценарий страницы: ожидаемые подписи — из словаря того же языка (язык машины не влияет). */
function scenario(lang, width) {
  const tr = translator(lang);
  const T = {
    colModel: tr("dash.col.model"), hideSleeping: tr("dash.awake_only"), attention: tr("dash.filter_attention"),
    noBot: tr("dash.warn.no_token"), connectBot: tr("dash.connect_bot"), protect: tr("dash.no_2fa_button"),
    showQr: tr("onboard.guard.show_qr"), forDevs: tr("common.for_developers"), outdated: tr("dash.outdated_restart"),
    nowBelow: tr("card.now_below"), details: tr("common.details"), wizardText: tr("wizard.engine.text"),
    plan: tr("account.header_plan", { plan: "Max" }), wake: "wake",
  };
  const sheet = width <= 720, noUsage = width <= 900;
  return `(async () => {
    const T = ${JSON.stringify(T)};
    const shot = (name) => { console.log("__e2e_shot:ux-${lang}-${width}-" + name); return new Promise((r) => setTimeout(r, 2000)); };
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const fail = (what) => window.__e2e.push(what);
    const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(120); } return false; };
    const visible = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
    const raw = (where, text) => { if (/\\bnull\\b|\\bundefined\\b|NaN|\\[object /.test(text)) fail(where + ": сырой текст: " + text.replace(/\\s+/g, " ").slice(0, 300)); };
    const noOverflow = (where) => { const d = document.documentElement; if (d.scrollWidth > d.clientWidth + 1) fail(where + ": страница шире окна " + d.scrollWidth + " > " + d.clientWidth); };
    const route = location.hash;
    if (route === "#/") {
      if (!await until(() => document.querySelector('.agent-row[data-id="planner"]'))) { fail("обзор не загрузился"); return; }
      await pause(600);
      noOverflow("обзор");
      raw("обзор", document.body.innerText);
      // Строка агента: без обрубка id, id — в подсказке; «Модель» — словами.
      if (document.querySelector(".agent-row .nm .id")) fail("в строке агента — обрубок id");
      // Рядом с именем — только память агента (просьба владельца: видна на главной таблице);
      // всё остальное, что не так, — кнопкой в «Действиях».
      if ([...document.querySelectorAll(".agent-row .nm")].some((c) => [...c.children].filter((x) => !x.classList.contains("mem")).length > 1)) fail("рядом с именем агента — лишняя надпись (что не так — кнопкой в «Действиях»)");
      const nm = document.querySelector('.agent-row[data-id="planner"] .nm');
      if (!nm.title.includes("planner")) fail("id не в подсказке строки: " + nm.title);
      ${sheet ? "" : `const head = [...document.querySelectorAll(".row.hd > *")].map((x) => x.textContent);
      if (!head.includes(T.colModel)) fail("нет колонки «Модель»: " + head.join("|"));
      const eng = (id) => document.querySelector('.agent-row[data-id="' + id + '"] .eng');
      if (!/^Claude \\S/.test(eng("planner").textContent)) fail("модель Claude: " + eng("planner").textContent);
      if (!/^ChatGPT · /.test(eng("cutter").textContent)) fail("модель ChatGPT: " + eng("cutter").textContent);
      if (!eng("planner").title) fail("сырой id модели не в подсказке");`}
      // Нулевых счётчиков в шапке проекта нет.
      for (const pill of document.querySelectorAll(".pj-pill")) if (visible(pill) && /(^|\\D)0(\\D|$)/.test(pill.textContent)) fail("нулевой счётчик: " + pill.textContent);
      // Фильтры: «Скрыть спящих», «Требуют внимания».
      if (!document.querySelector(".awake-toggle").textContent.includes(T.hideSleeping)) fail("переключатель сна: " + document.querySelector(".awake-toggle").textContent);
      if (![...document.querySelectorAll(".counts .cnt")].some((b) => b.textContent.startsWith(T.attention))) fail("нет сегмента «" + T.attention + "»");
      // Шапка: «Claude · подписка Max»; в узком окне (до 900 px) расхода нет — он в «Настройках».
      const usage = document.getElementById("usage");
      ${noUsage ? `if ([...usage.querySelectorAll(".meter, .dim")].some(visible)) fail("расход подписки в узком окне виден в шапке");`
        : `if (!usage.innerText.includes(T.plan)) fail("шапка: " + usage.innerText);`}
      // Аккаунт с «Подключить» и длинной подписью не распирает страницу вбок: шапка обрезает не
      // влезшее при любой ширине шире 720 px (уже — расход переносится строкой ниже).
      ${sheet ? "" : `const long = document.createElement("span");
      long.className = "acct";
      long.append(Object.assign(document.createElement("span"), { className: "lbl", textContent: "W".repeat(160) }),
        Object.assign(document.createElement("button"), { type: "button", className: "small primary connect", textContent: "W".repeat(40) }));
      usage.append(long);
      noOverflow("шапка с длинным «Подключить»");
      long.remove();`}
      // Плашка «Установлена новая версия»: кнопка справа.
      const outdated = document.querySelector('[data-note="outdated"]');
      if (!outdated) fail("нет плашки новой версии");
      else {
        const btn = outdated.querySelector("button");
        if (!btn || btn.textContent !== T.outdated) fail("кнопка плашки: " + (btn && btn.textContent));
        else if (!${sheet} && btn.getBoundingClientRect().left < outdated.getBoundingClientRect().left + outdated.getBoundingClientRect().width / 2) fail("кнопка плашки не справа");
      }
      // «Требуют внимания»: без токена — «не подключён бот Telegram» и «Подключить бота».
      const att = document.querySelector('.att[data-key="claude:mail"]');
      if (!att) fail("нет «Почтового помощника» в «Требуют внимания»");
      else if (!att.innerText.includes(T.noBot)) fail("причина: " + att.innerText);
      const connect = att && [...att.querySelectorAll("button")].find((b) => b.textContent === T.connectBot);
      if (!connect) fail("нет кнопки «" + T.connectBot + "»");
      // Плашка 2FA: кнопка открывает включение; команда — под «Для разработчика».
      const guard = document.querySelector('[data-note="no-2fa"]');
      if (!guard) { fail("нет плашки 2FA"); return; }
      const dev = guard.querySelector("details");
      if (!dev || dev.open || !dev.querySelector("summary").textContent.includes(T.forDevs) || !dev.textContent.includes("guard-cli.mjs enroll")) fail("команда 2FA не под «Для разработчика»");
      await shot("overview");
      guard.querySelector('[data-act="enroll"]').click();
      if (!await until(() => document.querySelector("dialog.enroll-dialog[open]"))) { fail("кнопка 2FA не открыла включение"); return; }
      const enroll = document.querySelector("dialog.enroll-dialog[open]");
      if (!enroll.querySelector("input") || ![...enroll.querySelectorAll("button")].some((b) => b.textContent === T.showQr)) fail("в окне 2FA нет поля и «Показать QR»: " + enroll.innerText);
      raw("окно 2FA", enroll.innerText);
      await shot("enroll");
      enroll.close();
      // Окна обновления и остановки: ни «null», ни «undefined».
      update = { available: true, kind: "patch", latest: "1.3002.0", current: "1.3001.0", tag: "v1.3002.0", notes: "", autoFailed: null, autoNotice: null };
      openUpdateDialog();
      let d = document.querySelector("dialog.update-dialog[open]");
      if (!d) fail("окно обновления не открылось"); else { raw("окно обновления", d.innerText); await shot("update"); d.close(); }
      update.autoFailed = { version: "1.3002.0", error: "сеть" };
      openUpdateDialog();
      d = document.querySelector("dialog.update-dialog[open]");
      if (d) { raw("окно обновления со сбоем", d.innerText); d.close(); }
      update.autoNotice = { from: "1.3001.0", to: "1.3002.0", notes: null };
      openNoticeDialog();
      d = document.querySelector("dialog.update-dialog[open]");
      if (!d) fail("окно «Что исправлено» не открылось"); else { raw("окно «Что исправлено»", d.innerText); d.close(); }
      openStopDialog();
      d = document.querySelector("dialog.stop-dialog[open]");
      if (!d) fail("окно «Остановить» не открылось"); else { raw("окно «Остановить»", d.innerText); d.close(); }
      update = null;
      // «Подключить бота» ведёт к карточке бота на странице агента.
      connect.click();
      if (!await until(() => location.hash === "#/agent/mail?focus=agent-token" && document.getElementById("agent-token"))) fail("«Подключить бота» не открыл карточку бота: " + location.hash);
      location.hash = "#/";
      await until(() => document.querySelector('.agent-row[data-id="planner"]'));
      return;
    }
    if (route.startsWith("#/?agent=")) {
      const ac = document.getElementById("agent-card");
      if (!await until(() => ac && !ac.hidden && ac.querySelector(".ac-facts"))) { fail("карточка не открылась"); return; }
      await pause(600);
      noOverflow("карточка");
      raw("карточка", ac.innerText);
      // Шапка таблицы рядом с карточкой не обрезана и не шире таблицы.
      const table = document.querySelector(".tbl-in").getBoundingClientRect();
      for (const cell of document.querySelectorAll(".row.hd > *")) {
        if (!visible(cell)) continue;
        if (cell.scrollWidth > cell.clientWidth + 1) fail("подпись колонки обрезана: " + cell.textContent + " " + cell.scrollWidth + ">" + cell.clientWidth);
        if (cell.getBoundingClientRect().right > table.right + 1) fail("колонка за краем таблицы: " + cell.textContent);
      }
      // И кнопки строк — целиком в таблице: «Журнал» и «Настройки» не срезаны за краем.
      for (const button of document.querySelectorAll(".agent-row .acts > *")) {
        if (visible(button) && button.getBoundingClientRect().right > table.right + 1) { fail("кнопка строки за краем таблицы: " + (button.title || button.textContent)); break; }
      }
      // Папка проекта и id — под «Подробнее», с копированием.
      const more = ac.querySelector("details.tech");
      if (!more || more.open || !more.querySelector("summary").textContent.includes(T.details)) fail("в карточке нет свёрнутого «Подробнее»");
      else if (!more.textContent.includes("planner") || !more.querySelector("[data-copy]")) fail("в «Подробнее» нет id и кнопки копирования");
      if (visible(ac.querySelector(".ac-path"))) fail("путь проекта виден без «Подробнее»");
      ${sheet ? "" : `if (!ac.querySelector('[data-act="to-drawer"]')?.textContent.includes(T.nowBelow)) fail("ссылка в ящик: " + ac.querySelector('[data-act="to-drawer"]')?.textContent);`}
      return;
    }
    if (route === "#/agent/planner" || route === "#/agent/mail") {
      if (!await until(() => document.getElementById("agent-live"))) { fail("страница агента не загрузилась"); return; }
      await pause(400);
      noOverflow(route);
      raw(route, document.querySelector("main").innerText);
      const wake = document.querySelector('#agent-live [data-action="wake"]');
      if (route === "#/agent/planner" && wake) fail("«Разбудить» у работающего агента");
      if (route === "#/agent/mail" && !wake) fail("нет «Разбудить» у простаивающего агента Claude");
      // Карточка, к которой прокрутили из полосы разделов, не уходит под полосу — при любом числе
      // её строк (полоса переносится): отступ карточки не меньше низа полосы. Полоса в три строки —
      // ограничением её ширины (не зависит от ширины окна).
      const nav = document.querySelector("main .sec-nav");
      if (nav && getComputedStyle(nav).position === "sticky") {
        const under = () => {
          const card = document.getElementById("agent-token");
          const margin = parseFloat(getComputedStyle(card).scrollMarginTop);
          const bottom = parseFloat(getComputedStyle(nav).top) + nav.getBoundingClientRect().height;
          if (margin < bottom) fail("карточка уходит под полосу разделов: отступ " + margin + " < " + bottom);
        };
        under();
        nav.style.maxWidth = "220px";
        await pause(200);
        if (nav.getBoundingClientRect().height < 100) fail("полоса разделов не перенеслась: " + nav.getBoundingClientRect().height);
        under();
        nav.style.maxWidth = "";
        await pause(200);
      }
      // Плашка 2FA карточки доступа — та же кнопка, что на обзоре.
      if (!document.querySelector('#access [data-act="enroll"]')) fail("в карточке доступа нет кнопки «" + T.protect + "»");
      return;
    }
    if (route === "#/new-agent") {
      if (!await until(() => document.querySelector(".wizard, .wz"))) { fail("мастер не открылся"); return; }
      await pause(300);
      if (!document.querySelector("main").innerText.includes(T.wizardText)) fail("текст первого шага: " + document.querySelector("main").innerText.slice(0, 300));
      noOverflow("мастер");
      return;
    }
    if (route === "#/settings") {
      if (!await until(() => document.querySelector(".voice-card p"))) { fail("нет карточки голоса"); return; }
      await pause(300);
      noOverflow("настройки");
      raw("настройки", document.querySelector("main").innerText);
      // Расход целиком — в «Настройках» при любой ширине: шапка не влезшее обрезает.
      if (!visible(document.getElementById("settings-usage"))) fail("подписки в «Настройках» не видны");
    }
  })()`;
}

const ROUTES = ["/", "/?agent=planner", "/agent/planner", "/agent/mail", "/new-agent", "/settings"];
for (const lang of ["ru", "en"]) for (const width of [1440, 1200, 1000, 940, 760, 700]) {
  test(`${lang}, ${width} px: обзор, карточка, плашки и окна — без «null», id и нулей, шапка таблицы цела, 2FA — кнопкой`, { skip, timeout: 180_000 }, async () => {
    const pages = await inApp(ROUTES, { lang, width, height: width > 720 ? 900 : 844, afterRoute: scenario(lang, width), shot: `${lang}-${width}` });
    assert.deepEqual(problems(pages), [], "ошибки на странице");
  });
}

// Ящик «Работа агента» — только там, где выбирают агента: обзор и страница агента. На других
// страницах его нет совсем, даже если человек оставил его развёрнутым; без выбора он не
// разворачивается; по умолчанию — «Пониже»; рядом с открытой карточкой — не выше «Пониже»; в
// самом узком окне (≤720 px) ни одну страницу не закрывает (работа агента — во вкладке «Работа» карточки).
const DOCK_ROUTES = ["/", "/?agent=planner", "/agent/planner", "/timers", "/schedule", "/projects", "/disk", "/privacy", "/settings", "/new-agent"];
function dockScenario(lang, width) {
  const tr = translator(lang);
  const T = { pick: tr("drawer.pick"), title: tr("drawer.title"), capped: tr("drawer.size_card") };
  const sheet = width <= 720;
  return `(async () => {
    const T = ${JSON.stringify(T)};
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const fail = (what) => window.__e2e.push(location.hash + ": " + what);
    const until = async (check, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(120); } return false; };
    const dock = () => document.getElementById("term-dock");
    const reserved = () => getComputedStyle(document.body).getPropertyValue("--term-dock").trim();
    const low = () => Math.min(window.innerHeight - (document.querySelector(".top")?.offsetHeight || 52), Math.max(160, Math.round(window.innerHeight * 0.3)));
    const path = location.hash.slice(1).split("?")[0] || "/";
    const selected = /[?&]agent=/.test(location.hash);
    await pause(400);
    if (path === "/" && !selected) {
      if (!await until(() => document.querySelector('.agent-row[data-id="planner"]'))) { fail("обзор не загрузился"); return; }
      if (window.LiverDock.snapshot().size !== "low") fail("высота по умолчанию: " + window.LiverDock.snapshot().size);
      // Человек оставил ящик развёрнутым — без выбора он всё равно свёрнут и развернуть нечего.
      window.LiverDock.restore({ open: true });
      await pause(300);
      if (${sheet}) { if (!dock().hidden) fail("на обзоре самого узкого окна — полоса ящика"); return; }
      if (dock().hidden) { fail("на обзоре нет ящика"); return; }
      if (!dock().classList.contains("collapsed")) fail("без выбора ящик развёрнут");
      if (dock().querySelector('[data-act="toggle"]')) fail("без выбора — кнопка «Развернуть»");
      if (!dock().innerText.includes(T.pick)) fail("подпись без выбора: " + dock().innerText.slice(0, 120));
      if (reserved() !== "40px") fail("место под ящиком: " + reserved());
      return;
    }
    if (path === "/") {
      const ac = document.getElementById("agent-card");
      if (!await until(() => ac && !ac.hidden)) { fail("карточка не открылась"); return; }
      if (${sheet}) {
        // Самое узкое окно: ящик — только во вкладке «Работа» листа, внизу полосы нет.
        if (!dock().closest("#agent-card") && !dock().hidden) fail("в самом узком окне ящик — не во вкладке «Работа»");
        if (reserved() !== "0px") fail("место под полосу внизу: " + reserved());
        return;
      }
      // Развёрнут на «Весь экран», но рядом с карточкой — не выше «Пониже».
      window.LiverDock.restore({ open: true, size: "full" });
      if (!await until(() => !dock().classList.contains("collapsed"))) { fail("ящик не развернулся"); return; }
      await pause(300);
      const d = dock().getBoundingClientRect(), c = ac.getBoundingClientRect();
      if (d.height > low() + 1) fail("рядом с карточкой ящик выше «Пониже»: " + Math.round(d.height) + " > " + low());
      if (c.bottom > d.top + 1) fail("карточка заходит на ящик");
      if (c.height < window.innerHeight * 0.6 - 1) fail("карточке меньше 60 % высоты: " + Math.round(c.height));
      const pressed = [...dock().querySelectorAll('[data-size][aria-pressed="true"]')].map((b) => b.dataset.size).join();
      if (pressed !== "low") fail("нажата высота " + pressed + " вместо «Пониже»");
      for (const size of ["half", "full"]) {
        const b = dock().querySelector('[data-size="' + size + '"]');
        if (!b?.disabled || b.title !== T.capped) fail("«" + size + "» рядом с карточкой: " + (b ? b.disabled + " " + b.title : "нет"));
      }
      console.log("__e2e_shot:dock-${lang}-${width}-card");
      await pause(1200);
      // Карточку закрыли — выбор человека («Весь экран») вернулся.
      window.LiverCard.close();
      if (!await until(() => dock().getBoundingClientRect().height > low() + 50)) fail("без карточки высота не вернулась: " + Math.round(dock().getBoundingClientRect().height));
      if (window.LiverDock.snapshot().size !== "full") fail("выбор высоты потерян: " + window.LiverDock.snapshot().size);
      window.LiverDock.restore({ open: false, size: "low" });
      await pause(300);
      return;
    }
    if (path.startsWith("/agent/")) {
      if (${sheet}) { if (!dock().hidden) fail("в самом узком окне ящик закрывает страницу агента"); return; }
      if (!await until(() => !dock().hidden && dock().innerText.includes(T.title))) { fail("на странице агента нет ящика"); return; }
      if (!dock().querySelector('[data-act="toggle"]')) fail("на странице агента нельзя развернуть ящик");
      return;
    }
    // Остальные страницы: ящика нет, места под него нет — даже развёрнутого.
    window.LiverDock.restore({ open: true });
    await pause(300);
    if (!dock().hidden) fail("ящик на странице: " + dock().innerText.slice(0, 80));
    if (reserved() !== "0px") fail("место под ящик: " + reserved());
  })()`;
}
for (const lang of ["ru", "en"]) for (const width of [1440, 760, 700]) {
  test(`${lang}, ${width} px: ящик «Работа агента» — только на обзоре и странице агента, без выбора не разворачивается, «Пониже» по умолчанию и рядом с карточкой, в самом узком окне не закрывает`, { skip, timeout: 180_000 }, async () => {
    const pages = await inApp(DOCK_ROUTES, { lang, width, height: width > 720 ? 900 : 844, afterRoute: dockScenario(lang, width), shot: `dock-${lang}-${width}`, waitMs: 1500 });
    assert.deepEqual(problems(pages), [], "ошибки на странице");
    for (const page of pages.slice(3)) assert.equal(page.dock, "", `${page.route}: ящика нет`);
  });
}

// Шапка, ящик «Работа агента» и карточка агента доходят до правого края окна — и на короткой
// странице, и на длинной. Справа у страницы всегда занято место под полосу прокрутки
// (scrollbar-gutter в style.css); туда не рисует ни один элемент, видно фон html и дорожку
// полосы. Проверка — по снимку окна: в строке шапки, ящика и карточки цвет в 3 px левее края
// страницы (внутри шапки, ящика, карточки) и в крайнем столбце окна (место под полосу) один и тот
// же. Там, где место под полосу есть (Windows и Linux, окно шире 720 px), оно не нулевое: иначе
// проверка ничего бы не проверила. Длинную страницу делает вставка высотой 4000 px
// (прокручена до середины, бегунок — посередине), короткую — скрытое содержимое страницы.
const EDGE_ROUTES = ["/", "/?agent=planner", "/agent/planner"];
function edgeScenario(width) {
  return `(async () => {
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const fail = (what) => window.__e2e.push(location.hash + ": " + what);
    const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(120); } return false; };
    const shown = (el) => Boolean(el) && !el.hidden && el.getClientRects().length > 0;
    // Номер запроса — на весь документ: переход между страницами — только смена адреса после «#».
    const pixels = async (points) => {
      const id = "p" + (window.__e2eAsked = (window.__e2eAsked || 0) + 1);
      console.log("__e2e_pixels:" + id + ":" + JSON.stringify(points));
      if (!await until(() => window.__e2ePixels?.[id])) { fail("нет снимка окна"); return null; }
      return window.__e2ePixels[id];
    };
    const path = location.hash.slice(1).split("?")[0] || "/";
    const card = document.getElementById("agent-card"), dock = document.getElementById("term-dock");
    const ready = path === "/" && /[?&]agent=/.test(location.hash) ? () => shown(card)
      : path === "/" ? () => document.querySelector('.agent-row[data-id="planner"]') : () => document.querySelector("main h1");
    if (!await until(ready)) { fail("страница не загрузилась"); return; }
    await pause(600);
    const check = async (state, shotName) => {
      const top = document.querySelector(".top").getBoundingClientRect();
      const edge = top.right, last = window.innerWidth - 1;
      if (${width > 720 && process.platform !== "darwin"} && window.innerWidth - edge < 1) fail(state + ": нет места под полосу прокрутки — проверять нечего");
      const rows = [["шапка", top.top + top.height / 2]];
      // Строка ящика — у его верхнего края: внизу места под полосу — кнопка-стрелка полосы.
      if (shown(dock) && !dock.classList.contains("embedded")) rows.push(["ящик", dock.getBoundingClientRect().top + 8]);
      if (shown(card)) rows.push(["карточка", card.getBoundingClientRect().top + 6]);
      ${SHOTS ? `console.log("__e2e_shot:edge-${width}-" + ${JSON.stringify(EDGE_ROUTES)}.indexOf(location.hash.slice(1)) + "-" + shotName); await pause(1500);` : ""}
      const colors = await pixels(rows.flatMap(([, y]) => [{ x: edge - 3, y }, { x: last, y }]));
      if (!colors) return;
      rows.forEach(([name], i) => {
        if (colors[2 * i] !== colors[2 * i + 1]) fail(state + ": " + name + " не доходит до края окна: " + colors[2 * i] + " у края страницы, " + colors[2 * i + 1] + " у края окна (место под полосу " + (window.innerWidth - edge) + " px)");
      });
    };
    const main = document.querySelector("main");
    main.style.display = "none";
    await pause(400);
    await check("короткая", "short");
    main.style.display = "";
    const tall = document.createElement("div");
    tall.style.height = "4000px";
    main.append(tall);
    window.scrollTo(0, (document.documentElement.scrollHeight - window.innerHeight) / 2);
    await pause(600);
    await check("длинная", "tall");
    tall.remove();
    window.scrollTo(0, 0);
  })()`;
}
for (const width of [2560, 1600, 1280, 760, 700]) {
  test(`${width} px: шапка, ящик и карточка — до правого края окна, на короткой и длинной странице`, { skip, timeout: 180_000 }, async () => {
    const pages = await inApp(EDGE_ROUTES, { lang: "en", width, height: width > 720 ? 900 : 844, afterRoute: edgeScenario(width), shot: `edge-${width}`, waitMs: 1500 });
    assert.deepEqual(problems(pages), [], "ошибки на странице");
  });
}

for (const [lang, width] of [["ru", 1440], ["en", 700]]) test(`${lang}, ${width} px: без входа — страница HTML на языке панели, команды — под «Для разработчика»`, { skip, timeout: 120_000 }, async () => {
  const tr = translator(lang);
  const afterRoute = `(async () => {
    const fail = (what) => window.__e2e.push(what);
    const h1 = document.querySelector("h1");
    if (!h1 || h1.textContent !== ${JSON.stringify(tr("server.signin.title"))}) fail("заголовок: " + (h1 && h1.textContent));
    if (document.documentElement.lang !== ${JSON.stringify(lang)}) fail("язык страницы: " + document.documentElement.lang);
    const dev = document.querySelector("details");
    if (!dev || dev.open || !dev.textContent.includes("open.mjs --browser")) fail("команды не под «Для разработчика»");
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) fail("страница шире окна");
  })()`;
  const pages = await inApp(["/"], { lang, width, height: width > 720 ? 900 : 844, login: false, afterRoute, shot: `${lang}-${width}-signin`, waitMs: 1200 });
  // Ошибка консоли «401» — ответ самой страницы входа, она и ожидается.
  assert.deepEqual(pages.flatMap((p) => p.errors.filter((e) => !/401/.test(e))), [], "ошибки на странице");
});

// Страницы «Проекты», «Место», «Доступ» и «Настройки» — для человека без технических знаний.
// На виду нет путей, id агентов и проектов, «Codex» (в интерфейсе он — ChatGPT), адреса панели,
// цены за токены: всё это — под свёрнутым «Подробнее» (не удалено). Страница не шире окна, числа
// места не переносятся, у пустого списка — подсказка и кнопка, у ошибки загрузки — фраза и
// «Попробовать снова», «Пересчитать» говорит «Считаю…». Кнопки названы действием.
const PAGE_ROUTES = ["/projects", "/disk", "/privacy", "/settings", "/new-agent?fresh=1"];
function pagesScenario(lang, width) {
  const tr = translator(lang);
  const T = {
    details: tr("common.details"), counting: tr("disk.counting"), countedNow: tr("disk.counted_now"), retry: tr("common.retry"),
    pageFailed: tr("common.page_failed"), change: tr("privacy.who.change"), enroll: tr("dash.no_2fa_button"), newAgent: tr("nav.new_agent"),
    languageChange: tr("settings.language_change"), languageName: tr("language.self"), notices: tr("settings.notices_show"),
    isolated: tr("project.isolated"), emptyProjects: tr("project.empty_title"), names: ["Дом", "Канал"],
    onlyYou: tr("privacy.who.only_you"), onePerson: tr("privacy.who.people", { count: 1 }), startService: tr("sup.start"),
    loading: tr("common.loading"), shots: Boolean(SHOTS), openSettings: tr("wizard.engine.open_settings"),
    localOff: tr("wizard.engine.local_off"), deepseekOff: tr("wizard.engine.deepseek_off"),
  };
  return `(async () => {
    const T = ${JSON.stringify(T)};
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const fail = (what) => window.__e2e.push(location.hash + ": " + what);
    const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(120); } return false; };
    const visible = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
    // Внутри свёрнутого <details> у Chromium есть рамки, но на экране его нет.
    const shown = (el) => visible(el) && !el.closest("details:not([open]) > :not(summary)");
    const main = () => document.querySelector("main");
    const name = location.hash.slice(2).split("?")[0];
    const shots = async () => {
      if (!T.shots) return;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      for (let i = 0, y = 0; i < 5; i++, y += window.innerHeight - 80) {
        window.scrollTo(0, Math.min(y, Math.max(0, max)));
        await pause(500);
        console.log("__e2e_shot:pages-${lang}-${width}-" + name + "-" + i);
        await pause(1500);
        if (y >= max) break;
      }
      window.scrollTo(0, 0);
    };
    // Видимый текст (свёрнутое «Подробнее» в innerText не попадает): без сырого и техники.
    const plain = (where, { codex = true } = {}) => {
      const text = main().innerText;
      if (/\\bnull\\b|\\bundefined\\b|NaN|\\[object /.test(text)) fail(where + ": сырой текст");
      const path = /[A-Za-z]:\\\\[^\\s]*|\\/(Users|home|tmp|var)\\/[^\\s]*/.exec(text);
      if (path) fail(where + ": путь на виду: " + path[0]);
      const id = /\\b(planner|producer|cutter|video)\\b/.exec(text);
      if (id) fail(where + ": id на виду: " + id[0]);
      if (codex && /Codex/.test(text)) fail(where + ": «Codex» на виду (в интерфейсе — ChatGPT)");
      if (/127\\.0\\.0\\.1|за миллион токенов|per million tokens/i.test(text)) fail(where + ": техника на виду");
    };
    const noOverflow = () => { const d = document.documentElement; if (d.scrollWidth > d.clientWidth + 1) fail("страница шире окна " + d.scrollWidth + " > " + d.clientWidth); };
    const closedDetails = (root, what) => { const d = root?.querySelector("details.tech"); if (!d || d.open || !d.querySelector("[data-copy]")) fail(what + ": не под свёрнутым «Подробнее» с копированием"); return d; };
    await pause(300);
    if (name === "projects") {
      if (!await until(() => document.querySelector(".project-card"))) { fail("нет карточек проектов"); return; }
      noOverflow(); plain("проекты");
      if (main().querySelector("table")) fail("проекты — таблицей (не помещается в узкое окно)");
      for (const card of document.querySelectorAll(".project-card")) {
        const d = closedDetails(card, "id и папка проекта");
        if (d && !d.textContent.includes(card.dataset.project)) fail("в «Подробнее» нет id проекта");
        if (!card.querySelector('.check-line input[type="checkbox"]') || !card.innerText.includes(T.isolated)) fail("нет «" + T.isolated + "»");
        if ([...card.querySelectorAll("select")].some(shown)) fail("пометка проекта — на виду, а не под «Подробнее»");
      }
      await shots();
      // Пустой список: что такое проект — и форма «Завести проект» ниже.
      const saved = state.projects;
      state.projects = [];
      await render();
      const empty = document.querySelector('[data-empty="projects"]');
      if (!empty || !empty.innerText.includes(T.emptyProjects)) fail("нет пустого состояния проектов");
      if (!main().querySelector("form button.primary")) fail("в пустом состоянии нет кнопки «Завести проект»");
      state.projects = saved;
      await render();
      return;
    }
    if (name === "disk") {
      if (!await until(() => document.querySelector('[data-card="folders"]'))) { fail("«Место» не загрузилось"); return; }
      noOverflow(); plain("место");
      const head = document.querySelector(".page-head"), h1 = head?.querySelector("h1"), btn = head?.querySelector('[data-act="disk-refresh"]');
      if (!btn || btn.getBoundingClientRect().top >= h1.getBoundingClientRect().bottom) fail("«Пересчитать» не в строке заголовка");
      if (!main().querySelector(".lead").innerText.includes(T.countedNow)) fail("время подсчёта не словами: " + main().querySelector(".lead").innerText);
      if (!main().querySelector(".lead [title]")?.title) fail("точное время подсчёта — не в подсказке");
      // Подпись тикает на месте часами страницы (liveText в app-state.js), а не застывает до перерисовки.
      if (!main().querySelector('.lead [data-live="disk-counted"]') || !liveClock.running || liveClock.size < 1) fail("время подсчёта не тикает на месте");
      for (const cell of document.querySelectorAll(".disk-table td.num")) {
        const range = document.createRange(); range.selectNodeContents(cell);
        const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
        if (lines > 1) { fail("размер переносится: " + cell.innerText); break; }
      }
      for (const box of document.querySelectorAll(".table-scroll")) if (box.scrollWidth > box.clientWidth + 1) fail("таблица агентов не помещается: " + box.scrollWidth + " > " + box.clientWidth);
      const projects = [...document.querySelectorAll(".disk-table tbody tr[data-agent] td:nth-child(2)")].map((c) => c.textContent);
      if (!projects.length || projects.some((p) => !T.names.includes(p))) fail("проект — не названием: " + projects.join("|"));
      if (!document.querySelector('.disk-table tr[data-agent="planner"] td[title="planner"]')) fail("id агента — не в подсказке");
      closedDetails(document.querySelector('[data-card="folders"]'), "пути папок");
      await shots();
      // «Пересчитать» отвечает сразу; ошибка загрузки — фразой и «Попробовать снова»; пусто — подсказка и «Новый агент».
      btn.click();
      if (btn.textContent !== T.counting) fail("«Пересчитать» не говорит «" + T.counting + "»: " + btn.textContent);
      await until(() => !btn.isConnected);
      const realApi = api;
      api = async (method, path, body) => { if (path.startsWith("/api/disk")) throw new Error("EACCES test"); return realApi(method, path, body); };
      await render();
      const error = document.querySelector(".page-error");
      if (!error || !error.innerText.includes(T.pageFailed)) fail("ошибка загрузки — не фразой");
      else {
        if (error.innerText.includes("EACCES")) fail("текст ошибки на виду, а не под «Подробнее»");
        closedDetails(error, "текст ошибки");
        if (![...error.querySelectorAll("button")].some((b) => b.textContent === T.retry)) fail("нет «" + T.retry + "»");
        if (T.shots) { console.log("__e2e_shot:pages-${lang}-${width}-disk-error"); await pause(1500); }
      }
      // Сервер ответил ошибкой — его фраза (уже на языке панели) на виду.
      api = async (method, path, body) => { if (path.startsWith("/api/disk")) throw Object.assign(new Error("server-said-this"), { status: 500 }); return realApi(method, path, body); };
      await render();
      if (!document.querySelector(".page-error")?.innerText.includes("server-said-this")) fail("ответ сервера об ошибке не на виду");
      api = async (method, path, body) => { const r = await realApi(method, path, body); return path === "/api/disk" ? { ...r, agents: [] } : r; };
      [...(error?.querySelectorAll("button") ?? [])].find((b) => b.textContent === T.retry)?.click();
      if (!await until(() => document.querySelector('[data-empty="agents"]'))) fail("нет пустого состояния «Места»");
      else if (!document.querySelector('[data-empty="agents"] a.btn')?.textContent.includes(T.newAgent)) fail("в пустом «Месте» нет кнопки «" + T.newAgent + "»");
      // Медленная страница: через 300 мс — «Загружаю…»; ушли на другую — её ответ ничего не затирает.
      // И «Пересчитать», досчитавший после ухода, — тоже.
      let release;
      const gate = new Promise((r) => { release = r; });
      api = async (method, path, body) => { if (path.startsWith("/api/disk")) await gate; return realApi(method, path, body); };
      location.hash = "#/projects";
      await until(() => document.querySelector(".project-card"));
      location.hash = "#/disk";
      if (!await until(() => document.querySelector(".page-loading"), 3000) || !document.querySelector(".page-loading").textContent.includes(T.loading)) fail("медленная страница — без «" + T.loading + "»");
      if (document.body.classList.contains("on-dash")) fail("«Загружаю…» — в виде обзора");
      location.hash = "#/privacy";
      await until(() => document.querySelector('[data-card="who"]'));
      release();
      await pause(800);
      if (!document.querySelector('[data-card="who"]') || document.querySelector('[data-card="folders"]')) fail("ответ ушедшей страницы затёр «Доступ»");
      api = realApi;
      location.hash = "#/disk";
      await until(() => document.querySelector('[data-act="disk-refresh"]'));
      let release2;
      const gate2 = new Promise((r) => { release2 = r; });
      api = async (method, path, body) => { if (path === "/api/disk/refresh") await gate2; return realApi(method, path, body); };
      document.querySelector('[data-act="disk-refresh"]').click();
      location.hash = "#/privacy";
      await until(() => document.querySelector('[data-card="who"]'));
      release2();
      await pause(800);
      if (document.querySelector('[data-card="folders"]')) fail("«Пересчитать» после ухода затёр «Доступ»");
      api = realApi;
      return;
    }
    if (name === "privacy") {
      if (!await until(() => document.querySelector('[data-card="who"]'))) { fail("«Доступ» не загрузился"); return; }
      noOverflow(); plain("доступ");
      // 2FA не включена — сказано и есть кнопка.
      const guard = document.querySelector('[data-card="guard"] [data-guard="off"]');
      if (!guard || !guard.querySelector('[data-act="enroll"]')) fail("нет состояния защиты кодом с кнопкой «" + T.enroll + "»");
      const rows = [...document.querySelectorAll(".who-list li")];
      if (rows.length !== 4) fail("в «Кто может писать» не все агенты: " + rows.length);
      for (const li of rows) {
        const link = li.querySelector("a.btn");
        if (!link || link.textContent !== T.change || link.getAttribute("href") !== "#/agent/" + li.dataset.agent + "?focus=access") fail("«" + T.change + "» не ведёт к доступу агента: " + (link && link.getAttribute("href")));
        if (!li.querySelector(".who-text").textContent.trim()) fail("пустая строка доступа");
        if (li.getBoundingClientRect().right > li.parentElement.getBoundingClientRect().right + 1) fail("строка доступа за краем");
      }
      if (rows[0] && !rows[0].querySelector(".who-name").title) fail("id агента — не в подсказке");
      if (!document.querySelectorAll('[data-card="projects"] details.tech, [data-card="panel"] details.tech').length) fail("техника не под «Подробнее»");
      await shots();
      const before = [...document.querySelectorAll(".who-list .who-text")].map((x) => x.textContent);
      if (before.some((x) => x !== T.onePerson)) fail("без своего id — не «" + T.onePerson + "»: " + before.join("|"));
      // Защита включена, в доступе только свой id владельца — «Включена» и «только вы», а не число.
      const guardSaved = state.guard;
      state.guard = { ...guardSaved, enrolled: true, ownerSet: true, ownerUserId: "42" };
      await render();
      if (!document.querySelector('[data-card="guard"] [data-guard="on"]')) fail("включённая защита не сказана словами");
      const who = [...document.querySelectorAll(".who-list .who-text")].map((x) => x.textContent);
      if (!who.length || who.some((x) => x !== T.onlyYou)) fail("свой id — не «" + T.onlyYou + "»: " + who.join("|"));
      state.guard = guardSaved;
      const saved = state.agents;
      state.agents = [];
      await render();
      if (!document.querySelector('[data-card="who"] [data-empty="agents"]') || !document.querySelector('[data-card="who"] a.btn.primary')) fail("нет пустого состояния «Кто может писать»");
      state.agents = saved;
      await render();
      return;
    }
    if (name === "new-agent") {
      // Шаг «Кто будет думать за агента?»: все четыре варианта всегда на месте и одного размера;
      // не включённое — неактивно, с причиной и кнопкой к своей карточке «Настроек», не выбирается.
      const engines = () => Object.fromEntries([...document.querySelectorAll(".choices [data-engine]")].map((c) => [c.dataset.engine, c]));
      if (!await until(() => engines().claude)) { fail("шаг движка не открылся"); return; }
      noOverflow(); plain("мастер", { codex: false });
      const check = (state) => {
        const e = engines();
        if (Object.keys(e).sort().join() !== "claude,codex,deepseek,local") fail(state + ": варианты " + Object.keys(e).join());
        const widths = new Set(Object.values(e).map((c) => Math.round(c.getBoundingClientRect().width)));
        if (widths.size !== 1) fail(state + ": варианты разной ширины " + [...widths].join());
        return e;
      };
      let e = check("выключены");
      for (const [engine, why, focus] of [["local", T.localOff, "local-models"], ["deepseek", T.deepseekOff, "deepseek"]]) {
        const c = e[engine];
        if (!c.classList.contains("off") || c.getAttribute("aria-disabled") !== "true") { fail(engine + ": не неактивен"); continue; }
        if (!c.innerText.includes(why)) fail(engine + ": нет причины «" + why + "»");
        const link = c.querySelector("a.btn");
        if (link?.textContent !== T.openSettings || link.getAttribute("href") !== "#/settings?focus=" + focus) fail(engine + ": кнопка в «Настройки»: " + (link && link.getAttribute("href")));
        c.click();
        c.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await pause(100);
        if (wizard.draft.engine === engine || engines()[engine].getAttribute("aria-checked") === "true") fail(engine + ": неактивный вариант выбрался");
      }
      for (const engine of ["claude", "codex"]) if (e[engine].classList.contains("off")) fail(engine + ": неактивен");
      await shots();
      // Выбранное раньше, а потом выключенное — снимается.
      wizard.draft.engine = "local";
      await render();
      if (wizard.draft.engine === "local") fail("выключенный движок остался выбранным");
      // Включены — те же четыре, все выбираются.
      const savedLocal = state.localModels, savedDs = state.deepseek;
      state.localModels = { ...savedLocal, enabled: true, models: [{ label: "Test 9B" }] };
      state.deepseek = { ...savedDs, enabled: true, label: "Flash" };
      await render();
      e = check("включены");
      if (Object.values(e).some((c) => c.classList.contains("off"))) fail("включённый вариант неактивен");
      e.local.click();
      await pause(100);
      if (wizard.draft.engine !== "local") fail("включённую модель компьютера не выбрать");
      if (T.shots) { console.log("__e2e_shot:pages-${lang}-${width}-new-agent-enabled"); await pause(1500); }
      state.localModels = savedLocal; state.deepseek = savedDs;
      wizard.draft.engine = "";
      // Кнопка ведёт к самой карточке «Настроек».
      location.hash = "#/settings?focus=local-models";
      if (!await until(() => document.getElementById("local-models"))) fail("нет карточки «Модели на этом компьютере» для перехода");
      return;
    }
    if (name === "settings") {
      if (!await until(() => document.querySelector('[data-card="notices"]') && document.querySelector('[data-ds="price-details"], .ds-card [role="alert"]'))) { fail("«Настройки» не загрузились"); return; }
      noOverflow(); plain("настройки", { codex: false });
      const lang = document.querySelector('[data-card="language"]');
      if (lang.querySelector('[data-act="language"]').textContent !== T.languageChange) fail("кнопка языка — не действием");
      if (!lang.innerText.includes(T.languageName)) fail("нынешний язык не назван");
      if (document.querySelector('[data-act="notices"]')?.textContent !== T.notices || document.querySelector('[data-act="notices"]').closest(".card") !== document.querySelector('[data-card="notices"]')) fail("«Лицензии» — не своей строкой с кнопкой");
      const service = document.querySelector('[data-card="service"]');
      if (!service || !service.querySelector(".muted")?.textContent.trim()) fail("не сказано, что такое фоновая служба");
      const price = document.querySelector('[data-ds="price-details"]');
      if (price && price.open) fail("цена DeepSeek раскрыта");
      if (shown(document.querySelector('[data-ds="price"]'))) fail("цена за токены на виду");
      if (!document.querySelector('[data-card="sleep"] [data-sleep]')) fail("состояние сна не сказано словом");
      await shots();
      // Служба не работает — сказано, что это значит, и есть кнопка запуска.
      const supSaved = fleet.supervisor;
      fleet.supervisor = { running: false };
      await render();
      const down = document.querySelector('[data-card="service"]');
      if (down?.querySelector("[data-service]")?.dataset.service !== "down" || down.querySelector('[data-act="start-service"]')?.textContent !== T.startService) fail("у остановленной службы нет «" + T.startService + "»");
      fleet.supervisor = supSaved;
      await render();
      return;
    }
  })()`;
}
for (const lang of ["ru", "en"]) for (const width of [1440, 1000, 760]) {
  test(`${lang}, ${width} px: «Проекты», «Место», «Доступ», «Настройки» — без путей, id и техники на виду, не шире окна, пустое и ошибка — с подсказкой и кнопкой`, { skip, timeout: 180_000 }, async () => {
    const pages = await inApp(PAGE_ROUTES, { lang, width, height: 900, afterRoute: pagesScenario(lang, width), shot: `pages-${lang}-${width}`, waitMs: 1500 });
    assert.deepEqual(problems(pages), [], "ошибки на странице");
  });
}
