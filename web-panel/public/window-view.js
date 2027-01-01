// Страница панели: вид (свёрнутые группы, ящик, выбранный чат) переходит вместе с человеком из окна в окно. У
// прежнего и нового окна Liver хранилище страницы своё; сервер вписал в страницу вид, с которым человек сменил
// окно (web-panel/window-view.mjs), и здесь он берётся один раз. Стоит до кода, который свой вид читает при загрузке.
"use strict";

const VIEW_KEY = /^(?:ac_collapsed|liver\.[\w.:@-]{1,200})$/;
/** Метка вида, который это окно уже взяло или само отдало. */
const VIEW_STAMP_KEY = "ac_view_stamp";
/** Страница открыта новым окном (shell/), а не программой на Electron. */
const IN_NEW_WINDOW = /\bLiverShell\//.test(navigator.userAgent);

const viewKeys = () => Object.keys(localStorage).filter((key) => VIEW_KEY.test(key));

/** Вид этого окна — серверу, вместе с выбором другого окна. */
function windowView() {
  try { return Object.fromEntries(viewKeys().map((key) => [key, localStorage.getItem(key)])); } catch { return null; } // хранилище закрыто
}

function keepViewStamp(stamp) {
  try { if (stamp) localStorage.setItem(VIEW_STAMP_KEY, stamp); } catch { /* хранилище закрыто — вид и так не хранится */ }
}

// Вкладке браузера чужой вид ни к чему: окна Liver она не меняет.
if (IN_LIVER_APP) {
  try {
    const given = JSON.parse(document.getElementById("window-view").content.textContent || "null");
    if (given && localStorage.getItem(VIEW_STAMP_KEY) !== given.stamp) {
      for (const key of viewKeys()) localStorage.removeItem(key);
      for (const [key, value] of Object.entries(given.values)) if (VIEW_KEY.test(key)) localStorage.setItem(key, value);
      keepViewStamp(given.stamp);
    }
  } catch { /* хранилище закрыто или вид испорчен — окно откроется с обычным видом */ }
}
