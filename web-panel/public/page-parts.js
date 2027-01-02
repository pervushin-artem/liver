// Части раздела: на странице меняется только то, что изменилось (docs/АРХИТЕКТУРА.md, «Переход между разделами»).
// Раздел рисуется сразу из того, что странице уже известно; свежие данные приходят следом, и раздел собирается
// ещё раз — но на месте остаётся каждая часть, чьи данные прежние: с прокруткой, фокусом, раскрытым и начатым.
//
// part(имя, данные, build, fill) — часть: build() строит узел, только когда его нет или данные другие; fill(узел)
// зовётся каждый раз — для вложенных частей. В данных — всё, что build берёт, обработчики нажатий тоже: чего в них
// нет, то у оставшейся части останется прежним. Готовый узел вместо части годится для неподвижного
// (заголовок, вводная): он остаётся, если новый точно такой же и нажимать в нём нечего.
// place(куда, части, { enter, force }) — разложить. enter: "all" — проявить всё (открыли раздел), "new" — только
// то, чего не было. force — построить заново всё: человек сохранил, и прежнее уже не его.
"use strict";

(function (root) {
  const ACTIVE = "a[href], button, input, select, textarea, summary, [tabindex]";
  const TYPING = ":is(input, select, textarea):not([data-instant])";   // выбор, который действует сразу, — не начатое
  const stamps = new WeakMap();   // узел → { name, about }

  function part(name, about, build, fill = null) { return { name, about: JSON.stringify(about) ?? "", build, fill }; }
  const lazy = (item) => typeof item.build === "function";
  const nameOf = (item, index) => (lazy(item) ? item.name : stamps.get(item)?.name ?? `#${index}`);
  const still = (node) => !node.matches(ACTIVE) && !node.querySelector(ACTIVE);

  /** Человек в этой части работает: печатает или оставил незаконченное (unfinished.js). */
  function held(node) {
    const focused = node.ownerDocument.activeElement;
    return Boolean(focused && node.contains(focused) && focused.matches(TYPING)) || root.LiverUnfinished.within(node);
  }

  function stays(was, item, force) {
    if (!lazy(item)) return !stamps.has(was) && still(was) && was.isEqualNode(item);
    return !force && (stamps.get(was)?.about === item.about || held(was));
  }

  /** Фокус был на кнопке заменённой части — он на такой же кнопке новой. */
  function keepFocus(was, next) {
    const focused = was.ownerDocument.activeElement;
    if (!focused || !was.contains(focused)) return () => {};
    const index = [was, ...was.querySelectorAll(ACTIVE)].indexOf(focused);
    return () => {
      const same = [next, ...next.querySelectorAll(ACTIVE)][index];
      if (same?.tagName === focused.tagName) same.focus({ preventScroll: true });
    };
  }

  /** Слова с data-says, которые стали другими (состояние, число), проявляются на месте. */
  function markChanged(was, next) {
    const before = was.querySelectorAll("[data-says]");
    for (const [index, el] of next.querySelectorAll("[data-says]").entries()) {
      if (before[index] && before[index].textContent !== el.textContent) el.classList.add("appear");
    }
  }

  function place(box, items, { enter = "", force = false } = {}) {
    const old = enter === "all" ? new Map() : new Map([...box.children].map((node, index) => [stamps.get(node)?.name ?? `#${index}`, node]));
    const after = [];
    const next = items.flat(Infinity).filter(Boolean).map((item, index) => {
      const was = old.get(nameOf(item, index));
      let node = was;
      if (!was || !stays(was, item, force)) {
        node = lazy(item) ? item.build() : item;
        if (lazy(item)) stamps.set(node, { name: item.name, about: item.about });
        if (enter === "all" || (enter === "new" && !was)) node.classList.add("appear");
        else if (was?.classList.contains("waiting")) node.classList.add("appear");   // ответ пришёл на своё место
        else if (was) { markChanged(was, node); after.push(keepFocus(was, node)); }
      }
      item.fill?.(node);
      return node;
    });
    const staying = new Set(next);
    for (const node of [...box.childNodes]) if (!staying.has(node)) node.remove();
    // Оставшиеся не переставляются: вынутый из страницы узел теряет прокрутку и фокус.
    let at = box.firstChild;
    for (const node of next) {
      if (node === at) at = at.nextSibling;
      else box.insertBefore(node, at);
    }
    for (const done of after) done();
  }

  /** Часть, которая обновляет себя сама (живое состояние), заменила свой узел: он — та же часть. */
  function replace(was, next) {
    if (stamps.has(was)) stamps.set(next, stamps.get(was));
    markChanged(was, next);
    was.replaceWith(next);
  }

  // Проявились — класс не нужен: иначе узел, который спрятали и показали, проявлялся бы снова.
  root.document?.addEventListener("animationend", ({ target }) => target.classList.remove("appear"));

  /** Место части, ответа для которой ещё нет: её заголовок и rows серых строк. */
  function waiting(name, title, rows = 3, className = "card") {
    return part(name, ["waiting", title], () => h("div", { id: name, class: `${className} waiting`, "aria-busy": "true" }, title ? h("h2", {}, title) : null, Array.from({ length: rows }, () => h("i"))));
  }

  root.PageParts = { part, place, replace, waiting };
})(globalThis);
