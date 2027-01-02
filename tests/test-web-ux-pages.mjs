// «Шапка до правого края», вход без пароля и страницы «Проекты», «Место», «Доступ», «Настройки» в
// настоящем окне Liver — отдельным файлом от test-web-ux.mjs: вместе они не укладывались в предел
// времени одного файла (10 мин) на Windows. Общее — tests/helpers/web-ux.mjs.
//
// Нужен Electron из desktop/node_modules (npm ci в desktop); его нет — тест пропускается.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { translator } from "../console-core/i18n.mjs";
import { SHELL_REASONS } from "../console-core/window-shell.mjs";
import { SHOTS, inApp, problems, skip } from "./helpers/web-ux.mjs";

const EDGE_ROUTES = ["/", "/?agent=planner", "/agent/planner"];
function edgeScenario(width) {
  return `(async () => {
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const fail = (what) => window.__e2e.push(location.hash + ": " + what);
    const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(120); } return false; };
    const shown = (el) => Boolean(el) && !el.hidden && el.getClientRects().length > 0;
    // Номер запроса — на весь документ: переход между страницами — только смена адреса после «#».
    const pixels = async (points) => {
      const id = "p" + (window.__e2eAsked = (window.__e2eAsked || 0) + 1);
      console.log("__e2e_pixels:" + id + ":" + JSON.stringify(points));
      if (!await until(() => window.__e2ePixels?.[id])) { fail("нет снимка окна"); return null; }
      return window.__e2ePixels[id];
    };
    const path = location.hash.slice(1).split("?")[0] || "/";
    const card = document.getElementById("agent-card"), dock = document.getElementById("term-dock");
    const ready = path === "/" && /[?&]agent=/.test(location.hash) ? () => shown(card)
      : path === "/" ? () => document.querySelector('.agent-row[data-id="planner"]') : () => document.querySelector("main h1");
    if (!await until(ready)) { fail("страница не загрузилась"); return; }
    await pause(600);
    const check = async (state, shotName) => {
      const top = document.querySelector(".top").getBoundingClientRect();
      const edge = top.right, last = window.innerWidth - 1;
      if (${width > 720 && process.platform !== "darwin"} && window.innerWidth - edge < 1) fail(state + ": нет места под полосу прокрутки — проверять нечего");
      const rows = [["шапка", top.top + top.height / 2]];
      // Строка ящика — у его верхнего края: внизу места под полосу — кнопка-стрелка полосы.
      if (shown(dock) && !dock.classList.contains("embedded")) rows.push(["ящик", dock.getBoundingClientRect().top + 8]);
      if (shown(card)) rows.push(["карточка", card.getBoundingClientRect().top + 6]);
      ${SHOTS ? `console.log("__e2e_shot:edge-${width}-" + ${JSON.stringify(EDGE_ROUTES)}.indexOf(location.hash.slice(1)) + "-" + shotName); await pause(1500);` : ""}
      const colors = await pixels(rows.flatMap(([, y]) => [{ x: edge - 3, y }, { x: last, y }]));
      if (!colors) return;
      rows.forEach(([name], i) => {
        if (colors[2 * i] !== colors[2 * i + 1]) fail(state + ": " + name + " не доходит до края окна: " + colors[2 * i] + " у края страницы, " + colors[2 * i + 1] + " у края окна (место под полосу " + (window.innerWidth - edge) + " px)");
      });
    };
    const main = document.querySelector("main");
    main.style.display = "none";
    await pause(400);
    await check("короткая", "short");
    main.style.display = "";
    const tall = document.createElement("div");
    tall.style.height = "4000px";
    main.append(tall);
    window.scrollTo(0, (document.documentElement.scrollHeight - window.innerHeight) / 2);
    await pause(600);
    await check("длинная", "tall");
    tall.remove();
    window.scrollTo(0, 0);
  })()`;
}
for (const width of [2560, 1600, 1280, 760, 700]) {
  test(`${width} px: шапка, ящик и карточка — до правого края окна, на короткой и длинной странице`, { skip, timeout: 180_000 }, async () => {
    const pages = await inApp(EDGE_ROUTES, { lang: "en", width, height: width > 720 ? 900 : 844, afterRoute: edgeScenario(width), shot: `edge-${width}` });
    assert.deepEqual(problems(pages), [], "ошибки на странице");
  });
}

for (const [lang, width] of [["ru", 1440], ["en", 700]]) test(`${lang}, ${width} px: без входа — страница HTML на языке панели, команды — под «Для разработчика»`, { skip, timeout: 120_000 }, async () => {
  const tr = translator(lang);
  const afterRoute = `(async () => {
    const fail = (what) => window.__e2e.push(what);
    const h1 = document.querySelector("h1");
    if (!h1 || h1.textContent !== ${JSON.stringify(tr("server.signin.title"))}) fail("заголовок: " + (h1 && h1.textContent));
    if (document.documentElement.lang !== ${JSON.stringify(lang)}) fail("язык страницы: " + document.documentElement.lang);
    const dev = document.querySelector("details");
    if (!dev || dev.open || !dev.textContent.includes("open.mjs --browser")) fail("команды не под «Для разработчика»");
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) fail("страница шире окна");
  })()`;
  const pages = await inApp(["/"], { lang, width, height: width > 720 ? 900 : 844, login: false, afterRoute, shot: `${lang}-${width}-signin` });
  // Ошибка консоли «401» — ответ самой страницы входа, она и ожидается.
  assert.deepEqual(pages.flatMap((p) => p.errors.filter((e) => !/401/.test(e))), [], "ошибки на странице");
});

// Страницы «Проекты», «Место», «Доступ» и «Настройки» — для человека без технических знаний.
// На виду нет путей, id агентов и проектов, «Codex» (в интерфейсе он — ChatGPT), адреса панели,
// цены за токены: всё это — под свёрнутым «Подробнее» (не удалено). Страница не шире окна, числа
// места не переносятся, у пустого списка — подсказка и кнопка, у ошибки загрузки — фраза и
// «Попробовать снова», «Пересчитать» говорит «Считаю…». Кнопки названы действием.
const PAGE_ROUTES = ["/projects", "/disk", "/privacy", "/settings", "/new-agent?fresh=1"];
function pagesScenario(lang, width) {
  const tr = translator(lang);
  const T = {
    details: tr("common.details"), counting: tr("disk.counting"), countedNow: tr("disk.counted_now"), retry: tr("common.retry"),
    pageFailed: tr("common.page_failed"), change: tr("privacy.who.change"), enroll: tr("dash.no_2fa_button"), newAgent: tr("nav.new_agent"),
    languageChange: tr("settings.language_change"), languageName: tr("language.self"), notices: tr("settings.notices_show"),
    isolated: tr("project.isolated"), emptyProjects: tr("project.empty_title"), names: ["Дом", "Канал"],
    onlyYou: tr("privacy.who.only_you"), onePerson: tr("privacy.who.people", { count: 1 }), startService: tr("sup.start"),
    loading: tr("common.loading"), shots: Boolean(SHOTS), openSettings: tr("wizard.engine.open_settings"),
    localOff: tr("wizard.engine.local_off"), deepseekOff: tr("wizard.engine.deepseek_off"),
  };
  return `(async () => {
    const T = ${JSON.stringify(T)};
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const fail = (what) => window.__e2e.push(location.hash + ": " + what);
    const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(120); } return false; };
    const visible = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
    // Внутри свёрнутого <details> у Chromium есть рамки, но на экране его нет.
    const shown = (el) => visible(el) && !el.closest("details:not([open]) > :not(summary)");
    const main = () => document.querySelector("main");
    const name = location.hash.slice(2).split("?")[0];
    const shots = async () => {
      if (!T.shots) return;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      for (let i = 0, y = 0; i < 5; i++, y += window.innerHeight - 80) {
        window.scrollTo(0, Math.min(y, Math.max(0, max)));
        await pause(500);
        console.log("__e2e_shot:pages-${lang}-${width}-" + name + "-" + i);
        await pause(1500);
        if (y >= max) break;
      }
      window.scrollTo(0, 0);
    };
    // Видимый текст (свёрнутое «Подробнее» в innerText не попадает): без сырого и техники.
    const plain = (where, { codex = true } = {}) => {
      const text = main().innerText;
      if (/\\bnull\\b|\\bundefined\\b|NaN|\\[object /.test(text)) fail(where + ": сырой текст");
      const path = /[A-Za-z]:\\\\[^\\s]*|\\/(Users|home|tmp|var)\\/[^\\s]*/.exec(text);
      if (path) fail(where + ": путь на виду: " + path[0]);
      const id = /\\b(planner|producer|cutter|video)\\b/.exec(text);
      if (id) fail(where + ": id на виду: " + id[0]);
      if (codex && /Codex/.test(text)) fail(where + ": «Codex» на виду (в интерфейсе — ChatGPT)");
      if (/127\\.0\\.0\\.1|за миллион токенов|per million tokens/i.test(text)) fail(where + ": техника на виду");
    };
    const noOverflow = () => { const d = document.documentElement; if (d.scrollWidth > d.clientWidth + 1) fail("страница шире окна " + d.scrollWidth + " > " + d.clientWidth); };
    const closedDetails = (root, what) => { const d = root?.querySelector("details.tech"); if (!d || d.open || !d.querySelector("[data-copy]")) fail(what + ": не под свёрнутым «Подробнее» с копированием"); return d; };
    await pause(300);
    if (name === "projects") {
      if (!await until(() => document.querySelector(".project-card"))) { fail("нет карточек проектов"); return; }
      noOverflow(); plain("проекты");
      if (main().querySelector("table")) fail("проекты — таблицей (не помещается в узкое окно)");
      for (const card of document.querySelectorAll(".project-card")) {
        const d = closedDetails(card, "id и папка проекта");
        if (d && !d.textContent.includes(card.dataset.project)) fail("в «Подробнее» нет id проекта");
        if (!card.querySelector('.check-line input[type="checkbox"]') || !card.innerText.includes(T.isolated)) fail("нет «" + T.isolated + "»");
        if ([...card.querySelectorAll("select")].some(shown)) fail("пометка проекта — на виду, а не под «Подробнее»");
      }
      await shots();
      // Пустой список: что такое проект — и форма «Завести проект» ниже.
      const saved = state.projects;
      state.projects = [];
      await render();
      const empty = document.querySelector('[data-empty="projects"]');
      if (!empty || !empty.innerText.includes(T.emptyProjects)) fail("нет пустого состояния проектов");
      if (!main().querySelector("form button.primary")) fail("в пустом состоянии нет кнопки «Завести проект»");
      state.projects = saved;
      await render();
      return;
    }
    if (name === "disk") {
      if (!await until(() => document.querySelector('[data-card="folders"]'))) { fail("«Место» не загрузилось"); return; }
      noOverflow(); plain("место");
      const head = document.querySelector(".page-head"), h1 = head?.querySelector("h1"), btn = head?.querySelector('[data-act="disk-refresh"]');
      if (!btn || btn.getBoundingClientRect().top >= h1.getBoundingClientRect().bottom) fail("«Пересчитать» не в строке заголовка");
      if (!main().querySelector(".lead").innerText.includes(T.countedNow)) fail("время подсчёта не словами: " + main().querySelector(".lead").innerText);
      if (!main().querySelector(".lead [title]")?.title) fail("точное время подсчёта — не в подсказке");
      // Подпись тикает на месте часами страницы (liveText в app-state.js), а не застывает до перерисовки.
      if (!main().querySelector('.lead [data-live="disk-counted"]') || !liveClock.running || liveClock.size < 1) fail("время подсчёта не тикает на месте");
      for (const cell of document.querySelectorAll(".disk-table td.num")) {
        const range = document.createRange(); range.selectNodeContents(cell);
        const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
        if (lines > 1) { fail("размер переносится: " + cell.innerText); break; }
      }
      for (const box of document.querySelectorAll(".table-scroll")) if (box.scrollWidth > box.clientWidth + 1) fail("таблица агентов не помещается: " + box.scrollWidth + " > " + box.clientWidth);
      const projects = [...document.querySelectorAll(".disk-table tbody tr[data-agent] td:nth-child(2)")].map((c) => c.textContent);
      if (!projects.length || projects.some((p) => !T.names.includes(p))) fail("проект — не названием: " + projects.join("|"));
      if (!document.querySelector('.disk-table tr[data-agent="planner"] td[title="planner"]')) fail("id агента — не в подсказке");
      closedDetails(document.querySelector('[data-card="folders"]'), "пути папок");
      await shots();
      // «Пересчитать» отвечает сразу; ошибка загрузки — фразой и «Попробовать снова»; пусто — подсказка и «Новый агент».
      btn.click();
      if (btn.textContent !== T.counting) fail("«Пересчитать» не говорит «" + T.counting + "»: " + btn.textContent);
      await until(() => !btn.isConnected);
      const realApi = api;
      api = async (method, path, body) => { if (path.startsWith("/api/disk")) throw new Error("EACCES test"); return realApi(method, path, body); };
      await render();
      const error = document.querySelector(".page-error");
      if (!error || !error.innerText.includes(T.pageFailed)) fail("ошибка загрузки — не фразой");
      else {
        if (error.innerText.includes("EACCES")) fail("текст ошибки на виду, а не под «Подробнее»");
        closedDetails(error, "текст ошибки");
        if (![...error.querySelectorAll("button")].some((b) => b.textContent === T.retry)) fail("нет «" + T.retry + "»");
        if (T.shots) { console.log("__e2e_shot:pages-${lang}-${width}-disk-error"); await pause(1500); }
      }
      // Сервер ответил ошибкой — его фраза (уже на языке панели) на виду.
      api = async (method, path, body) => { if (path.startsWith("/api/disk")) throw Object.assign(new Error("server-said-this"), { status: 500 }); return realApi(method, path, body); };
      await render();
      if (!document.querySelector(".page-error")?.innerText.includes("server-said-this")) fail("ответ сервера об ошибке не на виду");
      api = async (method, path, body) => { const r = await realApi(method, path, body); return path === "/api/disk" ? { ...r, agents: [] } : r; };
      [...(error?.querySelectorAll("button") ?? [])].find((b) => b.textContent === T.retry)?.click();
      if (!await until(() => document.querySelector('[data-empty="agents"]'))) fail("нет пустого состояния «Места»");
      else if (!document.querySelector('[data-empty="agents"] a.btn')?.textContent.includes(T.newAgent)) fail("в пустом «Месте» нет кнопки «" + T.newAgent + "»");
      // Медленная страница: через 300 мс — «Загружаю…»; ушли на другую — её ответ ничего не затирает.
      // И «Пересчитать», досчитавший после ухода, — тоже.
      let release;
      const gate = new Promise((r) => { release = r; });
      api = async (method, path, body) => { if (path.startsWith("/api/disk")) await gate; return realApi(method, path, body); };
      location.hash = "#/projects";
      await until(() => document.querySelector(".project-card"));
      location.hash = "#/disk";
      if (!await until(() => document.querySelector(".page-loading"), 3000) || !document.querySelector(".page-loading").textContent.includes(T.loading)) fail("медленная страница — без «" + T.loading + "»");
      if (document.body.classList.contains("on-dash")) fail("«Загружаю…» — в виде обзора");
      location.hash = "#/privacy";
      await until(() => document.querySelector('[data-card="who"]'));
      release();
      await pause(800);
      if (!document.querySelector('[data-card="who"]') || document.querySelector('[data-card="folders"]')) fail("ответ ушедшей страницы затёр «Доступ»");
      api = realApi;
      location.hash = "#/disk";
      await until(() => document.querySelector('[data-act="disk-refresh"]'));
      let release2;
      const gate2 = new Promise((r) => { release2 = r; });
      api = async (method, path, body) => { if (path === "/api/disk/refresh") await gate2; return realApi(method, path, body); };
      document.querySelector('[data-act="disk-refresh"]').click();
      location.hash = "#/privacy";
      await until(() => document.querySelector('[data-card="who"]'));
      release2();
      await pause(800);
      if (document.querySelector('[data-card="folders"]')) fail("«Пересчитать» после ухода затёр «Доступ»");
      api = realApi;
      return;
    }
    if (name === "privacy") {
      if (!await until(() => document.querySelector('[data-card="who"]'))) { fail("«Доступ» не загрузился"); return; }
      noOverflow(); plain("доступ");
      // 2FA не включена — сказано и есть кнопка.
      const guard = document.querySelector('[data-card="guard"] [data-guard="off"]');
      if (!guard || !guard.querySelector('[data-act="enroll"]')) fail("нет состояния защиты кодом с кнопкой «" + T.enroll + "»");
      const rows = [...document.querySelectorAll(".who-list li")];
      if (rows.length !== 4) fail("в «Кто может писать» не все агенты: " + rows.length);
      for (const li of rows) {
        const link = li.querySelector("a.btn");
        if (!link || link.textContent !== T.change || link.getAttribute("href") !== "#/agent/" + li.dataset.agent + "?focus=access") fail("«" + T.change + "» не ведёт к доступу агента: " + (link && link.getAttribute("href")));
        if (!li.querySelector(".who-text").textContent.trim()) fail("пустая строка доступа");
        if (li.getBoundingClientRect().right > li.parentElement.getBoundingClientRect().right + 1) fail("строка доступа за краем");
      }
      if (rows[0] && !rows[0].querySelector(".who-name").title) fail("id агента — не в подсказке");
      if (!document.querySelectorAll('[data-card="projects"] details.tech, [data-card="panel"] details.tech').length) fail("техника не под «Подробнее»");
      await shots();
      const before = [...document.querySelectorAll(".who-list .who-text")].map((x) => x.textContent);
      if (before.some((x) => x !== T.onePerson)) fail("без своего id — не «" + T.onePerson + "»: " + before.join("|"));
      // Защита включена, в доступе только свой id владельца — «Включена» и «только вы», а не число.
      const guardSaved = state.guard;
      state.guard = { ...guardSaved, enrolled: true, ownerSet: true, ownerUserId: "42" };
      await render();
      if (!document.querySelector('[data-card="guard"] [data-guard="on"]')) fail("включённая защита не сказана словами");
      const who = [...document.querySelectorAll(".who-list .who-text")].map((x) => x.textContent);
      if (!who.length || who.some((x) => x !== T.onlyYou)) fail("свой id — не «" + T.onlyYou + "»: " + who.join("|"));
      state.guard = guardSaved;
      const saved = state.agents;
      state.agents = [];
      await render();
      if (!document.querySelector('[data-card="who"] [data-empty="agents"]') || !document.querySelector('[data-card="who"] a.btn.primary')) fail("нет пустого состояния «Кто может писать»");
      state.agents = saved;
      await render();
      return;
    }
    if (name === "new-agent") {
      // Шаг «Кто будет думать за агента?»: все четыре варианта всегда на месте и одного размера;
      // не включённое — неактивно, с причиной и кнопкой к своей карточке «Настроек», не выбирается.
      const engines = () => Object.fromEntries([...document.querySelectorAll(".choices [data-engine]")].map((c) => [c.dataset.engine, c]));
      if (!await until(() => engines().claude)) { fail("шаг движка не открылся"); return; }
      noOverflow(); plain("мастер", { codex: false });
      const check = (state) => {
        const e = engines();
        if (Object.keys(e).sort().join() !== "claude,codex,deepseek,local") fail(state + ": варианты " + Object.keys(e).join());
        const widths = new Set(Object.values(e).map((c) => Math.round(c.getBoundingClientRect().width)));
        if (widths.size !== 1) fail(state + ": варианты разной ширины " + [...widths].join());
        return e;
      };
      let e = check("выключены");
      for (const [engine, why, focus] of [["local", T.localOff, "local-models"], ["deepseek", T.deepseekOff, "deepseek"]]) {
        const c = e[engine];
        if (!c.classList.contains("off") || c.getAttribute("aria-disabled") !== "true") { fail(engine + ": не неактивен"); continue; }
        if (!c.innerText.includes(why)) fail(engine + ": нет причины «" + why + "»");
        const link = c.querySelector("a.btn");
        if (link?.textContent !== T.openSettings || link.getAttribute("href") !== "#/settings?focus=" + focus) fail(engine + ": кнопка в «Настройки»: " + (link && link.getAttribute("href")));
        c.click();
        c.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await pause(100);
        if (wizard.draft.engine === engine || engines()[engine].getAttribute("aria-checked") === "true") fail(engine + ": неактивный вариант выбрался");
      }
      for (const engine of ["claude", "codex"]) if (e[engine].classList.contains("off")) fail(engine + ": неактивен");
      await shots();
      // Выбранное раньше, а потом выключенное — снимается.
      wizard.draft.engine = "local";
      await render();
      if (wizard.draft.engine === "local") fail("выключенный движок остался выбранным");
      // Включены — те же четыре, все выбираются.
      const savedLocal = state.localModels, savedDs = state.deepseek;
      state.localModels = { ...savedLocal, enabled: true, models: [{ label: "Test 9B" }] };
      state.deepseek = { ...savedDs, enabled: true, label: "Flash" };
      await render();
      e = check("включены");
      if (Object.values(e).some((c) => c.classList.contains("off"))) fail("включённый вариант неактивен");
      e.local.click();
      await pause(100);
      if (wizard.draft.engine !== "local") fail("включённую модель компьютера не выбрать");
      if (T.shots) { console.log("__e2e_shot:pages-${lang}-${width}-new-agent-enabled"); await pause(1500); }
      state.localModels = savedLocal; state.deepseek = savedDs;
      wizard.draft.engine = "";
      // Кнопка ведёт к самой карточке «Настроек».
      location.hash = "#/settings?focus=local-models";
      if (!await until(() => document.getElementById("local-models"))) fail("нет карточки «Модели на этом компьютере» для перехода");
      return;
    }
    if (name === "settings") {
      if (!await until(() => document.querySelector('[data-card="notices"]') && document.querySelector('[data-ds="price-details"], .ds-card [role="alert"]'))) { fail("«Настройки» не загрузились"); return; }
      noOverflow(); plain("настройки", { codex: false });
      const lang = document.querySelector('[data-card="language"]');
      if (lang.querySelector('[data-act="language"]').textContent !== T.languageChange) fail("кнопка языка — не действием");
      if (!lang.innerText.includes(T.languageName)) fail("нынешний язык не назван");
      if (document.querySelector('[data-act="notices"]')?.textContent !== T.notices || document.querySelector('[data-act="notices"]').closest(".card") !== document.querySelector('[data-card="notices"]')) fail("«Лицензии» — не своей строкой с кнопкой");
      const service = document.querySelector('[data-card="service"]');
      if (!service || !service.querySelector(".muted")?.textContent.trim()) fail("не сказано, что такое фоновая служба");
      const price = document.querySelector('[data-ds="price-details"]');
      if (price && price.open) fail("цена DeepSeek раскрыта");
      if (shown(document.querySelector('[data-ds="price"]'))) fail("цена за токены на виду");
      if (!document.querySelector('[data-card="sleep"] [data-sleep]')) fail("состояние сна не сказано словом");
      await shots();
      // Служба не работает — сказано, что это значит, и есть кнопка запуска.
      const supSaved = fleet.supervisor;
      fleet.supervisor = { running: false };
      await render();
      const down = document.querySelector('[data-card="service"]');
      if (down?.querySelector("[data-service]")?.dataset.service !== "down" || down.querySelector('[data-act="start-service"]')?.textContent !== T.startService) fail("у остановленной службы нет «" + T.startService + "»");
      fleet.supervisor = supSaved;
      // Диагностика: сверки нет — нет и карточки; расхождение названо словами, коды сторон — под «Подробнее».
      const realApi = api;
      let shadow = null;
      api = async (method, path, body) => (path === "/api/diagnostics" ? { shadow } : realApi(method, path, body));
      await render();
      if (document.querySelector('[data-card="diagnostics"]')) fail("«Диагностика» без сверки");
      shadow = { since: new Date().toISOString(), writtenAt: new Date().toISOString(), state: "running", passes: 21, missed: 0, trusted: true, part: { passMs: 4.2, memoryMb: 48 }, faults: [], differences: [] };
      await render();
      if (document.querySelector('[data-card="diagnostics"] [data-diag]')?.dataset.diag !== "same") fail("нет «расхождений нет»");
      shadow = { ...shadow, differences: [{ kind: "wake", count: 2, open: 1, lastAt: new Date().toISOString(), agent: "claude:x", supervisor: "sleeping-code", part: "work-code" }] };
      await render();
      const diag = document.querySelector('[data-card="diagnostics"]');
      if (!diag?.querySelector('li[data-kind="wake"]') || diag.querySelector("[data-diag]").dataset.diag !== "differs") fail("расхождение не названо");
      if (/settings\\.diag|undefined/.test(diag?.innerText ?? "")) fail("нет текста «Диагностики»: " + diag.innerText);
      if (diag?.innerText.includes("sleeping-code")) fail("коды сторон на виду");
      // Сбои и пропуски — на виду; причины — под «Подробнее»; старое за текущее не выдаётся.
      shadow = { ...shadow, missed: 9, trusted: false, faults: [{ reason: "exit 1 TypeError", count: 3, lastAt: new Date().toISOString() }], differences: [] };
      await render();
      const faulty = document.querySelector('[data-card="diagnostics"]');
      if (faulty.querySelector("[data-diag]").dataset.diag !== "faulty" || faulty.querySelector("[data-faults]")?.dataset.faults !== "3" || !faulty.querySelector("[data-untrusted]")) fail("сбои сверки не сказаны: " + faulty.innerText);
      if (faulty.innerText.includes("TypeError")) fail("причина сбоя на виду");
      for (const kind of ["paused", "stopped", "off", "stale"]) {
        shadow = { ...shadow, state: kind };
        await render();
        const now = document.querySelector('[data-card="diagnostics"] [data-diag]');
        if (now?.dataset.diag !== kind || /settings\\.diag|undefined/.test(now.innerText)) fail("состояние сверки " + kind + ": " + now?.innerText);
      }
      noOverflow();
      api = realApi;
      await render();
      return;
    }
  })()`;
}
for (const lang of ["ru", "en"]) for (const width of [1440, 1000, 760]) {
  test(`${lang}, ${width} px: «Проекты», «Место», «Доступ», «Настройки» — без путей, id и техники на виду, не шире окна, пустое и ошибка — с подсказкой и кнопкой`, { skip, timeout: 180_000 }, async () => {
    const pages = await inApp(PAGE_ROUTES, { lang, width, height: 900, afterRoute: pagesScenario(lang, width), shot: `pages-${lang}-${width}` });
    assert.deepEqual(problems(pages), [], "ошибки на странице");
  });
}

// Пустой ребёнок узла, напечатанный словом («null»), виден только в том состоянии карточки, где он пуст:
// перебираются все состояния прав администратора (каталог — слова словаря) и окна Liver. Раскрытие не важно — смотрим
// каждый текстовый узел страницы.
const ELEVATION_WORDS = Object.keys(JSON.parse(readFileSync(new URL("../locales/ru/elevation.json", import.meta.url), "utf8")));
const wordsAfter = (prefix) => ELEVATION_WORDS.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
const ELEVATION_VIEWS = [
  ...["on", "off", ...wordsAfter("settings.elevation.state_")].flatMap((state) => [true, false].map((wanted) => ({ supported: true, state, wanted, autostart: false, doing: null }))),
  ...wordsAfter("settings.elevation.doing_").map((doing) => ({ supported: true, state: "off", wanted: false, autostart: false, doing })),
];
const windowView = (more) => ({ state: "ready", working: false, on: true, canReopen: true, ...more });
const WINDOW_VIEWS = [
  ...["ready", "unchecked", "absent"].flatMap((state) => [true, false].map((on) => windowView({ state, on }))), windowView({ state: "absent", working: true }),
  ...SHELL_REASONS.flatMap((reason, i) => [windowView({ state: "failed", reason, detail: "", command: null, on: i % 2 === 0 }), windowView({ state: "failed", reason, detail: "exit 1", command: "sudo apt install x", on: i % 2 === 1 })]),
];
for (const [lang, width] of [["ru", 1440], ["en", 700]]) test(`${lang}, ${width} px: «Настройки» — ни в одном состоянии прав администратора и окна нет «null», «undefined», «[object Object]»`, { skip, timeout: 180_000 }, async () => {
  assert.ok(ELEVATION_VIEWS.length > 14 && WINDOW_VIEWS.length > 20, "состояния нашлись");
  const afterRoute = `(async () => {
    const elevation = ${JSON.stringify(ELEVATION_VIEWS)}, windows = ${JSON.stringify(WINDOW_VIEWS)};
    const fail = (what) => window.__e2e.push(what);
    const raw = () => {
      const walk = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
      const bad = [];
      while (walk.nextNode()) if (/\\b(null|undefined)\\b|\\[object /.test(walk.currentNode.data)) bad.push(walk.currentNode.parentElement.closest("[data-card]")?.dataset.card + ": " + walk.currentNode.data.slice(0, 80));
      return bad;
    };
    const realApi = api;
    for (let i = 0; i < Math.max(elevation.length, windows.length); i++) {
      const now = { "/api/elevation": elevation[i % elevation.length], "/api/window": windows[i % windows.length] };
      api = async (method, path, body) => (method === "GET" && now[path] ? now[path] : realApi(method, path, body));
      await render();
      const where = JSON.stringify(now);
      if (!document.querySelector('[data-card="elevation"][data-elevation="' + now["/api/elevation"].state + '"]') || !document.querySelector('[data-card="window"]')) { fail("карточка не нарисована: " + where); break; }
      for (const text of raw()) fail(text + " — " + where);
    }
    // Негатив-контроль: напечатанное родным append находится.
    document.querySelector('[data-card="elevation"]').append(null);
    if (raw().length !== 1) fail("проверка не видит «null»");
    api = realApi;
    await render();
  })()`;
  assert.deepEqual(problems(await inApp(["/settings"], { lang, width, height: width > 720 ? 900 : 844, afterRoute })), []);
});

// «Обновления»: карточка показывает только применимое к этой установке.
for (const [lang, width] of [["ru", 1440], ["en", 700]]) test(`${lang}, ${width} px: «Обновления» — нет связи, git отказал, не через git, git не читает папку`, { skip, timeout: 180_000 }, async () => {
  const tr = translator(lang);
  const T = { check: tr("settings.update.check"), text: tr("settings.update.text", { version: "1.3052" }), version: tr("settings.update.version", { version: "1.3052" }), offline: tr("settings.update.offline"),
    never: tr("settings.update.never_checked"), checked: tr("settings.update.checked", { when: "@" }).split("@")[0], notGit: tr("update.not_git"), broken: tr("update.git_broken", { error: "dubious ownership" }) };
  const base = { supported: true, current: "1.3052.0", available: false, latest: null, auto: false, failed: false, checkedAt: null };
  const at = new Date(Date.now() - 3600_000).toISOString();
  const views = [
    { name: "ok", view: { ...base, checkedAt: at }, has: [T.text, T.check], no: [T.offline, T.checked, T.never], seg: true },
    { name: "offline", view: { ...base, failed: true, offline: true, error: "x", checkedAt: at }, has: [T.text, T.offline, T.checked, T.check], no: [T.never], seg: true },
    { name: "offline-never", view: { ...base, failed: true, offline: true, error: "x" }, has: [T.offline, T.never], no: [T.checked], seg: true },
    { name: "refused", view: { ...base, failed: true, offline: false, error: "git отказал", checkedAt: at }, has: ["git отказал", T.checked], no: [T.offline], seg: true },
    { name: "no-git", view: { ...base, supported: false }, has: [T.version, T.notGit], no: [T.text, T.check], seg: false },
    { name: "broken", view: { ...base, supported: false, problem: "dubious ownership" }, has: [T.version, T.broken, T.check], no: [T.text, T.notGit], seg: false },
  ];
  const afterRoute = `(async () => {
    const fail = (what) => window.__e2e.push(what);
    await refreshUpdate(); // ответ, который страница ждала с загрузки, не затрёт подставленное
    for (const { name, view, has, no, seg } of ${JSON.stringify(views)}) {
      update = view;
      await render();
      const card = document.querySelector('[data-card="update"]');
      const text = card.textContent;
      for (const part of has) if (!text.includes(part)) fail(name + ": нет «" + part + "»: " + text);
      for (const part of no) if (text.includes(part)) fail(name + ": лишнее «" + part + "»: " + text);
      if (Boolean(card.querySelector(".seg")) !== seg) fail(name + ": переключатель " + !seg);
      if (/null|undefined/.test(text)) fail(name + ": сырой текст: " + text);
      card.scrollIntoView({ block: "center" });
      ${SHOTS ? `console.log("__e2e_shot:update-card-${lang}-${width}-" + name); await new Promise((r) => setTimeout(r, 1500));` : ""}
    }
  })()`;
  assert.deepEqual(problems(await inApp(["/settings"], { lang, width, height: width > 720 ? 900 : 844, afterRoute, shot: `update-card-${lang}-${width}` })), []);
});
