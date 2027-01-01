// Страница проекта (site/index.html, публикует .github/workflows/pages.yml): оба языка
// полные, картинки и шрифты, которые она берёт, существуют там, откуда их копирует сборка.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";

import { russianPage } from "../tools/build-site.mjs";

const root = new URL("../", import.meta.url);
const html = readFileSync(new URL("site/index.html", root), "utf8");
const workflow = readFileSync(new URL(".github/workflows/pages.yml", root), "utf8");

test("каждый текст есть на двух языках: блоков en столько же, сколько ru", () => {
  const en = html.match(/\slang="en"/g).length - 1; // минус <html lang="en">
  const ru = html.match(/\slang="ru"/g).length;
  assert.ok(en > 50, `текстов мало: ${en}`);
  assert.equal(en, ru);
});

test("картинки и шрифты страницы — из файлов, которые копирует сборка", () => {
  const images = [...html.matchAll(/src="images\/([^"]+)"/g)].map((m) => m[1]);
  assert.ok(images.length >= 4);
  for (const name of images) assert.ok(existsSync(new URL(`docs/images/${name}`, root)), name);
  const fonts = [...html.matchAll(/url\(fonts\/([^)]+)\)/g)].map((m) => m[1]);
  const shipped = readdirSync(new URL("web-panel/public/", root));
  for (const name of fonts) assert.ok(shipped.includes(name), name);
  assert.ok(shipped.includes("favicon.svg"));
  for (const step of ["cp site/index.html _site/", "cp docs/images/*.png _site/images/", "cp web-panel/public/*.woff2 _site/fonts/", "cp web-panel/public/favicon.svg _site/"]) {
    assert.ok(workflow.includes(step), step);
  }
});

test("язык выбирается кнопкой и запоминается; без выбора — по языку браузера", () => {
  assert.match(html, /html\[lang="en"\] \[lang="ru"\], html\[lang="ru"\] \[lang="en"\] \{ display: none !important; \}/);
  assert.match(html, /localStorage\.setItem\("liver-lang"/);
  assert.match(html, /navigator\.language/);
});

const SITE = "https://pervushin-artem.github.io/liver/";

test("у русской страницы свой адрес: язык, название, описание и файлы — её, обе ссылаются друг на друга", () => {
  const ru = russianPage(html);
  assert.match(ru, /<html lang="ru">/);
  assert.match(ru, /<title data-en="Liver — [^"а-я]+">Liver — [^<]*[а-я][^<]*<\/title>/);
  assert.doesNotMatch(ru, /data-ru=/, "русские значения подставлены");
  for (const name of ["description", "og:title", "og:description"]) assert.match(ru, new RegExp(`"${name}" content="[^"]*[а-я]`), name);
  assert.doesNotMatch(ru, /(src|href)="(images|fonts|favicon)|url\(fonts/, "файлы лежат папкой выше");
  for (const [page, address] of [[html, SITE], [ru, `${SITE}ru/`]]) {
    assert.ok(page.includes(`<link rel="canonical" href="${address}"`), address);
    assert.ok(page.includes(`property="og:url" content="${address}"`), address);
    assert.ok(page.includes(`hreflang="en" href="${SITE}"`) && page.includes(`hreflang="ru" href="${SITE}ru/"`), address);
    assert.ok(page.includes(`property="og:image" content="${SITE}images/social-preview.png"`), "картинка — полным адресом");
  }
  const sitemap = readFileSync(new URL("site/sitemap.xml", root), "utf8");
  assert.deepEqual([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]), [SITE, `${SITE}ru/`]);
  for (const step of ["cp site/sitemap.xml _site/", "node tools/build-site.mjs _site"]) assert.ok(workflow.includes(step), step);
});
