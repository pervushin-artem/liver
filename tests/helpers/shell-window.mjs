// Настоящее окно своей оболочки (shell/) для проверок: окно с отчётом и причиной, почему оно молчит, настоящая панель и
// сервер страницы теста. Окно показывается, поэтому проверки идут только на одноразовой машине CI, где оболочка собрана
// (задание shell в .github/workflows/checks.yml и shell.yml); в остальных местах пропускаются. Окна чужих проверок им
// мешают: файлы идут по одному (--test-concurrency=1).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { shellBinary } from "../../console-core/platform/desktop.mjs";
import { createProcessSnapshots } from "../../console-core/platform/process-memory.mjs";
import { launchAuthorization } from "../../web-panel/auth.mjs";
import { panelSettingsPath } from "../../web-panel/settings.mjs";
import { startServer } from "../../web-panel/server.mjs";
import { cleanEnv, cleanPanelOptions } from "./clean-machine.mjs";
import { removeTestDir } from "./cleanup.mjs";
import { fakeAccounts, prepare, writeService } from "./web-ux.mjs";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// LIVER_TEST_SHELL — готовая программа из архива (.github/workflows/shell.yml); без неё — собранная здесь.
export const SHELL = process.env.LIVER_TEST_SHELL || shellBinary(join(ROOT, "shell"));
export const skip = !existsSync(SHELL) ? "оболочка не собрана (cargo build --release --locked в shell/)"
  : process.env.GITHUB_ACTIONS !== "true" && "окно показывается — только на машине CI";
export const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const UNFINISHED = readFileSync(join(ROOT, "web-panel", "public", "unfinished.js"), "utf8");

/** Что у серверов теста просили, по порядку: адрес без того, что после «?». */
const served = [];
const note = (server) => server.prependListener("request", ({ method, url }) => served.push({ time: Date.now(), method, path: url.split("?")[0] }));

/** Окно с папкой решений folder; events() — его отчёт, send — команда вторым запуском. */
export function openWindow(folder, env, args = []) {
  const report = env.LIVER_TEST_REPORT;
  const run = (more = {}) => {
    const child = spawn(SHELL, [folder, ...args], { env: { ...env, ...more }, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (chunk) => process.stderr.write(`[shell] ${chunk}`));
    const exited = new Promise((done) => child.once("exit", (code, signal) => done(code ?? signal)));
    return { child, exited };
  };
  const events = () => (existsSync(report) ? readFileSync(report, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line)) : []);
  const since = served.length;
  const first = run();
  /** Почему окно молчит: его события и журнал, что успела запросить страница, процессы и журнал движка. */
  const diagnose = async () => {
    const at = (time) => new Date(time).toISOString().slice(11, 23);
    const tail = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").slice(-40).join("\n") : "нет");
    const engine = await engineProcesses().then((all) => all.map(({ pid, bytes, command }) => `${pid} ${/--type=[\w-]+/.exec(command)?.[0] ?? basename(command.split(/ -/)[0])} ${Math.round(bytes / 1024 / 1024)} МБ`), (error) => [`не прочесть: ${error.message}`]);
    return Object.entries({
      "сейчас": at(Date.now()),
      "события": events().map(({ at: time, ...event }) => `${at(time)} ${JSON.stringify(event)}`).join("\n"),
      "запросы к серверу": served.slice(since).slice(-60).map(({ time, method, path }) => `${at(time)} ${method} ${path}`).join("\n"),
      "процессы движка": engine.join("\n"),
      "window.log": tail(logOf(report)),
      "журнал WebView2": tail(engineLog(report)),
    }).map(([what, text]) => `== ${what}:\n${text || "нет"}`).join("\n");
  };
  return {
    events, diagnose,
    exited: first.exited,
    pid: first.child.pid,
    // Второй запуск после обновления панели (SHELL_TEST_UPDATED) — уже новая программа: протокол у них один.
    send: async (command) => assert.equal(await run({ LIVER_TEST_COMMAND: command, SHELL_TEST_UPDATED: "" }).exited, 0, `второй запуск «${command}» передал команду и вышел`),
    /** Дождаться события, которого до from ещё не было. */
    async seen(match, { from = 0, ms = 60_000 } = {}) {
      for (const until = Date.now() + ms; Date.now() < until; await wait(100)) {
        const found = events().slice(from).find(match);
        if (found) return found;
      }
      throw new Error(`нет события за ${ms} мс: ${match}\n${await diagnose()}`);
    },
    /** Закрыть и написать в журнал, что и когда было: по нему разбирают красный прогон. */
    stop: async () => {
      first.child.kill();
      await first.exited;
      const log = logOf(report);
      if (existsSync(log)) console.log(`window.log:\n${readFileSync(log, "utf8")}`);
      const all = events();
      console.log(all.map(({ at, event, ...rest }) => `+${((at - all[0].at) / 1000).toFixed(1)} ${event} ${JSON.stringify(rest)}`).join("\n"));
    },
  };
}

/** Журнал проверочного окна: профиль лежит рядом с отчётом (shell/host.mjs). */
export const logOf = (report) => join(dirname(report), "liver-profile", "window.log");
/** Журнал самого WebView2 (его включает showing): профиль движка — в профиле окна. */
const engineLog = (report) => {
  const profile = dirname(logOf(report));
  const found = existsSync(profile) ? readdirSync(profile, { recursive: true }).find((name) => basename(name) === "chrome_debug.log") : null;
  return join(profile, found ?? "chrome_debug.log");
};
export const opened = (origin) => (event) => event.event === "load" && event.url.startsWith(origin);
export const showing = (env, home) => ({ ...env, LIVER_TEST_REPORT: join(home, "report.jsonl"), LIVER_TEST_SHOW: "1", LIVER_NODE: process.execPath, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--enable-logging" });
/** Проба сервера самой оболочкой (shell/src/watch.rs) — не запрос страницы. */
export const isProbe = (url) => url.startsWith("/api/health?nonce=liver-shell-server-watch");

/** Настоящая панель на временных данных; stop() — закрыть её и убрать папку. */
export async function realPanel() {
  const home = mkdtempSync(join(tmpdir(), "ac-shell-"));
  const env = showing(cleanEnv(home), home);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: "en", consoles: "liver" }));
  await prepare(env);
  writeService(env);
  const service = setInterval(() => writeService(env), 5000);
  const secret = "shell-window-secret-0123456789abcdef";
  const server = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {}, accounts: fakeAccounts() });
  note(server.server);
  writeFileSync(panelSettingsPath(env), JSON.stringify({ port: server.port, secret }));
  return {
    home, env, secret, server: server.server, origin: `http://127.0.0.1:${server.port}`,
    stop: async () => {
      clearInterval(service);
      server.server.closeAllConnections?.();
      await new Promise((done) => server.server.close(done));
      removeTestDir(home);
    },
  };
}

/** ask — исполнить код на странице; expire() — сервер забыл сессию, пока страница не войдёт заново;
 *  lose(путь) — этот файл страницы не отдаётся, lose(null) — снова отдаётся; reads() — сколько раз окно читало страницу. Код теста на настоящей странице: её CSP не пускает eval, но пускает скрипт своего сервера —
 *  к unfinished.js дописан загрузчик, который просит их один за другим. */
function probePage(panel) {
  const scripts = [], answers = [];
  let waiting = null, number = 0, expired = false, lost = null, read = 0;
  const give = () => { if (waiting && scripts.length) { waiting.end(scripts.shift()); waiting = null; } };
  const handle = panel.server.listeners("request").at(-1);
  panel.server.removeListener("request", handle);
  panel.server.on("request", (request, response) => {
    const { pathname, searchParams } = new URL(request.url, panel.origin);
    if (pathname === "/login") expired = false;
    if (pathname === "/") read += 1;
    if (expired) delete request.headers.cookie;
    if (pathname === lost) { response.writeHead(500); response.end(); }
    else if (pathname === "/test-script.js") {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      waiting = response;
      response.on("close", () => { if (waiting === response) waiting = null; });
      give();
    } else if (pathname === "/test-answer") { answers[searchParams.get("number")] = JSON.parse(searchParams.get("value")); response.end(); }
    else if (pathname === "/unfinished.js") {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      response.end(`${UNFINISHED}
;(() => {
  const next = () => { const script = document.createElement("script"); script.src = "/test-script.js?" + Math.random(); script.onload = script.onerror = () => { script.remove(); setTimeout(next, 50); }; document.head.append(script); };
  addEventListener("load", next);
})();`);
    } else handle(request, response);
  });
  const ask = async (expression) => {
    const mine = number++;
    scripts.push(`(async () => { let value; try { value = await (${expression}); } catch (error) { value = "error: " + error; } fetch("/test-answer?number=${mine}&value=" + encodeURIComponent(JSON.stringify(value ?? null))); })();`);
    give();
    for (const until = Date.now() + 20_000; Date.now() < until; await wait(50)) if (mine in answers) return answers[mine];
    throw new Error(`страница не ответила: ${expression}`);
  };
  return { ask, expire: () => { expired = true; }, lose: (value) => { lost = value; }, reads: () => read };
}

/** Настоящая панель в окне с решениями теста: freshLink() — новая ссылка входа (они одноразовые). */
export async function panelInWindow() {
  const panel = await realPanel();
  const link = join(panel.home, "link");
  const env = { ...panel.env, SHELL_TEST_LINK: link, SHELL_TEST_OPENED: join(panel.home, "opened") };
  const page = probePage(panel);
  return {
    ...panel, ...page, link,
    open: () => openWindow(join(ROOT, "tests", "fixtures", "shell"), env),
    freshLink: async () => {
      const response = await fetch(`${panel.origin}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(panel.secret).header } });
      writeFileSync(link, (await response.json()).url);
    },
    /** Дождаться на странице узла. */
    shown: (selector) => page.ask(`new Promise((done) => { const until = Date.now() + 15000; const look = () => (document.querySelector(${JSON.stringify(selector)}) ? done(true) : Date.now() > until ? done(false) : setTimeout(look, 100)); look(); })`),
  };
}

// Страница теста: рассказывает серверу, что видит, и делает то, что велит сервер.
const PAGE = `<!doctype html><title>Probe</title>
<textarea id="field">some text</textarea><p id="text">plain</p><a id="blank" href="https://example.com/?blank=1&x=2" target="_blank">link</a>
<button id="copy">copy</button>
<script src="/unfinished.js"></script>
<script>
if (window.LiverPlace) history.replaceState(null, "", LiverPlace);   // как app-api.js
const tell = (name, value) => fetch("/tell", { method: "POST", body: JSON.stringify({ name, value }) });
const attempt = async (name, what) => { try { tell(name, await what()); } catch (error) { tell(name, "refused: " + (error.name || error)); } };
tell("agent", navigator.userAgent);
document.addEventListener("visibilitychange", () => tell("visibility", document.visibilityState));
document.getElementById("copy").onclick = () => attempt("copied", () => navigator.clipboard.writeText("from the page").then(() => "written"));
// Просьба о паузе на macOS и Linux приходит странице как действие человека.
let gesture = () => {};
addEventListener("liver:pause-menu", () => { tell("pause", true); gesture(); });
// Начатый переход, даже непущенный, может оборвать запрос — тогда спросить снова.
(async () => { for (;;) { try { const script = await (await fetch("/next")).text(); if (script) await attempt("ran", () => eval(script)); } catch { await new Promise((done) => setTimeout(done, 100)); } } })();
</script>`;

/** Сервер страницы теста: do(код) — исполнить на странице, told(имя) — что она рассказала. */
export async function pageServer() {
  const told = [], scripts = [], downloads = [], hung = [];
  let next = null, deaf = false;
  const give = () => { if (next && scripts.length) { next.end(scripts.shift()); next = null; } };
  const handler = (request, response) => {
    if (deaf && request.url.startsWith("/api/health")) request.socket.destroy();
    else if (request.url === "/unfinished.js") { response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }); response.end(UNFINISHED); }
    else if (request.url === "/tell") {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => { told.push(JSON.parse(body)); response.end(); });
    } else if (request.url === "/next") { next = response; response.on("close", () => { if (next === response) next = null; }); give(); }
    else if (request.url === "/file") { downloads.push(request.url); response.writeHead(200, { "content-disposition": "attachment; filename=liver-shell-download.bin", "content-type": "application/octet-stream" }); response.end("data"); }
    else if (request.url === "/hang") { response.setHeader("content-type", "text/html"); hung.push(response); }
    else if (request.url === "/away") { response.writeHead(302, { location: "https://example.net/redirected" }); response.end(); }
    else if (request.url.startsWith("/login")) { response.writeHead(302, { location: "/" }); response.end(); }
    else { response.writeHead(200, { "content-type": "text/html" }); response.end(request.url === "/" ? PAGE : ""); }
  };
  let server = note(createServer(handler));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  const heard = async (name, { from = 0, ms = 20_000 } = {}) => {
    for (const until = Date.now() + ms; Date.now() < until; await wait(50)) {
      const found = told.slice(from).find((entry) => entry.name === name);
      if (found) return found.value;
    }
    throw new Error(`страница не сказала «${name}»: ${JSON.stringify(told.slice(from))}`);
  };
  return {
    origin: `http://127.0.0.1:${port}`, told, heard, downloads,
    do: (script) => { scripts.push(script); give(); },
    /** Исполнить на странице выражение (можно с await) и получить его значение или «refused: …». */
    ask: async (expression) => { const from = told.length; scripts.push(`attempt("answer", async () => ${expression.startsWith("{") ? expression : `(${expression})`})`); give(); return heard("answer", { from }); },
    /** Сервер молчит сторожам — и в оболочке, и в Node, — а странице отвечает. */
    ignoreProbes: () => { deaf = true; },
    /** Браузер попросил /hang и ждёт ответа. */
    hanging: async () => {
      for (const until = Date.now() + 60_000; !hung.length; await wait(50)) assert.ok(Date.now() < until, "браузер не попросил /hang");
    },
    unhang: () => { for (const response of hung.splice(0)) response.end(); },
    stop: () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); },
    again: () => { next = null; server = note(createServer(handler)); return new Promise((done) => server.listen(port, "127.0.0.1", done)); },
  };
}

/**
 * Без чужих: на Mac страницы WebKit держат и программы системы, и заводят их когда угодно, а
 * родитель у всех один — launchd. Чья страница, система помнит сама: за процессы окна отвечает та
 * же программа, что и за этот тест.
 */
function ofThisTest(pids) {
  if (process.platform !== "darwin" || !pids.length) return pids;
  const script = "import ctypes, sys; of = ctypes.CDLL(None).responsibility_get_pid_responsible_for_pid; print(*(of(int(pid)) for pid in sys.argv[1:]))";
  const [own, ...others] = execFileSync("python3", ["-c", script, process.pid, ...pids].map(String), { encoding: "utf8", windowsHide: true }).trim().split(" ");
  return pids.filter((_, index) => others[index] === own);
}
/** Процессы движка страниц: { pid, bytes, command }. У каждой системы он зовёт их по-своему. */
async function engineProcesses() {
  const snapshots = createProcessSnapshots();
  try {
    const snapshot = await snapshots.take();
    return [...snapshot.measure(snapshot.rows.map((row) => row.pid))].map(([pid, { bytes, command }]) => ({ pid, bytes, command: command ?? "" }))
      .filter(({ command }) => /WebKit\w*Process|com\.apple\.WebKit\.|msedgewebview2\.exe/.test(command));
  } finally { snapshots.close(); }
}
/** Процессы страницы этого окна. */
export async function rendererPids() {
  const pages = (await engineProcesses()).filter(({ command }) => /WebKitWebProcess|com\.apple\.WebKit\.WebContent|msedgewebview2\.exe.*--type=renderer/.test(command));
  return ofThisTest(pages.map(({ pid }) => pid));
}
