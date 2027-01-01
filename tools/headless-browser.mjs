// Браузер без окна для снимков документации (tools/readme-screenshots.mjs): Chrome или Edge этой
// машины, управление — по протоколу DevTools. Снимок — в двойной плотности: на обычном экране
// картинка чёткая, на плотном — тоже.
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

/** Соединение DevTools: send(метод, параметры, сессия) ждёт ответа. */
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("браузер не отвечает")), { once: true });
  });
  const waiting = new Map();
  let last = 0;
  socket.addEventListener("message", ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    if (!waiting.has(id)) return; // событие, а не ответ
    const { resolve, reject } = waiting.get(id);
    waiting.delete(id);
    if (error) reject(new Error(error.message)); else resolve(result);
  });
  const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    last += 1;
    waiting.set(last, { resolve, reject });
    socket.send(JSON.stringify({ id: last, method, params, sessionId }));
  });
  return { send, close: () => socket.close() };
}

async function openPage(send, { width, height, scale = 2, dark = false }) {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const call = (method, params) => send(method, params, sessionId);
  await call("Page.enable");
  await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
  await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }] });
  const run = async (expression) => {
    const { result, exceptionDetails } = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  };
  return {
    run,
    /** Дождаться истинного значения выражения; страница в это время может перезагружаться. */
    until: (expression) => until(() => run(expression).catch(() => false), expression),
    async open(url) {
      await call("Page.navigate", { url });
      await until(() => run('location.href !== "about:blank" && document.readyState === "complete"').catch(() => false), url);
    },
    /** Снимок окна или части страницы вокруг элемента (around — селектор, margin — поле). */
    async shot(file, { around = null, margin = 0 } = {}) {
      await run("document.fonts.ready.then(() => true)");
      await wait(500); // переходы страницы доиграли
      const clip = around ? await run(`(() => { const r = document.querySelector(${JSON.stringify(around)}).getBoundingClientRect();
        return { x: r.x - ${margin}, y: r.y - ${margin}, width: r.width + ${2 * margin}, height: r.height + ${2 * margin}, scale: 1 }; })()`) : undefined;
      const { data } = await call("Page.captureScreenshot", { format: "png", clip });
      writeFileSync(file, Buffer.from(data, "base64"));
      console.log("снимок:", file);
    },
    close: () => send("Target.closeTarget", { targetId }),
  };
}

/** Поднять браузер на время work(newPage); newPage({ width, height, scale, dark }) — новая вкладка, dark — тёмная тема. */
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
    const { send, close } = await connect(`ws://127.0.0.1:${port}${path}`);
    try { return await work((options) => openPage(send, options)); }
    finally {
      await Promise.race([send("Browser.close"), wait(5000)]).catch(() => { /* закрылся раньше, чем ответил */ });
      close();
    }
  } finally {
    child.kill();
    await gone;
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* папка временная: дочерний процесс браузера ещё дописывает */ }
  }
}
