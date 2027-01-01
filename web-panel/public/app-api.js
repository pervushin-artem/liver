// Страница панели: сессия и запросы к серверу. Токен страницы (CSRF), вход заново и api() —
// единственный путь страницы к /api/*. Опирается на t (app-i18n.js) и toast (app-dom.js) — при вызове.
"use strict";

// Токен сессии страницы. Приходит один раз во фрагменте адреса после входа
// (#k=…) и живёт в sessionStorage: тот разделён по портам, а cookie — нет, и
// без токена украденная cookie ничего не даёт (см. шапку web-panel/server.mjs).
const CSRF_KEY = "ac_csrf";
const handoff = /^#k=([A-Za-z0-9_-]+)$/.exec(location.hash);
if (handoff) {
  sessionStorage.setItem(CSRF_KEY, handoff[1]);
  // LiverPlace — раздел, где человек был, когда окно отпустило страницу (shell/src/bridge.js).
  history.replaceState(null, "", `/${window.LiverPlace ?? "#/"}`);
}
let csrf = sessionStorage.getItem(CSRF_KEY) || "";
let state = null;
// Название с версией для заголовка окна: сервер вписал его в <title> страницы (server-static.mjs).
let appName = document.title || "Liver";

// Страница открыта в программе Liver (desktop/main.mjs), а не в браузере. Переходы на
// /liver-relogin и /liver-quit перехватывает программа: войти заново по свежей ссылке и
// закрыться. В браузере этих адресов нет.
const IN_LIVER_APP = /\bElectron\//.test(navigator.userAgent);
/**
 * Сервер не знает сессию (перезапуск, срок): в программе — войти заново, сразу; во вкладке
 * браузера — страница сервера «нужен вход» (/signin) на языке панели: как открыть Liver заново.
 */
function relogin() {
  if (IN_LIVER_APP) location.assign("/liver-relogin");
  else location.assign("/signin");
}

/** Запрос к серверу. Изменение без ответа держит страницу (unfinished.js). */
function api(method, path, body) {
  const answer = request(method, path, body);
  return method === "GET" ? answer : LiverUnfinished.during(answer);
}

async function request(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) relogin();
  if (!response.ok) {
    const error = new Error(data.error || t("common.error_status", { status: response.status }));
    error.needs = data.needs;
    error.status = response.status;
    throw error;
  }
  return data;
}
