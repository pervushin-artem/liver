// Страница в окне своей оболочки (shell/): что она держит и когда отпущена, потерянный вход и файлы, что ей можно и чего
// нет, сбои и зависание. Само окно — tests/test-shell-window.mjs; где идёт и как устроено — tests/helpers/shell-window.mjs.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { cleanEnv } from "./helpers/clean-machine.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { ROOT, logOf, opened, openWindow, pageServer, panelInWindow, rendererPids, showing, skip, wait } from "./helpers/shell-window.mjs";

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
