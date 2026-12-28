// Веб-панель агентов. Без сборки и без зависимостей.
// Разметка строится через h(), а не innerHTML: в данных — имена, роли и id,
// которые вписывает человек, и вставка их как HTML открыла бы XSS.
"use strict";

// Токен сессии страницы. Приходит один раз во фрагменте адреса после входа
// (#k=…) и живёт в sessionStorage: тот разделён по портам, а cookie — нет, и
// без токена украденная cookie ничего не даёт (см. шапку web-panel/server.mjs).
const CSRF_KEY = "ac_csrf";
const handoff = /^#k=([A-Za-z0-9_-]+)$/.exec(location.hash);
if (handoff) {
  sessionStorage.setItem(CSRF_KEY, handoff[1]);
  history.replaceState(null, "", "/#/");
}
let csrf = sessionStorage.getItem(CSRF_KEY) || "";
let state = null;
// Название с версией для заголовка окна: сервер вписал его в <title> страницы (server.mjs).
let appName = document.title || "Liver";

// Страница открыта в программе Liver (desktop/main.mjs), а не в браузере. Переходы на
// /liver-relogin и /liver-quit перехватывает программа: войти заново по свежей ссылке и
// закрыться. В браузере этих адресов нет.
const IN_LIVER_APP = /\bElectron\//.test(navigator.userAgent);
/**
 * Сервер не знает сессию (перезапуск, срок): в программе — войти заново, сразу; во вкладке
 * браузера — страница сервера «нужен вход» (/signin) на языке панели: как открыть Liver заново.
 */
function relogin() {
  if (IN_LIVER_APP) location.assign("/liver-relogin");
  else location.assign("/signin");
}

// Переводы (docs/ПЕРЕВОДЫ.md): весь видимый текст страницы — t("ключ", {подстановки}),
// фразы лежат в locales/<язык>/*.json. Словарь приходит с сервера при запуске;
// фраза прямо в коде не пройдёт tests/test-i18n.mjs.
let t = (key) => key;
let i18n = null;   // {language, lang, languages}
// Словарь загружен: консоли (terminals.js) ждут его, прежде чем рисовать подписи.
let i18nLoaded = () => {};
const i18nReady = new Promise((resolve) => { i18nLoaded = resolve; });

async function loadI18n(lang) {
  const d = await api("GET", lang ? `/api/i18n/${lang}` : "/api/i18n");
  t = globalThis.I18n.create(d.messages, d.lang, d.fallback);
  globalThis.AgentDash.setTranslator(t);
  i18n ={ language: d.language, lang: d.lang, languages: d.languages };
  document.documentElement.lang = d.lang;
  translateStatic();
  i18nLoaded();
  return d;
}

/** Текст разметки index.html: data-i18n — содержимое, data-i18n-<атрибут> — атрибут. */
function translateStatic(scope = document) {
  for (const el of scope.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
  for (const attr of ["title", "aria-label", "placeholder"]) {
    for (const el of scope.querySelectorAll(`[data-i18n-${attr}]`)) el.setAttribute(attr, t(el.getAttribute(`data-i18n-${attr}`)));
  }
}

/** Окно выбора языка: при первом запуске — обязательно, из шапки — с отменой. */
async function chooseLanguage({ first = false } = {}) {
  // Первый раз окно говорит по-английски — международный язык (решение владельца 28.11.2026).
  const initial = first ? "en" : i18n.lang;
  const picked = await globalThis.LiverWelcome.show({
    languages: i18n.languages, initial, cancelable: !first,
    dictionary: (lang) => api("GET", `/api/i18n/${lang}`),
    choose: (lang) => api("PUT", "/api/language", { language: lang }),
  });
  if (picked) await loadI18n();
  return picked;
}

const $view = document.getElementById("view");

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "value") el.value = value;
    // Через CSSOM, а не атрибутом: CSP панели запрещает встроенные стили в разметке.
    else if (key === "style") el.style.cssText = value;
    else if (key === "checked" || key === "selected") el[key] = Boolean(value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function toast(text, error = false) {
  const el = document.getElementById("toast");
  el.textContent = text;
  el.className = error ? "toast error" : "toast";
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, error ? 6000 : 2500);
}

async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) relogin();
  if (!response.ok) {
    const error = new Error(data.error || t("common.error_status", { status: response.status }));
    error.needs = data.needs;
    error.status = response.status;
    throw error;
  }
  return data;
}

// Изменение доступа требует кода из приложения-аутентификатора: сервер отвечает
// needs: "code", страница спрашивает код и входит в режим изменения доступа на
// 5 минут (POST /api/elevate), потом повторяет действие. Код проверяет сервер.
async function withCode(action, promptKey = "guard.code_prompt") {
  try { return await action(); }
  catch (error) {
    if (error.needs !== "code") throw error;
    const code = await askCode(t(promptKey));
    if (!code) throw new Error(t("guard.code_missing"));
    await api("POST", "/api/elevate", { code: code.trim() });
    return action();
  }
}

// Код спрашивает своё окно, а не window.prompt: программа Liver (Electron) prompt не
// поддерживает — он молча возвращал пустоту, и ни одно действие под кодом в программе не
// выполнялось (найдено 04.12.2026). null — отказались.
function askCode(text) {
  return new Promise((resolve) => {
    const dialog = h("dialog", { class: "log-dialog code-dialog" });
    const input = h("input", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", maxlength: "10", spellcheck: "false", "aria-label": t("guard.code_label") });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(value);
    };
    dialog.append(h("form", { onsubmit: (e) => { e.preventDefault(); finish(input.value.replace(/\s+/g, "") || null); } },
      h("h2", {}, t("guard.code_title")),
      h("p", { class: "muted" }, text),
      input,
      h("div", { class: "update-actions" },
        h("button", { type: "button", onclick: () => finish(null) }, t("stop.cancel")),
        h("button", { type: "submit", class: "primary" }, t("guard.code_ok")))));
    dialog.addEventListener("close", () => finish(null));   // Esc
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
  });
}

/** Лицензии панели и программ в её установке — окно с текстами (Настройки → «Обновления»). */
async function openNotices() {
  let notices = [];
  try { ({ notices } = await api("GET", "/api/notices")); } catch (error) { toast(error.message, true); return; }
  const dialog = h("dialog", { class: "log-dialog notices-dialog" });
  const close = () => { if (dialog.open) dialog.close(); dialog.remove(); };
  dialog.append(h("h2", {}, t("settings.notices_title")),
    h("p", { class: "muted" }, t("settings.notices_text")),
    ...notices.map((n) => h("details", {}, h("summary", {}, n.name), h("pre", {}, n.text))),
    h("div", { class: "update-actions" }, h("button", { type: "button", class: "primary", onclick: close }, t("settings.notices_close"))));
  dialog.addEventListener("close", close);
  document.body.append(dialog);
  dialog.showModal();
}

async function refresh() {
  state = await api("GET", "/api/state");
  globalThis.AgentDash.setEngines(state.engineCaps);
  // Название платформы — Liver; свой заголовок панели (panelTitle) — подписью рядом,
  // если владелец его задал. Прежний заголовок по умолчанию «Агенты» подписью не считается.
  // Сравнение регулярным выражением: «Агенты» здесь — значение из данных, а не фраза интерфейса.
  const custom = state.panelTitle && !/^(Агенты|Liver)$/.test(state.panelTitle) ? state.panelTitle : "";
  const sub = document.getElementById("panel-title");
  sub.textContent = custom; sub.hidden = !custom;
  // В заголовке окна — и версия, как у других программ: «Liver 1.3001». Первый заголовок
  // ставит сервер в index.html; здесь он сохраняется и при своём заголовке панели.
  if (state.version) appName = `Liver ${state.version}`;
  document.title = custom ? `${custom} · ${appName}` : appName;
  renderUsage();
  return state;
}

/** Возможности движка из таблицы сервера (console-core/engines.json); неизвестный — null. */
function engineCaps(engine) {
  return state?.engineCaps?.[engine] ?? null;
}
/** Модели движка: из кэша Codex (modelSource "cache") или из каталога панели. */
function modelsFor(engine) {
  const source = engineCaps(engine)?.modelSource;
  // «installed» — модель, что стоит на сервере моделей этой машины (одна на машину).
  if (source === "installed") return state.localModels?.models ?? [];
  // «api» — облачная модель по ключу (DeepSeek): каталог панели console-core/deepseek.json.
  if (source === "api") return state.deepseek?.models ?? [];
  return source === "cache" ? state.codex.models : state.models;
}

function modelLabel(id, engine = "claude") {
  return modelsFor(engine).find((m) => m.id === id)?.label ?? id;
}

/**
 * Модель агента словами человека: «Claude Opus 5.5», «ChatGPT · GPT-6.2», у модели этой машины —
 * «Qwen3.5 9B · на этом компьютере». Сырой id модели — в подсказке (engineModelTitle).
 */
function engineModelText(engine, model) {
  const caps = engineCaps(engine);
  const label = model ? modelLabel(model, engine) : "";
  if (caps?.modelServer) return label ? `${label} · ${t(caps.modelSource === "api" ? "deepseek.here" : "local.here")}` : kindLabel(engine);
  if (caps?.modelSource === "cache") return label ? `ChatGPT · ${label}` : "ChatGPT";
  return `${kindLabel(engine)} ${label}`.trim();
}
const engineModelTitle = (engine, model) => [kindLabel(engine), model].filter(Boolean).join(" · ");


// Подписи — функциями: словарь приходит позже, чем загружается модуль.
const sandboxLabels = () => ({
  "workspace-write": t("codex.sandbox.workspace_write"),
  "read-only": t("codex.sandbox.read_only"),
  "danger-full-access": t("codex.sandbox.full_access"),
});
const approvalLabels = () => ({ never: t("codex.approval.never"), "on-request": t("codex.approval.on_request"), untrusted: t("codex.approval.untrusted") });
// Глубина рассуждений словами («Тщательно»), сырое значение («high») — в подсказке варианта.
const effortLabels = () => ({
  minimal: t("codex.effort_level.minimal"), low: t("codex.effort_level.low"), medium: t("codex.effort_level.medium"), high: t("codex.effort_level.high"),
  xhigh: t("codex.effort_level.xhigh"), max: t("codex.effort_level.max"), ultra: t("codex.effort_level.ultra"),
});

/** Язык для дат и чисел на странице — язык интерфейса. */
function uiLocale() { return i18n?.lang ?? "ru"; }

const { onboardingSteps, attentionItems, shortWhen, timerChips, scheduleByHour, scheduleSummary, RUN_NOTES } = globalThis.AgentDash;

// --- Значки -----------------------------------------------------------------------
// Рисуются через DOM (createElementNS), а не строкой разметки: CSP панели и правило
// «никакого innerHTML» действуют и здесь.
const ICONS = {
  stop: [["rect", { x: 4, y: 4, width: 8, height: 8, rx: 1.2 }]],
  start: [["path", { d: "M5.5 3.8v8.4L12 8z", "stroke-linejoin": "round" }]],
  restart: [["path", { d: "M12.6 9.6A4.8 4.8 0 1 1 11.4 4.4" }], ["path", { d: "M12 2.6v2.6H9.4", "stroke-linejoin": "round" }]],
  log: [["path", { d: "M3 4.5h10M3 8h10M3 11.5h6" }]],
  settings: [["path", { d: "M2.5 5h6M11.5 5h2M2.5 11h2M7.5 11h6" }], ["circle", { cx: 10, cy: 5, r: 1.5 }], ["circle", { cx: 6, cy: 11, r: 1.5 }]],
  chevron: [["path", { d: "M4.5 6.2 8 9.8l3.5-3.6", "stroke-linejoin": "round" }]],
  more: [["circle", { cx: 3.5, cy: 8, r: 0.6 }], ["circle", { cx: 8, cy: 8, r: 0.6 }], ["circle", { cx: 12.5, cy: 8, r: 0.6 }]],
  check: [["path", { d: "M3.2 8.4 6.3 11.4 12.8 4.8", "stroke-linejoin": "round" }]],
  moon: [["path", { d: "M12.8 9.6A5.2 5.2 0 1 1 6.4 3.2a4.2 4.2 0 0 0 6.4 6.4z", "stroke-linejoin": "round" }]],
  search: [["circle", { cx: 7, cy: 7, r: 4.3 }], ["path", { d: "m10.3 10.3 3.2 3.2" }]],
  menu: [["path", { d: "M2.5 4.5h11M2.5 8h11M2.5 11.5h11" }]],
  terminal: [["rect", { x: 2, y: 3, width: 12, height: 10, rx: 1.5 }], ["path", { d: "m4.8 6.4 1.8 1.6-1.8 1.6M8.4 10h2.8", "stroke-linejoin": "round" }]],
  lock: [["rect", { x: 3.5, y: 7, width: 9, height: 6.5, rx: 1.5 }], ["path", { d: "M5.5 7V5a2.5 2.5 0 0 1 5 0v2" }]],
  close: [["path", { d: "M4 4l8 8M12 4l-8 8" }]],
  wide: [["path", { d: "M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9.2 6.8M2.5 13.5l4.3-4.3", "stroke-linejoin": "round" }]],
  back: [["path", { d: "M9.8 3.5 5.3 8l4.5 4.5", "stroke-linejoin": "round" }]],
  plus: [["path", { d: "M8 3.5v9M3.5 8h9" }]],
  folder: [["path", { d: "M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z", "stroke-linejoin": "round" }]],
};

function icon(name, size = 16) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": 1.5, "stroke-linecap": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
  for (const [tag, attrs] of ICONS[name] ?? []) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  }
  return svg;
}

// --- Шапка: супервизор и расход подписки --------------------------------------------
function pad2(n) { return String(n).padStart(2, "0"); }

function meter(label, window) {
  if (!window) return null;
  if (window.expired) return h("span", { class: "meter" }, h("span", { class: "dim" }, label), t("usage.window_reset"));
  const value = Math.round(window.used_percentage);
  return h("span", { class: "meter", title: `${label}: ${value}%` }, h("span", { class: "dim" }, label),
    h("span", { class: `bar${value >= 70 ? " hot" : ""}` }, h("i", { style: `width:${Math.min(100, value)}%` })),
    h("b", { class: "mono" }, `${value}%`),
    window.resets_at ? h("span", { class: "dim until" }, t("usage.until", { when: shortWhen(new Date(window.resets_at * 1000).toISOString()) })) : null);
}

/**
 * Шапка: по провайдеру — лимит, если аккаунт подключён, и кнопка «Подключить», если
 * нет (запрос владельца 23.11.2026). Пока статус аккаунтов не пришёл — только лимит
 * Claude из состояния, как раньше.
 */
function renderUsage() {
  const el = document.getElementById("usage");
  el.replaceChildren(...usageBoxes());
  el.hidden = el.childElementCount === 0;
}

/** По аккаунту — блок шапки; те же блоки — в «Настройках»: там они целиком при любой ширине окна
 *  (в шапке не влезшее обрезается, а в узком окне расхода в ней нет). */
function usageBoxes() {
  const boxes = [];
  const providers = [
    ["claude", "Claude", accounts?.claude ?? (state?.usage ? { connected: true, usage: state.usage } : null)],
    ["codex", "ChatGPT", accounts?.codex ?? null],
  ];
  for (const [kind, title, acc] of providers) {
    if (!acc || (kind === "codex" && acc.available === false)) continue;
    const box = h("span", { class: "acct" }, h("span", { class: "lbl" }, title));
    if (!acc.connected) {
      box.append(h("button", { type: "button", class: "small primary connect", disabled: acc.loginPending, onclick: () => connectAccount(kind, () => { if ((location.hash.slice(1) || "/").startsWith("/new-agent")) render(); }) },
        acc.loginPending ? t("account.waiting_login") : t("account.connect")));
    } else if (acc.usage && (acc.usage.five_hour || acc.usage.seven_day)) {
      box.append(...[meter(t("usage.five_hours"), acc.usage.five_hour), meter(t("usage.week"), acc.usage.seven_day),
        acc.usage.stale ? h("span", { class: "dim", title: t("usage.stale_title") }, t("usage.snapshot_ago", { count: acc.usage.age_minutes })) : null].filter(Boolean));
    } else {
      const plan = acc.plan ? planName(acc.plan) : "";
      box.append(h("span", { class: "dim", title: t("usage.no_limit_yet") }, plan ? t("account.header_plan", { plan }) : t("account.connected")));
    }
    boxes.push(box);
  }
  return boxes;
}

/**
 * Служба в шапке — только когда с ней что-то не так: не работает или запускается. Когда
 * всё в порядке, строка «служба работает, с 21:55, сон включён» человеку ничего не даёт
 * (владелец, 04.12.2026); подробности — в «Настройках».
 */
function renderSupervisorInfo() {
  const el = document.getElementById("sup");
  const sup = fleet?.supervisor;
  if (!sup || sup.running) { el.replaceChildren(); el.hidden = true; return; }
  el.hidden = false;
  el.replaceChildren(h("span", { class: "lbl" }, t("sup.label")),
    sup.starting ? h("span", { class: "dim" }, t("sup.going_up")) : sup.moving ? h("span", { class: "dim" }, t("sup.moving")) : h("span", { class: "bad" }, t("sup.down")));
}

function navigate(path) { location.hash = `#${path}`; }

// --- Состояние флота ----------------------------------------------------------
//
// Что делает агент, решает супервизор (panel/launch-all.ps1), а не страница:
// здесь только показ его снимка (GET /api/status) и отправка команд пульта
// (POST /api/actions). Подписи, тона, список действий и то, какие состояния
// требуют человека, приходят оттуда же — из console-core/agent-states.json и
// panel-actions.json.
let fleet = null;

// Подписка словами человека: у движка Codex — «ChatGPT» (слово «Codex» — только в «Подробнее»).
const kindLabel = (kind) => ({ claude: "Claude", codex: "ChatGPT", secretary: t("kind.secretary") })[kind]
  ?? (engineCaps(kind)?.modelSource === "installed" ? t("engine.local") : engineCaps(kind)?.label ?? kind);

// Где на странице живёт каждое действие пульта. Набор ключей держит тест
// tests/test-agent-status.mjs РАВЕНСТВОМ с console-core/panel-actions.json:
// новое действие без места здесь краснит тест, а не теряется молча.
const ACTION_PLACEMENT = {
  start: "row", stop: "row", restart: "row", wake: "agent-page", model: "agent-page", timers: "agent-page",
  // Сон — в «Настройках»: выключенный сон держит всех агентов в памяти, кнопке не место на виду.
  // «Проверить» кнопки нет: страница опрашивает состояние сама каждые 4 секунды.
  "stop-all": "stop-dialog", sleep: "settings", refresh: "none", quit: "stop-dialog",
  // Действия одного чата агента в режиме «сессия на чат»: строка чата в обзоре и раздел «Чаты».
  "chat-stop": "chat", "chat-restart": "chat", "chat-reset-context": "chat", "chat-resume-loop": "chat",
};

function actionLabel(id) { return fleet?.actions.find((a) => a.id === id)?.label ?? id; }
function stateOf(code) { return fleet?.states.find((s) => s.code === code) ?? null; }

async function refreshFleet() {
  fleet = await api("GET", "/api/status");
  renderSupervisorInfo();
  return fleet;
}

function fleetAgent(key) { return fleet?.agents.find((a) => a.key === key) ?? null; }
const ALIVE_STATES = new Set(["working", "idle", "online", "no-channel", "trust-prompt", "duplicate", "api-stall", "need-login", "limit"]);
function isAlive(entry) { return Boolean(entry && (entry.pid || ALIVE_STATES.has(entry.state))); }

function clock(iso) {
  const d = new Date(iso);
  const today = new Date();
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.toDateString() === today.toDateString()) return time;
  const yesterday = new Date(today.getTime() - 86_400_000);
  return d.toDateString() === yesterday.toDateString() ? t("time.yesterday_at", { time }) : `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)} ${time}`;
}
function ago(iso) { return AgentDash.agoText(iso, Date.now()); }

// Подписи «N мин назад», которым не нужна перерисовка страницы, тикают на месте: раз в 30 с,
// только в открытой вкладке, без запроса к серверу (AgentDash.createLiveClock).
const liveClock = AgentDash.createLiveClock({ visible: () => document.visibilityState === "visible" });
document.addEventListener("visibilitychange", () => liveClock.tick());
/** Узел el с текстом render(now), который обновляется сам. Ушёл со страницы — забыт. */
function liveText(el, render) {
  let away = 0;
  liveClock.add((at) => {
    // До вставки узел не на странице: даём ему два тика, потом забываем.
    if (el.isConnected) away = 0;
    else if (++away > 2) return false;
    el.textContent = render(at);
    return true;
  });
  return el;
}

/**
 * Состояние словом. Цветных точек нет: работа — жирным, простой — серым, сон —
 * курсивом, а то, что требует человека (fix в каталоге), — плашкой единственного
 * акцентного цвета. Подпись ровно та, что в консоли.
 */
function statusBadge(entry, { stale = false } = {}) {
  if (!entry) return h("span", { class: "status st-unknown", title: t("status.no_data_title") }, t("status.no_data"));
  const state = stateOf(entry.state);
  const tone = stale ? "unknown" : state?.tone ?? "unknown";
  const needsHuman = !stale && Boolean(state?.fix);
  return h("span", { class: `status st-${tone}${needsHuman ? " tag" : ""}`, title: stale ? t("status.stale_title") : state?.hint ?? "" }, entry.label);
}

function sinceText(entry) {
  if (!entry?.since) return "";
  return entry.sinceApprox ? t("common.since_approx", { time: clock(entry.since) }) : t("common.since", { time: clock(entry.since) });
}

// Команды не блокируют друг друга: супервизор исполняет их по очереди сам.
// Блокируется только нажатая кнопка — от двойного клика.
async function runAction(action, target, value, button) {
  if (button) button.disabled = true;
  try {
    let result = await api("POST", "/api/actions", { action, target, value });
    if (!result.done) {
      toast(t("action.accepted", { action: actionLabel(action) }));
      // Остановка Codex ждёт сохранения истории до 25 секунд — ждём ответ дольше.
      for (let i = 0; i < 40 && !result.done; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        result = await api("GET", `/api/actions/${result.id}`);
      }
    }
    if (result.done) toast(result.message || actionLabel(action), !result.ok);
    else toast(t("action.timeout", { action: actionLabel(action) }), true);
  } catch (error) {
    toast(error.message, true);
  } finally {
    if (button) button.disabled = false;
    await refreshFleet().catch(() => {});
    rerenderLive();
  }
}

function actionButton(id, target, { value, primary = false, danger = false, ghost = false, confirmText, label } = {}) {
  return h("button", {
    class: `small${primary ? " primary" : ""}${danger ? " danger" : ""}${ghost ? " ghost" : ""}`, "data-action": id, type: "button",
    onclick: (e) => {
      e.stopPropagation();
      if (confirmText && !confirm(confirmText)) return;
      runAction(id, target, value, e.currentTarget);
    },
  }, label ?? actionLabel(id));
}

/** Кнопка-значок действия агента в строке обзора: подпись — в подсказке и для чтеца экрана. */
function actionIcon(id, target, name = id) {
  return h("button", {
    class: "ib", type: "button", "data-action": id, title: actionLabel(id), "aria-label": actionLabel(id),
    onclick: (e) => { e.stopPropagation(); runAction(id, target, undefined, e.currentTarget); },
  }, icon(name));
}

/** Состояния, в которых агент спит и поднимется на сообщение: запуск зовётся «Разбудить». */
const SLEEP_STATES = new Set(["sleeping", "sleep-probe-failed"]);

/**
 * Кнопки агента (страница агента и карточка обзора) по состоянию: живой — «Остановить» и
 * «Перезапустить»; спящий — «Разбудить» (тот же запуск); остановленный — «Запустить». Остановить
 * спящего служба не умеет (процесса нет), поэтому у него этой кнопки нет.
 */
function cardActions(entry, disabled) {
  if (!fleet?.supervisor.running || !entry) return [];
  if (isAlive(entry)) return [actionButton("stop", entry.key), actionButton("restart", entry.key)];
  // «запускается» — окно уже открыто: второй «Запустить» поднял бы дубль.
  if (disabled || entry.state === "need-token" || entry.state === "starting") return [];
  return [actionButton("start", entry.key, { primary: true, label: SLEEP_STATES.has(entry.state) ? t("agent.live.wake_up") : undefined })];
}

/** Можно ли предложить «Запустить»: «запускается» уже открыло окно, у выключенного и без токена запускать нечего. */
function canStart(entry, disabled) {
  return Boolean(entry) && !disabled && entry.state !== "need-token" && entry.state !== "starting";
}

// --- Обзор: плотная таблица -----------------------------------------------------------
// Строка агента — фиксированной высоты, длинное обрезается (полный текст — в
// подсказке): на экране ноутбука помещается два десятка агентов, сотня — несколько
// прокруток. Группы — проекты, сворачиваются; выбор помнится в браузере.
const OUTSIDE = "__outside__";
const COLLAPSED_KEY = "ac_collapsed";
const AWAKE_KEY = "liver.dash.awake";
const dash = {
  q: "", project: "", filter: "",
  awakeOnly: (() => { try { return localStorage.getItem(AWAKE_KEY) === "1"; } catch { return false; } })(),
  collapsed: new Set((() => { try { return JSON.parse(localStorage.getItem(COLLAPSED_KEY) || "[]"); } catch { return []; } })()),
  attentionOpen: false,
};
function saveCollapsed() { try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...dash.collapsed])); } catch { /* приватный режим */ } }

/** Все агенты обзора одной формой: реестр + те, кого видит только супервизор (секретари, Codex старой схемы). */
function dashRows() {
  const rows = [];
  const projectName = new Map(state.projects.map((p) => [p.id, p.name]));
  const registryKeys = new Set(state.agents.map((a) => a.key));
  for (const agent of state.agents) {
    rows.push({
      key: agent.key, id: agent.id, name: agent.purpose, role: agent.role, project: agent.project, projectName: projectName.get(agent.project) ?? agent.project,
      entry: fleetAgent(agent.key), registry: agent, kind: agent.engine, model: modelLabel(agent.model, agent.engine), modelId: agent.model, disabled: !agent.enabled, timerAgent: agent.id,
    });
  }
  for (const a of fleet?.agents ?? []) {
    if (registryKeys.has(a.key)) continue;
    const name = a.key.split(":").slice(1).join(":");
    // Секретарь и Codex старой схемы — в группе своего проекта, если супервизор его
    // определил (поле project в настройках или рабочая папка внутри проекта).
    const own = a.project && projectName.has(a.project) ? a.project : OUTSIDE;
    rows.push({
      key: a.key, id: name, name: a.name || name, role: a.role, project: own, projectName: own === OUTSIDE ? t("dash.no_project") : projectName.get(own),
      entry: a, registry: null, kind: a.kind, model: a.model, disabled: a.disabled, timerAgent: name,
    });
  }
  return rows;
}

function dashGroups(rows) {
  const order = [...state.projects.map((p) => ({ id: p.id, name: p.name, workDir: p.workDir, isolation: p.isolation }))];
  for (const row of rows) if (row.project !== OUTSIDE && !order.some((g) => g.id === row.project)) order.push({ id: row.project, name: row.projectName });
  if (rows.some((r) => r.project === OUTSIDE)) order.push({ id: OUTSIDE, name: t("dash.no_project"), note: t("dash.no_project_note") });
  return order.map((g) => ({ ...g, rows: rows.filter((r) => r.project === g.id) }));
}

function rowMatches(row, attentionKeys) {
  if (dash.project && row.project !== dash.project) return false;
  if (dash.awakeOnly && !AgentDash.isAwake(row.entry)) return false;
  if (dash.filter === "attention" && !attentionKeys.has(row.key)) return false;
  if (dash.filter && dash.filter !== "attention" && row.entry?.state !== dash.filter) return false;
  const q = dash.q.trim().toLowerCase();
  if (!q) return true;
  const timers = (state.timers ?? []).filter((t) => t.agent === row.timerAgent).map((t) => t.title);
  return [row.name, row.id, row.role, row.model, ...timers].some((v) => String(v ?? "").toLowerCase().includes(q));
}

/** Кнопка «что сделать» у агента, требующего человека: действие пульта или его страница. */
function fixButton(item, row) {
  const fix = item.fix;
  if (fix.action) {
    if (!fleet?.supervisor.running) return null;
    return h("button", { class: "fix", type: "button", "data-action": fix.action, title: item.hint,
      onclick: (e) => { e.stopPropagation(); runAction(fix.action, item.key, undefined, e.currentTarget); } }, actionLabel(fix.action));
  }
  const open = row?.registry ? () => navigate(`/agent/${row.id}${fix.focus ? `?focus=${fix.focus}` : ""}`) : () => openLog(item.key, item.name);
  return h("button", { class: "fix", type: "button", title: item.hint, onclick: (e) => { e.stopPropagation(); open(); } }, fix.label);
}

function timerCell(row) {
  const chips = timerChips(state.timers, row.timerAgent);
  if (!chips.length) return h("div", { class: "tms" }, h("span", { class: "none" }, "—"));
  const shown = chips.slice(0, 2);
  const title = chips.map((c) => `${c.when} ${c.title} — ${c.scheduleText}${c.paused ? ` (${t("timer.paused")})` : ""}${c.failed ? ` (${t("timer.last_failed")})` : ""}`).join("\n");
  return h("div", { class: "tms", title },
    shown.map((c) => h("span", { class: `tm${c.paused ? " p" : ""}${c.failed ? " f" : ""}` },
      h("span", { class: "t" }, c.when), h("span", { class: "n" }, c.title),
      c.paused ? h("small", {}, t("timer.paused")) : c.failed ? h("small", {}, t("timer.failed")) : null)),
    chips.length > shown.length ? h("span", { class: "more" }, `+${chips.length - shown.length}`) : null);
}

/** Меню «⋯» строки в узком окне: те же действия, что значками в широком. */
function openRowMenu(anchor, items) {
  document.querySelector(".row-menu")?.remove();
  const menu = h("div", { class: "row-menu", role: "menu" }, items.filter(Boolean).map(([label, fn, cls]) =>
    h("button", { type: "button", role: "menuitem", class: cls ?? "", onclick: (e) => { menu.remove(); fn(e); } }, label)));
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  const top = Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8);
  menu.style.cssText = `top:${Math.max(8, top)}px;right:${Math.max(8, window.innerWidth - r.right)}px`;
  const close = (e) => { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener("pointerdown", close, true); } };
  setTimeout(() => document.addEventListener("pointerdown", close, true));
  window.addEventListener("scroll", () => menu.remove(), { once: true, passive: true });
}

function agentRow(row, item) {
  const entry = row.entry;
  const running = Boolean(fleet?.supervisor.running);
  const alive = isAlive(entry);
  // Щелчок по строке выбирает агента: справа — его карточка, внизу — его работа в ящике;
  // повторный щелчок снимает выбор. Страница агента — кнопкой настроек и в меню «⋯».
  // Без реестра — журнал. «Журнал» агента реестра — карточка и ящик на «Что происходит».
  const open = row.registry ? () => toggleSelection(row.id) : () => openLog(row.key, row.name);
  const showLog = row.registry ? () => openAgentWork(row.id) : () => openLog(row.key, row.name);
  const settings = row.registry
    ? h("button", { class: "ib", type: "button", title: t("dash.agent_settings"), "aria-label": t("dash.agent_settings"), onclick: (e) => { e.stopPropagation(); navigate(`/agent/${row.id}`); } }, icon("settings"))
    : h("span", { class: "ib-gap" });
  const log = h("button", { class: "ib", type: "button", "data-act": "log", title: t("log.title_short"), "aria-label": t("log.title_short"), onclick: (e) => { e.stopPropagation(); showLog(); } }, icon("log"));
  let main;
  let restart;
  if (!running || !entry) {
    // Две разные причины — две подписи: супервизора нет вовсе или он ещё не видит агента (только что заведён).
    main = h("button", { class: "ib", type: "button", disabled: true, title: running ? t("dash.start_unseen") : t("dash.start_no_service"), "aria-label": running ? t("dash.start_unseen") : t("dash.start_no_service") }, icon("start"));
    restart = h("button", { class: "ib", type: "button", disabled: true, "aria-hidden": "true", tabindex: "-1" }, icon("restart"));
  } else if (alive) {
    main = actionIcon("stop", row.key);
    restart = actionIcon("restart", row.key);
  } else {
    main = canStart(entry, row.disabled) ? actionIcon("start", row.key)
      : h("button", { class: "ib", type: "button", disabled: true, title: entry.state === "starting" ? t("dash.start_window_open") : t("dash.start_nothing"), "aria-label": entry.state === "starting" ? t("dash.start_window_open") : t("dash.start_nothing") }, icon("start"));
    restart = h("button", { class: "ib", type: "button", disabled: true, "aria-hidden": "true", tabindex: "-1" }, icon("restart"));
  }
  const menuItems = () => [
    running && entry && alive ? [actionLabel("stop"), () => runAction("stop", row.key)] : null,
    running && entry && alive ? [actionLabel("restart"), () => runAction("restart", row.key)] : null,
    running && entry && !alive && canStart(entry, row.disabled) ? [actionLabel("start"), () => runAction("start", row.key)] : null,
    item ? [item.fix.action ? actionLabel(item.fix.action) : item.fix.label, () => (item.fix.action ? runAction(item.fix.action, row.key) : open()), "accent"] : null,
    [t("log.title_short"), showLog],
    row.registry ? [t("dash.settings"), () => navigate(`/agent/${row.id}`)] : null,
  ];
  const warns = row.registry ? item?.warnings ?? [] : [];
  const activity = entry?.lastActivity ? ago(entry.lastActivity) : "";
  const since = entry?.since ? clock(entry.since) : "";
  return h("div", {
    class: `row agent-row${item ? " al" : ""}${row.registry && row.id === selection.agent ? " selected" : ""}`, role: "row", tabindex: "0", "data-key": row.key,
    "data-id": row.registry ? row.id : null, "aria-selected": row.registry ? (row.id === selection.agent ? "true" : "false") : null,
    onclick: open, onkeydown: (e) => { if (e.key === "Enter" && e.target === e.currentTarget) open(); },
  },
  h("div", { class: "nm", role: "cell", title: `${row.name} — ${row.id}${row.role ? ` · ${row.role}` : ""}${warns.length ? `\n${warns.join("; ")}` : ""}` },
    // Что не так — в подсказке и кнопкой в «Действиях» (fixButton): обрезанное «не подк…» рядом
    // с именем дублировало кнопку и съедало ширину имени (владелец, 28.12).
    h("b", {}, row.name)),
  // Состояние и с какого времени оно держится — в одной ячейке («спит с 17:48»);
  // отдельно — когда агенту последний раз писали или он отвечал. Раньше это была
  // одна колонка «С · активность», и владелец не понял ни «с», ни цифры (23.11.2026).
  h("div", { class: "st-cell", role: "cell", title: since ? t(entry.sinceApprox ? "dash.state_since_approx_title" : "dash.state_since_title", { time: new Date(entry.since).toLocaleString(uiLocale()) }) : "" },
    statusBadge(entry, { stale: !running }), since ? h("span", { class: "since" }, entry.sinceApprox ? t("common.since_approx", { time: since }) : t("common.since", { time: since })) : null),
  h("div", { class: "when", role: "cell", title: entry?.lastActivity ? t("dash.last_message_title", { time: new Date(entry.lastActivity).toLocaleString(uiLocale()) }) : t("dash.no_conversation") },
    activity || h("span", { class: "none" }, "—")),
  h("div", { class: "eng", role: "cell", title: engineModelTitle(row.kind, row.modelId ?? row.model) },
    row.registry ? engineModelText(row.kind, row.modelId) : `${kindLabel(row.kind)} ${row.model || ""}`.trim()),
  h("div", { class: "tm-cell", role: "cell" }, timerCell(row)),
  h("div", { class: "acts", role: "cell" }, item ? fixButton(item, row) : null, main, restart, log, settings,
    h("button", { class: "ib more-btn", type: "button", "aria-label": t("dash.actions"), title: t("dash.actions"), onclick: (e) => { e.stopPropagation(); openRowMenu(e.currentTarget, menuItems()); } }, icon("more"))));
}

// --- Чаты агента в режиме «сессия на чат» (docs/ЧАТЫ.md) ---------------------------
// Строки чатов присылает супервизор (он читает статус роутера); название группы и имя
// собеседника живут только в нём и в каталог чата не пишутся.

function chatTitle(chat) {
  const kind = chat.key.startsWith("grp-") ? t("chat.kind_group") : t("chat.kind_dm");
  return chat.label ? `${kind} · ${chat.label}` : `${kind} · ${chat.key}`;
}

/** Кнопки чата «сессии на чат»: страница агента, строка чата в таблице и «Переписка» карточки (card.js). */
function chatButtons(agentKey, chat) {
  return AgentDash.chatActions(chat).map((a) => actionButton(a.id, agentKey, { value: chat.key, primary: a.primary, ghost: a.ghost, danger: a.danger,
    confirmText: a.confirm ? t(a.confirm, { chat: chatTitle(chat) }) : undefined }));
}

function chatSubRows(row) {
  const all = row.entry?.chats;
  if (!Array.isArray(all) || !all.length) return [];
  // «Только не спящие»: спящие чаты под агентом тоже прячутся.
  const chats = dash.awakeOnly ? all.filter((chat) => AgentDash.isChatAwake(chat)) : all;
  // Щелчок по строке чата выбирает агента и этот чат: ящик внизу покажет работу чата.
  const pick = (chat) => (row.registry ? () => selectAgent(row.id, { chat: chat.key }) : null);
  const on = (chat) => row.registry && selection.agent === row.id && selection.chat === chat.key;
  return chats.map((chat) => h("div", { class: `row chat-row${row.registry ? " pickable" : ""}${on(chat) ? " selected" : ""}`, role: "row", "data-key": `${row.key}/${chat.key}`,
    "data-id": row.registry ? row.id : null, "data-chat": chat.key, onclick: pick(chat) },
    h("div", { class: "nm", role: "cell", title: chat.blocked ?? "" }, h("span", { class: "chat-mark", "aria-hidden": "true" }), h("b", {}, chatTitle(chat)),
      h("span", { class: "id mono" }, chat.profile === "full" ? t("chat.profile_full") : t("chat.profile_limited_short"))),
    h("div", { class: "st-cell", role: "cell" }, statusBadge({ state: chat.state, label: chat.stateLabel })),
    h("div", { class: "when", role: "cell" }, chat.lastActivity ? ago(chat.lastActivity) : h("span", { class: "none" }, "—")),
    h("div", { class: "eng", role: "cell" }, chat.queue ? t("chat.queue", { count: chat.queue }) : ""),
    h("div", { class: "tm-cell", role: "cell" }),
    h("div", { class: "acts", role: "cell" }, fleet?.supervisor.running ? chatButtons(row.key, chat) : null)));
}

function chatsCard(agent) {
  const routing = agent.chatRouting ?? { mode: "shared", unaddressed: "all" };
  const entry = fleetAgent(agent.key);
  // Режимы — те, что умеет движок (engines.json): у моста Codex «сессии на чат» пока нет.
  const perChatCaps = engineCaps(agent.engine)?.perChat === true;
  const form = h("form", { class: "chat-form", onsubmit: async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      const mode = f.get("mode");
      const switching = mode !== (routing.mode ?? "shared");
      if (switching && !confirm(t("chat.mode_switch_confirm"))) return;
      // Общий режим отдаёт допущенным чатам полную сессию: при 2FA — по коду.
      await withCode(() => api("PATCH", `/api/agents/${agent.id}`, { chatRouting: { mode, unaddressed: f.get("unaddressed") }, ...(switching ? { confirmModeSwitch: true } : {}) }));
      await refresh(); render();
      toast(t("agent.saved_after_restart"));
    } catch (error) { toast(error.message, true); }
  } },
  // Подписи — парами: optionSelect ждёт объект подписей, и массив показывал сырые shared/all.
  // Подписи — словами, у каждого выбора — своя: «Разговоры» и «В группе, если ни к кому не обратились».
  h("div", { class: "two" },
    perChatCaps
      ? field(t("chat.mode_label"), h("select", { name: "mode" }, [["shared", t("chat.mode_shared")], ["per-chat", t("chat.mode_per_chat")]].map(([v, label]) => h("option", { value: v, selected: v === (routing.mode ?? "shared"), title: v }, label))))
      : h("input", { type: "hidden", name: "mode", value: "shared" }),
    field(t("chat.unaddressed_label"), h("select", { name: "unaddressed" }, [["all", t("chat.unaddressed_all")], ["first-responder", t("chat.unaddressed_first")], ["none", t("chat.unaddressed_none")]].map(([v, label]) => h("option", { value: v, selected: v === (routing.unaddressed ?? "all"), title: v }, label))))),
  h("div", { class: "actions" }, h("button", {}, t("common.save"))));
  const chats = entry?.chats ?? [];
  return h("div", { class: "card", id: "agent-chats" }, h("h2", {}, t("chat.title")),
    h("p", { class: "hint" }, routing.mode === "per-chat"
      ? t("chat.hint_per_chat")
      : perChatCaps ? t("chat.hint_shared") : t("chat.hint_shared_only")),
    form,
    routing.mode === "per-chat" ? (chats.length
      ? h("div", { class: "chat-list" }, chats.map((chat) => h("div", { class: "chat-item" },
        h("div", {}, h("b", {}, chatTitle(chat)), " ", statusBadge({ state: chat.state, label: chat.stateLabel }),
          h("span", { class: "hint" }, ` · ${chat.profile === "full" ? t("chat.profile_full") : t("chat.profile_limited")}${chat.queue ? ` · ${t("chat.queue", { count: chat.queue })}` : ""}${chat.lastActivity ? ` · ${ago(chat.lastActivity)}` : ""}`)),
        chat.blocked ? h("p", { class: "hint" }, chat.blocked) : null,
        // Разговор чата — тот же, что во вкладке консоли (chatview.js): и когда агенты открываются в Windows Terminal.
        h("div", { class: "actions" }, h("button", { class: "small", type: "button", onclick: () => window.ChatView.openDialog({ agentId: agent.id, title: t("chatview.title", { name: agent.purpose || agent.id }), key: chat.key }) }, t("chatview.watch")),
          fleet?.supervisor.running ? chatButtons(agent.key, chat) : null))))
      : h("p", { class: "hint" }, t("chat.none")))
      : null);
}

/** Свёрнут ли проект на экране: пока идёт поиск, проект с найденным агентом раскрыт (выбор человека не меняется). */
function groupCollapsed(group) { return dash.collapsed.has(group.id) && !dash.q.trim(); }

function groupHead(group, visible, attentionKeys) {
  const collapsed = groupCollapsed(group);
  const working = group.rows.filter((r) => r.entry?.state === "working").length;
  const timers = (state.timers ?? []).filter((t) => group.rows.some((r) => r.timerAgent === t.agent)).length;
  const attn = group.rows.filter((r) => attentionKeys.has(r.key)).length;
  const toggle = () => { if (collapsed) dash.collapsed.delete(group.id); else dash.collapsed.add(group.id); saveCollapsed(); updateDashboard(); };
  // Фильтр или поиск скрыли часть: первым — сколько видно из скольких, а не общее число.
  const countText = visible !== group.rows.length ? t("dash.group.shown_of", { count: visible, total: group.rows.length }) : t("dash.agents_count", { count: group.rows.length });
  return h("div", { class: `grp${collapsed ? " collapsed" : ""}`, role: "row" },
    h("button", { class: "tg", type: "button", "aria-expanded": collapsed ? "false" : "true", title: group.workDir ? t("dash.group.workdir_title", { dir: group.workDir }) : null, onclick: toggle },
      h("span", { class: "pj-ic" }, icon("folder")), h("span", { class: "pj-name" }, group.name), icon("chevron")),
    h("span", { class: "pj-pills meta" },
      h("span", { class: "pj-pill" }, countText),
      // Нули не показываются: «0 в работе» и «0 таймеров» — шум (28.12.2026).
      working ? h("span", { class: "pj-pill on" }, t("dash.group.working", { count: working })) : null,
      timers ? h("span", { class: "pj-pill opt" }, t("dash.timers_count", { count: timers })) : null,
      attn ? h("span", { class: "pj-pill pj-att" }, t("dash.group.attention", { count: attn })) : null),
    group.note ? h("span", { class: "meta dim" }, group.note) : null,
    group.isolation === "separate-user" ? h("span", { class: "meta" }, `· ${t("project.isolation_separate_short")}`) : null,
    group.id !== OUTSIDE && group.rows.length === 0 ? h("a", { class: "meta", href: `#/new-agent?project=${group.id}` }, t("dash.group.add_agent")) : null);
}

function attentionStrip(items, rows) {
  if (!items.length) return null;
  // В окне до 720 px полоса не должна занимать весь экран: три строки и «Ещё».
  const LIMIT = window.matchMedia("(max-width: 720px)").matches ? 3 : 6;
  const shown = dash.attentionOpen ? items : items.slice(0, LIMIT);
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return h("section", { class: "attn", "aria-label": t("dash.attn.title") },
    h("h2", {}, t("dash.attn.title"), h("span", {}, t("dash.agents_count", { count: items.length }), h("span", { class: "rest" }, ` · ${t("dash.attn.rest")}`))),
    h("div", { class: "att-list" }, shown.map((item) => {
      const row = byKey.get(item.key);
      return h("div", { class: "att", "data-key": item.key },
        h("div", { class: "att-name", title: `${item.name} — ${item.project}` }, h("b", {}, item.name), h("span", { class: "dim" }, item.project)),
        item.tag ? h("span", { class: "status tag" }, item.tag) : h("span"),
        h("span", { class: "att-hint", title: item.hint }, item.hint),
        fixButton(item, row));
    })),
    items.length > LIMIT ? h("button", { class: "att-more", type: "button", onclick: () => { dash.attentionOpen = !dash.attentionOpen; updateDashboard(); } },
      dash.attentionOpen ? t("dash.attn.less") : t("dash.attn.more", { count: items.length - LIMIT })) : null);
}

// --- Технические подробности -------------------------------------------------------
// Правило владельца: id, пути, команды консоли не стираются, а убираются с глаз — под
// «Подробнее» или «Для разработчика», с кнопкой «Копировать».

/** Кнопка «Копировать» рядом со значением. */
function copyButton(text) {
  return h("button", { type: "button", class: "small ghost copy", "data-copy": "", title: t("common.copy"), "aria-label": `${t("common.copy")}: ${text}`, onclick: async (e) => {
    e.stopPropagation();
    try { await navigator.clipboard.writeText(text); toast(t("common.copied")); } catch { toast(t("common.copy_failed"), true); }
  } }, t("common.copy"));
}

/** Свёрнутый блок технических значений: [[подпись, значение], …]; пустые значения пропускаются. */
// Раскрытые «Подробнее» по ключу: карточка перерисовывается на каждом опросе (память процесса
// меняется), и без этого раскрытое схлопывалось под рукой, не дав нажать «Копировать».
const openTech = new Set();
function techDetails(rows, summary = t("common.details"), key = "") {
  return h("details", { class: "tech", open: Boolean(key) && openTech.has(key),
    ontoggle: key ? (e) => { if (e.currentTarget.open) openTech.add(key); else openTech.delete(key); } : null }, h("summary", {}, summary),
    h("dl", {}, rows.filter(([, value]) => value).map(([label, value]) => [h("dt", {}, label), h("dd", {}, h("code", { class: "mono" }, value), " ", copyButton(value))])));
}

// --- Защита кодом с телефона (2FA) ---------------------------------------------------------
// Включить её можно с обзора (плашка) и со страницы агента (карточка доступа): одна кнопка
// открывает то же окно, что шаг «Первых шагов» (enrollBlock). Команда консоли — для разработчика.

/** Кнопка «Включить защиту». */
function enrollButton() {
  return h("button", { type: "button", class: "btn primary", "data-act": "enroll", onclick: openEnrollDialog }, t("dash.no_2fa_button"));
}

/** Команда консоли того же действия — под «Для разработчика». */
function guardCliDetails() {
  const command = "node console-core/guard-cli.mjs enroll";
  return h("details", { class: "tech" }, h("summary", {}, t("common.for_developers")),
    h("p", { class: "hint" }, t("dash.no_2fa_cli")), h("p", {}, h("code", { class: "mono" }, command), " ", copyButton(command)));
}

/**
 * Плашка обзора строится один раз на язык: опрос каждые 4 с иначе пересоздавал бы её, и
 * раскрытое «Для разработчика» захлопывалось бы само.
 */
const noteCache = new Map();
function cachedNote(id, build) {
  const key = `${i18n?.lang}:${id}`;
  if (!noteCache.has(key)) noteCache.set(key, build());
  return noteCache.get(key);
}

function guardBanner() {
  return h("div", { class: "callout danger banner", "data-note": "no-2fa" },
    h("div", { class: "banner-text" }, h("strong", {}, t("dash.no_2fa_title")), h("span", {}, t("dash.no_2fa_text")), guardCliDetails()),
    enrollButton());
}

/** Окно включения 2FA: тот же QR и код, что в «Первых шагах». Включилась — окно закрывается. */
function openEnrollDialog() {
  const dialog = h("dialog", { class: "log-dialog enroll-dialog", "aria-labelledby": "enroll-title" });
  const draw = () => {
    if (state.guard?.enrolled) { dialog.close(); return; }
    dialog.replaceChildren(
      h("div", { class: "log-head" }, h("h2", { id: "enroll-title" }, t("onboard.guard.title")),
        h("button", { class: "small", type: "button", onclick: () => dialog.close() }, t("common.close"))),
      h("p", { class: "muted" }, t("onboard.guard.text")),
      enrollBlock(draw, draw));
  };
  // Защита включилась — плашки обзора и карточки доступа больше не нужны: страница заново.
  dialog.addEventListener("close", () => { dialog.remove(); if (state.guard?.enrolled) render(); });
  document.body.append(dialog);
  draw();
  dialog.showModal();
}

// --- Первые шаги ------------------------------------------------------------------
// Новичок видит на обзоре список шагов по порядку (порядок и «сделано» — onboardingSteps
// в dash.js). Блок перерисовывается только когда меняется сделанное: опрос статуса
// каждые 4 с иначе стирал бы введённый код и показанный QR.
let onboardingEl = null;
let onboardingSig = "";
let enrollment = null; // { qr, secret } — пока владелец сканирует QR

async function startSupervisorNow(button) {
  if (button) button.disabled = true;
  try { await api("POST", "/api/supervisor/start"); toast(t("sup.starting")); } catch (error) { toast(error.message, true); }
  setTimeout(async () => { await refreshFleet().catch(() => {}); rerenderLive(); }, 3000);
}

function enrollBlock(redraw, onDone = null) {
  if (!enrollment) {
    const owner = h("input", { inputmode: "numeric", placeholder: t("onboard.guard.owner_placeholder"), autocomplete: "off" });
    return h("div", { class: "ob-form" },
      field(t("onboard.guard.owner_label"), owner, t("onboard.guard.owner_hint")),
      h("div", { class: "actions" }, h("button", { class: "primary", type: "button", onclick: async (e) => {
        e.currentTarget.disabled = true;
        try { enrollment = await api("POST", "/api/guard/enroll", { ownerUserId: owner.value.trim() }); redraw(); }
        catch (error) { toast(error.message, true); e.currentTarget.disabled = false; }
      } }, t("onboard.guard.show_qr"))));
  }
  const code = h("input", { inputmode: "numeric", autocomplete: "one-time-code", placeholder: t("onboard.guard.code_placeholder"), maxlength: "7", class: "code" });
  const confirmCode = async () => {
    try {
      state = await api("POST", "/api/guard/enroll/confirm", { code: code.value });
      enrollment = null; toast(t("onboard.guard.enabled")); updateDashboard(); onDone?.();
    } catch (error) { toast(error.message, true); code.select(); }
  };
  // QR — картинкой: SVG сервера идёт адресом data:, как файл изображения, и разметкой
  // страницы не становится (скрипты и ссылки в <img> не исполняются). Секрет тем же
  // текстом — в шаге «Отсканируйте», поэтому подпись картинке не нужна.
  const qr = h("img", { class: "qr", alt: "", src: `data:image/svg+xml,${encodeURIComponent(enrollment.qr)}` });
  return h("div", { class: "ob-enroll" }, qr,
    h("div", {},
      h("ol", { class: "ob-howto" },
        h("li", {}, t("onboard.guard.step_app")),
        h("li", {}, t("onboard.guard.step_scan"), " ", h("code", { class: "secret" }, enrollment.secret)),
        h("li", {}, t("onboard.guard.step_code"))),
      h("div", { class: "inline" }, code, h("button", { class: "primary", type: "button", onclick: confirmCode }, t("onboard.guard.confirm"))),
      h("p", { class: "hint" }, t("onboard.guard.secret_note"))));
}

/** Фраза с вставками-узлами: «Откройте {bot} — …» → текст и узлы по порядку. */
function tNodes(key, nodes) {
  return t(key).split(/(\{[a-zA-Z0-9_]+\})/).map((part) => {
    const m = /^\{([a-zA-Z0-9_]+)\}$/.exec(part);
    return m && nodes[m[1]] !== undefined ? nodes[m[1]] : part;
  }).filter((part) => part !== "");
}

/** Как завести бота у BotFather — те же шаги в «Первых шагах» и в мастере. */
const botFatherLink = () => h("a", { href: "https://t.me/BotFather", target: "_blank", rel: "noopener" }, "@BotFather");

// Подписи шагов — геттерами: словарь приходит позже, чем загружается модуль.
const ONBOARDING = {
  supervisor: {
    get title() { return t("onboard.supervisor.title"); },
    get text() { return t("onboard.supervisor.text"); },
    body: () => (fleet?.supervisor.starting ? h("p", { class: "hint", role: "status" }, t("sup.going_up_title"), "…")
      : h("div", { class: "actions" }, h("button", { class: "primary", type: "button", onclick: (e) => startSupervisorNow(e.currentTarget) }, t("onboard.supervisor.enable")))),
  },
  guard: {
    get title() { return t("onboard.guard.title"); },
    get text() { return t("onboard.guard.text"); },
    body: enrollBlock,
  },
  project: {
    get title() { return t("onboard.project.title"); },
    get text() { return t("onboard.project.text"); },
    body: () => {
      const name = h("input", { placeholder: t("project.name_placeholder"), required: true });
      return h("form", { class: "inline", onsubmit: async (e) => {
        e.preventDefault();
        try { state = await withCode(() => api("POST", "/api/projects", { name: name.value.trim() })); toast(t("project.created")); updateDashboard(); }
        catch (error) { toast(error.message, true); }
      } }, name, h("button", { class: "primary" }, t("project.create")));
    },
  },
  agent: {
    get title() { return t("onboard.agent.title"); },
    get text() { return t("onboard.agent.text"); },
    body: () => h("div", {},
      h("ol", { class: "ob-howto" },
        h("li", {}, tNodes("onboard.agent.step_open", { bot: botFatherLink() })),
        h("li", {}, tNodes("onboard.agent.step_newbot", { cmd: h("code", {}, "/newbot"), example: h("code", {}, "my_helper_bot") })),
        h("li", {}, tNodes("onboard.agent.step_token", { token: h("code", {}, "123456789:AAH…") }))),
      h("div", { class: "actions" }, h("a", { class: "btn primary", href: "#/new-agent" }, t("onboard.agent.create")))),
  },
  access: {
    get title() { return t("onboard.access.title"); },
    get text() { return t("onboard.access.text"); },
    body: () => {
      const agent = state.agents.find((a) => a.tokenSet) ?? state.agents[0];
      return h("div", {},
        h("p", { class: "hint" }, t("onboard.access.hint")),
        agent ? h("div", { class: "actions" }, h("a", { class: "btn primary", href: `#/agent/${encodeURIComponent(agent.id)}?focus=access` }, t("onboard.access.open"))) : null);
    },
  },
};

function onboardingCard(plan) {
  const sig = JSON.stringify([plan.steps.map((s) => s.done), Boolean(enrollment), Boolean(fleet?.supervisor.starting)]);
  if (onboardingEl && sig === onboardingSig) return onboardingEl;
  onboardingSig = sig;
  const redraw = () => { onboardingSig = ""; updateDashboard(); };
  const doneCount = plan.steps.filter((s) => s.done).length;
  onboardingEl = h("section", { class: "card onboarding", "aria-label": t("onboard.title") },
    h("div", { class: "ob-head" }, h("h2", {}, t("onboard.title")), h("span", { class: "dim" }, t("onboard.progress", { done: doneCount, total: plan.steps.length }))),
    h("p", { class: "lead" }, t("onboard.lead")),
    h("ol", { class: "ob-steps" }, plan.steps.map((step, i) => {
      const spec = ONBOARDING[step.id];
      const current = step.id === plan.next;
      return h("li", { class: `ob-step${step.done ? " done" : ""}${current ? " current" : ""}` },
        h("span", { class: "ob-num", "aria-hidden": "true" }, step.done ? "✓" : String(i + 1)),
        h("div", { class: "ob-body" },
          h("div", { class: "ob-title" }, spec.title, step.done ? h("span", { class: "visually-hidden" }, ` — ${t("onboard.done")}`) : null),
          current ? h("p", {}, spec.text) : null,
          current ? spec.body(redraw) : null));
    })));
  return onboardingEl;
}

function supervisorCallout() {
  const sup = fleet?.supervisor;
  if (!sup || sup.running) return null;
  if (sup.starting) return h("section", { class: "callout supervisor", role: "status" }, h("strong", {}, t("sup.going_up_title")), h("span", {}, sup.message));
  // Службу остановил переезд каталогов агентов и поднимет сам — кнопка «Запустить» не нужна.
  if (sup.moving) return h("section", { class: "callout supervisor", role: "status" }, h("strong", {}, t("sup.moving_title")), h("span", {}, sup.message));
  return h("section", { class: "callout danger supervisor" },
    h("strong", {}, t("sup.callout_title")),
    h("span", {}, t("sup.callout_text")),
    h("div", { class: "actions" }, h("button", { class: "primary", type: "button", onclick: async () => {
      try { await api("POST", "/api/supervisor/start"); toast(t("sup.starting_service")); } catch (error) { toast(error.message, true); }
      setTimeout(async () => { await refreshFleet().catch(() => {}); rerenderLive(); }, 3000);
    } }, t("sup.start"))));
}

/**
 * Сегменты-фильтры по состояниям: только непустые, порядок и подписи — из каталога.
 * Состояния, требующие человека (fix в каталоге), не дробятся по видам, а сходятся
 * в один сегмент «Внимание»: разбор по видам — в полосе над таблицей.
 */
function countsBar(rows, attentionKeys) {
  const set = (value) => { dash.filter = dash.filter === value ? "" : value; updateDashboard(); };
  const seg = (value, label, count, cls = "") => h("button", { class: `cnt${cls}`, type: "button", "aria-pressed": dash.filter === value ? "true" : "false", onclick: () => set(value) },
    label, h("b", {}, String(count)));
  const counts = new Map();
  for (const row of rows) if (row.entry) counts.set(row.entry.state, (counts.get(row.entry.state) ?? 0) + 1);
  return h("div", { class: "counts", role: "group", "aria-label": t("dash.filter_state") },
    seg("", t("dash.filter_all"), rows.length),
    (fleet?.states ?? []).filter((s) => !s.fix && counts.get(s.code)).map((s) => seg(s.code, s.label, counts.get(s.code))),
    attentionKeys.size ? seg("attention", t("dash.filter_attention"), attentionKeys.size, " cnt-att") : null);
}

/** Переключатель «Только не спящие»: в списке остаются те, у кого есть живая сессия. Помнится в браузере. */
function awakeToggle(rows) {
  const awake = rows.filter((row) => AgentDash.isAwake(row.entry)).length;
  return h("button", { class: `awake-toggle${dash.awakeOnly ? " on" : ""}`, type: "button", role: "switch", "aria-checked": dash.awakeOnly ? "true" : "false",
    title: t("dash.awake_hint"), onclick: () => {
      dash.awakeOnly = !dash.awakeOnly;
      try { localStorage.setItem(AWAKE_KEY, dash.awakeOnly ? "1" : "0"); } catch { /* приватный режим */ }
      updateDashboard();
    } }, h("span", { class: "knob", "aria-hidden": "true" }), t("dash.awake_only"), h("b", {}, String(awake)));
}

/** Каркас обзора строится один раз: поиск и фильтры не теряют фокус при обновлении статуса. */
function viewDashboard() {
  const search = h("input", { type: "search", placeholder: t("dash.search_placeholder"), "aria-label": t("dash.search"), value: dash.q,
    oninput: (e) => { dash.q = e.target.value; updateDashboard(); } });
  const projectSel = h("select", { class: "sel", id: "dash-project", "aria-label": t("dash.col.project"), onchange: (e) => { dash.project = e.target.value; updateDashboard(); } });
  const collapseAll = h("button", { class: "btn ghost", type: "button", id: "dash-collapse", onclick: () => {
    const groups = dashGroups(dashRows());
    const allCollapsed = groups.every((g) => dash.collapsed.has(g.id));
    for (const g of groups) { if (allCollapsed) dash.collapsed.delete(g.id); else dash.collapsed.add(g.id); }
    saveCollapsed(); updateDashboard();
  } }, t("dash.collapse_all"));
  return [h("div", { id: "dash", class: "dash" },
    h("div", { id: "dash-notes" }),
    h("div", { class: "tool", id: "dash-tool" }, h("div", { id: "dash-counts" })),
    h("div", { id: "dash-attn" }),
    h("div", { class: "tbl", id: "dash-table" },
      h("div", { class: "filt" }, h("label", { class: "search" }, icon("search"), search), projectSel, h("div", { class: "grow" }), collapseAll),
      h("div", { class: "tbl-scroll" }, h("div", { class: "tbl-in", role: "table", "aria-label": t("dash.table") },
        // «Последнее сообщение» рядом с карточкой не помещается — там короткая подпись (style.css), полная — в подсказке.
        h("div", { class: "row hd", role: "row" }, [t("dash.col.agent"), t("dash.col.status"), [t("dash.col.last_message"), t("dash.col.last_message_short")], t("dash.col.model"), t("dash.col.timers"), t("dash.actions")].map((label, i) =>
          h("div", { role: "columnheader", class: i === 5 ? "acts" : "", title: Array.isArray(label) ? label[0] : null },
            Array.isArray(label) ? [h("span", { class: "lbl-full" }, label[0]), h("span", { class: "lbl-short" }, label[1])] : label))),
        h("div", { id: "dash-body" })))))];
}

// Перезапуск панели («Включить новую версию», обновление). Сервер выходит, новый поднимает
// web-panel/restart.mjs; сессии прежнего сервера умирают вместе с ним. Страница ждёт новый
// сервер по /api/health (метка boot сменилась) и входит заново: в программе Liver — сама
// (/liver-relogin), в браузере — перечитывается. Новый не ответил за 45 с — ясная ошибка,
// а не тишина на прежней странице без сервера (27.12.2026).
const NONCE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
async function healthAnswer() {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => NONCE_CHARS[b & 63]).join("");
  const response = await fetch(`/api/health?nonce=${nonce}`, { cache: "no-store", credentials: "omit" });
  return response.ok ? response.json() : null;
}
async function restartPanel() {
  const before = await healthAnswer().catch(() => null);
  await api("POST", "/api/restart");
  toast(t("dash.outdated_restarting"));
  watchRestart(before?.boot ?? null);
}
let restartWatch = null;
function watchRestart(oldBoot) {
  restartWatch ??= globalThis.AgentDash.waitForRestart({
    oldBoot, probe: healthAnswer, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  }).then((result) => {
    restartWatch = null;
    if (result === "back") {
      // В программе — «перезапуск прошёл»: вход заново всегда, без защиты от частых входов.
      if (IN_LIVER_APP) location.assign("/liver-restarted"); else location.reload();
      return;
    }
    showRestartFailed();
  });
}
function showRestartFailed() {
  const seconds = Math.round(globalThis.AgentDash.RESTART_WAIT_MS / 1000);
  const dialog = h("dialog", { class: "log-dialog update-dialog", role: "alertdialog" },
    h("h2", {}, t("dash.outdated_title")),
    h("p", { class: "callout danger" }, t(IN_LIVER_APP ? "dash.restart_failed" : "dash.restart_failed_browser", { seconds })),
    h("div", { class: "update-actions" }, h("button", { type: "button", class: "primary", onclick: () => dialog.close() }, t("common.close"))));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

function updateDashboard() {
  const root = document.getElementById("dash");
  if (!root) return;
  const running = Boolean(fleet?.supervisor.running);
  const rows = dashRows();
  const items = attentionItems(rows, fleet?.states ?? [], { supervisorRunning: running });
  const attentionByKey = new Map(items.map((i) => [i.key, i]));
  const attentionKeys = new Set(attentionByKey.keys());
  if (dash.filter === "attention" && !attentionKeys.size) dash.filter = "";

  const plan = onboardingSteps(state, fleet);
  const notes = plan.show ? [onboardingCard(plan)] : [supervisorCallout()];
  if (!plan.show) { onboardingEl = null; onboardingSig = ""; }
  if (state.outdated) {
    // Что именно перезапустится (сервер и фоновая служба) — в подсказке: человеку хватает «перезапустите Liver».
    notes.push(cachedNote("outdated", () => h("div", { class: "callout banner", "data-note": "outdated" },
      h("div", { class: "banner-text", title: t("dash.outdated_tooltip") }, h("strong", {}, t("dash.outdated_title")), h("span", {}, t("dash.outdated_text"))),
      h("button", { class: "btn primary", type: "button", title: t("dash.outdated_tooltip"), onclick: async (e) => {
        const button = e.currentTarget;
        button.disabled = true;
        try { await restartPanel(); } catch (error) { toast(error.message, true); button.disabled = false; }
      } }, t("dash.outdated_restart")))));
  }
  if (!plan.show && !state.guard?.enrolled) notes.push(cachedNote("no-2fa", guardBanner));
  // Пустая таблица с заголовками новичку ничего не говорит: без агентов её нет.
  for (const id of ["dash-tool", "dash-table"]) document.getElementById(id).hidden = rows.length === 0;
  // Те же узлы не переставляются: иначе поле ввода в «Первых шагах» теряло бы фокус на каждом опросе.
  const notesEl = document.getElementById("dash-notes");
  const noteList = notes.filter(Boolean);
  if (noteList.length !== notesEl.children.length || noteList.some((n, i) => notesEl.children[i] !== n)) notesEl.replaceChildren(...noteList);
  document.getElementById("dash-counts").replaceChildren(countsBar(rows, attentionKeys), awakeToggle(rows));
  document.getElementById("dash-attn").replaceChildren(...[attentionStrip(items, rows)].filter(Boolean));

  const groups = dashGroups(rows);
  const sel = document.getElementById("dash-project");
  const options = [["", t("dash.all_projects")], ...groups.map((g) => [g.id, g.name])];
  if (sel.options.length !== options.length || options.some(([v], i) => sel.options[i].value !== v)) {
    sel.replaceChildren(...options.map(([v, label]) => h("option", { value: v }, label)));
  }
  if (!options.some(([v]) => v === dash.project)) dash.project = "";
  sel.value = dash.project;
  document.getElementById("dash-collapse").textContent = groups.length && groups.every((g) => dash.collapsed.has(g.id)) ? t("dash.expand_all") : t("dash.collapse_all");

  const body = [];
  for (const group of groups) {
    if (dash.project && group.id !== dash.project) continue;
    const visible = group.rows.filter((r) => rowMatches(r, attentionKeys));
    const filtering = dash.q.trim() || dash.filter || dash.awakeOnly;
    if (filtering && visible.length === 0) continue;
    // Проект — карточка-раздел, его агенты — строки внутри: свёрнутый проект не спутать с агентом.
    const collapsed = groupCollapsed(group);
    const inner = [groupHead(group, visible.length, attentionKeys)];
    if (!collapsed) for (const row of visible) inner.push(agentRow(row, attentionByKey.get(row.key)), ...chatSubRows(row));
    body.push(h("section", { class: `pgrp${collapsed ? " collapsed" : ""}`, role: "rowgroup", "aria-label": t("dash.group.aria", { name: group.name }) }, ...inner));
  }
  if (!body.length && rows.length) body.push(h("div", { class: "empty-row" }, t("dash.no_match")));
  document.getElementById("dash-body").replaceChildren(...body);
  // Карточка выбранного агента — по тому же снимку: состояние, плашка «нужно решение», чаты.
  window.LiverCard?.refresh();
}

// --- Расписание — timers.js (viewSchedule) ---------------------------------------------

// --- Журнал агента -------------------------------------------------------------
// Кто говорит — в записи журнала приходит словом ядра (console-core/agent-status.mjs:
// «агент», «входящее», «сбой», «служба», «инструмент») или кодом. Отсюда — класс строки
// и подпись из словаря; незнакомое показывается как есть. Сравнение — регулярными
// выражениями: это разбор данных ядра, а не фразы интерфейса.
const LOG_WHO = [
  [/^(агент|agent)$/, "agent", "log.who.agent"],
  [/^(входящее|in)$/, "in", "log.who.in"],
  [/^(сбой|error)$/, "err", "log.who.error"],
  [/^(служба|service)$/, "tool", "log.who.service"],
  [/^(инструмент|tool)$/, "tool", "log.who.tool"],
];
function logWho(who) {
  const hit = LOG_WHO.find(([re]) => re.test(String(who ?? "")));
  return hit ? { cls: hit[1], key: hit[2] } : null;
}
async function openLog(key, title) {
  const [kind, ...rest] = key.split(":");
  const dialog = h("dialog", { class: "log-dialog" });
  const body = h("div", { class: "log-body" }, t("common.loading"));
  const load = async () => {
    try {
      const log = await api("GET", `/api/logs/${kind}/${encodeURIComponent(rest.join(":"))}`);
      if (!log.available) { body.replaceChildren(h("p", { class: "muted" }, log.reason)); return; }
      if (log.entries.length === 0) { body.replaceChildren(h("p", { class: "muted" }, t("log.empty"))); return; }
      body.replaceChildren(h("ol", { class: "log-lines" }, log.entries.map((e) => {
        const who = logWho(e.who);
        return h("li", { class: `who-${who?.cls ?? "tool"}` },
          h("time", {}, e.at ? clock(e.at) : ""), h("b", {}, who ? t(who.key) : e.who), h("span", {}, e.text));
      })));
      body.scrollTop = body.scrollHeight;
    } catch (error) { body.replaceChildren(h("p", { class: "callout danger" }, error.message)); }
  };
  dialog.append(
    h("div", { class: "log-head" }, h("strong", {}, t("log.title", { name: title })),
      h("span", { class: "actions" }, h("button", { class: "small", type: "button", onclick: load }, t("common.refresh")),
        h("button", { class: "small", type: "button", onclick: () => dialog.close() }, t("common.close")))),
    h("p", { class: "hint" }, t("log.hint")), body);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  await load();
}

// --- Обновление панели ----------------------------------------------------------
// Вышла новая версия или исправление (1.1.3) — в шапке заметная кнопка (владелец,
// 16.12.2026: «на видном месте»). По ней — что нового и «Обновить»: сервер ставит версию
// (console-core/update.mjs) и перезапускает панель. Включённое в настройках автообновление
// ставит исправления само — тогда в шапке «Обновлено до X», по ней — что исправлено.
let update = null;

async function refreshUpdate(force = false) {
  try { update = await api(force ? "POST" : "GET", force ? "/api/update/check" : "/api/update", force ? {} : undefined); }
  catch { return; }
  renderUpdate();
}

/** Версия словами человека: "1.3001.0" → "1.3001" (dash.js, docs/ЭКСПЛУАТАЦИЯ.md). */
const ver = (v) => globalThis.AgentDash.formatVersion(v);

function renderUpdate() {
  const el = document.getElementById("update");
  if (!el) return;
  el.replaceChildren();
  if (update?.autoNotice) el.append(h("button", { type: "button", class: "update-cta done", onclick: openNoticeDialog }, t("update.auto_done", { version: ver(update.autoNotice.to) })));
  if (update?.available) {
    const label = update.kind === "patch" ? t("update.available_patch", { version: ver(update.latest) }) : t("update.available_release", { version: ver(update.latest) });
    el.append(h("button", { type: "button", class: "update-cta", onclick: openUpdateDialog }, label));
  }
  el.hidden = !el.childElementCount;
}

/** Что исправило автообновление; «Понятно» убирает записку. */
function openNoticeDialog() {
  const n = update.autoNotice;
  const dialog = h("dialog", { class: "log-dialog update-dialog" });
  const ok = h("button", { type: "button", class: "primary", onclick: async () => {
    try { await api("POST", "/api/update/notice/dismiss", {}); } catch { /* закроем и так */ }
    update.autoNotice = null; renderUpdate(); dialog.close();
  } }, t("update.ok"));
  dialog.append(
    h("h2", {}, t("update.auto_title", { version: ver(n.to) })),
    h("p", { class: "muted" }, t("update.auto_from", { from: ver(n.from), to: ver(n.to) })),
    h("h3", {}, t("update.whats_fixed")),
    h("pre", { class: "update-notes" }, n.notes || t("update.no_notes")),
    h("div", { class: "update-actions" }, ok));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

function openUpdateDialog() {
  const dialog = h("dialog", { class: "log-dialog update-dialog" });
  const error = h("p", { class: "callout danger", hidden: true });
  const go = h("button", { type: "button", class: "primary" }, t("update.confirm", { version: ver(update.latest) }));
  const cancel = h("button", { type: "button", onclick: () => dialog.close() }, t("update.cancel"));
  go.addEventListener("click", async () => {
    go.disabled = true; cancel.disabled = true; go.textContent = t("update.running"); error.hidden = true;
    try {
      const oldBoot = await healthAnswer().catch(() => null);
      const result = await api("POST", "/api/update", { tag: update.tag });
      if (result.restarting === false) {
        dialog.replaceChildren(h("h2", {}, t("update.title", { version: ver(result.to) })), h("p", { class: "callout danger" }, t("update.restart_failed", { version: ver(result.to), error: result.restartError ?? "" })));
        return;
      }
      dialog.replaceChildren(h("h2", {}, t("update.title", { version: ver(result.to) })), h("p", {}, t("update.done", { version: ver(result.to) })));
      watchRestart(oldBoot?.boot ?? null);
    } catch (e) {
      error.textContent = e.message; error.hidden = false;
      go.disabled = false; cancel.disabled = false; go.textContent = t("update.confirm", { version: ver(update.latest) });
    }
  });
  // DOM append(null) вписал бы текст «null» (так было под «Что нового», 28.12.2026): пустое — мимо.
  dialog.append(...[
    h("h2", {}, t("update.title", { version: ver(update.latest) })),
    h("p", { class: "muted" }, t("update.current", { version: ver(update.current) })),
    h("h3", {}, t("update.whats_new")),
    h("pre", { class: "update-notes" }, update.notes || t("update.no_notes")),
    update.autoFailed ? h("p", { class: "callout danger" }, t("update.auto_failed", { version: ver(update.autoFailed.version), error: update.autoFailed.error })) : null,
    h("p", { class: "callout" }, t("update.safe")),
    h("p", { class: "hint" }, t("update.restart_note")),
    error,
    h("div", { class: "update-actions" }, cancel, go)].filter(Boolean));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

// --- Остановить ------------------------------------------------------------------
// Одна кнопка в шапке на все остановки (владелец 03.12.2026: «не дублировать функционал»):
// всех агентов (Liver и служба работают, агенты проснутся на новое сообщение) или всё.
// Новую версию панель включает перезапуском сервера и службы (кнопка в подсказке
// об обновлении), а не остановкой.
function openStopDialog() {
  let mode = "agents";
  const dialog = h("dialog", { class: "log-dialog stop-dialog" });
  const error = h("p", { class: "callout danger", hidden: true });
  const choices = h("div", { class: "choices" });
  const running = Boolean(fleet?.supervisor.running);
  if (!running) mode = "all";
  const paint = () => choices.replaceChildren(
    choice({ selected: mode === "agents", disabled: !running, title: t("stop.agents"), note: t(running ? "stop.agents_note" : "stop.agents_no_service"), onpick: () => { if (running) { mode = "agents"; paint(); } } }),
    choice({ selected: mode === "all", title: t("stop.all"), note: t("stop.all_note"), onpick: () => { mode = "all"; paint(); } }));
  paint();
  const cancel = h("button", { type: "button", onclick: () => dialog.close() }, t("stop.cancel"));
  const go = h("button", { type: "button", class: "danger-solid" }, t("stop.confirm"));
  go.addEventListener("click", async () => {
    go.disabled = true; cancel.disabled = true; go.textContent = t("stop.running"); error.hidden = true;
    try {
      if (mode === "agents") {
        dialog.close();
        await runAction("stop-all", null, undefined, null);
        return;
      }
      const result = await api("POST", "/api/shutdown", { agents: mode === "all", browser: !IN_LIVER_APP });
      dialog.close();
      showStopped(result);
    } catch (e) {
      error.textContent = e.message; error.hidden = false;
      go.disabled = false; cancel.disabled = false; go.textContent = t("stop.confirm");
    }
  });
  dialog.append(h("h2", {}, t("stop.title")), h("p", { class: "muted" }, t("stop.lead")), choices, error, h("div", { class: "update-actions" }, cancel, go));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/**
 * После остановки: сервера больше нет, страница говорит, как запустить снова. Агентов
 * остановить не удалось (службы не было, не ответила, кто-то не остановился) — так и сказано,
 * а не «всё остановлено», и программа Liver не закрывается сама: это надо прочитать.
 */
function showStopped({ agents, agentsStopped, steps, launch }) {
  stopped = true;
  const left = agents && !agentsStopped;
  const problems = (steps ?? []).filter((s) => !s.ok && s.message).map((s) => s.message);
  document.body.replaceChildren(h("div", { class: "welcome" }, h("div", { class: "welcome-card" },
    h("div", { class: "wordmark", "aria-hidden": "true" }, "LIVER", h("i", {}, "_")),
    h("h1", {}, t("stop.done_title")),
    h("p", { class: "lead" }, t(left ? "stop.done_partial" : "stop.done_all")),
    left ? h("p", { class: "callout danger" }, problems.join(" ")) : null,
    launch?.shortcut ? h("p", { class: "hint" }, t("stop.restart_shortcut")) : null,
    launch?.shortcut ? h("code", { class: "stop-path" }, launch.shortcut) : null,
    h("p", { class: "hint" }, t(launch?.browser ? "stop.restart_browser" : launch?.command ? (launch.shortcut ? "stop.restart_command_also" : "stop.restart_command") : launch?.shortcut ? "stop.restart_file_also" : "stop.restart_file")),
    launch?.command || launch?.file ? h("code", { class: "stop-path" }, launch.command ?? launch.file) : null,
    h("p", { class: "hint" }, t("stop.close_tab")))));
  document.title = `${t("stop.done_title")} · ${appName}`;
  // В программе Liver «Всё» закрывает и её саму: агентов больше нет, окну показывать нечего.
  // Переход на /liver-quit перехватывает программа (desktop/main.mjs); в браузере его нет.
  if (agents && !left && IN_LIVER_APP) setTimeout(() => location.assign("/liver-quit"), 1500);
}
let stopped = false;

// Живые части перерисовываются без перестройки форм: на странице агента
// обновляется только блок состояния, на обзоре — таблица и полосы, но не поиск и фильтры.
function rerenderLive() {
  const path = (location.hash.slice(1) || "/").split("?")[0];
  if (path === "/") { if (document.getElementById("dash")) updateDashboard(); else render(); return; }
  const live = document.getElementById("agent-live");
  if (live && live.dataset.key) replaceLiveBlock(live, agentLiveBlock(live.dataset.key));
}

/**
 * Блок «Сейчас» на странице агента обновляется по опросу статуса. Чтобы страница не
 * прыгала и кнопки ниже не уезжали из-под курсора: тот же вид — не трогаем; человек
 * работает внутри блока (выбирает модель) — не трогаем; иначе меняем, не давая блоку
 * стать ниже прежнего, пока человек на странице.
 */
function replaceLiveBlock(old, next) {
  if (old.contains(document.activeElement) && document.activeElement !== document.body) return false;
  next.style.minHeight = old.style.minHeight;
  if (old.outerHTML === next.outerHTML) return false;
  const floor = Math.max(old.offsetHeight, parseFloat(old.style.minHeight) || 0);
  if (floor) next.style.minHeight = `${floor}px`;
  old.replaceWith(next);
  return true;
}

function agentLiveBlock(key) {
  const entry = fleetAgent(key);
  const agent = state.agents.find((a) => a.key === key);
  const running = fleet?.supervisor.running;
  // Модель здесь не выбирается: выбор один — в «Основном» (agentSettingsCard).
  const log = h("button", { class: "small", type: "button", "data-act": "log", onclick: () => openLog(key, agent?.purpose ?? key) }, t("log.title_short"));
  return h("div", { class: "card live", id: "agent-live", "data-key": key },
    h("h2", {}, t("agent.live.title")),
    h("div", { class: "row" }, statusBadge(entry, { stale: !running }),
      h("span", { class: "muted" }, [sinceText(entry), entry?.lastActivity ? t("agent.live.last_message", { ago: ago(entry.lastActivity) }) : ""].filter(Boolean).join(" · ")),
      entry?.memoryMb ? h("span", { class: "muted" }, t("agent.live.memory", { mb: entry.memoryMb })) : null),
    entry && stateOf(entry.state)?.hint ? h("p", { class: "hint" }, stateOf(entry.state).hint) : null,
    running ? h("div", { class: "actions" }, ...cardActions(entry, agent && !agent.enabled),
      AgentDash.wakeOffered(entry, engineCaps(agent?.engine)) ? actionButton("wake", key) : null, log) :
      [h("p", { class: "hint" }, fleet?.supervisor.message ?? ""), h("div", { class: "actions" }, log)]);
}

// --- Агент ------------------------------------------------------------------
function field(label, control, hint) {
  return h("div", { class: "field" }, h("label", {}, label, hint ? h("span", { class: "hint" }, " — ", hint) : null), control);
}

function modelSelect(value, name = "defaultModel", engine = "claude") {
  const list = modelsFor(engine);
  // Модель вне списка (кэш Codex обновился, модель из реестра) — тоже вариант:
  // иначе форма молча подменила бы её первой из списка при сохранении.
  const options = list.some((m) => m.id === value) || !value ? list : [{ id: value, label: value }, ...list];
  return h("select", { name }, options.map((m) => h("option", { value: m.id, selected: m.id === value }, m.label)));
}

/** Выбор из значений: на виду — подпись словами, сырое значение — в подсказке варианта. */
function optionSelect(name, values, labels, value) {
  return h("select", { name }, values.map((v) => h("option", { value: v, selected: v === value, title: v }, labels?.[v] ?? v)));
}

function checkbox(name, checked, text, hint) {
  return h("div", { class: "field" }, h("label", {}, h("input", { type: "checkbox", name, checked, style: "width:auto;margin-right:8px" }),
    text, hint ? h("span", { class: "hint" }, ` — ${hint}`) : null));
}

/** Поля агента Codex: как он думает. Глубины рассуждений нет у модели этой машины (efforts: []). */
function codexRunFields(agent) {
  const efforts = engineCaps(agent.engine || "codex")?.efforts ?? state.codex.efforts;
  return [
    h("div", { class: "two" },
      efforts.length ? field(t("codex.effort"), optionSelect("effort", efforts, effortLabels(), agent.effort || "high")) : null,
      field(t("codex.approvals"), optionSelect("approvalPolicy", state.codex.approvalPolicies, approvalLabels(), agent.approvalPolicy || "never"))),
  ];
}

/** Поля агента Codex: что ему можно — песочница и есть изоляция проектов. */
function codexIsolationFields(agent) {
  return [
    field(t("codex.sandbox"), optionSelect("sandbox", state.codex.sandboxes, sandboxLabels(), agent.sandbox || "workspace-write"),
      t("codex.sandbox_hint")),
    checkbox("networkAccess", agent.networkAccess === true, t("codex.network"), t("codex.network_hint")),
    checkbox("allowNoIsolation", agent.allowNoIsolation === true, t("codex.allow_no_isolation"),
      t("codex.allow_no_isolation_hint")),
  ];
}

/** Все поля агента Codex — форма заведения. На странице агента они разнесены по карточкам. */
function codexFields(agent) {
  return [...codexRunFields(agent), ...codexIsolationFields(agent)];
}

/** Не поднимется из-за изоляции: без песочницы и без разрешения, или проверка при старте не прошла. */
function codexIsolationBlocked(agent) {
  const noSandbox = state.projects.length > 1 && agent.sandbox === "danger-full-access" && !agent.allowNoIsolation;
  return noSandbox || agent.bridge?.isolation?.ok === false;
}

function codexFieldValues(f) {
  return {
    effort: f.get("effort") ?? undefined, sandbox: f.get("sandbox"), approvalPolicy: f.get("approvalPolicy"),
    networkAccess: f.get("networkAccess") === "on", allowNoIsolation: f.get("allowNoIsolation") === "on",
  };
}

/**
 * Изоляция проекта: что она значит для агента (последствиями, а не терминами) и
 * настройки, которые её задают, — в одной карточке. Раньше карточка говорила «не
 * поднимется, выберите песочницу», а сам выбор жил в другой карточке выше: человек
 * видел проблему и не видел, где её решить (11.11.2026).
 */
/** Работа в Chrome владельца (claude --chrome через расширение «Claude»). */
function browserCard(agent) {
  const perChat = agent.chatRouting?.mode === "per-chat";
  const save = async (on, button) => {
    if (on && !confirm(t("browser.enable_confirm"))) return;
    button.disabled = true;
    try {
      await withCode(() => api("PATCH", `/api/agents/${agent.id}`, { browser: on }));
      await refresh(); render();
      toast(t("agent.saved_after_restart"));
    } catch (error) { toast(error.message, true); button.disabled = false; }
  };
  return h("div", { class: "card", id: "agent-browser" }, h("h2", {}, t("browser.title")),
    h("p", { class: "hint" }, t("browser.hint")),
    agent.browser
      ? h("div", { class: "callout" }, h("strong", {}, t("browser.on")), perChat
        ? ` ${t("browser.on_per_chat")}`
        : ` ${t("browser.on_note")}`)
      : null,
    h("div", { class: "actions" }, agent.browser
      ? h("button", { type: "button", onclick: (e) => save(false, e.currentTarget) }, t("browser.disable"))
      : h("button", { type: "button", class: "primary", onclick: (e) => save(true, e.currentTarget) }, t("browser.enable"))));
}

function codexIsolationCard(agent) {
  const save = async (changes, button) => {
    if (button) button.disabled = true;
    try {
      await withCode(() => api("PATCH", `/api/agents/${agent.id}`, changes));
      await refresh(); render();
      toast(t("agent.saved_next_start"));
    } catch (error) { toast(error.message, true); if (button) button.disabled = false; }
  };
  const card = h("form", { class: "card", onsubmit: (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    save({ sandbox: f.get("sandbox"), networkAccess: f.get("networkAccess") === "on", allowNoIsolation: f.get("allowNoIsolation") === "on" }, e.submitter);
  } }, h("h2", {}, t("isolation.title")));
  card.id = "agent-isolation";
  const multi = state.projects.length > 1;
  if (!multi) card.append(h("p", { class: "hint" }, t("isolation.single_project")));
  else if (agent.sandbox === "danger-full-access") {
    card.append(h("div", { class: "callout danger" }, h("strong", {}, agent.allowNoIsolation ? t("isolation.no_sandbox_allowed_title") : t("isolation.no_sandbox_blocked_title")),
      agent.allowNoIsolation ? t("isolation.no_sandbox_allowed_text") : t("isolation.no_sandbox_blocked_text"),
      agent.allowNoIsolation ? null : h("div", { class: "actions" }, h("button", { type: "button", class: "primary", onclick: (e) => save({ sandbox: "workspace-write" }, e.currentTarget) }, t("isolation.enable_sandbox")))));
  } else {
    // Суть — одной строкой; как именно это устроено — под «Подробнее».
    card.append(h("p", { class: "hint" }, t("isolation.summary")),
      h("details", { class: "tech" }, h("summary", {}, t("common.details")), h("ul", {},
        h("li", {}, t("isolation.rule_write")),
        h("li", {}, t("isolation.rule_tokens")),
        h("li", {}, t("isolation.rule_read")))));
  }
  const check = agent.bridge?.isolation;
  if (check) {
    card.append(check.ok
      ? h("p", { class: "hint" }, t("isolation.check_ok", { count: check.checked }))
      : h("div", { class: "callout danger" }, h("strong", {}, t("isolation.check_failed")), t("isolation.check_failed_text"),
        // Чинится новым запуском; технические подробности — свёрнуты.
        fleet?.supervisor.running ? h("div", { class: "actions" }, actionButton(isAlive(fleetAgent(agent.key)) ? "restart" : "start", agent.key, { primary: true })) : null,
        h("details", {}, h("summary", {}, t("isolation.check_details")), h("p", { class: "mono" }, check.problems.join("; ")))));
  }
  card.append(...codexIsolationFields(agent), h("div", { class: "actions" }, h("button", {}, t("isolation.save"))));
  return card;
}

/** Как называть движок в «Кто отвечает»: облако — с пометкой «облако». */
function engineTitle(id) {
  return engineCaps(id)?.modelSource === "api" ? t("deepseek.engine_label") : kindLabel(id);
}
/** Что за движок — те же пояснения, что в мастере. */
function engineNote(id) {
  const caps = engineCaps(id);
  if (caps?.modelSource === "api") return t("wizard.engine.deepseek_note", { model: state.deepseek?.label ?? "" });
  if (caps?.modelSource === "installed") {
    const model = state.localModels?.models?.[0]?.label ?? "";
    return model ? `${t("wizard.engine.local_note")} ${t("wizard.engine.local_model", { model })}` : t("wizard.engine.local_note");
  }
  return caps?.harness === "codex" ? t("wizard.engine.codex_note") : t("wizard.engine.claude_note");
}
/** Модель по умолчанию у движка: та, что стоит (эта машина), выбранная в настройках (DeepSeek) или из таблицы. */
function engineDefaultModel(id) {
  const source = engineCaps(id)?.modelSource;
  if (source === "installed") return state.localModels?.models?.[0]?.id ?? "";
  if (source === "api") return state.deepseek?.model ?? "";
  return state.defaultModels?.[id] ?? "";
}

/**
 * «Кто отвечает»: перевести агента на другой движок (POST /api/agents/<id>/engine,
 * console-core/engine-switch.mjs). Варианты — все движки таблицы (AgentDash.engineSwitchTargets);
 * модель этой машины и DeepSeek — с теми же условиями, что в мастере: на Windows — предупреждение
 * и «Понимаю…», DeepSeek — галочка согласия на этого агента. Код 2FA спрашивает withCode.
 */
function engineSwitchCard(agent) {
  const card = h("div", { class: "card", id: "agent-engine", "data-card": "engine" });
  const pick = { engine: "", model: "", localRisk: false, cloudConsent: false, error: "", busy: false };
  const windows = state.localModels?.platform === "win32";
  const settings = () => h("a", { href: "#/settings" }, t("nav.settings"));
  const choose = (id) => {
    if (pick.engine === id) return;
    Object.assign(pick, { engine: id, model: engineDefaultModel(id), localRisk: false, cloudConsent: false, error: "" });
    draw();
  };
  const submit = async () => {
    const problem = AgentDash.engineSwitchProblem(pick, { localNeedsConsent: windows, accounts });
    if (problem) { pick.error = problem; draw(); return; }
    if (!confirm(t("agent.engine.confirm", { name: agent.purpose, target: engineTitle(pick.engine) }))) return;
    pick.busy = true; pick.error = ""; draw();
    try {
      const body = { engine: pick.engine, model: pick.model, ...(engineCaps(pick.engine)?.modelSource === "api" ? { consent: pick.cloudConsent === true } : {}) };
      const result = await withCode(() => api("POST", `/api/agents/${agent.id}/engine`, body));
      await refresh(); render(); toast(result.message);
    } catch (error) {
      pick.busy = false; pick.error = error.message; draw();
      toast(error.message, true);
    }
  };
  function details() {
    if (!pick.engine) return [];
    const caps = engineCaps(pick.engine);
    const model = modelSelect(pick.model, "model", pick.engine);
    model.addEventListener("change", (e) => { pick.model = e.target.value; });
    if (!pick.model) pick.model = model.value;
    const box = (key, field, text) => h("label", { class: "wz-consent", "data-consent": key },
      h("input", { type: "checkbox", checked: pick[field] === true, onchange: (e) => { pick[field] = e.target.checked; pick.error = ""; } }), ` ${text}`);
    return [
      field(t("agent.engine.model"), model),
      caps?.modelSource === "api" ? h("p", { class: "wz-warn", "data-warn": "cloud" }, t("deepseek.consent.agent_text")) : null,
      caps?.modelSource === "api" ? box("cloud", "cloudConsent", t("deepseek.consent.agent_box")) : null,
      caps?.modelServer && windows ? h("p", { class: "wz-warn", "data-warn": "windows" }, t(caps.modelSource === "api" ? "deepseek.windows.wizard" : "local.windows.wizard")) : null,
      caps?.modelServer && windows ? box("windows", "localRisk", t("local.windows.consent")) : null,
    ];
  }
  function draw() {
    const targets = AgentDash.engineSwitchTargets(agent.engine, { localModels: state.localModels, deepseek: state.deepseek });
    const open = targets.filter((x) => x.available);
    card.replaceChildren(...[
      h("h2", {}, t("agent.engine.title")),
      h("p", { class: "hint" }, t("agent.engine.hint", { engine: engineTitle(agent.engine) })),
      h("p", { class: "hint", "data-engine": "carry" }, t("agent.engine.carry", { messages: state.handoverMessages ?? 30 })),
      h("div", { class: "wz-label" }, t("agent.engine.pick")),
      h("div", { class: "choices", role: "radiogroup", "aria-label": t("agent.engine.pick") },
        open.map((x) => choice({ selected: pick.engine === x.id, title: engineTitle(x.id), note: engineNote(x.id), onpick: () => choose(x.id) }))),
      ...targets.filter((x) => !x.available).map((x) => h("p", { class: "wz-note", "data-off": x.id }, tNodes(`agent.engine.${x.reason}`, { settings: settings() }))),
      ...details(),
      pick.error ? h("p", { class: "wz-error", role: "alert" }, pick.error) : null,
      h("div", { class: "actions" }, h("button", { type: "button", class: "primary", "data-act": "switch-engine", disabled: pick.busy || !pick.engine, onclick: submit },
        pick.busy ? t("agent.engine.busy") : t("agent.engine.button")),
        // Серая кнопка без пояснения непонятна: пока ничего не выбрано — сказать, что выбрать.
        pick.engine ? null : h("span", { class: "hint", "data-engine": "pick-first" }, t("agent.engine.pick_problem"))),
    ].filter(Boolean));
  }
  draw();
  return card;
}

function projectSelect(value) {
  // Название проекта — на виду, его id — в подсказке варианта.
  return h("select", { name: "project" }, state.projects.map((p) => h("option", { value: p.id, selected: p.id === value, title: p.id }, p.name || p.id)));
}

/**
 * Заголовок страницы агента: название, под ним — проект и подписка. Id, папка агента, движок
 * и id модели не стираются, а лежат под свёрнутым «Подробнее» с «Копировать» (правило владельца).
 */
function agentHead(agent) {
  const project = state.projects.find((p) => p.id === agent.project);
  const tech = techDetails([
    [t("agent.tech.id"), agent.id], [t("agent.tech.folder"), agent.stateDir],
    [t("agent.tech.engine"), agent.engine], [t("agent.tech.model"), agent.model || agent.defaultModel],
  ], t("common.details"), `agent-head:${agent.id}`);
  tech.classList.add("agent-tech");
  return [h("h1", {}, agent.purpose),
    h("p", { class: "lead agent-lead" }, [project?.name || agent.project, engineTitle(agent.engine)].filter(Boolean).join(" · ")), tech];
}

/**
 * Полоса разделов под заголовком: страница длинная (до десятка карточек). Кнопки, а не ссылки:
 * адрес страницы — маршрут (#/agent/<id>), якорь в нём сломал бы его. Раздел без карточки
 * (у движка его нет) в полосу не попадает.
 */
function agentSectionNav(cards) {
  const labels = {
    "agent-live": t("agent.nav.live"), "agent-settings": t("agent.nav.main"), "agent-isolation": t("agent.nav.isolation"),
    "agent-chats": t("agent.nav.chats"), "agent-browser": t("agent.nav.browser"), "agent-timers": t("agent.nav.timers"),
    "agent-prompt": t("agent.nav.role"), "agent-token": t("agent.nav.bot"), access: t("agent.nav.access"),
    "agent-engine": t("agent.nav.engine"), "agent-danger": t("agent.nav.danger"),
  };
  const nav = h("nav", { class: "sec-nav", "aria-label": t("agent.nav.label") },
    cards.filter((c) => labels[c.id]).map((c) => h("button", { type: "button", class: "small ghost", "data-to": c.id,
      onclick: () => document.getElementById(c.id)?.scrollIntoView({ block: "start", behavior: "smooth" }) }, labels[c.id])));
  // Полоса переносится на вторую и третью строку при любой ширине: её высота — в --sec-nav-h,
  // от неё отступ карточки при прокрутке (scroll-margin-top, style.css). Полоса на странице одна:
  // прежнюю наблюдать незачем.
  secNavObserver.disconnect();
  secNavObserver.observe(nav);
  return nav;
}
const secNavObserver = new ResizeObserver((entries) => {
  const box = entries.at(-1)?.borderBoxSize?.[0];
  // Снятая со страницы полоса сообщает высоту 0 — та ничего не значит.
  if (box?.blockSize > 0) document.documentElement.style.setProperty("--sec-nav-h", `${Math.ceil(box.blockSize)}px`);
});

/**
 * «Основное»: название, описание, модель, проект, включён ли. Модель — здесь и только здесь.
 * У Claude она меняется сразу: живого агента действие «model» перезапускает с тем же разговором
 * (panel/launch-all.ps1); у остальных — со следующего запуска. Сохраняет одна кнопка.
 */
function agentSettingsCard(agent) {
  const caps = engineCaps(agent.engine);
  const codex = caps?.harness === "codex";
  const live = caps?.liveModelSwitch === true;
  const current = live ? agent.model || agent.defaultModel : agent.defaultModel;
  const modelHint = caps?.modelSource === "api" ? t("deepseek.here") : caps?.modelServer ? t("local.here")
    : live ? t("agent.model_live_hint") : t("agent.model_next_start");
  return h("form", { class: "card", id: "agent-settings", onsubmit: async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const model = f.get("defaultModel");
    const switchLive = live && model !== current && fleet?.supervisor.running && isAlive(fleetAgent(agent.key));
    const button = e.submitter;
    if (button) button.disabled = true;
    try {
      await withCode(() => api("PATCH", `/api/agents/${agent.id}`, {
        purpose: f.get("purpose"), role: f.get("role"), project: f.get("project"), enabled: f.get("enabled") === "on",
        ...(switchLive || model === current ? {} : { defaultModel: model }),
        ...(codex ? { ...(f.has("effort") ? { effort: f.get("effort") } : {}), approvalPolicy: f.get("approvalPolicy") } : {}),
      }));
      if (switchLive) await runAction("model", agent.key, model);
      else toast(codex ? t("agent.saved_next_start") : t("agent.saved"));
      await refresh(); render();
    } catch (error) { toast(error.message, true); if (button) button.disabled = false; }
  } },
  h("h2", {}, t("agent.main.title")),
  h("div", { class: "two" },
    field(t("agent.name"), h("input", { name: "purpose", value: agent.purpose, required: true })),
    field(t("agent.role_short"), h("input", { name: "role", value: agent.role }))),
  h("div", { class: "two" },
    field(t("agent.model"), modelSelect(current, "defaultModel", agent.engine), modelHint),
    field(t("dash.col.project"), projectSelect(agent.project), t("agent.project_hint"))),
  checkbox("enabled", agent.enabled, t("agent.enabled"), t("agent.enabled_hint")),
  codex ? codexRunFields(agent) : null,
  h("div", { class: "actions" }, h("button", { class: "primary" }, t("common.save"))));
}

/** «Роль агента»: инструкция, которую агент читает при запуске; «Сохранить и перезапустить» — чтобы заработала сразу. */
function agentPromptCard(agent, prompt) {
  const box = h("textarea", { name: "prompt", spellcheck: "false" });
  box.value = prompt;
  const save = async (restart, button) => {
    button.disabled = true;
    try {
      await withCode(() => api("PUT", `/api/agents/${agent.id}/prompt`, { prompt: box.value }), "guard.instruct_code_prompt");
      // Перезапуск — только живому: остановленного «Сохранить и перезапустить» не поднимает.
      // Не перезапустили — сказать почему: служба не работает или агент и так не запущен.
      const alive = isAlive(fleetAgent(agent.key));
      if (restart && fleet?.supervisor.running && alive) await runAction("restart", agent.key);
      else if (restart && !fleet?.supervisor.running) toast(t("agent.prompt.saved_no_service"), true);
      else if (restart && !alive) toast(t("agent.prompt.saved_not_running"));
      else toast(t("agent.prompt.saved"));
    } catch (error) { toast(error.message, true); }
    finally { button.disabled = false; }
  };
  return h("form", { class: "card", id: "agent-prompt", onsubmit: (e) => { e.preventDefault(); save(false, e.submitter ?? e.target.querySelector("button")); } },
    h("h2", {}, t("agent.prompt.title")), h("p", { class: "hint" }, t("agent.prompt.hint")), box,
    h("div", { class: "actions" }, h("button", { class: "primary" }, t("agent.prompt.save")),
      h("button", { type: "button", "data-act": "save-restart", onclick: (e) => save(true, e.currentTarget) }, t("agent.prompt.save_restart"))));
}

/**
 * «Бот Telegram»: через какого бота агент отвечает (@имя — getMe по сохранённому токену,
 * GET /api/agents/<id>/bot), «Заменить бота». Поле токена — под свёрнутым «Заменить токен»;
 * токена нет — поле на виду и одна кнопка «Подключить бота».
 */
function agentTokenCard(agent) {
  const input = h("input", { type: "password", name: "token", autocomplete: "off", spellcheck: "false", placeholder: "123456789:AA…" });
  const who = h("p", { class: "bot-who", "data-bot": "" }, agent.tokenSet ? t("agent.token.bot_set") : t("agent.token.missing_hint"));
  const submit = h("button", { class: agent.tokenSet ? "" : "primary" }, agent.tokenSet ? t("agent.token.replace_bot") : t("agent.token.save"));
  const form = h("form", { class: "card", id: "agent-token", onsubmit: async (e) => {
    e.preventDefault();
    submit.disabled = true;
    try { await withCode(() => api("PUT", `/api/agents/${agent.id}/token`, { token: input.value })); input.value = ""; await refresh(); render(); toast(t("agent.token.saved")); }
    catch (error) { toast(error.message, true); submit.disabled = false; }
  } }, h("h2", {}, t("agent.token.title")), who);
  const fields = [h("div", { class: "inline" }, input, submit), h("p", { class: "hint" }, t("agent.token.set_hint"))];
  if (agent.tokenSet) {
    form.append(h("details", { class: "extra bot-replace" }, h("summary", {}, t("agent.token.replace_token")),
      h("p", { class: "hint" }, t("agent.token.replace_hint")), ...fields));
    // Имя бота — у самого Telegram; нет связи — остаётся «Бот подключён».
    api("GET", `/api/agents/${encodeURIComponent(agent.id)}/bot`).then((bot) => {
      if (bot?.ok && bot.username) {
        const link = h("a", { href: `https://t.me/${encodeURIComponent(bot.username)}`, target: "_blank", rel: "noopener" }, `@${bot.username}`);
        who.replaceChildren(...tNodes("agent.token.bot_is", { bot: link }));
      } else if (bot?.ok === false && bot.error) {
        who.replaceChildren(h("span", { class: "warn" }, bot.error));
      }
    }).catch(() => {});
  } else form.append(...fields);
  return form;
}

/** «Опасные действия» — последней: убрать агента из панели (файлы остаются на диске). */
function agentDangerCard(agent) {
  return h("div", { class: "card danger-zone", id: "agent-danger" }, h("h2", {}, t("agent.danger.title")),
    h("p", {}, h("strong", {}, t("agent.remove.title"))),
    h("p", { class: "hint" }, t("agent.remove.hint")),
    h("div", { class: "actions" }, h("button", { type: "button", class: "danger", onclick: async () => {
      if (!confirm(t("agent.remove.confirm", { name: agent.purpose }))) return;
      try { await api("DELETE", `/api/agents/${agent.id}`); await refresh(); toast(t("agent.remove.done")); navigate("/"); }
      catch (error) { toast(error.message, true); }
    } }, t("agent.remove.button"))));
}

async function viewAgent(id) {
  const agent = state.agents.find((a) => a.id === id);
  if (!agent) return [h("p", {}, `${t("agent.not_found")} `), h("a", { href: "#/" }, t("agent.to_overview"))];
  const { prompt } = await api("GET", `/api/agents/${id}/prompt`);
  const codex = engineCaps(agent.engine)?.harness === "codex";
  const settings = agentSettingsCard(agent);
  const extras = [...(codex ? [codexIsolationCard(agent)] : []), ...(engineCaps(agent.engine)?.groups ? [chatsCard(agent)] : []), ...(codex ? [] : [browserCard(agent)])];
  // Изоляция, из-за которой агент не стартует, — первое, что нужно человеку: сразу под «Сейчас».
  const top = codex && codexIsolationBlocked(agent)
    ? [agentLiveBlock(agent.key), extras[0], settings, ...extras.slice(1)]
    : [agentLiveBlock(agent.key), settings, ...extras];
  // «Кто отвечает»: тот же бот, люди, роль и история чата; разговор начинается заново.
  const cards = [...top, timersCard(agent), agentPromptCard(agent, prompt), agentTokenCard(agent), accessCard(agent), engineSwitchCard(agent), agentDangerCard(agent)];
  return [overviewBackLink(), ...agentHead(agent), agentSectionNav(cards), ...cards];
}

// --- Таймеры панели -------------------------------------------------------------
// Страница «Таймеры», блок на странице агента, окно таймера и «Расписание» — timers.js.

/**
 * Имена людей доступа, которые панель знает: свой id владельца — «Вы», остальные — подпись их
 * лички с ботом у «сессии на чат» (чат dm-<id>, подпись — @имя из Telegram). Неизвестный — только id.
 */
function knownPeople(agent) {
  const names = new Map();
  for (const chat of fleetAgent(agent.key)?.chats ?? []) {
    const m = /^dm-(\d+)$/.exec(String(chat.key ?? ""));
    // Роутер помнит у лички имя пользователя Telegram без «@» (router.mjs, labels).
    if (m && chat.label) names.set(m[1], String(chat.label).startsWith("@") ? String(chat.label) : `@${chat.label}`);
  }
  if (state.guard?.ownerUserId) names.set(String(state.guard.ownerUserId), t("access.you_name"));
  return names;
}

function accessCard(agent) {
  const card = h("div", { class: "card", id: "access" });
  const draw = (access) => {
    card.replaceChildren();
    card.append(h("h2", {}, t("access.title")));
    if (!access.ok) { card.append(h("div", { class: "callout danger" }, access.error)); return; }
    card.append(h("div", { class: "callout" }, h("strong", {}, t("access.full_rights")),
      t("access.full_rights_text")));
    const risks = new Set(access.risks ?? []);
    for (const warning of access.warnings) card.append(h("div", { class: risks.has(warning) ? "callout danger" : "callout" }, warning));

    const call = async (method, path, body) => {
      try {
        draw(await withCode(() => api(method, `/api/agents/${agent.id}/access${path}`, body)));
        await refresh();
        if (state.guard.enrolled) toast(t("access.saved"));
      }
      catch (error) { toast(error.message, true); await refresh().then(() => draw(state.agents.find((a) => a.id === agent.id)?.access ?? access)).catch(() => {}); }
    };

    // Второй фактор: без него список не меняется, а изменение в обход панели
    // показывается здесь с выбором «одобрить» (код) или «отменить» (без кода).
    const guard = access.guard;
    if (!state.guard.enrolled) {
      card.append(h("div", { class: "callout danger banner" }, h("div", { class: "banner-text" }, h("strong", {}, t("access.no_guard_title")),
        h("span", {}, t("access.no_guard_text")), guardCliDetails()), enrollButton()));
    } else if (guard?.approve) {
      // Кнопка «Одобрить» одобряет ровно перечисленное ниже: сервер получает
      // отпечаток показанного и откажет, если с тех пор список изменился.
      const pending = guard.approve.source === "pending";
      const title = pending
        ? t("access.guard.pending")
        : {
          drift: t("access.guard.drift"),
          unapproved: t("access.guard.unapproved"),
          tampered: t("access.guard.tampered"),
          narrowed: t("access.guard.narrowed"),
        }[guard.state];
      const quiet = guard.state === "narrowed" && !pending;
      card.append(h("div", { class: quiet ? "callout" : "callout danger" }, h("strong", {}, title),
        guard.approve.changes.length ? h("ul", {}, guard.approve.changes.map((c) => h("li", {}, c))) : null,
        pending && guard.state === "drift" ? h("p", { class: "hint" }, t("access.guard.also_in_file", { changes: guard.changes.join("; ") })) : null,
        quiet ? null : h("div", { class: "actions" },
          h("button", { type: "button", onclick: () => call("POST", "/approve", { expect: guard.approve.hash }) }, t("access.guard.approve")),
          pending || guard.state === "drift" ? h("button", { type: "button", class: "danger", onclick: () => call("POST", "/revert") }, pending ? t("access.guard.discard") : t("access.guard.revert")) : null)));
    }

    const caps = engineCaps(agent.engine);
    // Политики лички — те, что движок умеет (у Codex нет спаривания).
    const policyLabels = { allowlist: t("access.policy.allowlist"), pairing: t("access.policy.pairing"), disabled: t("access.policy.disabled") };
    const policies = (caps?.dmPolicies ?? []).map((p) => [p, policyLabels[p] ?? p]);
    card.append(field(t("access.dm"), h("select", { onchange: (e) => call("PUT", "/dm-policy", { policy: e.target.value }) },
      policies.map(([v, label]) => h("option", { value: v, selected: v === access.dmPolicy }, label))),
      caps?.pairing ? null : t("access.dm_codex_hint")));

    // Свой id владельца (задан при включении защиты) подставляется, пока в списке никого нет.
    const ownerId = state.guard?.ownerUserId && !access.allowFrom.length ? state.guard.ownerUserId : "";
    const userInput = h("input", { name: "userId", placeholder: t("access.user_placeholder"), inputmode: "numeric", value: ownerId });
    const names = knownPeople(agent);
    const addUser = () => {
      const userId = userInput.value.trim();
      // Не число — сказать словами сразу, не спрашивая код и сервер.
      if (!AgentDash.isTelegramId(userId)) { toast(t("wizard.problem.user_digits"), true); return; }
      call("POST", "/users", { userId });
    };
    card.append(h("label", {}, t("access.dm_allowed")),
      // Человек — именем, когда оно известно («Вы», «@имя» из его лички с ботом); id — рядом, приглушённо.
      h("div", { class: "chips people" }, access.allowFrom.length ? access.allowFrom.map((u) => h("span", { class: "chip person", title: u },
        names.get(u) ? [h("span", { class: "person-name" }, names.get(u)), " ", h("span", { class: "person-id" }, u)] : u,
        h("button", { type: "button", title: t("access.remove_user"), "aria-label": `${t("access.remove_user")}: ${names.get(u) ?? u}`, onclick: () => call("DELETE", `/users/${u}`) }, "×"))) : h("span", { class: "hint" }, t("access.nobody"))),
      h("div", { class: "inline", style: "margin:8px 0 4px" }, userInput,
        h("button", { type: "button", "data-act": "add-user", onclick: addUser }, t("access.add"))),
      h("p", { class: "hint", style: "margin:0 0 18px" }, t("access.userinfobot")));

    // Движок без групп (Codex) — дальше рисовать нечего.
    if (!caps?.groups) {
      if (access.pendingCount) card.append(h("p", { class: "hint" }, t("access.pending_pairings", { count: access.pendingCount })));
      return;
    }
    card.append(h("label", {}, t("access.groups")));
    // Режим приватности бота: в группе он видит только упоминания и ответы на свои сообщения.
    if (agent.bridge?.groupPrivacy && access.groups.length) card.append(h("p", { class: "hint" }, t("access.group.privacy_mode")));
    // Группа на паузе петли ботов (мост Codex): ответы агента туда не уходят — сказать почему.
    for (const p of agent.bridge?.groupPauses ?? []) {
      card.append(h("p", { class: "callout" }, t("access.group.loop_paused", { chat: p.chat }),
        p.droppedAt ? ` ${t("access.group.loop_dropped", { at: new Date(p.droppedAt).toLocaleString(uiLocale()) })}` : ""));
    }
    if (access.groups.length) {
      card.append(h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, t("access.group.number")), h("th", {}, t("access.group.mention_only")), h("th", {}, t("access.group.who_commands")), h("th", {}))),
        h("tbody", {}, access.groups.map((g) => h("tr", {},
          h("td", { class: "mono" }, g.id),
          h("td", {}, g.requireMention ? t("common.yes") : h("span", { class: "pill danger" }, t("common.no"))),
          h("td", { class: "mono" }, g.allowFrom.length ? g.allowFrom.join(", ") : h("span", { class: "pill danger" }, t("access.group.anyone"))),
          h("td", {}, h("button", { type: "button", class: "small danger", onclick: () => call("DELETE", `/groups/${g.id}`) }, t("common.remove"))))))));
    } else card.append(h("p", { class: "hint" }, t("access.no_groups")));
    // Группы, где бот есть, но их нет в списке (console-core/seen-groups.mjs; отмечает тот, кто
    // слушает Telegram за агента, у любого движка). «Разрешить» — то же добавление группы, что и
    // форма ниже («только по упоминанию», командуют те же, что в личке), и тоже под код 2FA.
    if (access.seenGroups?.length) {
      card.append(h("label", {}, t("access.seen.title")), h("p", { class: "hint" }, t("access.seen.hint")),
        h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, t("access.seen.group")), h("th", {}, t("access.group.number")), h("th", {}, t("access.seen.last")), h("th", {}))),
          h("tbody", {}, access.seenGroups.map((g) => h("tr", {},
            h("td", {}, g.title || "—"),
            h("td", { class: "mono" }, g.id),
            h("td", {}, new Date(g.lastSeen).toLocaleString(uiLocale())),
            h("td", {}, h("button", { type: "button", class: "small", disabled: !state.guard.enrolled, onclick: () => call("PUT", `/groups/${encodeURIComponent(g.id)}`, { requireMention: true }) }, t("access.seen.allow"))))))));
    }
    // Агент Claude в общем режиме: группы делят сессию с личкой владельца — посоветовать
    // «сессию на чат» (пометки таймеров и писем — не граница, docs/БЕЗОПАСНОСТЬ.md).
    // Что в общем режиме бывает с таймерами, письмами и расписаниями при сообщениях группы — по
    // движку (engines.json, sharedGroupOrders): у Claude — пометка, у моста Codex — отказ.
    if (caps?.perChat === true && agent.chatRouting?.mode !== "per-chat") card.append(h("p", { class: "hint" }, t(caps.sharedGroupOrders === "refuse" ? "access.group.shared_hint_refuse" : "access.group.shared_hint")));

    const groupId = h("input", { placeholder: t("access.group.id_placeholder") });
    const groupUsers = h("input", { placeholder: t("access.group.users_placeholder") });
    const mention = h("input", { type: "checkbox", checked: true, style: "width:auto;margin-right:6px" });
    // Группу проще разрешить из списка выше (бот её уже видел); вписать номер руками — под «Дополнительно».
    card.append(h("details", { class: "extra group-manual" }, h("summary", {}, t("access.group.manual")),
      h("div", { class: "callout", style: "margin-top:10px" }, h("strong", {}, t("access.group.warn_title")),
        // Подтверждения «yes <код>» в чате — только у движка, где они есть (engines.json,
        // groupTextApprovals); у моста Codex риск группы — просьбы участников. Простыми словами —
        // на виду, как это устроено технически — в подсказке.
        h("span", { title: caps?.groupTextApprovals ? t("access.group.warn_text_tech") : null }, t(caps?.groupTextApprovals ? "access.group.warn_text" : "access.group.warn_text_codex")),
        h("ul", {}, h("li", {}, t("access.group.warn_mention")), h("li", {}, t("access.group.warn_trusted")), h("li", {}, t(caps?.groupTextApprovals ? "access.group.warn_dm" : "access.group.warn_per_chat")))),
      field(t("access.group.new"), groupId), field(t("access.group.who_commands_label"), groupUsers),
      h("div", { class: "field" }, h("label", {}, mention, t("access.group.mention_only_label"))),
      h("button", { type: "button", onclick: () => {
        const list = groupUsers.value.split(",").map((s) => s.trim()).filter(Boolean);
        call("PUT", `/groups/${encodeURIComponent(groupId.value.trim())}`, { requireMention: mention.checked, allowFrom: list.length ? list : undefined });
      } }, t("access.group.add"))));
    if (access.pendingCount) card.append(h("p", { class: "hint" }, t("access.pending_pairings", { count: access.pendingCount })));
  };
  draw(agent.access);
  return card;
}

// --- Новый агент: мастер по шагам ---------------------------------------------------
// Один вопрос — один экран (запрос владельца 23.11.2026: «куча форм в одном
// интерфейсе», и агентов он заводил, прося об этом другого агента). Порядок шагов и
// проверка ответов — в dash.js (AgentDash.wizardProblem), здесь только экраны.
// Черновик живёт в памяти страницы: опрос состояния мастер не перерисовывает, а
// возврат на шаг назад ничего не теряет. Токен бота в черновике — только до создания.
// Подписи — ключами словаря: словарь приходит позже, чем загружается модуль.
const WIZARD_TITLES = {
  engine: "wizard.step.engine", name: "wizard.step.name", project: "wizard.step.project", bot: "wizard.step.bot",
  access: "wizard.step.access", model: "wizard.step.model", review: "wizard.step.review",
};
const wizardTitle = (step) => (WIZARD_TITLES[step] ? t(WIZARD_TITLES[step]) : step);
const MODEL_NOTES = {
  "claude-opus-5-5": "wizard.model_note.opus",
  "claude-sonnet-5-5": "wizard.model_note.sonnet",
  "claude-fable-5-1": "wizard.model_note.fable",
};
let wizard = null;

function newWizard(params) {
  const firstProject = params.get("project") || state.projects[0]?.id || "";
  return {
    step: "engine", created: null, busy: false, promptTouched: false,
    draft: {
      engine: params.get("engine") === "codex" ? "codex" : "", purpose: "", role: "",
      project: firstProject, newProject: state.projects.length === 0, newProjectName: "",
      token: "", tokenCheck: null, users: state.guard?.ownerUserId ?? "", model: "", prompt: "", id: "", codex: {},
    },
  };
}

function wizardCtx() {
  // На Windows агент на модели этой машины — только с галочкой «понимаю» (docs/БЕЗОПАСНОСТЬ.md).
  return { projects: state.projects, accounts, localNeedsConsent: state.localModels?.platform === "win32" };
}

function viewNewAgent(params) {
  const restart = params.has("fresh") || params.has("project") || params.has("engine");
  if (!wizard || restart || wizard.created) wizard = newWizard(params);
  // Параметр одноразовый: иначе любая перерисовка (вход в аккаунт, возврат) сбросила бы черновик.
  if (restart) history.replaceState(null, "", "#/new-agent");
  const root = h("div", { class: "wz" });
  const draw = () => root.replaceChildren(...wizardScreen(draw));
  draw();
  if (!accounts) refreshAccounts().then(() => { if (wizard?.step === "engine") draw(); }).catch(() => {});
  return [root];
}

function wizardScreen(draw) {
  const { draft } = wizard;
  if (wizard.created) return wizardDone(wizard.created);
  const steps = AgentDash.WIZARD_STEPS;
  const index = steps.indexOf(wizard.step);
  const go = (step) => { wizard.step = step; wizard.error = ""; wizard.flush = null; draw(); window.scrollTo({ top: 0 }); };
  const next = async () => {
    // Вписанное, но не добавленное («Дальше» вместо «Добавить») — не теряется.
    if (wizard.flush && wizard.flush() === false) return;
    const problem = AgentDash.wizardProblem(wizard.step, draft, wizardCtx());
    if (problem) { wizard.error = problem; draw(); return; }
    if (wizard.step === "model" && !wizard.promptTouched) await fillWizardPrompt();
    go(steps[index + 1]);
  };
  const body = { engine: stepEngine, name: stepName, project: stepProject, bot: stepBot, access: stepAccess, model: stepModel, review: stepReview }[wizard.step](draw);
  const last = wizard.step === "review";
  return [
    h("div", { class: "wz-head" },
      h("h1", {}, t("nav.new_agent")),
      h("span", { class: "wz-count" }, t("wizard.step_of", { step: index + 1, total: steps.length }))),
    h("ol", { class: "wz-steps", "aria-label": t("wizard.steps") }, steps.map((s, i) => h("li", { class: i < index ? "done" : i === index ? "current" : "" },
      i < index ? h("button", { type: "button", onclick: () => go(s) }, wizardTitle(s)) : h("span", {}, wizardTitle(s))))),
    h("section", { class: "wz-card" }, ...body,
      wizard.error ? h("p", { class: "wz-error", role: "alert" }, wizard.error) : null,
      h("div", { class: "wz-foot" },
        index > 0 ? h("button", { type: "button", class: "ghost", onclick: () => go(steps[index - 1]) }, `← ${t("wizard.back")}`) : h("a", { class: "wz-cancel", href: "#/" }, t("common.cancel")),
        h("div", { class: "grow" }),
        last
          ? h("button", { type: "button", class: "primary big", disabled: wizard.busy, onclick: () => createFromWizard(draw) }, wizard.busy ? t("wizard.creating") : t("wizard.create"))
          : h("button", { type: "button", class: "primary big", onclick: next }, `${t("wizard.next")} →`))),
  ];
}

function wzQuestion(title, text) {
  return [h("h2", { class: "wz-q" }, title), text ? h("p", { class: "wz-text" }, text) : null];
}

/** Карточка выбора: кнопка с ролью radio — вся карточка кликабельна, выбор виден рамкой. */
function choice({ selected, title, note, extra, onpick, disabled, tip, engine }) {
  return h("div", { class: `choice${selected ? " on" : ""}${disabled ? " off" : ""}`, role: "radio", "aria-checked": selected ? "true" : "false", tabindex: "0", title: tip, "data-engine": engine,
    onclick: () => onpick(), onkeydown: (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); onpick(); } } },
  h("span", { class: "choice-dot", "aria-hidden": "true" }),
  h("span", { class: "choice-body" }, h("b", {}, title), note ? h("span", { class: "choice-note" }, note) : null, extra ?? null));
}

/** Имя папки из полного пути (последняя часть, и для «C:\\…» и для «/…»). */
function folderName(path) { return String(path ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || String(path ?? ""); }

/** Подписка с заглавной: «max» → «Max». */
function planName(plan) { return String(plan).charAt(0).toUpperCase() + String(plan).slice(1); }

function accountLine(kind, draw) {
  const acc = accounts?.[kind];
  if (!accounts) return h("span", { class: "choice-status" }, t("wizard.account_checking"));
  if (kind === "codex" && acc?.available === false) return h("span", { class: "choice-status warn" }, t("wizard.codex_missing"));
  if (acc?.connected) return h("span", { class: "choice-status ok" }, `✓ ${acc.plan ? t("account.connected_plan", { plan: planName(acc.plan) }) : t("account.connected")}`);
  return h("span", { class: "choice-status" }, h("span", { class: "warn" }, t("account.not_connected")), " ",
    h("button", { type: "button", class: "small primary", onclick: (e) => { e.stopPropagation(); connectAccount(kind, draw); } }, kind === "codex" ? t("account.connect_chatgpt") : t("account.connect_claude")));
}

function stepEngine(draw) {
  // Выбранное раньше, а с тех пор выключенное в «Настройках», выбранным не остаётся.
  if ({ local: !state.localModels?.enabled, deepseek: !state.deepseek?.enabled }[wizard.draft.engine]) { wizard.draft.engine = ""; wizard.draft.model = ""; }
  const pick = (engine) => { if (wizard.draft.engine !== engine) { wizard.draft.engine = engine; wizard.draft.model = ""; } wizard.error = ""; draw(); };
  return [...wzQuestion(t("wizard.engine.title"), t("wizard.engine.text")),
    h("div", { class: "choices", role: "radiogroup" },
      choice({ engine: "claude", selected: wizard.draft.engine === "claude", title: "Claude", note: t("wizard.engine.claude_note"), extra: accountLine("claude", draw), onpick: () => pick("claude") }),
      choice({ engine: "codex", selected: wizard.draft.engine === "codex", title: "ChatGPT", note: t("wizard.engine.codex_note"), extra: accountLine("codex", draw), onpick: () => pick("codex") }),
      // Модель этой машины — выбрать можно только при включённом сервере моделей, DeepSeek — когда
      // в настройках сохранён ключ и дано согласие. Иначе вариант всё равно на месте, того же
      // размера, но неактивный: почему — словами и кнопка прямо к нужной карточке «Настроек».
      // Подсказки под списком владелец не замечал и решил, что этих вариантов больше нет.
      !engineCaps("local") ? null : state.localModels?.enabled ? localChoice(draw, pick)
        : offChoice("local", t("engine.local"), t("wizard.engine.local_note"), "wizard.engine.local_off", "local-models"),
      !engineCaps("deepseek") ? null : state.deepseek?.enabled ? deepseekChoice(draw, pick)
        : offChoice("deepseek", "DeepSeek", t("wizard.engine.deepseek_note_off"), "wizard.engine.deepseek_off", "deepseek"))];
}

/** Вариант, который сейчас выбрать нельзя: виден, но выбора не ставит; кнопка — к карточке «Настроек». */
function offChoice(engine, title, note, whyKey, card) {
  return h("div", { class: "choice off", role: "radio", "aria-checked": "false", "aria-disabled": "true", "data-engine": engine },
    h("span", { class: "choice-dot", "aria-hidden": "true" }),
    h("span", { class: "choice-body" }, h("b", {}, title), h("span", { class: "choice-note" }, note),
      h("span", { class: "choice-status warn" }, t(whyKey)),
      h("span", { class: "actions" }, h("a", { class: "btn small", href: `#/settings?focus=${card}` }, t("wizard.engine.open_settings")))));
}

/** Вариант «DeepSeek»: облако, платно; галочка согласия на этого агента; на Windows — и про чтение файлов. */
function deepseekChoice(draw, pick) {
  const d = wizard.draft;
  const selected = d.engine === "deepseek";
  const stop = { onclick: (e) => e.stopPropagation(), onkeydown: (e) => e.stopPropagation() };
  const windows = wizardCtx().localNeedsConsent;
  return choice({
    engine: "deepseek", selected, title: "DeepSeek", note: t("wizard.engine.deepseek_note", { model: state.deepseek?.label ?? "" }),
    onpick: () => pick("deepseek"),
    extra: selected ? h("div", { class: "wz-local" },
      h("p", { class: "wz-warn", "data-warn": "cloud" }, t("deepseek.consent.agent_text")),
      h("label", { class: "wz-consent", ...stop },
        h("input", { type: "checkbox", name: "cloudConsent", checked: d.cloudConsent === true, onchange: (e) => { d.cloudConsent = e.target.checked; wizard.error = ""; } }),
        ` ${t("deepseek.consent.agent_box")}`),
      windows ? h("p", { class: "wz-warn", "data-warn": "windows" }, t("deepseek.windows.wizard")) : null,
      windows ? h("label", { class: "wz-consent", ...stop },
        h("input", { type: "checkbox", checked: d.localRisk === true, onchange: (e) => { d.localRisk = e.target.checked; wizard.error = ""; } }),
        ` ${t("local.windows.consent")}`) : null) : null,
  });
}

/** Вариант «Модель на этом компьютере»: что умеет и чего нет; на Windows — предупреждение и галочка. */
function localChoice(draw, pick) {
  const d = wizard.draft;
  const limits = engineCaps("local")?.turnLimits ?? {};
  const minutes = [limits.gpuSeconds, limits.cpuSeconds].filter(Number.isFinite).map((sec) => Math.round(sec / 60));
  const model = state.localModels?.models?.[0]?.label ?? "";
  const selected = d.engine === "local";
  const windows = wizardCtx().localNeedsConsent;
  const consent = windows && selected ? h("label", { class: "wz-consent", onclick: (e) => e.stopPropagation(), onkeydown: (e) => e.stopPropagation() },
    h("input", { type: "checkbox", checked: d.localRisk === true, onchange: (e) => { d.localRisk = e.target.checked; wizard.error = ""; } }),
    ` ${t("local.windows.consent")}`) : null;
  return choice({
    engine: "local", selected, title: t("engine.local"), note: model ? `${t("wizard.engine.local_note")} ${t("wizard.engine.local_model", { model })}` : t("wizard.engine.local_note"),
    onpick: () => pick("local"),
    extra: h("div", { class: "wz-local" },
      h("p", { class: "wz-note" }, t("wizard.engine.local_limits", {
        actions: limits.toolCalls ?? 12, messages: limits.telegramMessages ?? 5,
        from: Math.min(...minutes, 3), to: Math.max(...minutes, 5),
      })),
      windows ? h("p", { class: "wz-warn", "data-warn": "windows" }, t("local.windows.wizard")) : null,
      consent),
  });
}

function stepName() {
  const d = wizard.draft;
  const purpose = h("input", { class: "big", value: d.purpose, placeholder: t("wizard.name.placeholder"), maxlength: "60", oninput: (e) => { d.purpose = e.target.value; } });
  const role = h("textarea", { class: "plain", rows: "3", placeholder: t("wizard.name.role_placeholder"), oninput: (e) => { d.role = e.target.value; } });
  role.value = d.role;
  setTimeout(() => purpose.focus(), 0);
  return [...wzQuestion(t("wizard.name.title"), t("wizard.name.text")),
    h("label", { class: "wz-label" }, t("agent.name"), purpose),
    h("label", { class: "wz-label" }, t("wizard.name.role"), h("span", { class: "opt" }, t("wizard.optional")), role)];
}

function stepProject(draw) {
  const d = wizard.draft;
  const nameInput = h("input", { value: d.newProjectName, placeholder: t("project.name_placeholder"), oninput: (e) => { d.newProjectName = e.target.value; } });
  const pick = (id) => { d.project = id; d.newProject = false; wizard.error = ""; draw(); };
  return [...wzQuestion(t("wizard.project.title"), t("wizard.project.text")),
    h("div", { class: "choices", role: "radiogroup" },
      // Папка — именем, полный путь — в подсказке (правило владельца: пути с глаз долой).
      ...state.projects.map((p) => choice({ selected: !d.newProject && d.project === p.id, title: p.name, tip: p.workDir,
        note: [p.agentCount ? t("wizard.project.agents", { count: p.agentCount }) : "", p.workDir ? t("wizard.project.folder", { folder: folderName(p.workDir) }) : ""].filter(Boolean).join(" · "), onpick: () => pick(p.id) })),
      choice({ selected: d.newProject, title: t("project.new"), note: t("wizard.project.new_note"), onpick: () => { d.newProject = true; wizard.error = ""; draw(); setTimeout(() => nameInput.focus(), 0); },
        extra: d.newProject ? h("label", { class: "wz-label inset", onclick: (e) => e.stopPropagation() }, t("wizard.project.name"), nameInput) : null }))];
}

function stepBot(draw) {
  const d = wizard.draft;
  const status = h("p", { class: "wz-check" });
  const show = () => {
    const c = d.tokenCheck;
    status.className = `wz-check${c?.ok === false ? " bad" : c?.ok ? " ok" : ""}`;
    status.textContent = !c ? "" : c.pending ? t("wizard.bot.checking") : c.ok === false ? c.error
      : c.unchecked ? t("wizard.bot.unchecked")
      : `✓ ${c.name ? t("wizard.bot.found_named", { username: c.username, name: c.name }) : t("wizard.bot.found", { username: c.username })}`;
  };
  let timer = 0;
  const token = h("input", { class: "big mono", type: "password", autocomplete: "off", spellcheck: "false", value: d.token, placeholder: "123456789:AAH…",
    oninput: (e) => {
      d.token = e.target.value.trim(); d.tokenCheck = null; show(); clearTimeout(timer);
      if (!/^\d{5,12}:[A-Za-z0-9_-]{30,}$/.test(d.token)) return;
      timer = setTimeout(async () => {
        const asked = d.token;
        d.tokenCheck = { pending: true }; show();
        try { const r = await api("POST", "/api/telegram/check-token", { token: asked }); if (d.token === asked) { d.tokenCheck = r; show(); } }
        catch (error) { d.tokenCheck = null; status.textContent = error.message; }
      }, 400);
    } });
  const reveal = h("button", { type: "button", class: "small ghost", onclick: () => { token.type = token.type === "password" ? "text" : "password"; reveal.textContent = token.type === "password" ? t("wizard.bot.show") : t("wizard.bot.hide"); } }, t("wizard.bot.show"));
  show();
  void draw;
  return [...wzQuestion(t("wizard.bot.title"), t("wizard.bot.text")),
    h("ol", { class: "wz-howto" },
      h("li", {}, tNodes("wizard.bot.step_open", { bot: botFatherLink() })),
      h("li", {}, tNodes("wizard.bot.step_newbot", { cmd: h("code", {}, "/newbot") })),
      h("li", {}, tNodes("wizard.bot.step_name", { suffix: h("code", {}, "bot"), example: h("code", {}, "my_helper_bot") })),
      h("li", {}, tNodes("wizard.bot.step_token", { token: h("code", {}, "123456789:AAH…") }))),
    h("label", { class: "wz-label" }, t("wizard.bot.token_label"), h("span", { class: "inline" }, token, reveal)),
    status,
    h("p", { class: "wz-note" }, t("wizard.bot.note"))];
}

/**
 * Шаг «Кто пишет»: люди — плашками. Свой id владельца (задан при включении защиты) — плашка
 * «Вы (42)»; другие добавляются по Telegram id полем и «Добавить» (или Enter), × убирает.
 * Черновик держит список строкой через запятую — как и раньше (AgentDash.wizardUsers).
 */
function stepAccess(draw) {
  const d = wizard.draft;
  const own = String(state.guard?.ownerUserId ?? "");
  const list = AgentDash.wizardUsers(d.users);
  const set = (next) => { d.users = next.join(", "); wizard.error = ""; draw(); };
  const input = h("input", { class: "big mono", inputmode: "numeric", placeholder: "123456789", "aria-label": t("wizard.access.add_label") });
  // Вставленный список («1234, 5678» или через пробел) — все id разом; хоть один не id — ошибка, ничего не добавлено.
  const add = () => {
    const values = AgentDash.wizardUsers(input.value);
    if (!values.length) return true;
    if (!values.every(AgentDash.isTelegramId)) { wizard.error = t("wizard.problem.user_digits"); draw(); return false; }
    set([...new Set([...list, ...values])]);
    return true;
  };
  wizard.flush = add;
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(); } });
  const chip = (u) => h("span", { class: "chip person" }, u === own ? t("access.you_chip", { id: u }) : u,
    h("button", { type: "button", title: t("access.remove_user"), "aria-label": `${t("access.remove_user")}: ${u}`, onclick: () => set(list.filter((x) => x !== u)) }, "×"));
  return [...wzQuestion(t("wizard.access.title"), own && list.includes(own) ? t("wizard.access.text_own") : t("wizard.access.text")),
    h("div", { class: "chips people wz-users" }, list.length ? list.map(chip) : h("span", { class: "hint" }, t("access.nobody"))),
    h("label", { class: "wz-label" }, t("wizard.access.add_label"), h("span", { class: "inline" }, input, h("button", { type: "button", "data-act": "add-user", onclick: add }, t("access.add")))),
    h("p", { class: "wz-note" }, t("wizard.access.how_id")),
    h("p", { class: "wz-warn" }, t("wizard.access.warn")),
    engineCaps(wizard.draft.engine)?.pairing ? h("p", { class: "wz-note" }, t("wizard.access.later")) : null,
    state.guard?.enrolled ? h("p", { class: "wz-note" }, t("wizard.access.code_note")) : null];
}

function stepModel(draw) {
  const d = wizard.draft;
  const caps = engineCaps(d.engine);
  const list = modelsFor(d.engine);
  // Кэш Codex — первая модель списка; каталог панели — модель движка по умолчанию.
  if (!d.model) d.model = caps?.modelSource === "cache" ? list[0]?.id ?? "" : (list.find((m) => m.id === caps?.defaultModel) ?? list[0])?.id ?? "";
  return [...wzQuestion(t("wizard.model.title"), t("wizard.model.text")),
    h("div", { class: "choices", role: "radiogroup" }, list.map((m) => choice({ selected: d.model === m.id, title: m.label, note: MODEL_NOTES[m.id] ? t(MODEL_NOTES[m.id]) : "", onpick: () => { d.model = m.id; wizard.error = ""; draw(); } })))];
}

async function fillWizardPrompt() {
  const d = wizard.draft;
  const projectName = d.newProject ? d.newProjectName : state.projects.find((p) => p.id === d.project)?.name;
  try { d.prompt = (await api("POST", "/api/prompt-template", { purpose: d.purpose, role: d.role, projectName, engine: d.engine })).prompt; }
  catch { /* заготовку подставит сервер при создании */ }
}

function stepReview(draw) {
  const d = wizard.draft;
  const project = d.newProject ? t("wizard.review.new_project", { name: d.newProjectName }) : state.projects.find((p) => p.id === d.project)?.name ?? d.project;
  const users = AgentDash.wizardUsers(d.users);
  const own = String(state.guard?.ownerUserId ?? "");
  // Кто пишет: только владелец — «только вы»; иначе — список, где свой id — «вы».
  const who = !users.length ? t("wizard.review.nobody_yet")
    : users.length === 1 && users[0] === own ? t("wizard.review.only_you")
    : users.map((u) => (u === own ? t("access.you_name") : u)).join(", ");
  const bot = d.tokenCheck?.username ? `@${d.tokenCheck.username}` : t("wizard.review.token_pasted");
  const go = (step) => { wizard.step = step; wizard.error = ""; draw(); };
  const row = (step, value, label = wizardTitle(step)) => h("div", { class: "sum-row" }, h("dt", {}, label), h("dd", {}, value), h("button", { type: "button", class: "small ghost", onclick: () => go(step) }, t("wizard.review.change")));
  const prompt = h("textarea", { spellcheck: "false", oninput: (e) => { d.prompt = e.target.value; wizard.promptTouched = true; } });
  prompt.value = d.prompt;
  const codex = engineCaps(d.engine)?.harness === "codex";
  const advanced = codex ? h("details", { class: "extra" }, h("summary", {}, t("wizard.review.codex_advanced")),
    h("form", { class: "wz-codex", onchange: (e) => { d.codex = codexFieldValues(new FormData(e.currentTarget)); } }, codexFields({ engine: d.engine }))) : null;
  return [...wzQuestion(t("wizard.review.title"), t("wizard.review.text")),
    h("dl", { class: "sum" },
      row("engine", engineTitle(d.engine)),
      // Название и описание — разными строками: вместе через тире они читались одним названием.
      row("name", d.purpose, t("agent.name")),
      d.role.trim() ? row("name", d.role.trim(), t("wizard.name.role")) : null,
      row("project", project),
      row("bot", bot),
      row("access", who),
      row("model", modelLabel(d.model, d.engine))),
    h("details", { class: "extra" }, h("summary", {}, t("wizard.review.prompt")), prompt,
      h("div", { class: "actions" }, h("button", { type: "button", class: "small", onclick: async () => { wizard.promptTouched = false; await fillWizardPrompt(); prompt.value = d.prompt; } }, t("wizard.review.rebuild")))),
    advanced];
}

async function createFromWizard(draw) {
  const d = wizard.draft;
  const first = AgentDash.wizardFirstProblem(d, wizardCtx());
  if (first) { wizard.step = first.step; wizard.error = first.problem; draw(); return; }
  wizard.busy = true; wizard.error = ""; draw();
  try {
    let project = d.project;
    if (d.newProject) {
      const before = new Set(state.projects.map((p) => p.id));
      const after = await withCode(() => api("POST", "/api/projects", { name: d.newProjectName.trim() }));
      project = after.projects.find((p) => !before.has(p.id))?.id;
      if (!project) throw new Error(t("wizard.project_failed"));
      d.project = project; d.newProject = false;
    }
    const users = AgentDash.wizardUsers(d.users);
    const body = {
      engine: d.engine, project, purpose: d.purpose.trim(), role: d.role.trim(), defaultModel: d.model,
      prompt: d.prompt || undefined, token: d.token, allowedUsers: users, ...(engineCaps(d.engine)?.harness === "codex" ? d.codex : {}),
      ...(engineCaps(d.engine)?.modelSource === "api" ? { cloudConsent: d.cloudConsent === true } : {}),
    };
    const created = await withCode(() => api("POST", "/api/agents", body));
    await refresh();
    wizard.created = { id: created.created, name: d.purpose.trim(), username: d.tokenCheck?.username ?? "", users: users.length };
    d.token = "";
  } catch (error) {
    wizard.error = error.message;
  } finally {
    wizard.busy = false;
    draw();
  }
}

function wizardDone(created) {
  const link = created.username ? `https://t.me/${created.username}` : "";
  return [h("section", { class: "wz-card wz-done" },
    h("div", { class: "wz-done-mark", "aria-hidden": "true" }, "✓"),
    h("h1", {}, t("wizard.done.title", { name: created.name })),
    created.users
      ? h("p", { class: "wz-text" }, t("wizard.done.text"))
      : h("p", { class: "wz-text" }, t("wizard.done.text_no_users")),
    h("div", { class: "wz-foot center" },
      created.users && link ? h("a", { class: "btn primary big", href: link, target: "_blank", rel: "noopener" }, t("wizard.done.open_bot", { username: created.username })) : null,
      created.users ? null : h("a", { class: "btn primary big", href: `#/agent/${created.id}?focus=access` }, t("wizard.done.allow")),
      h("a", { class: "btn", href: `#/agent/${created.id}` }, t("wizard.done.agent_page")),
      h("a", { class: "btn", href: "#/new-agent?fresh=1" }, t("wizard.done.another"))))];
}

// --- Аккаунты провайдеров: подключение и лимиты (console-core/accounts.mjs) ---------
let accounts = null;
let accountsWatch = 0;

async function refreshAccounts(force = false) {
  accounts = await api(force ? "POST" : "GET", force ? "/api/accounts/refresh" : "/api/accounts", force ? {} : undefined);
  renderUsage();
  return accounts;
}

/** «Подключить»: Claude — окно консоли со входом, ChatGPT — страница входа во вкладке. Дальше ждём входа. */
async function connectAccount(kind, redraw) {
  try {
    if (kind === "codex") {
      // В браузере вкладка открывается синхронно с кликом (иначе её заблокирует браузер),
      // адрес — когда придёт. Программа Liver открывает ссылку в браузере владельца сама, и
      // пустая вкладка там стала бы лишним пустым окном.
      const tab = IN_LIVER_APP ? null : window.open("about:blank", "_blank");
      const { authUrl } = await api("POST", "/api/accounts/codex/login", {});
      if (tab) { tab.opener = null; tab.location.href = authUrl; } else window.open(authUrl, "_blank", "noopener");
      toast(t("account.login_codex"));
    } else {
      const result = await api("POST", "/api/accounts/claude/login", {});
      // Linux и macOS: вход идёт в консоли внутри окна Liver — показываем её вкладку.
      if (result?.inLiver) window.dispatchEvent(new CustomEvent("liver:open-terminal", { detail: "login-claude" }));
      toast(t(result?.inLiver ? "account.login_claude_here" : "account.login_claude"));
    }
  } catch (error) { toast(error.message, true); return; }
  clearInterval(accountsWatch);
  const startedAt = Date.now();
  accountsWatch = setInterval(async () => {
    try {
      const now = await refreshAccounts(true);
      if (now?.[kind]?.connected || Date.now() - startedAt > 10 * 60_000) {
        clearInterval(accountsWatch);
        if (now?.[kind]?.connected) toast(kind === "codex" ? t("account.connected_chatgpt") : t("account.connected_claude"));
        redraw?.();
      }
    } catch { /* сеть или сессия — следующая попытка */ }
  }, 5000);
}

// --- Проекты --------------------------------------------------------------------
// Проект — карточкой: название, сколько агентов, «только свои файлы». Короткое имя (id), рабочая
// папка и пометка «отдельный пользователь» — под «Подробнее»: человеку они нужны редко. Таблица
// с выпадающим списком не помещалась в узкое окно.
function projectCard(p) {
  const patch = (body) => withCode(() => api("PATCH", `/api/projects/${p.id}`, body));
  const isolated = h("input", { type: "checkbox", checked: p.isolated === true, onchange: async (e) => {
    const box = e.currentTarget;
    // Включить — без кода (сужение), выключить — кодом владельца.
    try { await patch({ isolated: box.checked }); await refresh(); toast(t("project.isolated_saved")); render(); }
    catch (error) { box.checked = !box.checked; toast(error.message, true); }
  } });
  const marker = h("select", { name: "isolation", onchange: async (e) => {
    try { await patch({ isolation: e.target.value }); await refresh(); toast(t("common.saved")); render(); }
    catch (error) { toast(error.message, true); render(); }
  } }, [["shared-user", t("project.isolation_shared")], ["separate-user", t("project.isolation_separate")]].map(([v, label]) => h("option", { value: v, selected: v === p.isolation }, label)));
  const tech = techDetails([[t("project.id"), p.id], [t("project.workdir"), p.workDir]], t("common.details"), `project:${p.id}`);
  tech.append(field(t("project.isolation"), marker, t("project.isolation_hint")));
  return h("div", { class: "card project-card", "data-project": p.id },
    h("div", { class: "pj-card-head" }, h("h2", {}, p.name),
      h("span", { class: "muted" }, p.agentCount ? t("dash.agents_count", { count: p.agentCount }) : t("project.no_agents")),
      p.workDirExists ? null : h("span", { class: "pill danger" }, t("project.no_folder")),
      p.workDirExists ? null : h("span", { class: "hint" }, t("project.no_folder_hint"))),
    h("label", { class: "check-line" }, isolated, h("span", {}, h("strong", {}, t("project.isolated")), h("span", { class: "hint" }, t("project.isolated_hint")))),
    tech);
}

function viewProjects() {
  const form = h("form", { class: "card", onsubmit: async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    try {
      await withCode(() => api("POST", "/api/projects", { id: f.get("id"), name: f.get("name"), workDir: f.get("workDir"), isolation: f.get("isolation"), isolated: f.get("isolated") === "on" }));
      await refresh(); toast(t("project.created")); render();
    } catch (error) { toast(error.message, true); }
  } }, h("h2", {}, t("project.new")),
  field(t("agent.name"), h("input", { name: "name", required: true, placeholder: t("project.name_placeholder") })),
  h("label", { class: "check-line field" }, h("input", { type: "checkbox", name: "isolated" }), h("span", {}, h("strong", {}, t("project.isolated")), h("span", { class: "hint" }, t("project.isolated_hint")))),
  h("details", { class: "extra" }, h("summary", {}, t("project.advanced")),
    h("div", { class: "two" }, field(t("project.id"), h("input", { name: "id", placeholder: t("project.id_placeholder"), pattern: "[a-z0-9]+(-[a-z0-9]+)*" }), t("project.id_hint")),
      field(t("project.workdir"), h("input", { name: "workDir", placeholder: t("project.workdir_placeholder") }), t("project.workdir_hint"))),
    field(t("project.isolation"), h("select", { name: "isolation" }, h("option", { value: "shared-user" }, t("project.isolation_shared")), h("option", { value: "separate-user" }, t("project.isolation_separate"))), t("project.isolation_hint"))),
  h("div", { class: "actions" }, h("button", { class: "primary" }, t("project.create"))));

  // Пусто — подсказка, что такое проект; единственная кнопка — «Завести проект» формы ниже.
  const list = state.projects.length ? state.projects.map(projectCard)
    : [h("div", { class: "card empty", "data-empty": "projects" }, h("h2", {}, t("project.empty_title")), h("p", { class: "muted" }, t("project.empty_text")),
      h("div", { class: "actions" }, h("button", { type: "button", class: "primary", onclick: () => form.querySelector('input[name="name"]').focus() }, t("project.new"))))];
  return [h("h1", {}, t("nav.projects")), h("p", { class: "lead" }, t("project.lead")), ...list, form];
}

// --- Настройки ------------------------------------------------------------------------
// Редкое и опасное — здесь, а не на виду (владелец, 04.12.2026): язык, где открывать
// консоли агентов, сон и сведения о службе.
// --- Распознавание голоса -------------------------------------------------------
// Часть установки панели: ставится само при установке, обновлении и запуске (console-core/
// voice-runtime.mjs, ensureVoice); кнопка — вернуть убранное или поставить заново. Карточка следит за ходом.
let voiceTimer = null;
async function voiceCard() {
  const card = h("div", { class: "card voice-card" });
  const paint = (v) => {
    const job = v?.job;
    const percent = job?.total ? Math.floor((job.done / job.total) * 100) : 0;
    // Что сказать и какую кнопку показать — AgentDash.voiceCardView: «скоро будет готово» и
    // кнопка «Установить» рядом больше не стоят (28.12.2026).
    const view = AgentDash.voiceCardView(v);
    const install = view.install ? h("button", { type: "button", class: v?.state === "installed" ? "" : "primary", onclick: async (e) => {
      e.currentTarget.disabled = true;
      try { paint(await api("POST", "/api/voice/install", {})); follow(); } catch (error) { toast(error.message, true); paint(v); }
    } }, t(view.install)) : null;
    const remove = view.remove ? h("button", { type: "button", onclick: async (e) => {
      if (!confirm(t("voice.remove_confirm"))) return;
      e.currentTarget.disabled = true;
      try { paint(await api("POST", "/api/voice/remove", {})); toast(t("voice.removed")); } catch (error) { toast(error.message, true); paint(v); }
    } }, t("voice.remove")) : null;
    // Видеокарта или процессор и почему; CUDA — по кнопке (AgentDash.voiceDeviceLines).
    const device = AgentDash.voiceDeviceLines(v?.device);
    const cuda = device.cuda && !job?.running ? h("button", { type: "button", onclick: async (e) => {
      e.currentTarget.disabled = true;
      try { paint(await api("POST", "/api/voice/cuda", { on: device.cuda.on })); follow(); } catch (error) { toast(error.message, true); paint(v); }
    } }, t(device.cuda.button, { size: device.cuda.size })) : null;
    card.replaceChildren(...[
      h("h2", {}, t("voice.title")),
      h("p", { class: "muted" }, t("voice.text")),
      view.text ? h("p", {}, t(...view.text)) : null,
      ...device.lines.map(([key, params]) => h("p", { class: "muted" }, t(key, params))),
      cuda ? h("div", { class: "actions" }, cuda) : null,
      view.progress ? h("p", { class: "callout", role: "status" }, t(`voice.step.${job.step}`, { percent })) : null,
      view.failed ? h("p", { class: "callout danger" }, t("voice.failed", { error: job.error }), job.auto ? ` ${t("voice.retry_auto")}` : "") : null,
      view.done ? h("p", { class: "callout", role: "status" }, t("voice.done")) : null,
      install || remove ? h("div", { class: "actions" }, install, remove) : null].filter(Boolean));
  };
  const follow = () => {
    clearTimeout(voiceTimer);
    voiceTimer = setTimeout(async () => {
      if (!card.isConnected) return;
      const v = await api("GET", "/api/voice").catch(() => null);
      paint(v);
      if (v?.job?.running) follow();
    }, 1000);
  };
  const v = await api("GET", "/api/voice").catch(() => null);
  paint(v);
  if (v?.job?.running) follow();
  return card;
}

// --- Модели на этом компьютере --------------------------------------------------------
// Движок llama.cpp и модель ставятся кнопкой (console-core/model-install.mjs) в фоне; карточка
// сама следит за ходом. Первый ответ сервера — до 20 с (узнаёт железо): до него — «Смотрю…».
// На Windows — предупреждение: песочница там не мешает агенту читать файлы и ходить в сеть.
let localTimer = null;
let localRisky = false;   // галочка «всё равно маленькую»: переживает перерисовку карточки
/** Размер без лишнего «.0»: «16 ГБ», «5.3 ГБ». */
const sizeText = (n) => bytesText(n).replace(/[.,]0(?= )/, "");

/** Сервер моделей одним словом: off, starting, loading, ready, sleeping, error. */
function localServerCode(server, enabled = server?.enabled) {
  if (!enabled) return "off";
  if (server?.configError) return "error";
  if (!server?.running) return "starting";
  const s = server.state ?? server.status?.state ?? null;
  if (s === "ready") return "ready";
  if (s === "sleeping") return "sleeping";
  if (s === "failed" || s === "backoff") return "error";
  if (s === "verifying" || s === "loading" || s === "waking") return "loading";
  return "starting";
}

/**
 * Вид последней ошибки сервера моделей — простыми словами. external — модель из Ollama или LM
 * Studio: у неё нет «Скачать заново», выход — выбрать другую или скачать из каталога.
 */
function localErrorKind(kind, { external = false } = {}) {
  if (!kind) return "";
  if (kind === "out_of_memory") return t("local.error_kind.memory");
  if (external) {
    if (/^external/.test(kind)) return t("local.error_kind.external");
    if (/^(engine|cuda)/.test(kind)) return t("local.error_kind.engine_external");
    return t("local.error_kind.external_engine");
  }
  if (/^(engine|cuda)/.test(kind)) return t("local.error_kind.engine");
  if (/^external/.test(kind)) return t("local.error_kind.external");
  if (/^model/.test(kind)) return t("local.error_kind.model");
  return t("local.error_kind.other");
}

function localEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  return seconds < 60 ? t("local.eta_less_minute") : t("local.eta_minutes", { min: Math.ceil(seconds / 60) });
}

/** Строка о железе: что за компьютер и что ему подходит. */
function localHardwareText(v) {
  const rec = v.recommendation ?? {};
  if (!rec.available) return t(`models.install.error.${rec.reason ?? "unsupported_platform"}`, { target: rec.target ?? "?" });
  const gpu = v.hardware?.gpu;
  const ram = sizeText(v.hardware?.ramBytes);
  const pc = gpu?.unifiedMemory ? t("local.hw.apple", { name: gpu.name ?? "Apple", ram })
    : gpu?.vramBytes ? t("local.hw.gpu", { name: gpu.name ?? "?", vram: sizeText(gpu.vramBytes), ram })
      : t("local.hw.cpu", { ram });
  const best = rec.recommended ? v.models.find((m) => m.id === rec.recommended.model) : null;
  if (best) return `${pc} ${t(rec.recommended.backend === "cpu" ? "local.hw.fits_cpu" : "local.hw.fits", { model: best.name })}`;
  const main = v.models.find((m) => m.role === "default");
  const offer = rec.models?.find((m) => m.id === main?.id);
  const fit = offer?.budgetBytes > 0 ? t("local.hw.no_fit", { model: main?.name ?? "?", need: sizeText(offer?.memoryBytes), have: sizeText(offer.budgetBytes) })
    : t("local.hw.no_fit_ram", { model: main?.name ?? "?", need: sizeText(offer?.memoryBytes), ram });
  return `${pc} ${fit}`;
}

/** Программы, из которых берутся уже скачанные модели (имена программ не переводятся). */
const LOCAL_SOURCES = Object.freeze({ ollama: "Ollama", lmstudio: "LM Studio" });

async function localModelsCard() {
  const card = h("div", { class: "card lm-card", id: "local-models", "data-card": "local-models" });
  const call = async (path, body, button) => {
    if (button) button.disabled = true;
    try { const v = await api("POST", path, body); paint(v); follow(v); return v; } catch (error) { toast(error.message, true); if (button) button.disabled = false; return null; }
  };
  const install = (model, anyway = false) => (e) => call("/api/local-models/install", { model: model.id, enable: true, anyway }, e.currentTarget);
  const accelerate = (e) => call("/api/local-models/acceleration", { enabled: true }, e.currentTarget);

  // Ускорение CUDA (только когда сервер говорит, что железо подходит и модель стоит на видеокарте):
  // предложение с размером, включено (и откат на Vulkan, если CUDA не запустилась), скачано, но не в работе.
  const accelBlock = (accel, status) => {
    if (!accel) return null;
    // Видеокарта NVIDIA, но CUDA не подходит: причина словами (драйвер, старая видеокарта, система).
    if (accel.state === "unavailable") {
      return h("div", { class: "lm-accel", "data-accel": "unavailable" }, h("h3", {}, t("local.accel.title")),
        h("p", { class: "muted" }, t(accel.reason ? `models.install.error.no_acceleration_${accel.reason}` : "models.install.error.no_acceleration")));
    }
    const cuda = accel.cuda ?? "";
    const size = sizeText(accel.installedBytes);
    // Стоит не та сборка (прежняя llama.cpp, другая линия CUDA) — «Включить» скачает новую: размер виден.
    const download = accel.downloadBytes > 0;
    return h("div", { class: "lm-accel", "data-accel": accel.state },
      h("h3", {}, t("local.accel.title")),
      accel.state === "none" ? h("p", {}, t("local.accel.offer", { cuda, download: sizeText(accel.downloadBytes), need: sizeText(accel.diskBytes) })) : null,
      accel.state === "active" ? h("p", {}, t("local.accel.active", { cuda })) : null,
      accel.state === "active" && status?.fallback ? h("p", { class: "callout danger", "data-warn": "cuda-fallback" }, t("local.accel.fallback")) : null,
      accel.state === "idle" ? h("p", {}, t("local.accel.idle", { cuda })) : null,
      h("div", { class: "actions" },
        accel.state !== "active" ? h("button", { type: "button", class: accel.state === "none" ? "primary" : "", "data-act": "accel-on", onclick: accelerate },
          download ? t("local.accel.install", { size: sizeText(accel.downloadBytes) }) : t("local.accel.enable")) : null,
        accel.state !== "none" ? h("button", { type: "button", class: "ghost", "data-act": "accel-off", onclick: (e) => {
          if (!confirm(t("local.accel.remove_confirm", { size }))) return;
          call("/api/local-models/acceleration", { enabled: false }, e.currentTarget);
        } }, t("local.accel.remove", { size })) : null));
  };

  const paint = (v) => {
    const head = [h("h2", {}, t("local.title")), h("p", { class: "muted" }, t("local.text"))];
    if (!v) { card.replaceChildren(...head, h("p", { class: "lm-loading", role: "status" }, t("local.loading"))); return; }
    if (v.failed) {
      card.replaceChildren(...head, h("p", { class: "callout danger", role: "alert" }, v.failed),
        h("div", { class: "actions" }, h("button", { type: "button", onclick: () => { paint(null); load(); } }, t("common.refresh"))));
      return;
    }
    const job = v.job;
    const running = job?.running === true;
    const rec = v.recommendation ?? {};
    const byId = (id) => v.models.find((m) => m.id === id);
    const stateOf = (id) => v.installed?.models?.find((m) => m.id === id) ?? null;
    const offerOf = (id) => rec.models?.find((m) => m.id === id) ?? null;
    const installed = v.models.filter((m) => stateOf(m.id)?.state === "installed");
    const activeId = v.installed?.config?.model ? v.models.find((m) => m.file === v.installed.config.model)?.id : null;
    const current = installed.find((m) => m.id === activeId) ?? installed[0] ?? null;
    const main = byId(rec.recommended?.model) ?? v.models.find((m) => m.role === "default");
    const small = v.models.find((m) => m.role === "use_anyway");
    // Уже скачанная модель Ollama или LM Studio в настройке: файл на месте, без копии.
    const ext = v.installed?.config?.external ?? null;
    const parts = [...head];

    if (v.platform === "win32") parts.push(h("div", { class: "callout danger lm-risk" }, h("strong", {}, t("local.windows.title")), t("local.windows.text")));
    parts.push(h("p", { class: "lm-hw" }, localHardwareText(v)));
    if (rec.available) {
      parts.push(h("p", { class: "muted lm-license" }, t("local.license", { engine: v.engine?.name ?? "llama.cpp", engine_license: v.engine?.license ?? "MIT",
        model: (current ?? main)?.name ?? "?", model_license: (current ?? main)?.license ?? "?" })));
    }

    if (running) {
      const percent = job.total ? Math.min(100, Math.floor((job.done / job.total) * 100)) : 0;
      const model = byId(job.model);
      const bits = [job.total ? t("local.progress.bytes", { done: sizeText(job.done), total: sizeText(job.total) }) : "",
        job.speed ? t("local.progress.speed", { speed: sizeText(job.speed) }) : "", localEta(job.eta)].filter(Boolean);
      parts.push(h("div", { class: "lm-progress", role: "status" },
        h("b", {}, `${t(`models.install.step.${job.step}`)} ${model ? model.name : job.name ?? ""}`.trim()),
        h("div", { class: "lm-bar", "aria-hidden": "true" }, h("i", { style: `width:${percent}%` })),
        h("div", { class: "muted" }, [`${percent}%`, ...bits].join(" · ")),
        h("p", { class: "muted" }, t("local.progress.close_ok")),
        h("div", { class: "actions" }, h("button", { type: "button", "data-act": "cancel", onclick: (e) => call("/api/local-models/cancel", {}, e.currentTarget).then(() => load()) }, t("local.cancel")))));
    } else if (job?.step === "failed" && job.kind === "acceleration") {
      parts.push(h("div", { class: "callout danger", role: "alert", "data-warn": "accel-failed" }, h("strong", {}, t("local.accel.failed")), " ", job.error),
        h("div", { class: "actions" }, h("button", { type: "button", "data-act": "accel-retry", onclick: accelerate }, t("local.accel.retry"))));
    } else if (job?.step === "failed") {
      const model = byId(job.model);
      parts.push(h("div", { class: "callout danger", role: "alert" }, h("strong", {}, t("local.failed")), job.error),
        model ? h("div", { class: "actions" }, h("button", { type: "button", class: "primary", "data-act": "retry", onclick: install(model, model.role === "use_anyway") }, t("local.retry"))) : null);
    } else if (job?.step === "done" && job.result?.accelerationDropped) {
      parts.push(h("p", { class: "callout", "data-warn": "accel-dropped" }, t("local.accel.dropped", { why: job.result.accelerationDropped.text ?? "" })));
    } else if (job?.step === "cancelled") {
      parts.push(h("p", { class: "callout" }, t("models.install.step.cancelled")));
    }

    // Сервер моделей: состояние, память, причина ошибки — одна строка для своей и для уже скачанной модели.
    const serverLine = (external = false) => {
      const code = localServerCode(v.server);
      const status = v.server?.status;
      const memory = status?.memory?.rssMb ? t("local.server.memory", { mb: status.memory.rssMb }) : "";
      const why = code === "error" ? localErrorKind(status?.lastError?.kind ?? (v.server?.configError ? "config" : ""), { external }) : "";
      return [h("p", { class: `lm-server lm-${code}`, "data-server": code }, h("span", { class: "dim" }, `${t("local.server.label")}: `),
        h("b", {}, t(`local.server.${code}`)), memory ? ` · ${memory}` : "", why ? ` — ${why}` : ""),
      code === "off" ? h("p", { class: "muted" }, t("local.server.off_hint")) : null];
    };
    const sourceName = (source) => LOCAL_SOURCES[source] ?? source ?? "";
    const onOff = () => (v.server?.enabled
      ? h("button", { type: "button", "data-act": "disable", onclick: (e) => {
        if (v.agents && !confirm(t("local.disable_confirm", { count: v.agents }))) return;
        call("/api/local-models/server", { enabled: false }, e.currentTarget);
      } }, t("local.disable"))
      : h("button", { type: "button", class: "primary", "data-act": "enable", onclick: (e) => call("/api/local-models/server", { enabled: true }, e.currentTarget) }, t("local.enable")));

    if (ext && !running) {
      // Уже скачанная модель: откуда, как в каталоге или своя, пропал ли файл; «Забыть» файл не стирает.
      const same = ext.catalogId ? byId(ext.catalogId) : null;
      const source = sourceName(ext.source);
      const present = ext.state === "present";
      parts.push(h("div", { class: "lm-installed", "data-external-use": ext.state },
        h("p", {}, h("b", {}, t("local.external.using", { model: ext.name ?? "?", source, size: sizeText(ext.size) }))),
        same ? h("p", { class: "muted" }, t(ext.source === "ollama" ? "local.external.catalog_ollama" : "local.external.catalog", { model: same.name }))
          : h("p", { class: "wz-warn", "data-warn": "own-model" }, t("local.external.own_warn")),
        present ? null : h("p", { class: "callout danger", role: "alert", "data-warn": `external-${ext.state}` }, t(ext.state === "changed" ? "local.external.changed" : "local.external.missing", { source })),
        ...(present ? serverLine(true) : []),
        h("div", { class: "actions" },
          present ? onOff() : null,
          h("button", { type: "button", class: "ghost", "data-act": "forget", onclick: (e) => {
            if (!confirm(t("local.external.forget_confirm", { model: ext.name ?? "?", source, count: v.agents ?? 0 }))) return;
            call("/api/local-models/remove", { what: "external" }, e.currentTarget);
          } }, t("local.external.forget"))),
        present ? accelBlock(v.acceleration, v.server?.status) : null));
    } else if (current && !running) {
      const code = localServerCode(v.server);
      const status = v.server?.status;
      parts.push(h("div", { class: "lm-installed" },
        h("p", {}, h("b", {}, t("local.installed", { model: current.name, size: sizeText(current.size) }))),
        ...serverLine(),
        h("div", { class: "actions" },
          onOff(),
          code === "error" ? h("button", { type: "button", "data-act": "retry", onclick: install(current, current.role === "use_anyway") }, t("local.retry")) : null,
          h("button", { type: "button", class: "ghost", "data-act": "remove", onclick: (e) => {
            if (!confirm(t("local.remove_confirm", { model: current.name, size: sizeText(current.size), count: v.agents ?? 0 }))) return;
            call("/api/local-models/remove", { what: "model", model: current.id }, e.currentTarget);
          } }, t("local.remove", { size: sizeText(current.size) }))),
        accelBlock(v.acceleration, status)));
    }
    // Предложение каталога: ничего не стоит — или уже скачанная модель пропала (выход «скачайте из каталога»).
    if (!running && rec.available && main && (ext ? ext.state !== "present" : !current)) {
      const recommended = rec.recommended?.model === main.id;
      const partial = stateOf(main.id)?.state === "partial";
      const lowDisk = Number.isFinite(v.disk?.freeBytes) && Number.isFinite(main.diskBytes) && v.disk.freeBytes < main.diskBytes;
      if (recommended) {
        parts.push(h("p", { class: "lm-size" }, t("local.size", { download: sizeText(main.downloadBytes ?? main.size), need: sizeText(main.diskBytes), free: v.disk?.freeBytes == null ? "?" : sizeText(v.disk.freeBytes) })),
          lowDisk ? h("p", { class: "callout danger", "data-warn": "disk" }, t("local.low_disk", { need: sizeText(main.diskBytes), free: sizeText(v.disk.freeBytes) })) : null,
          job?.step === "failed" ? null : h("div", { class: "actions" },
            h("button", { type: "button", class: "primary", "data-act": "install", onclick: install(main) }, t(partial ? "local.resume" : "local.install", { model: main.name }))));
      }
    }

    // «Всё равно маленькую»: только за галочкой, с цифрами памяти (PLAN 5.9 — 4B выполнила внедрённую команду).
    if (!running && rec.available && small && stateOf(small.id)?.state !== "installed" && !current && !ext) {
      const offer = offerOf(small.id);
      const go = h("button", { type: "button", class: "danger", "data-act": "anyway", disabled: !localRisky, onclick: install(small, true) }, t("local.small.button", { model: small.name }));
      const box = h("input", { type: "checkbox", checked: localRisky, onchange: (e) => { localRisky = e.target.checked; go.disabled = !localRisky; } });
      parts.push(h("details", { class: "extra lm-small", open: !rec.recommended },
        h("summary", {}, t("local.small.summary")),
        h("p", { class: "wz-warn" }, offer?.budgetBytes > 0
          ? t("local.small.warn", { model: small.name, need: sizeText(offer.memoryBytes), have: sizeText(offer.budgetBytes) })
          : t("local.small.warn_ram", { model: small.name, need: sizeText(offer?.memoryBytes), ram: sizeText(v.hardware?.ramBytes) })),
        h("p", { class: "muted" }, t("local.size", { download: sizeText(small.downloadBytes ?? small.size), need: sizeText(small.diskBytes), free: v.disk?.freeBytes == null ? "?" : sizeText(v.disk.freeBytes) })),
        h("label", { class: "lm-check" }, box, ` ${t("local.small.confirm")}`),
        h("div", { class: "actions" }, go)));
    }

    // «Уже скачанные модели на этом компьютере»: Ollama и LM Studio, «Использовать» — на месте, без копии.
    if (v.external?.length) {
      const label = (m) => {
        const same = m.catalogId ? byId(m.catalogId) : null;
        // Ollama: sha из имени блоба — его сверил Ollama при скачивании, а не панель.
        if (same && m.verified) return h("span", { class: "lm-ext-kind", "data-kind": "catalog" }, t(m.verifiedBy === "ollama" ? "local.external.catalog_ollama" : "local.external.catalog", { model: same.name }));
        if (same) return h("span", { class: "lm-ext-kind", "data-kind": "maybe" }, t("local.external.maybe", { model: same.name }));
        return h("span", { class: "lm-ext-kind", "data-kind": "own" }, t("local.external.own"));
      };
      // Совпадение не проверено (своя или «похоже» по размеру — sha может не сойтись) — спросить заранее.
      const use = (m) => (e) => {
        const maybe = m.catalogId ? byId(m.catalogId) : null;
        if (!(maybe && m.verified)) {
          const ask = maybe ? t("local.external.maybe_confirm", { model: m.name, catalog: maybe.name }) : t("local.external.own_confirm", { model: m.name });
          if (!confirm(ask)) return;
        }
        call("/api/local-models/use", { id: m.id }, e.currentTarget);
      };
      const about = (m) => [m.info?.title, m.info?.sizeLabel, m.info?.quant, m.info?.architecture].filter(Boolean).filter((x, i, all) => all.indexOf(x) === i).join(" · ");
      parts.push(h("div", { class: "lm-external" }, h("h3", {}, t("local.external.title")),
        h("p", { class: "muted" }, t("local.external.hint")),
        h("ul", {}, v.external.map((m) => h("li", { "data-external": m.id },
          h("b", {}, `${sourceName(m.source)}: ${m.name}`), m.size ? ` · ${sizeText(m.size)}` : "",
          about(m) ? h("span", { class: "muted" }, ` · ${about(m)}`) : null, " — ", label(m), " ",
          m.inUse ? h("span", { class: "dim" }, t("local.external.in_use"))
            : h("button", { type: "button", class: "small", "data-act": "use-external", disabled: running, onclick: use(m) }, t("local.external.use"))))),
        v.external.some((m) => !m.catalogId) ? h("p", { class: "wz-warn" }, t("local.external.own_warn")) : null));
    }
    card.replaceChildren(...parts.filter(Boolean));
  };

  const follow = (v) => {
    clearTimeout(localTimer);
    const busy = v?.job?.running || ["starting", "loading"].includes(localServerCode(v?.server));
    if (!busy) return;
    localTimer = setTimeout(async () => {
      if (!card.isConnected) return;
      const next = await api("GET", "/api/local-models").catch(() => null);
      if (next) paint(next);
      follow(next ?? v);
    }, v?.job?.running ? 1000 : 4000);
  };
  const load = async () => {
    try { const v = await api("GET", "/api/local-models"); paint(v); follow(v); } catch (error) { paint({ failed: error.message }); }
  };
  paint(null);
  load();   // не ждём: железо узнаётся до 20 с, остальные настройки уже на экране
  return card;
}

// DeepSeek: облачная модель по ключу. Ключ — поле только для записи: страница его не видит и
// назад не получает; хранит его панель как токен бота, читает — только сервер моделей.
const money = (usd) => `$${(Number(usd) || 0).toFixed(usd > 0 && usd < 0.01 ? 4 : 2)}`;
function deepseekCard() {
  const card = h("div", { class: "card ds-card", id: "deepseek", "data-card": "deepseek" });
  let consent = false;
  const call = async (method, path, body, button) => {
    if (button) button.disabled = true;
    try { const v = await withCode(() => api(method, path, body)); paint(v); return v; } catch (error) { toast(error.message, true); if (button) button.disabled = false; return null; }
  };
  const paint = (v) => {
    const parts = [h("h2", {}, t("deepseek.title")), h("p", { class: "muted" }, t("deepseek.text"))];
    if (!v) { card.replaceChildren(...parts, h("p", { role: "status" }, t("deepseek.loading"))); return; }
    if (v.failed) { card.replaceChildren(...parts, h("p", { class: "callout danger", role: "alert" }, v.failed)); return; }
    const model = v.catalog.models.find((m) => m.id === v.model) ?? v.catalog.models[0];
    const price = model?.pricePer1M?.offPeak;
    // Цена за миллион токенов — под «Сколько стоит»: на виду — «обычно центы в день» (deepseek.text).
    if (price) parts.push(h("details", { class: "tech", "data-ds": "price-details" }, h("summary", {}, t("deepseek.price_summary")),
      h("p", { class: "muted", "data-ds": "price" }, t("deepseek.price", {
        model: model.label, miss: money(price.inputCacheMiss), hit: money(price.inputCacheHit), out: money(price.output), date: v.catalog.checkedAt,
      }), " ", h("a", { href: v.catalog.source, target: "_blank", rel: "noopener noreferrer" }, t("deepseek.price_source")))));
    parts.push(h("div", { class: "callout danger", "data-ds": "consent-text" }, h("strong", {}, t("deepseek.consent.title")), t("deepseek.consent.text")));

    // Ключ: только записать, заменить или убрать — назад он не показывается.
    const keyInput = h("input", { type: "password", name: "deepseekKey", autocomplete: "off", spellcheck: "false", placeholder: v.keySaved ? t("deepseek.key.placeholder_set") : "sk-…" });
    parts.push(h("form", { class: "inline", "data-ds": "key", onsubmit: async (e) => {
      e.preventDefault();
      const value = keyInput.value;
      keyInput.value = "";
      if (await call("POST", "/api/deepseek/key", { key: value }, e.target.querySelector("button"))) toast(t("deepseek.key.saved"));
    } }, keyInput, h("button", {}, v.keySaved ? t("deepseek.key.replace") : t("deepseek.key.save"))));
    parts.push(h("p", { class: "muted" }, v.keySaved ? t("deepseek.key.is_saved") : t("deepseek.key.none")));

    if (v.keySaved && !v.enabled) {
      if (v.consentOutdated) parts.push(h("p", { class: "callout", "data-ds": "consent-outdated" }, t("deepseek.consent.outdated")));
      const go = h("button", { type: "button", class: "primary", "data-act": "enable", disabled: !consent, onclick: (e) => call("POST", "/api/deepseek/enable", { consent: true }, e.currentTarget) }, t("deepseek.enable"));
      parts.push(h("label", { class: "wz-consent" }, h("input", { type: "checkbox", name: "deepseekConsent", checked: consent, onchange: (e) => { consent = e.target.checked; go.disabled = !consent; } }), ` ${t("deepseek.consent.box")}`),
        h("div", { class: "actions" }, go));
    }
    if (v.enabled) {
      const st = v.status;
      const check = st?.check;
      const mode = !v.running ? t("deepseek.state.starting") : st?.ready === false ? t("deepseek.state.error") : t("deepseek.state.on");
      parts.push(h("p", { "data-ds": "state" }, h("strong", {}, t("deepseek.state.label")), " ", mode,
        st?.lastError?.kind?.startsWith("cloud_") ? ` · ${t(`codex.cloud.error.${st.lastError.kind.slice(6)}`)}` : ""));
      if (check) parts.push(h("p", { "data-ds": "check" }, check.ok
        ? t(check.available ? "deepseek.check.ok" : "deepseek.check.ok_empty", { balance: (check.balances ?? []).map((b) => `${b.total} ${b.currency}`).join(", ") || "—" })
        : t(`codex.cloud.error.${check.kind}`)));
      const spend = st?.spend;
      parts.push(h("p", { "data-ds": "spend" }, t("deepseek.spend", { usd: money(spend?.usd ?? 0), requests: spend?.requests ?? 0, agents: v.agents })));
      if (spend?.unreadable) parts.push(h("p", { class: "callout danger", "data-ds": "spend-unreadable" }, t("deepseek.spend_unreadable")));
      const capInput = h("input", { type: "number", min: "0.01", step: "0.01", name: "dailyCapUsd", value: v.dailyCapUsd ?? "", placeholder: t("deepseek.cap.none"), style: "max-width: 160px" });
      parts.push(field(t("deepseek.cap.label"), h("form", { class: "inline", onsubmit: (e) => { e.preventDefault(); call("PUT", "/api/deepseek/cap", { dailyCapUsd: capInput.value === "" ? null : Number(capInput.value) }, e.target.querySelector("button")).then((r) => r && toast(t("deepseek.cap.saved"))); } },
        capInput, h("button", {}, t("common.save")))));
      const select = h("select", { name: "deepseekModel", onchange: (e) => call("PUT", "/api/deepseek/model", { model: e.target.value }) },
        v.catalog.models.map((m) => h("option", { value: m.id, selected: m.id === v.model }, m.label)));
      parts.push(field(t("deepseek.model"), select, t("deepseek.model_hint")));
    }
    // Одна строка кнопок: проверка и выключение — у включённого, удаление ключа — у сохранённого.
    const buttons = [];
    if (v.enabled) buttons.push(
      h("button", { type: "button", "data-act": "check", onclick: (e) => call("POST", "/api/deepseek/check", {}, e.currentTarget) }, t("deepseek.check.button")),
      h("button", { type: "button", "data-act": "disable", onclick: (e) => { if (confirm(t("deepseek.disable_confirm", { count: v.agents }))) call("POST", "/api/deepseek/disable", {}, e.currentTarget); } }, t("deepseek.disable")));
    if (v.keySaved) buttons.push(h("button", { type: "button", class: "danger", "data-act": "remove", onclick: (e) => {
      if (confirm(t("deepseek.remove_confirm", { count: v.agents }))) call("POST", "/api/deepseek/remove", {}, e.currentTarget);
    } }, t("deepseek.remove")));
    if (buttons.length) parts.push(h("div", { class: "actions" }, ...buttons));
    card.replaceChildren(...parts);
  };
  paint(null);
  api("GET", "/api/deepseek").then(paint).catch((error) => paint({ failed: error.message }));
  return card;
}

// Фоновая служба: что это — одной фразой, состояние — словом; не работает — кнопка запуска
// (та же, что в плашке обзора). Снимка службы нет вовсе (не прочитан) — «неизвестно» без
// кнопки, как и на обзоре. После запуска перерисовывается только эта карточка: введённое в
// других карточках остаётся.
function serviceCard() {
  const sup = fleet?.supervisor;
  const down = Boolean(sup) && !sup.running && !sup.starting && !sup.moving;
  const card = h("div", { class: "card", "data-card": "service" }, h("h2", {}, t("settings.service.title")),
    h("p", { class: "muted" }, t("settings.service.text")),
    h("p", { "data-service": !sup ? "unknown" : down ? "down" : "up" }, h("strong", {}, t("settings.now")), " ", !sup ? t("settings.service.unknown") : sup.running
      ? `${sup.mode === "console" ? t("sup.mode_console") : t("sup.mode_background")}${sup.startedAt ? ` · ${t("common.since", { time: clock(sup.startedAt) })}` : ""}`
      : sup.starting ? t("sup.going_up_title") : sup.moving ? sup.message : t("sup.down")),
    down ? h("p", { class: "callout danger" }, t("sup.callout_text")) : null,
    down ? h("div", { class: "actions" }, h("button", { type: "button", class: "primary", "data-act": "start-service", onclick: async (e) => {
      await startSupervisorNow(e.currentTarget);
      setTimeout(() => { if (card.isConnected) card.replaceWith(serviceCard()); }, 3200);
    } }, t("sup.start"))) : null);
  return card;
}

async function viewSettings() {
  const sup = fleet?.supervisor;
  const terminals = await api("GET", "/api/terminals").catch(() => null);
  const cards = [h("h1", {}, t("nav.settings"))];
  // Подписки и их расход целиком: шапка обрезает не влезшее, а в узком окне (до 900 px) расхода
  // в ней нет вовсе (style.css).
  const usage = usageBoxes();
  if (usage.length) cards.push(h("div", { class: "card", id: "settings-usage" }, h("h2", {}, t("settings.usage.title")), h("div", { class: "usage" }, usage)));

  // Кнопка названа действием («Сменить язык»), а нынешний язык — словами рядом: кнопка с одним
  // «Русский» читалась как надпись, а не как то, что можно нажать.
  const langName = (i18n?.languages ?? []).find((l) => l.id === i18n?.lang)?.name ?? String(i18n?.lang ?? "").toUpperCase();
  cards.push(h("div", { class: "card set-row", "data-card": "language" },
    h("div", {}, h("h2", {}, t("settings.language")), h("p", { class: "muted" }, t("settings.language_now", { name: langName }))),
    h("button", { type: "button", "data-act": "language", onclick: async () => {
      if (await chooseLanguage()) { await Promise.all([refresh(), refreshFleet()]).catch(() => {}); render(); toast(t("settings.language.saved")); }
    } }, t("settings.language_change"))));

  if (terminals?.platform === "win32") {
    const inLiver = terminals.mode === "liver";
    const pick = (mode) => async (e) => {
      e.currentTarget.disabled = true;
      try { await api("PUT", "/api/consoles-mode", { mode }); toast(t(mode === "liver" ? "terminal.mode_liver_done" : "terminal.mode_terminal_done")); } catch (error) { toast(error.message, true); }
      render();
    };
    cards.push(h("div", { class: "card", "data-card": "consoles" }, h("h2", {}, t("settings.consoles.title")),
      h("div", { class: "seg", role: "group", "aria-label": t("settings.consoles.title") },
        h("button", { type: "button", "aria-pressed": inLiver ? "true" : "false", onclick: inLiver ? null : pick("liver") }, t("settings.consoles.liver")),
        h("button", { type: "button", "aria-pressed": inLiver ? "false" : "true", onclick: inLiver ? pick("terminal") : null }, t("settings.consoles.terminal"))),
      h("p", { class: "muted" }, t(inLiver ? "terminal.mode_liver_title" : "terminal.mode_terminal_title"))));
  }

  // Обновления: версия, «Проверить сейчас», автообновление исправлений (по умолчанию выключено).
  {
    const autoOn = update?.auto === true;
    const check = h("button", { type: "button", onclick: async (e) => {
      e.currentTarget.disabled = true;
      await refreshUpdate(true);
      if (!update || update.failed) toast(t("settings.update.failed"), true);
      else if (!update.supported) toast(t("update.not_git"), true);
      else toast(update.available ? (update.kind === "patch" ? t("update.available_patch", { version: ver(update.latest) }) : t("update.available_release", { version: ver(update.latest) })) : t("settings.update.none"));
      render();
    } }, t("settings.update.check"));
    const setAuto = (on) => async (e) => {
      e.currentTarget.disabled = true;
      try { await api("PUT", "/api/update/auto", { auto: on }); await refreshUpdate(); toast(t(on ? "settings.update.auto_on_done" : "settings.update.auto_off_done")); } catch (error) { toast(error.message, true); }
      render();
    };
    cards.push(h("div", { class: "card" },
      h("div", { class: "set-row" },
        h("div", {}, h("h2", {}, t("settings.update.title")), h("p", { class: "muted" }, t("settings.update.text", { version: update?.current ? ver(update.current) : "?" }))),
        check),
      ...(update?.supported === false ? [h("p", { class: "muted" }, t("update.not_git"))] : [
        h("h3", {}, t("settings.update.auto")),
        h("div", { class: "seg", role: "group", "aria-label": t("settings.update.auto") },
          h("button", { type: "button", "aria-pressed": autoOn ? "false" : "true", onclick: autoOn ? setAuto(false) : null }, t("settings.update.auto_off")),
          h("button", { type: "button", "aria-pressed": autoOn ? "true" : "false", onclick: autoOn ? null : setAuto(true) }, t("settings.update.auto_on"))),
        h("p", { class: "muted" }, t("settings.update.auto_text"))])));
  }

  cards.push(await voiceCard());
  cards.push(await localModelsCard());
  cards.push(deepseekCard());

  if (sup?.running) {
    const sleepOn = fleet.sleepEnabled === true;
    cards.push(h("div", { class: "card", "data-card": "sleep" }, h("h2", {}, t("settings.sleep.title")),
      h("p", {}, t("settings.sleep.text")),
      h("p", { "data-sleep": sleepOn ? "on" : "off" }, h("strong", {}, t("settings.now")), " ", t(sleepOn ? "settings.sleep.is_on" : "settings.sleep.is_off")),
      sleepOn ? null : h("div", { class: "callout danger" }, t("settings.sleep.off_warning")),
      h("div", { class: "actions" },
        h("button", { type: "button", class: sleepOn ? "" : "primary", "data-action": "sleep",
          onclick: async (e) => {
            if (sleepOn && !confirm(t("settings.sleep.confirm_off"))) return;
            await runAction("sleep", null, sleepOn ? "off" : "on", e.currentTarget);
            render();
          } }, t(sleepOn ? "settings.sleep.turn_off" : "settings.sleep.turn_on")))));
  }

  cards.push(serviceCard());
  // Лицензии — отдельной строкой: к обновлениям они отношения не имеют.
  cards.push(h("div", { class: "card set-row", "data-card": "notices" },
    h("div", {}, h("h2", {}, t("settings.notices_title")), h("p", { class: "muted" }, t("settings.notices_card_text"))),
    h("button", { type: "button", "data-act": "notices", onclick: () => openNotices() }, t("settings.notices_show"))));
  return cards;
}

// --- Доступ и приватность ---------------------------------------------------------
// Человеку — что сейчас и где это поменять: защита кодом, кто пишет каждому агенту, что
// открыто между проектами. Как именно это устроено (песочницы, запреты инструментов, адрес
// панели) — под «Подробнее».

/** Кто может писать агенту — одной фразой: «3 человека», «никто», «личка закрыта». */
function accessSummaryText(access) {
  if (!access?.ok) return t("privacy.who.unreadable");
  if (access.dmPolicy === "disabled") return t("privacy.who.closed");
  const allowed = (access.allowFrom ?? []).map(String);
  const groups = (access.groups ?? []).length;
  // Свой id владельца (задан при включении защиты) — словом «вы», а не числом.
  const owner = String(state.guard?.ownerUserId ?? "");
  const you = Boolean(owner) && allowed.includes(owner);
  const others = allowed.length - (you ? 1 : 0);
  const parts = [you ? (others ? t("privacy.who.you_and", { count: others }) : t("privacy.who.only_you"))
    : others ? t("privacy.who.people", { count: others }) : t("privacy.who.nobody")];
  if (groups) parts.push(t("privacy.who.groups", { count: groups }));
  return parts.join(", ");
}

function privacyWhoCard() {
  const card = h("div", { class: "card", "data-card": "who" }, h("h2", {}, t("privacy.who.title")), h("p", { class: "muted" }, t("access.full_rights")));
  if (!state.agents.length) {
    card.append(h("p", { "data-empty": "agents" }, t("privacy.who.empty")),
      h("div", { class: "actions" }, h("a", { class: "btn primary", href: "#/new-agent?fresh=1" }, t("nav.new_agent"))));
    return card;
  }
  card.append(h("ul", { class: "who-list" }, state.agents.map((a) => h("li", { "data-agent": a.id },
    h("span", { class: "who-name", title: a.id }, a.purpose || a.id),
    h("span", { class: a.access?.ok === false ? "who-text danger-text" : "who-text muted" }, accessSummaryText(a.access)),
    h("a", { class: "btn small", href: `#/agent/${encodeURIComponent(a.id)}?focus=access` }, t("privacy.who.change"))))));
  card.append(h("div", { class: "callout" }, h("strong", {}, t("privacy.telegram.injection_title")), t("privacy.telegram.injection")),
    techDetails(state.agents.map((a) => [a.purpose || a.id, a.id]), t("common.details"), "privacy:who"));
  // Под тем же «Подробнее» — id агентов с копированием и как устроен доступ в группах.
  card.lastChild.append(h("p", {}, t("access.full_rights_text")), h("p", {}, t("privacy.telegram.groups")));
  return card;
}

function privacyGuardCard() {
  if (state.guard?.enrolled) {
    return h("div", { class: "card", "data-card": "guard" }, h("h2", {}, t("privacy.guard.title")),
      h("p", { "data-guard": "on" }, h("strong", {}, t("privacy.guard.on")), " ", t("privacy.guard.on_text")));
  }
  return h("div", { class: "card", "data-card": "guard" }, h("h2", {}, t("privacy.guard.title")),
    h("div", { class: "callout danger banner", "data-guard": "off" },
      h("div", { class: "banner-text" }, h("strong", {}, t("privacy.guard.off")), h("span", {}, t("privacy.guard.off_text")), guardCliDetails()),
      enrollButton()));
}

function viewPrivacy() {
  return [h("h1", {}, t("nav.access_title")), h("p", { class: "lead" }, t("privacy.lead")),
    privacyGuardCard(),
    privacyWhoCard(),
    h("div", { class: "card", "data-card": "projects" }, h("h2", {}, t("privacy.files.title")),
      h("p", {}, t("privacy.files.text")),
      h("div", { class: "actions" }, h("a", { class: "btn", href: "#/projects" }, t("privacy.files.open_projects"))),
      h("div", { class: "callout danger" }, h("strong", {}, t("privacy.limit.title")), t("privacy.limit.text")),
      h("details", { class: "tech" }, h("summary", {}, t("privacy.files.how")),
        h("p", {}, t("privacy.inside.text")),
        h("p", {}, t("privacy.between.claude")),
        h("p", {}, t("privacy.between.codex")),
        h("p", {}, t("privacy.limit.tech")))),
    h("div", { class: "card", "data-card": "panel" }, h("h2", {}, t("privacy.panel.title")),
      h("p", {}, t("privacy.panel.text")),
      h("details", { class: "tech" }, h("summary", {}, t("common.details")), h("p", {}, t("privacy.panel.tech"))))];
}

// --- Место на диске ------------------------------------------------------------------
function bytesText(n) {
  const units = [t("disk.unit.b"), t("disk.unit.kb"), t("disk.unit.mb"), t("disk.unit.gb")];
  let value = Number(n) || 0;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

// Каталоги агентов по проектам: у прежних установок они лежат по движкам. Кто посреди хода,
// видно до начала: переезд ждёт их (до LAYOUT_WAIT_MINUTES) или прерывает сразу — с
// предупреждением. Во время переезда — его шаги из projects-move.progress.json; сервер панели
// останавливается только на перекладку папок, страница ждёт его и перечитывается. Неудача —
// простыми словами по коду (disk.layout.fail.<код>), а не текстом журнала.
const LAYOUT_WAIT_MINUTES = 15;
const LAYOUT_FAILURES = ["busy-timeout", "quit-no-answer", "quit-partial", "service-stayed", "service-unknown", "folder-busy", "agents-alive"];

function layoutStepText(progress) {
  const p = progress ?? {};
  if (p.step === "waiting") return t("disk.layout.step.waiting", { names: p.names || "—", time: p.until ? clock(p.until) : "—" });
  if (p.step === "stopping") {
    if (!p.total) return t("disk.layout.step.stopping_start");
    return p.waiting ? t("disk.layout.step.stopping_wait", { done: p.done, total: p.total, names: p.waiting }) : t("disk.layout.step.stopping", { done: p.done, total: p.total });
  }
  if (["moving", "starting", "restoring", "done", "failed"].includes(p.step)) return t(`disk.layout.step.${p.step}`);
  return t("disk.layout.step.launching");
}

function layoutFailureText(failure) {
  if (!LAYOUT_FAILURES.includes(failure.code)) return t("disk.layout.failed", { error: failure.error });
  const params = Object.fromEntries(Object.entries(failure.params ?? {}).map(([k, v]) => [k, v === "" ? t("disk.layout.nobody") : v]));
  return t(`disk.layout.fail.${failure.code}`, { names: t("disk.layout.nobody"), ...params });
}

let layoutFollow = null;
let layoutWatch = null;
const layoutBusyKey = (view) => (view.busy ?? []).map((a) => a.key).join("|");
function layoutCard(layout) {
  if (!layout.available) return null;
  const card = h("div", { class: "card", "data-card": "layout" });
  let offline = false;
  let starting = false;
  let shown = layout;
  const render = (view) => { shown = view; card.replaceChildren(...layoutCardBody(view, start)); };
  // Следить за переездом: шаги — по мере записи; сервер вернулся с итогом — перечитать.
  const follow = (view) => {
    clearInterval(layoutWatch);
    clearInterval(layoutFollow);
    let last = view;
    layoutFollow = setInterval(async () => {
      if (!card.isConnected) { clearInterval(layoutFollow); return; }
      try {
        const now = await api("GET", "/api/layout");
        offline = false;
        if (now.available && now.moving) { last = now; render(now); return; }
        clearInterval(layoutFollow);
        location.reload();
      } catch (e) {
        if (e.status === 401) { clearInterval(layoutFollow); return; }
        // Сервер панели остановлен на перекладку папок: последний шаг остаётся с пометкой.
        offline = true;
        render({ ...last, offline });
      }
    }, 2000);
  };
  // До начала: кто занят — заново каждые несколько секунд, пока страница открыта; выбор
  // «подождать / остановить сейчас» появляется и исчезает вслед за ними.
  const watch = () => {
    clearInterval(layoutWatch);
    layoutWatch = setInterval(async () => {
      if (!card.isConnected) { clearInterval(layoutWatch); return; }
      if (starting) return;
      let now;
      try { now = await api("GET", "/api/layout"); } catch (e) { if (e.status === 401) clearInterval(layoutWatch); return; }
      if (starting || !card.isConnected) return;
      if (!now.available) { clearInterval(layoutWatch); card.remove(); return; }
      if (now.moving) { render(now); follow(now); return; }
      if (layoutBusyKey(now) !== layoutBusyKey(shown)) render(now);
    }, 4000);
  };
  // interrupt — только «Остановить сейчас»: без него сервер сам проверяет, не занят ли кто
  // прямо сейчас, и при занятых отвечает 409 — страница снова показывает выбор.
  async function start(options, buttons) {
    starting = true;
    for (const b of buttons) b.disabled = true;
    try { await api("POST", "/api/layout", options); } catch (e) {
      starting = false;
      toast(e.message, true);
      if (e.status === 409) {
        try {
          const now = await api("GET", "/api/layout");
          if (now.available && now.moving) { render(now); follow(now); return; }
          if (now.available) { render(now); return; }
        } catch { /* ниже — прежние кнопки */ }
      }
      for (const b of buttons) b.disabled = false;
      return;
    }
    const view = { ...layout, moving: true, progress: null, failure: null, busy: [] };
    render(view);
    follow(view);
  }
  render(layout);
  if (layout.moving) follow(layout);
  else watch();
  return card;
}

function layoutCardBody(view, start) {
  const head = h("h2", {}, t("disk.layout.title"));
  if (view.moving) {
    return [head, h("p", { class: "callout", role: "status", "data-layout": "progress" }, h("strong", {}, t("disk.layout.running")), " ", layoutStepText(view.progress)),
      view.offline ? h("p", { class: "hint" }, t("disk.layout.offline")) : null].filter(Boolean);
  }
  const error = view.failure ? h("p", { class: "callout danger", "data-layout": "failure" }, layoutFailureText(view.failure)) : null;
  const text = h("p", {}, t("disk.layout.text", { count: view.agents }));
  const busy = view.busy ?? [];
  if (!busy.length) {
    const go = h("button", { type: "button", class: "primary", "data-act": "layout-go" }, t("disk.layout.go"));
    go.addEventListener("click", () => { if (confirm(t("disk.layout.confirm"))) start({ wait: 0 }, [go]); });
    return [head, error, text, h("div", { class: "actions" }, go)].filter(Boolean);
  }
  const names = busy.map((a) => a.name).join(", ");
  const wait = h("button", { type: "button", class: "primary", "data-act": "layout-wait" }, t("disk.layout.wait", { minutes: LAYOUT_WAIT_MINUTES }));
  const now = h("button", { type: "button", class: "danger", "data-act": "layout-now" }, t("disk.layout.now"));
  wait.addEventListener("click", () => start({ wait: LAYOUT_WAIT_MINUTES }, [wait, now]));
  now.addEventListener("click", () => { if (confirm(t("disk.layout.now_confirm", { names }))) start({ wait: 0, interrupt: true }, [wait, now]); });
  return [head, error, text,
    h("div", { class: "callout", "data-layout": "busy" }, h("strong", {}, t("disk.layout.busy_title", { count: busy.length })), " ", names),
    h("p", { class: "hint" }, t("disk.layout.busy_hint", { minutes: LAYOUT_WAIT_MINUTES })),
    h("div", { class: "actions" }, wait, now)].filter(Boolean);
}

// Главное — сколько занимает каждый агент; id агента — в подсказке, проект — названием, пути
// папок — под «Подробнее» с копированием. Время подсчёта — «5 мин назад», точное — в подсказке.
async function viewDisk(refresh = false) {
  const layout = await api("GET", "/api/layout");
  const data = await api(refresh ? "POST" : "GET", refresh ? "/api/disk/refresh" : "/api/disk");
  const total = data.roots.reduce((sum, r) => sum + r.bytes, 0);
  const projectName = (id) => state.projects.find((p) => p.id === id)?.name ?? id ?? "—";
  const rows = data.agents.map((a) => h("tr", { "data-agent": a.name },
    h("td", { title: a.name }, h("strong", {}, a.purpose || a.name)),
    h("td", {}, projectName(a.project)),
    h("td", { class: "num" }, bytesText(a.stateBytes)),
    h("td", { class: "num" }, bytesText(a.transcriptBytes)),
    h("td", { class: "num" }, h("strong", {}, bytesText(a.stateBytes + a.transcriptBytes)))));
  const button = h("button", { type: "button", class: "btn", "data-act": "disk-refresh", onclick: async () => {
    button.disabled = true;
    button.textContent = t("disk.counting");
    // Пока считалось, человек мог уйти на другую страницу: тогда ответ ничего не трогает.
    const seq = renderSeq;
    try {
      const content = await viewDisk(true);
      if (seq === renderSeq && routePathOf() === "/disk") $view.replaceChildren(...content.flat().filter(Boolean));
    } catch (error) { toast(error.message, true); button.disabled = false; button.textContent = t("disk.refresh"); }
  } }, t("disk.refresh"));
  const counted = new Date(data.computedAt);
  const countedNow = AgentDash.countedText(data.computedAt, Date.now());
  const agents = rows.length
    ? h("div", { class: "table-scroll" }, h("table", { class: "disk-table" }, h("thead", {}, h("tr", {}, [t("disk.col.agent"), t("disk.col.project"), t("disk.col.files"), t("disk.col.transcripts"), t("disk.col.total")].map((x, i) => h("th", { class: i > 1 ? "num" : null }, x)))),
      h("tbody", {}, rows)))
    : h("div", { "data-empty": "agents" }, h("p", { class: "muted" }, t("disk.no_agents")),
      h("div", { class: "actions" }, h("a", { class: "btn primary", href: "#/new-agent?fresh=1" }, t("nav.new_agent"))));
  return [h("div", { class: "page-head" }, h("h1", {}, t("disk.title")), button),
    h("p", { class: "lead" }, t("disk.lead", { total: bytesText(total) }), countedNow ? " " : null,
      countedNow ? liveText(h("span", { class: "muted", "data-live": "disk-counted", title: counted.toLocaleString(uiLocale()) }), (at) => AgentDash.countedText(data.computedAt, at)) : null),
    ...[layoutCard(layout)].filter(Boolean),
    h("div", { class: "card" }, h("h2", {}, t("disk.agents")), agents,
      rows.length ? techDetails(data.agents.map((a) => [a.purpose || a.name, a.name]), t("disk.ids"), "disk:ids") : null),
    h("div", { class: "card", "data-card": "folders" }, h("h2", {}, t("disk.folders")),
      h("table", { class: "disk-table" }, h("tbody", {}, data.roots.map((r) => h("tr", {}, h("td", {}, t(`disk.root.${r.id}`)), h("td", { class: "num" }, bytesText(r.bytes)))))),
      h("p", { class: "hint" }, t("disk.other", { claude: bytesText(data.otherClaude), codex: bytesText(data.otherCodex) })),
      techDetails(data.roots.map((r) => [t(`disk.root.${r.id}`), r.path]), t("disk.where"), "disk:paths")),
    h("div", { class: "callout" }, t("disk.note"))];
}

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
let routePath = null;
// Номер последней перерисовки: ответ медленной страницы, на которую уже не смотрят, не
// затирает ту, куда человек перешёл, и её «Загружаю…» — тоже.
let renderSeq = 0;
function showLoading(path) {
  setPageClasses(path);
  $view.replaceChildren(h("p", { class: "muted page-loading", role: "status" }, t("common.loading")));
}
/** Вид страницы по её пути: обзор — свой, таймеры и расписание — во всю ширину (пять колонок
 *  таблицы и строки запусков не жмутся). И для «Загружаю…» и ошибки: иначе их рисовал бы вид обзора. */
function setPageClasses(path) {
  document.body.classList.toggle("on-dash", path === "/");
  document.body.classList.toggle("wide-main", path === "/timers" || path === "/schedule");
  document.body.classList.remove("nav-open");
}

async function render() {
  const [path, query] = (location.hash.slice(1) || "/").split("?");
  const params = new URLSearchParams(query || "");
  for (const a of document.querySelectorAll(".side a[data-nav]")) a.classList.toggle("active", a.dataset.nav === path || (path.startsWith("/agent/") && a.dataset.nav === "/"));
  // Переход на страницу, которая грузится дольше мгновения (место на диске считается, настройки
  // спрашивают модели), — «Загружаю…» вместо прежней страницы. Перерисовка той же страницы
  // (после сохранения) прежнее не стирает: прокрутка и фокус остаются.
  const seq = ++renderSeq;
  const slow = routePath !== path ? setTimeout(() => { if (seq === renderSeq) showLoading(path); }, 300) : null;
  try {
    let content;
    if (path === "/projects") content = viewProjects();
    else if (path === "/new-agent") content = viewNewAgent(params);
    else if (path === "/privacy") content = viewPrivacy();
    else if (path === "/disk") content = await viewDisk();
    else if (path === "/timers") content = await viewTimers();
    else if (path === "/schedule") content = await viewSchedule();
    else if (path === "/settings") content = await viewSettings();
    else if (path.startsWith("/agent/")) content = await viewAgent(decodeURIComponent(path.slice(7)));
    else content = viewDashboard();
    if (seq !== renderSeq) return;
    $view.replaceChildren(...content.flat().filter(Boolean));
    setPageClasses(path);
    if (path === "/") updateDashboard();
  } catch (error) {
    if (seq !== renderSeq) return;
    // Человеку — что случилось и что делать. Сервер ответил ошибкой (status) — его фраза уже
    // на языке панели, она и на виду; не ответил вовсе — «панель не ответила». Текст — под
    // «Подробнее» с копированием.
    const answered = Boolean(error?.status);
    const retry = h("button", { type: "button", class: "primary", onclick: () => { retry.disabled = true; retry.textContent = t("common.loading"); render(); } }, t("common.retry"));
    setPageClasses(path);
    $view.replaceChildren(h("div", { class: "callout danger page-error", role: "alert" },
      h("strong", {}, t("common.page_failed")), answered ? String(error.message) : t("common.page_failed_text"),
      h("div", { class: "actions" }, retry),
      techDetails([[t("common.error"), String(error?.message ?? error)]])));
  } finally {
    clearTimeout(slow);
  }
  const moved = routePath !== path;
  routePath = path;
  applySelection();
  // ?focus=<id> — сразу к нужному разделу (из «Первых шагов»: доступ агента). Иначе новая
  // страница — с начала, а обзор по возврату — как был (restoreOverview).
  if (params.get("focus")) document.getElementById(params.get("focus"))?.scrollIntoView({ block: "start" });
  else if (moved && !(path === "/" && restoreOverview())) window.scrollTo(0, 0);
}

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
  // Перед перерисовкой — свежие данные; дольше мгновения — «Загружаю…» уже сейчас (render
  // ставит свой, но только после этих запросов).
  const seq = renderSeq, to = routePathOf();
  const slow = setTimeout(() => { if (seq === renderSeq && routePathOf() === to) showLoading(to); }, 300);
  await Promise.all([refresh(), refreshFleet()]).catch(() => {});
  clearTimeout(slow);
  render(); });

// Опрос статуса: снимок супервизора — маленький файл, чтение дешёвое. Пока
// вкладка скрыта, страница не спрашивает ничего: панель живёт на машине, где
// работают агенты, и лишний процессор ей ни к чему.
const STATUS_POLL_MS = 4000;
async function pollFleet() {
  if (stopped || document.visibilityState !== "visible") return;
  // Без поля now: оно меняется на каждом ответе, и страница перерисовывалась бы впустую.
  const signature = () => JSON.stringify(fleet && { ...fleet, now: null });
  const before = signature();
  try { await refreshFleet(); } catch { return; }
  if (signature() !== before) rerenderLive();
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") pollFleet(); });

(async () => {
  try {
    // Без токена страницы (окно перезагрузили, вкладку открыли руками) программа входит
    // заново сама; браузер уходит на страницу «нужен вход» сервера.
    if (!csrf) { relogin(); return; }
    await loadI18n();
    // Язык ещё не выбран — сначала он, до любого другого интерфейса.
    if (!i18n.language) await chooseLanguage({ first: true });
    await Promise.all([refresh(), refreshFleet()]);
    render();
    refreshAccounts().catch(() => {});
    refreshUpdate();
    document.getElementById("stop-btn").addEventListener("click", openStopDialog);
    // Новую версию сервер ищет сам не чаще раза в 6 часов; страница спрашивает его раз в час.
    setInterval(() => { if (document.visibilityState === "visible") refreshUpdate(); }, 3600_000);
    setInterval(pollFleet, STATUS_POLL_MS);
    // Реестр и расход подписки меняются реже — их раз в 30 секунд.
    setInterval(async () => {
      if (stopped || document.visibilityState !== "visible") return;
      try {
        await refresh();
        refreshAccounts().catch(() => {});
        const path = location.hash.slice(1) || "/";
        if (path === "/") updateDashboard();
        // Расписание перерисовывается целиком: линия «сейчас» и прошедшие запуски сдвигаются со временем.
        else if (path === "/schedule" && !document.querySelector("dialog[open]")) render();
      } catch { /* сессия истекла — подскажет следующее действие */ }
    }, 30000);
  } catch (error) {
    $view.replaceChildren(h("div", { class: "callout danger" }, error.message));
  }
})();
