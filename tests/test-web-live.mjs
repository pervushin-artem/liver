// Живое состояние страницы: источник на сервере (web-panel/server-live.mjs) — ответ только изменившимся,
// ожидание, одно чтение на все окна, вход, который кончился в ожидании, предел ожидающих, — и запрос
// страницы (web-panel/public/live.js тем же файлом через vm, с настоящим polls.js и подставными часами):
// метки, повтор после сбоя, скрытое окно, прямой ответ посреди ожидания.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";

import { createLive } from "../web-panel/server-live.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

// --- сервер ---

/** Источник с подставным временем: step(мс) — прожить; ask({часть: метка}) — запрос окна. */
function source(t, parts, options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  const failed = [];
  const { routes } = createLive({ tr: (key) => key, failed: (...a) => failed.push(a) }, parts, { now: () => clock, ...options });
  const route = (path) => routes.find(([method, pattern]) => method === "GET" && pattern.test(path))[2];
  return {
    failed,
    async step(ms) { for (let left = ms; left > 0; left -= 500) { clock += 500; t.mock.timers.tick(500); await settle(); } },
    ask(tags, { session = {} } = {}) {
      const window = { allowed: true, left: null, answer: null };
      const url = new URL(`http://x/api/live?${new URLSearchParams(tags)}`);
      window.done = route("/api/live")({}, [], session, url, { allowed: () => window.allowed, onClose: (fn) => { window.left = fn; } });
      window.done.then((answer) => { window.answer = answer; }, (error) => { window.answer = error; });
      return window;
    },
    direct: (path, session = {}) => route(path)({}, [], session),
  };
}
/** Часть, которая отдаёт value() и считает чтения. */
const counted = (value, more = {}) => { const part = { everyMs: 4000, reads: 0, read: () => { part.reads += 1; return value(); }, ...more }; return part; };

test("сервер: ничего у страницы нет — ответ сразу, как прочитано; то же самое — ждёт и отвечает пустым; изменилось — только изменившимся", async (t) => {
  let agents = 1;
  const status = counted(() => ({ agents, now: Math.random() }), { same: ({ agents: count }) => count });
  const terminals = counted(() => ({ terminals: [] }));
  const live = source(t, { status, terminals }, { holdMs: 25_000 });
  // Части читаются порознь: первая готовая уходит, не дожидаясь медленной.
  const tags = { status: "", terminals: "" };
  for (let i = 0; i < 2; i++) {
    const first = live.ask(tags);
    await live.step(500);
    for (const [name, { tag, data }] of Object.entries(first.answer)) { tags[name] = tag; assert.ok(name === "terminals" || data.agents === 1); }
  }
  assert.ok(tags.status && tags.terminals);
  const quiet = live.ask(tags);
  await live.step(24_000);
  assert.equal(quiet.answer, null, "другое время чтения — не перемена: запрос ждёт");
  await live.step(1000);
  assert.deepEqual(quiet.answer, {}, "срок вышел — пусто");
  assert.ok(status.reads >= 6 && status.reads <= 8, `раз в 4 с: ${status.reads}`);
  const next = live.ask(tags);
  await live.step(1000);
  agents = 2;
  await live.step(4000);
  assert.deepEqual(Object.keys(next.answer), ["status"], "только изменившееся");
  assert.equal(next.answer.status.data.agents, 2);
  assert.notEqual(next.answer.status.tag, tags.status);
  const reads = status.reads;
  await live.step(60_000);
  assert.equal(status.reads, reads, "никто не ждёт — не читается");
});

test("сервер: два окна — одно чтение; часть, которую не просили, не читается; ушедшее окно не ждёт", async (t) => {
  let value = 1;
  const status = counted(() => ({ value })), memory = counted(() => ({}));
  const live = source(t, { status, memory });
  const first = live.ask({ status: "" });
  await live.step(500);
  const tag = first.answer.status.tag;
  const before = status.reads;
  const [a, b] = [live.ask({ status: tag }), live.ask({ status: tag })];
  await live.step(8000);
  assert.equal(status.reads - before, 2, "одно чтение в срок на оба окна");
  assert.equal(memory.reads, 0);
  a.left();
  await live.step(500);
  assert.deepEqual(a.answer, {});
  value = 2;
  await live.step(4000);
  assert.equal(b.answer.status.data.value, 2);
});

test("сервер: вход кончился в ожидании — ответ на ближайшем чтении; поля сессии — у каждой свои", async (t) => {
  const open = { typing: true };
  const terminals = counted(() => ({ terminals: [] }), { own: (session) => ({ typing: session.typing === true }) });
  const live = source(t, { terminals });
  const first = live.ask({ terminals: "" }, { session: open });
  await live.step(500);
  const { tag, data } = first.answer.terminals;
  assert.deepEqual(data, { terminals: [], typing: true });
  const closed = live.ask({ terminals: tag }, { session: {} });
  await live.step(500);
  assert.equal(closed.answer.terminals.data.typing, false, "другой сессии та же метка не подходит");
  const waiting = live.ask({ terminals: tag }, { session: open });
  open.typing = false;
  await live.step(4000);
  assert.equal(waiting.answer.terminals.data.typing, false, "срок печати вышел — перемена");
  const expired = live.ask({ terminals: waiting.answer.terminals.tag }, { session: open });
  await live.step(500);
  expired.allowed = false;
  open.typing = true;
  await live.step(4000);
  assert.deepEqual(expired.answer, {}, "и перемена не уходит; следующий запрос получит свой 401");
});

test("сервер: прямой запрос читает сейчас, несёт ту же метку, а ждущему окну перемена уходит сразу", async (t) => {
  let value = 1;
  const status = counted(() => ({ value }));
  const live = source(t, { status, terminals: counted(() => ({})) });
  const first = await live.direct("/api/status");
  const waiting = live.ask({ status: first.tag });
  await live.step(1000);
  assert.equal(waiting.answer, null, "метка прямого ответа — точка отсчёта");
  value = 2;
  const second = await live.direct("/api/status");
  await settle();
  assert.equal(second.value, 2);
  assert.equal(waiting.answer.status.tag, second.tag);
});

test("сервер: сбой чтения — в журнал, остальные части приходят, прежнее не теряется", async (t) => {
  let broken = true;
  const status = counted(() => { if (broken) throw new TypeError("сбой"); return { ok: true }; });
  const live = source(t, { status, terminals: counted(() => ({ terminals: [] })) });
  const first = live.ask({ status: "", terminals: "" });
  await live.step(500);
  assert.deepEqual(Object.keys(first.answer), ["terminals"]);
  assert.match(String(live.failed[0]), /live status.*TypeError: сбой/);
  const next = live.ask({ status: "", terminals: first.answer.terminals.tag });
  broken = false;
  await live.step(4000);
  assert.deepEqual(next.answer.status.data, { ok: true });
  await assert.rejects(live.direct("/api/status").then(() => { broken = true; return live.direct("/api/status"); }), /сбой/, "прямому запросу сбой виден");
});

test("сервер: ждущих больше предела — ответ сразу; частей не названо — нет такого запроса", async (t) => {
  const live = source(t, { status: counted(() => ({ value: 1 })) }, { maxWaiters: 1 });
  const first = live.ask({ status: "" });
  await live.step(500);
  const { tag } = first.answer.status;
  const held = live.ask({ status: tag }), over = live.ask({ status: tag });
  await settle();
  assert.equal(held.answer, null);
  assert.deepEqual(over.answer, {});
  const missing = live.ask({ other: "" });
  await settle();
  assert.equal(missing.answer.status, 404);
});

// --- страница ---

/** Страница: polls.js и live.js, часы и видимость — теста; asked — запросы { path, signal, answer(данные), fail() }. */
function page() {
  const sandbox = { console, URLSearchParams, AbortController };
  sandbox.globalThis = sandbox;
  for (const name of ["polls.js", "live.js"]) runInNewContext(readFileSync(join(root, "web-panel/public", name), "utf8"), sandbox, { filename: name });
  const timers = new Map();
  const state = { clock: 1_000_000, visible: true, asked: [], errors: [], number: 0, shown: [] };
  let next = 1;
  const polls = sandbox.LiverPolls.createPolls({ visible: () => state.visible, now: () => state.clock,
    setTimer: (fn, ms) => { timers.set(next, { fn, at: state.clock + ms }); return next++; }, clearTimer: (id) => timers.delete(id) });
  const live = sandbox.LiverLive.createLive({
    polls, now: () => state.clock, number: () => ++state.number, shown: (...told) => state.shown.push(told), onError: (error) => state.errors.push(error.message),
    ask: (path, signal) => new Promise((answer, fail) => {
      signal.addEventListener("abort", () => fail(new Error("aborted")));
      state.asked.push({ tags: Object.fromEntries(new URL(path, "http://x").searchParams), signal, answer, fail });
    }),
  });
  return {
    state, live,
    show(visible) { state.visible = visible; polls.changed(); },
    async step(ms) {
      const until = state.clock + ms;
      for (;;) {
        await settle();
        const due = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        state.clock = Math.max(state.clock, due[1].at);
        due[1].fn();
      }
      state.clock = until;
    },
  };
}

test("страница: один запрос с метками; ответили — следующий сразу; сбой и пустой ответ без ожидания — через 4 с", async () => {
  const { state, live, step } = page();
  const seen = [];
  live.part("status", { onData: (data) => seen.push(data) });
  live.part("memory", { when: () => false, onData: () => seen.push("память") });
  live.wake();
  await step(0);
  assert.deepEqual(state.asked.map(({ tags }) => tags), [{ status: "" }], "только нужные части");
  state.asked[0].answer({ status: { tag: "a", data: 1 } });
  await step(0);
  assert.deepEqual([seen, state.asked[1].tags], [[1], { status: "a" }]);
  await step(25_000);
  assert.equal(state.asked.length, 2, "пока сервер держит запрос, страница не спрашивает");
  state.asked[1].answer({});
  await step(0);
  assert.equal(state.asked.length, 3, "пустой ответ после ожидания — сразу новый запрос");
  assert.deepEqual(seen, [1], "пустой ответ страницу не трогает");
  state.asked[2].answer({});
  await step(3999);
  assert.equal(state.asked.length, 3, "сервер не ждёт — страница спрашивает раз в 4 с");
  await step(1);
  state.asked[3].fail(new Error("нет связи"));
  await step(3999);
  assert.equal(state.asked.length, 4);
  await step(1);
  assert.equal(state.asked.length, 5, "сбой — следующая попытка через 4 с");
  assert.deepEqual(state.asked[4].tags, { status: "a" });
});

test("страница: окно скрыли — запрос оборван и новых нет; вернулось — спрашивает с прежней меткой", async () => {
  const { state, live, step, show } = page();
  live.part("status", { onData: () => {} });
  live.wake();
  await step(0);
  state.asked[0].answer({ status: { tag: "a", data: 1 } });
  await step(5000);
  show(false);
  assert.equal(state.asked[1].signal.aborted, true);
  await step(600_000);
  assert.equal(state.asked.length, 2, "скрытая страница не спрашивает");
  show(true);
  await step(0);
  assert.deepEqual(state.asked[2].tags, { status: "a" });
});

test("страница: понадобилась ещё часть — запрос заново; ничего не нужно — ни одного", async () => {
  const { state, live, step } = page();
  let memory = false, stopped = false;
  live.part("status", { when: () => !stopped, onData: () => {} });
  live.part("memory", { when: () => memory, onData: () => { throw new Error("сбой показа"); } });
  live.wake();
  await step(0);
  live.wake();
  await step(0);
  assert.equal(state.asked.length, 1, "тех же частей — запрос прежний");
  memory = true;
  live.wake();
  await step(0);
  assert.equal(state.asked[0].signal.aborted, true);
  assert.deepEqual(state.asked[1].tags, { status: "", memory: "" });
  state.asked[1].answer({ memory: { tag: "m", data: 1 }, status: { tag: "s", data: 1 } });
  await step(0);
  assert.deepEqual(state.errors, ["сбой показа"]);
  assert.deepEqual(state.asked[2].tags, { status: "s", memory: "m" }, "сбой показа одной части не мешает другой");
  memory = false;
  stopped = true;
  state.asked[2].answer({});
  await step(60_000);
  assert.equal(state.asked.length, 3);
});

test("страница: до первых данных ждёт только то, что уже нужно; сервер отказал — спрашивает снова, данные пришли — часть присоединяется", async () => {
  const { state, live, step } = page();
  let loaded = false;
  live.part("status", { when: () => loaded, onData: () => {} });
  live.part("terminals", { onData: () => {} });
  live.wake();
  await step(0);
  assert.deepEqual(state.asked[0].tags, { terminals: "" }, "язык ещё выбирают — консоли уже спрошены");
  state.asked[0].fail(new Error("401"));
  await step(4000);
  assert.equal(state.asked.length, 2);
  loaded = true;
  live.wake();
  await step(0);
  assert.deepEqual(state.asked[2].tags, { status: "", terminals: "" });
});

test("страница: прямой ответ посреди ожидания — его метка новая точка отсчёта, ответ прежнего запроса не показывается", async () => {
  const { state, live, step } = page();
  const seen = [];
  live.part("status", { path: "/api/status", onData: (data) => seen.push(data) });
  live.wake();
  await step(0);
  state.asked[0].answer({ status: { tag: "a", data: { text: "первый" } } });
  await step(0);
  live.learned("/api/status", "a");
  live.learned("/api/state");
  await step(0);
  assert.equal(state.asked.length, 2, "та же метка или другой путь — запрос ждёт дальше");
  state.asked[1].answer({ status: { tag: "b", data: { text: "прежний" } } });   // уже в пути
  live.learned("/api/status", "c");
  await step(0);
  assert.deepEqual(seen, [{ text: "первый" }]);
  assert.deepEqual(state.asked[2].tags, { status: "c" });
  assert.deepEqual(JSON.parse(JSON.stringify(state.shown)), [["/api/status", 1, { text: "первый", tag: "a" }]], "показанное — с номером вопроса");
});
