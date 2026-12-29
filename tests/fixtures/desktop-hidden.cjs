// Окно Electron с настройками программы Liver (desktop/main.mjs) и панелью на временных данных:
// сколько запросов к /api/ делает страница, пока окно скрыто, и что видит она сама
// (document.visibilityState, заведённые опросы LiverPolls.armed). Запускает tests/test-desktop-hidden.mjs:
//   electron desktop-hidden.cjs <файл задания JSON> <файл отчёта JSON>
// Задание: {url, show}. show — можно ли показать окно (только на одноразовой машине CI: на
// компьютере разработчика окно на экран не выходит). Отчёт: {steps: [{name, state, armed, requests}]}.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const [jobFile, reportFile] = process.argv.slice(-2);
const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
app.setPath("userData", path.join(path.dirname(reportFile), "electron-profile"));
app.disableHardwareAcceleration();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const steps = [];
  const errors = [];
  try {
    // Как окно программы, запущенной значком в трее (--hidden): ни разу не показано.
    const win = new BrowserWindow({ width: 1280, height: 860, show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: true, paintWhenInitiallyHidden: false } });
    let requests = 0;
    win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      if (/^http:\/\/127\.0\.0\.1:\d+\/api\//.test(details.url)) requests += 1;
      callback({});
    });
    win.webContents.on("render-process-gone", (_e, details) => errors.push(`renderer gone: ${details.reason}`));
    const page = () => win.webContents.executeJavaScript("({ state: document.visibilityState, armed: window.LiverPolls ? window.LiverPolls.armed : -1 })");
    // Сколько запросов за ms после того, как окно пришло в нужный вид (settle).
    async function measure(name, { settle = 1500, ms = 10_000 } = {}) {
      await wait(settle);
      const before = requests;
      const seen = await page();
      await wait(ms);
      steps.push({ name, ...seen, requests: requests - before });
    }
    await win.loadURL(job.url);
    await wait(6000);   // загрузка страницы — разовые запросы, их не считаем
    await measure("never-shown");
    if (job.show) {
      win.showInactive();
      // Первые 2 с после показа: опросы, чей срок прошёл, — сразу.
      const before = requests;
      await wait(2000);
      steps.push({ name: "shown-first-2s", ...await page(), requests: requests - before });
      await measure("shown", { settle: 0, ms: 8000 });
      win.hide();
      await measure("hidden");
      win.showInactive();
      await wait(1500);
      win.minimize();
      await measure("minimized");
      win.restore();
    }
  } catch (error) {
    errors.push(String(error && error.stack || error));
  }
  fs.writeFileSync(reportFile, JSON.stringify({ steps, errors }));
  app.exit(0);
});
