// Осмотр страниц панели (tests/test-ui-walk-ru.mjs, tests/test-ui-walk-en.mjs): пройти сцены
// (ui-scenes.mjs) в окнах трёх ширин и собрать находки (ui-audit.mjs) и ошибки страницы.
//   LIVER_UI_WALK_SHOTS=<папка> — ещё и снимки окна и видимые слова каждой сцены (.github/workflows/ui-walk.yml);
//   LIVER_UI_WALK_ONLY=<выражение> — только сцены с таким номером.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { browserCandidates } from "../../console-core/platform/programs.mjs";
import { withBrowser } from "../../tools/headless-browser.mjs";
import { auditPage, visibleText } from "./ui-audit.mjs";
import { SCENES } from "./ui-scenes.mjs";
import { uiWorld, walkPrelude } from "./ui-world.mjs";

const WIDTHS = [1600, 1180, 720];
const HEIGHT = 860;
const TABS = 6;
/** Вёрстка на всех системах одна, а обход небыстрый: в проверках — только на Linux. */
const skip = process.platform !== "linux" ? "только Linux" : browserCandidates().some((path) => existsSync(path)) ? false : "нет Chrome или Edge";

const LOCALES = new URL("../../locales/ru/", import.meta.url);
const SPACES = [...new Set(readdirSync(LOCALES).flatMap((file) => Object.keys(JSON.parse(readFileSync(new URL(file, LOCALES), "utf8"))).map((key) => key.split(".")[0])))];
const FRAMES = "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))";

/** Пройти сцены на языке lang. Ответ: [{ scene, width, kind, text, where }]. */
async function walkPages(lang) {
  const only = process.env.LIVER_UI_WALK_ONLY ? new RegExp(process.env.LIVER_UI_WALK_ONLY) : null;
  const queue = SCENES.filter((s) => !only || only.test(s.id));
  const shots = process.env.LIVER_UI_WALK_SHOTS ? join(process.env.LIVER_UI_WALK_SHOTS, lang) : "";
  if (shots) for (const dir of ["window", "page", "card", "text"]) mkdirSync(join(shots, dir), { recursive: true });
  const found = [];
  const world = await uiWorld();
  try {
    world.language(lang);
    await withBrowser(async (newPage) => {
      await Promise.all(Array.from({ length: TABS }, async () => {
        const page = await newPage({ width: WIDTHS[1], height: HEIGHT, scale: 1, own: true });
        const guest = await newPage({ width: WIDTHS[1], height: HEIGHT, scale: 1, own: true });
        await page.open(await world.login());
        for (let scene = queue.shift(); scene; scene = queue.shift()) {
          try { found.push(...await walkScene(scene.signedOut ? guest : page, scene, { world, lang, shots })); }
          catch (error) { found.push({ scene: scene.id, width: 0, kind: "broken", text: String(error.message).slice(0, 600), where: "" }); }
        }
      }));
    });
  } finally { await world.close(); }
  return found;
}

/** Одна сцена: открыть, сделать, осмотреть в каждой ширине. */
async function walkScene(page, scene, { world, lang, shots }) {
  const { id, hash, api, seed, act, ready, card, widths = WIDTHS, signedOut, fixed, expected } = scene;
  const quiet = () => page.until("window.__uiWalk.quiet()", 20_000).then(() => page.run(FRAMES));
  await page.resize(widths.at(-1) === 720 && widths.length === 1 ? 720 : WIDTHS[1], HEIGHT);
  if (signedOut) await page.open(world.base);
  else {
    const forget = await page.before(walkPrelude({ lang, api, seed }));
    try {
      page.takeErrors();
      await page.open(`${world.base}?scene=${encodeURIComponent(id)}#${hash}`);
      await page.until(ready ? `(${ready.toString()})()` : `typeof routePath !== "undefined" && routePath === ${JSON.stringify(hash.split("?")[0])} && !document.querySelector("#view > .page-loading")`, 20_000);
      await quiet();
      if (act) { await page.run(`(async () => { await (${act.toString()})(); })()`); await quiet(); }
    } finally { await forget(); }
  }
  const found = [];
  const note = (width, list) => found.push(...list.map((entry) => ({ scene: id, width, ...entry })));
  for (const width of widths) {
    await page.resize(width, HEIGHT);
    await page.run(FRAMES);
    if (!signedOut) await quiet();
    note(width, await page.run(`(${auditPage.toString()})(${JSON.stringify(SPACES)})`));
    if (shots) {
      if (card) await page.run(`document.querySelector(${JSON.stringify(card)})?.scrollIntoView({ block: "center" })`);
      await page.shot(join(shots, "window", `${id}-${width}.png`), { settle: 250 });
      if (width === WIDTHS[1] && card && await page.run(`Boolean(document.querySelector(${JSON.stringify(card)}))`)) await page.shot(join(shots, "card", `${id}.png`), { around: card, margin: 8, settle: 0 });
      const height = fixed ? 0 : await page.run("document.querySelector('dialog[open]') ? 0 : document.documentElement.scrollHeight");
      if (height > HEIGHT && !card) {
        await page.resize(width, Math.min(height, 6000));
        await page.shot(join(shots, "page", `${id}-${width}.png`), { settle: 250 });
        await page.resize(width, HEIGHT);
      }
    }
  }
  if (card && !await page.run(`Boolean(document.querySelector(${JSON.stringify(card)}))`)) note(0, [{ kind: "broken", text: `нет карточки ${card}`, where: "" }]);
  if (shots) writeFileSync(join(shots, "text", `${id}.txt`), card ? await page.run(`document.querySelector(${JSON.stringify(card)})?.innerText ?? ""`) : await page.run(`(${visibleText.toString()})()`));
  // expected — отказ, ради которого сцена и заведена.
  note(0, page.takeErrors().filter((text) => !expected?.test(text)).map((text) => ({ kind: "error", text: text.slice(0, 400), where: "" })));
  return found;
}

/** Находки — по одной строке, одинаковые в разных сценах и ширинах — вместе. */
function findingLines(found) {
  const groups = new Map();
  for (const { scene, width, kind, text, where } of found) {
    const key = `${kind}: ${text} @ ${where}`;
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(width ? `${scene}:${width}` : scene);
  }
  return [...groups].map(([key, at]) => `${key} [${[...at].slice(0, 4).join(", ")}${at.size > 4 ? ` и ещё ${at.size - 4}` : ""}]`).sort();
}

// Негатив-контроль осмотра: каждая строка — разметка с одним изъяном и вид находки.
const FLAWS = [
  ["junk", "<p>null</p>"], ["junk", "<p>settings.now</p>"], ["junk", "<p>Вышла {version}</p>"], ["junk", '<button title="[object Object]">Да</button>'],
  ["empty", '<div class="card" style="height:40px"></div>'], ["empty", '<h2 style="height:20px"></h2>'], ["empty", "<button></button>"], ["empty", "<dl><dt>Память</dt><dd style=\"height:20px\"><span></span></dd></dl>"],
  ["overflow", '<div style="width:60px;white-space:nowrap">Надпись шире своего места</div>'], ["overflow", '<div style="width:60px;white-space:nowrap;overflow:hidden">Надпись шире своего места</div>'],
  ["scroll", '<div style="width:5000px;height:5px"></div>'], ["offscreen", '<button style="position:fixed;left:-40px;top:0">Меню</button>'],
  ["overlap", '<div style="position:relative;height:40px"><p style="margin:0">Первая надпись</p><p style="margin:-20px 0 0">Вторая надпись</p></div>'],
  ["contrast", '<p style="color:#aaa">Бледно</p>'], ["choice", '<div class="seg"><button aria-pressed="false">Да</button><button aria-pressed="false">Нет</button></div>'],
  ["repeat", "<p>Одно и то же длинное предложение.</p><p>Одно и то же длинное предложение.</p>"],
];
const FINE = '<div class="card"><h2>Заголовок</h2><p>Обычный текст карточки.</p><div class="seg"><button aria-pressed="true">Да</button><button aria-pressed="false">Нет</button></div></div>';

/** Тесты одного языка: осмотр видит каждый изъян, а страницы панели их не имеют. */
export function walkTest(lang) {
  test("осмотр находит каждый вид изъяна, а на исправной разметке молчит", { skip }, async () => {
    await withBrowser(async (newPage) => {
      const page = await newPage({ width: 800, height: 600, scale: 1, own: true });
      const kinds = async (html) => {
        await page.run(`document.body.innerHTML = ${JSON.stringify(html)}`);
        return (await page.run(`(${auditPage.toString()})(["settings"])`)).map((entry) => entry.kind);
      };
      assert.deepEqual(await kinds(FINE), []);
      for (const [kind, html] of FLAWS) assert.ok((await kinds(html)).includes(kind), `не найдено «${kind}»: ${html}`);
    });
  });
  test("страницы панели: ни «null», ни пустых карточек, ни обрезанных и бледных надписей", { skip }, async () => {
    const lines = findingLines(await walkPages(lang));
    if (process.env.LIVER_UI_WALK_SHOTS) writeFileSync(join(process.env.LIVER_UI_WALK_SHOTS, `found-${lang}.txt`), lines.join("\n"));
    assert.deepEqual(lines, [], `находок: ${lines.length}\n${lines.join("\n")}`);
  });
}
