// Своя оболочка окна (shell/) в настоящем системном WebView: проверка программы, вход и обновление, скрытое и свёрнутое
// окно, второй запуск, передача окна, пропавший сервер, запуск значком. Страница в окне — tests/test-shell-page.mjs.
// Где идёт и как устроено — tests/helpers/shell-window.mjs.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { sandboxFix } from "../console-core/platform/linux-sandbox.mjs";
import { ownMemory } from "../console-core/platform/process-usage.mjs";
import { shellProgramIn } from "../console-core/platform/window-shell.mjs";
import { createWindowRuns } from "../console-core/window-runs.mjs";
import { openShellWindow } from "../desktop/handover.mjs";
import { PROTOCOL } from "../shell/host.mjs";
import { cleanEnv } from "./helpers/clean-machine.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { ROOT, SHELL, isProbe, logOf, opened, openWindow, pageServer, realPanel, rendererPids, showing, skip, wait } from "./helpers/shell-window.mjs";

/** `liver-shell --check`: код выхода, ответ и что осталось во временной папке. */
async function check(more = {}, program = SHELL) {
  const temp = mkdtempSync(join(tmpdir(), "ac-shell-"));
  try {
    const child = spawn(program, ["--check"], { env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, ...more }, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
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

// Ubuntu 24.04: пространства имён — только программам с профилем AppArmor. Запрет и профиль — на этой одноразовой машине.
const RESTRICTED = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
// Ubuntu новее 24.04 пускает сам bwrap — своим профилем: на время проверки его нет.
const BWRAP_PROFILE = "/etc/apparmor.d/bwrap-userns-restrict";
test("песочница страницы на Linux: системе нечем её дать — окна не будет, и причина названа; команды из «Настроек» это чинят", { skip: skip || (![RESTRICTED, "/etc/apparmor.d/abi/4.0"].every((path) => existsSync(path)) && "запрета AppArmor в этой системе нет"), timeout: 120_000 }, async () => {
  const before = readFileSync(RESTRICTED, "utf8").trim();
  const app = mkdtempSync(join(tmpdir(), "liver app "));
  const sudo = (...args) => execFileSync("sudo", args, { stdio: "inherit", windowsHide: true });
  const bwrapProfile = (how) => { if (existsSync(BWRAP_PROFILE)) sudo("apparmor_parser", how, BWRAP_PROFILE); };
  try {
    const program = shellProgramIn(join(app, "runtime", "shell", "1.0.0"));
    mkdirSync(dirname(program), { recursive: true });
    cpSync(SHELL, program);
    sudo("sysctl", "-q", "-w", "kernel.apparmor_restrict_unprivileged_userns=1");
    bwrapProfile("-R");
    const refused = await check({}, program);
    assert.equal(refused.code, 1);
    assert.match(refused.answer.reason, /^no page sandbox: .+/);
    execFileSync("sh", ["-c", sandboxFix(app, { read: (path) => (path === RESTRICTED ? "1" : "") }).join("\n")], { stdio: "inherit", windowsHide: true });
    const works = await check({}, program);
    assert.deepEqual([works.code, works.answer.ok], [0, true], JSON.stringify(works.answer));
  } finally {
    bwrapProfile("-r");
    sudo("sysctl", "-q", "-w", `kernel.apparmor_restrict_unprivileged_userns=${before}`);
    removeTestDir(app);
  }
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
    const log = existsSync(logOf(env.LIVER_TEST_REPORT)) ? readFileSync(logOf(env.LIVER_TEST_REPORT), "utf8") : "";
    assert.doesNotMatch(log, /^.*taskbar: .*$/m, "окно назвалось панели задач");
    // По этому имени рабочий стол Linux находит liver.desktop: значок и название окна.
    if (process.platform === "linux") assert.match(execFileSync("xwininfo", ["-root", "-tree"], { encoding: "utf8", windowsHide: true }), /\("liver" "Liver"\)/);
    // Без «Правки» в строке меню на macOS нет и Cmd+C, Cmd+V.
    const mac = (what) => execFileSync("osascript", ["-e", `tell application "System Events" to ${what} of (first process whose unix id is ${window.pid})`], { encoding: "utf8", windowsHide: true }).trim();
    if (process.platform === "darwin") {
      assert.match(mac("get name of menu bar items of menu bar 1"), /, Edit, Window$/);
      // Cmd+W — тот же пункт меню: убирает окно к значку, а программа живёт.
      assert.equal(mac("get count of windows"), "1");
      mac('click menu item "Close Window" of menu 1 of menu bar item "Window" of menu bar 1');
      for (const until = Date.now() + 5000; mac("get count of windows") !== "0";) { assert.ok(Date.now() < until, "окно не закрылось"); await wait(200); }
      await window.send("open");
    }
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
    // По этим сведениям разбирают окно, которое молчит: они и правда собираются.
    const why = await window.diagnose();
    for (const part of [/ GET \/login$/m, /"event":"load"/, /^== процессы движка:\n\d+ /m]) assert.match(why, part);
    console.log(why);
  } finally {
    await window.stop();
    await page.stop();
    removeTestDir(home);
  }
});
