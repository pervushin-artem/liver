// Живое состояние страницы: статус флота, консоли и память агентов — одним запросом GET /api/live
// (web-panel/server-live.mjs) вместо трёх опросов. Страница называет метки того, что у неё есть; сервер
// отвечает, когда что-то изменилось, и только изменившимся, а иначе держит запрос до 25 с и отвечает
// пустым. Данные те же — страница не узнаёт о них ничего и DOM не трогает. Логика без DOM: её же грузят
// тесты в Node (tests/test-web-live.mjs).
//
// Повтор — опросом страницы (polls.js): ответили — следующий запрос сразу; нет связи, отказ или пустой
// ответ без ожидания — через retryMs. Окно скрыли — запрос оборван, и ни одного нового.
"use strict";

(function (root) {
  /**
   * ask(путь, signal) → ответ сервера; polls — LiverPolls. number() — номер вопроса, общий с прямыми запросами;
   * shown(путь, номер, ответ) — показанное: прямой ответ на вопрос старше его уже не заменит (newest, app-api.js).
   */
  function createLive({ ask, polls, number = () => 0, shown = () => {}, retryMs = 4000, now = () => Date.now(), onError = (error) => console.error(error) }) {
    const parts = new Map();   // имя → { tag, path, when, onData }
    let flight = null;         // запрос, который ждёт: { controller, names }
    let poll = null;

    const wanted = () => [...parts].filter(([, part]) => part.when());
    /** Запрос больше не нужен такой, как ушёл: оборвать; его ответ уже не применяется. */
    function drop() { flight?.controller.abort(); flight = null; }

    async function run() {
      const asked = wanted();
      if (!asked.length) return retryMs;
      const mine = flight = { controller: new AbortController(), names: asked.map(([name]) => name) };
      const startedAt = now(), order = number();
      const query = new URLSearchParams(asked.map(([name, part]) => [name, part.tag]));
      let answer = null;
      try { answer = await ask(`/api/live?${query}`, mine.controller.signal); } catch { /* сеть или сессия — следующая попытка */ }
      if (flight !== mine) return 0;
      flight = null;
      if (!answer) return retryMs;
      const news = Object.entries(answer).filter(([name]) => parts.has(name));
      for (const [name, { tag, data }] of news) {
        const part = parts.get(name);
        part.tag = tag;
        if (part.path) shown(part.path, order, { ...data, tag });
        try { part.onData(data); } catch (error) { onError(error); }
      }
      return news.length || now() - startedAt >= retryMs ? 0 : retryMs;
    }

    polls.watch((shown) => { if (!shown) drop(); });
    return {
      /** Часть name: when() — нужна ли сейчас; path — прямой запрос о том же (learned); onData(данные) — изменилась. */
      part(name, { path = null, when = () => true, onData }) { parts.set(name, { tag: "", path, when, onData }); },
      /** Начать; страница сменилась и понадобилась часть, которой в запросе нет, — спросить заново. */
      wake() {
        poll ??= polls.every(retryMs, run);
        if (flight && wanted().every(([name]) => flight.names.includes(name))) return;
        drop();
        poll.wake();
      },
      /** Прямой ответ на path показан: его метка — новая точка отсчёта. */
      learned(path, tag = "") {
        for (const part of parts.values()) {
          if (part.path !== path || part.tag === tag) continue;
          part.tag = tag;
          drop();
        }
      },
    };
  }

  root.LiverLive = { createLive };
})(globalThis);
