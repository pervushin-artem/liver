// Первый скрипт страницы (web-panel/public/page-load.js) — настоящий файл, вокруг подмены окна: страница без
// своего скрипта перечитывается, когда его снова отдают, но не по кругу и не посреди начатого; сервер просит
// войти — вход тем же правилом, что у api(). В настоящем окне — test-desktop-e2e.mjs и test-web-unfinished.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInContext, createContext } from "node:vm";

const read = (name) => readFileSync(new URL(`../web-panel/public/${name}`, import.meta.url), "utf8");
const ORIGIN = "http://127.0.0.1:1";

/** Страница: answers — статусы ответов сервера по очереди (последний повторяется, 0 — сервера нет); store — её sessionStorage. */
function open({ app = true, answers = [200], store = new Map(), held = () => "", reading = false } = {}) {
  const on = {}, timers = [], went = [], said = [], banner = { hidden: true };
  let asked = 0;
  class Script { constructor(src) { this.src = src; } }
  const page = createContext({
    navigator: { userAgent: app ? "Mozilla/5.0 Electron/40" : "Mozilla/5.0" }, URL, HTMLScriptElement: Script, HTMLLinkElement: class {},
    console: { error: (text) => said.push(text) },
    document: { readyState: reading ? "loading" : "complete", getElementById: (id) => (reading ? null : id === "page-lost" ? banner : null),
      addEventListener: (type, run) => { on[type] = () => { reading = false; run(); }; } },
    location: { assign: (url) => went.push(url), reload: () => went.push("reload") },
    sessionStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: (key) => store.delete(key) },
    setTimeout: (run, ms) => timers.push({ run, ms }), addEventListener: (type, run) => { on[type] = run; },
    fetch: async () => { const status = answers[Math.min(asked++, answers.length - 1)]; if (!status) throw new TypeError("Failed to fetch"); return { status }; },
    LiverUnfinished: { held: () => held() },
  });
  page.window = page;
  runInContext(read("page-load.js"), page);
  return {
    went, said, drawn: () => on.DOMContentLoaded(), tells: () => !banner.hidden, asked: () => asked, waiting: () => timers.length, relogin: () => runInContext("relogin()", page),
    lose: (name) => on.error({ target: new Script(`${ORIGIN}/${name}`) }), loaded: () => on.load(),
    /** Дождаться следующей попытки; → сколько её ждали. */
    async step() { const { run, ms } = timers.shift(); await run(); return ms; },
  };
}

test("файл снова отдают — страница перечитывается; сервера нет — паузы растут до предела", async () => {
  const page = open({ answers: [0, 0, 0, 503, 0, 0, 200] });
  page.lose("dash.js");
  const waits = [];
  while (!page.went.length) waits.push(await page.step());
  assert.deepEqual([waits, page.went, page.waiting()], [[1000, 2000, 4000, 8000, 15_000, 15_000, 15_000], ["reload"], 0]);
});

test("потеряны два файла сразу — перезагрузка одна", async () => {
  const page = open();
  page.lose("dash.js"); page.lose("app.js");
  await Promise.all([page.step(), page.step()]);
  assert.deepEqual(page.went, ["reload"]);
});

test("начатое на странице держит её: ни перезагрузки, ни входа, пока не закончат", async () => {
  for (const status of [200, 401]) {
    let held = "field";
    const page = open({ answers: [status], held: () => held });
    page.lose("dash.js");
    for (let i = 0; i < 5; i++) await page.step();
    assert.deepEqual([page.went, page.asked()], [[], 0]);
    held = "";
    assert.equal(await page.step(), 1000);
    assert.deepEqual(page.went, [status === 200 ? "reload" : "/liver-relogin"]);
  }
  // Начали, пока сервер отвечал.
  const held = ["", "field", ""];
  const page = open({ held: () => held.shift() ?? "" });
  page.lose("dash.js");
  await page.step();
  assert.deepEqual(page.went, []);
  await page.step();
  assert.deepEqual(page.went, ["reload"]);
});

test("сервер просит войти: программа — по свежей ссылке, один раз; браузер — страница «нужен вход»; правило то же, что у api()", async () => {
  const app = open({ answers: [401] });
  app.lose("app-api.js");
  await app.step(); await app.step();
  app.relogin();
  assert.deepEqual(app.went, ["/liver-relogin"], "просьба уже у программы");
  const browser = open({ app: false, answers: [401] });
  browser.lose("app-api.js");
  await browser.step();
  assert.deepEqual(browser.went, ["/signin"]);
  assert.match(read("app-api.js"), /response\.status === 401[^\n]*relogin\(\)/);
  assert.doesNotMatch(read("app-api.js"), /function relogin|liver-relogin"\)/);
});

test("файл не приживается — три перезагрузки, и страница остаётся; открылась целиком — счёт заново; другой файл — свой счёт", async () => {
  const store = new Map();
  const waits = [];
  for (let i = 0; i < 3; i++) {
    const page = open({ store });
    page.lose("dash.js"); page.loaded();
    waits.push(await page.step());
    assert.deepEqual(page.went, ["reload"]);
  }
  assert.deepEqual(waits, [1000, 2000, 4000], "каждый раз ждёт дольше");
  const tired = open({ store });
  tired.lose("dash.js"); tired.loaded();
  assert.deepEqual([tired.waiting(), tired.said.length, tired.tells()], [0, 1, true], "и человек это видит");
  const early = open({ store, reading: true });
  early.lose("dash.js");
  assert.equal(early.tells(), false, "строки на странице ещё нет");
  early.drawn();
  assert.equal(early.tells(), true);
  tired.lose("app.js");
  assert.equal(tired.waiting(), 1);
  open({ store }).loaded();
  const fresh = open({ store });
  fresh.lose("dash.js");
  assert.deepEqual([fresh.waiting(), fresh.tells()], [1, false]);
});

test("такого файла нет — сервер не спрашивают бесконечно", async () => {
  const page = open({ answers: [404] });
  page.lose("gone.js");
  while (page.waiting()) await page.step();
  assert.deepEqual([page.asked(), page.went, page.said.length, page.tells()], [6, [], 1, true]);
});
