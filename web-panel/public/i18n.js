// Переводы интерфейса. Один файл на страницу и на ядро: страница берёт его из
// globalThis.I18n, сервер и ядро (console-core/i18n.mjs) — тем же файлом через vm.
//
// Словари — locales/<язык>/*.json (см. docs/ПЕРЕВОДЫ.md). Ключ фразы плоский и
// единый на все файлы языка: «nav.overview». Значение — строка с подстановками
// {name} или объект форм числа {one, few, many, other} (Intl.PluralRules); число
// для выбора формы — параметр count. Не нашлось фразы в выбранном языке — берётся
// запасной (английский), не нашлось и там — показывается сам ключ: пустая кнопка
// хуже видимой ошибки, а тест tests/test-i18n.mjs не пускает такое в main.
"use strict";

(function (root) {
  const FALLBACK = "en";

  function pick(value, params, lang) {
    if (value && typeof value === "object") {
      const count = Number(params?.count);
      let form = "other";
      try { form = new Intl.PluralRules(lang).select(Number.isFinite(count) ? count : 0); } catch { /* неизвестный язык */ }
      return value[form] ?? value.other ?? "";
    }
    return String(value);
  }

  function fill(text, params) {
    if (!params) return text;
    return text.replace(/\{([a-zA-Z0-9_]+)\}/g, (all, name) => (params[name] === undefined || params[name] === null ? all : String(params[name])));
  }

  /**
   * messages — {ключ: значение} выбранного языка, fallback — запасного.
   * Возвращает t(key, params) и вспомогательное.
   */
  function create(messages, lang, fallback = {}) {
    const own = messages ?? {};
    const spare = fallback ?? {};
    function render(key, params, depth) {
      const value = Object.prototype.hasOwnProperty.call(own, key) ? own[key]
        : Object.prototype.hasOwnProperty.call(spare, key) ? spare[key] : undefined;
      if (value === undefined) return key;
      return fill(pick(value, params, lang), nested(params, depth));
    }
    // Подстановка — вложенная фраза { key, params } (ошибка ядра ключом словаря внутри
    // другой фразы): она тоже на этом языке, а не готовым текстом на языке того, кто её
    // поймал. Ключа нет в словаре (чужая ошибка со своим key) — её text, а не сам ключ, как
    // у messageOf. Глубина ограничена: данные из файла не зациклят перевод.
    function nested(params, depth) {
      if (!params || typeof params !== "object") return params;
      let out = null;
      for (const [name, value] of Object.entries(params)) {
        if (!value || typeof value !== "object" || typeof value.key !== "string") continue;
        if (!out) out = { ...params };
        const known = Object.prototype.hasOwnProperty.call(own, value.key) || Object.prototype.hasOwnProperty.call(spare, value.key);
        out[name] = known && depth < 3 ? render(value.key, value.params, depth + 1) : String(value.text ?? value.key);
      }
      return out || params;
    }
    const t = (key, params) => render(key, params, 0);
    t.has = (key) => Object.prototype.hasOwnProperty.call(own, key) || Object.prototype.hasOwnProperty.call(spare, key);
    t.lang = lang;
    return t;
  }

  /** Подстановки фразы ({name}) — для проверки, что переводы не потеряли ни одной. */
  function placeholders(value) {
    const texts = value && typeof value === "object" ? Object.values(value) : [value];
    const names = new Set();
    for (const text of texts) for (const m of String(text).matchAll(/\{([a-zA-Z0-9_]+)\}/g)) names.add(m[1]);
    return [...names].sort();
  }

  root.I18n = { create, placeholders, FALLBACK };
})(globalThis);
