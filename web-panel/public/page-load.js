// Первый скрипт страницы: не загрузился другой её скрипт или стиль — страница перечитывается сама.
//
// Браузер такой скрипт молча пропускает, остальные исполняются, и панель стоит наполовину мёртвой без
// слова почему. Случается и без перезапуска сервера: занятой Windows не хватает места для нового
// соединения (ERR_NO_BUFFER_SPACE). Перечитывается, только когда потерянный файл снова отдают (или
// сервер просит войти): файла нет совсем — перезагрузка по кругу ничего бы не дала.
"use strict";

(function () {
  const RETRY_MS = 1000;

  async function again(url) {
    try {
      const { ok, status } = await fetch(url, { credentials: "same-origin" });
      if (ok || status === 401) { location.reload(); return; }
    } catch { /* сервера ещё нет — следующая попытка */ }
    wait(url);
  }
  // polls.js в скрытом окне ждёт, пока его покажут; не загрузился он сам — обычный таймер.
  const wait = (url) => (window.LiverPolls?.later ?? ((ms, run) => setTimeout(run, ms)))(RETRY_MS, () => again(url));

  function onError({ target }) {
    const url = target instanceof HTMLScriptElement ? target.src : target instanceof HTMLLinkElement && target.rel === "stylesheet" ? target.href : "";
    if (!url) return; // ошибка кода, картинка или шрифт — страница работает
    window.removeEventListener("error", onError, true);
    wait(url);
  }
  window.addEventListener("error", onError, true);
})();
