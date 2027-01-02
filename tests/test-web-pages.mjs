// Переход между разделами (docs/АРХИТЕКТУРА.md, «Переход между разделами») в настоящем окне и с медленным сервером:
// раздел нарисован, не дожидаясь ответов; ответы меняют только то, что изменилось.
//
// Нужен Electron из desktop/node_modules (npm ci в desktop); его нет — тест пропускается.

import assert from "node:assert/strict";
import { test } from "node:test";

import { SECTIONS, SLOW_MS, SLOW_PATH, measurePages, visitScript } from "../tools/measure-pages.mjs";
import { skip } from "./helpers/web-ux.mjs";

/** От нажатия до нарисованного раздела. */
const DRAWN_MAX_MS = 100;
const panel = (script) => measurePages((path) => import(new URL(`../${path}`, import.meta.url).href), 20, { script, requests: false });

test(`сервер отвечает на ${SLOW_MS} мс позже: раздел нарисован за ${DRAWN_MAX_MS} мс, ответы ничего не сдвигают`, { skip, timeout: 300_000 }, async () => {
  // Каждый — дважды впервые и дважды снова: одну заминку машины проверок за страницу не принимаем.
  const { visits } = await panel(visitScript(SECTIONS, [[true, false], [true, true], [true, false], [true, true]]));
  for (const section of SECTIONS) {
    for (const again of [false, true]) {
      const own = visits.filter((visit) => visit.section === section && visit.again === again);
      const what = `${section}, ${again ? "снова" : "впервые"}: ${JSON.stringify(own)}`;
      assert.equal(own.length, 2, what);
      assert.ok(Math.min(...own.map((visit) => visit.drawnMs)) <= DRAWN_MAX_MS, what);
      assert.ok(Math.min(...own.map((visit) => visit.shift)) <= (again ? 0.01 : 0.1), what);
    }
  }
});

const STAY = `(async () => {
  const failures = [];
  const check = (what, ok) => { if (!ok) failures.push(what); };
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  const frame = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
  const until = async (ready) => { const end = performance.now() + 15000; while (!ready()) { if (performance.now() > end) return false; await pause(20); } return true; };
  const go = async (section) => { location.hash = "#" + section; await frame(); };
  const rows = () => [...document.querySelectorAll(".tmr-item")];
  await fetch("${SLOW_PATH}?ms=${SLOW_MS}");

  await go("/timers");
  check("впервые: заголовок и место под ответ", document.querySelector("main h1")?.textContent.trim() && document.querySelector("main .waiting[aria-busy]") && !rows().length);
  check("впервые: ответ встал на место", await until(() => rows().length === 20) && !document.querySelector("main .waiting"));
  await go("/privacy");

  const ask = api;
  let changed = false;
  api = async (method, path, body) => {
    const answer = await ask(method, path, body);
    if (path !== "/api/timers") return answer;
    changed = true;
    return { ...answer, timers: answer.timers.map((timer, i) => (i === 3 ? { ...timer, title: "Changed" } : timer)) };
  };
  await go("/timers");
  const before = rows();
  check("снова: прежнее сразу", before.length === 20 && !changed);
  before[0].querySelector(".tmr-toggle").click();
  const button = before[5].querySelector("button");
  button.focus();
  window.scrollTo(0, 150);
  const at = window.scrollY;
  check("страница прокручивается", at > 0);
  check("пришло новое", await until(() => rows().some((row) => row.textContent.includes("Changed"))));
  const after = rows();
  check("заменена одна строка: " + after.filter((row) => !before.includes(row)).length, after.filter((row) => !before.includes(row)).length === 1);
  check("прокрутка", window.scrollY === at);
  check("фокус", document.activeElement === button);
  check("раскрытое", before[0].isConnected && before[0].classList.contains("open"));
  api = ask;

  await go("/agent/a0");
  const field = document.querySelector('#agent-settings input:not([type="checkbox"])');
  field.focus();
  field.value = "начатое";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  check("агент: ответы пришли", await until(() => document.querySelector("#agent-prompt textarea") && !document.querySelector("main .waiting")));
  await pause(300);
  check("начатое", field.isConnected && field.value === "начатое" && document.activeElement === field);
  field.value = field.defaultValue;
  field.blur();

  await go("/");
  await pause(${SLOW_MS} + 800);
  check("в покое ничего не движется: " + document.getAnimations().length, document.getAnimations().length === 0);
  document.querySelector("main").replaceChildren(JSON.stringify(failures));
})()`;

test("ответы меняют только изменившееся: прокрутка, фокус, раскрытое и начатое — на месте; в покое ничего не движется", { skip, timeout: 180_000 }, async () => {
  assert.deepEqual((await panel(STAY)).visits, []);
});
