// Мост страницы панели и оболочки: добавка к User-Agent, «страница открылась», меню правой кнопки
// и ответ на вопрос «что на странице не закончено». Больше страница оболочке ничего сказать не
// может; просьбы «войти заново» и «закрыть программу» — переходы по адресам панели
// (desktop/tray-menu.mjs). Источник каждого сообщения оболочка сверяет сама (src/access.rs): сюда
// может попасть любая страница.
// __USER_AGENT__ и __PLACE__ подставляет src/page.rs.
(() => {
  "use strict";
  if (window.top !== window || !/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin)) return;
  const { ipc } = window;
  const send = (message) => ipc.postMessage(JSON.stringify(message));
  const agent = `${navigator.userAgent} ${__USER_AGENT__}`;
  Object.defineProperty(Navigator.prototype, "userAgent", { configurable: true, get: () => agent });

  const FIELD = "textarea, [contenteditable]:not([contenteditable='false']), input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=range])";
  const selectedIn = (field) => {
    // У полей с датой и числом selectionStart — null: выделения в них не узнать.
    if (field && typeof field.selectionStart === "number") return field.selectionEnd > field.selectionStart;
    return String(getSelection() ?? "").trim() !== "";
  };
  addEventListener("contextmenu", (event) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    const field = event.target instanceof Element ? event.target.closest(FIELD) : null;
    const editable = Boolean(field && !field.disabled && !field.readOnly);
    send({ type: "menu", editable, selected: selectedIn(field) });
  });

  // --- Что на странице не закончено ---
  // Оболочка спрашивает, прежде чем отпустить страницу или войти заново. Ответ знает сама страница
  // (web-panel/public/unfinished.js). Не ответила открывшаяся панель (её метка — app.js) — она не
  // пуста: держать дешевле, чем потерять. Страница «Нужно войти» и не открывшаяся панель — пусты.
  const held = () => {
    try { if (window.LiverUnfinished) return String(window.LiverUnfinished.held()); } catch { /* скажет метка */ }
    return document.documentElement.dataset.liver === "panel" ? "unknown" : "";
  };
  addEventListener("liver:held", ({ detail }) => send({ type: "held", number: detail, held: held(), hash: location.hash, scroll: Math.max(0, Math.round(scrollY)) }));

  // --- Вернуться на то же место ---
  // Один раз на WebView: sessionStorage у нового — пустой, а повторный вход места не меняет.
  // Раздел страница берёт сама, когда разбирает адрес входа (web-panel/public/app-api.js): к концу её
  // загрузки она может быть уже нарисована.
  const PLACED = "liver-shell.placed";
  const left = __PLACE__;
  const place = location.pathname === "/" && !sessionStorage.getItem(PLACED) ? left : null;
  if (place) window.LiverPlace = place.hash;
  const scrollBack = (top) => {
    const page = document.scrollingElement;
    const cancel = new AbortController();
    const observer = new MutationObserver(() => tryScroll());
    const stop = () => { observer.disconnect(); clearTimeout(timer); cancel.abort(); };
    const tryScroll = () => { if (page.scrollHeight - innerHeight >= top) { scrollTo(0, top); stop(); } };
    // Страница не выросла до прежней высоты или человек уже листает сам — остаётся как есть.
    const timer = setTimeout(stop, 15_000);
    for (const name of ["wheel", "keydown", "pointerdown"]) addEventListener(name, stop, { signal: cancel.signal });
    observer.observe(document.body, { childList: true, subtree: true });
    tryScroll();
  };
  document.addEventListener("DOMContentLoaded", () => {
    // Страница без app-api.js раздела не взяла: она ещё перечитается (web-panel/public/page-load.js).
    if (place && !location.hash.startsWith("#k=")) sessionStorage.setItem(PLACED, "1");
    if (place?.scroll > 0) scrollBack(place.scroll);
    send({ type: "ready" });
  }, { once: true });
})();
