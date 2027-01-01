// Настоящее окно Electron (без показа на экране) обходит страницы панели и собирает ошибки
// страницы: исключения, нарушения CSP, ошибки консоли. Запускает tests/test-desktop-e2e.mjs:
//   electron desktop-e2e.cjs <файл задания JSON> <файл отчёта JSON>
// Задание: {url, routes: ["/", "/projects", …], ready, waitMs}. ready — выражение страницы (route — её путь), которого
// окно ждёт до минуты: сколько страница рисуется, зависит от машины. waitMs — пауза после него (без ready — она одна).
// Отчёт: {pages: [{route, errors, text, dock, title}]}.
// Или {errorPage: <data: URL>} — нажать ссылку страницы ошибки. Отчёт: {navigations, text}.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const [jobFile, reportFile] = process.argv.slice(-2);
const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
app.setPath("userData", path.join(path.dirname(reportFile), "electron-profile"));
app.disableHardwareAcceleration();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Дождаться check(); не дождались за минуту — ошибка с тем, чего ждали. */
async function until(check, what, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(`не дождались: ${what}`);
    await wait(50);
  }
}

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
  // Цвет точек окна: страница пишет «__e2e_pixels:<id>:[{x, y}, …]» (координаты CSS) и ждёт
  // window.__e2ePixels[id] — список цветов «#rrggbb» тех же точек с настоящего снимка окна.
  win.webContents.on("console-message", (event, level, message) => {
    const text = String(event?.message ?? message);
    const found = /^__e2e_pixels:(\w+):(.*)$/s.exec(text);
    if (!found) return;
    win.webContents.capturePage().then(async (image) => {
      const scale = image.getSize().width / await win.webContents.executeJavaScript("window.innerWidth");
      const colors = JSON.parse(found[2]).map(({ x, y }) => {
        const [b, g, r] = image.crop({ x: Math.round(x * scale), y: Math.round(y * scale), width: 1, height: 1 }).toBitmap();
        return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
      });
      await win.webContents.executeJavaScript(`(window.__e2ePixels = window.__e2ePixels || {})[${JSON.stringify(found[1])}] = ${JSON.stringify(colors)}; true;`);
    }).catch((error) => errors.push(`pixels: ${error && error.message || error}`));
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
    await until(() => navigations.length, "переход со страницы ошибки").catch(() => {});   // не случился — скажет отчёт
    win.webContents.off("will-navigate", listener);
    fs.writeFileSync(reportFile, JSON.stringify({ navigations, text: await win.webContents.executeJavaScript("document.body.innerText") }));
    app.exit(0);
    return;
  }
  // Шаг, на котором окно споткнулось, — в отчёт: «(load)» без него не говорит, где.
  let step = "загрузка ссылки входа";
  const settle = async (route) => {
    // Ошибка выражения — страница ещё перезагружается (вход меняет адрес): не готова.
    if (job.ready) await until(() => win.webContents.executeJavaScript(`((route) => Boolean(${job.ready}))(${JSON.stringify(route)})`).catch(() => false), `готовность страницы ${route}`);
    await wait(job.waitMs ?? 1500);
  };
  try {
    await win.loadURL(job.url);
    step = "ожидание после загрузки";
    await settle("/");
    // Нарушения CSP и необработанные ошибки — и из обработчиков страницы.
    await win.webContents.executeJavaScript(`
      window.__e2e = [];
      document.addEventListener("securitypolicyviolation", (e) => window.__e2e.push("CSP " + e.violatedDirective + " " + (e.blockedURI || "") + " " + (e.sourceFile || "") + ":" + (e.lineNumber || "")));
      window.addEventListener("error", (e) => window.__e2e.push("error " + e.message));
      window.addEventListener("unhandledrejection", (e) => window.__e2e.push("rejection " + (e.reason && e.reason.message || e.reason)));
      true;`);
    for (const [index, route] of job.routes.entries()) {
      step = `страница ${route}`;
      if (index > 0) errors = [];   // первой странице достаются и ошибки загрузки
      await win.webContents.executeJavaScript(`window.__e2e.length = 0; location.hash = ${JSON.stringify("#" + route)}; true;`);
      await settle(route);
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
    pages.push({ route: "(load)", errors: [`${step}: ${String(error && error.stack || error)}`, ...errors], text: "" });
  }
  fs.writeFileSync(reportFile, JSON.stringify({ pages }, null, 2));
  app.exit(0);
});
