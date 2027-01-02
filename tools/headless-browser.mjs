// Браузер без окна для снимков документации (tools/readme-screenshots.mjs) и осмотра страниц панели
// (tests/test-ui-walk-*.mjs, tests/test-web-open-close.mjs): Chrome или Edge этой машины, управление — по протоколу DevTools. Снимок — в
// двойной плотности: на обычном экране картинка чёткая, на плотном — тоже.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { browserCandidates } from "../console-core/platform/programs.mjs";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, what, ms = 60_000) {
  for (const deadline = Date.now() + ms; ;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`не дождались: ${what}`);
    await wait(50);
  }
}

/** Соединение DevTools: send(метод, параметры, сессия) ждёт ответа, listen(сессия, fn) — события вкладки. */
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("браузер не отвечает")), { once: true });
  });
  const waiting = new Map();
  const listeners = new Map();
  let last = 0;
  socket.addEventListener("message", ({ data }) => {
    const { id, result, error, method, params, sessionId } = JSON.parse(data);
    if (method) { listeners.get(sessionId)?.(method, params); return; }
    const { resolve, reject } = waiting.get(id);
    waiting.delete(id);
    if (error) reject(new Error(error.message)); else resolve(result);
  });
  const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    last += 1;
    waiting.set(last, { resolve, reject });
    socket.send(JSON.stringify({ id: last, method, params, sessionId }));
  });
  return { send, listen: (sessionId, fn) => listeners.set(sessionId, fn), close: () => socket.close() };
}

/** Событие вкладки → текст ошибки страницы или null: исключение, console.error, отказ браузера (CSP, файл не отдан). */
function pageError(method, params) {
  if (method === "Runtime.exceptionThrown") return params.exceptionDetails.exception?.description ?? params.exceptionDetails.text;
  if (method === "Runtime.consoleAPICalled" && params.type === "error") return params.args.map((a) => a.value ?? a.description ?? a.type).join(" ");
  if (method === "Log.entryAdded" && params.entry.level === "error") return `${params.entry.text} ${params.entry.url ?? ""}`.trim();
  return null;
}

async function openPage({ send, listen }, { width, height, scale = 2, dark = false, own = false }) {
  const { browserContextId } = own ? await send("Target.createBrowserContext") : {};
  const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const call = (method, params) => send(method, params, sessionId);
  const errors = [];
  listen(sessionId, (method, params) => { const text = pageError(method, params); if (text) errors.push(text); });
  for (const domain of ["Page", "Runtime", "Log"]) await call(`${domain}.enable`);
  const resize = (w, h) => call("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: scale, mobile: false });
  await resize(width, height);
  await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }] });
  const run = async (expression) => {
    const { result, exceptionDetails } = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(`${expression.slice(0, 500)}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  };
  return {
    run,
    resize,
    /** Ошибки страницы с прошлого вопроса. */
    takeErrors: () => errors.splice(0),
    /** Настоящая мышь по точкам окна [x, y]: нажать в первой, провести через остальные, отпустить в последней. */
    async mouse(...points) {
      const event = (type, [x, y], buttons) => call("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: 1 });
      await event("mousePressed", points[0], 1);
      for (const point of points.slice(1)) await event("mouseMoved", point, 1);
      await event("mouseReleased", points.at(-1), 0);
    },
    /** Настоящая клавиша: имя и код (Enter — 13, Escape — 27). */
    async key(key, code) {
      const text = key === "Enter" ? "\r" : undefined;
      for (const type of ["keyDown", "keyUp"]) await call("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, text: type === "keyDown" ? text : undefined });
    },
    /** Код, который страница исполнит раньше своего при каждой загрузке; ответ — как его убрать. */
    async before(source) {
      const { identifier } = await call("Page.addScriptToEvaluateOnNewDocument", { source });
      return () => call("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    },
    /** Дождаться истинного значения выражения; страница в это время может перезагружаться. */
    until: (expression, ms) => until(() => run(expression).catch(() => false), expression, ms),
    async open(url) {
      await call("Page.navigate", { url });
      await until(() => run('location.href !== "about:blank" && document.readyState === "complete"').catch(() => false), url);
    },
    /** Снимок окна или части страницы вокруг элемента (around — селектор, margin — поле); settle — сколько ждать переходов. */
    async shot(file, { around = null, margin = 0, settle = 500 } = {}) {
      await run("document.fonts.ready.then(() => true)");
      await wait(settle);
      const clip = around ? await run(`(() => { const r = document.querySelector(${JSON.stringify(around)}).getBoundingClientRect();
        return { x: r.x + scrollX - ${margin}, y: r.y + scrollY - ${margin}, width: r.width + ${2 * margin}, height: r.height + ${2 * margin}, scale: 1 }; })()`) : undefined;
      const { data } = await call("Page.captureScreenshot", { format: "png", clip });
      writeFileSync(file, Buffer.from(data, "base64"));
    },
    close: () => send("Target.closeTarget", { targetId }),
  };
}

/** Поднять браузер на время work(newPage); newPage({ width, height, scale, dark, own }) — новая вкладка: dark — тёмная тема, own — свои cookie и хранилище. */
export async function withBrowser(work, { env = process.env } = {}) {
  const program = browserCandidates().find((path) => existsSync(path));
  if (!program) throw new Error("нужен Chrome или Edge");
  const profile = mkdtempSync(join(tmpdir(), "liver-browser-"));
  const child = spawn(program, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
    { env, stdio: "ignore", windowsHide: true });
  const gone = new Promise((resolve) => child.once("exit", resolve));
  try {
    const portFile = join(profile, "DevToolsActivePort");
    const [port, path] = await until(() => {
      if (child.exitCode !== null) throw new Error(`браузер вышел сам, код ${child.exitCode}`);
      const lines = existsSync(portFile) ? readFileSync(portFile, "utf8").split("\n") : [];
      return lines.length > 1 && lines;
    }, "запуск браузера");
    const link = await connect(`ws://127.0.0.1:${port}${path}`);
    try { return await work((options) => openPage(link, options)); }
    finally {
      await Promise.race([link.send("Browser.close"), wait(5000)]).catch(() => { /* закрылся раньше, чем ответил */ });
      link.close();
    }
  } finally {
    child.kill();
    await gone;
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* папка временная: дочерний процесс браузера ещё дописывает */ }
  }
}
