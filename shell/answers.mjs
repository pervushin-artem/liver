// Ответы на вопросы своей оболочки окна Liver (shell/, Rust + системный WebView): что открыть, что пустить и
// какими словами. Спрашивает программа через shell/host.mjs — короткий запуск Node на каждый вопрос: постоянный
// процесс стоил бы окну ~45 МБ всё время, а вопросы редки (запуск, вход, ссылка наружу, заголовок, сервер замолчал).
//
// Правила общие с программой на Electron: desktop/tray-menu.mjs (меню, переходы, страница
// ошибки, заголовок), desktop/panel-link.mjs (ссылка входа), console-core/server-watch.mjs (сторож
// сервера). Второй копии правил на Rust нет.
//
// Ответ — { do, ui?, … }:
//   exit    — эта копия не нужна (отвечает host.mjs);
//   open    — открыть окно: profile, secret, storeId, window, watch, controlPaths, userAgent, pauseScript, releaseAfterMs, taskbar;
//   load    — открыть страницу: url, origin;      page — показать свою страницу: html, message;
//   login   — войти заново (вопрос login);        title — заголовок окна: title;
//   quit    — закрыть программу;                  none — ничего;
//   mismatch — у программы другой номер протокола: protocol — наш. Окна с такой не будет.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { currentVersion } from "../console-core/code-version.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { activeStopMark, startTimeInBackground } from "../console-core/panel-stop-mark.mjs";
import { bundledNode } from "../console-core/platform/bundled.mjs";
import { PAGE_RELEASE_MS, shellProfileDir, taskbarIdentity } from "../console-core/platform/desktop.mjs";
import { openUrl } from "../console-core/platform/open-url.mjs";
import { reopenLiver } from "../console-core/reopen-window.mjs";
import { formatVersion } from "../console-core/version.mjs";
import { createWindowRuns } from "../console-core/window-runs.mjs";
import { panelLoginUrl } from "../desktop/panel-link.mjs";
import { SERVER_PROBE_HIDDEN_MS, SERVER_PROBE_MS, SERVER_REVIVE_COOLDOWN_MS, createServerWatch, probeDelay } from "../console-core/server-watch.mjs";
import { QUIT_PATH, RELOGIN_PATH, RESTARTED_PATH, appMenuTemplate, contextTemplate, errorPage, externalUrl, macUninstallCommand, navigationAction, trayTemplate, windowTitle } from "../desktop/tray-menu.mjs";

const program = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Размеры окна — те же, что у программы на Electron, фон — страницы панели (сверяет tests/test-shell.mjs). */
export const WINDOW = Object.freeze({ width: 1280, height: 860, minWidth: 720, minHeight: 480, background: [0xf1, 0xf1, 0xee] });
/** Новый вход раньше этого срока после прошлого — панель вход не принимает (как в desktop/main.mjs). */
export const RELOGIN_MIN_MS = 10_000;
/**
 * Добавка к User-Agent. «Electron/0» — признак программы Liver для страницы
 * (web-panel/public/app-api.js, IN_LIVER_APP), пока программ две.
 */
export const USER_AGENT_SUFFIX = "LiverShell/1 Electron/0";
// Окно выбора паузы — на странице панели (web-panel/public/pause.js).
const PAUSE_SCRIPT = 'window.dispatchEvent(new Event("liver:pause-menu"))';

/** Строка в журнал окна: stderr этого запуска оболочка пишет в window.log (src/log.rs). Сразу:
 *  за ней — выход, а console.error в трубу на Windows не ждёт записи. */
const journal = (text) => {
  try { writeSync(2, `${new Date().toISOString()} host: ${text}\n`); } catch { /* оболочка закрылась — читать некому */ }
};

const shownTitle = (pageTitle) => windowTitle(pageTitle, formatVersion(currentVersion(program)));

// Пункты меню для оболочки: своё действие — id, правка — role (её исполняет система).
const menuItems = (template) => template.map((item) => (item.type === "separator" ? { kind: "separator" }
  : item.role ? { kind: "role", role: item.role, label: item.label, enabled: item.enabled !== false }
    : { kind: "action", id: item.click, label: item.label }));

const menuRole = (t, role, label) => ({ kind: "role", role, label: t(`desktop.menu.${label}`), enabled: true });

/**
 * Строка меню macOS. Electron подписывает роли сам; у своей оболочки подписи — из словаря.
 * null — у системы нет строки меню программы.
 */
function appMenu(t, uninstall, platform) {
  if (!appMenuTemplate(platform, { t })) return null;
  const role = (name, label) => menuRole(t, name, label);
  const separator = { kind: "separator" };
  return [
    { label: "Liver", items: [role("about", "about"), separator,
      ...(uninstall ? [{ kind: "action", id: "uninstall", label: t("desktop.menu.uninstall") }, separator] : []),
      role("hide", "hide"), role("hideOthers", "hide_others"), role("unhide", "show_all"), separator, role("quit", "quit")] },
    { label: t("desktop.menu.edit"), items: [role("undo", "undo"), role("redo", "redo"), separator,
      role("cut", "cut"), role("copy", "copy"), role("paste", "paste"), role("selectAll", "select_all")] },
  ];
}

/** Последний столбец той же строки. Не в appMenu: программа 0.1.2 этих ролей не знает и не приняла бы весь ответ. */
function windowMenu(t, platform) {
  if (!appMenuTemplate(platform, { t })) return null;
  return { label: t("desktop.menu.window"), items: [menuRole(t, "minimize", "minimize"), menuRole(t, "close", "close")] };
}

const uninstallCommand = () => macUninstallCommand({ program, node: bundledNode(), exists: existsSync });

/** Подписи и меню окна на языке панели. context — по номеру: правится ×2 + выделено ×1. */
export function shellUi({ t = panelTranslator(), uninstall = Boolean(uninstallCommand()), platform = process.platform } = {}) {
  return {
    title: shownTitle(""),
    tooltip: t("desktop.tray.tooltip"),
    tray: menuItems(trayTemplate({ open: "open", reload: "reload", pause: "pause", quit: "quit" }, t)),
    appMenu: appMenu(t, uninstall, platform),
    windowMenu: windowMenu(t, platform),
    context: [[false, false], [false, true], [true, false], [true, true]]
      .map(([isEditable, selected]) => menuItems(contextTemplate({ isEditable, selectionText: selected ? "x" : "" }, t))),
    dialog: { ok: t("desktop.dialog.ok"), cancel: t("desktop.dialog.cancel") },
    uninstall: { title: t("desktop.uninstall.title"), detail: t("desktop.uninstall.detail"), ok: t("desktop.uninstall.confirm"), cancel: t("desktop.uninstall.cancel") },
    reload: { title: t("desktop.reload.title"), detail: t("desktop.reload.detail"), ok: t("desktop.reload.confirm"), cancel: t("desktop.dialog.cancel") },
  };
}

function page(message, t = panelTranslator()) {
  const url = errorPage(message, t);
  return { do: "page", html: decodeURIComponent(url.slice(url.indexOf(",") + 1)), message: String(message) };
}

/** Запуск: где профиль окна и как оно выглядит. Права администратора — дело того, кто окно передал (desktop/main.mjs). */
export function start(_input, { env = process.env, platform = process.platform } = {}) {
  const testReport = env.LIVER_TEST_REPORT || "";
  const profile = testReport ? join(dirname(testReport), "liver-profile") : shellProfileDir({ env, platform });
  // Здесь лежат хранилище страницы и файл связи второго запуска с первым (shell/src/instance.rs).
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  return {
    do: "open", profile, secret: randomBytes(32).toString("hex"),
    storeId: createHash("sha256").update(profile).digest("hex").slice(0, 32),
    window: WINDOW, watch: { shownMs: SERVER_PROBE_MS, hiddenMs: SERVER_PROBE_HIDDEN_MS },
    controlPaths: [QUIT_PATH, RELOGIN_PATH, RESTARTED_PATH], userAgent: USER_AGENT_SUFFIX, pauseScript: PAUSE_SCRIPT, releaseAfterMs: PAGE_RELEASE_MS,
    taskbar: taskbarIdentity(join(program, "desktop"), platform),
    ui: shellUi({ platform }),
  };
}

/** Войти в панель: поднять сервер, если его нет, и получить ссылку входа. */
export async function login(_input, { link = panelLoginUrl, env = process.env } = {}) {
  let reply;
  try {
    // open.mjs — тем же Node, которым запущен этот файл.
    const url = await link({ env: { ...env, LIVER_NODE: process.execPath } });
    reply = { do: "load", url, origin: new URL(url).origin };
  } catch (error) {
    reply = page(error.message);
  }
  return { ...reply, ui: shellUi() };
}

/** Переход, которого оболочка не пустила: просьба страницы, ссылка наружу или чужой адрес. */
export async function navigate({ url, origin = null, sinceLoginMs = null }, { open = openUrl } = {}) {
  switch (navigationAction(url, origin)) {
    case "quit": return { do: "quit" };
    case "relogin": return sinceLoginMs !== null && sinceLoginMs < RELOGIN_MIN_MS ? page(panelTranslator()("desktop.error.login_rejected")) : { do: "login" };
    case "restarted": case "retry": return { do: "login" };
    case "external":
      if (await open(externalUrl(url)) === false) journal("open: no program for web addresses");
      return { do: "none" };
    default: return { do: "none" };
  }
}

/** Страница не открылась (kind "load") или её процесс упал ("crash"). */
export function failed({ kind, reason }) {
  return page(panelTranslator()(kind === "crash" ? "desktop.error.crashed" : "desktop.error.load_failed", { reason }));
}

/**
 * Окна не будет: странице не в чем открыться (пропал движок) или она не открылась и не показала даже ошибки. Причина
 * запоминается, и отдельный процесс открывает Liver заново прежним окном, когда оболочка выйдет. Проверочной копии открывать нечего.
 */
export async function broken({ reason, hidden = false }, { env = process.env, runs = createWindowRuns({ env }), reopen = reopenLiver } = {}) {
  if (!env.LIVER_TEST_REPORT) {
    runs.count({ reason: String(reason), kind: "unopened" });
    await reopen(env, { hidden, previous: true });
  }
  return { do: "quit" };
}

export const title = ({ title: pageTitle }) => ({ do: "title", title: shownTitle(pageTitle) });

/** Удаление программы с Mac (после подтверждения в окне): ждёт выхода окна и удаляет. */
export function uninstall() {
  const command = uninstallCommand();
  if (!command) return { do: "none" };
  spawn(command[0], command[1], { windowsHide: true, detached: true, stdio: "ignore" }).unref();
  return { do: "quit" };
}

/**
 * Сторож сервера: оболочка запускает его, когда сервер раз не ответил, и он живёт, пока сервер
 * молчит. Ответил — none, пропал — login (поднимет open.mjs). Остановлен нарочно или недавно
 * поднимали — ждёт. По строке stdin {"shown": да/нет} меняет частоту, stdin закрыт — выходит.
 */
export function guard({ origin, shown = true, sinceReviveMs = null }, { lines, stopped = () => Boolean(activeStopMark(new URL(origin).port, { startTimeOf: startTimeInBackground })), probe, delay = probeDelay, now = () => Date.now() } = {}) {
  const startedAt = now();
  const coolingDown = () => sinceReviveMs !== null && sinceReviveMs + now() - startedAt < SERVER_REVIVE_COOLDOWN_MS;
  let visible = shown;
  let wake = () => {};
  let closed = false;
  lines?.on("line", (line) => { visible = JSON.parse(line).shown === true; wake(); });
  lines?.on("close", () => { closed = true; wake(); });
  return (async () => {
    let revive = false;
    const watch = createServerWatch({ origin: () => origin, stopped: () => coolingDown() || stopped(), revive: () => { revive = true; }, ...(probe ? { probe } : {}) });
    while (!closed) {
      if (await watch.tick() === "ok") break;
      if (revive) return { do: "login" };
      await new Promise((done) => { const timer = setTimeout(done, delay(visible)); wake = () => { clearTimeout(timer); done(); }; });
    }
    return { do: "none" };
  })();
}

/** Вопрос → ответ: (данные вопроса, { lines } — строки stdin, только guard). */
export const QUESTIONS = Object.freeze({ start, login, navigate, failed, broken, title, uninstall, guard });
