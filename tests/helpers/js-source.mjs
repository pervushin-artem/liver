// Разбор исходников JS для тестов-сканеров (tests/test-no-windows.mjs,
// tests/test-code-standard.mjs): код отдельно от комментариев, строк и регулярных выражений.

/**
 * Текст JS, где содержимое комментариев, регулярных выражений и (если strings) строк
 * заменено пробелами той же длины: имя внутри строки — не вызов, переводы строк на месте.
 * comments — сюда складываются сами комментарии.
 */
export function codeOnly(text, { strings = true, comments = [] } = {}) {
  const out = text.split("");
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== "\n" && out[k] !== "\r") out[k] = " "; };
  const n = text.length;
  const braces = []; // открытые { в каждой ${…} шаблонной строки
  let i = 0;
  let prev = "";
  const template = () => { // i — после ` или }; true — вошли в ${…}
    const start = i;
    while (i < n) {
      if (text[i] === "\\") { i += 2; continue; }
      if (text[i] === "`") { if (strings) blank(start, i); i++; return false; }
      if (text[i] === "$" && text[i + 1] === "{") { if (strings) blank(start, i); i += 2; return true; }
      i++;
    }
    if (strings) blank(start, n);
    return false;
  };
  while (i < n) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") { const e = text.indexOf("\n", i); const end = e < 0 ? n : e; comments.push(text.slice(i, end)); blank(i, end); i = end; continue; }
    if (c === "/" && text[i + 1] === "*") { const e = text.indexOf("*/", i + 2); const end = e < 0 ? n : e + 2; comments.push(text.slice(i, end)); blank(i, end); i = end; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      if (strings) blank(i + 1, j);
      i = j + 1; prev = "a"; continue;
    }
    if (c === "`") { i++; if (template()) braces.push(0); prev = "a"; continue; }
    if (c === "/" && (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || /(^|[^\w$])(return|typeof|case|in|of|delete|void|throw|new|yield|await)\s*$/.test(text.slice(Math.max(0, i - 12), i)))) {
      let j = i + 1;
      let inClass = false;
      while (j < n && text[j] !== "\n") {
        if (text[j] === "\\") { j += 2; continue; }
        if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        else if (text[j] === "/" && !inClass) break;
        j++;
      }
      blank(i + 1, j);
      i = j + 1; prev = "a"; continue;
    }
    if (braces.length && c === "{") braces[braces.length - 1]++;
    if (braces.length && c === "}") {
      if (braces[braces.length - 1] === 0) { braces.pop(); i++; if (template()) braces.push(0); prev = "a"; continue; }
      braces[braces.length - 1]--;
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out.join("");
}
