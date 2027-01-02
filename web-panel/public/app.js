// Страница панели: корень. Выбор агента, возврат на обзор, маршрутизация, боковое меню и запуск
// страницы. Без сборки и без зависимостей: классические скрипты index.html делят одно глобальное
// пространство, порядок — в index.html; этот файл — последний из app*.js (docs/АРХИТЕКТУРА.md,
// «Код страницы»). Расписание и таймеры — timers.js.
"use strict";

// --- Выбранный агент ------------------------------------------------------------------
// Выбор один на окно: щелчок по строке обзора или «Показать» в ящике. На обзоре он в адресе
// (#/?agent=<id>&chat=<ключ>, AgentDash.selectionFromHash): переживает перезагрузку, «назад»
// снимает его, Esc — тоже. На странице агента выбран сам этот агент. Ящик «Работа агента»
// (terminals.js) только читает выбор — LiverDock.show(); своего выбора у него нет. Карточка
// агента справа (card.js) читает тот же выбор — LiverCard.show(): первый Esc закрывает её,
// второй снимает выбор.
let selection = { agent: "", chat: "" };
let pageChat = { agent: "", chat: "" };   // чат на странице агента: адрес страницы его не держит
let shownSelection = null;
const routePathOf = () => (location.hash.slice(1) || "/").split("?")[0];
function readSelection() {
  const s = globalThis.AgentDash.selectionFromHash(location.hash);
  if (s.page) return { agent: s.agent, chat: pageChat.agent === s.agent ? pageChat.chat : "" };
  return { agent: s.agent, chat: s.chat };
}
/** Выбор из адреса — в строки обзора (черта слева), в карточку агента и в ящик. */
function applySelection() {
  selection = readSelection();
  // Карточка — только на обзоре: на странице агента всё и так о нём.
  window.LiverCard?.show(routePathOf() === "/" ? selection : { agent: "", chat: "" });
  for (const el of document.querySelectorAll(".agent-row[data-id]")) {
    const on = el.dataset.id === selection.agent;
    el.classList.toggle("selected", on);
    el.setAttribute("aria-selected", on ? "true" : "false");
  }
  for (const el of document.querySelectorAll(".chat-row[data-id]")) el.classList.toggle("selected", el.dataset.id === selection.agent && el.dataset.chat === selection.chat);
  const sig = `${selection.agent}|${selection.chat}`;
  if (sig === shownSelection || !window.LiverDock) return;
  shownSelection = sig;
  window.LiverDock.show(selection.agent, { chat: selection.chat });
}
/** Выбрать агента (и чат). Первый выбор на обзоре — новой записью истории: «назад» его снимает. */
function selectAgent(agent, { chat = "" } = {}) {
  const path = routePathOf();
  if (path.startsWith("/agent/") && readSelection().agent === agent) { pageChat = { agent, chat }; applySelection(); return; }
  const hash = globalThis.AgentDash.selectionHash({ agent, chat });
  if (path === "/" && readSelection().agent) { history.replaceState(null, "", hash); applySelection(); }
  else location.hash = hash;
}
function clearSelection() {
  if (routePathOf() !== "/" || !readSelection().agent) return;
  history.replaceState(null, "", "#/");
  applySelection();
}
function toggleSelection(id) { if (selection.agent === id) clearSelection(); else selectAgent(id); }
/** Кто ждёт владельца — для свёрнутой строки ящика без выбора: { id, name, hint }. */
function drawerAttention() {
  if (!state || !fleet) return [];
  const rows = dashRows();
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return attentionItems(rows, fleet.states ?? [], { supervisorRunning: Boolean(fleet.supervisor?.running) })
    .filter((item) => byKey.get(item.key)?.registry)
    .map((item) => ({ id: byKey.get(item.key).id, name: item.name, hint: item.hint }));
}
/** «Журнал» агента реестра: выбрать его, открыть карточку и развернуть ящик на «Что происходит». */
function openAgentWork(id) {
  window.LiverCard?.reopen({ work: true });
  selectAgent(id);
  window.LiverDock?.expand("activity");
}
window.LiverSelection = { get: () => ({ ...selection }), select: selectAgent, clear: clearSelection, attention: drawerAttention };

// --- Возврат на обзор -------------------------------------------------------------
// Уходя с обзора (карточка «Настройки», кнопка настроек строки, меню), окно запоминает, что
// там было: адрес с выбором (#/?agent=<id>&chat=<ключ>), прокрутку списка, открыта ли карточка
// и на какой вкладке, ящик — развёрнут ли, высота и вид. «← Обзор» на странице и «назад»
// браузера или системы возвращают это же: «← Обзор» — шагом назад по истории, если пришли
// прямо с обзора, иначе переходом на запомненный адрес. Поиск и фильтры списка живут в dash
// и страницу переживают сами. Прокрутку окно ведёт само (scrollRestoration = manual): на
// новой странице — с начала, на обзоре по возврату — где была.
try { history.scrollRestoration = "manual"; } catch { /* старый движок: как умеет */ }
let overviewMemory = null;   // { hash, to, scrollY, card, dock } — последний уход с обзора
let lastNav = { from: "", to: "" };
function rememberOverview(fromHash) {
  overviewMemory = { hash: fromHash || "#/", to: location.hash, scrollY: window.scrollY,
    card: window.LiverCard?.snapshot?.() ?? null, dock: window.LiverDock?.snapshot?.() ?? null };
}
/** Вернуть обзор как был, если пришли на запомненный адрес. true — вернули. */
function restoreOverview() {
  const memory = overviewMemory;
  if (!memory || location.hash !== memory.hash) return false;
  overviewMemory = null;
  if (memory.card) window.LiverCard?.restore?.(memory.card);
  if (memory.dock) window.LiverDock?.restore?.(memory.dock);
  window.scrollTo(0, memory.scrollY);
  return true;
}
/** «← Обзор» страницы: туда, откуда пришли, с тем же выбором, карточкой и ящиком. */
function overviewBackLink() {
  const memory = overviewMemory;
  return h("a", { class: "back", "data-act": "back", href: memory?.hash ?? "#/", onclick: (e) => {
    // Пришли прямо с обзора: шаг назад по истории, как кнопка браузера, — без новой записи.
    // Признак — метка записи истории (ставится только свежей записи, см. hashchange): запись,
    // куда вернулись «назад»/«вперёд», её не получает, и шаг назад не уведёт на чужую страницу.
    if (memory && overviewMemory === memory && history.state?.backTo === memory.hash && lastNav.to === location.hash) { e.preventDefault(); history.back(); }
  } }, `← ${t("nav.overview")}`);
}
// Esc: первый закрывает карточку агента (выбор и ящик остаются), второй снимает выбор
// (AgentDash.escapeStep). В ящике Esc нужен консоли агента и полям ввода, в окнах — им самим.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  if (document.querySelector("dialog[open], .row-menu")) return;
  if (e.target instanceof Element && e.target.closest("#term-dock, input, select, textarea")) return;
  const step = globalThis.AgentDash.escapeStep({ cardOpen: Boolean(window.LiverCard?.isOpen()), selected: routePathOf() === "/" && Boolean(readSelection().agent) });
  if (step === "close-card") window.LiverCard.close();
  else if (step === "clear") clearSelection();
});

// --- Маршрутизация ----------------------------------------------------------------
// Раздел рисуется в том же кадре, что и нажатие: из того, что странице уже известно. Свежие данные
// спрашиваются тогда же, и, придя, меняют только то, что изменилось (page-parts.js). Ответа ещё не было —
// на его месте раздел показывает свои пустые части (PageParts.waiting). docs/АРХИТЕКТУРА.md, «Переход между разделами».
let routePath = null;
// Номер последней перерисовки: ответ медленного раздела, на который уже не смотрят, не
// затирает тот, куда человек перешёл.
let renderSeq = 0;
/** Из чего собран показанный раздел: прежнее — собирать незачем. */
let shownFrom = "";

// view() → части раздела; needs — ответы, без которых раздел не показать (нет их — ошибка на весь раздел);
// extra — остальные: без каждого обойдётся его часть; own — выбор человека в самом разделе. Навели на раздел меню —
// needs спрашиваются заранее (warm); early — что из них: подсчёт места обходит диск, его начинает только нажатие.
const SECTIONS = {
  // Стрелками — то, что загружается после этого файла.
  "/": { view: viewDashboard, drawn: updateDashboard },
  "/projects": { view: viewProjects },
  "/new-agent": { view: viewNewAgent },
  "/privacy": { view: viewPrivacy },
  "/disk": { view: viewDisk, needs: ["/api/layout", "/api/disk"], early: [], own: () => diskCounting },
  "/timers": { view: () => viewTimers(), needs: ["/api/timers"], own: () => timerFilter },
  // Линия «сейчас» сдвигается и без новых данных.
  "/schedule": { view: () => viewSchedule(), needs: ["/api/timers/today"], own: () => AgentDash.clockOf(new Date()) },
  "/settings": { view: viewSettings, needs: ["/api/terminals"], extra: SETTINGS_DATA },
};
function sectionOf(path) {
  if (path.startsWith("/agent/")) return agentSection(decodeURIComponent(path.slice(7)));
  return SECTIONS[path] ?? SECTIONS["/"];
}
// Меняется само по себе, а разделы (кроме обзора, он обновляется сам) этого не показывают.
const RESTLESS = new Set(["now", "writtenAt", "memoryMb", "usage", "timersDaemon", "lastActivity"]);
/** Данные раздела одной строкой: одинаковые — показывать нечего нового. */
function settled(data) { return JSON.stringify(data, (key, value) => (RESTLESS.has(key) ? undefined : value)); }
function sectionFrom({ needs = [], extra = [], own = () => null }) {
  return settled([own(), state, fleet, ...[...needs, ...extra].map((path) => known(path) ?? askErrors.get(path)?.message ?? null)]);
}

/** Вид страницы по её пути: обзор — свой, таймеры и расписание — во всю ширину (пять колонок
 *  таблицы и строки запусков не жмутся). */
function setPageClasses(path) {
  document.body.classList.toggle("on-dash", path === "/");
  document.body.classList.toggle("wide-main", path === "/timers" || path === "/schedule");
  document.body.classList.remove("nav-open");
}

/** Собрать раздел из известного. how — как раскладывать (PageParts.place); без него — только изменившееся. */
function drawSection(path, how) {
  try {
    const section = sectionOf(path);
    const from = sectionFrom(section);
    if (how || from !== shownFrom) {
      shownFrom = from;
      setPageClasses(path);
      PageParts.place($view, section.view(), how);
    }
    section.drawn?.();
    liveState.wake();
  } catch (error) { console.error(error); showPageError(path, error); }
}

/**
 * Раздел не показать. Человеку — что случилось и что делать. Сервер ответил ошибкой (status) — его фраза
 * уже на языке панели, она и на виду; не ответил вовсе — «панель не ответила». Текст — под «Подробнее».
 */
function showPageError(path, error) {
  const answered = Boolean(error?.status);
  const retry = h("button", { type: "button", class: "primary", onclick: () => { retry.disabled = true; retry.textContent = t("common.loading"); render(); } }, t("common.retry"));
  shownFrom = "";
  setPageClasses(path);
  $view.replaceChildren(h("div", { class: "callout danger page-error", role: "alert" },
    h("strong", {}, t("common.page_failed")), answered ? String(error.message) : t("common.page_failed_text"),
    h("div", { class: "actions" }, retry),
    techDetails([[t("common.error"), String(error?.message ?? error)]])));
}

/** Раздел из адреса: другой — открыть, тот же — взять свежее и построить заново (после сохранения). */
async function render() {
  const [path, query] = (location.hash.slice(1) || "/").split("?");
  const focus = new URLSearchParams(query || "").get("focus");
  for (const a of document.querySelectorAll(".side a[data-nav]")) a.classList.toggle("active", a.dataset.nav === path || (path.startsWith("/agent/") && a.dataset.nav === "/"));
  const seq = ++renderSeq, moved = routePath !== path;
  const { needs = [], extra = [] } = sectionOf(path);
  /** Показать, если на этот раздел ещё смотрят. */
  const show = (how) => { if (seq === renderSeq) drawSection(path, how); };
  const asked = [...needs.map((need) => newest(need)), ...extra.map((one) => newest(one).catch(() => { /* скажет сама часть: askErrors */ }))];
  if (moved) show({ enter: "all" });
  const failed = (error) => {
    if (seq !== renderSeq) return;
    renderSeq += 1;   // ответы, которые ещё в пути, ошибку не закрасят
    if (moved && needs.every((need) => known(need) !== undefined)) toast(error.status ? error.message : t("common.page_failed_text"), true); // прежнее на виду
    else showPageError(path, error);
  };
  const ready = Promise.all(asked.slice(0, needs.length));
  if (!moved) {
    try { await ready; } catch (error) { failed(error); return; }
    show({ force: true });
  }
  routePath = path;
  applySelection();
  // ?focus=<id> — сразу к нужному разделу (из «Первых шагов»: доступ агента). Иначе новая
  // страница — с начала, а обзор по возврату — как был (restoreOverview).
  const toFocus = () => document.getElementById(focus)?.scrollIntoView({ block: "start" });
  if (focus) toFocus();
  else if (moved && !(path === "/" && restoreOverview())) window.scrollTo(0, 0);
  const at = window.scrollY;
  for (const answer of asked) answer.then(() => show(), () => {});
  // Данные раздвинули страницу — нужное место снова на виду, если человек сам не прокрутил.
  ready.then(() => { if (focus && seq === renderSeq && Math.abs(window.scrollY - at) < 2) toFocus(); }, failed);
}

/**
 * Окно открылось на прежнем месте (shell/src/bridge.js): прокрутку оно возвращает один раз, как только страница
 * выросла до прежней высоты, — поэтому раздел рисуется сразу с ответами. Не пришли за PLACE_WAIT_MS — без них.
 */
const PLACE_WAIT_MS = 2000;
function answersSoon(path) {
  const { needs = [], extra = [] } = sectionOf(path);
  return Promise.race([Promise.allSettled([...needs, ...extra].map((one) => newest(one))), new Promise((done) => setTimeout(done, PLACE_WAIT_MS))]);
}

/** Навели на раздел меню: его ответы — заранее, если их нет или им больше WARM_MS. */
const WARM_MS = 5000;
const warmedAt = new Map();
function warm({ target }) {
  const path = target.closest?.("a[data-nav]")?.dataset.nav;
  const { needs, early = needs } = SECTIONS[path] ?? {};
  if (!early?.length || stopped || path === routePath || Date.now() - (warmedAt.get(path) ?? -Infinity) < WARM_MS) return;
  warmedAt.set(path, Date.now());
  for (const need of early) newest(need).catch(() => { /* скажет сам раздел */ });
}
for (const event of ["pointerover", "focusin"]) document.getElementById("side").addEventListener(event, warm);

// Свернуть меню до значков: выбор человека, запоминается в этом окне.
const SIDE_MINI_KEY = "liver.side.mini";
function applySideMini(mini) {
  document.body.classList.toggle("side-mini", mini);
  const button = document.getElementById("side-collapse");
  const key = mini ? "nav.expand" : "nav.collapse";
  button.setAttribute("aria-expanded", mini ? "false" : "true");
  // Ключи — в разметке: перевод при загрузке словаря подставит нужный, а не исходный.
  button.dataset.i18nTitle = key;
  button.dataset.i18nAriaLabel = key;
  button.querySelector("span").dataset.i18n = key;
  button.setAttribute("title", t(key));
  button.setAttribute("aria-label", t(key));
  translateStatic(button);
}
try { applySideMini(localStorage.getItem(SIDE_MINI_KEY) === "1"); } catch { applySideMini(false); }
document.getElementById("side-collapse").addEventListener("click", () => {
  const mini = !document.body.classList.contains("side-mini");
  try { localStorage.setItem(SIDE_MINI_KEY, mini ? "1" : "0"); } catch { /* без памяти — только на этот раз */ }
  applySideMini(mini);
});

// Меню в окне до 720 px: боковая панель выезжает по кнопке и прячется по выбору раздела или щелчку мимо.
document.getElementById("nav-toggle").addEventListener("click", (e) => {
  e.stopPropagation();
  const open = document.body.classList.toggle("nav-open");
  e.currentTarget.setAttribute("aria-expanded", open ? "true" : "false");
});
document.addEventListener("click", (e) => {
  if (document.body.classList.contains("nav-open") && !document.getElementById("side").contains(e.target)) document.body.classList.remove("nav-open");
});

window.addEventListener("hashchange", async (e) => {
  if (stopped) return;
  const fromHash = (() => { try { return new URL(e.oldURL).hash; } catch { return ""; } })();
  lastNav = { from: fromHash, to: location.hash };
  // Свежая запись истории (переход, а не «назад»/«вперёд»): пометить, откуда на неё пришли.
  if (history.state == null) { try { history.replaceState({ backTo: fromHash }, ""); } catch { /* без метки: «← Обзор» пойдёт по ссылке */ } }
  // Уход с обзора: запомнить, что там было открыто, пока страница ещё не перерисована.
  if (routePath === "/" && routePathOf() !== "/") rememberOverview(fromHash);
  // На обзоре сменился только выбор агента — страница не перерисовывается: поиск и прокрутка остаются.
  if (routePathOf() === "/" && routePath === "/") { applySelection(); return; }
  const moved = routePath !== routePathOf(), to = renderSeq + 1;
  // Общие снимки — тоже свежие: раздел рисуется, не дожидаясь их; в том же разделе (сменились параметры) и до первых данных — после них.
  const fresh = Promise.all([refresh(), refreshFleet()]).catch(() => { /* нет связи — то же скажет живое состояние */ });
  if (!moved || !state || !fleet) { await fresh; render(); return; }
  render();
  await fresh;
  if (to === renderSeq) drawSection(routePath);
});

/** Сколько страница ждёт до новой попытки, если первые данные не пришли. */
const START_RETRY_MS = 3000;
/**
 * Первые данные не пришли: человеку — что случилось и что делать, текст ошибки — под «Подробнее».
 * Словаря ещё нет — фраза на всех языках, вписанная сервером в страницу (server-static.mjs). Повтор с
 * тем же текстом узла не меняет: иначе программа чтения с экрана объявляла бы его каждые 3 с.
 */
function showStartError(error) {
  const alert = h("div", { role: "alert" }, i18n
    ? [h("strong", {}, t("common.page_failed")), error?.status ? String(error.message) : t("common.start_failed")]
    : document.getElementById("start-failed").content.cloneNode(true));
  if ($view.querySelector(".start-error [role=alert]")?.textContent === alert.textContent) return;
  $view.replaceChildren(h("div", { class: "callout danger page-error start-error" }, alert,
    i18n ? techDetails([[t("common.error"), String(error?.message ?? error)]]) : null));
}

/**
 * Первые данные страницы: словарь, язык, состояние. Не пришли (сервер перезапускается, связь
 * оборвалась) — ошибка на виду и новая попытка, пока не придут: опросы заводятся только после них,
 * и без повтора страница не узнала бы ни что сервер вернулся, ни что он требует войти заново (401).
 */
async function firstData() {
  for (;;) {
    try {
      await loadI18n();
      // Язык ещё не выбран — сначала он, до любого другого интерфейса.
      if (!i18n.language) await chooseLanguage({ first: true });
      await Promise.all([refresh(), refreshFleet()]);
      return;
    } catch (error) {
      showStartError(error);
      await new Promise((again) => LiverPolls.later(START_RETRY_MS, again));
    }
  }
}

/** sessionStorage: из-за page-load.js страница уже перечитана. */
const REREAD_KEY = "liver_page_load_lost";
/**
 * Потерян сам page-load.js — он за собой не присмотрит, а без него нет и входа заново. Файл снова отдают —
 * страница перечитывается, один раз; не помогло или его нет — об этом говорит #page-lost.
 */
async function rereadWithoutPageLoad() {
  if (!sessionStorage.getItem(REREAD_KEY)) {
    showStartError(new Error("page-load.js"));
    for (;;) {
      const { status = 0 } = await fetch("page-load.js", { credentials: "same-origin" }).catch(() => ({})); // сервера ещё нет
      if (status === 200) { sessionStorage.setItem(REREAD_KEY, "1"); location.reload(); return; }
      // Сессии нет: программа войдёт заново, браузеру сервер на любой адрес ответит страницей входа.
      if (status === 401) { location.assign("/liver-relogin"); return; }
      if (status === 404) break;
      await new Promise((again) => setTimeout(again, START_RETRY_MS));
    }
  }
  $view.replaceChildren();
  document.getElementById("page-lost").hidden = false;
}

(async () => {
  try {
    if (typeof relogin !== "function") { await rereadWithoutPageLoad(); return; }
    sessionStorage.removeItem(REREAD_KEY);
    // Без учёта незаконченного панель не работает, и держать её нечему: программа войдёт заново.
    if (!window.LiverUnfinished) { showStartError(new Error("unfinished.js")); return; }
    // Без токена страницы (окно перезагрузили, вкладку открыли руками) программа входит
    // заново сама; браузер уходит на страницу «нужен вход» сервера.
    if (!csrf) { relogin(); return; }
    await firstData();
    if (window.LiverPlace) await answersSoon(routePathOf());
    render();
    document.documentElement.dataset.liver = "panel";   // панель открылась (shell/src/bridge.js)
    refreshAccounts().catch(() => {});
    refreshUpdate();
    askTray().catch(() => { /* не ответил — скажет следующее открытие */ });
    document.getElementById("stop-btn").addEventListener("click", openStopDialog);
    // Опросы — только в видимом окне (polls.js): скрытое окно не спрашивает ничего, вернулось —
    // сразу то, чей срок прошёл. Новую версию сервер ищет сам не чаще раза в 6 часов; страница
    // спрашивает его раз в час.
    LiverPolls.every(3600_000, refreshUpdate);
    liveState.wake();
    // Реестр и расход подписки меняются реже — их раз в 30 секунд.
    LiverPolls.every(30000, async () => {
      if (stopped) return;
      try {
        await refresh();
        refreshAccounts().catch(() => {});
        const path = location.hash.slice(1) || "/";
        if (path === "/") updateDashboard();
        // Линия «сейчас» и прошедшие запуски сдвигаются со временем.
        else if (path === "/schedule" && !document.querySelector("dialog[open]")) { await newest("/api/timers/today"); drawSection(routePath); }
      } catch { /* сессия истекла — подскажет следующее действие */ }
    });
  } catch (error) {
    $view.replaceChildren(h("div", { class: "callout danger" }, error.message));
  }
})();
