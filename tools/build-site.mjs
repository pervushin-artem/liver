// Русская страница проекта со своим адресом (/ru/): поисковики показывают её по русским запросам.
// Делается из той же site/index.html — тексты на обоих языках лежат в ней.
//   node tools/build-site.mjs <папка сайта>   — зовёт .github/workflows/pages.yml
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "../console-core/platform/is-main.mjs";

/** Страница на русском: язык, русские название и описание (data-ru), файлы — на папку выше. */
export function russianPage(html) {
  return html
    .replace('<html lang="en">', '<html lang="ru">')
    .replace(/<title data-ru="([^"]+)">([^<]+)<\/title>/, '<title data-en="$2">$1</title>')
    .replace(/(content|href)="[^"]*" data-ru="([^"]+)"/g, '$1="$2"')
    .replace(/\b(src|href)="(images\/|favicon\.svg)/g, '$1="../$2')
    .replaceAll("url(fonts/", "url(../fonts/");
}

if (isMain(import.meta.url)) {
  const source = join(dirname(fileURLToPath(import.meta.url)), "..", "site", "index.html");
  const outDir = join(process.argv[2], "ru");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "index.html"), russianPage(readFileSync(source, "utf8")));
}
