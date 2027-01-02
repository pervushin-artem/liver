// Обзор, шапка, плашки и окна панели в настоящем окне программы Liver (Electron без показа на
// экране), в широком окне (1440 и 1200 px) и узком (1000, 940, 760 и 700 px), по-русски и по-английски. Панель — настоящий сервер на временных
// данных: два проекта, четыре агента (работает, простаивает без токена, спит, ChatGPT) и секретарь в резерве, 2FA не
// включена, на диске «новая версия». Служба подменена свежим runtime/status.json.
// Что держит: в окнах обновления, «Что исправлено» и «Остановить» нет текста «null»; шапка
// таблицы при открытой карточке не обрезана и не шире таблицы; в строке агента нет обрубка id
// (id — в подсказке строки и в «Подробнее» карточки), колонка «Модель» — «Claude Opus 5.5» и
// «ChatGPT · …»; нулевых счётчиков в шапке проекта нет; «нет токена» — «не подключён бот
// Telegram» с кнопкой «Подключить бота», она ведёт к карточке бота; кнопка плашки 2FA открывает
// включение (поле id и «Показать QR»), команда консоли — под «Для разработчика»; «Разбудить» у
// работающего агента нет; секретарь в резерве — своя строка «в резерве», не в «Требуют внимания»,
// запуск подписан «Вернуть из резерва»; мастер не обещает невозможного; без входа — страница HTML на языке
// панели. Вбок страница не прокручивается. Шапка, ящик и карточка доходят до правого края окна
// (2560–700 px, короткая и длинная страница) — и «Проекты», «Место», «Доступ», «Настройки» — в test-web-ux-pages.mjs.
//
// Нужен Electron из desktop/node_modules (npm ci в desktop); его нет — тест пропускается.
// LIVER_E2E_UX_SHOTS=<папка> — снимки окна туда (ux-<язык>-<ширина>-<номер>.png и окна).

import assert from "node:assert/strict";
import { test } from "node:test";

import { translator } from "../console-core/i18n.mjs";
import { RESERVE_SECRETARY, SHOTS, inApp, problems, skip, token } from "./helpers/web-ux.mjs";

/** Пауза на снимок окна — только когда снимки просят (LIVER_E2E_UX_SHOTS). */
const shotMs = (ms) => (SHOTS ? ms : 0);

/** Сценарий страницы: ожидаемые подписи — из словаря того же языка (язык машины не влияет). */
function scenario(lang, width) {
  const tr = translator(lang);
  const T = {
    colModel: tr("dash.col.model"), hideSleeping: tr("dash.awake_only"), attention: tr("dash.filter_attention"),
    noBot: tr("dash.warn.no_token"), connectBot: tr("dash.connect_bot"), protect: tr("dash.no_2fa_button"),
    showQr: tr("onboard.guard.show_qr"), forDevs: tr("common.for_developers"), outdated: tr("dash.outdated_restart"), available: tr("update.available", { version: "2.0003" }), pendingTitle: tr("update.install_title"),
    nowBelow: tr("card.now_below"), details: tr("common.details"), wizardText: tr("wizard.engine.text"),
    plan: tr("account.header_plan", { plan: "Max" }), wake: "wake", fromReserve: tr("agent.live.from_reserve"),
  };
  const sheet = width <= 720, noUsage = width <= 900;
  return `(async () => {
    const T = ${JSON.stringify(T)};
    const shot = (name) => { console.log("__e2e_shot:ux-${lang}-${width}-" + name); return new Promise((r) => setTimeout(r, ${shotMs(2000)})); };
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const fail = (what) => window.__e2e.push(what);
    const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(120); } return false; };
    const visible = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
    const raw = (where, text) => { if (/\\bnull\\b|\\bundefined\\b|NaN|\\[object /.test(text)) fail(where + ": сырой текст: " + text.replace(/\\s+/g, " ").slice(0, 300)); };
    const noOverflow = (where) => { const d = document.documentElement; if (d.scrollWidth > d.clientWidth + 1) fail(where + ": страница шире окна " + d.scrollWidth + " > " + d.clientWidth); };
    const route = location.hash;
    if (route === "#/") {
      if (!await until(() => document.querySelector('.agent-row[data-id="planner"]'))) { fail("обзор не загрузился"); return; }
      await pause(600);
      noOverflow("обзор");
      raw("обзор", document.body.innerText);
      for (const c of document.querySelectorAll(".row.hd > *")) if (visible(c) && c.scrollWidth > c.clientWidth + 1) fail("заголовок колонки обрезан: " + c.innerText);
      // Строка агента: без обрубка id, id — в подсказке; «Модель» — словами.
      if (document.querySelector(".agent-row .nm .id")) fail("в строке агента — обрубок id");
      // Рядом с именем — только память агента;
      // всё остальное, что не так, — кнопкой в «Действиях».
      if ([...document.querySelectorAll(".agent-row .nm")].some((c) => [...c.children].filter((x) => !x.classList.contains("mem")).length > 1)) fail("рядом с именем агента — лишняя надпись (что не так — кнопкой в «Действиях»)");
      const nm = document.querySelector('.agent-row[data-id="planner"] .nm');
      if (!nm.title.includes("planner")) fail("id не в подсказке строки: " + nm.title);
      ${sheet ? "" : `const head = [...document.querySelectorAll(".row.hd > *")].map((x) => x.textContent);
      if (!head.includes(T.colModel)) fail("нет колонки «Модель»: " + head.join("|"));
      const eng = (id) => document.querySelector('.agent-row[data-id="' + id + '"] .eng');
      if (!/^Claude \\S/.test(eng("planner").textContent)) fail("модель Claude: " + eng("planner").textContent);
      if (!/^ChatGPT · /.test(eng("cutter").textContent)) fail("модель ChatGPT: " + eng("cutter").textContent);
      if (!eng("planner").title) fail("сырой id модели не в подсказке");`}
      // Нулевых счётчиков в шапке проекта нет.
      for (const pill of document.querySelectorAll(".pj-pill")) if (visible(pill) && /(^|\\D)0(\\D|$)/.test(pill.textContent)) fail("нулевой счётчик: " + pill.textContent);
      // Фильтры: «Скрыть спящих», «Требуют внимания».
      if (!document.querySelector(".awake-toggle").textContent.includes(T.hideSleeping)) fail("переключатель сна: " + document.querySelector(".awake-toggle").textContent);
      if (![...document.querySelectorAll(".counts .cnt")].some((b) => b.textContent.startsWith(T.attention))) fail("нет сегмента «" + T.attention + "»");
      // Шапка: «Claude · подписка Max»; в узком окне (до 900 px) расхода нет — он в «Настройках».
      const usage = document.getElementById("usage");
      ${noUsage ? `if ([...usage.querySelectorAll(".meter, .dim")].some(visible)) fail("расход подписки в узком окне виден в шапке");`
        : `if (!usage.innerText.includes(T.plan)) fail("шапка: " + usage.innerText);`}
      // Аккаунт с «Подключить» и длинной подписью не распирает страницу вбок: шапка обрезает не
      // влезшее при любой ширине шире 720 px (уже — расход переносится строкой ниже).
      ${sheet ? "" : `const long = document.createElement("span");
      long.className = "acct";
      long.append(Object.assign(document.createElement("span"), { className: "lbl", textContent: "W".repeat(160) }),
        Object.assign(document.createElement("button"), { type: "button", className: "small primary connect", textContent: "W".repeat(40) }));
      usage.append(long);
      noOverflow("шапка с длинным «Подключить»");
      long.remove();`}
      // Плашка «Установлена новая версия»: кнопка справа.
      const outdated = document.querySelector('[data-note="outdated"]');
      if (!outdated) fail("нет плашки новой версии");
      else {
        if (!state.outdated || !outdated.querySelector("strong").textContent.includes(state.outdated)) fail("плашка не называет номер новой версии: " + outdated.textContent);
        const btn = outdated.querySelector("button");
        if (!btn || btn.textContent !== T.outdated) fail("кнопка плашки: " + (btn && btn.textContent));
        else if (!${sheet} && btn.getBoundingClientRect().left < outdated.getBoundingClientRect().left + outdated.getBoundingClientRect().width / 2) fail("кнопка плашки не справа");
      }
      // Секретарь в резерве: своя строка и свой тон, не неполадка, запуск — «Вернуть из резерва».
      const reserve = document.querySelector('.agent-row[data-key="secretary:${RESERVE_SECRETARY}"]');
      if (!reserve) fail("нет строки секретаря в резерве");
      else {
        if (!reserve.classList.contains("reserve") || !reserve.querySelector(".status.st-reserve")) fail("строка резерва без своего вида: " + reserve.className);
        if (reserve.querySelector(".status.tag")) fail("резерв нарисован как неполадка");
        if (!reserve.querySelector('[data-action="start"][title="' + T.fromReserve + '"]')) fail("у резерва нет «" + T.fromReserve + "»");
        if (document.querySelector('.att[data-key="secretary:${RESERVE_SECRETARY}"]')) fail("секретарь в резерве — в «Требуют внимания»");
      }
      // «Требуют внимания»: без токена — «не подключён бот Telegram» и «Подключить бота».
      const att = document.querySelector('.att[data-key="claude:mail"]');
      if (!att) fail("нет «Почтового помощника» в «Требуют внимания»");
      else if (!att.innerText.includes(T.noBot)) fail("причина: " + att.innerText);
      const connect = att && [...att.querySelectorAll("button")].find((b) => b.textContent === T.connectBot);
      if (!connect) fail("нет кнопки «" + T.connectBot + "»");
      // Плашка 2FA: кнопка открывает включение; команда — под «Для разработчика».
      const guard = document.querySelector('[data-note="no-2fa"]');
      if (!guard) { fail("нет плашки 2FA"); return; }
      const dev = guard.querySelector("details");
      if (!dev || dev.open || !dev.querySelector("summary").textContent.includes(T.forDevs) || !dev.textContent.includes("guard-cli.mjs enroll")) fail("команда 2FA не под «Для разработчика»");
      await shot("overview");
      guard.querySelector('[data-act="enroll"]').click();
      if (!await until(() => document.querySelector("dialog.enroll-dialog[open]"))) { fail("кнопка 2FA не открыла включение"); return; }
      const enroll = document.querySelector("dialog.enroll-dialog[open]");
      if (!enroll.querySelector("input") || ![...enroll.querySelectorAll("button")].some((b) => b.textContent === T.showQr)) fail("в окне 2FA нет поля и «Показать QR»: " + enroll.innerText);
      raw("окно 2FA", enroll.innerText);
      await shot("enroll");
      enroll.close();
      // Окна обновления и остановки: ни «null», ни «undefined».
      update = { available: true, latest: "2.0.3", current: "1.3001.0", target: "abcdef0123456789", notes: "", autoFailed: null, autoNotice: null };
      renderUpdate();
      noOverflow("шапка с обновлением");
      const offer = document.querySelector("#update .update-cta");
      if (offer?.textContent !== T.available) fail("кнопка обновления не называет последнюю версию: " + offer?.textContent);
      openUpdateDialog();
      let d = document.querySelector("dialog.update-dialog[open]");
      if (!d) fail("окно обновления не открылось"); else { if (!d.querySelector("h2").textContent.includes("2.0003")) fail("окно обновления не называет последнюю версию"); raw("окно обновления", d.innerText); await shot("update"); d.close(); }
      update.autoFailed = { version: "1.3002.0", error: "сеть" };
      openUpdateDialog();
      d = document.querySelector("dialog.update-dialog[open]");
      if (d) { raw("окно обновления со сбоем", d.innerText); d.close(); }
      // Номера не узнать — в шапке и в окне начало правки.
      update = { ...update, latest: null, autoFailed: { version: null, target: update.target, error: "сеть" } };
      renderUpdate();
      openUpdateDialog();
      d = document.querySelector("dialog.update-dialog[open]");
      if (!d?.querySelector(".callout.danger:not([hidden])")?.textContent.includes("abcdef0") || !document.querySelector("#update .update-cta").textContent.includes("abcdef0")) fail("версия без номера не названа: " + d?.innerText);
      if (d) { raw("окно обновления без номера", d.innerText); d.close(); }
      update.autoNotice = { from: "1.3001.0", to: "1.3002.0", notes: null };
      openNoticeDialog();
      d = document.querySelector("dialog.update-dialog[open]");
      if (!d) fail("окно «Что исправлено» не открылось"); else { raw("окно «Что исправлено»", d.innerText); d.close(); }
      // Установка не закончена: в шапке — короткая фраза в строке шапки, длинная причина — в окне.
      const why = "В папке панели есть несохранённые правки кода: app.js. ".repeat(6).trim();
      for (const available of [false, true]) {
        update = { available, latest: "2.0.3", current: "1.3001.0", target: "abcdef0123456789", notes: "", installPending: { error: why } };
        renderUpdate();
        noOverflow("шапка с незаконченной установкой");
        const pending = document.querySelector("#update .update-pending"), bar = document.querySelector(".top").getBoundingClientRect(), box = pending.getBoundingClientRect();
        if (pending.textContent !== T.pendingTitle) fail("незаконченная установка в шапке: " + pending.textContent);
        if (box.top < bar.top || box.bottom > bar.bottom || box.height > 40) fail("незаконченная установка вылезла из шапки: " + JSON.stringify(box));
        await shot("pending-" + available);
        pending.click();
        d = document.querySelector("dialog.update-dialog[open]");
        if (!d?.innerText.includes(why) || d.innerText.includes("..") || d.innerText.includes("{")) fail("причина не в окне: " + d?.innerText);
        if (d) { raw("окно незаконченной установки", d.innerText); await shot("pending-dialog-" + available); d.close(); }
      }
      openStopDialog();
      d = document.querySelector("dialog.stop-dialog[open]");
      if (!d) fail("окно «Остановить» не открылось"); else { raw("окно «Остановить»", d.innerText); d.close(); }
      update = null;
      renderUpdate();
      // «Подключить бота» ведёт к карточке бота на странице агента.
      connect.click();
      if (!await until(() => location.hash === "#/agent/mail?focus=agent-token" && document.getElementById("agent-token"))) fail("«Подключить бота» не открыл карточку бота: " + location.hash);
      location.hash = "#/";
      await until(() => document.querySelector('.agent-row[data-id="planner"]'));
      return;
    }
    if (route.startsWith("#/?agent=")) {
      const ac = document.getElementById("agent-card");
      if (!await until(() => ac && !ac.hidden && ac.querySelector(".ac-facts"))) { fail("карточка не открылась"); return; }
      await pause(600);
      noOverflow("карточка");
      raw("карточка", ac.innerText);
      // Шапка таблицы рядом с карточкой не обрезана и не шире таблицы.
      const table = document.querySelector(".tbl-in").getBoundingClientRect();
      for (const cell of document.querySelectorAll(".row.hd > *")) {
        if (!visible(cell)) continue;
        if (cell.scrollWidth > cell.clientWidth + 1) fail("подпись колонки обрезана: " + cell.textContent + " " + cell.scrollWidth + ">" + cell.clientWidth);
        if (cell.getBoundingClientRect().right > table.right + 1) fail("колонка за краем таблицы: " + cell.textContent);
      }
      // И кнопки строк — целиком в таблице: «Журнал» и «Настройки» не срезаны за краем.
      for (const button of document.querySelectorAll(".agent-row .acts > *")) {
        if (visible(button) && button.getBoundingClientRect().right > table.right + 1) { fail("кнопка строки за краем таблицы: " + (button.title || button.textContent)); break; }
      }
      // Папка проекта и id — под «Подробнее», с копированием.
      const more = ac.querySelector("details.tech");
      if (!more || more.open || !more.querySelector("summary").textContent.includes(T.details)) fail("в карточке нет свёрнутого «Подробнее»");
      else if (!more.textContent.includes("planner") || !more.querySelector("[data-copy]")) fail("в «Подробнее» нет id и кнопки копирования");
      if (visible(ac.querySelector(".ac-path"))) fail("путь проекта виден без «Подробнее»");
      ${sheet ? "" : `if (!ac.querySelector('[data-act="to-drawer"]')?.textContent.includes(T.nowBelow)) fail("ссылка в ящик: " + ac.querySelector('[data-act="to-drawer"]')?.textContent);`}
      return;
    }
    if (route === "#/agent/planner" || route === "#/agent/mail") {
      if (!await until(() => document.getElementById("agent-live"))) { fail("страница агента не загрузилась"); return; }
      await pause(400);
      noOverflow(route);
      raw(route, document.querySelector("main").innerText);
      const wake = document.querySelector('#agent-live [data-action="wake"]');
      if (route === "#/agent/planner" && wake) fail("«Разбудить» у работающего агента");
      if (route === "#/agent/mail" && !wake) fail("нет «Разбудить» у простаивающего агента Claude");
      // Карточка, к которой прокрутили из полосы разделов, не уходит под полосу — при любом числе
      // её строк (полоса переносится): отступ карточки не меньше низа полосы. Полоса в три строки —
      // ограничением её ширины (не зависит от ширины окна).
      const nav = document.querySelector("main .sec-nav");
      if (nav && getComputedStyle(nav).position === "sticky") {
        const under = () => {
          const card = document.getElementById("agent-token");
          const margin = parseFloat(getComputedStyle(card).scrollMarginTop);
          const bottom = parseFloat(getComputedStyle(nav).top) + nav.getBoundingClientRect().height;
          if (margin < bottom) fail("карточка уходит под полосу разделов: отступ " + margin + " < " + bottom);
        };
        under();
        nav.style.maxWidth = "220px";
        await pause(200);
        if (nav.getBoundingClientRect().height < 100) fail("полоса разделов не перенеслась: " + nav.getBoundingClientRect().height);
        under();
        nav.style.maxWidth = "";
        await pause(200);
      }
      // Плашка 2FA карточки доступа — та же кнопка, что на обзоре.
      if (!document.querySelector('#access [data-act="enroll"]')) fail("в карточке доступа нет кнопки «" + T.protect + "»");
      return;
    }
    if (route === "#/new-agent") {
      if (!await until(() => document.querySelector(".wizard, .wz"))) { fail("мастер не открылся"); return; }
      await pause(300);
      if (!document.querySelector("main").innerText.includes(T.wizardText)) fail("текст первого шага: " + document.querySelector("main").innerText.slice(0, 300));
      noOverflow("мастер");
      return;
    }
    if (route === "#/settings") {
      if (!await until(() => document.querySelector(".voice-card p"))) { fail("нет карточки голоса"); return; }
      await pause(300);
      noOverflow("настройки");
      raw("настройки", document.querySelector("main").innerText);
      // Расход целиком — в «Настройках» при любой ширине: шапка не влезшее обрезает.
      if (!visible(document.getElementById("settings-usage"))) fail("подписки в «Настройках» не видны");
    }
  })()`;
}

const ROUTES = ["/", "/?agent=planner", "/agent/planner", "/agent/mail", "/new-agent", "/settings"];
for (const lang of ["ru", "en"]) for (const width of [1440, 1200, 1000, 940, 760, 700]) {
  test(`${lang}, ${width} px: обзор, карточка, плашки и окна — без «null», id и нулей, шапка таблицы цела, 2FA — кнопкой`, { skip, timeout: 180_000 }, async () => {
    const pages = await inApp(ROUTES, { lang, width, height: width > 720 ? 900 : 844, afterRoute: scenario(lang, width), shot: `${lang}-${width}` });
    assert.deepEqual(problems(pages), [], "ошибки на странице");
  });
}

// Ящик «Работа агента» — только там, где выбирают агента: обзор и страница агента. На других
// страницах его нет совсем, даже если человек оставил его развёрнутым; без выбора он не
// разворачивается; по умолчанию — «Пониже»; рядом с открытой карточкой — не выше «Пониже»; в
// самом узком окне (≤720 px) ни одну страницу не закрывает (работа агента — во вкладке «Работа» карточки).
const DOCK_ROUTES = ["/", "/?agent=planner", "/agent/planner", "/timers", "/schedule", "/projects", "/disk", "/privacy", "/settings", "/new-agent"];
function dockScenario(lang, width) {
  const tr = translator(lang);
  const T = { pick: tr("drawer.pick"), title: tr("drawer.title"), capped: tr("drawer.size_card") };
  const sheet = width <= 720;
  return `(async () => {
    const T = ${JSON.stringify(T)};
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const fail = (what) => window.__e2e.push(location.hash + ": " + what);
    const until = async (check, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(120); } return false; };
    const dock = () => document.getElementById("term-dock");
    const reserved = () => getComputedStyle(document.body).getPropertyValue("--term-dock").trim();
    const low = () => Math.min(window.innerHeight - (document.querySelector(".top")?.offsetHeight || 52), Math.max(160, Math.round(window.innerHeight * 0.3)));
    const path = location.hash.slice(1).split("?")[0] || "/";
    const selected = /[?&]agent=/.test(location.hash);
    await pause(400);
    if (path === "/" && !selected) {
      if (!await until(() => document.querySelector('.agent-row[data-id="planner"]'))) { fail("обзор не загрузился"); return; }
      if (window.LiverDock.snapshot().size !== "low") fail("высота по умолчанию: " + window.LiverDock.snapshot().size);
      // Человек оставил ящик развёрнутым — без выбора он всё равно свёрнут и развернуть нечего.
      window.LiverDock.restore({ open: true });
      await pause(300);
      if (${sheet}) { if (!dock().hidden) fail("на обзоре самого узкого окна — полоса ящика"); return; }
      if (dock().hidden) { fail("на обзоре нет ящика"); return; }
      if (!dock().classList.contains("collapsed")) fail("без выбора ящик развёрнут");
      if (dock().querySelector('[data-act="toggle"]')) fail("без выбора — кнопка «Развернуть»");
      if (!dock().innerText.includes(T.pick)) fail("подпись без выбора: " + dock().innerText.slice(0, 120));
      if (reserved() !== "40px") fail("место под ящиком: " + reserved());
      return;
    }
    if (path === "/") {
      const ac = document.getElementById("agent-card");
      if (!await until(() => ac && !ac.hidden)) { fail("карточка не открылась"); return; }
      if (${sheet}) {
        // Самое узкое окно: ящик — только во вкладке «Работа» листа, внизу полосы нет.
        if (!dock().closest("#agent-card") && !dock().hidden) fail("в самом узком окне ящик — не во вкладке «Работа»");
        if (reserved() !== "0px") fail("место под полосу внизу: " + reserved());
        return;
      }
      // Развёрнут на «Весь экран», но рядом с карточкой — не выше «Пониже».
      window.LiverDock.restore({ open: true, size: "full" });
      if (!await until(() => !dock().classList.contains("collapsed"))) { fail("ящик не развернулся"); return; }
      await pause(300);
      const d = dock().getBoundingClientRect(), c = ac.getBoundingClientRect();
      if (d.height > low() + 1) fail("рядом с карточкой ящик выше «Пониже»: " + Math.round(d.height) + " > " + low());
      if (c.bottom > d.top + 1) fail("карточка заходит на ящик");
      if (c.height < window.innerHeight * 0.6 - 1) fail("карточке меньше 60 % высоты: " + Math.round(c.height));
      const pressed = [...dock().querySelectorAll('[data-size][aria-pressed="true"]')].map((b) => b.dataset.size).join();
      if (pressed !== "low") fail("нажата высота " + pressed + " вместо «Пониже»");
      for (const size of ["half", "full"]) {
        const b = dock().querySelector('[data-size="' + size + '"]');
        if (!b?.disabled || b.title !== T.capped) fail("«" + size + "» рядом с карточкой: " + (b ? b.disabled + " " + b.title : "нет"));
      }
      console.log("__e2e_shot:dock-${lang}-${width}-card");
      await pause(${shotMs(1200)});
      // Карточку закрыли — выбор человека («Весь экран») вернулся.
      window.LiverCard.close();
      if (!await until(() => dock().getBoundingClientRect().height > low() + 50)) fail("без карточки высота не вернулась: " + Math.round(dock().getBoundingClientRect().height));
      if (window.LiverDock.snapshot().size !== "full") fail("выбор высоты потерян: " + window.LiverDock.snapshot().size);
      window.LiverDock.restore({ open: false, size: "low" });
      await pause(300);
      return;
    }
    if (path.startsWith("/agent/")) {
      if (${sheet}) { if (!dock().hidden) fail("в самом узком окне ящик закрывает страницу агента"); return; }
      if (!await until(() => !dock().hidden && dock().innerText.includes(T.title))) { fail("на странице агента нет ящика"); return; }
      if (!dock().querySelector('[data-act="toggle"]')) fail("на странице агента нельзя развернуть ящик");
      return;
    }
    // Остальные страницы: ящика нет, места под него нет — даже развёрнутого.
    window.LiverDock.restore({ open: true });
    await pause(300);
    if (!dock().hidden) fail("ящик на странице: " + dock().innerText.slice(0, 80));
    if (reserved() !== "0px") fail("место под ящик: " + reserved());
  })()`;
}
for (const lang of ["ru", "en"]) for (const width of [1440, 760, 700]) {
  test(`${lang}, ${width} px: ящик «Работа агента» — только на обзоре и странице агента, без выбора не разворачивается, «Пониже» по умолчанию и рядом с карточкой, в самом узком окне не закрывает`, { skip, timeout: 180_000 }, async () => {
    const pages = await inApp(DOCK_ROUTES, { lang, width, height: width > 720 ? 900 : 844, afterRoute: dockScenario(lang, width), shot: `dock-${lang}-${width}` });
    assert.deepEqual(problems(pages), [], "ошибки на странице");
    for (const page of pages.slice(3)) assert.equal(page.dock, "", `${page.route}: ящика нет`);
  });
}

// Шапка, ящик «Работа агента» и карточка агента доходят до правого края окна — и на короткой
// странице, и на длинной. Справа у страницы всегда занято место под полосу прокрутки
// (scrollbar-gutter в style.css); туда не рисует ни один элемент, видно фон html и дорожку
// полосы. Проверка — по снимку окна: в строке шапки, ящика и карточки цвет в 3 px левее края
// страницы (внутри шапки, ящика, карточки) и в крайнем столбце окна (место под полосу) один и тот
// же. Там, где место под полосу есть (Windows и Linux, окно шире 720 px), оно не нулевое: иначе
// проверка ничего бы не проверила. Длинную страницу делает вставка высотой 4000 px
// (прокручена до середины, бегунок — посередине), короткую — скрытое содержимое страницы.
