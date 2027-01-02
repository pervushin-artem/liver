// Настоящее окно Electron (без показа на экране) обходит страницы панели и собирает ошибки
// страницы: исключения, нарушения CSP, ошибки консоли. Запускает tests/test-desktop-e2e.mjs:
//   electron desktop-e2e.cjs <файл задания JSON> <файл отчёта JSON>
// Задание: {url, routes: ["/", "/projects", …], ready, quiet, waitMs, failOnce}. ready — выражение страницы (route — её путь), которого
// окно ждёт до минуты: сколько страница рисуется, зависит от машины. quiet — и того, что страница получила все данные,
// которые попросила: QUIET_MS подряд ни одного запроса к панели в пути. waitMs — пауза после этого; без ready и quiet она одна.
// failOnce — путь ("/api/…"), первый запрос к которому обрывается, как при перезапуске сервера.
// Отчёт: {pages: [{route, errors, text, dock, title, cut, reread}]}; cut — сорван ли к этому времени запрос failOnce;
// reread — файлы страницы, которых она не получила и потому перечиталась сама (page-load.js): ошибки той её половины
// — следствие, в errors их нет.
// Или {errorPage: <data: URL>} — нажать ссылку страницы ошибки. Отчёт: {navigations, text}.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const [jobFile, reportFile] = process.argv.slice(-2);
const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
app.setPath("userData", path.join(path.dirname(reportFile), "electron-profile"));
app.disableHardwareAcceleration();

/** Столько без запросов в пути — страница данные получила: следующий запрос цепочки уходит сразу за ответом. */
const QUIET_MS = 250;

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
  // Запросы страницы к панели, которые ещё без ответа. Не в счёт: поток консоли (…/stream) не кончается, а запрос живого
  // состояния (/api/live), у которого есть метка каждой части, ждёт перемены — всё, что есть, страница уже получила.
  const waits = (url) => /\/stream(?:$|\?)/.test(url) || (/\/api\/live\?/.test(url) && !/=(?:&|$)/.test(url));
  const pending = new Set();
  let quietSince = Date.now();
  const done = ({ id }) => { if (pending.delete(id)) quietSince = Date.now(); };
  let failOnce = job.failOnce;
  win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
    if (failOnce && new URL(details.url).pathname === failOnce) { failOnce = null; callback({ cancel: true }); return; }
    if (/^https?:/.test(details.url) && !waits(details.url)) pending.add(details.id);
    callback({});
  });
  // Скрипт или стиль, которого страница не получила, Chromium сам в console-message не сообщает: видно было бы
  // только следствие («… is not a function»).
  const part = ({ resourceType }) => resourceType === "script" || resourceType === "stylesheet";
  const lost = (details, why) => {
    if (!part(details)) return;
    errors.push(`не загрузилось ${new URL(details.url).pathname}: ${why}`);
    if (/^net::/.test(why)) half = `${new URL(details.url).pathname}: ${why}`;
  };
  // Сеть не отдала часть страницы: занятой Windows в CI не хватает места для соединения (ERR_NO_BUFFER_SPACE).
  let half = "";
  const reread = [];
  win.webContents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (!half || !isMainFrame || isSameDocument) return;
    reread.push(half);
    half = "";
    errors = [];
  });
  win.webContents.session.webRequest.onCompleted((details) => { done(details); if (details.statusCode >= 400) lost(details, details.statusCode); });
  win.webContents.session.webRequest.onErrorOccurred((details) => { done(details); lost(details, details.error); });
  const quiet = () => pending.size === 0 && Date.now() - quietSince >= QUIET_MS;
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
  let loadNote = "";
  const settle = async (route) => {
    await until(() => !half && !win.webContents.isLoadingMainFrame(), "страница получена целиком").catch((error) => { throw new Error(`${error.message} (${half})`); });
    // Ошибка выражения — страница ещё перезагружается (вход меняет адрес): не готова.
    if (job.ready) await until(() => win.webContents.executeJavaScript(`((route) => Boolean(${job.ready}))(${JSON.stringify(route)})`).catch(() => false), `готовность страницы ${route}`);
    if (job.quiet) {
      quietSince = Date.now();   // запрос по новому адресу страница ещё только отправляет
      await until(quiet, `данные страницы ${route}`);
    }
    await wait(job.waitMs ?? (job.ready || job.quiet ? 0 : 1500));
  };
  try {
    // Загрузку прервал следующий переход самой страницы (вход меняет адрес) — не сбой, как и у программы
    // (desktop/main.mjs): открылась ли панель, скажет готовность. Остальные ошибки — отказ с их текстом.
    await win.loadURL(job.url).catch((error) => {
      if (error?.code !== "ERR_ABORTED") throw error;
      loadNote = `загрузку прервал переход: ${error.message}`;
    });
    step = "ожидание после загрузки";
    await settle("/");
    const unread = await win.webContents.executeJavaScript(`[...document.scripts].filter(({ src }) => src && !(performance.getEntriesByName(src)[0]?.decodedBodySize > 0)).map(({ src }) => src + " " + JSON.stringify(performance.getEntriesByName(src)[0] ?? null))`);
    for (const script of unread) errors.push(`скрипт страницы пуст или не получен: ${script}`);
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
      pages.push({ route, errors: [...errors, ...inPage], text, dock: String(dock).slice(0, 2000), title: String(title), cut: Boolean(job.failOnce) && !failOnce, reread });
    }
  } catch (error) {
    pages.push({ route: "(load)", errors: [`${step}: ${String(error && error.stack || error)}`, ...(loadNote ? [loadNote] : []), `адрес окна: ${win.webContents.getURL().replace(/[?#].*$/, "")}`, ...errors], text: "" });
  }
  fs.writeFileSync(reportFile, JSON.stringify({ pages }, null, 2));
  app.exit(0);
});
