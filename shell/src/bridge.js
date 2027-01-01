// Мост страницы панели и оболочки: добавка к User-Agent, «страница открылась» и меню правой
// кнопки. Больше страница оболочке ничего сказать не может; просьбы «войти заново» и «закрыть
// программу» — переходы по адресам панели (desktop/tray-menu.mjs). Источник каждого сообщения
// оболочка сверяет сама (src/access.rs): сюда может попасть любая страница.
// __USER_AGENT__ подставляет src/page.rs.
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
  document.addEventListener("DOMContentLoaded", () => send({ type: "ready" }), { once: true });
})();
