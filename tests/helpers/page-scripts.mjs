// Скрипты страницы панели — ровно те, что подключает web-panel/public/index.html, в его
// порядке. Новый файл страницы попадает во все проверки (имена, innerHTML, словарь) сам.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Чужой код, вложенный как есть: его не правят и не переводят, проверки его не касаются.
export const VENDOR_SCRIPTS = Object.freeze(["xterm.js", "xterm-addon-fit.js"]);

/** Все <script src> страницы: имена файлов в web-panel/public/. */
export function pageScriptTags(html = readFileSync(join(root, "web-panel", "public", "index.html"), "utf8")) {
  return [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
}

/** Свои скрипты страницы (без вложенного чужого кода). Вложенный, которого нет в разметке, — ошибка. */
export function pageScripts(html) {
  const tags = pageScriptTags(html);
  const missing = VENDOR_SCRIPTS.filter((name) => !tags.includes(name));
  if (missing.length) throw new Error(`в index.html нет вложенных скриптов ${missing.join(", ")} — убрать их из VENDOR_SCRIPTS`);
  return tags.filter((name) => !VENDOR_SCRIPTS.includes(name));
}

/** Код страницы: части app-*.js и корень app.js — в порядке index.html (docs/АРХИТЕКТУРА.md, «Код страницы»). */
export function appScripts(html) {
  const parts = pageScripts(html).filter((name) => name === "app.js" || name.startsWith("app-"));
  if (parts.at(-1) !== "app.js") throw new Error("корень страницы app.js — последним из app*.js в index.html");
  return parts;
}
