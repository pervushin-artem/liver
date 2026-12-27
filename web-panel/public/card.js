// Карточка агента справа на обзоре (макет D, как в CRM): кто он и что с ним — состояние и с
// какого времени, проект, движок и модель, действия пульта; вкладки «Обзор», «Переписка»,
// «Таймеры», «История» (что с агентом случалось — GET /api/agents/<id>/history). Выбор агента держит app.js (адрес #/?agent=<id>&chat=<ключ>), карточка его только
// читает — LiverCard.show(selection) из applySelection, как и ящик «Работа агента» внизу
// (terminals.js). «Настройки» в шапке ведут на страницу агента с её начала; «← Обзор» оттуда
// возвращает карточку на той же вкладке (snapshot/restore, app.js). × и первый Esc закрывают карточку, выбор и ящик остаются на агенте; второй
// Esc снимает выбор (AgentDash.escapeStep). Живая работа — в ящике: «Сейчас» карточка берёт из
// его ленты (событие liver:activity), «ход виден внизу ↓» разворачивает его (LiverDock.expand).
// У «сессии на чат» под заголовком разговора в «Переписке» — действия показанного чата, те же кнопки, что
// на странице агента и в строке чата таблицы (chatButtons). Телефон (раскладка sheet): карточка —
// лист во весь экран, ящик переезжает в её последнюю вкладку «Работа» (LiverDock.embed), а
// отдельной полосы внизу нет.
// Опирается на app.js (h, t, api, icon, toast, state, fleet, dashRows, attentionItems, fixButton,
// cardActions, chatButtons, statusBadge, sinceText, clock, ago, engineModelText, techDetails, chatTitle, localServerCode,
// sandboxLabels, timerChips, timerAction, timerState, timerStateLabel, fmtMoment, resultPill,
// navigate, LiverSelection), dash.js (AgentDash.cardTabs, cardLayout), chatview.js и activity.js.
"use strict";

(() => {
  const el = document.getElementById("agent-card");
  if (!el) return;
  const WIDE_KEY = "liver.card.wide";
  const MESSAGES_POLL_MS = 4000;
  const TIMERS_POLL_MS = 30_000;
  const MAX_CHATS = 6;
  const HISTORY_PAGE = 50;
  const HISTORY_FRESH_MS = 30_000;

  let sel = { agent: "", chat: "" };
  let dismissed = "";   // агент, чья карточка закрыта (× или Esc): выбор остаётся
  let tab = "overview";
  let wide = localStorage.getItem(WIDE_KEY) === "1";
  let visible = false;
  let activity = null;  // «сейчас» из ленты ящика: { agent, chat, now, state, entries }
  let chat = null, chatFor = "";          // ChatView или лента сообщений выбранного агента
  let timers = null, timersFor = "", timersAt = 0, timersBusy = false;
  // «История»: { agent, entries, more, at, error } — грузится, когда вкладку открыли.
  let history = null, historyBusy = false, historySig = "", historyWant = null;
  let headSig = "", tabsSig = "", overviewSig = "";
  // «Тестовый вопрос» модели агента (POST /api/agents/<id>/probe): { agent, busy, result, at }.
  let probe = null;

  // Элементы создаются при загрузке скрипта, когда словаря ещё нет: без подписей.
  const head = h("div", { class: "ac-head" });
  const tabsEl = h("div", { class: "ac-tabs", role: "tablist" });
  const panels = {
    overview: h("div", { class: "ac-panel ac-overview", role: "tabpanel", id: "ac-p-overview", "aria-labelledby": "ac-t-overview", tabindex: "0" }),
    chat: h("div", { class: "ac-panel ac-chat", role: "tabpanel", id: "ac-p-chat", "aria-labelledby": "ac-t-chat" }),
    timers: h("div", { class: "ac-panel ac-timers", role: "tabpanel", id: "ac-p-timers", "aria-labelledby": "ac-t-timers", tabindex: "0" }),
    history: h("div", { class: "ac-panel ac-history", role: "tabpanel", id: "ac-p-history", "aria-labelledby": "ac-t-history", tabindex: "0" }),
    // Телефон: сюда переезжает ящик «Работа агента» (terminals.js).
    work: h("div", { class: "ac-panel ac-work", role: "tabpanel", id: "ac-p-work", "aria-labelledby": "ac-t-work" }),
  };
  // Действия чата над его разговором («сессия на чат»).
  const chatActs = h("div", { class: "ac-chat-acts", "data-sec": "chat-actions", hidden: true });
  let chatActsSig = "";
  el.append(head, tabsEl, ...Object.values(panels));
  el.setAttribute("aria-labelledby", "ac-title");

  const rowOf = (id) => (typeof state === "object" && state && id ? dashRows().find((r) => r.registry && r.id === id) ?? null : null);
  const layoutNow = () => window.AgentDash.cardLayout(window.innerWidth, { wide });
  const chatName = (c) => (c.owner ? t("chatview.owner_dm") : chatTitle(c));
  // Модель словами, как в колонке «Модель» обзора: «Claude Opus 5.5», «ChatGPT · …», у модели
  // этой машины — «Qwen3.5 9B · на этом компьютере» (engineModelText, app.js).
  const capital = (text) => String(text).charAt(0).toUpperCase() + String(text).slice(1);
  const local = (agent) => engineCaps(agent.engine)?.modelServer === true;
  const modelText = (row) => engineModelText(row.registry.engine, row.modelId);

  // --- что открыто -----------------------------------------------------------------------
  /** Единственный вход выбора: агент (и чат) из app.js; на других страницах — пустой выбор. */
  function show(next = {}) {
    const agent = String(next.agent ?? "");
    const wasVisible = visible;
    if (agent !== sel.agent) dismissed = "";
    sel = { agent, chat: agent ? String(next.chat ?? "") : "" };
    paint();
    // Фокус — в карточку, когда её открыл человек (щелчок или Enter по строке), а не поле поиска.
    if (visible && !wasVisible && !(document.activeElement instanceof Element && document.activeElement.closest("input, select, textarea, #term-dock"))) {
      tabsEl.querySelector('[aria-selected="true"]')?.focus({ preventScroll: true });
    }
  }
  function close() {
    if (!visible) return;
    dismissed = sel.agent;
    paint();
    // Фокус — обратно на строку агента.
    document.querySelector(`.agent-row[data-id="${CSS.escape(sel.agent)}"]`)?.focus({ preventScroll: true });
  }
  /**
   * Открыть закрытую карточку снова (кнопка «Журнал» строки, «→ в Переписке»). work — человек
   * просит работу агента: на телефоне карточка откроется на вкладке «Работа».
   */
  function reopen({ work = false } = {}) {
    dismissed = "";
    if (work && layoutNow().mode === "sheet") { tab = "work"; tabsSig = ""; }
  }
  /** Телефон: работа агента — вкладка «Работа» карточки (LiverDock.expand). false — не телефон. */
  function showWork() {
    if (layoutNow().mode !== "sheet") return false;
    reopen({ work: true });
    paint();
    return true;
  }
  function setTab(id) {
    if (tab === id) return;
    tab = id;
    tabsSig = "";
    paint();
  }
  /** «→ в Переписке» из ленты ящика: карточка на «Переписке», у «сессии на чат» — на том чате. */
  function openChat(agentId, key) {
    reopen();
    tab = "chat";
    tabsSig = "";
    const row = rowOf(agentId);
    const perChat = window.AgentDash.cardTabs(row?.registry).find((x) => x.id === "chat")?.view === "chats";
    if (perChat && key && key !== sel.chat) window.LiverSelection?.select(agentId, { chat: key });
    else paint();
  }
  /** Что открыто — для возврата на обзор со страницы агента (app.js, restoreOverview). */
  function snapshot() { return { open: visible, tab }; }
  /** Вернуть карточку как была: открыта ли и на какой вкладке (выбор уже показан show()). */
  function restore({ open = true, tab: was = "" } = {}) {
    dismissed = open ? "" : sel.agent;
    if (was) { tab = was; tabsSig = ""; }
    paint();
  }
  function setWide(value) {
    wide = value;
    try { localStorage.setItem(WIDE_KEY, wide ? "1" : "0"); } catch { /* приватный режим */ }
    headSig = "";
    paint();
  }

  // --- рисование -------------------------------------------------------------------------
  function paint() {
    const row = rowOf(sel.agent);
    visible = Boolean(row) && dismissed !== sel.agent;
    el.hidden = !visible;
    const layout = layoutNow();
    document.body.classList.toggle("sp-open", visible);
    document.body.classList.toggle("sp-wide", visible && layout.wide);
    // Телефон: ящик — во вкладке «Работа» открытой карточки, иначе — на своём месте внизу.
    const phone = layout.mode === "sheet";
    if (!visible || !phone) window.LiverDock?.embed(null);
    if (!visible) { stopChat(); headSig = ""; tabsSig = ""; overviewSig = ""; return; }
    const tabs = window.AgentDash.cardTabs(row.registry, { phone });
    if (!tabs.some((x) => x.id === tab)) tab = "overview";
    // Консоль ящика тянет поток, только пока вкладка «Работа» на виду.
    if (phone) window.LiverDock?.embed(panels.work, { shown: tab === "work" });
    paintHead(row, layout);
    paintTabs(tabs);
    for (const [id, panel] of Object.entries(panels)) panel.hidden = id !== tab;
    if (tab === "overview") paintOverview(row);
    if (tab === "chat") paintChat(row, tabs.find((x) => x.id === "chat").view); else pauseChat();
    if (tab === "timers") loadTimers(row);
    if (tab === "history") loadHistory(row);
  }

  function paintHead(row, layout) {
    const entry = row.entry;
    const running = Boolean(fleet?.supervisor.running);
    const agent = row.registry;
    const sig = JSON.stringify([row.id, row.name, row.projectName, row.model, modelText(row), agent.engine, agent.chatRouting?.mode, entry?.state, entry?.label, entry?.since, entry?.sinceApprox, entry?.pid, running, row.disabled, layout.mode, layout.wide, layout.canWiden]);
    if (sig === headSig) return;
    headSig = sig;
    const perChat = window.AgentDash.cardTabs(agent).find((x) => x.id === "chat").view === "chats";
    const meta = [row.projectName, modelText(row), perChat ? t("card.per_chat") : ""].filter(Boolean).join(" · ");
    const since = sinceText(entry);
    head.replaceChildren(
      h("div", { class: "ac-top" },
        h("button", { type: "button", class: "ib ac-back", title: t("card.back"), "aria-label": t("card.back"), onclick: close }, icon("back")),
        h("h2", { id: "ac-title", title: `${row.name} — ${row.id}` }, row.name),
        layout.canWiden ? h("button", { type: "button", class: "ib ac-wide", "data-act": "wide", "aria-pressed": layout.wide ? "true" : "false",
          title: t(layout.wide ? "card.narrower" : "card.wider"), "aria-label": t(layout.wide ? "card.narrower" : "card.wider"), onclick: () => setWide(!wide) }, icon("wide")) : null,
        h("button", { type: "button", class: "ib ac-close", "data-act": "close", title: t("card.close"), "aria-label": t("card.close"), onclick: close }, icon("close"))),
      h("div", { class: "ac-meta" }, statusBadge(entry, { stale: !running }), since ? h("span", { class: "since" }, since) : null,
        meta ? h("span", { class: "sep", "aria-hidden": "true" }, "·") : null, meta ? h("span", { class: "dim", title: meta }, meta) : null),
      h("div", { class: "ac-acts" }, ...cardActions(entry, row.disabled),
        // «Настройки» — страница агента с начала; «← Обзор» там вернёт карточку и ящик как были.
        h("button", { type: "button", class: "small", "data-act": "settings", onclick: () => navigate(`/agent/${row.id}`) }, icon("settings", 14), t("card.settings"))));
  }

  function paintTabs(tabs) {
    const sig = `${tabs.map((x) => x.id).join(",")}|${tab}|${t("card.tab.overview")}`;
    if (sig === tabsSig) return;
    tabsSig = sig;
    tabsEl.setAttribute("aria-label", t("card.tabs"));
    const ids = tabs.map((x) => x.id);
    tabsEl.replaceChildren(...ids.map((id) => h("button", {
      type: "button", role: "tab", id: `ac-t-${id}`, "aria-controls": `ac-p-${id}`, "aria-selected": id === tab ? "true" : "false", tabindex: id === tab ? "0" : "-1",
      "data-tab": id, onclick: () => setTab(id),
      onkeydown: (e) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
        const to = e.key === "Home" ? ids[0] : e.key === "End" ? ids[ids.length - 1] : step ? ids[(ids.indexOf(id) + step + ids.length) % ids.length] : "";
        if (!to) return;
        e.preventDefault();
        setTab(to);
        tabsEl.querySelector(`[data-tab="${to}"]`)?.focus();
      },
    }, t(`card.tab.${id}`))));
    // Узкий телефон: вкладки прокручиваются, выбранная — на виду.
    const on = tabsEl.querySelector('[aria-selected="true"]');
    if (on && tabsEl.scrollWidth > tabsEl.clientWidth) tabsEl.scrollLeft = Math.max(0, on.offsetLeft + on.offsetWidth - tabsEl.clientWidth);
  }

  // --- «Обзор»: сейчас, что нужно решить, кто пишет, факты ---------------------------------
  function attentionOf(row) {
    const running = Boolean(fleet?.supervisor.running);
    return attentionItems([row], fleet?.states ?? [], { supervisorRunning: running })[0] ?? null;
  }
  function nowBlock(row) {
    const a = activity && activity.agent === row.id && (activity.chat || "") === (sel.chat || "") ? activity : null;
    const now = a?.now?.text ? a.now : null;
    const working = now?.kind === "working";
    const since = now?.since && Number.isFinite(Date.parse(now.since)) ? t("common.since", { time: clock(now.since) }) : sinceText(row.entry);
    const main = now
      ? h("div", { class: `ac-now-text${now.kind === "limit" || now.kind === "error" ? " bad" : ""}` }, working ? h("span", { class: "act-dots", "aria-hidden": "true" }, "••• ") : null, now.text)
      : h("div", { class: "ac-now-text" }, statusBadge(row.entry));
    return h("section", { class: "ac-now", "aria-labelledby": "ac-now-h" },
      h("div", { class: "lbl", id: "ac-now-h" }, t("card.now")), main,
      h("div", { class: "ac-now-sub" }, since ? h("span", {}, since) : null, since ? " · " : null,
        h("button", { type: "button", class: "linkish", "data-act": "to-drawer", onclick: () => window.LiverDock?.expand("activity") }, t(layoutNow().mode === "sheet" ? "card.now_work" : "card.now_below"))));
  }
  function noticeBlock(item, row) {
    return h("section", { class: "ac-notice", role: "status" },
      h("div", { class: "ac-notice-title" }, item.tag ? h("span", { class: "status tag" }, item.tag) : null, h("b", {}, item.hint)),
      h("div", { class: "ac-notice-acts" }, fixButton(item, row)));
  }
  function chatList(title, chats, row) {
    if (!chats.length) return null;
    return h("section", { class: "ac-sec" }, h("div", { class: "lbl" }, title),
      h("div", { class: "ac-chats" }, chats.slice(0, MAX_CHATS).map((c) => h("button", {
        type: "button", class: `ac-chat-row${c.key === sel.chat ? " on" : ""}`, "data-chat": c.key,
        onclick: () => { tab = "chat"; tabsSig = ""; window.LiverSelection?.select(row.id, { chat: c.key }); },
      }, h("b", {}, chatName(c)),
      h("span", { class: "ac-chat-meta" }, statusBadge({ state: c.state, label: c.stateLabel }),
        c.queue ? h("span", { class: "bad" }, ` · ${t("chat.queue", { count: c.queue })}`) : null,
        c.lastActivity ? ` · ${ago(c.lastActivity)}` : "")))));
  }
  function facts(row) {
    const agent = row.registry;
    const entry = row.entry;
    const project = (state.projects ?? []).find((p) => p.id === agent.project);
    const chips = timerChips(state.timers, row.timerAgent);
    const mode = engineCaps(agent.engine)?.harness === "codex"
      ? [t("codex.sandbox"), sandboxLabels()[agent.sandbox || "workspace-write"] ?? agent.sandbox]
      : [t("card.fact.mode"), agent.chatRouting?.mode === "per-chat" ? t("chat.mode_per_chat") : t("chat.mode_shared")];
    // Честная карточка агента на модели этой машины: что с сервером моделей и когда ход
    // последний раз остановил предел (мост пишет в state.json, server.mjs codexBridgeState).
    const server = local(agent) ? state.localModels?.server ?? null : null;
    const code = local(agent) ? localServerCode(server, state.localModels?.enabled) : "";
    const lastLimit = local(agent) ? agent.bridge?.local?.lastLimit ?? null : null;
    // Компьютер один на всех агентов: этот агент сейчас за ним — с какого времени и что делает.
    const pc = state.computer?.agentId === agent.id ? state.computer : null;
    const list = [
      [t("card.fact.model"), modelText(row)],
      local(agent) ? [t("local.server.label"), [h("span", { "data-server": code }, t(`local.server.${code}`)),
        server?.memoryMb ? ` · ${t("local.server.memory", { mb: server.memoryMb })}` : ""]] : null,
      lastLimit ? [t("card.fact.last_limit"), `${capital(t(`codex.local.limit.${lastLimit.kind}`, engineCaps(agent.engine)?.turnLimits ?? {}))}${lastLimit.at ? ` · ${ago(lastLimit.at)}` : ""}`] : null,
      mode,
      [t("dash.col.project"), project?.name ?? row.projectName],
      [t("dash.col.last_message"), entry?.lastActivity ? ago(entry.lastActivity) : t("card.never")],
      [t("card.fact.next_timer"), chips.length ? `${chips[0].when} ${chips[0].title}${chips.length > 1 ? ` · +${chips.length - 1}` : ""}` : t("card.no_timer")],
      entry?.memoryMb ? [t("card.fact.memory"), t("card.fact.memory_mb", { mb: entry.memoryMb })] : null,
      pc ? [t("card.fact.computer"), `${t("card.fact.computer_on", { since: clock(pc.since) })}${pc.task ? ` · ${pc.task}` : ""}`] : null,
    ].filter(Boolean);
    // id агента, папка проекта и сырой id модели — под «Подробнее», с копированием (правило владельца:
    // техническое не стирается, а убирается с глаз).
    return h("section", { class: "ac-sec" }, h("div", { class: "lbl" }, t("card.facts")),
      h("dl", { class: "ac-facts" }, list.map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
      techDetails([[t("card.fact.id"), agent.id], [t("card.fact.workdir"), project?.workDir ?? ""], [t("card.fact.model_id"), agent.model ?? ""]], undefined, `card:${agent.id}`));
  }
  // «Проверка модели» у агента на модели этой машины или DeepSeek: один неизменный вопрос его
  // модели, ответ и время — здесь; в Telegram ничего не уходит (server.mjs, …/probe).
  function probeBlock(row) {
    if (!local(row.registry)) return null;
    const p = probe?.agent === row.id ? probe : null;
    const r = p?.result ?? null;
    const took = Number.isFinite(r?.ms) ? ` · ${t("probe.took", { seconds: Math.max(0.1, Math.round(r.ms / 100) / 10) })}` : "";
    const when = p?.at ? ` · ${ago(p.at)}` : "";
    const cloud = engineCaps(row.registry.engine)?.modelSource === "api";
    return h("section", { class: "ac-sec ac-probe", "data-sec": "probe" }, h("div", { class: "lbl" }, t("probe.title")),
      r ? h("p", { class: r.ok ? "ac-probe-ok" : "ac-probe-bad", "data-probe": r.ok ? "ok" : "error", role: "status" },
        r.ok ? t("probe.ok", { answer: r.answer }) : t("probe.failed", { error: r.error }), took, when)
        : h("p", { class: "hint" }, t("probe.hint", { question: t("probe.prompt") }), cloud ? ` ${t("probe.cost_cloud")}` : ""),
      h("div", { class: "actions" }, h("button", { type: "button", class: "small", "data-act": "probe", disabled: Boolean(probe?.busy), onclick: () => runProbe(row.id) },
        p?.busy ? t("probe.busy") : t("probe.button"))));
  }
  async function runProbe(id) {
    if (probe?.busy) return;
    probe = { agent: id, busy: true, result: probe?.agent === id ? probe.result : null, at: probe?.agent === id ? probe.at : null };
    repaintProbe(id);
    let result;
    try { result = await api("POST", `/api/agents/${encodeURIComponent(id)}/probe`, {}); }
    catch (error) { result = { ok: false, error: error.message, ms: null }; }
    probe = { agent: id, busy: false, result, at: new Date().toISOString() };
    repaintProbe(id);
  }
  function repaintProbe(id) {
    overviewSig = "";
    const row = rowOf(id);
    if (row && sel.agent === id && visible && tab === "overview") paintOverview(row);
  }
  function paintOverview(row) {
    const item = attentionOf(row);
    const a = activity && activity.agent === row.id ? activity.now : null;
    const chats = Array.isArray(row.entry?.chats) ? row.entry.chats : [];
    const sig = JSON.stringify([row.id, sel.chat, row.entry, item, a, row.registry.bridge?.local, state.localModels, state.timers?.filter((x) => x.agent === row.timerAgent), (state.projects ?? []).find((p) => p.id === row.project), probe?.agent === row.id ? probe : null]);
    if (sig === overviewSig) return;
    overviewSig = sig;
    const waiting = chats.filter((c) => c.queue > 0);
    const writing = chats.filter((c) => !(c.queue > 0)).sort((x, y) => String(y.lastActivity ?? "").localeCompare(String(x.lastActivity ?? "")));
    // Плашка решения уже говорит, что случилось (лимит, сбой): «Сейчас» её не повторяет.
    const nowRepeats = item && (!a?.text || a.kind === "limit" || a.kind === "error");
    panels.overview.replaceChildren(...[
      item ? noticeBlock(item, row) : null,
      nowRepeats ? null : nowBlock(row),
      chatList(t("card.waiting"), waiting, row),
      chatList(t("card.writing"), writing, row),
      facts(row),
      probeBlock(row),
    ].filter(Boolean));
  }

  // --- «Переписка» ---------------------------------------------------------------------------
  // «Сессия на чат» — разговоры чатов (chatview.js) с выбором чата: выбор чата уходит в общий
  // выбор, ящик идёт следом. Остальные — сообщения из ленты агента: что пришло и что ушло.
  let messagesTimer = null;
  function stopChat() {
    pauseChat();
    if (chat?.destroy) chat.destroy();
    chat = null;
    chatFor = "";
    // Кнопки прежнего агента — прочь: иначе у агента без чатов они остались бы и сбросили чужой чат.
    chatActsSig = "";
    chatActs.replaceChildren();
    chatActs.hidden = true;
    panels.chat.replaceChildren();
  }
  function pauseChat() {
    chat?.stop?.();
    clearInterval(messagesTimer);
    messagesTimer = null;
  }
  function paintChat(row, view) {
    const key = `${row.id}|${view}`;
    if (chatFor !== key) {
      stopChat();
      chatFor = key;
      if (view === "chats") {
        chat = window.ChatView.create({ agentId: row.id, selected: sel.chat, onSelect: (k) => window.LiverSelection?.select(row.id, { chat: k }), onShow: () => paintChatActs(), actions: chatActs });
        panels.chat.replaceChildren(chat.el);
      } else {
        chat = window.AgentActivity.create({ agentId: row.id, kinds: ["in", "out"], emptyKey: "card.messages_empty" });
        panels.chat.replaceChildren(h("p", { class: "hint ac-chat-hint" }, t("card.messages_hint")), chat.el);
      }
    }
    if (view === "chats") {
      if (sel.chat && chat.current !== sel.chat) chat.select(sel.chat);
      chat.start();
      paintChatActs();
    } else if (!messagesTimer) {
      chat.poll();
      messagesTimer = setInterval(() => { if (document.visibilityState === "visible") chat?.poll?.(); }, MESSAGES_POLL_MS);
    }
  }

  /**
   * Действия показанного чата: состояние — из снимка службы (строки чатов агента, как в таблице и
   * на странице агента), кнопки и запросы — те же (chatButtons → /api/actions, вопрос перед сбросом).
   */
  function paintChatActs() {
    const row = rowOf(sel.agent);
    const key = sel.chat || chat?.current || "";
    const item = row && Array.isArray(row.entry?.chats) ? row.entry.chats.find((c) => c.key === key) ?? null : null;
    const on = Boolean(item && row.entry?.key && fleet?.supervisor.running);
    const sig = on ? JSON.stringify([row.entry.key, item.key, item.state, item.label, t("card.chat_actions")]) : "";
    if (sig === chatActsSig) return;
    chatActsSig = sig;
    chatActs.hidden = !on;
    if (!on) { chatActs.replaceChildren(); return; }
    chatActs.setAttribute("aria-label", t("card.chat_actions"));
    chatActs.setAttribute("role", "group");
    chatActs.dataset.chat = item.key;
    chatActs.replaceChildren(...chatButtons(row.entry.key, item));
  }

  // --- «Таймеры» ------------------------------------------------------------------------------
  async function loadTimers(row, force = false) {
    if (!force && timersFor === row.id && timers && Date.now() - timersAt < TIMERS_POLL_MS) return;
    if (timersBusy) return;
    if (timersFor !== row.id) { timers = null; panels.timers.replaceChildren(h("p", { class: "hint" }, t("timer.loading"))); }
    timersBusy = true;
    const id = row.id;
    try {
      const data = await api("GET", `/api/agents/${encodeURIComponent(id)}/timers`);
      if (sel.agent !== id) return;
      timers = data; timersFor = id; timersAt = Date.now();
      paintTimers(row);
    } catch (error) {
      if (sel.agent === id) panels.timers.replaceChildren(h("div", { class: "callout danger" }, error.message));
    } finally { timersBusy = false; }
  }
  function paintTimers(row) {
    const redraw = () => loadTimers(rowOf(row.id) ?? row, true);
    const act = (method, path, body, done) => timerAction(method, path, body, done, redraw);
    const list = timers?.timers ?? [];
    // Порядок и метка срока — те же, что у колонки «Таймеры» в таблице (timerChips).
    const chips = new Map(timerChips(list, row.timerAgent).map((c, i) => [c.id, { ...c, order: i }]));
    const sorted = [...list].sort((a, b) => (chips.get(a.id)?.order ?? 99) - (chips.get(b.id)?.order ?? 99));
    const toPage = () => navigate(`/agent/${row.id}?focus=agent-timers`);
    panels.timers.replaceChildren(...[
      timers && !timers.daemon?.alive ? h("div", { class: "callout danger" }, t("timer.daemon_down_card")) : null,
      sorted.length ? h("ul", { class: "ac-timer-list" }, sorted.map((tm) => {
        const chip = chips.get(tm.id);
        const code = timerState(tm);
        return h("li", { class: "ac-timer" },
          h("div", { class: "ac-timer-main" },
            h("span", { class: `tm${!tm.enabled ? " p" : ""}${tm.lastResult?.status === "failed" ? " f" : ""}` },
              h("span", { class: "t" }, chip?.when ?? "—"), h("span", { class: "n", title: tm.title }, tm.title)),
            code !== "on" ? h("span", { class: "pill" }, timerStateLabel(code)) : null),
          h("div", { class: "hint" }, tm.scheduleText, code === "on" && tm.nextFireAt ? ` · ${t("card.timer_next", { when: fmtMoment(tm.nextFireAt) })}` : ""),
          h("div", { class: "ac-timer-last" }, resultPill(tm.lastResult)),
          h("div", { class: "ac-timer-acts" },
            h("button", { type: "button", class: "small", onclick: () => act("POST", `/api/timers/${tm.id}/fire`, undefined, t("timer.fired")) }, t("timer.fire")),
            h("button", { type: "button", class: "small", onclick: () => act("PATCH", `/api/timers/${tm.id}`, { enabled: !tm.enabled }, tm.enabled ? t("timer.paused_done") : t("timer.resumed")) }, tm.enabled ? t("timer.pause") : t("timer.resume"))));
      })) : h("p", { class: "hint" }, t("timer.none")),
      h("div", { class: "actions" }, h("button", { type: "button", class: "small primary", onclick: toPage }, t("timer.new")),
        h("button", { type: "button", class: "small ghost", onclick: toPage }, t("card.timers_edit"))),
    ].filter(Boolean));
  }

  // --- «История» -------------------------------------------------------------------------
  // Новые сверху. Повторная загрузка (раз в HISTORY_FRESH_MS, пока вкладка открыта) только
  // добавляет новые записи сверху: раскрытое «Показать ещё» не схлопывается.
  async function loadHistory(row, { more = false } = {}) {
    const id = row.id;
    const same = history?.agent === id;
    if (!more && same && Date.now() - history.at < HISTORY_FRESH_MS) return;
    // Занято обновлением: «Показать ещё» дождётся его и сработает, а не останется серой.
    if (historyBusy) { if (more) historyWant = row; return; }
    if (!same) { history = { agent: id, entries: [], more: false, at: 0, error: "", loaded: false }; historySig = ""; paintHistory(); }
    historyBusy = true;
    const last = more ? history.entries[history.entries.length - 1] : null;
    try {
      const query = `limit=${HISTORY_PAGE}${last ? `&before=${encodeURIComponent(last.id)}` : ""}`;
      const data = await api("GET", `/api/agents/${encodeURIComponent(id)}/history?${query}`);
      if (history?.agent !== id) return;
      const entries = Array.isArray(data.entries) ? data.entries : [];
      if (more) history.entries = [...history.entries, ...entries.filter((e) => !history.entries.some((x) => x.id === e.id))];
      else if (!history.loaded) history.entries = entries;
      else {
        const known = new Set(history.entries.map((e) => e.id));
        history.entries = [...entries.filter((e) => !known.has(e.id)), ...history.entries];
      }
      if (more || !history.loaded) history.more = Boolean(data.more);
      history.loaded = true;
      history.error = "";
      history.at = Date.now();
    } catch (error) {
      if (history?.agent === id) { history.error = error.message; history.at = Date.now(); }
    } finally { historyBusy = false; historySig = ""; }
    if (sel.agent === id && tab === "history") paintHistory();
    if (historyWant) { const next = historyWant; historyWant = null; if (next.id === id) loadHistory(next, { more: true }); }
  }
  function paintHistory() {
    const sig = JSON.stringify([history?.agent, history?.loaded, history?.error, history?.more, history?.entries.map((e) => e.id)]);
    if (sig === historySig) return;
    historySig = sig;
    if (!history?.loaded && !history?.error) { panels.history.replaceChildren(h("p", { class: "hint" }, t("card.history_loading"))); return; }
    const row = rowOf(history.agent);
    const list = history.entries;
    panels.history.replaceChildren(...[
      h("p", { class: "hint ac-hist-hint" }, t("card.history_hint")),
      history.error ? h("div", { class: "callout danger" }, history.error) : null,
      list.length ? h("ol", { class: "ac-hist-list" }, list.map((e) => h("li", { class: `ac-hist${e.tone ? ` ${e.tone}` : ""}`, "data-kind": e.kind },
        h("time", { class: "ac-hist-time", datetime: e.time, title: fmtMoment(e.time) }, clock(e.time)),
        h("div", { class: "ac-hist-main" }, h("div", { class: "ac-hist-text" }, e.text), e.detail ? h("div", { class: "ac-hist-detail" }, e.detail) : null))))
        : history.loaded ? h("p", { class: "hint" }, t("card.history_empty")) : null,
      history.more && row ? h("div", { class: "actions" }, h("button", { type: "button", class: "small", "data-act": "history-more",
        onclick: (ev) => { ev.currentTarget.disabled = true; loadHistory(row, { more: true }); } }, t("card.history_more"))) : null,
    ].filter(Boolean));
  }

  /** Перерисовать по свежему снимку (опрос статуса и реестра в app.js). */
  function refresh() { if (sel.agent) paint(); }

  document.addEventListener("liver:activity", (e) => {
    activity = e.detail ?? null;
    if (visible && tab === "overview") { const row = rowOf(sel.agent); if (row) paintOverview(row); }
  });
  window.addEventListener("resize", () => { if (sel.agent) { headSig = ""; overviewSig = ""; paint(); } });

  window.LiverCard = { show, close, reopen, refresh, openChat, showWork, snapshot, restore, isOpen: () => visible };
})();
