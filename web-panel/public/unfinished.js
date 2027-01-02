// Незаконченное на странице — одна точка на всю страницу (docs/АРХИТЕКТУРА.md, «Незаконченное»).
// Программа Liver отпускает страницу окна, убранного в трей, и перечитывает её по «Обновить окно»;
// прежде она спрашивает LiverUnfinished.held(): что потерялось бы. "" — ничего.
//
// Сами видны: открытое окно-диалог и поля, которые человек изменил. Остальное объявляет тот код,
// который это завёл:
//   page(имя, есть)     — состояние страницы, живущее вне разметки (черновик мастера);
//   own(узел, имя, есть) — состояние карточки: узла на странице нет — нет и состояния;
//   begin(), during(обещание) — работа, итога которой ждёт человек (команда пульта, запрос);
//   sent(форма)         — поля ушли на сервер: вызвать возвращённое, когда он их принял.
// Выбор, который действует сразу (фильтр списка), незаконченным не бывает: у него data-instant.
// Забыть не даёт tests/test-web-unfinished.mjs.
"use strict";

(function (root) {
  const CHOICE = /^(checkbox|radio|select-one|select-multiple)$/;
  const TICK = /^(checkbox|radio)$/;
  /** Чего в поле до человека не узнали: любое его значение — новое. */
  const UNKNOWN = Symbol("unknown");

  function stateOf(field) {
    if (TICK.test(field.type)) return field.checked;
    if (field.type === "select-multiple") return [...field.selectedOptions].map((option) => option.value).join("\n");
    return field.value ?? field.textContent;
  }

  function createUnfinished(doc) {
    const pages = new Map();
    const cards = new WeakMap();
    let working = 0;

    // --- поля ---
    /** Что было в поле до человека или принято сервером: вернулось к этому — терять нечего. */
    const settled = new WeakMap();
    const edited = new Set();
    const forgetGone = () => { for (const field of edited) if (!field.isConnected) edited.delete(field); };
    // Щелчок по флажку фокус даёт не везде (WebKit), поэтому запоминаем и по нажатию; а перед
    // вводом — потому, что фокус поле могло получить, пока окно ещё не было на виду.
    const remember = ({ target }) => {
      const field = target?.closest?.("label")?.control ?? target;
      if (field?.closest && !edited.has(field)) settled.set(field, stateOf(field));
    };
    doc.addEventListener("focusin", remember, true);
    doc.addEventListener("pointerdown", remember, true);
    doc.addEventListener("beforeinput", remember, true);
    doc.addEventListener("input", ({ target }) => {
      // Печать в консоль агента уже у агента, поиск ничего не хранит.
      if (!target?.closest || target.closest(".xterm, [data-instant]") || target.type === "search") return;
      if (!settled.has(target)) settled.set(target, TICK.test(target.type) ? !target.checked : CHOICE.test(target.type) ? UNKNOWN : "");
      forgetGone();
      edited.add(target);
    }, true);
    const editedField = () => {
      forgetGone();
      return [...edited].some((field) => stateOf(field) !== settled.get(field));
    };

    function begin() {
      let going = true;
      working += 1;
      return () => { if (going) { going = false; working -= 1; } };
    }

    return {
      page(name, check) { pages.set(name, check); },
      own(node, name, check) { cards.set(node, { name, check }); node.setAttribute("data-unfinished", name); },
      begin,
      during(promise) {
        const done = begin();
        promise.then(done, done);
        return promise;
      },
      sent(container) {
        // Допечатанное, пока сервер отвечал, не отправлено — значит, и не закончено.
        const values = [...edited].filter((field) => container.contains(field)).map((field) => [field, stateOf(field)]);
        return () => { for (const [field, value] of values) settled.set(field, value); };
      },
      /** Незаконченное внутри узла: изменённое поле или своё состояние карточки. */
      within(node) {
        forgetGone();
        return [...edited].some((field) => node.contains(field) && stateOf(field) !== settled.get(field))
          || [node, ...node.querySelectorAll("[data-unfinished]")].some((card) => cards.get(card)?.check());
      },
      /** Что держит страницу: одно слово для журнала окна; "" — ничего. */
      held() {
        if (doc.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return "dialog";
        if (working > 0) return "work";
        if (editedField()) return "field";
        for (const [name, check] of pages) if (check()) return name;
        for (const node of doc.querySelectorAll("[data-unfinished]")) {
          const card = cards.get(node);
          if (card?.check()) return card.name;
        }
        return "";
      },
    };
  }

  root.LiverUnfinished = root.document ? createUnfinished(root.document) : { createUnfinished };
})(globalThis);
