// Первый скрипт страницы: не загрузился другой её скрипт или стиль — страница перечитывается сама. И вход
// заново — он нужен и странице, которой сервер не отдал больше ничего.
//
// Браузер незагруженный скрипт молча пропускает, остальные исполняются, и панель стоит наполовину мёртвой без
// слова почему. Случается и без перезапуска сервера: занятой Windows не хватает места для нового
// соединения (ERR_NO_BUFFER_SPACE). Перечитывается, только когда потерянный файл снова отдают и на странице
// нет незаконченного (unfinished.js); файл так и не прижился за RELOADS перезагрузок или его нет совсем —
// страница остаётся как есть и говорит об этом (#page-lost): перезагрузка по кругу ничего бы не дала.
"use strict";

// Страница открыта в программе Liver (desktop/main.mjs), а не в браузере. Переходы на
// /liver-relogin и /liver-quit перехватывает программа: войти заново по свежей ссылке и
// закрыться. В браузере этих адресов нет.
const IN_LIVER_APP = /\bElectron\//.test(navigator.userAgent);
const RELOGIN_WAIT_MS = 30_000;
let reloginUntil = 0;
/**
 * Сервер не знает сессию (перезапуск, срок): в программе — войти заново, сразу; во вкладке
 * браузера — страница сервера «нужен вход» (/signin) на языке панели: как открыть Liver заново.
 */
function relogin() {
  if (!IN_LIVER_APP) { location.assign("/signin"); return; }
  // Просьба уже у программы: вторая пришла бы сразу после входа и выглядела бы его отказом.
  if (Date.now() < reloginUntil) return;
  reloginUntil = Date.now() + RELOGIN_WAIT_MS;
  location.assign("/liver-relogin");
}

/**
 * Страница осталась без своего файла насовсем: строка под шапкой со ссылкой «Обновить страницу». Фразы вписал
 * сервер на всех языках (server-static.mjs), словарь, если придёт, оставит свой язык.
 */
function showPageLost() {
  const show = () => { document.getElementById("page-lost").hidden = false; };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", show); else show();
}

(function () {
  const FIRST_MS = 1000;
  const LONGEST_MS = 15_000;
  /** Столько раз страница перечитывается из-за одного файла, пока не откроется целиком. */
  const RELOADS = 3;
  /** Столько ответов «такого файла нет» подряд — его и правда нет. */
  const MISSING = 6;
  /** sessionStorage: { путь файла: сколько раз страница из-за него перечитана }. */
  const KEY = "liver_lost";
  let whole = true;
  let reloading = false;

  // polls.js в скрытом окне ждёт, пока его покажут; не загрузился он сам — обычный таймер.
  const later = (ms, run) => (window.LiverPolls?.later ?? ((delay, fn) => setTimeout(fn, delay)))(ms, run);
  const held = () => Boolean(window.LiverUnfinished?.held());
  function reloads() { try { return JSON.parse(sessionStorage.getItem(KEY)) ?? {}; } catch { return {}; } } // испорчено — счёт заново

  function giveUp(why) { console.error(why); showPageLost(); }

  function lost(url) {
    const file = new URL(url).pathname;
    const done = reloads()[file] ?? 0;
    if (done >= RELOADS) { giveUp(`${file}: not loaded after ${done} reloads`); return; }
    let tries = done;
    let missing = 0;
    const wait = () => later(Math.min(FIRST_MS * 2 ** tries++, LONGEST_MS), again);

    async function again() {
      if (reloading) return;
      // Начатое — держать: закончат или отменят — страница перечитается.
      if (held()) { later(FIRST_MS, again); return; }
      let status = 0;
      try { ({ status } = await fetch(url, { credentials: "same-origin" })); } catch { /* сервера ещё нет — следующая попытка */ }
      if (reloading) return;
      if (held()) { later(FIRST_MS, again); return; } // начали, пока сервер отвечал
      if (status === 401) relogin();
      if (status === 200) {
        reloading = true;
        sessionStorage.setItem(KEY, JSON.stringify({ ...reloads(), [file]: done + 1 }));
        location.reload();
        return;
      }
      missing = status === 404 ? missing + 1 : 0;
      if (missing >= MISSING) { giveUp(`${file}: no such file on the server`); return; }
      wait();
    }
    wait();
  }

  window.addEventListener("error", ({ target }) => {
    const url = target instanceof HTMLScriptElement ? target.src : target instanceof HTMLLinkElement && target.rel === "stylesheet" ? target.href : "";
    if (!url) return; // ошибка кода, картинка или шрифт — страница работает
    whole = false;
    lost(url);
  }, true);
  // Страница получена целиком — следующая потеря считается заново.
  window.addEventListener("load", () => { if (whole) sessionStorage.removeItem(KEY); });
})();
