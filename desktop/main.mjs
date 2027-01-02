// Программа Liver: панель агентов в собственном окне со значком в трее, без браузера
// (просьба владельца 03.12.2026). Одна программа для Windows, macOS и Linux (Electron).
//
// Окно показывает ту же веб-панель: сервер панели и супервизор агентов поднимает
// web-panel/open.mjs отдельными процессами (panel-link.mjs). Поэтому:
// - закрыл окно — программа остаётся в трее, агенты работают;
// - «Остановить → Всё» в панели — агенты, служба, сервер и сама программа закрываются
//   (страница переходит на QUIT_PATH, программа перехватывает переход);
// - «Закрыть программу» в трее (на macOS и «Завершить» в Dock) убирает окно и значок,
//   агенты и сервер работают дальше;
// - второй запуск программы (ярлык «Liver») не дублирует её, а показывает окно и входит в
//   панель заново по свежей ссылке: прежний вход мог умереть вместе с прежним сервером
//   (перезапуск, обновление, сбой) или по сроку;
// - сервер не знает сессию страницы (ответ 401) — страница переходит на RELOGIN_PATH, и
//   программа входит заново сама;
// - страница не загрузилась или окно упало — страница ошибки с кнопкой «Попробовать снова»;
// - сервер панели пропал (перезапуск не удался, процесс убит) — программа поднимает его
//   заново тем же open.mjs и входит (desktop/server-watch.mjs); остановленный нарочно
//   («Остановить», переезд данных — метка console-core/panel-stop-mark.mjs) — не поднимает;
// - перезапуск панели прошёл (страница переходит на RESTARTED_PATH) — вход заново всегда.
// Тексты — на языке панели (settings.json), пока язык не выбран — по-английски.
// Окно открывает своя оболочка (shell/), пока человек не выбрал прежнее: эта программа передаёт ей окно до
// своего и выходит (handover.mjs); не открылось у неё — открывает сама и говорит почему.
// --hidden — открыть только значок (автозапуск при входе в Windows — задача входа,
// console-core/platform/elevation.mjs).
//
//   npm install --prefix desktop   (один раз)
//   npx --prefix desktop electron desktop

import { BrowserWindow, Menu, Tray, app, dialog, nativeImage, shell } from "electron";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { panelTranslator } from "../console-core/i18n.mjs";
import { currentVersion } from "../console-core/code-version.mjs";
import { formatVersion } from "../console-core/version.mjs";
import { handOverWindow } from "./handover.mjs";
import { panelLoginUrl } from "./panel-link.mjs";
import { createServerWatch, probeDelay } from "./server-watch.mjs";
import { activeStopMark, startTimeInBackground } from "../console-core/panel-stop-mark.mjs";
import { VIA_TASK_ARG, noteStartedByTask, processElevated, relaunchThroughTask } from "../console-core/elevation.mjs";
import { appIconFile, taskbarIdentity } from "../console-core/platform/desktop.mjs";
import { openUrl } from "../console-core/platform/open-url.mjs";
import { joinShortcuts } from "./shortcuts.mjs";
import { appMenuTemplate, contextTemplate, errorPage, externalUrl, macUninstallCommand, navigationAction, permissionAllowed, trayTemplate, windowTitle } from "./tray-menu.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const hidden = process.argv.includes("--hidden");
// Язык панели читается каждый раз: его меняют в самой панели.
const t = (key, params) => panelTranslator()(key, params);
// Новый вход раньше этого срока после прошлого — панель вход не принимает, а не «сессия истекла».
const RELOGIN_MIN_MS = 10_000;
// Версия для заголовка окна — с диска каждый раз (метка + правки, code-version.mjs; запомнена,
// пока не сдвинулась вершина git, запасная из VERSION — на минуту): программа переживает
// перезапуски сервера и обновления.
const shownVersion = () => formatVersion(currentVersion(join(here, "..")));

// Проверка в настоящем окне (tests/test-desktop-e2e.mjs): LIVER_TEST_REPORT=<файл> — свой
// профиль рядом с ним (своя копия программы, не та, что открыта у владельца) и строки
// JSON о входах и загрузках.
const testReport = process.env.LIVER_TEST_REPORT || "";
// Замер (tools/measure-window.mjs) показывает проверочное окно на экране машины CI и командует им вторым запуском.
const mayShow = !testReport || process.env.LIVER_TEST_SHOW === "1";
const testCommand = testReport ? process.env.LIVER_TEST_COMMAND || "" : "";
if (testReport) app.setPath("userData", join(dirname(testReport), "liver-profile"));
function note(entry) {
  if (testReport) appendFileSync(testReport, `${JSON.stringify({ ...entry, at: Date.now() })}\n`);
}

let win = null;
let tray = null;
let origin = null;
let quitting = false;
// Человек нажал значок ещё раз, пока решалось, чьим будет окно.
let asked = false;
// Почему открылось прежнее окно, хотя выбрано новое: сказать, когда оно на экране (handover.mjs).
let untold = null;
let loading = null;
let lastLogin = 0;
// Запуск значком в трее (--hidden): страница не грузится, пока окно не показали. Окно, которое
// ещё не показывали, Chromium считает видимым (document.visibilityState — "visible" и при
// paintWhenInitiallyHidden: false; проверка 30.12.2026, tests/test-desktop-hidden.mjs), и
// страница опрашивала бы сервер весь день. Сервер и служба поднимаются сразу (open.mjs), окно
// входит по свежей ссылке при первом показе. Проверочная копия на экран не выходит, но ведёт
// себя как открытое окно: ей страница — сразу.
let pageDeferred = hidden && !testReport;

// Windows: права администратора (console-core/elevation.mjs). Запущена без них, а нужны —
// запускается задача Планировщика заданий с наивысшими правами (окна UAC нет), эта копия
// выходит до замка «одна копия»: замок взяла бы она, и копия с правами стала бы второй.
// Любой сбой — работаем как есть. Проверочная копия (LIVER_TEST_REPORT) задачи не трогает.
// Запуск задачей — сразу метка «поднялась»: запускавшая копия ждёт её и без неё остаётся сама.
const viaTask = process.argv.includes(VIA_TASK_ARG);
if (viaTask && !testReport) noteStartedByTask({ appDir: here, hidden });
const relaunched = !testReport && relaunchThroughTask({ appDir: here, viaTask, hidden, log: (line) => console.error(line) });
const primary = !relaunched && app.requestSingleInstanceLock({ testCommand });
if (!primary) app.quit();
// Вторая копия значком — показать окно; копия автозапуска (--hidden) окно не показывает.
app.on("second-instance", (_event, argv, _folder, data) => {
  if (testReport && data?.testCommand) { obey(data.testCommand); return; }
  if (!argv.includes("--hidden")) { asked = true; show(); }
  load();
});
// Dock → «Завершить», выход из системы, app.quit() — окно больше не прячется, а закрывается.
app.on("before-quit", () => { quitting = true; });

function showError(message) {
  note({ event: "error", message: String(message) });
  if (win) win.loadURL(errorPage(message, t)).catch(() => {});
}

/** Войти в панель по свежей ссылке. Повторный вызов, пока идёт вход, — тот же вход. */
function load() {
  if (!win) return Promise.resolve();
  loading ??= (async () => {
    refreshTray();
    note({ event: "link" });
    try {
      const url = await panelLoginUrl({ electronPath: process.execPath });
      origin = new URL(url).origin;
      if (pageDeferred) return;   // сервер поднят; ссылку — заново при показе (show)
      note({ event: "login" });
      // Сбой загрузки показывает did-fail-load; прерванная загрузка (новый переход) — не сбой.
      await win.loadURL(url).catch((error) => note({ event: "load-rejected", code: error?.code ?? String(error) }));
      lastLogin = Date.now();
      note({ event: "entered" });
    } catch (error) {
      showError(error.message);
    }
    await captureForCheck();
  })().finally(() => { loading = null; });
  return loading;
}

// Страница просит войти заново. Пока идёт вход, просьбы прежней страницы (её запросы ещё
// получают 401) — не новые: вход уже идёт.
function relogin() {
  note({ event: "relogin", busy: Boolean(loading) });
  if (loading) return;
  if (Date.now() - lastLogin < RELOGIN_MIN_MS) showError(t("desktop.error.login_rejected"));
  else load();
}

// Проверка без чужого экрана: LIVER_CAPTURE=<файл.png> — снимок своего окна и выход.
async function captureForCheck() {
  const file = process.env.LIVER_CAPTURE;
  if (!file) return;
  await new Promise((r) => setTimeout(r, 4000));
  const { writeFileSync } = await import("node:fs");
  writeFileSync(file, (await win.webContents.capturePage()).toPNG());
  quitting = true;
  app.quit();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 720, minHeight: 480, show: false, title: windowTitle("", shownVersion()),
    icon: join(here, appIconFile()), autoHideMenuBar: true,
    // Окно убрано в трей или свёрнуто — страница «скрыта» (document.visibilityState) и не делает
    // ничего: опросы страницы стоят (web-panel/public/polls.js), таймеры Chromium притормаживает
    // (backgroundThrottling — так и по умолчанию, здесь — явно). Окно, которое ещё не
    // показывали, — без страницы (pageDeferred).
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: true },
  });
  const taskbar = taskbarIdentity(here);
  if (taskbar) win.setAppDetails({ appId: taskbar.id, appIconPath: join(here, appIconFile()), relaunchCommand: taskbar.command, relaunchDisplayName: taskbar.name });
  const contents = win.webContents;
  // Новые окна не открываются: ссылки наружу — в браузере владельца, остальное молча нет.
  contents.setWindowOpenHandler(({ url }) => {
    const target = externalUrl(url);
    if (target) openOutside(target);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    const action = navigationAction(url, origin);
    if (action === "panel") return;
    event.preventDefault();
    if (action === "quit") { quitting = true; app.quit(); }
    else if (action === "relogin") relogin();
    else if (action === "restarted") { note({ event: "restarted" }); load(); }
    else if (action === "retry") load();
    else if (action === "external") openOutside(externalUrl(url));
  });
  // Переадресация сервера — тоже переход: чужой адрес окно не открывает.
  contents.on("will-redirect", (event, url) => {
    if (navigationAction(url, origin) !== "panel") event.preventDefault();
  });
  // Разрешения — только нужные панели и только ей самой; по умолчанию Electron дал бы всё
  // (микрофон, камеру, уведомления) любой странице окна без вопроса.
  contents.session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(permissionAllowed(permission, details?.requestingUrl, origin));
  });
  contents.session.setPermissionCheckHandler((_contents, permission, requestingOrigin) => permissionAllowed(permission, requestingOrigin, origin));
  contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    // -3 — загрузку прервал новый переход; страница ошибки сама не грузится — не зациклиться.
    if (!isMainFrame || code === -3 || String(url).startsWith("data:")) return;
    showError(t("desktop.error.load_failed", { reason: `${description} (${code})` }));
  });
  contents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || quitting) return;
    showError(t("desktop.error.crashed", { reason: details.reason }));
  });
  // Заголовок окна — заголовок страницы, но всегда с версией (tray-menu.mjs windowTitle).
  win.on("page-title-updated", (event, title) => {
    event.preventDefault();
    win.setTitle(windowTitle(title, shownVersion()));
    note({ event: "title", title: win.getTitle() });
  });
  contents.on("did-finish-load", () => {
    const url = contents.getURL();
    note({ event: "load", url: url.startsWith("data:") ? "data:" : url.replace(/[?#].*$/, "") });
  });
  contents.on("context-menu", (_event, params) => {
    Menu.buildFromTemplate(contextTemplate(params, t)).popup({ window: win });
  });
  win.on("close", (event) => { if (!quitting) { event.preventDefault(); win.hide(); } });
  win.once("ready-to-show", () => { if (!hidden) show(); });
  load();
  watchServer();
}

// Сторож сервера панели: пропал — поднять и войти заново (desktop/server-watch.mjs). Метку
// он смотрит в главном процессе окна: время запуска переезда — startTimeInBackground, без
// синхронного PowerShell (иначе окно замирало бы на секунды на каждой проверке). Окно на
// экране — каждые 5 с, в трее или свёрнуто — раз в минуту (probeDelay); показали — сразу.
function watchServer() {
  const watch = createServerWatch({ origin: () => origin, idle: () => !loading, stopped: () => Boolean(activeStopMark(new URL(origin).port, { startTimeOf: startTimeInBackground })), revive: () => load(), note });
  const shown = () => !mayShow || Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
  let busy = false;
  let timer = null;
  async function probe() {
    clearTimeout(timer);
    timer = null;
    if (busy) return;   // идущая проверка сама назначит следующую
    busy = true;
    await watch.tick().catch(() => { /* сбой проверки — следующая в свой срок */ });
    busy = false;
    timer = setTimeout(probe, probeDelay(shown()));
  }
  timer = setTimeout(probe, probeDelay(shown()));
  for (const event of ["show", "restore"]) win.on(event, () => { probe(); });
}

// Ссылка наружу — в браузере владельца. Окно с правами администратора (Windows) открывает её
// через Проводник: иначе браузер запустился бы тоже с правами, а ссылки бывают и от агентов.
const elevatedWindow = processElevated();
function openOutside(target) {
  if (!target) return;
  if (!elevatedWindow) { shell.openExternal(target); return; }
  openUrl(target).then((opened) => { if (!opened) shell.openExternal(target); }); // Проводник не запустился — хотя бы так
}

/** Команда замера: окно в трей и обратно. */
function obey(command) {
  note({ event: "command", command });
  if (command === "close") win?.close();
  else if (command === "open") show();
}

// Проверочная копия (LIVER_TEST_REPORT) на экран не выходит, пока её не показывают нарочно: второй запуск в тесте
// показывал владельцу окно выбора языка поверх его работы (04.12.2026).
function show() {
  if (!win || !mayShow) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (pageDeferred) { pageDeferred = false; load(); }
  tellWhyOld();
}

/** Чем Liver откроется в следующий раз (desktop/handover.mjs) — словами. */
const NEXT_WINDOW = { again: "desktop.handover.again", final: "desktop.handover.final", previous: "desktop.handover.previous" };

function tellWhyOld() {
  if (!untold) return;
  const { next, reason } = untold;
  untold = null;
  dialog.showMessageBox(win, { type: "warning", buttons: [t("desktop.dialog.ok")], message: t("desktop.handover.title"),
    detail: `${t(NEXT_WINDOW[next])}\n\n${t("desktop.handover.reason", { reason })}` })
    .catch((error) => console.error(error));
}

function refreshTray() {
  if (!tray) return;
  tray.setToolTip(t("desktop.tray.tooltip"));
  tray.setContextMenu(Menu.buildFromTemplate(trayTemplate({
    open: show,
    reload: () => { show(); load(); },
    // Окно выбора паузы — на странице панели (pause.js): событие, а не своё окно программы.
    pause: () => { show(); win?.webContents.executeJavaScript('window.dispatchEvent(new Event("liver:pause-menu"))').catch(() => { /* окно ещё грузится — пункт нажмут снова */ }); },
    quit: () => { quitting = true; app.quit(); },
  }, t)));
}

/** Окно открыла своя оболочка — этой программе выйти. Проверочные копии показывают своё. */
async function handedOver() {
  if (testReport || process.env.LIVER_CAPTURE) return false;
  const given = await handOverWindow({
    hidden, asked: () => asked, log: (line) => console.error(line),
    // Сервер панели — ещё этой программой и до окна: перезапуск с правами администратора ждёт его полминуты
    // (web-panel/restart.mjs, startViaTask), а проверка и запуск оболочки могут занять больше.
    server: () => panelLoginUrl({ electronPath: process.execPath }),
  });
  untold = given.untold;
  return given.opened;
}

app.whenReady().then(async () => {
  if (!primary) return;
  const taskbar = testReport ? null : taskbarIdentity(here);
  if (taskbar) {
    app.setAppUserModelId(taskbar.id);
    joinShortcuts({ shell, app, taskbar, appDir: here, program: process.execPath, log: (line) => console.error(line) });
  }
  if (await handedOver()) { app.exit(0); return; }
  const program = join(here, "..");
  const removal = macUninstallCommand({ program, node: join(program, "runtime", "node", "bin", "node"), exists: existsSync });
  const menu = appMenuTemplate(process.platform, { t, uninstall: removal && (async () => {
    const { response } = await dialog.showMessageBox({ type: "warning", buttons: [t("desktop.uninstall.confirm"), t("desktop.uninstall.cancel")], defaultId: 1, cancelId: 1,
      message: t("desktop.uninstall.title"), detail: t("desktop.uninstall.detail") });
    if (response !== 0) return;
    spawn(removal[0], removal[1], { windowsHide: true, detached: true, stdio: "ignore" }).unref();
    quitting = true;
    app.quit();
  }) });
  Menu.setApplicationMenu(menu ? Menu.buildFromTemplate(menu) : null);
  tray = new Tray(nativeImage.createFromPath(join(here, "tray.png")));
  tray.on("click", show);
  refreshTray();
  createWindow();
  if (asked) show();
});

app.on("activate", show);
// Окно закрыто — программа живёт в трее, пока её не закроют из меню.
app.on("window-all-closed", () => {});
