// Своя оболочка окна (shell/) в настоящем системном WebView: вход и обновление, что страница
// может и чего нет, скрытое и свёрнутое окно, второй запуск, пропавший сервер, упавшая страница.
// Окно показывается, поэтому тест идёт только на одноразовой машине CI, где оболочка собрана
// (задание shell в .github/workflows/checks.yml); в остальных местах пропускается.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { shellBinary } from "../console-core/platform/desktop.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { createProcessSnapshots } from "../console-core/platform/process-memory.mjs";
import { ownMemory } from "../console-core/platform/process-usage.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { createWindowRuns } from "../console-core/window-runs.mjs";
import { openShellWindow } from "../desktop/handover.mjs";
import { launchAuthorization } from "../web-panel/auth.mjs";
import { panelSettingsPath } from "../web-panel/settings.mjs";
import { startServer } from "../web-panel/server.mjs";
import { PROTOCOL } from "../shell/host.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { fakeAccounts, prepare, writeService } from "./helpers/web-ux.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// LIVER_TEST_SHELL — готовая программа из архива (.github/workflows/shell.yml); без неё — собранная здесь.
const SHELL = process.env.LIVER_TEST_SHELL || shellBinary(join(ROOT, "shell"));
const skip = !existsSync(SHELL) ? "оболочка не собрана (cargo build --release --locked в shell/)"
  : process.env.GITHUB_ACTIONS !== "true" && "окно показывается — только на машине CI";
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** Окно с папкой решений folder; events() — его отчёт, send — команда вторым запуском. */
function openWindow(folder, env, args = []) {
  const report = env.LIVER_TEST_REPORT;
  const run = (more = {}) => {
    const child = spawn(SHELL, [folder, ...args], { env: { ...env, ...more }, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (chunk) => process.stderr.write(`[shell] ${chunk}`));
    const exited = new Promise((done) => child.once("exit", (code, signal) => done(code ?? signal)));
    return { child, exited };
  };
  const events = () => (existsSync(report) ? readFileSync(report, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line)) : []);
  const first = run();
  return {
    events,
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
      throw new Error(`нет события за ${ms} мс: ${match}\n${events().map((event) => JSON.stringify(event)).join("\n")}`);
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
const logOf = (report) => join(dirname(report), "liver-profile", "window.log");
const opened = (origin) => (event) => event.event === "load" && event.url.startsWith(origin);
const showing = (env, home) => ({ ...env, LIVER_TEST_REPORT: join(home, "report.jsonl"), LIVER_TEST_SHOW: "1", LIVER_NODE: process.execPath });
/** Проба сервера самой оболочкой (shell/src/watch.rs) — не запрос страницы. */
const isProbe = (url) => url.startsWith("/api/health?nonce=liver-shell-server-watch");

/** `liver-shell --check`: код выхода, ответ и что осталось во временной папке. */
async function check(more = {}) {
  const temp = mkdtempSync(join(tmpdir(), "ac-shell-"));
  try {
    const child = spawn(SHELL, ["--check"], { env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, ...more }, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    let text = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { text += chunk; });
    const code = await new Promise((done, fail) => { child.once("error", fail); child.once("close", done); });
    assert.equal(text.trim().split("\n").length, 1, text);
    return { code, answer: JSON.parse(text), left: readdirSync(temp).filter((name) => name.startsWith("liver-shell")) };
  } finally { removeTestDir(temp); }
}

test("проверка программы: движок открыл страницу — код 0, номер протокола; нечем или негде открыть — код 1 и причина", { skip, timeout: 120_000 }, async () => {
  const works = await check();
  assert.equal(works.answer.ok, true, JSON.stringify(works));
  assert.equal(works.code, 0);
  assert.equal(works.answer.protocol, PROTOCOL);
  assert.match(works.answer.version, /^\d+\.\d+\.\d+$/);
  assert.match(works.answer.engine, /\d/);
  assert.deepEqual(works.left, [], "после себя ничего не оставила");
  // Windows — WebView2 нет, Linux — нет экрана; у macOS движок и экран есть всегда.
  const empty = mkdtempSync(join(tmpdir(), "ac-shell-"));
  const without = { win32: { WEBVIEW2_BROWSER_EXECUTABLE_FOLDER: empty }, linux: { DISPLAY: "", WAYLAND_DISPLAY: "" } }[process.platform];
  try {
    if (!without) return;
    const broken = await check(without);
    assert.equal(broken.code, 1);
    assert.equal(broken.answer.ok, false);
    assert.match(broken.answer.reason, process.platform === "linux" ? /^no display: / : /^no web engine: /);
    assert.deepEqual(broken.left, []);
  } finally { removeTestDir(empty); }
});

test("проверка программы: экран не отвечает вовсе — ответ в срок, код 1", { skip: skip || (process.platform !== "linux" && "зависший экран подставляется только на Linux"), timeout: 120_000 }, async () => {
  // Соединение принято, а ответа нет: программа зависла ещё до цикла событий.
  const screen = createNetServer(() => {});
  await new Promise((done) => screen.listen(0, "127.0.0.1", done));
  try {
    const { code, answer } = await check({ DISPLAY: `127.0.0.1:${screen.address().port - 6000}`, WAYLAND_DISPLAY: "", GDK_BACKEND: "x11" });
    assert.equal(code, 1);
    assert.equal(answer.ok, false);
    assert.match(answer.reason, /does not respond/);
  } finally { screen.close(); }
});

test("панель на другом протоколе: окно не открывается, в отчёте оба номера", { skip, timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ac-shell-"));
  try {
    writeFileSync(join(home, "host.mjs"), 'console.log(JSON.stringify({ do: "mismatch", protocol: 99 }));\n');
    const window = openWindow(home, showing(cleanEnv(home), home));
    assert.equal(await window.exited, 1);
    const [error] = window.events();
    assert.equal(error.event, "error");
    assert.match(error.message, new RegExp(`\\b${PROTOCOL}\\b.*\\b99\\b`));
  } finally { removeTestDir(home); }
});

/** Настоящая панель на временных данных; stop() — закрыть её и убрать папку. */
async function realPanel() {
  const home = mkdtempSync(join(tmpdir(), "ac-shell-"));
  const env = showing(cleanEnv(home), home);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: "en", consoles: "liver" }));
  await prepare(env);
  writeService(env);
  const service = setInterval(() => writeService(env), 5000);
  const secret = "shell-window-secret-0123456789abcdef";
  const server = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {}, accounts: fakeAccounts() });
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

test("настоящая панель: вход, заголовок с версией, скрытое и свёрнутое окно без запросов, обновление", { skip, timeout: 170_000 }, async () => {
  const panel = await realPanel();
  const { env, origin } = panel;
  let requests = [];
  panel.server.on("request", ({ url }) => { if (url.startsWith("/api/") && !isProbe(url)) requests.push(url); });
  const during = async (ms) => { requests = []; await wait(ms); return requests; };
  // Окно прячется не мгновенно (macOS сворачивает его с анимацией); дальше — три срока самого
  // частого опроса страницы (память, 5 с): неостановленный опрос в них попадёт.
  const quiet = async () => { await wait(6000); return during(15_000); };
  const window = openWindow(join(ROOT, "shell"), env);
  try {
    await window.seen(opened(origin), { ms: 90_000 });
    assert.match((await window.seen((event) => event.event === "title")).title, /Liver \d+\.\d{4}/, "заголовок — с версией");
    await wait(4000);   // загрузка страницы — разовые запросы
    assert.ok((await during(8000)).length > 0, "видимое окно опрашивает (негатив-контроль счёта)");
    await window.send("close");
    assert.deepEqual(await quiet(), [], "окно в трее — ни одного запроса");
    requests = [];
    await window.send("open");
    await wait(3000);
    assert.ok(requests.length > 0, "вернулось — сразу запросы");
    await window.send("minimize");
    assert.deepEqual(await quiet(), [], "свёрнутое окно — ни одного запроса");
    const before = window.events().length;
    await window.send("start");
    await window.seen(opened(origin), { from: before });
    await wait(2000);
    assert.ok((await during(8000)).length > 0, "второй запуск показал окно и вошёл заново");
    assert.deepEqual(window.events().filter((event) => ["error", "refused"].includes(event.event)), []);
    await window.send("quit");
    assert.equal(await window.exited, 0);
  } finally {
    await window.stop();
    await panel.stop();
  }
});

test("передача окна: упало через 2 с после показа, зависло, не может показать страницу, нет движка — об этом узнаёт Liver; чистый выход — не сбой", { skip, timeout: 300_000 }, async () => {
  const panel = await realPanel();
  const profile = join(panel.home, "liver-profile");
  const markFile = join(profile, "open.json");
  const mark = () => (existsSync(markFile) ? JSON.parse(readFileSync(markFile, "utf8")) : null);
  const runs = () => createWindowRuns({ profile, env: panel.env, version: mark()?.version ?? "", note: () => {} });
  const open = (options = {}, env = {}) => openShellWindow({ program: SHELL, folder: join(ROOT, "shell"), env: { ...panel.env, ...env }, settleMs: 1_000, profile, ...options });
  const command = (name) => open({}, { LIVER_TEST_COMMAND: name });
  const loads = () => (existsSync(panel.env.LIVER_TEST_REPORT) ? readFileSync(panel.env.LIVER_TEST_REPORT, "utf8").split("\n").filter((line) => line.includes(`"load"`)).length : 0);
  const until = async (what, ready) => { for (const limit = Date.now() + 60_000; !ready(); await wait(100)) assert.ok(Date.now() < limit, what); };
  const gone = (what) => until(what, () => !mark());
  try {
    // Упало: пока передающая программа смотрит — сразу, потом — следующим открытием по метке.
    const watched = open({ settleMs: 60_000 });
    await until("страница открылась", () => loads() === 1);
    await wait(2_000);
    process.kill(mark().pid, "SIGKILL");
    const fell = await watched;
    assert.equal(fell?.kind, "crash", JSON.stringify(fell));
    assert.equal(runs().ended().kind, "crash");

    // Зависший цикл событий: соединение принято, а команду никто не берёт.
    assert.equal(await open(), null);
    assert.equal(await command("open"), null, "живое окно команду берёт");
    const { pid } = mark();
    assert.equal(await command("hang"), null);
    const silent = await command("open");
    assert.match(silent?.reason ?? "ответило", /exit code 1/);
    process.kill(pid, "SIGKILL");
    assert.equal(runs().ended().pid, pid);

    // Чистый выход метку снимает; на Linux и macOS — и по просьбе системы, на Windows такой просьбы у процесса нет.
    assert.equal(await open(), null);
    assert.equal(await command("quit"), null);
    await gone("метка снята выходом");
    if (process.platform !== "win32") {
      assert.equal(await open({ hidden: true }), null, "значком — готово и без страницы");
      process.kill(mark().pid, "SIGTERM");
      await gone("метка снята просьбой завершиться");
    }

    // Страницу показать не в чем — причина, а не пустое окно.
    const breaking = open({ hidden: true, settleMs: 60_000 });
    await until("значок стоит", () => mark());
    assert.equal(await command("break"), null);
    const broke = await breaking;
    assert.deepEqual(broke, { reason: "test", kind: "unopened" });
    runs().count(broke); // программу могли завершить раньше её чистого выхода
    assert.equal(mark(), null, "записанная неудача второй раз не считается");

    // Движок пропал, а запускают значком: до первого показа страницы ещё далеко, но сказано сразу.
    if (process.platform === "win32") {
      const empty = join(panel.home, "no-engine");
      mkdirSync(empty);
      const missing = await open({ hidden: true }, { WEBVIEW2_BROWSER_EXECUTABLE_FOLDER: empty });
      assert.match(missing.reason, /^no web engine: /);
      assert.equal(missing.kind, "unopened");
    }
  } finally {
    const left = mark()?.pid;
    if (left) try { process.kill(left, "SIGKILL"); } catch { /* уже вышла */ }
    if (existsSync(join(profile, "window.log"))) console.log(readFileSync(join(profile, "window.log"), "utf8"));
    await panel.stop();
  }
});

/** ask — исполнить код на странице; expire() — сервер забыл сессию, пока страница не войдёт заново;
 *  lose(путь) — этот файл страницы не отдаётся, lose(null) — снова отдаётся; reads() — сколько раз окно читало страницу. Код теста на настоящей странице: её CSP не пускает eval, но пускает скрипт своего сервера —
 *  к unfinished.js дописан загрузчик, который просит их один за другим. */
function probePage(panel) {
  const scripts = [], answers = [];
  let waiting = null, number = 0, expired = false, lost = null, read = 0;
  const give = () => { if (waiting && scripts.length) { waiting.end(scripts.shift()); waiting = null; } };
  const [handle] = panel.server.listeners("request");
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
async function panelInWindow() {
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

test("настоящая панель: начатое держит страницу; отпущенная возвращается на то же место и открывает паузу", { skip, timeout: 200_000 }, async () => {
  const panel = await panelInWindow();
  const { ask, shown, freshLink } = panel;
  await freshLink();
  const window = panel.open();
  const close = async (match) => {
    const from = window.events().length;
    await window.send("close");
    return window.seen(match, { from });
  };
  const released = ({ event }) => event === "released";
  try {
    await window.seen(opened(panel.origin), { ms: 90_000 });
    await ask('location.hash = "#/new-agent"');
    assert.equal(await shown('.choice[data-engine="claude"]'), true, "мастер");
    await ask("document.querySelector('.choice[data-engine=\"claude\"]').click()");
    await close(({ event, by }) => event === "held" && by === "wizard");
    const from = window.events().length;
    await window.send("start");
    await window.seen(({ event }) => event === "held", { from });
    assert.equal(await ask("wizard.draft.engine"), "claude", "повторный запуск черновика не тронул");

    // Сервер забыл сессию: страница входит заново сама, черновик на месте. Сразу после входа программа
    // приняла бы просьбу за отказ — у неё десять секунд (RELOGIN_MIN_MS).
    await wait(10_000);
    await freshLink();
    const expired = window.events().length;
    panel.expire();
    await window.seen(({ event }) => event === "renew", { from: expired });
    assert.equal(await ask("(async () => { for (let i = 0; i < 50; i++) { try { await api('GET', '/api/state'); return 'in'; } catch { await new Promise((done) => setTimeout(done, 200)); } } return 'out'; })()"), "in", "сессия новая");
    assert.equal(await ask("wizard.draft.engine"), "claude", "страница та же");
    assert.equal(window.events().slice(expired).some(({ event }) => event === "load"), false);
    await ask('document.querySelector(".wz-cancel").click()');
    await ask('location.hash = "#/settings"');
    assert.equal(await shown('[data-card="deepseek"]'), true, "настройки");
    await wait(2000);   // карточки получают данные, и страница вырастает
    assert.equal(await ask("(scrollTo(0, 300), new Promise((done) => setTimeout(() => done(Math.round(scrollY)), 200)))"), 300);

    await close(released);
    await freshLink();
    let back = window.events().length;
    await window.send("open");
    await window.seen(opened(panel.origin), { from: back });
    if (!await shown('[data-card="deepseek"]')) assert.fail(`настройки не вернулись: ${JSON.stringify(await ask("[location.hash, document.visibilityState, routePath, Boolean(state), document.body.innerText.slice(0, 400)]"))}`);
    await wait(3000);
    assert.deepEqual(await ask("[location.hash, Math.round(scrollY)]"), ["#/settings", 300]);

    // Потерялся файл, который берёт этот раздел: страница перечитается и вернётся туда же.
    await close(released);
    await freshLink();
    back = window.events().length;
    panel.lose("/app-api.js");
    await window.send("open");
    await window.seen(opened(panel.origin), { from: back });
    const reads = panel.reads();
    panel.lose(null);
    for (const until = Date.now() + 15_000; panel.reads() === reads && Date.now() < until;) await wait(100);
    assert.equal(await shown('[data-card="deepseek"]'), true, "настройки после перечитывания");
    assert.equal(await ask("location.hash"), "#/settings");

    // «Пауза агентов…» из трея, когда страницы нет: окно выбора открывает сама страница.
    await close(released);
    await freshLink();
    back = window.events().length;
    await window.send("pause");
    await window.seen(opened(panel.origin), { from: back });
    assert.equal(await shown("dialog[open]"), true, "окно паузы");
    await close(({ event, by }) => event === "held" && by === "dialog");
  } finally {
    await window.stop();
    await panel.stop();
  }
});

test("«Нужно войти» и не открывшаяся панель: пустые — второй запуск входит, в трее страница отпускается; отдали потерянный скрипт — панель перечитывается сама, один раз", { skip, timeout: 200_000 }, async () => {
  const panel = await panelInWindow();
  const { link, origin, freshLink, lose, reads, shown } = panel;
  const used = `${origin}/login?code=used`;
  writeFileSync(link, used);
  const window = panel.open();
  const start = async () => {
    const from = window.events().length;
    await window.send("start");
    await window.seen(({ event, url }) => event === "load" && url === `${origin}/`, { from });
  };
  try {
    await window.seen(({ event, url }) => event === "load" && url === `${origin}/login`, { ms: 90_000 });
    let from = window.events().length;
    await window.send("close");
    await window.seen(({ event }) => event === "released", { from });
    from = window.events().length;
    await window.send("open");
    await window.seen(({ event, url }) => event === "load" && url === `${origin}/login`, { from });

    // Вошли, но без unfinished.js: панель не открылась, и держать её нечему.
    await freshLink();
    lose("/unfinished.js");
    await start();
    await freshLink();
    await start();
    // page-load.js ждёт потерянный скрипт и по кругу страницу не перечитывает; отдали — один раз.
    from = window.events().length;
    const before = reads();
    await wait(11_000);   // вход был больше десяти секунд назад (RELOGIN_MIN_MS)
    assert.equal(reads(), before, "скрипта нет — страница не перезагружается");
    lose(null);
    assert.equal(await shown(".agent-row"), true, "панель открылась");
    await wait(4000);
    assert.equal(reads(), before + 1, "перечитана один раз");
    assert.deepEqual(window.events().slice(from).filter(({ event }) => ["load", "login", "refused", "error", "server-gone"].includes(event)).map(({ event, url }) => [event, url]), [["load", `${origin}/`]], "для программы это та же панель, а не сбой");
    // Сессия кончилась сразу после перечитывания: оно не вход, и просьба войти — не отказ панели.
    await freshLink();
    from = window.events().length;
    panel.expire();
    await window.seen(({ event, url }) => event === "load" && url === `${origin}/`, { from });
    assert.equal(window.events().slice(from).some(({ event, url }) => event === "load" && url === "data:"), false, "без страницы «вход не принят»");
    assert.equal(await shown(".agent-row"), true, "панель после входа");
    assert.equal(await panel.ask("document.documentElement.dataset.liver"), "panel");
  } finally {
    await window.stop();
    await panel.stop();
  }
});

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

const UNFINISHED = readFileSync(join(ROOT, "web-panel", "public", "unfinished.js"), "utf8");

/** Сервер страницы теста: do(код) — исполнить на странице, told(имя) — что она рассказала. */
async function pageServer() {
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
  let server = createServer(handler);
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
    again: () => { next = null; server = createServer(handler); return new Promise((done) => server.listen(port, "127.0.0.1", done)); },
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
/** Процессы страницы этого окна: у каждой системы движок зовёт их по-своему. */
async function rendererPids() {
  const snapshots = createProcessSnapshots();
  try {
    const snapshot = await snapshots.take();
    const commands = snapshot.measure(snapshot.rows.map((row) => row.pid));
    return ofThisTest([...commands].filter(([, { command }]) => /WebKitWebProcess|com\.apple\.WebKit\.WebContent|msedgewebview2\.exe.*--type=renderer/.test(command ?? "")).map(([pid]) => pid));
  } finally { snapshots.close(); }
}

test("страница: чужие адреса, разрешения, загрузки, меню; сбой входа, сервера и страницы", { skip, timeout: 170_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ac-shell-"));
  const link = join(home, "link"), outside = join(home, "opened");
  const env = { ...showing(cleanEnv(home), home), SHELL_TEST_LINK: link, SHELL_TEST_OPENED: outside };
  const renderersBefore = await rendererPids();
  const page = await pageServer();
  const window = openWindow(join(ROOT, "tests", "fixtures", "shell"), env);
  const opensOutside = async (url) => {
    for (const until = Date.now() + 20_000; Date.now() < until; await wait(100)) if (existsSync(outside) && readFileSync(outside, "utf8").split("\n").includes(url)) return;
    throw new Error(`не ушло в браузер: ${url}`);
  };
  try {
    // Ссылки входа ещё нет — страница ошибки; «Попробовать снова» делает то же, что обновление.
    await window.seen((event) => event.event === "error");
    await window.seen((event) => event.event === "load" && event.url === "data:");
    writeFileSync(link, `${page.origin}/login?code=x`);
    await window.send("reload");
    await window.seen(opened(page.origin));
    assert.match(await page.heard("agent"), /LiverShell\/1 Electron\/0$/);

    // Новое окно WebKit пускает только по действию человека: здесь его заменяет просьба о паузе.
    const asPerson = async (script) => { await page.ask(`{ gesture = () => { ${script} }; return true; }`); await window.send("pause"); };
    await asPerson('window.open("https://example.com/?a=1&b=2")');
    await opensOutside("https://example.com/?a=1&b=2");
    await asPerson('document.getElementById("blank").click()');
    await opensOutside("https://example.com/?blank=1&x=2");
    page.do('location.href = "https://example.org/"');
    await opensOutside("https://example.org/");
    page.do('location.href = "/away"');
    await opensOutside("https://example.net/redirected");
    for (const url of ["file:///etc/hosts", "http://127.0.0.1:9/", "data:text/html,stranger"]) page.do(`location.href = ${JSON.stringify(url)}`);
    await wait(1500);
    assert.equal(await page.ask("location.origin"), page.origin, "чужой адрес окна не занял");
    assert.equal(readFileSync(outside, "utf8").trim().split("\n").length, 4, "file:, этот же компьютер и data: не открылись нигде");

    page.do('location.href = "https://no-browser.example/"');
    await wait(1000);
    assert.match(readFileSync(logOf(env.LIVER_TEST_REPORT), "utf8"), /^\S+ host: open: no program for web addresses$/m, "слова Node — в журнале окна");

    assert.match(await page.ask("Boolean((await navigator.mediaDevices.getUserMedia({ audio: true })).id)"), /^refused/, "микрофон");
    assert.match(await page.ask("navigator.clipboard.readText()"), /^refused/, "чтение буфера");
    assert.notEqual(await page.ask('typeof Notification === "undefined" ? "none" : Notification.requestPermission()'), "granted", "уведомления");
    // Копирование из консоли агента — запись в буфер по нажатию. На Windows просьба о паузе
    // нажатием не считается — там настоящая клавиша.
    const beforeCopy = page.told.length;
    if (process.platform === "win32") {
      await page.ask('{ document.getElementById("copy").focus(); return true; }');
      await promisify(execFile)(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(' ')"], { windowsHide: true, env: windowsPowerShellEnv() });
    } else await asPerson('document.getElementById("copy").click()');
    assert.equal(await page.heard("copied", { from: beforeCopy }), "written", "запись в буфер по нажатию");
    // У Windows и Linux вопрос показывает сам движок, и ответить на него некому.
    if (process.platform === "darwin") assert.equal(await page.ask('confirm("sure?")'), true, "confirm() доходит до окна");

    page.do('location.href = "/file"');
    await wait(1500);
    assert.deepEqual(page.downloads, ["/file"]);
    for (const dir of [home, join(home, "Downloads")]) assert.ok(!existsSync(join(dir, "liver-shell-download.bin")), "загрузка не сохранена");

    const menu = async (script, editable, selected) => {
      const from = window.events().length;
      page.do(script);
      const event = await window.seen((entry) => entry.event === "menu", { from });
      assert.deepEqual([event.editable, event.selected], [editable, selected], script);
    };
    const click = (id) => `document.getElementById("${id}").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))`;
    await menu(click("text"), false, false);
    await menu(`getSelection().selectAllChildren(document.getElementById("text")); ${click("text")}`, false, true);
    await menu(`getSelection().removeAllRanges(); ${click("field")}`, true, false);
    await menu(`document.getElementById("field").select(); ${click("field")}`, true, true);

    await window.send("nonsense");
    let from = page.told.length;
    await window.send("pause");
    assert.equal(await page.heard("pause", { from }), true);
    from = page.told.length;
    await window.send("close");
    assert.equal(await page.heard("visibility", { from }), "hidden");
    from = page.told.length;
    await window.send("open");
    assert.equal(await page.heard("visibility", { from }), "visible");

    // Сервер пропал: сторож дожидается трёх промахов и входит заново.
    let events = window.events().length;
    await page.stop();
    await window.seen((event) => event.event === "server-gone", { from: events, ms: 40_000 });
    await page.again();
    const revived = await window.seen((event) => event.event === "load" || event.event === "error", { from: events, ms: 40_000 });
    if (revived.event === "error" || revived.url === "data:") await window.send("reload");
    await window.seen(opened(page.origin), { from: events });

    // Процесс страницы упал — страница ошибки в новом WebView, затем обычный вход.
    events = window.events().length;
    const renderers = (await rendererPids()).filter((pid) => !renderersBefore.includes(pid));
    assert.ok(renderers.length > 0, "процесс страницы найден");
    for (const pid of renderers) process.kill(pid, "SIGKILL");
    await window.seen((event) => event.event === "load" && event.url === "data:", { from: events });
    events = window.events().length;
    await window.send("reload");
    await window.seen(opened(page.origin), { from: events });

    // Сервер принял запрос страницы и молчит — через срок страница ошибки, а не пустое окно.
    events = window.events().length;
    writeFileSync(link, `${page.origin}/hang`);
    await window.send("reload");
    assert.match((await window.seen((event) => event.event === "error", { from: events })).message, /timeout/);
    events = window.events().length;
    writeFileSync(link, `${page.origin}/login?code=x`);
    await window.send("reload");
    await window.seen(opened(page.origin), { from: events });

    page.do('location.href = "/liver-quit"');
    assert.equal(await Promise.race([window.exited, wait(20_000)]), 0, "страница попросила закрыть программу");
    assert.match(readFileSync(logOf(env.LIVER_TEST_REPORT), "utf8"), /^\d{4}-\d\d-\d\dT[\d:]{8}Z liver-shell: unknown command "nonsense"$/m, "сбой виден в журнале окна");
  } finally {
    await window.stop();
    await page.stop();
    rmSync(outside, { force: true });
    removeTestDir(home);
  }
});

test("сторож сервера: пропал сразу после первого входа — видно через секунды; пропал, пока страница открывалась, — после неё", { skip, timeout: 170_000 }, async () => {
  const gone = ({ event }) => event === "server-gone";
  for (const loading of [false, true]) {
    const home = mkdtempSync(join(tmpdir(), "ac-shell-"));
    const link = join(home, "link");
    const env = { ...showing(cleanEnv(home), home), SHELL_TEST_LINK: link, SHELL_TEST_OPENED: join(home, "opened") };
    const page = await pageServer();
    writeFileSync(link, `${page.origin}${loading ? "/hang" : "/login?code=x"}`);
    if (loading) page.ignoreProbes();
    const window = openWindow(join(ROOT, "tests", "fixtures", "shell"), env);
    try {
      if (loading) {
        await page.hanging();   // движок на медленной машине поднимается дольше самой паузы
        await wait(8000);   // больше одной пробы видимого окна
        assert.equal(window.events().some(gone), false, "пока страница открывается, заново не входит");
        page.unhang();
      }
      await window.seen(opened(page.origin));
      const from = window.events().length;
      if (!loading) page.ignoreProbes();
      await window.seen(gone, { from, ms: 25_000 });
    } finally {
      await window.stop();
      await page.stop();
      removeTestDir(home);
    }
  }
});

test("панель обновилась при открытом окне: об этом говорит любой вопрос, один раз, страница остаётся", { skip, timeout: 170_000 }, async () => {
  const told = ({ event }) => event === "mismatch";
  for (const [question, ask] of Object.entries({
    "ссылка": (page) => page.do('location.href = "https://example.org/"'),
    "сторож": (page) => page.ignoreProbes(),
  })) {
    const home = mkdtempSync(join(tmpdir(), "ac-shell-"));
    const link = join(home, "link"), updated = join(home, "updated");
    const env = { ...showing(cleanEnv(home), home), SHELL_TEST_LINK: link, SHELL_TEST_OPENED: join(home, "opened"), SHELL_TEST_UPDATED: updated };
    const page = await pageServer();
    writeFileSync(link, `${page.origin}/login?code=x`);
    const window = openWindow(join(ROOT, "tests", "fixtures", "shell"), env);
    try {
      await window.seen(opened(page.origin));
      await page.heard("agent");
      writeFileSync(updated, "");
      ask(page);
      assert.equal((await window.seen(told, { ms: 25_000 })).protocol, 99, question);
      page.do('location.href = "https://example.org/again"');
      await window.send("start");
      await wait(8000);   // дольше передышки сторожа
      assert.equal(window.events().filter(told).length, 1, `${question}: один раз`);
      assert.equal(await page.ask("location.origin"), page.origin, `${question}: страница на месте`);
      await window.send("quit");
      assert.equal(await window.exited, 0);
    } finally {
      await window.stop();
      await page.stop();
      removeTestDir(home);
    }
  }
});

test("запуск значком: сервер поднят, страницы и движка нет; открыли окно — вход по свежей ссылке", { skip, timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ac-shell-"));
  const link = join(home, "link");
  const env = { ...showing(cleanEnv(home), home), SHELL_TEST_LINK: link, SHELL_TEST_OPENED: join(home, "opened") };
  const page = await pageServer();
  writeFileSync(link, `${page.origin}/login?code=x`);
  const renderersBefore = await rendererPids();
  const window = openWindow(join(ROOT, "tests", "fixtures", "shell"), env, ["--hidden"]);
  try {
    await wait(6000);
    assert.deepEqual(window.events().filter(({ event }) => event !== "no-tray"), [], "ни входа страницы, ни ошибок");
    assert.deepEqual((await rendererPids()).filter((pid) => !renderersBefore.includes(pid)), [], "процессов страницы нет");
    console.log(`в трее после запуска: ${((await ownMemory([window.pid])).get(window.pid)?.bytes / 1024 / 1024).toFixed(1)} МБ`);
    await window.send("open");
    await window.seen(opened(page.origin));
    assert.ok((await rendererPids()).some((pid) => !renderersBefore.includes(pid)), "негатив-контроль: процесс страницы находится");
  } finally {
    await window.stop();
    await page.stop();
    removeTestDir(home);
  }
});

test("зависшая страница: «Обновить окно» с согласия человека открывает новую", { skip, timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ac-shell-"));
  const link = join(home, "link");
  const env = { ...showing(cleanEnv(home), home), SHELL_TEST_LINK: link, SHELL_TEST_OPENED: join(home, "opened") };
  const page = await pageServer();
  writeFileSync(link, `${page.origin}/login?code=x`);
  const before = await rendererPids();
  const window = openWindow(join(ROOT, "tests", "fixtures", "shell"), env);
  try {
    await window.seen(opened(page.origin));
    const stuck = (await rendererPids()).filter((pid) => !before.includes(pid));
    assert.ok(stuck.length > 0, "процесс страницы найден");
    await page.ask("{ window.before = true; return true; }");
    const told = page.told.length;
    page.do('tell("stuck", true).then(() => { for (;;); })');
    await page.heard("stuck", { from: told });
    await wait(300);
    // Скрипт не кончится никогда. Согласие за человека даёт проверочная копия.
    const from = window.events().length;
    await window.send("reload");
    await window.seen(({ event, by }) => event === "held" && by === "silent", { from });
    await window.seen(opened(page.origin), { from, ms: 45_000 });
    assert.equal(await page.ask("String(window.before)"), "undefined", "страница новая и отвечает");
    const alive = async () => (await rendererPids()).filter((pid) => stuck.includes(pid));
    for (const until = Date.now() + 20_000; Date.now() < until && (await alive()).length;) await wait(500);
    assert.deepEqual(await alive(), [], "зависшая процессор больше не ест");
  } finally {
    await window.stop();
    await page.stop();
    removeTestDir(home);
  }
});

test("окно в трее отпускает страницу, если ничего не потеряется; открыли — то же место; свёрнутое держит", { skip, timeout: 170_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ac-shell-"));
  const link = join(home, "link");
  const env = { ...showing(cleanEnv(home), home), SHELL_TEST_LINK: link, SHELL_TEST_OPENED: join(home, "opened") };
  const page = await pageServer();
  writeFileSync(link, `${page.origin}/login?code=x`);
  const before = await rendererPids();
  const window = openWindow(join(ROOT, "tests", "fixtures", "shell"), env);
  const close = async (match) => {
    const from = window.events().length;
    await window.send("close");
    return window.seen(match, { from });
  };
  const held = (by) => (event) => event.event === "held" && event.by === by;
  const released = (event) => event.event === "released";
  /** Открыть окно; true — страница входила заново. */
  const open = async () => {
    const from = window.events().length;
    await window.send("open");
    await wait(1000);
    return window.events().slice(from).some(opened(page.origin)) || window.events().slice(from).some(({ event }) => event === "login");
  };
  try {
    await window.seen(opened(page.origin));
    const ours = (await rendererPids()).filter((pid) => !before.includes(pid));
    assert.ok(ours.length > 0, "процесс страницы найден");
    const alive = async () => (await rendererPids()).filter((pid) => ours.includes(pid));
    await page.ask('{ document.body.style.height = "4000px"; history.replaceState(null, "", "#/agent/probe?x=1"); scrollTo(0, 700); return true; }');

    await page.ask('{ document.getElementById("field").focus(); return document.execCommand("insertText", false, "draft"); }');
    await close(held("field"));
    assert.equal(await open(), false, "страница та же");
    assert.match(await page.ask('document.getElementById("field").value'), /draft/);
    await page.ask('{ document.getElementById("field").value = "some text"; const dialog = document.createElement("dialog"); document.body.append(dialog); dialog.showModal(); return true; }');
    await close(held("dialog"));
    await open();
    await page.ask('{ document.querySelector("dialog").remove(); LiverUnfinished.during(fetch("/hang", { method: "POST" })); return true; }');
    await close(held("work"));
    await open();
    page.unhang();
    // Открывшаяся панель (метка app.js), которая не может ответить, — не пуста.
    await page.ask('{ document.documentElement.dataset.liver = "panel"; window.known = window.LiverUnfinished; window.LiverUnfinished = undefined; return true; }');
    await close(held("unknown"));
    await open();
    await page.ask('{ window.LiverUnfinished = window.known; window.draft = true; LiverUnfinished.page("draft", () => window.draft); return true; }');
    await close(held("draft"));

    // Второй запуск начатого не трогает; «Обновить окно» спрашивает человека (проверочной копии
    // ответить некому — она согласна) и входит заново.
    let asked = window.events().length;
    await window.send("start");
    await window.seen(held("draft"), { from: asked });
    await wait(1000);
    assert.equal(window.events().slice(asked).some(({ event }) => event === "login"), false);
    assert.equal(await page.ask("window.draft"), true, "страница та же");
    // Молчит — скрипт страницы стоит, как под вопросом confirm(): это не «ничего не начато».
    asked = window.events().length;
    const silent = page.told.length;
    page.do('tell("busy", true).then(() => { const until = Date.now() + 8000; while (Date.now() < until); })');
    await page.heard("busy", { from: silent });
    await wait(300);
    await window.send("start");
    await window.seen(held("silent"), { from: asked });
    assert.equal(window.events().slice(asked).some(({ event }) => event === "login"), false);
    assert.equal(await page.ask("window.draft"), true, "страница та же");
    asked = window.events().length;
    await window.send("reload");
    await window.seen(held("draft"), { from: asked });
    await window.seen(opened(page.origin), { from: asked });
    assert.equal(await page.ask("String(window.draft)"), "undefined", "страница новая");

    await page.ask('{ document.body.style.height = "4000px"; history.replaceState(null, "", "#/agent/probe?x=1"); scrollTo(0, 700); return true; }');
    const events = window.events().length;
    await window.send("minimize");
    await wait(6000);
    assert.deepEqual(window.events().slice(events).filter(({ event }) => event === "held" || event === "released"), [], "свёрнутое окно страницу держит и не спрашивает");
    await open();

    await close(released);
    for (const until = Date.now() + 15_000; Date.now() < until && (await alive()).length;) await wait(500);
    assert.deepEqual(await alive(), [], "процессов страницы нет");
    const from = window.events().length;
    await window.send("open");
    await window.seen(opened(page.origin), { from });
    assert.equal(await page.ask("location.hash"), "#/agent/probe?x=1");
    // У страницы теста высота — по команде: прокрутка ждёт, пока страница вырастет.
    await page.ask('{ document.body.style.height = "4000px"; document.body.append("грузилось"); return true; }');
    assert.equal(await page.ask("new Promise((done) => setTimeout(() => done(Math.round(scrollY)), 500))"), 700);

    // Повторный вход в ту же страницу прежнего места не возвращает.
    await page.ask('{ history.replaceState(null, "", "#/"); return true; }');
    const again = window.events().length;
    await window.send("reload");
    await window.seen(opened(page.origin), { from: again });
    assert.notEqual(await page.ask("location.hash"), "#/agent/probe?x=1");

    // «Пауза агентов…», когда страницы нет: окно открывается и получает просьбу.
    await close(released);
    const told = page.told.length;
    await window.send("pause");
    assert.equal(await page.heard("pause", { from: told }), true);
  } finally {
    await window.stop();
    await page.stop();
    removeTestDir(home);
  }
});
