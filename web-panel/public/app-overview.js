// Страница панели: обзор — таблица агентов по проектам и строки их чатов, полоса
// «Требуют внимания», «Первые шаги» (#/).
"use strict";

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

/** Строка агента как часть таблицы: в данных — всё, что она показывает и чем отвечает на нажатия. */
function rowPart(row, item, running) {
  const entry = row.entry;
  return PageParts.part(row.key, [row, item, running, row.registry && row.id === selection.agent, sinceText(entry), entry?.lastActivity ? ago(entry.lastActivity) : "",
    timerChips(state.timers, row.timerAgent)], () => agentRow(row, item));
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
    // Секретарь гасится в резерв (app-state.js, stopActionOf): значок тот же, подпись «В резерв».
    main = actionIcon(stopActionOf(entry), row.key, "stop");
    restart = actionIcon("restart", row.key);
  } else {
    main = canStart(entry, row.disabled) ? actionIcon("start", row.key, "start", startLabelOf(entry))
      : h("button", { class: "ib", type: "button", disabled: true, title: entry.state === "starting" ? t("dash.start_window_open") : t("dash.start_nothing"), "aria-label": entry.state === "starting" ? t("dash.start_window_open") : t("dash.start_nothing") }, icon("start"));
    restart = h("button", { class: "ib", type: "button", disabled: true, "aria-hidden": "true", tabindex: "-1" }, icon("restart"));
  }
  const menuItems = () => [
    running && entry && alive ? [actionLabel(stopActionOf(entry)), () => runAction(stopActionOf(entry), row.key)] : null,
    running && entry && alive ? [actionLabel("restart"), () => runAction("restart", row.key)] : null,
    running && entry && !alive && canStart(entry, row.disabled) ? [startLabelOf(entry), () => runAction("start", row.key)] : null,
    running && canReserve(entry) ? [actionLabel("reserve"), () => runAction("reserve", row.key)] : null,
    item ? [item.fix.action ? actionLabel(item.fix.action) : item.fix.label, () => (item.fix.action ? runAction(item.fix.action, row.key) : open()), "accent"] : null,
    [t("log.title_short"), showLog],
    row.registry ? [t("dash.settings"), () => navigate(`/agent/${row.id}`)] : null,
  ];
  const warns = row.registry ? item?.warnings ?? [] : [];
  const activity = entry?.lastActivity ? ago(entry.lastActivity) : "";
  const since = sinceText(entry);
  return h("div", {
    class: `row agent-row${item ? " al" : ""}${entry?.state === "reserve" ? " reserve" : ""}${row.registry && row.id === selection.agent ? " selected" : ""}`, role: "row", tabindex: "0", "data-key": row.key,
    "data-id": row.registry ? row.id : null, "aria-selected": row.registry ? (row.id === selection.agent ? "true" : "false") : null,
    onclick: open, onkeydown: (e) => { if (e.key === "Enter" && e.target === e.currentTarget) open(); },
  },
  h("div", { class: "nm", role: "cell", title: `${row.name} — ${row.id}${row.role ? ` · ${row.role}` : ""}${warns.length ? `\n${warns.join("; ")}` : ""}` },
    // Что не так — в подсказке и кнопкой в «Действиях» (fixButton): обрезанное «не подк…» рядом
    // с именем дублировало бы кнопку и съедало бы ширину имени.
    h("b", {}, row.name),
    // Память агента со всеми его процессами — обновляется на месте (applyMemory, app-state.js).
    h("span", { class: "mem", "data-mem-key": row.key, title: t("mem.row_title") }, agentMemoryText(row.key))),
  // Состояние и с какого времени оно держится — в одной ячейке («спит с 17:48»);
  // отдельно — когда агенту последний раз писали или он отвечал: в одной
  // колонке «С · активность» непонятны ни «с», ни цифры.
  h("div", { class: "st-cell", role: "cell", title: sinceTitle(entry) },
    statusBadge(entry, { stale: !running }), since ? h("span", { class: "since" }, since) : null),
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
  return chats.map((chat) => PageParts.part(`${row.key}/${chat.key}`, [chat, chat.lastActivity ? ago(chat.lastActivity) : "", on(chat), Boolean(row.registry), fleet?.supervisor.running], () => h("div", { class: `row chat-row${row.registry ? " pickable" : ""}${on(chat) ? " selected" : ""}`, role: "row", "data-key": `${row.key}/${chat.key}`,
    "data-id": row.registry ? row.id : null, "data-chat": chat.key, onclick: pick(chat) },
    h("div", { class: "nm", role: "cell", title: chat.blocked ?? "" }, h("span", { class: "chat-mark", "aria-hidden": "true" }), h("b", {}, chatTitle(chat)),
      h("span", { class: "id mono" }, chat.profile === "full" ? t("chat.profile_full") : t("chat.profile_limited_short"))),
    h("div", { class: "st-cell", role: "cell" }, statusBadge({ state: chat.state, label: chat.stateLabel })),
    h("div", { class: "when", role: "cell" }, chat.lastActivity ? ago(chat.lastActivity) : h("span", { class: "none" }, "—")),
    h("div", { class: "eng", role: "cell" }, chat.queue ? t("chat.queue", { count: chat.queue }) : ""),
    h("div", { class: "tm-cell", role: "cell" }),
    h("div", { class: "acts", role: "cell" }, fleet?.supervisor.running ? chatButtons(row.key, chat) : null))));
}

/** Свёрнут ли проект на экране: пока идёт поиск, проект с найденным агентом раскрыт (выбор человека не меняется). */
function groupCollapsed(group) { return dash.collapsed.has(group.id) && !dash.q.trim(); }

function groupHead(group, visible, attentionKeys) {
  const working = group.rows.filter((r) => r.entry?.state === "working").length;
  const timers = (state.timers ?? []).filter((t) => group.rows.some((r) => r.timerAgent === t.agent)).length;
  const attn = group.rows.filter((r) => attentionKeys.has(r.key)).length;
  const toggle = () => { if (groupCollapsed(group)) dash.collapsed.delete(group.id); else dash.collapsed.add(group.id); saveCollapsed(); updateDashboard(); };
  // Фильтр или поиск скрыли часть: первым — сколько видно из скольких, а не общее число.
  const countText = visible !== group.rows.length ? t("dash.group.shown_of", { count: visible, total: group.rows.length }) : t("dash.agents_count", { count: group.rows.length });
  const { rows: _, ...about } = group;
  return PageParts.part("head", [about, group.rows.length, countText, working, timers, attn], () => h("div", { class: "grp", role: "row" },
    h("button", { class: "tg", type: "button", title: group.workDir ? t("dash.group.workdir_title", { dir: group.workDir }) : null, onclick: toggle },
      h("span", { class: "pj-ic" }, icon("folder")), h("span", { class: "pj-name" }, group.name), icon("chevron")),
    h("span", { class: "pj-pills meta" },
      h("span", { class: "pj-pill", "data-says": true }, countText),
      // Нули не показываются: «0 в работе» и «0 таймеров» — шум.
      working ? h("span", { class: "pj-pill on", "data-says": true }, t("dash.group.working", { count: working })) : null,
      timers ? h("span", { class: "pj-pill opt" }, t("dash.timers_count", { count: timers })) : null,
      attn ? h("span", { class: "pj-pill pj-att" }, t("dash.group.attention", { count: attn })) : null),
    group.note ? h("span", { class: "meta dim" }, group.note) : null,
    group.isolation === "separate-user" ? h("span", { class: "meta" }, `· ${t("project.isolation_separate_short")}`) : null,
    group.id !== OUTSIDE && group.rows.length === 0 ? h("a", { class: "meta", href: `#/new-agent?project=${group.id}` }, t("dash.group.add_agent")) : null), (head) => {
    const collapsed = groupCollapsed(group);
    head.classList.toggle("collapsed", collapsed);
    head.querySelector(".tg").setAttribute("aria-expanded", String(!collapsed));
  });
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

// --- Первые шаги ------------------------------------------------------------------
// Новичок видит на обзоре список шагов по порядку (порядок и «сделано» — onboardingSteps
// в dash.js). Блок перерисовывается только когда меняется сделанное: опрос статуса
// каждые 4 с иначе стирал бы введённый код и показанный QR.
let onboardingEl = null;
let onboardingSig = "";

async function startSupervisorNow(button) {
  if (button) button.disabled = true;
  try { await api("POST", "/api/supervisor/start"); toast(t("sup.starting")); } catch (error) { toast(error.message, true); }
  setTimeout(async () => { await refreshFleet().catch(() => {}); rerenderLive(); }, 3000);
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
  const sig = JSON.stringify([plan.steps.map((s) => s.done), Boolean(enrolling()), Boolean(fleet?.supervisor.starting)]);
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
    label, h("b", { "data-says": true }, String(count)));
  const counts = new Map();
  for (const row of rows) if (row.entry) counts.set(row.entry.state, (counts.get(row.entry.state) ?? 0) + 1);
  const list = [["", t("dash.filter_all"), rows.length], ...(fleet?.states ?? []).filter((s) => !s.fix && counts.get(s.code)).map((s) => [s.code, s.label, counts.get(s.code)]),
    ...(attentionKeys.size ? [["attention", t("dash.filter_attention"), attentionKeys.size, " cnt-att"]] : [])];
  return PageParts.part("counts", [dash.filter, list], () => h("div", { class: "counts", role: "group", "aria-label": t("dash.filter_state") }, list.map((one) => seg(...one))));
}

/** «Скрыть спящих»: в списке остаются те, у кого есть живая сессия. Число — сколько строк он убирает. Помнится в браузере. */
function awakeToggle(rows) {
  const asleep = rows.filter((row) => !AgentDash.isAwake(row.entry)).length;
  return PageParts.part("awake", asleep, () => h("button", { class: "awake-toggle", type: "button", role: "switch",
    title: t("dash.awake_hint"), onclick: () => {
      dash.awakeOnly = !dash.awakeOnly;
      try { localStorage.setItem(AWAKE_KEY, dash.awakeOnly ? "1" : "0"); } catch { /* приватный режим */ }
      updateDashboard();
    } }, h("span", { class: "knob", "aria-hidden": "true" }), t("dash.awake_only"), asleep ? h("b", {}, String(asleep)) : null), (toggle) => {
    // На той же кнопке: бегунок переезжает, а не появляется на новом месте.
    toggle.classList.toggle("on", dash.awakeOnly);
    toggle.setAttribute("aria-checked", String(dash.awakeOnly));
  });
}

/** Каркас обзора строится один раз: поиск и фильтры не теряют фокус при обновлении статуса. */
function viewDashboard() { return [PageParts.part("dash", 0, dashFrame)]; }
function dashFrame() {
  const search = h("input", { type: "search", placeholder: t("dash.search_placeholder"), "aria-label": t("dash.search"), value: dash.q,
    oninput: (e) => { dash.q = e.target.value; updateDashboard(); } });
  const projectSel = h("select", { class: "sel", id: "dash-project", "data-instant": true, "aria-label": t("dash.col.project"), onchange: (e) => { dash.project = e.target.value; updateDashboard(); } });
  const collapseAll = h("button", { class: "btn ghost", type: "button", id: "dash-collapse", onclick: () => {
    const groups = dashGroups(dashRows());
    const allCollapsed = groups.every((g) => dash.collapsed.has(g.id));
    for (const g of groups) { if (allCollapsed) dash.collapsed.delete(g.id); else dash.collapsed.add(g.id); }
    saveCollapsed(); updateDashboard();
  } }, t("dash.collapse_all"));
  return h("div", { id: "dash", class: "dash" },
    h("div", { id: "dash-notes" }),
    h("div", { class: "tool", id: "dash-tool" }, h("div", { id: "dash-counts" }), h("div", { id: "dash-mem", class: "mem-total", hidden: true })),
    h("div", { id: "dash-attn" }),
    h("div", { class: "tbl", id: "dash-table" },
      h("div", { class: "filt" }, h("label", { class: "search" }, icon("search"), search), projectSel, h("div", { class: "grow" }), collapseAll),
      h("div", { class: "tbl-scroll" }, h("div", { class: "tbl-in", role: "table", "aria-label": t("dash.table") },
        // «Последнее сообщение» в узкую колонку не помещается — там короткая подпись (style.css), полная — в подсказке.
        h("div", { class: "row hd", role: "row" }, [t("dash.col.agent"), t("dash.col.status"), [t("dash.col.last_message"), t("dash.col.last_message_short")], t("dash.col.model"), t("dash.col.timers"), t("dash.actions")].map((label, i) =>
          h("div", { role: "columnheader", class: i === 5 ? "acts" : "", title: Array.isArray(label) ? label[0] : null },
            Array.isArray(label) ? [h("span", { class: "lbl-full" }, label[0]), h("span", { class: "lbl-short" }, label[1])] : label))),
        h("div", { id: "dash-body" })))));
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
  notes.push(trayNote());
  // Пустая таблица с заголовками новичку ничего не говорит: без агентов её нет.
  for (const id of ["dash-tool", "dash-table"]) document.getElementById(id).hidden = rows.length === 0;
  // Те же узлы не переставляются: иначе поле ввода в «Первых шагах» теряло бы фокус на каждом опросе.
  const notesEl = document.getElementById("dash-notes");
  const noteList = notes.filter(Boolean);
  if (noteList.length !== notesEl.children.length || noteList.some((n, i) => notesEl.children[i] !== n)) notesEl.replaceChildren(...noteList);
  const { part, place } = PageParts;
  place(document.getElementById("dash-counts"), [countsBar(rows, attentionKeys), awakeToggle(rows)]);
  fillMemoryTotal(document.getElementById("dash-mem"));
  place(document.getElementById("dash-attn"), [items.length ? part("attn", [items, dash.attentionOpen, running, window.innerWidth <= 720], () => attentionStrip(items, rows)) : null], { enter: "new" });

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
    if (!collapsed) for (const row of visible) inner.push(rowPart(row, attentionByKey.get(row.key), running), ...chatSubRows(row));
    body.push(part(`group:${group.id}`, group.name, () => h("section", { class: "pgrp", role: "rowgroup", "aria-label": t("dash.group.aria", { name: group.name }) }), (section) => {
      // Раскрыли — строки проявляются; сам раздел новый — проявляется он, а не каждая строка.
      place(section, inner, { enter: section.childElementCount ? "new" : "" });
      section.classList.toggle("collapsed", collapsed);
    }));
  }
  if (!body.length && rows.length) body.push(h("div", { class: "empty-row" }, t("dash.no_match")));
  place(document.getElementById("dash-body"), body);
  // Карточка выбранного агента — по тому же снимку: состояние, плашка «нужно решение», чаты.
  window.LiverCard?.refresh();
}
