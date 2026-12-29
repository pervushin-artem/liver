// Исходники правки Telegram-плагина Claude для проверок по тексту: корень
// console-core/plugin-reply-patch.mjs и модули plugin-patch-*.mjs, до которых доходят его
// импорты (карта — docs/ЧАТЫ.md, «Код правки плагина»). Проверки исполнением импортируют корень
// сами, а сюда остаются проверки «такая строка есть / нет». Поменялся состав — правится одно место.
import { readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL(`../../console-core/${name}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

/** Корень и модули plugin-patch-*.mjs, до которых доходят импорты. */
export const PLUGIN_PATCH_FILES = (() => {
  const seen = ["plugin-reply-patch.mjs"];
  const re = /\bfrom "\.\/(plugin-patch-[\w-]+\.mjs)"/g;
  for (let i = 0; i < seen.length; i++) {
    for (const m of read(seen[i]).matchAll(re)) if (!seen.includes(m[1])) seen.push(m[1]);
  }
  return seen;
})();

/** Вся правка плагина одним текстом: корень и модули, каждый со строкой-заголовком файла. */
export const pluginPatchSource = PLUGIN_PATCH_FILES.map((name) => `// ==== ${name}\n${read(name)}`).join("\n");
