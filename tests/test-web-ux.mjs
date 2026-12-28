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
// панели. Вбок страница не прокручивается.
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
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(home, "panel"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(home, "claude"), AGENT_CONSOLE_CODEX_CHANNELS: join(home, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(home, "secretary") };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: lang, consoles: "liver" }));
  await prepare(env);
  writeService(env);
  const service = setInterval(() => writeService(env), 5000);
  const secret = "ux-e2e-secret-0123456789abcdef";
  // codeChanged: на диске другая версия — плашка «Установлена новая версия».
  const server = await startServer({ env, port: 0, secret, startSupervisor: async () => {}, accounts: fakeAccounts(), codeChanged: () => true });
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
      if ([...document.querySelectorAll(".agent-row .nm")].some((c) => c.children.length > 1)) fail("рядом с именем агента — лишняя надпись (что не так — кнопкой в «Действиях»)");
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
