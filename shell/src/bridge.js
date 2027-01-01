// Мост страницы панели и оболочки: добавка к User-Agent, «страница открылась», меню правой кнопки
// и ответ на вопрос «можно ли отпустить страницу». Больше страница оболочке ничего сказать не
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

  // --- Отпустить страницу ---
  // Окно убрано в трей — оболочка спрашивает событием liver:rest, что потеряется вместе со
  // страницей: открытое окно-диалог, непереданный ввод человека, идущий запрос на изменение или то,
  // о чём знает только сама страница (window.LiverUnfinished: шаги создания агента).
  const CHOICE = /^(checkbox|radio|select-one|select-multiple)$/;
  const textOf = (field) => field.value ?? field.textContent;
  /** Что было в поле до человека: вернулось (отправлено, стёрто) — терять нечего. */
  const before = new WeakMap();
  const edited = new Set();
  const forgetGone = () => { for (const field of edited) if (!field.isConnected) edited.delete(field); };
  addEventListener("focusin", ({ target }) => { if (!edited.has(target)) before.set(target, textOf(target)); }, true);
  addEventListener("input", ({ target, isTrusted }) => {
    if (!isTrusted || !(target instanceof Element)) return;
    // Печать в консоль агента уже у агента, поиск — не ввод, а выбор вне формы действует сразу.
    if (target.closest(".xterm") || target.type === "search" || (CHOICE.test(target.type) && !target.form)) return;
    forgetGone();
    edited.add(target);
  }, true);
  const unfinishedField = () => {
    forgetGone();
    return [...edited].some((field) => CHOICE.test(field.type) || textOf(field) !== (before.get(field) ?? ""));
  };

  let writes = 0;
  const pageFetch = window.fetch;
  window.fetch = (input, init) => {
    const answer = Reflect.apply(pageFetch, window, [input, init]);
    if (/^(GET|HEAD)$/i.test(init?.method ?? input?.method ?? "GET")) return answer;
    writes += 1;
    const done = () => { writes -= 1; };
    answer.then(done, done);
    return answer;
  };

  const held = () => {
    if (document.querySelector("dialog[open]")) return "dialog";
    if (writes > 0) return "request";
    if (unfinishedField()) return "field";
    return window.LiverUnfinished?.() ? "page" : "";
  };
  addEventListener("liver:rest", () => send({ type: "rest", held: held(), hash: location.hash, scroll: Math.max(0, Math.round(scrollY)) }));

  // --- Вернуться на то же место ---
  // Один раз на WebView: sessionStorage у нового — пустой, а повторный вход места не меняет.
  const PLACED = "liver-shell.placed";
  const place = __PLACE__;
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
    if (place && location.pathname === "/" && !sessionStorage.getItem(PLACED)) {
      sessionStorage.setItem(PLACED, "1");
      // Страница читает адрес позже, когда получит данные: лишнего перехода нет.
      history.replaceState(null, "", place.hash);
      if (place.scroll > 0) scrollBack(place.scroll);
    }
    send({ type: "ready" });
  }, { once: true });
})();
