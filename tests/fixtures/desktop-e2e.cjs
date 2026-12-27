// Настоящее окно Electron (без показа на экране) обходит страницы панели и собирает ошибки
// страницы: исключения, нарушения CSP, ошибки консоли. Запускает tests/test-desktop-e2e.mjs:
//   electron desktop-e2e.cjs <файл задания JSON> <файл отчёта JSON>
// Задание: {url, routes: ["/", "/projects", …], waitMs}. Отчёт: {pages: [{route, errors, text, dock, title}]}.
// Или {errorPage: <data: URL>} — нажать ссылку страницы ошибки. Отчёт: {navigations, text}.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const [jobFile, reportFile] = process.argv.slice(-2);
const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
app.setPath("userData", path.join(path.dirname(reportFile), "electron-profile"));
app.disableHardwareAcceleration();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  // Те же настройки окна, что у программы Liver (desktop/main.mjs).
  const win = new BrowserWindow({ width: job.width ?? 1280, height: job.height ?? 860, show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true } });
  let errors = [];
  win.webContents.on("console-message", (event, level, message) => {
    const lvl = typeof event?.level === "string" ? event.level : level;
    const text = event?.message ?? message;
    // Нарушения CSP Chromium пишет предупреждением, а не ошибкой, — ловим и их, с самой
    // загрузки страницы (слушатель на странице появляется позже первой отрисовки).
    if (lvl === "error" || lvl === 3 || /Content Security Policy/i.test(String(text))) errors.push(String(text));
  });
  // Снимок посреди сценария: страница пишет в консоль «__e2e_shot:<имя>» и ждёт ~1 с;
  // снимок ложится рядом с job.capture как <имя>.png (только когда снимки просили).
  win.webContents.on("console-message", (event, level, message) => {
    const text = String(event?.message ?? message);
    if (!job.capture || !text.startsWith("__e2e_shot:")) return;
    const name = text.slice("__e2e_shot:".length).replace(/[^\w.-]/g, "_");
    win.webContents.capturePage().then((image) => fs.writeFileSync(path.join(path.dirname(String(job.capture)), `${name}.png`), image.toPNG())).catch(() => {});
  });
  win.webContents.on("render-process-gone", (_e, details) => errors.push(`renderer gone: ${details.reason}`));
  const pages = [];
  // Страница ошибки программы (desktop/tray-menu.mjs errorPage): кнопка «Попробовать снова»
  // должна дойти до программы переходом (will-navigate), который та перехватывает.
  if (job.errorPage) {
    const navigations = [];
    const listener = (event, url) => { navigations.push(url); event.preventDefault(); };
    win.webContents.on("will-navigate", listener);
    await win.loadURL(job.errorPage);
    await win.webContents.executeJavaScript("document.querySelector('a').click(); true;");
    await wait(1000);
    win.webContents.off("will-navigate", listener);
    fs.writeFileSync(reportFile, JSON.stringify({ navigations, text: await win.webContents.executeJavaScript("document.body.innerText") }));
    app.exit(0);
    return;
  }
  try {
    await win.loadURL(job.url);
    await wait(job.waitMs ?? 1500);
    // Нарушения CSP и необработанные ошибки — и из обработчиков страницы.
    await win.webContents.executeJavaScript(`
      window.__e2e = [];
      document.addEventListener("securitypolicyviolation", (e) => window.__e2e.push("CSP " + e.violatedDirective + " " + (e.blockedURI || "") + " " + (e.sourceFile || "") + ":" + (e.lineNumber || "")));
      window.addEventListener("error", (e) => window.__e2e.push("error " + e.message));
      window.addEventListener("unhandledrejection", (e) => window.__e2e.push("rejection " + (e.reason && e.reason.message || e.reason)));
      true;`);
    for (const [index, route] of job.routes.entries()) {
      if (index > 0) errors = [];   // первой странице достаются и ошибки загрузки
      await win.webContents.executeJavaScript(`window.__e2e.length = 0; location.hash = ${JSON.stringify("#" + route)}; true;`);
      await wait(job.waitMs ?? 1500);
      // Действие на странице после загрузки (выражение; обещание дожидается).
      if (job.afterRoute) await win.webContents.executeJavaScript(job.afterRoute, true);
      // Снимок окна: {i} в имени файла — номер страницы (несколько страниц — несколько снимков).
      if (job.capture) fs.writeFileSync(String(job.capture).replace("{i}", String(index)), (await win.webContents.capturePage()).toPNG());
      const inPage = await win.webContents.executeJavaScript("window.__e2e.slice()");
      const text = await win.webContents.executeJavaScript("((document.querySelector('main') || {}).innerText || '').trim() || document.body.innerText", true).then((x) => String(x).slice(0, job.textMax ?? 400));
      const dock = await win.webContents.executeJavaScript("(() => { const d = document.querySelector('.term-dock'); return d && !d.hidden ? d.innerText : ''; })()");
      const title = await win.webContents.executeJavaScript("document.title");
      pages.push({ route, errors: [...errors, ...inPage], text, dock: String(dock).slice(0, 2000), title: String(title) });
    }
  } catch (error) {
    pages.push({ route: "(load)", errors: [String(error && error.stack || error)], text: "" });
  }
  fs.writeFileSync(reportFile, JSON.stringify({ pages }, null, 2));
  app.exit(0);
});
