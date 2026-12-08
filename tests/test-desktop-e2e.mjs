// Панель в настоящем окне программы Liver: каждая страница открывается без ошибок на
// странице — исключений, нарушений CSP, ошибок консоли.
//
// Зачем: модульные тесты не видят, что видит человек. Так прошли незамеченными prompt(),
// которого в Electron нет (код 2FA не вводился), и цвета консоли, заблокированные CSP.
// Нужен Electron из desktop/node_modules (npm ci в desktop); его нет — тест пропускается
// с пояснением, в CI на Windows он ставится.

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

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = join(ROOT, "desktop", "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");
const HARNESS = join(ROOT, "tests", "fixtures", "desktop-e2e.cjs");
// Все страницы панели (web-panel/public/app.js, render).
export const ROUTES = ["/", "/projects", "/new-agent", "/privacy", "/disk", "/timers", "/schedule", "/settings"];

const skip = !existsSync(ELECTRON) ? "нет Electron (npm ci в desktop)"
  : process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? "нет экрана (Linux без DISPLAY)" : false;

/** Поднять панель на временных данных, пройти маршруты в окне Electron, вернуть отчёт. */
async function inApp(routes, { terminals, settings, waitMs = 1500, prepare, afterRoute, capture, width } = {}) {
  const home = mkdtempSync(join(tmpdir(), "ac-e2e-"));
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(home, "panel"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(home, "claude"), AGENT_CONSOLE_CODEX_CHANNELS: join(home, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(home, "secretary") };
  if (settings) { mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true }); writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify(settings)); }
  prepare?.(env);
  const secret = "e2e-secret-0123456789abcdef";
  const server = await startServer({ env, port: 0, secret, startSupervisor: async () => {}, ...(terminals ? { terminals } : {}) });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } });
    const { url } = await response.json();
    const jobFile = join(home, "job.json"), reportFile = join(home, "report.json");
    writeFileSync(jobFile, JSON.stringify({ url, routes, waitMs, afterRoute, capture, width: width ?? (Number(process.env.LIVER_E2E_WIDTH) || undefined) }));
    await promisify(execFile)(ELECTRON, [HARNESS, jobFile, reportFile], { timeout: 150_000 });
    const { pages } = JSON.parse(readFileSync(reportFile, "utf8"));
    assert.deepEqual(pages.map((p) => p.route), routes, "открылись все страницы");
    return pages;
  } finally {
    terminals?.close();
    await new Promise((resolve) => server.server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  }
}

const problems = (pages) => pages.filter((p) => p.errors.length).map((p) => `${p.route}: ${p.errors.join(" | ")}`);

test("каждая страница панели в окне Liver — без ошибок на странице", { skip, timeout: 180_000 }, async () => {
  const pages = await inApp(ROUTES);
  assert.deepEqual(problems(pages), [], "ошибки на страницах");
  for (const page of pages) assert.ok(page.text.trim().length > 0, `${page.route}: страница пустая`);
});

test("консоль агента в окне: 24-битные цвета Claude Code показываются без нарушений CSP", { skip, timeout: 180_000 }, async () => {
  // Консоль подменена: снимок экрана с цветами так, как их рисует Claude Code.
  const esc = "\x1b";
  const screen = `${esc}[38;2;215;119;87m╭── ✻ Claude Code ──╮${esc}[0m\r\n${esc}[38;2;220;220;220m> привет${esc}[0m\r\n${esc}[48;2;40;40;40m${esc}[38;2;78;186;101m●${esc}[0m готово`;
  const open = new Set();
  const terminals = {
    supported: true,
    list: async () => [{ id: "claude-demo", kind: "claude", agentId: "demo", title: "Демо" }],
    async stream(id, res) {
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
      res.write(`${JSON.stringify({ type: "info", title: "Демо", cols: 100, rows: 20 })}\n`);
      res.write(`${JSON.stringify({ type: "snapshot", data: screen, cols: 100, rows: 20, title: "Демо" })}\n`);
      open.add(res);
      res.on("close", () => open.delete(res));
      return true;
    },
    async input() {}, async resize() {},
    close() { for (const res of open) res.end(); },
  };
  // Опрос консолей — раз в 4 с: ждём, пока полоса откроется и покажет снимок.
  const pages = await inApp(["/"], { terminals, settings: { language: "ru", consoles: "liver" }, waitMs: 6000 });
  assert.match(pages[0].dock, /Демо/, "вкладка консоли видна");
  assert.match(pages[0].dock, /Claude Code/, "экран консоли показан");
  assert.deepEqual(problems(pages), [], "ошибки на странице с консолью");
});

test("консоль агента в окне: отчёты фокуса и мыши не уходят агенту, клавиши уходят", { skip, timeout: 180_000 }, async () => {
  // Claude Code включает отчёты фокуса (1004) и мыши: окно слало их агенту как ввод, а панель
  // на этот «ввод» спрашивала код 2FA — окно с кодом всплывало само (04.12.2026).
  const esc = "\x1b";
  const screen = `${esc}[?1004h${esc}[?1000h${esc}[?1006h${esc}[?25h> готов`;
  const open = new Set();
  const inputs = [];
  const terminals = {
    supported: true,
    list: async () => [{ id: "claude-demo", kind: "claude", agentId: "demo", title: "Демо" }],
    async stream(id, res) {
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
      res.write(`${JSON.stringify({ type: "snapshot", data: screen, cols: 100, rows: 20, title: "Демо" })}\n`);
      open.add(res);
      res.on("close", () => open.delete(res));
      return true;
    },
    async input(id, data) { inputs.push(data); }, async resize() {},
    close() { for (const res of open) res.end(); },
  };
  const afterRoute = `(async () => {
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const area = document.querySelector(".term-dock .xterm-helper-textarea");
    const screen = document.querySelector(".term-dock .xterm-screen");
    for (let i = 0; i < 3; i++) { area.focus(); await pause(50); area.blur(); await pause(50); }
    const at = screen.getBoundingClientRect();
    for (const type of ["mousedown", "mousemove", "mouseup", "wheel"]) screen.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: at.left + 20, clientY: at.top + 10, buttons: 1 }));
    await pause(300);
    area.focus();
    area.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", keyCode: 65, bubbles: true }));
    area.dispatchEvent(new KeyboardEvent("keypress", { key: "a", code: "KeyA", charCode: 97, keyCode: 97, bubbles: true }));
    await pause(800);
    return document.querySelectorAll(".code-dialog").length;
  })()`;
  const pages = await inApp(["/"], { terminals, settings: { language: "ru", consoles: "liver" }, waitMs: 6000, afterRoute });
  assert.match(pages[0].dock, /готов/, "экран консоли показан");
  assert.deepEqual(problems(pages), []);
  assert.match(inputs.join(""), /^a+$/, "агенту — только клавиша; фокус и мышь — нет");
});

test("служба запускается: окно пишет «запускается», а не «никто не управляет»", { skip, timeout: 120_000 }, async () => {
  const { markSupervisorStarting } = await import("../console-core/agent-status.mjs");
  const pages = await inApp(["/"], { settings: { language: "ru" }, prepare: (env) => markSupervisorStarting(env), capture: process.env.LIVER_E2E_CAPTURE || undefined });
  assert.match(pages[0].text, /Служба запускается/);
  assert.doesNotMatch(pages[0].text, /никто не управляет|Запустить службу|Включить\n/);
});

test("обзор, «Настройки» и страница агента с консолями — в окне без ошибок; вкладки — по имени агента, пустая консоль — с пояснением", { skip, timeout: 180_000 }, async () => {
  const { addProject, emptyConfig, saveConfig } = await import("../console-core/config.mjs");
  const { createClaudeAgent } = await import("../console-core/provision.mjs");
  const { configPath } = await import("../console-core/paths.mjs");
  const token = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const prepare = (env) => {
    const path = configPath(env);
    saveConfig(addProject(emptyConfig(), { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "work") }), path);
    for (const [id, purpose] of [["home-bot", "Помощник"], ["home-artist", "Художник"]]) createClaudeAgent({ id, project: "home", purpose, token, allowedUsers: ["42"] }, { env, path });
  };
  const open = new Set();
  const terminals = {
    supported: true,
    list: async () => [
      { id: "claude-home-bot", kind: "claude", agentId: "home-bot", title: "Помощник — Claude Opus" },
      { id: "claude-home-artist", kind: "claude", agentId: "home-artist", title: "Художник — Claude Opus" },
    ],
    async stream(id, res) {
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
      res.write(`${JSON.stringify({ type: "snapshot", data: "", cols: 100, rows: 20, title: id })}\n`);
      open.add(res);
      res.on("close", () => open.delete(res));
      return true;
    },
    async input() {}, async resize() {},
    close() { for (const res of open) res.end(); },
  };
  const pages = await inApp(["/", "/settings", "/agent/home-bot"], { terminals, prepare, settings: { language: "ru", consoles: "liver" }, waitMs: 5000,
    capture: process.env.LIVER_E2E_SHOTS || undefined });
  assert.deepEqual(problems(pages), [], "ошибки на страницах");
  assert.match(pages[0].dock, /Помощник/);
  assert.doesNotMatch(pages[0].dock, /Claude Opus/, "во вкладке — имя агента, без движка и модели");
  assert.match(pages[0].dock, /пока ничего не вывел/, "пустая консоль — не белое поле");
  assert.match(pages[1].text, /Настройки[\s\S]*Язык/);
  if (process.platform === "win32") assert.match(pages[1].text, /Где открывать агентов/);
  assert.match(pages[2].text, /Помощник/);
});

test("узкое окно: список агентов без прокрутки вбок, прокрутка вкладок консолей не сбрасывается, меню сворачивается кнопкой", { skip, timeout: 180_000 }, async () => {
  const { addProject, emptyConfig, saveConfig } = await import("../console-core/config.mjs");
  const { createClaudeAgent } = await import("../console-core/provision.mjs");
  const { configPath } = await import("../console-core/paths.mjs");
  const token = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const ids = Array.from({ length: 10 }, (_, i) => `home-agent-${i}`);
  const prepare = (env) => {
    const path = configPath(env);
    saveConfig(addProject(emptyConfig(), { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "work") }), path);
    for (const id of ids) createClaudeAgent({ id, project: "home", purpose: `Агент с длинным именем ${id}`, token, allowedUsers: ["42"] }, { env, path });
  };
  const open = new Set();
  const terminals = {
    supported: true,
    list: async () => ids.map((id) => ({ id: `claude-${id}`, kind: "claude", agentId: id, title: `Агент с длинным именем ${id} — Claude Opus` })),
    async stream(id, res) {
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
      res.write(`${JSON.stringify({ type: "snapshot", data: "", cols: 100, rows: 20, title: id })}\n`);
      open.add(res);
      res.on("close", () => open.delete(res));
      return true;
    },
    async input() {}, async resize() {},
    close() { for (const res of open) res.end(); },
  };
  // Окно владельца ~1070 px: раньше список уходил в рамку с ползунком, а полоса вкладок
  // каждую секунду прыгала к выбранной вкладке.
  const afterRoute = `(async () => {
    const sc = document.querySelector(".tbl-scroll");
    if (sc && sc.scrollWidth > sc.clientWidth + 1) window.__e2e.push("список шире окна: " + sc.scrollWidth + " > " + sc.clientWidth);
    const tabs = document.querySelector(".term-tabs");
    if (!tabs || tabs.scrollWidth <= tabs.clientWidth) { window.__e2e.push("вкладок мало для проверки прокрутки"); return; }
    tabs.scrollLeft = tabs.scrollWidth;
    const want = tabs.scrollLeft;
    await new Promise((r) => setTimeout(r, 3000));
    if (tabs.scrollLeft !== want) window.__e2e.push("прокрутка вкладок сбросилась: " + tabs.scrollLeft + " вместо " + want);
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
  const pages = await inApp(["/"], { terminals, prepare, settings: { language: "ru", consoles: "liver" }, waitMs: 4000, width: 1070, afterRoute,
    capture: process.env.LIVER_E2E_NARROW || undefined });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});

test("консоли агентов двух проектов — двумя группами с названием проекта", { skip, timeout: 180_000 }, async () => {
  const { addProject, emptyConfig, saveConfig } = await import("../console-core/config.mjs");
  const { createClaudeAgent } = await import("../console-core/provision.mjs");
  const { configPath } = await import("../console-core/paths.mjs");
  const token = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const agents = [["home-a", "home", "Повар"], ["work-a", "work", "Бухгалтер"], ["home-b", "home", "Садовник"]];
  const prepare = (env) => {
    const path = configPath(env);
    let config = addProject(emptyConfig(), { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "home") });
    config = addProject(config, { id: "work", name: "Работа", workDir: join(env.AGENT_CONSOLE_HOME, "..", "work") });
    saveConfig(config, path);
    for (const [id, project, purpose] of agents) createClaudeAgent({ id, project, purpose, token, allowedUsers: ["42"] }, { env, path });
  };
  const open = new Set();
  const terminals = {
    supported: true,
    list: async () => agents.map(([id, , name]) => ({ id: `claude-${id}`, kind: "claude", agentId: id, title: `${name} — Claude` })),
    async stream(id, res) {
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
      res.write(`${JSON.stringify({ type: "snapshot", data: "", cols: 100, rows: 20, title: id })}\n`);
      open.add(res);
      res.on("close", () => open.delete(res));
      return true;
    },
    async input() {}, async resize() {},
    close() { for (const res of open) res.end(); },
  };
  const afterRoute = `(() => {
    const strip = [...document.querySelectorAll(".term-tabs > *")].map((el) => (el.classList.contains("term-group") ? "#" : "") + el.textContent);
    const want = "#Дом|Повар|Садовник|#Работа|Бухгалтер";
    if (strip.join("|") !== want) window.__e2e.push("полоса: " + strip.join("|") + " вместо " + want);
  })()`;
  const pages = await inApp(["/"], { terminals, prepare, settings: { language: "ru", consoles: "liver" }, waitMs: 4000, afterRoute,
    capture: process.env.LIVER_E2E_GROUPS || undefined });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});

test("страница ошибки: «Попробовать снова» доходит до программы переходом", { skip, timeout: 60_000 }, async () => {
  const { RETRY_URL, errorPage } = await import("../desktop/tray-menu.mjs");
  const { translator } = await import("../console-core/i18n.mjs");
  const dir = mkdtempSync(join(tmpdir(), "ac-e2e-err-"));
  try {
    const jobFile = join(dir, "job.json"), reportFile = join(dir, "report.json");
    writeFileSync(jobFile, JSON.stringify({ errorPage: errorPage("порт занят", translator("ru")) }));
    await promisify(execFile)(ELECTRON, [HARNESS, jobFile, reportFile], { timeout: 50_000 });
    const report = JSON.parse(readFileSync(reportFile, "utf8"));
    assert.match(report.text, /Панель не открылась[\s\S]*порт занят[\s\S]*Попробовать снова/);
    assert.deepEqual(report.navigations, [RETRY_URL]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Сама программа (desktop/main.mjs) на временных данных: свой профиль (LIVER_TEST_REPORT),
// окно не показывается (--hidden), о входах и загрузках она пишет строки JSON в отчёт.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, what, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await sleep(250); }
  assert.fail(`не дождались: ${what}`);
}

test("программа Liver входит заново сама: после ошибки — вторым запуском, после перезапуска сервера — по ответу 401", { skip, timeout: 240_000 }, async () => {
  const { spawn } = await import("node:child_process");
  const { createServer } = await import("node:http");
  const home = mkdtempSync(join(tmpdir(), "ac-e2e-app-"));
  const panelHome = join(home, "panel");
  const report = join(home, "report.jsonl");
  const env = { ...process.env, AGENT_CONSOLE_HOME: panelHome, AGENT_CONSOLE_CLAUDE_CHANNELS: join(home, "claude"), AGENT_CONSOLE_CODEX_CHANNELS: join(home, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(home, "secretary"), LIVER_NODE: process.execPath, LIVER_TEST_REPORT: report };
  delete env.ELECTRON_RUN_AS_NODE;
  mkdirSync(join(panelHome, "runtime"), { recursive: true });
  // Служба «работает» (снимок свежий, pid — этот процесс): open.mjs не поднимает настоящую.
  const fakeService = () => writeFileSync(join(panelHome, "runtime", "status.json"), JSON.stringify({ version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt: new Date().toISOString() }, writtenAt: new Date().toISOString(), agents: [] }));
  fakeService();
  const serviceTimer = setInterval(fakeService, 5000);
  const secret = "e2e-app-secret-0123456789abcdef";
  // Порт сначала занят чужим: панель «не открылась» — программа показывает страницу ошибки.
  const foreign = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}"); });
  await new Promise((r) => foreign.listen(0, "127.0.0.1", r));
  const port = foreign.address().port;
  writeFileSync(join(panelHome, "web-panel.json"), JSON.stringify({ port, secret }));
  const events = () => (existsSync(report) ? readFileSync(report, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const count = (event, url) => events().filter((e) => e.event === event && (!url || e.url === url)).length;
  const panelUrl = `http://127.0.0.1:${port}/`;
  const desktop = join(ROOT, "desktop");
  let server = null;
  const app = spawn(ELECTRON, [desktop, "--hidden"], { env, stdio: "ignore" });
  try {
    await waitFor(() => count("load", "data:") >= 1, "страница ошибки");
    assert.match(events().find((e) => e.event === "error").message, new RegExp(`${port}`), "в ошибке — порт и что не так");
    await new Promise((r) => foreign.close(r));
    server = await startServer({ env, port, secret, startSupervisor: async () => {} });
    // Ярлык «Liver» ещё раз: вторая копия не запускается, первая входит заново.
    const second = spawn(ELECTRON, [desktop], { env, stdio: "ignore" });
    await new Promise((r) => second.once("exit", r));
    await waitFor(() => count("login") >= 1 && count("load", panelUrl) >= 1, "вход после второго запуска");
    // Сервер перезапущен (обновление, сбой): прежней сессии он не знает, страница получает 401.
    await sleep(11_000);   // раньше программа сочла бы это отказом во входе (RELOGIN_MIN_MS)
    server.server.closeAllConnections();
    await new Promise((r) => server.server.close(r));
    server = await startServer({ env, port, secret, startSupervisor: async () => {} });
    await waitFor(() => count("relogin") >= 1 && count("login") >= 2 && count("load", panelUrl) >= 2, "вход заново после 401");
    assert.equal(count("error"), 1, "после первой ошибки — без ошибок");
  } finally {
    clearInterval(serviceTimer);
    app.kill();
    if (server) { server.server.closeAllConnections(); await new Promise((r) => server.server.close(r)); }
    if (foreign.listening) await new Promise((r) => foreign.close(r));
    await sleep(1000);
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
});
