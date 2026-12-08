// Окно выбора языка. При первом запуске (язык панели ещё не выбран) оно встаёт
// раньше любого другого интерфейса — как при включении нового телефона; потом его
// открывает кнопка языка в шапке. Тексты окна — из словаря подсвеченного языка:
// выбрал «Русский» — окно тут же говорит по-русски.
"use strict";

(function (root) {
  /**
   * languages — [{id, name}]; initial — какой язык подсвечен; dictionary(lang) —
   * Promise словаря {messages, fallback, lang}; choose(lang) — сохранить выбор;
   * cancelable — можно закрыть без выбора (не при первом запуске).
   * Возвращает Promise выбранного языка (или null, если окно закрыли).
   */
  function show({ languages, initial, dictionary, choose, cancelable = false }) {
    return new Promise((resolve) => {
      let current = languages.some((l) => l.id === initial) ? initial : languages[0]?.id;
      let t = (key) => key;
      const el = (tag, attrs = {}, ...children) => {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) {
          if (k === "class") node.className = v;
          else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
          else node.setAttribute(k, v);
        }
        node.append(...children);
        return node;
      };
      const title = el("h1", { id: "welcome-title" });
      const lead = el("p", { class: "lead" });
      const list = el("div", { class: "choices", role: "radiogroup", "aria-labelledby": "welcome-title" });
      const go = el("button", { type: "button", class: "primary big" });
      const box = el("div", { class: "welcome-card" }, el("div", { class: "wordmark", "aria-hidden": "true" }, "LIVER", el("i", {}, "_")), title, lead, list, go);
      const overlay = el("div", { class: "welcome", role: "dialog", "aria-modal": "true", "aria-labelledby": "welcome-title" }, box);

      function close(value) {
        overlay.remove();
        document.removeEventListener("keydown", onKey);
        resolve(value);
      }
      function onKey(e) { if (e.key === "Escape" && cancelable) close(null); }

      function paint() {
        title.textContent = t("welcome.title");
        lead.textContent = t("welcome.lead");
        go.textContent = t("welcome.continue");
        // Та же карточка-радио, что в мастере «Новый агент» (.choice в style.css).
        list.replaceChildren(...languages.map((l) => el("div", {
          class: `choice${l.id === current ? " on" : ""}`, role: "radio", "aria-checked": l.id === current ? "true" : "false", tabindex: "0", lang: l.id,
          onclick: () => select(l.id),
          onkeydown: (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); select(l.id); } },
        }, el("span", { class: "choice-dot", "aria-hidden": "true" }), el("span", { class: "choice-body" }, el("b", {}, l.name)))));
        overlay.setAttribute("lang", current);
      }
      async function select(id) {
        current = id;
        paint();
        list.querySelector(".choice.on")?.focus();
        try {
          const d = await dictionary(id);
          if (current !== id) return;   // успели выбрать другой
          t = root.I18n.create(d.messages, d.lang, d.fallback);
        } catch { /* без словаря — ключи, но выбор всё равно работает */ }
        paint();
      }
      go.addEventListener("click", async () => {
        go.disabled = true;
        try { await choose(current); close(current); }
        catch { go.disabled = false; }
      });
      if (cancelable) overlay.addEventListener("click", (e) => { if (e.target === overlay) close(null); });
      document.addEventListener("keydown", onKey);
      document.body.append(overlay);
      paint();
      select(current).then(() => go.focus());
    });
  }

  root.LiverWelcome = { show };
})(globalThis);
