// Исходник сервера веб-панели для проверок по тексту. Сервер — корень web-panel/server.mjs и
// модули server-*.mjs, которые он собирает (карта — docs/АРХИТЕКТУРА.md, «Код веб-сервера»);
// проверки исполнением поднимают сервер (startServer), а сюда остаются проверки «такая строка
// в сервере есть / нет». Поменялся состав сервера — правится одно место.
import { readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL(`../../web-panel/${name}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

/** Файлы сервера: корень и модули server-*.mjs, до которых доходят его импорты. */
export const SERVER_FILES = (() => {
  const seen = ["server.mjs"];
  for (let i = 0; i < seen.length; i++) {
    for (const m of read(seen[i]).matchAll(/\bfrom "\.\/(server-[\w-]+\.mjs)"/g)) if (!seen.includes(m[1])) seen.push(m[1]);
  }
  return seen;
})();

/** Текст одного файла сервера. */
export const serverFile = (name) => read(name);

/** Весь сервер одним текстом: корень и модули, каждый со строкой-заголовком файла. */
export const serverSource = SERVER_FILES.map((name) => `// ==== ${name}\n${read(name)}`).join("\n");
