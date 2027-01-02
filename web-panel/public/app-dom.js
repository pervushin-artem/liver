// Страница панели: построение разметки. h() вместо innerHTML: в данных — имена, роли и id,
// которые вписывает человек, и вставка их как HTML открыла бы XSS. Здесь же уведомление
// (toast), значки, «Подробнее» с копированием и общие поля форм.
"use strict";

const $view = document.getElementById("view");

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "value") el.value = value;
    // Через CSSOM, а не атрибутом: CSP панели запрещает встроенные стили в разметке.
    else if (key === "style") el.style.cssText = value;
    else if (key === "checked" || key === "selected") el[key] = Boolean(value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  return addChildren(el, children);
}

// Родной append напечатал бы null и false словами. Ребёнок бывает пустым — только через эти две
// (tests/test-web-dash.mjs); списки детей, в том числе вложенные, раскрываются.
const present = (children) => children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);
/** Добавить детей; пустое пропускается. */
function addChildren(el, ...children) {
  el.append(...present(children));
  return el;
}
/** Заменить всех детей; пустое пропускается. */
function setChildren(el, ...children) {
  el.replaceChildren(...present(children));
  return el;
}

function toast(text, error = false) {
  const el = document.getElementById("toast");
  el.textContent = text;
  el.className = error ? "toast error" : "toast";
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, error ? 6000 : 2500);
}

// --- Значки -----------------------------------------------------------------------
// Рисуются через DOM (createElementNS), а не строкой разметки: CSP панели и правило
// «никакого innerHTML» действуют и здесь.
const ICONS = {
  stop: [["rect", { x: 4, y: 4, width: 8, height: 8, rx: 1.2 }]],
  start: [["path", { d: "M5.5 3.8v8.4L12 8z", "stroke-linejoin": "round" }]],
  restart: [["path", { d: "M12.6 9.6A4.8 4.8 0 1 1 11.4 4.4" }], ["path", { d: "M12 2.6v2.6H9.4", "stroke-linejoin": "round" }]],
  log: [["path", { d: "M3 4.5h10M3 8h10M3 11.5h6" }]],
  settings: [["path", { d: "M2.5 5h6M11.5 5h2M2.5 11h2M7.5 11h6" }], ["circle", { cx: 10, cy: 5, r: 1.5 }], ["circle", { cx: 6, cy: 11, r: 1.5 }]],
  chevron: [["path", { d: "M4.5 6.2 8 9.8l3.5-3.6", "stroke-linejoin": "round" }]],
  more: [["circle", { cx: 3.5, cy: 8, r: 0.6 }], ["circle", { cx: 8, cy: 8, r: 0.6 }], ["circle", { cx: 12.5, cy: 8, r: 0.6 }]],
  check: [["path", { d: "M3.2 8.4 6.3 11.4 12.8 4.8", "stroke-linejoin": "round" }]],
  moon: [["path", { d: "M12.8 9.6A5.2 5.2 0 1 1 6.4 3.2a4.2 4.2 0 0 0 6.4 6.4z", "stroke-linejoin": "round" }]],
  search: [["circle", { cx: 7, cy: 7, r: 4.3 }], ["path", { d: "m10.3 10.3 3.2 3.2" }]],
  menu: [["path", { d: "M2.5 4.5h11M2.5 8h11M2.5 11.5h11" }]],
  terminal: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "m4.8 6.4 1.8 1.6-1.8 1.6M8.4 10h2.8", "stroke-linejoin": "round" }]],
  lock: [["rect", { x: 3.5, y: 7, width: 9, height: 6.5, rx: 1.5 }], ["path", { d: "M5.5 7V5a2.5 2.5 0 0 1 5 0v2" }]],
  close: [["path", { d: "M4 4l8 8M12 4l-8 8" }]],
  wide: [["path", { d: "M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9.2 6.8M2.5 13.5l4.3-4.3", "stroke-linejoin": "round" }]],
  back: [["path", { d: "M9.8 3.5 5.3 8l4.5 4.5", "stroke-linejoin": "round" }]],
  plus: [["path", { d: "M8 3.5v9M3.5 8h9" }]],
  folder: [["path", { d: "M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z", "stroke-linejoin": "round" }]],
};

function icon(name, size = 16) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": 1.5, "stroke-linecap": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
  for (const [tag, attrs] of ICONS[name] ?? []) {
    const shape = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) shape.setAttribute(k, v);
    svg.append(shape);
  }
  return svg;
}

// --- Технические подробности -------------------------------------------------------
// Правило владельца: id, пути, команды консоли не стираются, а убираются с глаз — под
// «Подробнее» или «Для разработчика», с кнопкой «Копировать».

/** Кнопка «Копировать» рядом со значением. */
function copyButton(text) {
  return h("button", { type: "button", class: "small ghost copy", "data-copy": "", title: t("common.copy"), "aria-label": `${t("common.copy")}: ${text}`, onclick: async (e) => {
    e.stopPropagation();
    try { await navigator.clipboard.writeText(text); toast(t("common.copied")); } catch { toast(t("common.copy_failed"), true); }
  } }, t("common.copy"));
}

/** Свёрнутый блок технических значений: [[подпись, значение], …]; пустые значения пропускаются. */
// Раскрытые «Подробнее» по ключу: карточка перерисовывается на каждом опросе (память процесса
// меняется), и без этого раскрытое схлопывалось под рукой, не дав нажать «Копировать».
const openTech = new Set();
function techDetails(rows, summary = t("common.details"), key = "") {
  return h("details", { class: "tech", open: Boolean(key) && openTech.has(key),
    ontoggle: key ? (e) => { if (e.currentTarget.open) openTech.add(key); else openTech.delete(key); } : null }, h("summary", {}, summary),
    h("dl", {}, rows.filter(([, value]) => value).map(([label, value]) => [h("dt", {}, label), h("dd", {}, h("code", { class: "mono" }, value), " ", copyButton(value))])));
}

function field(label, control, hint) {
  return h("div", { class: "field" }, h("label", {}, label, hint ? h("span", { class: "hint" }, " — ", hint) : null), control);
}

/** Выбор из значений: на виду — подпись словами, сырое значение — в подсказке варианта. */
function optionSelect(name, values, labels, value) {
  return h("select", { name }, values.map((v) => h("option", { value: v, selected: v === value, title: v }, labels?.[v] ?? v)));
}

function checkbox(name, checked, text, hint) {
  return h("div", { class: "field" }, h("label", {}, h("input", { type: "checkbox", name, checked, style: "width:auto;margin-right:8px" }),
    text, hint ? h("span", { class: "hint" }, ` — ${hint}`) : null));
}
