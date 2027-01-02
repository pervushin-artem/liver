// Страница панели: сессия и запросы к серверу. Токен страницы (CSRF), вход заново и api() —
// единственный путь страницы к /api/*. Опирается на relogin (page-load.js), t (app-i18n.js) и toast (app-dom.js) — при вызове.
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

/** Номер сессии страницы: 401 на запрос прежней сессии — не повод входить ещё раз. */
let sessionNumber = 0;

// На странице начатое (unfinished.js) — программа её не перечитывает, а даёт ссылку входа: сессия
// новая, страница та же (shell/src/app/entry.rs). Не вышло — следующий отказ сервера попросит снова.
window.addEventListener("liver:login", async ({ detail }) => {
  try {
    const response = await fetch("/login", {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: new URL(detail).searchParams.get("code") }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    csrf = data.csrf;
    sessionStorage.setItem(CSRF_KEY, csrf);
    sessionNumber += 1;
    reloginUntil = 0;
  } catch (error) { toast(error.message, true); }
});

/** Запрос к серверу. Изменение без ответа держит страницу (unfinished.js). */
function api(method, path, body) {
  const answer = request(method, path, body);
  return method === "GET" ? answer : LiverUnfinished.during(answer);
}

let asks = 0;
/** Номер вопроса: по нему видно, какой из ответов свежее. */
function nextAsk() { return ++asks; }
/** Путь снимка → самый свежий ответ: { asked — номер вопроса, answer }. */
const newestAnswers = new Map();
/**
 * Снимок, который страница спрашивает из нескольких мест (опрос, после действия, переход). Ответы
 * приходят не в порядке вопросов: ответ на вопрос старше уже пришедшего вернул бы на страницу
 * прошлое — вместо него возвращается тот, что свежее.
 */
async function newest(path) {
  const asked = nextAsk();
  try {
    const answer = await api("GET", path);
    const newer = newestAnswers.get(path);
    if (newer?.asked > asked) return newer.answer;
    remember(path, answer, asked);
    liveState.learned(path, answer.tag);   // app-state.js
    return answer;
  } catch (error) {
    if (!newestAnswers.has(path)) askErrors.set(path, error);
    throw error;
  }
}
/** Ответ на path, который пришёл иначе: изменение вернуло тот же вид, живое состояние. */
function remember(path, answer, asked = nextAsk()) {
  if (known(path) === answer) return;
  askErrors.delete(path);
  newestAnswers.set(path, { asked, answer });
}
/** Что странице уже известно: прошлый ответ на path, или undefined. Отсюда раздел рисуется сразу. */
function known(path) { return newestAnswers.get(path)?.answer; }
/** Ответа ещё не было, и последняя попытка не удалась: её ошибка. */
const askErrors = new Map();

async function request(method, path, body, signal) {
  const session = sessionNumber;
  const response = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin", signal,
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && session === sessionNumber) relogin();
  if (!response.ok) {
    const error = new Error(data.error || t("common.error_status", { status: response.status }));
    error.needs = data.needs;
    error.status = response.status;
    throw error;
  }
  return data;
}
