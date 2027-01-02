// Осмотр страницы панели глазами человека (ui-walk.mjs): функция исполняется В СТРАНИЦЕ
// (DevTools) и возвращает находки [{ kind, text, where }] о том, что видно сейчас. Виды:
//   junk       — «null», «undefined», «NaN», «[object», ключ словаря или {подстановка} вместо слов;
//   empty      — видимые пустые заголовок, карточка, значение факта, кнопка без имени;
//   overflow   — текст вышел за свой блок или обрезан без многоточия;
//   scroll     — страница или окно прокручиваются вбок;
//   offscreen  — кнопка, ссылка или поле за краем окна;
//   overlap    — надписи или кнопки лежат друг на друге;
//   contrast   — текст бледнее WCAG AA (4,5; крупный — 3);
//   choice     — в переключателе выбрано не ровно одно положение;
//   repeat     — одно и то же предложение стоит на странице дважды.
// Самодостаточна: снаружи ничего не берёт, иначе не исполнится в странице.

/* global document, window, getComputedStyle, NodeFilter, HTMLElement */

/** spaces — начала ключей словаря («settings», «dash»…): по ним слово «settings.now» — ключ, а не адрес. */
export function auditPage(spaces) {
  const found = [];
  const seen = new Set();
  const modal = [...document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"]')].at(-1) ?? null;
  const root = modal ?? document.body;
  const styles = new Map();
  const styleOf = (el) => { if (!styles.has(el)) styles.set(el, getComputedStyle(el)); return styles.get(el); };
  const shownMemo = new Map();
  const shown = (el) => {
    if (!shownMemo.has(el)) shownMemo.set(el, el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }));
    return shownMemo.get(el);
  };
  const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  // Не el.id: у формы его подменяет поле с именем «id».
  const idOf = (el) => el.getAttribute("id");
  const where = (el) => {
    const parts = [];
    for (let e = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
      const mark = idOf(e) ? `#${idOf(e)}` : e.dataset.card ? `[data-card="${e.dataset.card}"]` : typeof e.className === "string" && e.className ? `.${e.className.trim().split(/\s+/).join(".")}` : "";
      parts.unshift(e.tagName.toLowerCase() + mark);
      if (idOf(e)) break;
    }
    return parts.join(" > ");
  };
  const report = (kind, text, el) => {
    const entry = { kind, text: clean(text).slice(0, 200), where: where(el) };
    const key = JSON.stringify(entry);
    if (!seen.has(key)) { seen.add(key); found.push(entry); }
  };
  const clips = (el) => /auto|scroll|hidden|clip/.test(`${styleOf(el).overflowX} ${styleOf(el).overflowY}`);
  /** Видимая часть прямоугольника: без того, что срезают прокрутка и обрезка предков. */
  const visiblePart = (rect, el) => {
    let { left, top, right, bottom } = rect;
    for (let e = el; e && e !== document.body; e = e.parentElement) {
      if (clips(e)) {
        const box = e.getBoundingClientRect();
        left = Math.max(left, box.left); top = Math.max(top, box.top); right = Math.min(right, box.right); bottom = Math.min(bottom, box.bottom);
      }
      if (styleOf(e).position === "fixed") break;
    }
    return right - left > 1 && bottom - top > 1 ? { left, top, right, bottom } : null;
  };

  // --- все видимые надписи ----------------------------------------------------------------
  const leaves = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || !node.data.trim() || ["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "OPTION"].includes(el.tagName) || !shown(el) || el.closest(".visually-hidden")) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    leaves.push({ node, el, rect, text: clean(node.data), lines: [...range.getClientRects()] });
  }

  // --- слова, которых человек видеть не должен ----------------------------------------------
  const FILE = /\.(?:mjs|js|cjs|json|md|log|txt|ps1|cmd|exe|sh|html|toml|env|com|org|dev|ru|desktop|app|dmg)$/i;
  const junkIn = (text) => {
    const word = /(?:^|[^\p{L}\p{N}_"'«])(null|undefined|NaN|\[object [A-Za-z]+\])(?![\p{L}\p{N}_])/u.exec(text);
    if (word) return word[1];
    const braces = /\{[a-z][a-z0-9_]*\}/i.exec(text);
    if (braces) return braces[0];
    for (const [key] of text.matchAll(/\b[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+\b/g)) if (spaces.includes(key.split(".")[0]) && !FILE.test(key)) return key;
    return null;
  };
  const isTerminal = (el) => Boolean(el.closest(".xterm, .term-body, pre, code, .mono"));
  for (const { el, text } of leaves) { const junk = isTerminal(el) ? null : junkIn(text); if (junk) report("junk", `${junk} — ${text}`, el); }
  for (const el of root.querySelectorAll("[title], [aria-label], [placeholder], [alt]")) {
    if (!shown(el)) continue;
    for (const name of ["title", "aria-label", "placeholder", "alt"]) {
      const junk = junkIn(el.getAttribute(name) ?? "");
      if (junk) report("junk", `${name}: ${junk} — ${el.getAttribute(name)}`, el);
    }
  }
  const titleJunk = junkIn(document.title);
  if (titleJunk) report("junk", `title: ${document.title}`, document.body);

  // --- пустое ------------------------------------------------------------------------------
  const hasContent = (el) => clean(el.textContent) || el.querySelector("img, svg, input, select, textarea, canvas, button");
  for (const el of root.querySelectorAll("h1, h2, h3, h4, li, dd, .card, .callout, summary, legend, label")) {
    if (!shown(el) || hasContent(el)) continue;
    const box = el.getBoundingClientRect();
    if (box.width > 1 && box.height > 1) report("empty", el.tagName.toLowerCase(), el);
  }
  const controls = [...root.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea, [role="switch"]')].filter((el) => shown(el) && !el.closest(".xterm"));
  for (const el of controls) {
    const label = clean(el.textContent) || el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || el.labels?.length || el.querySelector("img[alt]")?.alt
      || el.getAttribute("aria-hidden") === "true" || el.closest("label, .field, fieldset");
    if (!label) report("empty", "кнопка или поле без имени", el);
  }

  // --- текст и его место --------------------------------------------------------------------
  for (const { el, rect, text } of leaves) {
    // Надпись, которой не осталось места, не видна совсем: она есть в подсказке строки.
    if (isTerminal(el) || (styleOf(el).display !== "inline" && el.getBoundingClientRect().width < 1)) continue;
    for (let e = el; e && e !== root; e = e.parentElement) {
      const style = styleOf(e);
      const box = e.getBoundingClientRect();
      if (style.display !== "inline" && box.width > 0) {
        if (clips(e)) {
          const cut = /hidden|clip/.test(style.overflowX) && rect.right > box.right + 1.5;
          const low = /hidden|clip/.test(style.overflowY) && e.scrollHeight > e.clientHeight + 3 && rect.bottom > box.bottom + 3;
          if (cut && style.textOverflow !== "ellipsis") report("overflow", `обрезано: ${text}`, el);
          else if (low && style.webkitLineClamp === "none" && style.textOverflow !== "ellipsis") report("overflow", `обрезано снизу: ${text}`, el);
          break;
        }
        if (rect.right > box.right + 1.5 || rect.left < box.left - 1.5) { report("overflow", `вышло за край: ${text}`, el); break; }
      }
      if (/absolute|fixed/.test(style.position)) break;
    }
  }
  const ruler = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  for (const el of controls) {
    if (!/^(?:INPUT|TEXTAREA)$/.test(el.tagName) || !el.placeholder || el.value || el.tagName === "TEXTAREA") continue;
    const style = styleOf(el);
    ruler.font = style.font;
    const room = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    if (ruler.measureText(el.placeholder).width > room + 2) report("overflow", `подсказка поля обрезана: ${el.placeholder}`, el);
  }

  // --- окно ---------------------------------------------------------------------------------
  const page = document.documentElement;
  if (page.scrollWidth > page.clientWidth + 1) report("scroll", `страница шире окна на ${page.scrollWidth - page.clientWidth} px`, document.body);
  if (modal && modal.scrollWidth > modal.clientWidth + 1) report("scroll", `окно прокручивается вбок на ${modal.scrollWidth - modal.clientWidth} px`, modal);
  const inScroller = (el) => { for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) if (/auto|scroll/.test(styleOf(e).overflowX) && e.scrollWidth > e.clientWidth + 1) return true; return false; };
  for (const el of controls) {
    const box = el.getBoundingClientRect();
    if (box.width < 2 || box.height < 2 || inScroller(el)) continue;
    if (box.right > page.clientWidth + 1 || box.left < -1) report("offscreen", clean(el.textContent) || el.getAttribute("aria-label") || el.name, el);
  }

  // --- наложения ----------------------------------------------------------------------------
  const layerOf = (el) => { for (let e = el; e && e !== document.body; e = e.parentElement) if (/fixed|sticky|absolute/.test(styleOf(e).position) || e.tagName === "DIALOG") return e; return document.body; };
  const boxes = [...leaves.filter((l) => !l.el.closest(".xterm")).flatMap((l) => l.lines.map((line) => ({ el: l.el, box: visiblePart(line, l.el), text: l.text }))),
    ...controls.filter((el) => !["A", "LABEL"].includes(el.tagName)).map((el) => ({ el, box: visiblePart(el.getBoundingClientRect(), el), text: clean(el.textContent) || el.getAttribute("aria-label") || el.name || el.type }))]
    .filter((b) => b.box).map((b) => ({ ...b, layer: layerOf(b.el) })).sort((a, b) => a.box.top - b.box.top);
  for (let i = 0; i < boxes.length; i += 1) {
    const a = boxes[i];
    for (let j = i + 1; j < boxes.length && boxes[j].box.top < a.box.bottom - 2; j += 1) {
      const b = boxes[j];
      if (a.layer !== b.layer || a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const width = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const height = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      if (width > 3 && height > 4) report("overlap", `«${a.text.slice(0, 60)}» и «${b.text.slice(0, 60)}»`, b.el);
    }
  }

  // --- контраст -----------------------------------------------------------------------------
  const pixels = new Map();
  const rgba = (color) => {
    if (!pixels.has(color)) {
      ruler.clearRect(0, 0, 1, 1); ruler.fillStyle = color; ruler.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ruler.getImageData(0, 0, 1, 1).data;
      pixels.set(color, [r, g, b, a / 255]);
    }
    return pixels.get(color);
  };
  const over = (top, under) => top.slice(0, 3).map((v, i) => v * top[3] + under[i] * (1 - top[3])).concat(1);
  const light = (c) => { const [r, g, b] = c.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  for (const { el, text } of leaves) {
    if (!/[\p{L}\p{N}]/u.test(text) || isTerminal(el) || el.closest(':disabled, [aria-disabled="true"], [aria-hidden="true"]')) continue;
    const layers = [];
    let opacity = 1, image = false;
    for (let e = el; e; e = e.parentElement) {
      const style = styleOf(e);
      opacity *= Number(style.opacity);
      if (style.backgroundImage !== "none") { image = true; break; }
      const back = rgba(style.backgroundColor);
      if (back[3] > 0) layers.push(back);
      if (back[3] === 1) break;
    }
    if (image) continue;
    const back = layers.reverse().reduce((under, top) => over(top, under), [255, 255, 255, 1]);
    const ink = rgba(styleOf(el).color);
    const fore = over([ink[0], ink[1], ink[2], ink[3] * opacity], back);
    const [hi, lo] = [light(fore), light(back)].sort((x, y) => y - x);
    const ratio = (hi + 0.05) / (lo + 0.05);
    const size = parseFloat(styleOf(el).fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(styleOf(el).fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5) - 0.02) report("contrast", `${ratio.toFixed(2)} — ${text}`, el);
  }

  // --- выбор и повторы ----------------------------------------------------------------------
  for (const group of root.querySelectorAll('.seg, [role="radiogroup"]')) {
    const options = [...group.querySelectorAll(":scope > button[aria-pressed], :scope > [role=radio]")].filter(shown);
    if (options.length < 2 || group.hasAttribute("data-multi")) continue;
    const on = options.filter((o) => (o.getAttribute("aria-pressed") ?? o.getAttribute("aria-checked")) === "true").length;
    if (on > 1 || (on === 0 && group.classList.contains("seg"))) report("choice", `выбрано ${on} из ${options.length}: ${options.map((o) => clean(o.textContent)).join(" / ")}`, group);
  }
  const sentences = new Map();
  for (const el of root.querySelectorAll("p, li, .hint, .muted, h1, h2, h3, summary, legend, span")) {
    if (!(el instanceof HTMLElement) || !shown(el) || el.querySelector("p, li, .hint, span") || el.closest(".row, .tmr-item, .hour, .field, .chatview, .act, pre, table")) continue;
    for (const part of clean(el.textContent).split(/(?<=[.!?…])\s+/)) {
      if (part.length < 30) continue;
      if (sentences.has(part) && sentences.get(part) !== el) report("repeat", part, el);
      else sentences.set(part, el);
    }
  }
  return found;
}

/** Видимые слова страницы по блокам — для чтения человеком: что сказано и в каком порядке. */
export function visibleText() {
  const modal = [...document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"]')].at(-1);
  return (modal ?? document.body).innerText.replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").trim();
}
