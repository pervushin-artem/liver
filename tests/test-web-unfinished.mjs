// Незаконченное на странице (web-panel/public/unfinished.js): что программа Liver не отпустит и не
// перечитает без вопроса. Правила — тем же файлом через vm на подставном документе; настоящая
// страница в окне Electron — каждый вид незаконченного действием человека. И правило для всего
// кода страницы: состояние, которое живёт только в памяти, названо в таблице ниже — чем его
// держат или почему терять нечего (docs/АРХИТЕКТУРА.md, «Незаконченное»).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { translator } from "../console-core/i18n.mjs";
import { codeOnly } from "./helpers/js-source.mjs";
import { pageScripts } from "./helpers/page-scripts.mjs";
import { inApp, problems, skip } from "./helpers/web-ux.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (name) => readFileSync(join(root, "web-panel", "public", name), "utf8").replace(/^\uFEFF/, "");

/** unfinished.js на подставном документе: fire(событие, поле), dialog и cards — что на странице. */
function load() {
  const listeners = {};
  const page = { dialog: null, cards: [] };
  const document = {
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
    querySelector: () => page.dialog,
    querySelectorAll: () => page.cards,
  };
  const sandbox = { document };
  runInNewContext(read("unfinished.js"), sandbox, { filename: "unfinished.js" });
  const fire = (type, target) => { for (const fn of listeners[type] ?? []) fn({ target }); };
  return { page, fire, unfinished: sandbox.LiverUnfinished };
}
const field = (more) => ({ type: "text", value: "", checked: false, isConnected: true, closest: () => null, ...more });
/** Человек меняет поле: нажал, изменил. */
function change(fire, target, values) {
  fire("pointerdown", target);
  Object.assign(target, values);
  fire("input", target);
}

test("поле держит, пока в нём не то, что было до человека; убрали со страницы — не держит", () => {
  for (const [before, after] of [[{ value: "a" }, { value: "b" }], [{ type: "checkbox" }, { checked: true }], [{ type: "select-one", value: "x" }, { value: "y" }]]) {
    const { fire, unfinished } = load();
    const target = field(before);
    assert.equal(unfinished.held(), "");
    change(fire, target, after);
    assert.equal(unfinished.held(), "field", JSON.stringify(after));
    Object.assign(target, { value: "", checked: false }, before);
    assert.equal(unfinished.held(), "", "вернулось прежнее");
    Object.assign(target, after);
    target.isConnected = false;
    assert.equal(unfinished.held(), "");
  }
});

test("флажок и список без фокуса до ввода — держат; поиск, консоль агента и выбор, который действует сразу, — нет", () => {
  for (const target of [field({ type: "checkbox", checked: true }), field({ type: "select-one", value: "y" })]) {
    const { fire, unfinished } = load();
    fire("input", target);
    assert.equal(unfinished.held(), "field", target.type);
  }
  for (const target of [field({ type: "search", value: "x" }), field({ value: "x", closest: (selector) => (/data-instant/.test(selector) && /xterm/.test(selector) ? {} : null) })]) {
    const { fire, unfinished } = load();
    fire("input", target);
    assert.equal(unfinished.held(), "");
  }
});

test("принятое сервером не держит, допечатанное за это время — держит", () => {
  const { fire, unfinished } = load();
  const target = field({ value: "old" });
  const form = { contains: (x) => x === target };
  change(fire, target, { value: "new" });
  unfinished.sent(form);
  assert.equal(unfinished.held(), "field", "отказ сервера: напечатанное не принято");
  const accepted = unfinished.sent(form);
  target.value = "newer";
  accepted();
  assert.equal(unfinished.held(), "field");
  target.value = "new";
  assert.equal(unfinished.held(), "");
});

test("окно-диалог, работа, состояние страницы и карточки", async () => {
  const { page, unfinished } = load();
  page.dialog = {};
  assert.equal(unfinished.held(), "dialog");
  page.dialog = null;

  const end = [unfinished.begin(), unfinished.begin()];
  end[0](); end[0]();
  assert.equal(unfinished.held(), "work", "дважды законченная работа чужую не закрывает");
  end[1]();
  assert.equal(unfinished.held(), "");
  let refuse;
  const failing = unfinished.during(new Promise((_, no) => { refuse = no; }));
  assert.equal(unfinished.held(), "work");
  refuse(new Error("сбой"));
  await assert.rejects(failing, /сбой/, "обещание то же самое");
  assert.equal(unfinished.held(), "", "и сбой — итог");

  let draft = true, consent = true;
  unfinished.page("draft", () => draft);
  assert.equal(unfinished.held(), "draft");
  draft = false;
  const marks = {};
  const card = { setAttribute: (name, value) => { marks[name] = value; } };
  unfinished.own(card, "consent", () => consent);
  assert.deepEqual(marks, { "data-unfinished": "consent" });
  assert.equal(unfinished.held(), "", "карточки на странице нет");
  page.cards = [card];
  assert.equal(unfinished.held(), "consent");
  consent = false;
  assert.equal(unfinished.held(), "");
});

// --- Ни одно состояние в памяти не забыто ---
// Чего обход не видит: функцию из другого файла, которую зовёт обработчик; функцию, переданную
// значением и названную там иначе; содержимое const, которое меняют через другое имя; местную
// переменную, которую меняет только опрос или ответ сервера. За этим следит ревью.
// Имя → чем держится или почему терять нечего. Новое имя красит тест, пока о нём не решили.
const HELD = {
  "app-wizard.js": { "wizard.*": "page(wizard)", "d.*": "page(wizard)" },
  "app-guard.js": { "enrollment": "page(enroll)" },
  "app-agent.js": { "pick.*": "own(engine)" },
  "app-settings.js": { "consent": "own(deepseek)" },
  "app-local-models.js": { "risky": "own(local-models)" },
  "app-lifecycle.js": { "restartWatch": "during", "mode": "диалог" },
  "welcome.js": { "current": "окно выбора языка — диалог" },
  "pause.js": { "mode": "диалог", "pauseAsked": "окно откроется через мгновение: первые данные уже в пути" },
  "timers.js": { "kind": "диалог", "previewTimer": "диалог" },
  "terminals.js": { "special": "page(console)", "pending": "page(console)", "sending": "page(console)", "pendingHuman": "page(console)" },
};
const VIEW = "вид: человек вернётся на то же место и выберет снова, введённого здесь нет";
const SERVER = "ответ сервера: придёт заново";
const WORKINGS = "внутреннее: таймер, подпись нарисованного";
const FREE = {
  "app-wizard.js": { "timer": WORKINGS },
  "app-api.js": { reloginUntil: WORKINGS, sessionNumber: WORKINGS, asks: WORKINGS, newestAnswers: SERVER, askErrors: SERVER, csrf: SERVER, state: SERVER, appName: WORKINGS },
  "app-elevation.js": { asked: "смена прав: держит api(), код — диалог", sent: WORKINGS },
  "app-dom.js": { openTech: VIEW, "toast.*": WORKINGS },
  "app-guard.js": { noteCache: SERVER, state: SERVER, done: "диалог" },
  "app-disk.js": { offline: WORKINGS, starting: "запрос переезда: держит api()", shown: SERVER, diskCounting: WORKINGS, layoutFollow: WORKINGS, layoutWatch: WORKINGS },
  "app-i18n.js": { t: WORKINGS, i18n: SERVER, i18nLoaded: WORKINGS },
  "app-lifecycle.js": { stopped: SERVER, update: SERVER, "update.autoNotice": SERVER },
  "app-local-models.js": { localTimer: WORKINGS },
  "app-overview.js": { "dash.*": VIEW, state: SERVER, onboardingEl: WORKINGS, onboardingSig: WORKINGS },
  "app-settings.js": { voiceTimer: WORKINGS },
  "app-state.js": { fleet: SERVER, stopped: SERVER, accounts: SERVER, accountsWatch: WORKINGS, memory: SERVER },
  "app.js": { selection: VIEW, pageChat: VIEW, shownSelection: WORKINGS, overviewMemory: VIEW, lastNav: VIEW, routePath: WORKINGS, renderSeq: WORKINGS, shownFrom: WORKINGS, warmedAt: WORKINGS },
  "timers.js": { "timerFilter.*": VIEW },
  "chatview.js": { current: VIEW, shown: WORKINGS, busy: WORKINGS, chats: SERVER },
  "welcome.js": { t: SERVER },
  "app-window.js": { trayMissing: SERVER },
  "window-view.js": { viewSent: WORKINGS, viewKept: WORKINGS },
  "card.js": Object.fromEntries([...["sel", "dismissed", "tab", "wide", "visible"].map((name) => [name, VIEW]),
    ...["activity", "chat", "timers", "history", "probe"].map((name) => [name, SERVER]),
    ...["chatFor", "timersFor", "timersAt", "timersBusy", "historyBusy", "historySig", "historyWant", "headSig", "tabsSig", "overviewSig", "chatActsSig", "messagesTimer"].map((name) => [name, WORKINGS])]),
  "terminals.js": Object.fromEntries([["wanted", "консоль входа, которую покажет ближайший ответ со списком: дальше её держит special"],
    ...["open", "size", "view", "sel", "routerShown", "hostShown", "follow"].map((name) => [name, VIEW]),
    ...["list", "typing", "ready", "feed", "feedKey"].map((name) => [name, SERVER]),
    ...["term", "fit", "stream", "streamFor", "host", "lastHuman", "sizeTimer", "lastSize", "asked", "dragging", "moved", "resumeFor", "pinFrame", "pinned", "document.*", "cardShown", "barSig", "footSig"].map((name) => [name, WORKINGS])]),
};
/** Свойства узлов страницы — не состояние. */
const NODE_PROPERTY = /\.(disabled|textContent|hidden|value|checked|type|onclick|scrollTop|scrollLeft|className|title|dataset\.\w+)$/;

/** Конец выражения с места from: до запятой, точки с запятой или закрывающей скобки его уровня. */
function expressionEnd(code, from) {
  for (let i = from, depth = 0; i < code.length; i++) {
    if ("([{".includes(code[i])) depth += 1;
    else if (")]}".includes(code[i])) { if (depth === 0) return i; depth -= 1; }
    else if (depth === 0 && ",;".includes(code[i])) return i;
  }
  return code.length;
}

const ASSIGNED = /(?<![\w$.?])(?<!\b(?:let|const|var)\s+)(?<!\b(?:let|const|var)\s[^;]*,\s*)([A-Za-z_$][\w$]*(?:\.[\w$]+)*)\s*(?:=(?![=>])|\+=|\?\?=|\+\+)/g;
/** Что меняет const: свойство, элемент, содержимое Map, Set и массива. */
const changes = (code, name) => new RegExp(`(?<![\\w$.])${name.replaceAll("$", "\\$")}(?:\\.(?:set|add|delete|clear|push|unshift|splice|pop|shift)\\(|(?:\\.[\\w$]+|\\[[^\\]]*\\])+\\s*(?:=(?![=>])|\\+=|\\?\\?=|\\+\\+))|Object\\.assign\\(${name.replaceAll("$", "\\$")}\\b`).test(code);

/** Функции файла по имени: function f() {…} и const f = (…) => …. */
function functionsOf(code) {
  const bodies = new Map();
  for (const found of code.matchAll(/\bfunction\s+([\w$]+)\s*\(|\bconst\s+([\w$]+)\s*=\s*(?:async\s*)?(?=\(|[\w$]+\s*=>)/g)) {
    const from = found.index + found[0].length;
    if (found[1]) {
      const open = code.indexOf("{", closing(code, from));
      bodies.set(found[1], code.slice(open + 1, closing(code, open + 1)));
    } else {
      const body = code.slice(from, expressionEnd(code, from));
      if (body.includes("=>")) bodies.set(found[2], body);
    }
  }
  return bodies;
}
/** Где закрывается скобка, открытая перед from. */
function closing(code, from) {
  let at = expressionEnd(code, from);
  while (at < code.length && ",;".includes(code[at])) at = expressionEnd(code, at + 1);
  return at;
}

/**
 * Состояние кода страницы: переменные файла (let и const, содержимое которого меняют) и то, что меняют
 * обработчики действий человека — сами и через функции своего файла, которые зовут.
 */
function stateNames(source) {
  const code = codeOnly(source);
  const names = new Set();
  const functions = functionsOf(code);
  // let файла: верхний уровень или тело общей функции (() => { … })().
  const indent = /^\(\(\) => \{/m.test(code) ? "(?:  )?" : "";
  for (const { index, 0: start } of code.matchAll(new RegExp(`^${indent}let (?=\\w)`, "gm"))) {
    for (let at = index + start.length; ;) {
      names.add(/^[\w$]+/.exec(code.slice(at))[0]);
      at = expressionEnd(code, at);
      if (code[at] !== ",") break;
      at += 1 + /^\s*/.exec(code.slice(at + 1))[0].length;
    }
  }
  for (const [, name] of code.matchAll(new RegExp(`^${indent}const ([\\w$]+) = (?:\\{|\\[|new )`, "gm"))) if (changes(code, name)) names.add(name);
  // Строки в codeOnly пусты, поэтому addEventListener — любой.
  const queue = [...code.matchAll(/\bon[a-z]+\s*[:=]\s*|addEventListener\([^,]*,\s*/g)].map((handler) => {
    const from = handler.index + handler[0].length;
    return code.slice(from, expressionEnd(code, from));
  });
  const seen = new Set();
  while (queue.length) {
    // Значения параметров по умолчанию — не присваивания.
    const body = queue.pop().replace(/\([^()]*\)(?=\s*=>)|(?<=\bfunction\s*[\w$]*\s*)\([^()]*\)/g, "()");
    const local = (name) => new RegExp(`\\b(?:let|const|var)\\s[^;=]*\\b${name.split(".")[0].replaceAll("$", "\\$")}\\b`).test(body);
    for (const [, name] of body.matchAll(ASSIGNED)) if (!NODE_PROPERTY.test(name) && !local(name)) names.add(name);
    for (const [name] of body.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) {
      if (functions.has(name) && !seen.has(name)) { seen.add(name); queue.push(functions.get(name)); }
    }
  }
  return names;
}
const entryOf = (name) => `${name.split(".")[0]}.*`;
const known = (file, name) => [HELD[file], FREE[file]].some((table) => table && [name, name.split(".")[0], entryOf(name)].some((key) => key in table));

test("код страницы: о каждом состоянии в памяти решено, держит ли оно страницу", () => {
  const files = pageScripts().filter((name) => !["page-load.js", "polls.js", "live.js", "unfinished.js", "dash.js", "dash-agent.js", "i18n.js", "memory.js"].includes(name));
  const unknown = files.flatMap((file) => [...stateNames(read(file))].filter((name) => !known(file, name)).map((name) => `${file}: ${name}`));
  assert.deepEqual(unknown, [], "новое состояние: объявить в LiverUnfinished или назвать в таблице, почему терять нечего");
  const stale = files.flatMap((file) => {
    const names = [...stateNames(read(file))];
    return Object.keys({ ...HELD[file], ...FREE[file] }).filter((entry) => !names.some((name) => name === entry || entryOf(name) === entry)).map((entry) => `${file}: ${entry}`);
  });
  assert.deepEqual(stale, [], "в таблице — только то, что есть в коде");
  // Чем держат — на месте.
  for (const [file, table] of Object.entries(HELD)) {
    for (const how of Object.values(table)) {
      const [, kind, name] = /^(page|own)\((.+)\)$/.exec(how) ?? [];
      if (kind) assert.match(read(file), new RegExp(`LiverUnfinished\\.${kind}\\((?:card, )?"${name}"`), `${file}: ${how}`);
    }
  }
  assert.match(read("app-lifecycle.js"), /restartWatch \?\?= LiverUnfinished\.during\(/);
  assert.match(read("app-state.js"), /function runAction[^]*?LiverUnfinished\.begin\(\)[^]*?finally \{\s*finish\(\)/);
  assert.match(read("app-api.js"), /LiverUnfinished\.during\(answer\)/);
  // Негатив-контроль: забытое находится — и в содержимом const, и в функции, которую зовёт обработчик.
  const forgotten = stateNames('let draft = null, other = [1, 2];\nconst x = h("input", { onchange: (e) => { const a = 1; note.text = e.target.value; go.disabled = true; } });');
  assert.deepEqual([...forgotten].sort(), ["draft", "note.text", "other"]);
  const deeper = stateNames('const picked = new Map();\nconst fixed = { a: 1 };\nfunction card() {\n  let chosen = "";\n  const inner = (id) => { chosen = id; picked.set(id, fixed.a); };\n  function choose(id, { quiet = false } = {}) { let local = 1; local = 2; inner(id); }\n  return h("button", { onclick: () => choose(1) });\n}');
  assert.deepEqual([...deeper].sort(), ["chosen", "picked"]);
  assert.ok(!known("app.js", "draft"));
});

// --- Настоящая страница ---
const T = (lang) => ({ showQr: translator(lang)("onboard.guard.show_qr") });
const HELPERS = `
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (what) => window.__e2e.push(what);
  const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(100); } return false; };
  const held = (want, what) => { const got = LiverUnfinished.held(); if (got !== want) fail(what + ": держит «" + got + "», а не «" + want + "»"); };
  const type = (field, value) => { field.focus(); field.dispatchEvent(new InputEvent("beforeinput", { bubbles: true })); field.value = value; field.dispatchEvent(new InputEvent("input", { bubbles: true })); };
`;

test("страница без своего скрипта не перечитывается, пока на ней изменённое поле", { skip, timeout: 180_000 }, async () => {
  const pages = await inApp(["/new-agent"], { lang: "ru", width: 1280, height: 900, afterRoute: `(async () => {${HELPERS}
    if (!await until(() => document.querySelector(".wz-card .choice"))) { fail("мастер не открылся"); return; }
    const field = document.createElement("input");
    document.querySelector("main").append(field);
    type(field, "набранное");
    held("field", "изменено поле");
    window.__same = true;
    document.querySelector('script[src="dash.js"]').dispatchEvent(new Event("error"));
    await pause(4000);
    if (!window.__same || !field.isConnected || field.value !== "набранное") fail("набранное пропало");
  })()` });
  assert.deepEqual(problems(pages), []);
});

test("мастер: черновик держит страницу с любого шага, и с первого тоже; «Отмена» его выбрасывает", { skip, timeout: 180_000 }, async () => {
  const pages = await inApp(["/new-agent"], { lang: "ru", width: 1280, height: 900, afterRoute: `(async () => {${HELPERS}
    if (!await until(() => document.querySelector(".wz-card .choice"))) { fail("мастер не открылся"); return; }
    held("", "нетронутый мастер");
    document.querySelector('.choice[data-engine="claude"]').click();
    held("wizard", "выбран движок");
    document.querySelector(".wz-foot button.primary").click();
    if (!await until(() => document.querySelector("input.big"))) { fail("нет шага названия"); return; }
    type(document.querySelector("input.big"), "Помощник");
    wizard.step = "engine"; await render();
    if (!await until(() => document.querySelector(".wz-card .choice"))) { fail("нет первого шага"); return; }
    held("wizard", "вернулись на первый шаг");
    location.hash = "#/projects";
    if (!await until(() => document.querySelector(".project-card"))) { fail("нет проектов"); return; }
    held("wizard", "ушли в другой раздел");
    location.hash = "#/new-agent";
    if (!await until(() => document.querySelector(".wz-cancel"))) { fail("нет «Отмены»"); return; }
    document.querySelector(".wz-cancel").click();
    if (!await until(() => document.querySelector(".agent-row"))) { fail("«Отмена» не вернула на обзор"); return; }
    held("", "после «Отмены»");
  })()` });
  assert.deepEqual(problems(pages), []);
});

test("обзор: начатое включение 2FA и ожидание итога команды", { skip, timeout: 180_000 }, async () => {
  const pages = await inApp(["/"], { lang: "ru", width: 1280, height: 900, afterRoute: `(async () => {${HELPERS}
    if (!await until(() => document.querySelector('[data-note="no-2fa"] [data-act="enroll"]'))) { fail("нет плашки 2FA"); return; }
    held("", "обзор");
    document.querySelector('[data-note="no-2fa"] [data-act="enroll"]').click();
    const dialog = () => document.querySelector("dialog.enroll-dialog[open]");
    if (!await until(dialog)) { fail("нет окна 2FA"); return; }
    type(dialog().querySelector("input"), "42");
    [...dialog().querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(T("ru").showQr)}).click();
    if (!await until(() => dialog()?.querySelector("img.qr"))) { fail("нет QR"); return; }
    dialog().close();
    await pause(300);
    held("enroll", "QR показан, окно закрыто");
    const { expiresAt } = enrollment;
    if (!(expiresAt > Date.now() + 9 * 60000 && expiresAt <= Date.now() + 10 * 60000 + 5000)) fail("срок секрета: " + expiresAt);
    enrollment.expiresAt = Date.now();
    held("", "срок секрета вышел");
    // Итога команды ждут вопросами раз в секунду: между ними запросов нет.
    const real = window.fetch;
    let answers = 0;
    window.fetch = async (url, init) => (String(url).startsWith("/api/actions") ? new Response(JSON.stringify({ id: "a1", done: ++answers > 2, ok: true, message: "ок" }), { headers: { "content-type": "application/json" } }) : real(url, init));
    const action = runAction("restart", "claude:planner");
    await pause(500);
    if (answers !== 1) fail("вопросов об итоге: " + answers);
    held("work", "команда ждёт итога");
    await action;
    held("", "итог пришёл");
    // Консоль входа в аккаунт (Linux и macOS): кончилась, пока окно в трее, — не держит.
    let login = [{ id: "login-claude", title: "Claude" }];
    // Живое состояние сервера о подставной консоли не знает: его ответ её бы стёр — молчит, пока тест не даст ответить.
    let liveAnswer = null;
    const liveList = () => new Response(JSON.stringify({ terminals: { tag: "login", data: { mode: "liver", supported: true, platform: "linux", typing: true, terminals: login } } }), { headers: { "content-type": "application/json" } });
    window.fetch = async (url, init) => (String(url).startsWith("/api/live") ? new Promise((answer, fail) => { liveAnswer = () => answer(liveList()); init.signal?.addEventListener("abort", () => fail(new DOMException("", "AbortError"))); })
      : String(url) === "/api/terminals" ? new Response(JSON.stringify({ mode: "liver", supported: true, platform: "linux", typing: true, terminals: login }), { headers: { "content-type": "application/json" } })
      : String(url).startsWith("/api/terminals/") ? new Response("{}", { status: 404 }) : real(url, init));
    // Опрос, начатый до входа, отвечает после: его список без консоли входа — уже прошлое. Посреди — обрыв связи.
    const server = window.fetch;
    const late = [];
    window.fetch = (url, init) => (String(url) !== "/api/terminals" ? server(url, init)
      : late.length === 0 ? new Promise((answer) => late.push(() => answer(new Response(JSON.stringify({ mode: "liver", supported: true, platform: "linux", typing: true, terminals: [] }), { headers: { "content-type": "application/json" } }))))
        : late.length === 1 ? (late.push(null), Promise.reject(new TypeError("нет связи"))) : server(url, init));
    window.dispatchEvent(new CustomEvent("liver:open-terminal", { detail: "another-login" }));
    window.dispatchEvent(new CustomEvent("liver:open-terminal", { detail: "login-claude" }));
    // Прямой вопрос о консоли оборвался — её покажет живое состояние.
    liveState.learned("/api/terminals");
    await until(() => liveAnswer);
    liveAnswer();
    if (!await until(() => LiverUnfinished.held() === "console")) { held("console", "идёт вход"); return; }
    late[0]();
    await pause(300);
    held("console", "пришёл ответ на прежний вопрос");
    const { visible } = LiverPolls;
    LiverPolls.visible = () => false;
    login = [];
    LiverUnfinished.held();
    if (!await until(() => LiverUnfinished.held() === "", 2000)) held("", "вход кончился");
    LiverPolls.visible = visible;
    window.fetch = real;
  })()` });
  assert.deepEqual(problems(pages), []);
});

test("страница агента: выбор другого движка держит; сохранённая роль — нет", { skip, timeout: 180_000 }, async () => {
  const pages = await inApp(["/agent/planner"], { lang: "ru", width: 1280, height: 900, afterRoute: `(async () => {${HELPERS}
    const box = () => document.querySelector('#agent-prompt textarea');
    if (!await until(() => box() && document.querySelector('[data-card="engine"] .choice'))) { fail("страница агента не готова"); return; }
    held("", "страница агента");
    type(box(), "новая роль");
    held("field", "роль изменена");
    document.querySelector("#agent-prompt button.primary").click();
    if (!await until(() => LiverUnfinished.held() === "")) held("", "роль сохранена");
    if (box().value !== "новая роль") fail("поле перерисовано: " + box().value);
    type(box(), "ещё новее");
    held("field", "изменена снова");
    box().value = "новая роль";
    document.querySelector('[data-card="engine"] .choice').click();
    held("engine", "выбран движок");
    location.hash = "#/projects";
    if (!await until(() => document.querySelector(".project-card"))) { fail("нет проектов"); return; }
    held("", "карточки больше нет");
  })()` });
  assert.deepEqual(problems(pages), []);
});
