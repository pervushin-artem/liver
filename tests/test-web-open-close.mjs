// Обзор глазами и рукой человека: что открывается щелчком по агенту и что закрывается, и высота
// консоли («Работа агента» внизу). Настоящий браузер, настоящие мышь и клавиши (события шлёт сам браузер).
// Правило одно: щелчок (Enter) по агенту или чату показывает И карточку, И консоль этого агента; закрытое
// возвращает, открытое не закрывает. Проверяются все сочетания открытого и закрытого, а не один путь.
//   LIVER_OPEN_CLOSE_SHOTS=<папка> — снимки шагов.

import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { browserCandidates } from "../console-core/platform/programs.mjs";
import { withBrowser } from "../tools/headless-browser.mjs";
import { uiWorld } from "./helpers/ui-world.mjs";

const skip = process.platform !== "linux" ? "только Linux" : browserCandidates().some((path) => existsSync(path)) ? false : "нет Chrome или Edge";
const SHOTS = process.env.LIVER_OPEN_CLOSE_SHOTS || "";
const HEIGHT = 860;
const ENTER = ["Enter", 13], ESC = ["Escape", 27];
const AGENT = '.agent-row[data-id="trips-planner"]', OTHER = '.agent-row[data-id="shop-content"]', CHAT = '.chat-row[data-id="trips-planner"]';
const CLOSE_CARD = '#agent-card [data-act="close"], #agent-card .ac-back', TOGGLE = '#term-dock [data-act="toggle"]';

/** Что видно на обзоре. Исполняется в странице. */
function seen() {
  const card = document.getElementById("agent-card"), dock = document.getElementById("term-dock");
  const shown = (el) => Boolean(el) && !el.hidden && el.getClientRects().length > 0;
  return {
    agent: new URLSearchParams(location.hash.split("?")[1]).get("agent") ?? "",
    chat: new URLSearchParams(location.hash.split("?")[1]).get("chat") ?? "",
    card: shown(card), dock: !dock.hidden && !dock.classList.contains("collapsed"),
    inCard: card.contains(dock), name: card.querySelector("#ac-title")?.textContent ?? "", title: dock.querySelector(".term-title b")?.textContent ?? "",
    height: Math.round(dock.getBoundingClientRect().height), top: Math.round(dock.getBoundingClientRect().top), bottom: Math.round(card.getBoundingClientRect().bottom),
  };
}

async function onPage(width, work) {
  const wrong = [];
  const world = await uiWorld();
  try {
    world.language("ru");
    await withBrowser(async (newPage) => {
      const page = await newPage({ width, height: HEIGHT, scale: 1, own: true });
      await page.open(await world.login());
      const look = () => page.run(`(${seen.toString()})()`);
      /** Дождаться вида: { поле: значение }; не дождались — запись, что видно вместо этого. */
      const expect = async (step, want) => {
        let now;
        const ok = () => Object.entries(want).every(([key, value]) => now[key] === value);
        for (const end = Date.now() + 3000; Date.now() < end;) {
          now = await look();
          if (ok()) return true;
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        wrong.push(`${step}: ждали ${JSON.stringify(want)}, видно ${JSON.stringify(now)}`);
        return false;
      };
      // Страница ещё дорисовывается (подписки, память): место нажатия — когда оно два раза подряд одно.
      const center = (selector) => page.run(`(async () => {
        for (let last = "", i = 0; i < 20; i++) {
          const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.getClientRects().length);
          // На высоту, где строку не закроет и высокая консоль.
          if (el && !el.closest("#agent-card, #term-dock")) window.scrollBy(0, el.getBoundingClientRect().y - 250);
          const r = (el?.matches(".row") ? el.querySelector(".nm b") : el)?.getBoundingClientRect();
          const at = r && [r.x + Math.min(r.width / 2, 40), r.y + r.height / 2];
          const free = at && el.contains(document.elementFromPoint(...at)) ? String(at) : "";
          if (free && free === last) return at;
          last = free;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return null;
      })()`);
      const click = async (selector) => {
        const at = await center(selector);
        if (!at) { wrong.push(`нечего нажать: ${selector}, ${JSON.stringify(await look())}`); return; }
        await page.mouse(at);
      };
      const enter = async (selector) => { await page.run(`document.querySelector(${JSON.stringify(selector)}).focus()`); await page.key(...ENTER); };
      const overview = async (hash = "/") => {
        await page.run(`location.hash = ${JSON.stringify(hash)}`);
        await page.until(`Boolean(document.querySelector(${JSON.stringify(AGENT)})?.getClientRects().length)`, 15_000);
      };
      const shot = async (name) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.shot(join(SHOTS, `${width}-${name}.png`), { settle: 400 }); } };
      await overview();
      await work({ page, world, look, expect, click, enter, overview, shot, wrong });
      wrong.push(...page.takeErrors().map((text) => `ошибка страницы: ${text}`));
    });
  } finally { await world.close(); }
  assert.deepEqual(wrong, [], wrong.join("\n"));
}

const BOTH = { card: true, dock: true };

for (const width of [1600, 1180, 820, 720]) test(`${width} px: щелчок и Enter по агенту и чату показывают карточку и консоль из любого сочетания`, { skip, timeout: 170_000 }, async () => {
  await onPage(width, async ({ page, expect, click, enter, overview, shot }) => {
    const sheet = width <= 720, over = width <= 900;   // карточка — лист или поверх списка: строк под ней не нажать
    await click(AGENT);
    await expect("первый щелчок", { ...BOTH, agent: "trips-planner", inCard: sheet });
    await shot("1-first-click");
    for (const [name, selector, want] of [["тот же агент", AGENT, "trips-planner"], ["чат", CHAT, "trips-planner"], ["другой агент", OTHER, "shop-content"]]) {
      for (const [how, press] of [["щелчок", click], ["Enter", enter]]) {
        for (const cardOpen of over ? [false] : [false, true]) for (const dockOpen of sheet ? [true] : [false, true]) {
          const step = `${how}, ${name}; карточка ${cardOpen ? "открыта" : "закрыта"}, консоль ${dockOpen ? "открыта" : "свёрнута"}`;
          // Исходное — теми же действиями человека: выбрать, свернуть консоль, закрыть карточку.
          if (!dockOpen) { await click(TOGGLE); await expect(`${step}: свернуть`, { dock: false, card: true }); }
          if (!cardOpen) { await click(CLOSE_CARD); await expect(`${step}: закрыть карточку`, { card: false }); }
          await press(selector);
          const ok = await expect(step, { ...BOTH, agent: want, ...(name === "чат" ? {} : { chat: "" }) });
          if (!cardOpen && dockOpen && how === "щелчок" && name === "тот же агент") await shot("2-card-closed-then-click");
          if (ok && name === "другой агент") { if (over) await click(CLOSE_CARD); await click(AGENT); await expect(`${step}: назад к первому`, { ...BOTH, agent: "trips-planner" }); }
        }
      }
    }
    // Esc: сначала карточка, потом выбор; после каждого щелчок возвращает оба.
    for (const times of [1, 2]) {
      await page.run("document.activeElement?.blur()");
      for (let i = 0; i < times; i++) await page.key(...ESC);
      await expect(`Esc ×${times}`, { card: false, agent: times === 1 ? "trips-planner" : "" });
      await click(AGENT);
      await expect(`щелчок после Esc ×${times}`, { ...BOTH, agent: "trips-planner" });
    }
    // Закрыли карточку и ушли: «назад» возвращает обзор как был, щелчок — и карточку.
    await click(CLOSE_CARD);
    await expect("закрыли перед уходом", { card: false });
    await page.run('location.hash = "/settings"');
    await page.until('routePath === "/settings" && !document.querySelector("#view > .page-loading")', 15_000);
    await page.run("history.back()");
    await page.until(`Boolean(document.querySelector(${JSON.stringify(AGENT)}))`, 15_000);
    await expect("«назад» из «Настроек»", { card: false, agent: "trips-planner" });
    await click(AGENT);
    await expect("щелчок после «назад»", { ...BOTH, agent: "trips-planner" });
    // Из раздела через меню — обзор без выбора.
    await page.run('location.hash = "/schedule"');
    await overview("/");
    await expect("обзор из меню", { card: false, agent: "" });
    await click(AGENT);
    await expect("щелчок после раздела", { ...BOTH, agent: "trips-planner" });
    // «Таймеры»: имя агента ведёт к нему — и тоже показывает оба, хотя карточку его только что закрыли.
    if (!sheet) await click(TOGGLE);
    await click(CLOSE_CARD);
    await expect("закрыли оба", { card: false });
    await page.run('location.hash = "/timers"');
    const link = '.tmr-agent[href$="agent=trips-planner"]';
    await page.until(`Boolean(document.querySelector(${JSON.stringify(link)}))`, 15_000);
    await click(link);
    await expect("имя агента в «Таймерах»", { ...BOTH, agent: "trips-planner" });
  });
});

for (const width of [1600, 1180, 820]) test(`${width} px: консоль тянется до полосы под шапкой с карточкой и без, высота одна и не теряется`, { skip, timeout: 170_000 }, async () => {
  await onPage(width, async ({ page, look, expect, click, shot, wrong }) => {
    const drag = async (to) => {
      const { top } = await look();
      const x = Math.round(width / 2);
      await page.mouse([x, top], [x, Math.round((top + to) / 2)], [x, to]);
    };
    /** Самое высокое положение: ручка — под полосой страницы, и до неё дотягивается мышь. */
    const highest = async (step) => {
      const { top, height } = await look();
      if (top < 100 || top > 140) wrong.push(`${step}: верх консоли ${top}, ждали полосу страницы под шапкой`);
      const hit = await page.run(`document.elementFromPoint(${width / 2}, ${top})?.className ?? ""`);
      if (hit !== "term-resize") wrong.push(`${step}: до ручки не дотянуться, там «${hit}»`);
      return height;
    };
    await click(AGENT);
    await expect("открыли", BOTH);
    await shot("3-drag-before");
    await drag(5);
    const tall = await highest("с карточкой");
    await shot("4-dragged-up-with-card");
    await expect("карточка — над консолью", { bottom: (await look()).top });
    // Карточке тесно — она прокручивается, и её низ достижим.
    const scrolls = await page.run('(() => { const c = document.getElementById("agent-card"); c.scrollTop = 9999; const ok = c.scrollTop > 0; c.scrollTop = 0; return ok; })()');
    if (!scrolls) wrong.push("карточка над высокой консолью не прокручивается");
    await click(CLOSE_CARD);
    await expect("та же высота без карточки", { card: false, height: tall });
    await drag(430);
    const own = (await look()).height;
    if (Math.abs(own - (HEIGHT - 430)) > 3) wrong.push(`без карточки консоль ${own}, тянули до ${HEIGHT - 430}`);
    await click(AGENT);
    await expect("та же высота с карточкой", { ...BOTH, height: own });
    await shot("5-own-height-with-card");
    await drag(5);
    await highest("с карточкой снова");
    await drag(430);
    await expect("и обратно вниз", { height: own });
    // Окно ниже — поджата, прежнее окно — прежняя; щелчок по ручке без сдвига её не портит.
    await page.resize(width, 420);
    const low = 420 - (await page.run('document.querySelector(".top").offsetHeight')) - 72;
    await expect("низкое окно: поджата", { height: low });
    await page.mouse([width / 2, (await look()).top]);
    await page.resize(width, HEIGHT);
    await expect("окно вернулось", { height: own });
    await page.run("location.reload()");
    await page.until(`Boolean(document.querySelector(${JSON.stringify(AGENT)}))`, 15_000);
    await expect("после перезагрузки", { dock: true, height: own });
  });
});
