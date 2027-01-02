// Меню и правила окна программы Liver — простые данные и проверки без Electron: main.mjs
// собирает из них меню (Menu.buildFromTemplate) и решает, куда пускать переходы, а тесты
// проверяют то же самое без Electron. Подписи — из словаря (t), на языке панели.
//
// Запуска вместе с системой в меню нет: по умолчанию он не нужен, а кому нужен — настроит
// средствами системы.

import { hasAppMenu } from "../console-core/platform/desktop.mjs";

/**
 * Заголовок окна — всегда с версией, как у других программ: «Liver 1.3001».
 * Страница панели уже называет версию своего сервера — так и
 * остаётся; свой заголовок страницы («Остановлено», заголовок панели) — с «· Liver 1.3001».
 */
export function windowTitle(pageTitle, version) {
  const name = version ? `Liver ${version}` : "Liver";
  const title = String(pageTitle ?? "").trim();
  if (!title || title === "Liver") return name;
  if (/\bLiver \d+\.\d{4,}\b/.test(title)) return title;
  return `${title} · ${name}`;
}

/**
 * actions — обработчики: open, reload, pause, quit. Выход закрывает только окно и значок.
 * «Пауза агентов…» открывает окно панели с выбором паузы (web-panel/public/pause.js).
 */
export function trayTemplate(actions, t) {
  return [
    { label: t("desktop.tray.open"), click: actions.open },
    { label: t("desktop.tray.reload"), click: actions.reload },
    { label: t("desktop.tray.pause"), click: actions.pause },
    { type: "separator" },
    { label: t("desktop.tray.quit"), click: actions.quit },
  ];
}

/**
 * Меню программы на macOS: без него не работают Cmd+C / Cmd+V / Cmd+A (на macOS их
 * исполняет меню «Правка») и «Завершить» в Dock. На Windows и Linux меню нет — сочетания
 * клавиш там обрабатывает сама страница.
 */
export function appMenuTemplate(platform, { t, uninstall }) {
  if (!hasAppMenu(platform)) return null;
  // «Закрыть» (Cmd+W) убирает окно к значку, как и красная кнопка.
  const window = { label: t("desktop.menu.window"), submenu: [{ role: "minimize", label: t("desktop.menu.minimize") }, { role: "close", label: t("desktop.menu.close") }] };
  if (!uninstall) return [{ role: "appMenu" }, { role: "editMenu" }, window];
  // На Windows удаляют через «Приложения», на Linux — пакетом; у Mac такого места нет, а
  // перетащенная в корзину программа оставляет агентов и автозапуск.
  return [{
    role: "appMenu",
    submenu: [
      { role: "about" }, { type: "separator" },
      { label: t("desktop.menu.uninstall"), click: uninstall }, { type: "separator" },
      { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" },
      { role: "quit" },
    ],
  }, { role: "editMenu" }, window];
}

/**
 * Удаление установленного Liver на Mac: program — папка программы (<Liver>/app), node — свой
 * Node из неё. Ждёт выхода окна, останавливает агентов (install/uninstall.mjs) и только потом
 * удаляет папку программы; данные (<Liver>/data) остаются. Не остановилось — папка цела.
 * null — не установка из пакета (копия из git): удалять там нечего.
 */
export function macUninstallCommand({ program, node, exists }) {
  if (!program || !node || !exists(node) || exists(`${program}/.git`)) return null;
  return ["/bin/sh", ["-c", 'sleep 2; "$1" "$2/install/uninstall.mjs" >"$3" 2>&1 && rm -rf "$2"', "liver-uninstall", node, program, `${program}/../uninstall.log`]];
}

/** Меню правой кнопки: вырезать/вставить — в поле ввода, копировать — когда что-то выделено. */
export function contextTemplate(params, t) {
  const editable = Boolean(params?.isEditable);
  const selected = Boolean(String(params?.selectionText ?? "").trim());
  const items = [];
  if (editable) items.push({ role: "cut", label: t("desktop.menu.cut"), enabled: selected });
  if (editable || selected) items.push({ role: "copy", label: t("desktop.menu.copy"), enabled: selected });
  if (editable) items.push({ role: "paste", label: t("desktop.menu.paste") });
  if (items.length) items.push({ type: "separator" });
  items.push({ role: "selectAll", label: t("desktop.menu.select_all") });
  return items;
}

/** Адрес, которым страница просит программу закрыться после «Остановить → Всё». */
export const QUIT_PATH = "/liver-quit";
/** Адрес, которым страница просит войти заново: сервер не знает её сессию (перезапуск, срок). */
export const RELOGIN_PATH = "/liver-relogin";
/**
 * Адрес, которым страница говорит «перезапуск прошёл, ответил новый сервер»: программа входит
 * заново всегда, без защиты от частых входов (RELOGIN_MIN_MS в desktop/main.mjs) — та для 401.
 */
export const RESTARTED_PATH = "/liver-restarted";
/** Кнопка «Попробовать снова» на странице ошибки программы. */
export const RETRY_URL = "liver://retry";

function panelPath(url, panelOrigin, path) {
  try { const u = new URL(url); return Boolean(panelOrigin) && u.origin === panelOrigin && u.pathname === path; } catch { return false; }
}

/** Переход страницы панели на QUIT_PATH — просьба закрыть программу (чужой адрес — нет). */
export const isQuitRequest = (url, panelOrigin) => panelPath(url, panelOrigin, QUIT_PATH);
/** Переход страницы панели на RELOGIN_PATH — просьба войти заново (чужой адрес — нет). */
export const isReloginRequest = (url, panelOrigin) => panelPath(url, panelOrigin, RELOGIN_PATH);

/** Переход страницы панели на RESTARTED_PATH — перезапуск прошёл (чужой адрес — нет). */
export const isRestartedNotice = (url, panelOrigin) => panelPath(url, panelOrigin, RESTARTED_PATH);

/** Адрес самой панели (тот же источник) — открывается в окне программы. */
export function isPanel(url, panelOrigin) {
  try { return Boolean(panelOrigin) && new URL(url).origin === panelOrigin; } catch { return false; }
}

// Разрешения, которые нужны самой панели: копирование выделения консоли агента в буфер
// (terminals.js, navigator.clipboard.writeText). Микрофон, камера, уведомления, чтение буфера,
// место и прочее панели не нужны — их окно не даёт никому, панели тоже.
const PANEL_PERMISSIONS = new Set(["clipboard-sanitized-write"]);

/** Дать ли странице разрешение: только из списка панели и только самой панели (тот же источник). */
export function permissionAllowed(permission, requestingUrl, panelOrigin) {
  return PANEL_PERMISSIONS.has(permission) && isPanel(requestingUrl, panelOrigin);
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|\[::\]|0\.0\.0\.0|\[::ffff:127(\.\d{1,3}){3}\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\])$/i;

/**
 * Адрес, который можно отдать браузеру владельца (shell.openExternal), или null. Только
 * https:, http: не на этот же компьютер, tg: и mailto:. Остальное — file: (перетащенный в
 * окно файл), about:blank, data:, javascript:, чужие схемы программ — не открывается.
 */
export function externalUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol === "https:" || u.protocol === "tg:" || u.protocol === "mailto:") return u.href;
  if (u.protocol === "http:" && !LOOPBACK.test(u.hostname)) return u.href;
  return null;
}

/**
 * Что делать с переходом страницы окна: "quit", "relogin", "restarted", "retry", "panel" (пустить),
 * "external" (в браузер) или "deny" (молча не пускать).
 */
export function navigationAction(url, panelOrigin) {
  if (isQuitRequest(url, panelOrigin)) return "quit";
  if (isReloginRequest(url, panelOrigin)) return "relogin";
  if (isRestartedNotice(url, panelOrigin)) return "restarted";
  if (url === RETRY_URL) return "retry";
  if (isPanel(url, panelOrigin)) return "panel";
  return externalUrl(url) ? "external" : "deny";
}

const escapeHtml = (s) => String(s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);

/** Страница ошибки программы (data: URL) с кнопкой «Попробовать снова». */
export function errorPage(message, t) {
  const html = `<!doctype html><meta charset="utf-8"><title>Liver</title><body style="font:15px system-ui;padding:32px;color:#222">
<h2>${escapeHtml(t("desktop.error.title"))}</h2><p>${escapeHtml(message)}</p>
<p><a href="${RETRY_URL}" style="display:inline-block;padding:8px 16px;background:#b5380c;color:#fff;border-radius:6px;text-decoration:none">${escapeHtml(t("desktop.error.retry"))}</a></p>
<p style="color:#666">${escapeHtml(t("desktop.error.tray_hint"))}</p>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
