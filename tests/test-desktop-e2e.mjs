// Панель в настоящем окне программы Liver: каждая страница открывается без ошибок на
// странице — исключений, нарушений CSP, ошибок консоли.
//
// Зачем: модульные тесты не видят, что видит человек. Так прошли незамеченными prompt(),
// которого в Electron нет (код 2FA не вводился), и цвета консоли, заблокированные CSP.
// Нужен Electron из desktop/node_modules (npm ci в desktop); его нет — тест пропускается
// с пояснением, в CI на Windows он ставится.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { exited, removeTestDir } from "./helpers/cleanup.mjs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { currentVersion } from "../console-core/code-version.mjs";
import { translator } from "../console-core/i18n.mjs";
import { formatVersion } from "../console-core/version.mjs";
import { launchAuthorization } from "../web-panel/auth.mjs";
import { startServer } from "../web-panel/server.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = join(ROOT, "desktop", "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");
const DESKTOP = join(ROOT, "desktop");
const HARNESS = join(ROOT, "tests", "fixtures", "desktop-e2e.cjs");
// Все страницы панели (маршрутизация — render в web-panel/public/app.js).
export const ROUTES = ["/", "/projects", "/new-agent", "/privacy", "/disk", "/timers", "/schedule", "/settings"];

const skip = !existsSync(ELECTRON) ? "нет Electron (npm ci в desktop)"
  : process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? "нет экрана (Linux без DISPLAY)" : false;

/** Страница нарисована: render (web-panel/public/app.js) ставит routePath последним. */
const DRAWN = 'typeof routePath !== "undefined" && routePath === route.split("?")[0]';
/** На странице есть текст (регулярное выражение): данные пришли, а не только разметка. */
const shows = (pattern) => `${pattern}.test(document.body.innerText)`;
// Помощники сценария в странице. until — дождаться с ошибкой, soon — дождаться, а не дождались — молча: что
// именно не так, скажут проверки за ним. Сколько ждать, решает событие, а не догадка о скорости машины.
const PAGE = `
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const soon = async (check, ms = 20000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() >= end) return false; await pause(50); } return true; };
  const until = async (check, what) => { if (!await soon(check, 60000)) throw new Error("не дождались: " + what); };`;

/** Поднять панель на временных данных, пройти маршруты в окне Electron, вернуть отчёт. ready — чего ждать сверх отрисовки. */
async function inApp(routes, { terminals, settings, drawn = DRAWN, ready, prepare, afterRoute, capture, width, textMax, failOnce } = {}) {
  const home = mkdtempSync(join(tmpdir(), "ac-e2e-"));
  const env = cleanEnv(home);
  if (settings) { mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true }); writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify(settings)); }
  await prepare?.(env);
  const secret = "e2e-secret-0123456789abcdef";
  const server = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {}, ...(terminals ? { terminals } : {}) });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } });
    const { url } = await response.json();
    const jobFile = join(home, "job.json"), reportFile = join(home, "report.json");
    writeFileSync(jobFile, JSON.stringify({ url, routes, ready: ready ? `${drawn} && ${ready}` : drawn, waitMs: 500, afterRoute, capture, textMax, failOnce, width: width ?? (Number(process.env.LIVER_E2E_WIDTH) || undefined) }));
    await promisify(execFile)(ELECTRON, [HARNESS, jobFile, reportFile], { windowsHide: true, timeout: 150_000 });
    const { pages } = JSON.parse(readFileSync(reportFile, "utf8"));
    // Окно не дошло до страниц (desktop-e2e.cjs, «(load)») — его ошибка в тексте отказа.
    assert.deepEqual(pages.map((p) => p.route), routes, `открылись все страницы: ${pages.filter((p) => p.route === "(load)").map((p) => p.errors.join(" | ")).join("; ")}`);
    return pages;
  } finally {
    terminals?.close();
    await new Promise((resolve) => server.server.close(resolve));
    removeTestDir(home);
  }
}

const problems = (pages) => pages.filter((p) => p.errors.length).map((p) => `${p.route}: ${p.errors.join(" | ")}`);

test("каждая страница панели в окне Liver — без ошибок на странице", { skip, timeout: 180_000 }, async () => {
  // Первый запуск: до выбора языка окно показывает только его, страницы рисует переход по меню.
  const pages = await inApp(ROUTES, { drawn: `(${DRAWN} || (route === "/" && document.querySelector(".welcome .choice")))` });
  assert.deepEqual(problems(pages), [], "ошибки на страницах");
  for (const page of pages) assert.ok(page.text.trim().length > 0, `${page.route}: страница пустая`);
  // Заголовок окна — с версией сервера, как у других программ, на каждой странице.
  const title = `Liver ${formatVersion(currentVersion(ROOT))}`;
  for (const page of pages) assert.equal(page.title, title, `${page.route}: заголовок без версии`);
});

const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
/** Реестр на временных данных: проекты и агенты Claude [[id, проект, название]]. */
async function prepareAgents(env, agents, projects = [["home", "Дом"]]) {
  const { addProject, emptyConfig, saveConfig } = await import("../console-core/config.mjs");
  const { createClaudeAgent } = await import("../console-core/provision.mjs");
  const { configPath } = await import("../console-core/paths.mjs");
  const path = configPath(env);
  let config = emptyConfig();
  for (const [id, name] of projects) config = addProject(config, { id, name, workDir: join(env.AGENT_CONSOLE_HOME, "..", id) });
  saveConfig(config, path);
  for (const [id, project, purpose] of agents) createClaudeAgent({ id, project, purpose, token: TOKEN, allowedUsers: ["42"] }, { env, path });
}
/** Подменённые консоли: каждой — снимок screen(id). */
function fakeTerminals(items, screen = () => "") {
  const open = new Set();
  return {
    supported: true,
    list: async () => items,
    async stream(id, res) {
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
      res.write(`${JSON.stringify({ type: "info", title: id, cols: 100, rows: 20 })}\n`);
      res.write(`${JSON.stringify({ type: "snapshot", data: screen(id), cols: 100, rows: 20, title: id })}\n`);
      open.add(res);
      res.on("close", () => open.delete(res));
      return true;
    },
    async input() {}, async resize() {},
    close() { for (const res of open) res.end(); },
  };
}
// Ящик «Работа агента» свёрнут по умолчанию и консоль в нём — по кнопке: развернуть, «Консоль», дождаться
// её экрана (screen — регулярное выражение). На страницах без агента ящика нет.
const openConsole = (screen) => `(async () => {${PAGE}
  if (!/^#\\/(\\?agent=|agent\\/)/.test(location.hash)) return;
  const dock = document.querySelector(".term-dock");
  await until(() => !dock.hidden && /Работа агента: /.test(dock.innerText), "ящик агента");
  if (dock.classList.contains("collapsed")) dock.querySelector('[data-act="toggle"]').click();
  await until(() => dock.querySelector('[data-view="console"]'), "кнопка «Консоль»");
  dock.querySelector('[data-view="console"]').click();
  await until(() => ${screen}.test(dock.innerText), "экран консоли");
})()`;

test("консоль агента в окне: 24-битные цвета Claude Code показываются без нарушений CSP", { skip, timeout: 180_000 }, async () => {
  // Консоль подменена: снимок экрана с цветами так, как их рисует Claude Code.
  const esc = "\x1b";
  const screen = `${esc}[38;2;215;119;87m╭── ✻ Claude Code ──╮${esc}[0m\r\n${esc}[38;2;220;220;220m> привет${esc}[0m\r\n${esc}[48;2;40;40;40m${esc}[38;2;78;186;101m●${esc}[0m готово`;
  const terminals = fakeTerminals([{ id: "claude-demo", kind: "claude", agentId: "demo", title: "Демо" }], () => screen);
  const pages = await inApp(["/?agent=demo"], { terminals, prepare: (env) => prepareAgents(env, [["demo", "home", "Демо"]]), settings: { language: "ru", consoles: "liver" },
    afterRoute: openConsole("/Claude Code/") });
  assert.match(pages[0].dock, /Работа агента: Демо/, "ящик — у выбранного агента");
  assert.match(pages[0].dock, /Claude Code/, "экран консоли показан");
  assert.deepEqual(problems(pages), [], "ошибки на странице с консолью");
});

test("консоль агента в окне: отчёты фокуса и мыши не уходят агенту, клавиши уходят", { skip, timeout: 180_000 }, async () => {
  // Claude Code включает отчёты фокуса (1004) и мыши: уйди они агенту как ввод, панель
  // спросила бы на этот «ввод» код 2FA — окно с кодом всплыло бы само.
  const esc = "\x1b";
  const screen = `${esc}[?1004h${esc}[?1000h${esc}[?1006h${esc}[?25h> готов`;
  const inputs = [];
  const terminals = { ...fakeTerminals([{ id: "claude-demo", kind: "claude", agentId: "demo", title: "Демо" }], () => screen), async input(id, data) { inputs.push(data); } };
  const afterRoute = `(async () => {${PAGE}
    await ${openConsole("/готов/")};
    const area = document.querySelector(".term-dock .xterm-helper-textarea");
    const screen = document.querySelector(".term-dock .xterm-screen");
    for (let i = 0; i < 3; i++) { area.focus(); await pause(50); area.blur(); await pause(50); }
    const at = screen.getBoundingClientRect();
    for (const type of ["mousedown", "mousemove", "mouseup", "wheel"]) screen.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: at.left + 20, clientY: at.top + 10, buttons: 1 }));
    await pause(300);
    area.focus();
    area.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", keyCode: 65, bubbles: true }));
    area.dispatchEvent(new KeyboardEvent("keypress", { key: "a", code: "KeyA", charCode: 97, keyCode: 97, bubbles: true }));
    await until(() => performance.getEntriesByType("resource").some((e) => e.name.endsWith("/input")), "ввод ушёл панели");
  })()`;
  const pages = await inApp(["/?agent=demo"], { terminals, prepare: (env) => prepareAgents(env, [["demo", "home", "Демо"]]), settings: { language: "ru", consoles: "liver" }, afterRoute });
  assert.match(pages[0].dock, /готов/, "экран консоли показан");
  assert.deepEqual(problems(pages), []);
  assert.match(inputs.join(""), /^a+$/, "агенту — только клавиша; фокус и мышь — нет");
});

test("служба запускается: окно пишет «запускается», а не «никто не управляет»", { skip, timeout: 120_000 }, async () => {
  const { markSupervisorStarting } = await import("../console-core/agent-status.mjs");
  const pages = await inApp(["/"], { settings: { language: "ru" }, ready: shows("/Служба запускается/"), prepare: (env) => markSupervisorStarting(env), capture: process.env.LIVER_E2E_CAPTURE || undefined });
  assert.match(pages[0].text, /Служба запускается/);
  assert.doesNotMatch(pages[0].text, /никто не управляет|Запустить службу|Включить\n/);
});

/**
 * Профиль с данными в папке Liver прежней раскладки — страница «Место» предлагает разложить по
 * проектам. Подставные пути консоли снимаются: раскладка смотрит в профиль (USERPROFILE, HOME
 * и XDG_CONFIG_HOME — временные, до живых данных не дойдёт). state(env) — снимок службы, ход
 * или итог переезда.
 */
const layoutProfile = (state) => async (env) => {
  const home = dirname(env.AGENT_CONSOLE_HOME);
  for (const name of Object.keys(env)) if (/^AGENT_CONSOLE_/.test(name)) delete env[name];
  Object.assign(env, { USERPROFILE: home, HOME: home, XDG_CONFIG_HOME: join(home, ".config") });
  const { saveConfig } = await import("../console-core/config.mjs");
  const { configPath, consoleHome } = await import("../console-core/paths.mjs");
  const data = join(home, "Desktop", "Liver", "data");
  mkdirSync(join(data, "panel", "runtime"), { recursive: true });
  mkdirSync(join(data, "agents", "claude", "dev"), { recursive: true });
  writeFileSync(join(data, "liver-data.json"), JSON.stringify({ version: 1 }));
  writeFileSync(join(consoleHome(env), "settings.json"), JSON.stringify({ language: "ru" }));
  saveConfig({ version: 1, projects: [{ id: "home", name: "Дом", workDir: join(home, "work") }], agents: [{ id: "dev", engine: "claude", project: "home", purpose: "Разработчик" }] }, configPath(env));
  await state(env, data);
};
const fleetSnapshot = (env, agents) => writeFileSync(join(env.USERPROFILE, "Desktop", "Liver", "data", "panel", "runtime", "status.json"),
  JSON.stringify({ version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt: new Date().toISOString() }, writtenAt: new Date().toISOString(), agents }));

test("«Разложить по проектам»: занятые и выбор до начала, причина неудачи простыми словами, ход во время — в окне Liver", { skip, timeout: 240_000 }, async () => {
  const before = await inApp(["/disk"], { textMax: 4000, ready: `(route === "/" || ${shows("/Сейчас заняты/")})`, prepare: layoutProfile((env, data) => {
    fleetSnapshot(env, [{ key: "claude:dev", kind: "claude", name: "dev", state: "working", pid: process.pid }, { key: "claude:quiet", kind: "claude", name: "quiet", state: "idle", pid: process.pid }]);
    writeFileSync(join(data, "panel", "projects-move.json"), JSON.stringify({ at: new Date().toISOString(), ok: false, code: "quit-no-answer", params: { seconds: 120, names: "Разработчик" }, error: "служба не выполнила quit agents: нет ответа" }));
  }) });
  assert.deepEqual(problems(before), [], "ошибки на странице");
  const text = before[0].text;
  assert.match(text, /Сейчас заняты \(1\):\s+Разработчик/, "по назначению из реестра, а не по id");
  assert.match(text, /Подождать, пока закончат \(до 15 мин\)/);
  assert.match(text, /Остановить сейчас/);
  assert.match(text, /их текущая работа оборвётся на полуслове/);
  assert.match(text, /служба не ответила, когда её попросили остановить агентов \(ждали 120 с\)\. Не остановились: Разработчик\. Папки не тронуты, агенты снова запущены/);
  assert.doesNotMatch(text, /quit agents|нет ответа/, "не текст журнала");

  const during = await inApp(["/disk"], { textMax: 4000, ready: `(route === "/" || ${shows("/Раскладываю/")})`, prepare: layoutProfile(async (env) => {
    const { writeMoveProgress } = await import("../console-core/move-progress.mjs");
    fleetSnapshot(env, [{ key: "claude:dev", kind: "claude", name: "dev", state: "working", pid: process.pid }]);
    writeMoveProgress(env, { step: "stopping", done: 5, total: 7, waiting: "Разработчик" });
  }) });
  assert.deepEqual(problems(during), [], "ошибки на странице");
  assert.match(during[0].text, /Раскладываю…\s+останавливаю агентов: 5 из 7 — ждём Разработчик…/);
  assert.doesNotMatch(during[0].text, /Остановить сейчас/, "посреди переезда выбора нет");
});

test("обзор, «Настройки» и страница агента с консолями — в окне без ошибок; ящик — по имени агента, пустая консоль — с пояснением", { skip, timeout: 180_000 }, async () => {
  const terminals = fakeTerminals([
    { id: "claude-home-bot", kind: "claude", agentId: "home-bot", title: "Помощник — Claude Opus" },
    { id: "claude-home-artist", kind: "claude", agentId: "home-artist", title: "Художник — Claude Opus" },
  ]);
  const prepare = (env) => prepareAgents(env, [["home-bot", "home", "Помощник"], ["home-artist", "home", "Художник"]]);
  const pages = await inApp(["/?agent=home-bot", "/settings", "/agent/home-artist"], { terminals, prepare, settings: { language: "ru", consoles: "liver" },
    afterRoute: openConsole("/пока ничего не вывел/"), capture: process.env.LIVER_E2E_SHOTS || undefined });
  assert.deepEqual(problems(pages), [], "ошибки на страницах");
  assert.match(pages[0].dock, /Работа агента: Помощник/);
  assert.doesNotMatch(pages[0].dock, /Claude Opus/, "в ящике — имя агента, без движка и модели");
  assert.match(pages[0].dock, /пока ничего не вывел/, "пустая консоль — не белое поле");
  assert.match(pages[1].text, /Настройки[\s\S]*Язык/);
  if (process.platform === "win32") assert.match(pages[1].text, /Где открывать агентов/);
  assert.equal(pages[1].dock, "", "на других страницах ящика нет");
  assert.match(pages[2].text, /Художник/);
  assert.match(pages[2].dock, /Работа агента: Художник/, "на странице агента ящик — его");
});

// Список агентов и ящик под ним пришли: по ним сценарии меряют и щёлкают.
const LIST_READY = '(document.querySelector(".agent-row") && !(document.querySelector(".term-dock")?.hidden ?? true))';

// Окно владельца ~1070 px и окно на половину экрана.
for (const width of [1070, 760]) test(`узкое окно ${width} px: список агентов без прокрутки вбок, ящик свёрнут и не укорачивает меню, меню сворачивается кнопкой`, { skip, timeout: 180_000 }, async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `home-agent-${i}`);
  const terminals = fakeTerminals(ids.map((id) => ({ id: `claude-${id}`, kind: "claude", agentId: id, title: `Агент с длинным именем ${id} — Claude Opus` })));
  const prepare = (env) => prepareAgents(env, ids.map((id) => [id, "home", `Агент с длинным именем ${id}`]));
  const afterRoute = `(async () => {
    const sc = document.querySelector(".tbl-scroll");
    if (sc && sc.scrollWidth > sc.clientWidth + 1) window.__e2e.push("список шире окна: " + sc.scrollWidth + " > " + sc.clientWidth);
    const page = document.documentElement;
    if (page.scrollWidth > page.clientWidth + 1) window.__e2e.push("страница шире окна: " + page.scrollWidth + " > " + page.clientWidth);
    const dock = document.querySelector(".term-dock");
    if (!dock || dock.hidden || !dock.classList.contains("collapsed")) window.__e2e.push("ящик не свёрнут по умолчанию");
    else if (Math.round(dock.getBoundingClientRect().height) !== 40) window.__e2e.push("свёрнутый ящик: " + dock.getBoundingClientRect().height + " px");
    const side = document.getElementById("side").getBoundingClientRect();
    if (Math.round(side.bottom) !== window.innerHeight) window.__e2e.push("меню кончается на " + side.bottom + " из " + window.innerHeight);
    if (dock && dock.getBoundingClientRect().left < side.right - 1) window.__e2e.push("ящик заходит под меню");
    // Меню: подписи видны при любой ширине окна, свернуть до значков — кнопкой.
    const label = document.querySelector(".side nav a span");
    if (!label || !label.offsetWidth) window.__e2e.push("подписи меню скрыты без просьбы");
    const btn = document.getElementById("side-collapse");
    btn.click();
    if (!document.body.classList.contains("side-mini") || label.offsetWidth) window.__e2e.push("меню не свернулось кнопкой");
    if (btn.getAttribute("title") !== "Развернуть меню") window.__e2e.push("подсказка кнопки: " + btn.getAttribute("title"));
    btn.click();
    if (document.body.classList.contains("side-mini")) window.__e2e.push("меню не развернулось");
  })()`;
  const pages = await inApp(["/"], { terminals, prepare, settings: { language: "ru", consoles: "liver" }, ready: LIST_READY, width, afterRoute,
    capture: process.env.LIVER_E2E_NARROW ? process.env.LIVER_E2E_NARROW.replace(/(\.png)?$/, `-${width}$1`) : undefined });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});

test("выбор агента: щелчок по строке — черта, адрес, карточка и развёрнутый ящик; Esc — сначала карточка, потом выбор; «Журнал» — карточка и ящик; «назад» снимает выбор", { skip, timeout: 180_000 }, async () => {
  const agents = [["home-a", "home", "Повар"], ["work-a", "work", "Бухгалтер"]];
  const terminals = fakeTerminals(agents.map(([id, , name]) => ({ id: `claude-${id}`, kind: "claude", agentId: id, title: name })));
  const prepare = (env) => prepareAgents(env, agents, [["home", "Дом"], ["work", "Работа"]]);
  const afterRoute = `(async () => {${PAGE}
    const fail = (what) => window.__e2e.push(what);
    const row = () => document.querySelector('.agent-row[data-id="work-a"]');
    const dock = document.querySelector(".term-dock");
    const card = document.getElementById("agent-card");
    const chosen = () => row()?.classList.contains("selected") && /Работа агента: Бухгалтер/.test(dock.innerText);
    row().click();
    await soon(() => chosen() && !card.hidden && card.querySelectorAll('[role="tablist"] [role="tab"]').length === 4 && card.contains(document.activeElement));
    if (!/[?&]agent=work-a/.test(location.hash)) fail("адрес без выбора: " + location.hash);
    if (!row().classList.contains("selected")) fail("строка не отмечена");
    if (document.querySelectorAll(".agent-row.selected").length !== 1) fail("отмечено не одно");
    if (!/Работа агента: Бухгалтер/.test(dock.innerText)) fail("ящик: " + dock.innerText.slice(0, 80));
    if (dock.classList.contains("collapsed")) fail("ящик не развернулся");
    if (dock.querySelector('[role="tab"], [role="tablist"]')) fail("у ящика вкладки");
    if (card.hidden || !/Бухгалтер/.test(card.querySelector("h2")?.textContent ?? "")) fail("карточка не открылась");
    if (!document.body.classList.contains("sp-open")) fail("таблица не знает о карточке");
    if (card.querySelectorAll('[role="tablist"] [role="tab"]').length !== 4) fail("вкладок карточки не четыре (Обзор, Переписка, Таймеры, История)");
    if (!card.contains(document.activeElement)) fail("фокус не в карточке");
    if (card.getBoundingClientRect().bottom > dock.getBoundingClientRect().top + 1) fail("карточка заходит на строку ящика");
    const esc = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    esc();
    await soon(() => card.hidden && document.activeElement === row());
    if (!card.hidden) fail("первый Esc не закрыл карточку");
    if (!/[?&]agent=work-a/.test(location.hash) || !row().classList.contains("selected")) fail("первый Esc снял выбор: " + location.hash);
    if (!/Работа агента: Бухгалтер/.test(dock.innerText)) fail("ящик после первого Esc: " + dock.innerText.slice(0, 80));
    if (document.activeElement !== row()) fail("фокус не вернулся на строку");
    esc();
    await soon(() => location.hash === "#/" && !document.querySelector(".agent-row.selected") && /выберите агента/.test(dock.innerText));
    if (location.hash !== "#/" || document.querySelector(".agent-row.selected")) fail("второй Esc не снял выбор: " + location.hash);
    if (!/выберите агента/.test(dock.innerText)) fail("ящик после Esc: " + dock.innerText.slice(0, 80));
    row().querySelector('button[aria-label="Журнал"]').click();
    await soon(() => chosen() && !card.hidden && !dock.classList.contains("collapsed") && dock.querySelector('[data-view="activity"][aria-pressed="true"]'));
    if (!/[?&]agent=work-a/.test(location.hash) || card.hidden) fail("«Журнал»: карточка не открылась");
    if (dock.classList.contains("collapsed") || !dock.querySelector('[data-view="activity"][aria-pressed="true"]')) fail("«Журнал»: ящик не развернулся на «Что происходит»");
    if (document.querySelector("dialog[open]")) fail("«Журнал» открыл прежнее окно");
    dock.querySelector('[data-act="toggle"]').click();
    await soon(() => dock.classList.contains("collapsed"));
    row().click();
    await soon(() => !dock.classList.contains("collapsed"));
    if (dock.classList.contains("collapsed") || card.hidden || !chosen()) fail("щелчок по выбранному агенту не вернул свёрнутый ящик");
    document.querySelector('.agent-row[data-id="home-a"]').click();
    await soon(() => /agent=home-a/.test(location.hash) && document.querySelector('.agent-row[data-id="home-a"]')?.classList.contains("selected"));
    if (!/agent=home-a/.test(location.hash)) fail("второй выбор: " + location.hash);
    history.back();
    await soon(() => !/agent=/.test(location.hash) && !document.querySelector(".agent-row.selected"));
    if (document.querySelector(".agent-row.selected") || /agent=/.test(location.hash)) fail("«назад» не снял выбор: " + location.hash);
  })()`;
  const pages = await inApp(["/"], { terminals, prepare, settings: { language: "ru", consoles: "liver" }, ready: LIST_READY, afterRoute,
    capture: process.env.LIVER_E2E_SELECT || undefined });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});

test("страница ошибки: «Попробовать снова» доходит до программы переходом", { skip, timeout: 60_000 }, async () => {
  const { RETRY_URL, errorPage } = await import("../desktop/tray-menu.mjs");
  const dir = mkdtempSync(join(tmpdir(), "ac-e2e-err-"));
  try {
    const jobFile = join(dir, "job.json"), reportFile = join(dir, "report.json");
    writeFileSync(jobFile, JSON.stringify({ errorPage: errorPage("порт занят", translator("ru")) }));
    await promisify(execFile)(ELECTRON, [HARNESS, jobFile, reportFile], { windowsHide: true, timeout: 50_000 });
    const report = JSON.parse(readFileSync(reportFile, "utf8"));
    assert.match(report.text, /Панель не открылась[\s\S]*порт занят[\s\S]*Попробовать снова/);
    assert.deepEqual(report.navigations, [RETRY_URL]);
  } finally { removeTestDir(dir); }
});

// Опросы страницы заводятся после первых данных: сорвался один их запрос — без повтора окно осталось бы
// с ошибкой навсегда и не спросило бы сервер ни о чём, даже о входе заново.
for (const failOnce of ["/api/i18n", "/api/state"]) test(`первый запрос страницы сорвался (${failOnce}) — она повторяет его сама и открывается`, { skip, timeout: 180_000 }, async () => {
  const [page] = await inApp(["/"], { settings: { language: "ru", consoles: "liver" }, failOnce });
  assert.equal(page.cut, true, "запрос и правда сорван");
  assert.deepEqual(page.errors.filter((e) => !/ERR_BLOCKED_BY_CLIENT/.test(e)), [], "других ошибок нет");
  assert.doesNotMatch(page.text, /Failed to fetch/, "ошибка ушла вместе с причиной");
});

// Браузер незагруженный скрипт молча пропускает: панель стояла бы наполовину мёртвой.
for (const failOnce of ["/dash-agent.js", "/app-api.js", "/polls.js", "/style.css", "/page-load.js"]) test(`страница не получила свой файл (${failOnce}) — перечитывается сама и открывается целиком`, { skip, timeout: 180_000 }, async () => {
  const [page] = await inApp(["/"], { settings: { language: "ru", consoles: "liver" }, failOnce });
  assert.ok(page.reread.some((file) => file.startsWith(failOnce)), JSON.stringify(page.reread));
  assert.deepEqual(page.errors, []);
  assert.ok(page.text.trim().length > 0);
});

test("файл страницы не прижился и за три перезагрузки: под шапкой — что случилось и «Обновить страницу»", { skip, timeout: 180_000 }, async () => {
  const afterRoute = `(async () => {${PAGE}
    const line = document.getElementById("page-lost");
    const before = line.offsetHeight;
    sessionStorage.setItem("liver_lost", JSON.stringify({ "/dash.js": 3 }));
    document.querySelector('script[src="dash.js"]').dispatchEvent(new Event("error"));
    await until(() => line.offsetHeight > 0, "строка видна");
    const link = line.querySelector("a");
    document.querySelector("main").replaceChildren(JSON.stringify({ before, text: line.innerText, href: link.pathname, width: link.offsetWidth }));
  })()`;
  const [page] = await inApp(["/privacy"], { settings: { language: "ru", consoles: "liver" }, afterRoute });
  assert.deepEqual(page.errors, ["/dash.js: not loaded after 3 reloads"]);
  const { before, text, href, width } = JSON.parse(page.text);
  assert.deepEqual([before, href, width > 0], [0, "/", true]);
  const t = translator("ru");
  assert.ok(text.includes(t("common.page_lost")) && text.includes(t("common.page_reload")) && !text.includes(translator("en")("common.page_lost")), text);
});

test("первые данные не приходят: человеку — понятная фраза, без словаря — на обоих языках; повтор её не перерисовывает", { skip, timeout: 180_000 }, async () => {
  const afterRoute = `(async () => {${PAGE}
    const main = document.querySelector("main"), real = window.api, seen = [];
    const failTwice = async (path) => {
      let calls = 0;
      main.replaceChildren();
      window.api = async (method, url, body) => { if (url === path && calls < 2) { calls++; throw new TypeError("Failed to fetch"); } return real(method, url, body); };
      const loaded = firstData(), alert = () => main.querySelector("[role=alert]");
      await until(alert, "ошибка на виду");
      const first = alert();
      await until(() => calls === 2, "вторая попытка");
      await pause(200);
      seen.push({ text: first.textContent, same: alert() === first, details: main.querySelector("details")?.textContent ?? "" });
      await loaded;
    };
    i18n = null;
    await failTwice("/api/i18n");
    await failTwice("/api/state");
    window.api = real;
    main.replaceChildren(JSON.stringify(seen));
  })()`;
  const pages = await inApp(["/privacy"], { settings: { language: "ru", consoles: "liver" }, afterRoute, textMax: 4000 });
  assert.deepEqual(problems(pages), []);
  const [bare, known] = JSON.parse(pages[0].text);
  const phrase = (lang) => translator(lang)("common.start_failed");
  assert.equal(bare.text, `${phrase("en")}${phrase("ru")}`, "словаря нет — оба языка");
  assert.equal(known.text, `${translator("ru")("common.page_failed")}${phrase("ru")}`, "словарь есть — язык панели");
  assert.match(known.details, /Failed to fetch/, "текст ошибки — под «Подробнее»");
  assert.deepEqual([bare.same, known.same], [true, true], "повтор с тем же текстом узел не меняет");
});

// Сама программа (desktop/main.mjs) на временных данных: свой профиль (LIVER_TEST_REPORT),
// окно не показывается (--hidden), о входах и загрузках она пишет строки JSON в отчёт.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, what, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await sleep(250); }
  assert.fail(`не дождались: ${typeof what === "function" ? what() : what}`);
}

/** Временные данные программы и её отчёт; панель — на порту port. open() — запустить программу, close() — убрать всё. */
function liverProgram(port) {
  const home = mkdtempSync(join(tmpdir(), "ac-e2e-app-"));
  const panelHome = join(home, "panel"), report = join(home, "report.jsonl"), secret = "e2e-app-secret-0123456789abcdef";
  // Профиль и данные — временные (tests/helpers/clean-machine.mjs): программа не видит папки Liver
  // и аккаунтов этого компьютера, как на машине CI.
  const env = { ...cleanEnv(home), LIVER_NODE: process.execPath, LIVER_TEST_REPORT: report };
  mkdirSync(join(panelHome, "runtime"), { recursive: true });
  // Служба «работает» (снимок свежий, pid — этот процесс): open.mjs не поднимает настоящую.
  const fakeService = () => writeFileSync(join(panelHome, "runtime", "status.json"), JSON.stringify({ version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt: new Date().toISOString() }, writtenAt: new Date().toISOString(), agents: [] }));
  fakeService();
  const serviceTimer = setInterval(fakeService, 5000);
  writeFileSync(join(panelHome, "web-panel.json"), JSON.stringify({ port, secret }));
  const events = () => (existsSync(report) ? readFileSync(report, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  let app = null;
  return {
    events,
    count: (event, url) => events().filter((e) => e.event === event && (!url || e.url === url)).length,
    // Отказ говорит, на чём остановилась программа: её события, мс от первого.
    trail: (what) => () => `${what}; события программы: ${events().map(({ at, event, ...rest }) => `${at - events()[0].at} ${event}${Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : ""}`).join(" | ") || "нет"}`,
    serve: () => startServer({ env, port, secret, ...cleanPanelOptions(), startSupervisor: async () => {} }),
    open() { app = spawn(ELECTRON, [DESKTOP, "--hidden"], { windowsHide: true, env, stdio: "ignore" }); },
    /** Ярлык «Liver» ещё раз: вторая копия не запускается, первая входит заново. */
    async openAgain() { const second = spawn(ELECTRON, [DESKTOP], { windowsHide: true, env, stdio: "ignore" }); await new Promise((r) => second.once("exit", r)); },
    async close() { clearInterval(serviceTimer); app?.kill(); if (app) await exited(app); removeTestDir(home); },
  };
}
const closeServer = async (server) => { server.server.closeAllConnections(); await new Promise((r) => server.server.close(r)); };
/** Занять свободный порт. */
async function portHolder() {
  const holder = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}"); });
  await new Promise((r) => holder.listen(0, "127.0.0.1", r));
  return holder;
}

test("страница без своего кода и без сессии: программа входит заново по просьбе page-load.js", { skip, timeout: 240_000 }, async () => {
  const holder = await portHolder();
  const { port } = holder.address();
  await new Promise((r) => holder.close(r));
  const { events, count, trail, serve, open, close } = liverProgram(port);
  const panelUrl = `http://127.0.0.1:${port}/`;
  let server = null;
  try {
    server = await serve();
    // app-api.js не отдаётся, и просить о входе, кроме page-load.js, некому; потом сервер забывает и сессию.
    let lost = true, expired = false;
    const [handle] = server.server.listeners("request");
    server.server.removeListener("request", handle);
    server.server.on("request", (request, response) => {
      const { pathname } = new URL(request.url, panelUrl);
      if (pathname === "/login" && expired) lost = expired = false;
      if (lost && !expired && pathname === "/app-api.js") { response.writeHead(500); response.end(); return; }
      if (expired) delete request.headers.cookie;
      handle(request, response);
    });
    open();
    await waitFor(() => count("load", panelUrl) >= 1, trail("первый вход"));
    await sleep(11_000);   // раньше программа сочла бы просьбу отказом во входе (RELOGIN_MIN_MS)
    assert.equal(count("relogin"), 0, "пока сервер знает сессию, просить не о чем");
    expired = true;
    await waitFor(() => count("relogin") >= 1 && count("login") >= 2 && count("load", panelUrl) >= 2, trail("вход заново"));
    assert.deepEqual([count("error"), count("relogin"), lost], [0, 1, false], trail("без ошибок, одной просьбой")());
  } finally {
    await close();
    if (server) await closeServer(server);
  }
});

test("программа Liver входит заново сама: после ошибки — вторым запуском, после перезапуска сервера — по ответу 401", { skip, timeout: 240_000 }, async () => {
  // Порт сначала занят чужим: панель «не открылась» — программа показывает страницу ошибки.
  const foreign = await portHolder();
  const { port } = foreign.address();
  const { events, count, trail, serve, open, openAgain, close } = liverProgram(port);
  const panelUrl = `http://127.0.0.1:${port}/`;
  let server = null;
  try {
    open();
    await waitFor(() => count("load", "data:") >= 1, trail("страница ошибки"));
    assert.match(events().find((e) => e.event === "error").message, new RegExp(`${port}`), "в ошибке — порт и что не так");
    await new Promise((r) => foreign.close(r));
    server = await serve();
    await openAgain();
    await waitFor(() => count("login") >= 1 && count("load", panelUrl) >= 1, trail("вход после второго запуска"));
    // Сервер перезапущен (обновление, сбой): прежней сессии он не знает, страница получает 401.
    await sleep(11_000);   // раньше программа сочла бы это отказом во входе (RELOGIN_MIN_MS)
    await closeServer(server);
    server = await serve();
    await waitFor(() => count("relogin") >= 1 && count("login") >= 2 && count("load", panelUrl) >= 2, trail("вход заново после 401"));
    assert.equal(count("error"), 1, "после первой ошибки — без ошибок");
    // Заголовок окна самой программы — с версией и на странице ошибки, и на панели.
    const titles = events().filter((e) => e.event === "title").map((e) => e.title);
    assert.ok(titles.length >= 2 && titles.every((x) => x === `Liver ${formatVersion(currentVersion(ROOT))}`), `заголовки окна: ${titles.join(" | ")}`);
  } finally {
    await close();
    if (server) await closeServer(server);
    if (foreign.listening) await new Promise((r) => foreign.close(r));
  }
});
