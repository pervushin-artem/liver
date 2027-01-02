// Страница панели: переводы. Словарь с сервера, t(), подписи разметки index.html, окно
// выбора языка, язык дат и чисел, фраза с узлами-вставками (tNodes).
"use strict";

// Переводы (docs/ПЕРЕВОДЫ.md): весь видимый текст страницы — t("ключ", {подстановки}),
// фразы лежат в locales/<язык>/*.json. Словарь приходит с сервера при запуске;
// фраза прямо в коде не пройдёт tests/test-i18n.mjs.
let t = (key) => key;
let i18n = null;   // {language, lang, languages}
// Словарь загружен: консоли (terminals.js) ждут его, прежде чем рисовать подписи.
let i18nLoaded = () => {};
const i18nReady = new Promise((resolve) => { i18nLoaded = resolve; });

async function loadI18n(lang) {
  const d = await api("GET", lang ? `/api/i18n/${lang}` : "/api/i18n");
  t = globalThis.I18n.create(d.messages, d.lang, d.fallback);
  globalThis.AgentDash.setTranslator(t);
  globalThis.AgentMemory.setTranslator(t);
  i18n ={ language: d.language, lang: d.lang, languages: d.languages };
  document.documentElement.lang = d.lang;
  translateStatic();
  document.body.classList.add("worded");
  i18nLoaded();
  return d;
}

/** Текст разметки index.html: data-i18n — содержимое, data-i18n-<атрибут> — атрибут. */
function translateStatic(scope = document) {
  for (const el of scope.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
  for (const attr of ["title", "aria-label", "placeholder"]) {
    for (const el of scope.querySelectorAll(`[data-i18n-${attr}]`)) el.setAttribute(attr, t(el.getAttribute(`data-i18n-${attr}`)));
  }
}

/** Окно выбора языка: при первом запуске — обязательно, из шапки — с отменой. */
async function chooseLanguage({ first = false } = {}) {
  // Первый раз окно говорит по-английски — международный язык.
  const initial = first ? "en" : i18n.lang;
  const picked = await globalThis.LiverWelcome.show({
    languages: i18n.languages, initial, cancelable: !first,
    dictionary: (lang) => api("GET", `/api/i18n/${lang}`),
    choose: (lang) => api("PUT", "/api/language", { language: lang }),
  });
  if (picked) await loadI18n();
  return picked;
}

/** Язык для дат и чисел на странице — язык интерфейса. */
function uiLocale() { return i18n?.lang ?? "ru"; }

/** Фраза с вставками-узлами: «Откройте {bot} — …» → текст и узлы по порядку. */
function tNodes(key, nodes) {
  return t(key).split(/(\{[a-zA-Z0-9_]+\})/).map((part) => {
    const m = /^\{([a-zA-Z0-9_]+)\}$/.exec(part);
    return m && nodes[m[1]] !== undefined ? nodes[m[1]] : part;
  }).filter((part) => part !== "");
}
