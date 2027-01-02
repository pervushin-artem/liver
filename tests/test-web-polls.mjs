// Опрос страницы (web-panel/public/polls.js) — тем же файлом через vm, с подставными часами и
// таймерами: скрытое окно не держит ни одного таймера и не спрашивает сервер, вернулось — сразу
// то, чей срок прошёл; запросы не наслаиваются; false — конец. И правило для всего кода страницы:
// повторяющаяся работа — только через него (docs/АРХИТЕКТУРА.md, «Скрытое окно»).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";

import { pageScripts } from "./helpers/page-scripts.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8").replace(/^\uFEFF/, "");

/** polls.js в своём контексте; doc — подставной document (или без него, как в Node). */
function loadPolls(doc) {
  const sandbox = { console };
  sandbox.globalThis = sandbox;
  if (doc) sandbox.document = doc;
  runInNewContext(read("web-panel/public/polls.js"), sandbox, { filename: "polls.js" });
  return sandbox.LiverPolls;
}

/** Набор опросов с часами clock и таймерами timers (id → {fn, at}); run(ms) — прожить ms. */
function harness() {
  const state = { clock: 1_000_000, visible: true, timers: new Map(), nextId: 1, errors: [] };
  const polls = loadPolls().createPolls({
    visible: () => state.visible, now: () => state.clock,
    setTimer: (fn, ms) => { const id = state.nextId++; state.timers.set(id, { fn, at: state.clock + ms, ms }); return id; },
    clearTimer: (id) => state.timers.delete(id),
    onError: (error) => state.errors.push(error.message),
  });
  async function run(ms) {
    const until = state.clock + ms;
    for (;;) {
      const due = [...state.timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      state.timers.delete(due[0]);
      state.clock = Math.max(state.clock, due[1].at);
      // Не ждать сам опрос: медленный ответ тест отпускает сам (release), а время идёт.
      due[1].fn();
      await new Promise((r) => setImmediate(r));
    }
    state.clock = until;
  }
  return { state, polls, run };
}

test("опрос: раз в срок, скрытое окно — ни таймера, ни вызова; вернулось — сразу, если срок прошёл", async () => {
  const { state, polls, run } = harness();
  let calls = 0;
  polls.every(4000, () => { calls += 1; });
  await run(12_000);
  assert.equal(calls, 3, "раз в 4 с");
  state.visible = false;
  polls.changed();
  assert.equal(polls.armed, 0, "скрыто — таймер снят");
  assert.equal(state.timers.size, 0);
  await run(60_000);
  assert.equal(calls, 3, "скрытое окно не зовёт ничего");
  state.visible = true;
  polls.changed();
  assert.deepEqual([...state.timers.values()].map((t) => t.ms), [0], "вернулось, срок прошёл — сразу");
  await run(0);
  assert.equal(calls, 4);
  // Скрыли ненадолго — не сразу, а в свой срок: окно, которое мигает, не засыпает сервер запросами.
  await run(1000);
  state.visible = false; polls.changed();
  await run(500);
  state.visible = true; polls.changed();
  assert.deepEqual([...state.timers.values()].map((t) => t.ms), [2500], "срок не прошёл — в свой срок");
  await run(2500);
  assert.equal(calls, 5);
});

test("опрос: следующий раз — после конца предыдущего; wake — сразу, но не поверх идущего; false — конец; сбой не останавливает", async () => {
  const { state, polls, run } = harness();
  let release;
  let calls = 0;
  const slow = polls.every(1000, () => { calls += 1; return new Promise((ok) => { release = ok; }); });
  await run(1000);
  assert.equal(calls, 1);
  await run(5000);
  assert.equal(calls, 1, "ответа нет — новый запрос не начинается");
  assert.equal(polls.armed, 0, "и таймера нет");
  slow.wake();
  assert.equal(calls, 1, "wake поверх идущего — ничего");
  release();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([...state.timers.values()].map((t) => t.ms), [1000], "следующий — через срок после ответа");
  slow.wake();
  assert.equal(calls, 2, "wake — сразу");
  assert.equal(polls.armed, 0, "таймер срока снят до ответа");
  release();
  await new Promise((r) => setImmediate(r));
  slow.stop();
  assert.equal(polls.size, 0, "stop — опрос забыт");
  await run(10_000);
  assert.equal(calls, 2);

  let left = 3;
  polls.every(1000, () => (--left > 0));
  await run(10_000);
  assert.equal(left, 0, "false — опрос кончился сам");
  assert.equal(polls.size, 0);

  // Число — свой срок следующего раза: 0 — сразу.
  const at = [], waits = [0, 500, 1000];
  const own = polls.every(1000, () => { at.push(state.clock); return waits.shift(); });
  const began = state.clock;
  await run(3500);
  assert.deepEqual(at.map((time) => time - began), [1000, 1000, 1500, 2500, 3500]);
  own.stop();

  let failing = 0;
  const broken = polls.every(1000, () => { failing += 1; throw new Error("сеть"); });
  await run(3000);
  assert.equal(failing, 3, "сбой одного раза — следующий в свой срок");
  assert.deepEqual(state.errors, ["сеть", "сеть", "сеть"], "сбой не глотается молча");
  broken.stop();

  state.visible = false;
  polls.changed();
  let hidden = 0;
  const h = polls.every(1000, () => { hidden += 1; });
  h.wake();
  await run(5000);
  assert.equal(hidden, 0, "заведённый в скрытом окне и wake — ничего, пока не видно");
  state.visible = true;
  polls.changed();
  await run(0);
  assert.equal(hidden, 1, "окно вернулось — сразу");
});

test("later — один раз и только в видимом окне; watch — каждая смена видимости", async () => {
  const { state, polls, run } = harness();
  let fired = 0;
  polls.later(1000, () => { fired += 1; });
  state.visible = false;
  polls.changed();
  await run(5000);
  assert.equal(fired, 0, "срок прошёл в скрытом окне — ждёт");
  const seen = [];
  const unwatch = polls.watch((shown) => seen.push(shown));
  state.visible = true;
  polls.changed();
  await run(5000);
  assert.equal(fired, 1, "окно вернулось — один раз");
  assert.equal(polls.size, 0, "и забыт");
  state.visible = false; polls.changed();
  unwatch();
  state.visible = true; polls.changed();
  assert.deepEqual(seen, [true, false], "watch — до отписки");
  let broken = 0;
  polls.later(1000, () => { broken += 1; throw new Error("сбой"); });
  await run(10_000);
  assert.equal(broken, 1, "сбой в разовом — не повтор каждую секунду");
  assert.equal(polls.size, 0);
  assert.deepEqual(state.errors, ["сбой"], "и не молча");
});

test("на странице — один набор, подписанный на visibilitychange; в Node — только createPolls", () => {
  const listeners = [];
  const doc = { visibilityState: "visible", addEventListener: (type, fn) => listeners.push([type, fn]) };
  const page = loadPolls(doc);
  assert.deepEqual(listeners.map(([type]) => type), ["visibilitychange"]);
  assert.equal(page.visible(), true);
  doc.visibilityState = "hidden";
  assert.equal(page.visible(), false, "видимость — document.visibilityState");
  assert.equal(typeof page.createPolls, "function");
  assert.deepEqual(Object.keys(loadPolls()), ["createPolls"]);
});

// Повторяющаяся работа страницы — только через polls.js: ни setInterval, ни своей проверки
// видимости. Разовые setTimeout (уведомление, задержка ввода) остаются. Ожидания после нажатия
// (итог команды, новый сервер после перезапуска) — разовые и ограничены сроком, их держит ревью.
test("код страницы: таймеры опроса и видимость — только в polls.js", () => {
  const rules = [
    [/\bsetInterval\s*\(/, "setInterval — LiverPolls.every"],
    [/\bclearInterval\s*\(/, "clearInterval — .stop() опроса"],
    [/visibilityState|visibilitychange|document\.hidden\b/, "своя проверка видимости — LiverPolls.visible()/watch()"],
  ];
  const files = pageScripts().filter((name) => name !== "polls.js");
  assert.ok(files.includes("app.js") && files.includes("terminals.js") && !files.includes("xterm.js"), "обход кода страницы не сломан");
  const found = [];
  for (const name of files) {
    const code = read(`web-panel/public/${name}`).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const [pattern, why] of rules) if (pattern.test(code)) found.push(`${name}: ${why}`);
  }
  assert.deepEqual(found, []);
  // Негатив-контроль: правило ловит то, что должно.
  assert.ok(rules[0][0].test("setInterval(poll, 4000)") && rules[2][0].test('if (document.visibilityState !== "visible")') && rules[2][0].test("document.hidden"));
  const html = read("web-panel/public/index.html");
  assert.ok(html.indexOf('src="polls.js"') < html.indexOf('src="i18n.js"'), "polls.js — до всего кода страницы");
});
