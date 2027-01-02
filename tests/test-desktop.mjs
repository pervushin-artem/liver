// Программа Liver (desktop/): ссылка входа от open.mjs, запасной Node, меню трея и правки,
// куда пускать переходы окна, вход заново, значок запуска и закрытие программы
// (install/install-desktop.mjs). Без Electron: проверяются модули, которые он только вызывает;
// само окно — в tests/test-desktop-e2e.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { translator } from "../console-core/i18n.mjs";
import { desktopAppEnv, nodeChildEnv } from "../console-core/platform/programs.mjs";
import { shellProgramIn } from "../console-core/platform/window-shell.mjs";
import { nodeCommand, panelLoginUrl, parseLoginUrl } from "../desktop/panel-link.mjs";
import { SERVER_MISSES, SERVER_PROBE_HIDDEN_MS, SERVER_PROBE_MS, createServerWatch, probeDelay, serverAnswers } from "../console-core/server-watch.mjs";
import {
  QUIT_PATH, RELOGIN_PATH, RESTARTED_PATH, RETRY_URL, appMenuTemplate, contextTemplate, errorPage, externalUrl, isQuitRequest, isReloginRequest, navigationAction, permissionAllowed, trayTemplate,
} from "../desktop/tray-menu.mjs";
import { joinShortcuts } from "../desktop/shortcuts.mjs";
import { closeDesktopApp, desktopAppPids } from "../console-core/desktop-app.mjs";
import { electronBinary, installWindow, launcherPlan } from "../install/install-desktop.mjs";
import { appScripts } from "./helpers/page-scripts.mjs";

const source = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
// Код страницы целиком (app-*.js и корень app.js): для проверок «нигде на странице».
const appCode = () => appScripts().map((name) => source(`web-panel/public/${name}`)).join("\n");
const ru = translator("ru");
const en = translator("en");

test("ссылка входа — только адрес панели на петле, последняя в выводе", () => {
  assert.equal(parseLoginUrl("лишнее\nhttp://127.0.0.1:4310/login?code=abc_-9\n"), "http://127.0.0.1:4310/login?code=abc_-9");
  assert.equal(parseLoginUrl("http://evil.example/login?code=a"), null);
  assert.equal(parseLoginUrl("http://127.0.0.1:4310/login?code=a b"), null);
  assert.equal(parseLoginUrl(""), null);
});

function fakeRepo(body) {
  const repo = mkdtempSync(join(tmpdir(), "desktop-"));
  mkdirSync(join(repo, "web-panel"));
  writeFileSync(join(repo, "web-panel", "open.mjs"), body);
  return repo;
}

test("панель отдаёт ссылку — она и открывается; без ссылки — понятная ошибка на языке панели", async () => {
  const ok = fakeRepo('if (!process.argv.includes("--print-url")) process.exit(3); console.log("http://127.0.0.1:4310/login?code=xyz");');
  const bad = fakeRepo('console.error("На порту отвечает не панель"); process.exit(1);');
  const silent = fakeRepo("process.exit(4);");
  const home = mkdtempSync(join(tmpdir(), "desktop-home-"));
  try {
    const env = { ...process.env, LIVER_NODE: process.execPath, AGENT_CONSOLE_HOME: home };
    assert.equal(await panelLoginUrl({ repo: ok, env }), "http://127.0.0.1:4310/login?code=xyz");
    await assert.rejects(panelLoginUrl({ repo: bad, env }), /не панель/);
    await assert.rejects(panelLoginUrl({ repo: silent, env }), /^Error: open\.mjs exited with code 4/, "язык не выбран — по-английски");
    writeFileSync(join(home, "settings.json"), JSON.stringify({ language: "ru" }));
    await assert.rejects(panelLoginUrl({ repo: silent, env }), /open\.mjs завершился с кодом 4/);
    // Нет системного Node — запасной вариант: сам Electron в режиме Node.
    const fallback = await panelLoginUrl({ repo: ok, env: { ...env, LIVER_NODE: "нет-такого-node-liver" }, electronPath: process.execPath });
    assert.equal(fallback, "http://127.0.0.1:4310/login?code=xyz");
    assert.deepEqual(nodeCommand({ electronPath: "e.exe", env: {} }), { program: "node", fallback: { program: "e.exe", env: { ELECTRON_RUN_AS_NODE: "1" } } });
  } finally {
    for (const dir of [ok, bad, silent, home]) removeTestDir(dir);
  }
});

test("ELECTRON_RUN_AS_NODE не доходит до программы Liver: только детям-Node, когда сама — Electron", async () => {
  const leaked = { PATH: "x", ELECTRON_RUN_AS_NODE: "1" };
  assert.deepEqual(desktopAppEnv(leaked), { PATH: "x" });
  assert.deepEqual(nodeChildEnv(leaked, { electron: false }), { PATH: "x" }, "под настоящим Node переменная лишняя");
  assert.deepEqual(nodeChildEnv({ PATH: "x" }, { electron: true }), { PATH: "x", ELECTRON_RUN_AS_NODE: "1" }, "сервер на Electron без системного Node");
  const { openDesktopApp, startServerProcess } = await import("../web-panel/open-panel.mjs");
  const calls = [];
  const spawnImpl = (program, args, options) => { calls.push({ program, args, options }); return { unref() {} }; };
  openDesktopApp({ platform: "linux", spawnImpl, env: leaked });
  assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, undefined, "окно запускается окном, а не Node");
  startServerProcess(leaked, { spawnImpl });
  assert.equal(calls[1].program, process.execPath);
  assert.equal(calls[1].options.env.ELECTRON_RUN_AS_NODE, undefined, "тесты идут под Node — переменная убрана");
  // Все запуски процессов Node этой программы и Electron — через эти функции.
  assert.match(source("web-panel/restart-launch.mjs"), /const childEnv = nodeChildEnv\(env\);/);
  assert.match(source("web-panel/restart-launch.mjs"), /env: windowsPowerShellEnv\(childEnv\)/);
  assert.match(source("console-core/supervisor.mjs"), /env: nodeChildEnv\(scrubbedEnv\(env\)\)/);
  assert.match(source("console-core/supervisor.mjs"), /windowsPowerShellEnv\(desktopAppEnv\(scrubbedEnv\(env\)\)\)/);
});

test("меню трея: открыть, обновить, пауза агентов, закрыть — на языке панели; автозапуска нет", () => {
  const calls = [];
  const actions = { open: () => calls.push("open"), reload: () => calls.push("reload"), pause: () => calls.push("pause"), quit: () => calls.push("quit") };
  const items = trayTemplate(actions, ru).filter((i) => i.label);
  assert.deepEqual(items.map((i) => i.label), ["Открыть панель", "Обновить окно", "Пауза агентов…", "Закрыть программу (агенты продолжат работать)"]);
  assert.deepEqual(trayTemplate(actions, en).filter((i) => i.label).map((i) => i.label), ["Open panel", "Reload window", "Pause agents…", "Close the app (agents keep running)"]);
  for (const item of items) item.click();
  assert.deepEqual(calls, ["open", "reload", "pause", "quit"]);
});

test("правка: меню программы на macOS (Cmd+C/V, «Завершить»), меню правой кнопки — везде", () => {
  const [app, edit, window, ...rest] = appMenuTemplate("darwin", { t: en });
  assert.deepEqual([app, edit, rest], [{ role: "appMenu" }, { role: "editMenu" }, []]);
  assert.deepEqual(window, { label: "Window", submenu: [{ role: "minimize", label: "Minimize" }, { role: "close", label: "Close Window" }] }, "Cmd+M и Cmd+W");
  for (const platform of ["win32", "linux"]) assert.equal(appMenuTemplate(platform, { t: en }), null);
  const roles = (params) => contextTemplate(params, en).filter((i) => i.role).map((i) => `${i.role}${i.enabled === false ? "-" : ""}`);
  assert.deepEqual(roles({ isEditable: true, selectionText: "abc" }), ["cut", "copy", "paste", "selectAll"]);
  assert.deepEqual(roles({ isEditable: true, selectionText: "" }), ["cut-", "copy-", "paste", "selectAll"]);
  assert.deepEqual(roles({ isEditable: false, selectionText: "abc" }), ["copy", "selectAll"]);
  assert.deepEqual(roles({ isEditable: false, selectionText: "" }), ["selectAll"]);
  assert.deepEqual(contextTemplate({ isEditable: true, selectionText: "x" }, ru).filter((i) => i.label).map((i) => i.label), ["Вырезать", "Копировать", "Вставить", "Выделить всё"]);
  const main = source("desktop/main.mjs");
  assert.match(main, /contents\.on\("context-menu", \(_event, params\) => \{\s*Menu\.buildFromTemplate\(contextTemplate\(params, t\)\)\.popup/);
  assert.match(main, /Menu\.setApplicationMenu\(menu \? Menu\.buildFromTemplate\(menu\) : null\)/);
  assert.match(main, /app\.on\("before-quit", \(\) => \{ quitting = true; \}\)/, "macOS: Dock → «Завершить» и выход из системы закрывают окно");
  // Консоль агента: Cmd+C на macOS — как Ctrl+C с выделением.
  assert.match(source("web-panel/public/terminals.js"), /const copyKey = \(e\.ctrlKey \|\| \(mac && e\.metaKey\)\)/);
});

test("наружу — только https, http не на этот компьютер, tg и mailto; прочее молча нет", () => {
  const origin = "http://127.0.0.1:4310";
  for (const url of ["https://github.com/x", "http://example.com/a", "tg://resolve?domain=bot", "mailto:a@b.c"]) {
    assert.equal(navigationAction(url, origin), "external", url);
    assert.ok(externalUrl(url), url);
  }
  for (const url of ["file:///tmp/doc.pdf", "about:blank", "data:text/html,<b>x</b>", "javascript:alert(1)", "ms-settings:privacy", "vscode://x", "http://127.0.0.1:9999/", "http://localhost:3000/", "http://[::1]:80/", "не адрес"]) {
    assert.equal(navigationAction(url, origin), "deny", url);
    assert.equal(externalUrl(url), null, url);
  }
  assert.equal(navigationAction(`${origin}/#/disk`, origin), "panel");
  assert.equal(navigationAction(`${origin}/#/disk`, null), "deny", "панель ещё не открыта — чужой адрес");
  assert.equal(navigationAction(RETRY_URL, origin), "retry");
  assert.equal(navigationAction(`${origin}${RELOGIN_PATH}`, origin), "relogin");
  assert.equal(navigationAction(`${origin}${QUIT_PATH}`, origin), "quit");
  const main = source("desktop/main.mjs");
  assert.match(main, /setWindowOpenHandler\(\(\{ url \}\) => \{\s*const target = externalUrl\(url\);\s*if \(target\) openOutside\(target\);\s*return \{ action: "deny" \};/);
  // Окно с правами администратора (Windows) открывает ссылку через Проводник: браузер — без прав.
  assert.match(main, /function openOutside\(target\) \{\s*if \(!target\) return;\s*if \(!elevatedWindow\) \{ shell\.openExternal\(target\); return; \}\s*openUrl\(target\)\.then\(\(opened\) => \{ if \(!opened\) shell\.openExternal\(target\); \}\);/);
  assert.doesNotMatch(main, /openExternal\(url\)/, "в браузер уходит только проверенный адрес");
  // Подключение ChatGPT в программе — без пустого окна about:blank в браузере.
  assert.match(source("web-panel/public/app-state.js"), /const tab = IN_LIVER_APP \? null : window\.open\("about:blank", "_blank"\);/);
});

test("разрешения: только запись в буфер и только самой панели; микрофон, камера и прочее — никому", () => {
  const origin = "http://127.0.0.1:4310";
  assert.equal(permissionAllowed("clipboard-sanitized-write", `${origin}/#/agents`, origin), true);
  assert.equal(permissionAllowed("clipboard-sanitized-write", origin, origin), true, "проверка разрешения приходит с источником, без пути");
  for (const permission of ["media", "microphone", "camera", "notifications", "clipboard-read", "geolocation", "openExternal", "fullscreen", "pointerLock"]) {
    assert.equal(permissionAllowed(permission, `${origin}/`, origin), false, permission);
  }
  for (const url of ["https://evil.example/", "http://127.0.0.1:9999/", "data:text/html,x", "", undefined]) {
    assert.equal(permissionAllowed("clipboard-sanitized-write", url, origin), false, String(url));
  }
  assert.equal(permissionAllowed("clipboard-sanitized-write", `${origin}/`, null), false, "панель ещё не открыта");
  const main = source("desktop/main.mjs");
  assert.match(main, /setPermissionRequestHandler\(\(_contents, permission, callback, details\) => \{\s*callback\(permissionAllowed\(permission, details\?\.requestingUrl, origin\)\);/);
  assert.match(main, /setPermissionCheckHandler\(\(_contents, permission, requestingOrigin\) => permissionAllowed\(permission, requestingOrigin, origin\)\)/);
  assert.match(main, /contents\.on\("will-redirect", \(event, url\) => \{\s*if \(navigationAction\(url, origin\) !== "panel"\) event\.preventDefault\(\);/, "переадресация на чужой адрес не открывается");
});

test("сессия умерла — программа входит заново: второй запуск, ответ 401, перезапуск сервера", async () => {
  const origin = "http://127.0.0.1:4310";
  assert.equal(isReloginRequest(`${origin}${RELOGIN_PATH}`, origin), true);
  assert.equal(isReloginRequest(`https://evil.example${RELOGIN_PATH}`, origin), false);
  assert.equal(isReloginRequest(`http://127.0.0.1:9999${RELOGIN_PATH}`, origin), false, "другой порт — не панель");
  const main = source("desktop/main.mjs");
  assert.match(main, /app\.on\("second-instance", [^\n]+\r?\n[^\n]+\r?\n  if \(!argv\.includes\("--hidden"\)\) \{ asked = true; show\(\); \}\r?\n  load\(\);\r?\n\}\)/, "ярлык «Liver» при открытой программе — свежий вход; копия автозапуска окно не показывает");
  // Права администратора на Windows (console-core/elevation.mjs): через задачу — до замка «одна
  // копия» (иначе копия с правами стала бы второй), проверочная копия задачи не трогает.
  assert.match(main, /const viaTask = process\.argv\.includes\(VIA_TASK_ARG\);\r?\nif \(viaTask && !testReport\) noteStartedByTask\(\{ appDir: here, hidden \}\);\r?\nconst relaunched = !testReport && relaunchThroughTask\(\{ appDir: here, viaTask, hidden, log: [^\n]+\);\r?\nconst primary = !relaunched && app\.requestSingleInstanceLock\(\{ testCommand \}\);\r?\nif \(!primary\) app\.quit\(\);/);
  assert.ok(main.indexOf("const testReport") < main.indexOf("const relaunched"));
  assert.match(main, /else if \(action === "relogin"\) relogin\(\);/);
  const app = appCode();
  assert.ok(source("web-panel/public/page-load.js").includes(`location.assign("${RELOGIN_PATH}")`), "страница просит войти заново тем же адресом");
  assert.match(app, /if \(response\.status === 401 && session === sessionNumber\) relogin\(\);/);
  assert.doesNotMatch(app, /Sign-in required/, "текст о входе — от сервера, на языке панели");
  // Перезапуск без браузера и с повторным запуском программы — tests/test-restart.mjs.
  const { openDesktopApp } = await import("../web-panel/open-panel.mjs");
  const calls = [];
  openDesktopApp({ platform: "linux", spawnImpl: (program, args, options) => { calls.push({ program, args, options }); return { unref() {} }; } });
  assert.equal(calls[0].program, electronBinary(join(import.meta.dirname, "..", "desktop"), "linux"));
  assert.deepEqual(calls[0].args, [join(import.meta.dirname, "..", "desktop")]);
  assert.equal(calls[0].options.detached, true, "программа живёт отдельно от ярлыка");
});

test("страница не загрузилась или окно упало — страница ошибки с кнопкой «Попробовать снова»", () => {
  const page = decodeURIComponent(errorPage("сбой <script>x</script>", ru).replace(/^data:text\/html;charset=utf-8,/, ""));
  assert.match(page, /<h2>Панель не открылась<\/h2>/);
  assert.ok(page.includes(`href="${RETRY_URL}"`));
  assert.match(page, />Попробовать снова</);
  assert.ok(page.includes("&lt;script&gt;") && !page.includes("<script>"), "текст ошибки не становится разметкой");
  assert.match(decodeURIComponent(errorPage("x", en)), /The panel did not open/);
  const main = source("desktop/main.mjs");
  assert.match(main, /contents\.on\("did-fail-load"/);
  assert.match(main, /contents\.on\("render-process-gone"/);
});

test("«Остановить → Всё» закрывает программу: страница панели переходит на QUIT_PATH, чужие адреса — нет", () => {
  const origin = "http://127.0.0.1:4310";
  assert.equal(isQuitRequest(`${origin}${QUIT_PATH}`, origin), true);
  assert.equal(isQuitRequest(`http://127.0.0.1:9999${QUIT_PATH}`, origin), false, "другой порт — не панель");
  assert.equal(isQuitRequest(`https://evil.example${QUIT_PATH}`, origin), false);
  assert.equal(isQuitRequest(`${origin}/`, origin), false);
  assert.equal(isQuitRequest(`${origin}${QUIT_PATH}`, null), false, "панель ещё не открыта");
  assert.match(source("desktop/main.mjs"), /if \(action === "quit"\) \{ quitting = true; app\.quit\(\); \}/);
  assert.ok(source("web-panel/public/app-lifecycle.js").includes(`location.assign("${QUIT_PATH}")`), "страница просит тем же адресом");
});

test("значок запуска: ярлык на Windows, Liver.app на macOS, пункт меню на Linux; автозапуска нет", () => {
  const win = launcherPlan({ repo: "C:/r", platform: "win32", desktopDir: "C:/D" });
  assert.equal(win.kind, "shortcut");
  assert.equal(win.path, join("C:/D", "Liver.lnk"));
  assert.equal(win.target, electronBinary(join("C:/r", "desktop"), "win32"));
  assert.match(win.target, /electron\.exe$/);
  assert.equal(win.args, `"${join("C:/r", "desktop")}"`);
  const mac = launcherPlan({ repo: "/r/it's", platform: "darwin", home: "/h" });
  assert.equal(mac.path, join("/h", "Applications", "Liver.app"));
  assert.equal(mac.link, join("/h", "Desktop", "Liver.app"), "и значок на рабочем столе");
  assert.match(mac.info, /<key>CFBundleExecutable<\/key><string>Liver<\/string>/);
  const quoted = "'" + join("/r/it's", "desktop").replaceAll("'", "'\\''") + "'";
  assert.ok(mac.content.includes(quoted), "кавычка в пути экранирована для sh");
  assert.match(mac.content, /Electron\.app[\\/]Contents[\\/]MacOS[\\/]Electron/);
  const linux = launcherPlan({ repo: "/r/a b", platform: "linux", home: "/h" });
  assert.equal(launcherPlan({ repo: "/r", platform: "linux", home: "/h", desktopDir: "/h/Стол" }).desktopPath, join("/h/Стол", "liver.desktop"), "и на рабочем столе");
  assert.equal(linux.path, join("/h", ".local", "share", "applications", "liver.desktop"));
  assert.match(linux.content, /^\[Desktop Entry\]\n/);
  assert.match(linux.content, /\nExec="[^"\n]*electron" "[^"\n]*a b[^"\n]*desktop"\n/);
  assert.match(linux.content, /\nComment=Agent panel\n/, "описание по-английски…");
  assert.match(linux.content, /\nComment\[ru\]=Панель агентов\n/, "…и на остальных языках: меню выберет язык системы");
  for (const plan of [win, mac, linux]) assert.doesNotMatch(JSON.stringify(plan), /[Ss]tartup|autostart|Login ?Items/);
});

test("закрыть программу Liver: Electron и новое окно только этой папки, ждать, пока выйдет", async () => {
  const appDir = join(tmpdir(), "liver-app", "desktop");
  const exe = electronBinary(appDir, process.platform);
  let running = [
    { pid: 11, command: exe },
    { pid: 12, command: process.platform === "win32" ? exe.toUpperCase() : `${exe} --type=renderer` },
    { pid: 13, command: electronBinary(join(tmpdir(), "other", "desktop"), process.platform) },
    { pid: 14, command: `${exe}-not-it` },
    { pid: 15, command: shellProgramIn(join(tmpdir(), "liver-app", "runtime", "shell", "0.1.0")) },
    { pid: 16, command: shellProgramIn(join(tmpdir(), "other", "runtime", "shell", "0.1.0")) },
  ];
  const list = () => running;
  assert.deepEqual(desktopAppPids({ appDir, list }), [11, 12, 15]);
  const killed = [];
  const logs = [];
  const result = await closeDesktopApp({ appDir, list, kill: (pid) => { killed.push(pid); running = running.filter((p) => p.pid !== pid); }, log: (line) => logs.push(line), waitMs: 1000 });
  assert.deepEqual(result, { closed: [11, 12, 15], left: [] });
  assert.deepEqual(killed, [11, 12, 15]);
  assert.equal(logs.length, 1);
  assert.deepEqual(await closeDesktopApp({ appDir, list: () => [{ pid: 21, command: exe }], kill: () => {}, waitMs: 300 }), { closed: [21], left: [21] }, "не вышла — сказано, кто остался");
  assert.deepEqual(await closeDesktopApp({ appDir, list: () => [] }), { closed: [], left: [] });
});

test("панель открывается только в программе Liver: нет программы — ошибка, браузер — только по --browser", async () => {
  const { launchTarget } = await import("../web-panel/open-panel.mjs");
  assert.equal(launchTarget({ argv: [], appInstalled: true }), "app");
  assert.equal(launchTarget({ argv: [], appInstalled: false }), "missing", "не тихий переход в браузер");
  assert.equal(launchTarget({ argv: ["--browser"], appInstalled: true }), "browser", "браузер — по просьбе");
  assert.equal(launchTarget({ argv: ["--no-browser"], appInstalled: true }), "none", "автозапуск ничего не открывает");
});

test("проверочная копия программы на экран не выходит: ни при запуске, ни вторым запуском", () => {
  const main = source("desktop/main.mjs");
  assert.match(main, /function show\(\) \{\s+if \(!win \|\| !mayShow\) return;/);
  assert.ok(main.includes('const mayShow = !testReport || process.env.LIVER_TEST_SHOW === "1";'), "показывают её только нарочно");
  assert.ok(main.includes('const testCommand = testReport ? process.env.LIVER_TEST_COMMAND || "" : "";'), "команды — только проверочной копии");
  assert.match(main, /if \(testReport && data\?\.testCommand\)/);
  assert.match(main, /ready-to-show", \(\) => \{ if \(!hidden\) show\(\); \}/, "окно показывает только show()");
  assert.equal((main.match(/win\.show\(\)/g) ?? []).length, 1, "win.show() — только внутри show()");
});

// Mac: удалить Liver можно из меню программы — агенты и автозапуск
// останавливаются до удаления папки программы, данные остаются.
test("Mac: «Удалить Liver…» в меню программы, только у установки из пакета", async () => {
  const { macUninstallCommand } = await import("../desktop/tray-menu.mjs");
  const t = (key) => key;
  const uninstall = () => {};
  const items = appMenuTemplate("darwin", { t, uninstall })[0].submenu;
  assert.ok(items.some((i) => i.label === "desktop.menu.uninstall" && i.click === uninstall));
  assert.ok(items.some((i) => i.role === "quit"), "Завершить в меню осталось");
  assert.equal(appMenuTemplate("win32", { t, uninstall }), null);
  const packaged = (p) => p.endsWith("/node");
  const [bin, args] = macUninstallCommand({ program: "/Applications/Liver/app", node: "/Applications/Liver/app/runtime/node/bin/node", exists: packaged });
  assert.equal(bin, "/bin/sh");
  assert.match(args[1], /uninstall\.mjs.*&& rm -rf "\$2"/, "папка удаляется, только если остановилось");
  assert.deepEqual(args.slice(3, 5), ["/Applications/Liver/app/runtime/node/bin/node", "/Applications/Liver/app"]);
  assert.equal(macUninstallCommand({ program: "/src/liver", node: "/src/liver/runtime/node/bin/node", exists: () => true }), null, "копия из git");
  assert.equal(macUninstallCommand({ program: "/src/liver", node: "/x/node", exists: () => false }), null, "без своего Node");
});

test("сервер панели пропал — программа поднимает его заново и входит; нарочно остановленный — нет", async () => {
  let now = 0;
  let up = false;
  let stopped = false;
  let idle = true;
  let origin = "http://127.0.0.1:47821";
  const revived = [];
  const watch = createServerWatch({ origin: () => origin, probe: async () => up, idle: () => idle, stopped: () => stopped, revive: async () => { revived.push(now); }, now: () => now, cooldownMs: 60_000 });
  up = true;
  assert.equal(await watch.tick(), "ok");
  up = false;
  for (let i = 1; i < SERVER_MISSES; i++) assert.equal(await watch.tick(), "miss", "один пропуск — ещё не повод");
  assert.equal(await watch.tick(), "revived");
  assert.deepEqual(revived, [0]);
  for (let i = 0; i < SERVER_MISSES * 2; i++) { now += 5000; await watch.tick(); }
  assert.equal(revived.length, 1, "после попытки — пауза, окно не перезагружается каждые 15 с");
  now += 60_000;
  for (let i = 0; i < SERVER_MISSES; i++) await watch.tick();
  assert.equal(revived.length, 2);
  now += 120_000;
  stopped = true;
  for (let i = 0; i < SERVER_MISSES * 2; i++) assert.equal(await watch.tick(), "skip", "метка «остановлен нарочно» — сервер не поднимается сам");
  stopped = false; idle = false;
  assert.equal(await watch.tick(), "skip", "пока идёт вход — не мешать");
  idle = true; origin = null;
  assert.equal(await watch.tick(), "skip", "панель ещё не открывалась");
  assert.equal(revived.length, 2);
});

test("сторож: отвечает ли сервер — по настоящему соединению; «остановлен нарочно» — метка сервера; перезапуск прошёл — вход всегда", async () => {
  const { createServer } = await import("node:http");
  const server = createServer((_req, res) => { res.writeHead(400); res.end(); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal(await serverAnswers(base), true, "любой ответ — сервер жив");
  await new Promise((r) => server.close(r));
  assert.equal(await serverAnswers(base), false, "порт закрыт — сервера нет");
  const origin = "http://127.0.0.1:4000";
  assert.equal(navigationAction(`${origin}${RESTARTED_PATH}`, origin), "restarted");
  assert.equal(navigationAction(`http://evil.example${RESTARTED_PATH}`, origin), "external", "чужой адрес — не сообщение панели");
  const app = source("web-panel/public/app-lifecycle.js");
  assert.ok(app.includes(`location.assign("${RESTARTED_PATH}")`), "новый сервер ответил — страница просит войти");
  const main = source("desktop/main.mjs");
  assert.match(main, /else if \(action === "restarted"\) \{ note\(\{ event: "restarted" \}\); load\(\); \}/, "без защиты RELOGIN_MIN_MS: та — для 401");
  assert.match(main, /createServerWatch\(\{ origin: \(\) => origin, idle: \(\) => !loading, stopped: \(\) => Boolean\(activeStopMark\(new URL\(origin\)\.port, \{ startTimeOf: startTimeInBackground \}\)\), revive: \(\) => load\(\)/, "метку ставит сервер и переезд — и «Остановить» во вкладке браузера тоже; поднимает тем же входом, что при запуске (open.mjs)");
});

test("окно в трее или свёрнуто — страница скрыта и не работает; сторож сервера спрашивает реже, показали — сразу", () => {
  assert.equal(probeDelay(true), SERVER_PROBE_MS);
  assert.equal(probeDelay(false), SERVER_PROBE_HIDDEN_MS);
  assert.ok(SERVER_PROBE_HIDDEN_MS >= 10 * SERVER_PROBE_MS, "в трее — заметно реже");
  const main = source("desktop/main.mjs");
  assert.match(main, /nodeIntegration: false, backgroundThrottling: true \}/, "скрытая страница притормаживается");
  assert.match(main, /let pageDeferred = hidden && !testReport;/, "запуск в трее — без страницы; проверочная копия — как открытое окно");
  assert.match(main, /origin = new URL\(url\)\.origin;\s*if \(pageDeferred\) return;/, "сервер поднимается сразу, страница — нет");
  assert.match(main, /win\.focus\(\);\s*if \(pageDeferred\) \{ pageDeferred = false; load\(\); \}/, "первый показ — вход по свежей ссылке");
  assert.match(main, /win\.on\("close", \(event\) => \{ if \(!quitting\) \{ event\.preventDefault\(\); win\.hide\(\); \} \}\);/, "закрыть окно — убрать в трей (hide): страница становится скрытой");
  assert.match(main, /const shown = \(\) => !mayShow \|\| Boolean\(win && !win\.isDestroyed\(\) && win\.isVisible\(\) && !win\.isMinimized\(\)\);/);
  assert.match(main, /timer = setTimeout\(probe, probeDelay\(shown\(\)\)\);/, "срок — по тому, видно ли окно");
  assert.match(main, /for \(const event of \["show", "restore"\]\) win\.on\(event, \(\) => \{ probe\(\); \}\);/, "показали — проверка сразу");
  assert.doesNotMatch(main, /setInterval\(/, "в программе нет опросов, которые тикают сами по себе");
});

test("установщик ставит программу окна сразу; не вышло — говорит почему и установку не валит", async () => {
  const run = async (result) => {
    const said = [];
    let asked = null;
    const state = await installWindow({ ensure: async (options) => { asked = options; return result; }, log: (line) => said.push(line) });
    assert.ok(asked.signal instanceof AbortSignal, "срок есть");
    return [state, said.length, said.at(-1)];
  };
  for (const state of ["ready", "unchecked", "unsupported", "busy"]) assert.deepEqual((await run({ state })).slice(0, 2), [state, 1]);
  const [state, lines, last] = await run({ state: "failed", reason: "download", detail: "ENOTFOUND" });
  assert.deepEqual([state, lines], ["failed", 2]);
  assert.ok(last.includes("download: ENOTFOUND"));
  assert.ok((await run({ state: "cancelled" }))[2].includes("cancelled"));
});

test("ярлыки Liver на Windows получают имя окна на панели задач: только свои, один раз, сбой не мешает", () => {
  const desktop = "C:\\Users\\x\\Desktop";
  const pinned = "C:\\Users\\x\\Roaming\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar";
  const program = "C:\\Liver\\app\\desktop\\node_modules\\electron\\dist\\electron.exe";
  const appDir = "C:\\Liver\\app\\desktop";
  const own = { target: program.toUpperCase(), args: `"${appDir}"`, icon: "i", description: "d" };
  const links = {
    [`${desktop}\\Liver.lnk`]: own,
    [`${desktop}\\Чужая копия.lnk`]: { ...own, args: '"D:\\Liver\\app\\desktop"' },
    [`${desktop}\\Другое.lnk`]: { target: "C:\\other.exe" },
    [`${pinned}\\Liver.LNK`]: { ...own, args: appDir },
  };
  const written = [];
  const logged = [];
  let refuse = "";
  const run = () => joinShortcuts({
    app: { getPath: (name) => (name === "desktop" ? desktop : "C:\\Users\\x\\Roaming") }, appDir, program, taskbar: { id: "Liver.Panel.1" }, log: (line) => logged.push(line),
    shell: {
      readShortcutLink: (path) => { if (!links[path]) throw new Error("не ярлык"); return links[path]; },
      writeShortcutLink: (path, how, fields) => { if (path === refuse) throw new Error("занят"); written.push([path, how]); links[path] = fields; return true; },
    },
    list: (folder) => {
      if (folder.endsWith("Programs")) throw new Error("закрыта");
      return [...Object.keys(links).filter((path) => path.startsWith(`${folder}\\`)).map((path) => path.slice(folder.length + 1)), "пустой.lnk", "заметка.txt"];
    },
  });
  const mine = [`${desktop}\\Liver.lnk`, `${pinned}\\Liver.LNK`];
  assert.deepEqual(run(), mine);
  assert.deepEqual(written, mine.map((path) => [path, "update"]));
  assert.deepEqual(links[mine[0]], { ...own, appUserModelId: "Liver.Panel.1" }, "остальное в ярлыке прежнее");
  assert.deepEqual(run(), [], "второй раз менять нечего");
  assert.deepEqual(logged, ["shortcuts: закрыта", "shortcuts: закрыта"]);
  // Ярлык не записался — ни другие ярлыки, ни запуск Liver от этого не страдают.
  for (const path of mine) links[path] = own;
  refuse = mine[0];
  assert.deepEqual(run(), [mine[1]]);
  assert.ok(logged.includes("shortcuts: занят") && logged.includes(`shortcuts: not written: ${mine[0]}`), logged.join("\n"));
});
