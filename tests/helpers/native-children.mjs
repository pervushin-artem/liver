// Места страницы, где родной append, prepend или replaceChildren получает ребёнка, который бывает
// пустым: родной метод напечатает слово null, пустое пропускают addChildren и setChildren (app-dom.js).
// Без пустого обходятся только очевидные дети: вызов h(…), icon(…) или t(…), строка и имя, которое во
// всём файле объявлено одним таким вызовом, и список, собранный .map((x) => h(…)). Остальное — условие, чужая функция — через app-dom.js.

import { codeOnly } from "./js-source.mjs";

const NODE = /^(?:h|icon|t|document\.createElement|document\.createElementNS|document\.createTextNode)\(/;
const OPEN = "([{", CLOSE = ")]}";

/** Конец скобки, открытой в from; code — без строк и комментариев. */
function closing(code, from) {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    if (OPEN.includes(code[i])) depth++;
    else if (CLOSE.includes(code[i]) && --depth === 0) return i;
  }
  return code.length;
}

/** Аргументы вызова, чья скобка открыта в from. */
function argsOf(code, from) {
  const end = closing(code, from), out = [];
  let start = from + 1;
  for (let i = start; i < end; i++) {
    if (OPEN.includes(code[i])) i = closing(code, i);
    else if (code[i] === ",") { out.push(code.slice(start, i)); start = i + 1; }
  }
  return [...out, code.slice(start, end)].map((arg) => arg.trim()).filter(Boolean);
}

/** Выражение целиком — один вызов, который всегда даёт узел или строку. */
const makesNode = (text) => NODE.test(text) && closing(text, text.indexOf("(")) === text.length - 1;

/** Разворот списка, где каждый ребёнок — такой вызов: ...list.map((x) => h(…)). */
function mapsToNodes(text) {
  const arrow = /^\.\.\.[\w$.]+\.map\(\(?[^()]*\)? => /.exec(text);
  if (/^\.\.\.present\(children\)$/.test(text)) return true; // сами addChildren и setChildren
  return Boolean(arrow) && text.endsWith(")") && makesNode(text.slice(arrow[0].length, -1).trim());
}

/** Все значения имени в файле: const, let и присваивания; параметр и разбор объекта — неизвестно. */
function alwaysNode(code, name) {
  const word = name.replaceAll("$", "\\$");
  const given = [...code.matchAll(new RegExp(`(?<![\\w$.])${word}\\s*=(?![=>])\\s*`, "g"))];
  const declared = [...code.matchAll(new RegExp(`\\b(?:const|let)\\s+${word}\\s*=`, "g"))];
  const asParameter = new RegExp(`\\(([^()]*[,{\\s])?${word}([,}\\s][^()]*)?\\)\\s*(=>|\\{)|(?<![\\w$.])${word}\\s*=>`).test(code);
  return declared.length > 0 && !asParameter && given.every((m) => {
    const from = m.index + m[0].length, open = code.indexOf("(", from);
    return NODE.test(code.slice(from)) && /^\s*[;,]/.test(code.slice(closing(code, open) + 1));
  });
}

/** → ["строка: вызов"] — где родной метод может напечатать пустое. */
export function nativeEmptyChildren(source) {
  const code = codeOnly(source);
  const found = [];
  for (const m of code.matchAll(/\.(?:append|prepend|replaceChildren)\(/g)) {
    const bad = argsOf(code, m.index + m[0].length - 1).filter((arg) => !(/^(["'`])\s*\1$/.test(arg) || makesNode(arg) || mapsToNodes(arg) || (/^[\w$]+$/.test(arg) && alwaysNode(code, arg))));
    if (bad.length) found.push(`${code.slice(0, m.index).split("\n").length}: ${bad.map((arg) => arg.replace(/\s+/g, " ").slice(0, 60)).join(" | ")}`);
  }
  return found;
}
