// Окно выбора языка. При первом запуске (язык панели ещё не выбран) оно встаёт
// раньше любого другого интерфейса — как при включении нового телефона; потом его
// открывает «Сменить язык» в «Настройках». Тексты окна — из словаря подсвеченного языка:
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
      const title = h("h1", { id: "welcome-title" });
      const lead = h("p", { class: "lead" });
      const list = h("div", { class: "choices", role: "radiogroup", "aria-labelledby": "welcome-title" });
      const go = h("button", { type: "button", class: "primary big" });
      const box = h("div", { class: "welcome-card" }, h("div", { class: "wordmark", "aria-hidden": "true" }, "LIVER", h("i", {}, "_")), title, lead, list, go);
      const overlay = h("div", { class: "welcome", role: "dialog", "aria-modal": "true", "aria-labelledby": "welcome-title" }, box);

      function close(value) {
        overlay.remove();
        document.removeEventListener("keydown", onKey);
        resolve(value);
      }
      function onKey(e) { if (e.key === "Escape" && cancelable) close(null); }

      function paint() {
        // Смена языка — не первое знакомство: без приветствия.
        title.textContent = t(cancelable ? "settings.language" : "welcome.title");
        lead.textContent = t("welcome.lead");
        lead.hidden = cancelable;
        go.textContent = t("welcome.continue");
        // Та же карточка-радио, что в мастере «Новый агент» (.choice в style.css).
        list.replaceChildren(...languages.map((l) => h("div", {
          class: `choice${l.id === current ? " on" : ""}`, role: "radio", "aria-checked": l.id === current ? "true" : "false", tabindex: "0", lang: l.id,
          onclick: () => select(l.id),
          onkeydown: (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); select(l.id); } },
        }, h("span", { class: "choice-dot", "aria-hidden": "true" }), h("span", { class: "choice-body" }, h("b", {}, l.name)))));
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
