// Повторяющаяся работа страницы — один механизм на всю страницу (docs/АРХИТЕКТУРА.md, «Код
// страницы», «Скрытое окно»). Пока окно или вкладка скрыты (document.visibilityState не
// "visible": окно убрано в трей, свёрнуто, вкладка в фоне), страница не спрашивает сервер и не
// держит ни одного таймера опроса: таймеры сняты, а не «тикают и выходят». Окно снова видно —
// сразу то, чей срок прошёл, пока его не было, остальное — в свой срок.
//
// every(ms, run) — run раз в ms; следующий раз — через ms после конца предыдущего (запросы не
// наслаиваются). run вернул false — опрос кончился сам, число — следующий раз через столько мс (0 — сразу). later(ms, run) — один раз, но тоже только
// в видимом окне (цепочки «спросить ещё раз через секунду»). watch(fn) — fn(видно ли) на каждую
// смену видимости, для того, что не опрос (поток экрана консоли). Чистая логика без DOM: её же
// грузят тесты в Node (tests/test-web-polls.mjs); на странице — LiverPolls.every и т. д.
"use strict";

(function (root) {
  function createPolls({ visible, now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id),
    onError = (error) => console.error(error) }) {
    const polls = new Set();
    const watchers = new Set();

    function every(everyMs, run) {
      const poll = { timer: null, busy: false, stopped: false, last: now() };
      const arm = (delay) => {
        if (poll.stopped || poll.busy || poll.timer !== null || !visible()) return;
        poll.timer = setTimer(fire, Math.max(0, delay));
      };
      async function fire() {
        poll.timer = null;
        if (poll.stopped || poll.busy || !visible()) return;
        poll.busy = true;
        poll.last = now();
        let next = null;
        // Сбой одного раза не останавливает опрос: следующий раз — в свой срок.
        try { next = await run(); } catch (error) { onError(error); }
        poll.busy = false;
        if (next === false) handle.stop(); else arm(typeof next === "number" ? next : everyMs);
      }
      poll.pause = () => { if (poll.timer !== null) { clearTimer(poll.timer); poll.timer = null; } };
      poll.resume = () => arm(poll.last + everyMs - now());
      const handle = {
        /** Сейчас, не дожидаясь срока (переход на страницу); идёт или окно скрыто — ничего. */
        wake() { poll.pause(); return fire(); },
        stop() { poll.stopped = true; poll.pause(); polls.delete(poll); },
      };
      polls.add(poll);
      arm(everyMs);
      return handle;
    }

    // Разовый: и сбой в run его кончает — иначе он повторялся бы каждые ms без конца.
    const later = (ms, run) => every(ms, async () => {
      try { await run(); } catch (error) { onError(error); }
      return false;
    });

    function watch(fn) {
      watchers.add(fn);
      return () => watchers.delete(fn);
    }

    /** Видимость сменилась: скрыто — таймеры сняты, видно — сразу то, чей срок прошёл. */
    function changed() {
      const shown = visible();
      for (const poll of [...polls]) if (shown) poll.resume(); else poll.pause();
      for (const fn of [...watchers]) {
        try { fn(shown); } catch (error) { onError(error); }
      }
    }

    return {
      every, later, watch, changed, visible: () => visible(),
      /** Сколько опросов заведено и у скольких сейчас стоит таймер (для тестов). */
      get size() { return polls.size; },
      get armed() { return [...polls].filter((p) => p.timer !== null).length; },
    };
  }

  // На странице — один набор на всю страницу; в Node (тесты) — только createPolls.
  const doc = root.document;
  if (doc && typeof doc.addEventListener === "function") {
    const page = createPolls({ visible: () => doc.visibilityState === "visible" });
    doc.addEventListener("visibilitychange", page.changed);
    page.createPolls = createPolls;
    root.LiverPolls = page;
  } else root.LiverPolls = { createPolls };
})(globalThis);
