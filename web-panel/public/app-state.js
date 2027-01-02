// Страница панели: общее состояние и опрос. Снимок панели (state, GET /api/state) и флота
// (fleet, GET /api/status), возможности движков и подписи моделей, шапка (лимиты подписки,
// служба), действия пульта, часы страницы, аккаунты провайдеров, живое состояние (liveState).
"use strict";

async function refresh() {
  state = await newest("/api/state");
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

/** Модель по id: из списка движка, а у каталога панели — и из прошлых моделей (legacyModels):
 *  агент на прошлой модели работает дальше и показан её подписью. Неизвестная — null. */
function modelEntry(id, engine = "claude") {
  const legacy = engineCaps(engine)?.modelSource === "catalog" ? state.legacyModels ?? [] : [];
  return modelsFor(engine).find((m) => m.id === id) ?? legacy.find((m) => m.id === id) ?? null;
}

function modelLabel(id, engine = "claude") {
  return modelEntry(id, engine)?.label ?? id;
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
  minimal: t("agent.effort_level.minimal"), low: t("agent.effort_level.low"), medium: t("agent.effort_level.medium"), high: t("agent.effort_level.high"),
  xhigh: t("agent.effort_level.xhigh"), max: t("agent.effort_level.max"), ultra: t("agent.effort_level.ultra"),
});

const { onboardingSteps, attentionItems, shortWhen, timerChips, scheduleByHour, scheduleSummary, RUN_NOTES } = globalThis.AgentDash;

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
 * нет. Пока статус аккаунтов не пришёл — только лимит
 * Claude из состояния.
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
 * всё в порядке, строка «служба работает, с 21:55, сон включён» человеку ничего не даёт;
 * подробности — в «Настройках».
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
  start: "row", stop: "row", reserve: "row", restart: "row", wake: "agent-page", model: "agent-page", timers: "agent-page",
  // Сон — в «Настройках»: выключенный сон держит всех агентов в памяти, кнопке не место на виду.
  // «Проверить» кнопки нет: состояние приходит на страницу само.
  "stop-all": "stop-dialog", sleep: "settings", refresh: "none", quit: "stop-dialog",
  // Пауза агентов — выключатель в шапке (pause.js) и пункт меню значка в трее.
  pause: "header",
  // Действия одного чата агента в режиме «сессия на чат»: строка чата в обзоре и раздел «Чаты».
  "chat-stop": "chat", "chat-restart": "chat", "chat-reset-context": "chat", "chat-resume-loop": "chat",
};

function actionLabel(id) { return fleet?.actions.find((a) => a.id === id)?.label ?? id; }
function stateOf(code) { return fleet?.states.find((s) => s.code === code) ?? null; }

function applyFleet(next) {
  fleet = next;
  renderSupervisorInfo();
  if (typeof renderPause === "function") renderPause(); // pause.js
  return fleet;
}
/** Спросить сейчас (переход, после действия); сам по себе снимок приходит с живым состоянием (liveState). */
async function refreshFleet() { return applyFleet(await newest("/api/status")); }

function fleetAgent(key) { return fleet?.agents.find((a) => a.key === key) ?? null; }
const ALIVE_STATES = new Set(["working", "idle", "online", "manual", "no-channel", "trust-prompt", "duplicate", "api-stall", "need-login", "limit"]);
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
// только в видимом окне (опрос страницы, polls.js), без запроса к серверу (AgentDash.createLiveClock).
const liveClock = AgentDash.createLiveClock({ every: LiverPolls.every });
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
  const known = stateOf(entry.state);
  const tone = stale ? "unknown" : known?.tone ?? "unknown";
  const needsHuman = !stale && Boolean(known?.fix);
  const agent = state?.agents.find((a) => a.key === entry.key);
  return h("span", { class: `status st-${tone}${needsHuman ? " tag" : ""}`, "data-says": true, title: stale ? t("status.stale_title") : AgentDash.stateHint(known, agent) }, entry.label);
}

// «с 17:48», «с ~17:48» или «с ?» (AgentDash.sinceView) и подсказка к нему.
function sinceText(entry) {
  const view = AgentDash.sinceView(entry);
  if (view.kind === "unknown") return t("common.since_unknown");
  if (!view.kind) return "";
  return t(view.kind === "approx" ? "common.since_approx" : "common.since", { time: clock(view.time) });
}
function sinceTitle(entry) {
  const view = AgentDash.sinceView(entry);
  if (view.kind === "unknown") return t("dash.state_since_unknown_title");
  if (!view.kind) return "";
  return t(view.kind === "approx" ? "dash.state_since_approx_title" : "dash.state_since_title", { time: new Date(view.time).toLocaleString(uiLocale()) });
}

// Команды не блокируют друг друга: супервизор исполняет их по очереди сам.
// Блокируется только нажатая кнопка — от двойного клика.
async function runAction(action, target, value, button) {
  const finish = LiverUnfinished.begin();   // между вопросами об итоге запросов нет, а ждать его некому, кроме страницы
  if (button) button.disabled = true;
  try {
    let result = await api("POST", "/api/actions", { action, target, value });
    if (!result.done) {
      toast(t("action.accepted", { action: actionLabel(action) }));
      // Остановка Codex ждёт сохранения истории до 25 секунд — ждём ответ дольше. Ожидание
      // разовое, после нажатия, и идёт и в скрытом окне: иначе итог команды потерялся бы.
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
    finish();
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
function actionIcon(id, target, name = id, label = actionLabel(id)) {
  return h("button", {
    class: "ib", type: "button", "data-action": id, title: label, "aria-label": label,
    onclick: (e) => { e.stopPropagation(); runAction(id, target, undefined, e.currentTarget); },
  }, icon(name));
}

/** Состояния, в которых агент спит и поднимется на сообщение: запуск зовётся «Разбудить». */
const SLEEP_STATES = new Set(["sleeping", "sleep-probe-failed"]);

/**
 * Секретарь держится в резерве (состояние «в резерве», console-core/agent-states.json): его
 * «Остановить» — это «В резерв», а запуск из резерва зовётся «Вернуть из резерва». У агентов
 * Claude и Codex резерва нет — они спят, пока им не пишут.
 */
const isSecretary = (entry) => entry?.kind === "secretary";
/** Чем гасить живого: у секретаря — «В резерв» (та же остановка с отметкой), у прочих — «Остановить». */
const stopActionOf = (entry) => (isSecretary(entry) ? "reserve" : "stop");
/** Подпись запуска: спящего — «Разбудить», секретаря в резерве — «Вернуть из резерва», иначе своя. */
function startLabelOf(entry) {
  if (SLEEP_STATES.has(entry?.state)) return t("agent.live.wake_up");
  return entry?.state === "reserve" ? t("agent.live.from_reserve") : actionLabel("start");
}
/** Упавшего секретаря (не живого и не в резерве) можно отправить в резерв, не поднимая. */
const canReserve = (entry) => isSecretary(entry) && !isAlive(entry) && entry.state !== "reserve";

/**
 * Кнопки агента (страница агента и карточка обзора) по состоянию: живой — «Остановить» (у
 * секретаря «В резерв») и «Перезапустить»; спящий — «Разбудить» (тот же запуск); остановленный —
 * «Запустить» (секретарь в резерве — «Вернуть из резерва»), упавший секретарь — ещё и «В резерв».
 * Остановить спящего служба не умеет (процесса нет), поэтому у него этой кнопки нет.
 */
function cardActions(entry, disabled) {
  if (!fleet?.supervisor.running || !entry) return [];
  if (isAlive(entry)) return [isSecretary(entry) ? actionButton("reserve", entry.key) : actionButton("stop", entry.key), actionButton("restart", entry.key)];
  const reserve = canReserve(entry) ? [actionButton("reserve", entry.key)] : [];
  // «запускается» — окно уже открыто: второй «Запустить» поднял бы дубль.
  if (disabled || entry.state === "need-token" || entry.state === "starting") return reserve;
  return [actionButton("start", entry.key, { primary: true, label: startLabelOf(entry) }), ...reserve];
}

/** Можно ли предложить «Запустить»: «запускается» уже открыло окно, у выключенного и без токена запускать нечего. */
function canStart(entry, disabled) {
  return Boolean(entry) && !disabled && entry.state !== "need-token" && entry.state !== "starting";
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

// --- Аккаунты провайдеров: подключение и лимиты (console-core/accounts.mjs) ---------
let accounts = null;
let accountsWatch = null;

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
  accountsWatch?.stop();
  const startedAt = Date.now();
  // Пока окно скрыто (вход идёт в браузере), не спрашивает; вернулись в окно — сразу.
  accountsWatch = LiverPolls.every(5000, async () => {
    try {
      const now = await refreshAccounts(true);
      if (now?.[kind]?.connected || Date.now() - startedAt > 10 * 60_000) {
        if (now?.[kind]?.connected) toast(kind === "codex" ? t("account.connected_chatgpt") : t("account.connected_claude"));
        redraw?.();
        return false;
      }
    } catch { /* сеть или сессия — следующая попытка */ }
    return true;
  });
}

// --- Живое состояние (GET /api/live, live.js): приходит, когда изменилось, и только в видимое окно ---
// Части: статус флота, память агентов — здесь, консоли — terminals.js. Начинают консоли, до первых данных: пока
// человек выбирает язык, страница тоже должна узнать, что сервер требует войти заново (401).
const liveState = LiverLive.createLive({ polls: LiverPolls, ask: (path, signal) => request("GET", path, undefined, signal),
  number: nextAsk, shown: (path, asked, answer) => remember(path, answer, asked) });
liveState.part("status", { path: "/api/status", when: () => !stopped && Boolean(state && fleet), onData: (next) => { applyFleet(next); rerenderLive(); } });

// --- Память агентов вживую (подписи — memory.js) --------------
let memory = null;
/** Раз в сколько секунд сервер снимает память (web-panel/server-memory.mjs) — для подписей. */
const MEMORY_SECONDS = 5;
// Нужна только странице, где память видна (обзор, страница агента, карточка); переход на
// такую страницу — сразу запрос (render, app.js).
const showsMemory = () => Boolean(document.querySelector("[data-mem-key], #dash-mem, #agent-mem"));
liveState.part("memory", { when: () => !stopped && showsMemory(), onData: (report) => { memory = report; applyMemory(); } });
/** Текст узла — только когда он другой: та же запись перерисовывала бы его впустую. */
function setText(el, text) { if (el.textContent !== text) el.textContent = text; }
function memText(mb) { return AgentMemory.memoryText(mb, uiLocale()); }
/** Память агента со всеми его процессами словами; не знаем — "". */
function agentMemoryText(key) { return memText(AgentMemory.agentMemory(memory, key)?.mb) ?? ""; }
/** Итог над таблицей обзора: все агенты, свободная память машины, общие службы. */
function fillMemoryTotal(el) {
  if (!el) return;
  const text = AgentMemory.totalLine(memory, uiLocale()) ?? "";
  setText(el, text);
  const title = [t("mem.total_title", { seconds: MEMORY_SECONDS }), AgentMemory.metricHint(memory)].filter(Boolean).join("\n");
  if (el.title !== title) el.title = title;
  el.hidden = !text;
}
/** Новый отчёт — подписи на месте: таблица, карточка и фокус не перерисовываются. */
function applyMemory() {
  for (const el of document.querySelectorAll("[data-mem-key]")) setText(el, agentMemoryText(el.dataset.memKey));
  fillMemoryTotal(document.getElementById("dash-mem"));
  const block = document.getElementById("agent-mem");
  if (block?.dataset.key) refreshMemoryBlock(block);
}
