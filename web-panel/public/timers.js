// Таймеры панели в веб-панели: страница «Таймеры», блок на странице агента, вкладка
// «Таймеры» карточки, одно окно «Новый таймер» / «Изменить таймер» для всех трёх мест и
// страница «Расписание». Долговечные расписания хранит и исполняет планировщик панели
// (console-core/timers.mjs); здесь — показ и управление.
//
// Список один на все три места (timerList): на широком месте — таблица из пяти колонок,
// на узком (узкое окно, карточка, страница уже 1040 px) — карточки; переключает CSS по ширине
// самого списка (container query), а не окна. Техническое — номер, расписание как хранится,
// пояс, кто и когда завёл, задание целиком, последний итог дословно — не выброшено, а лежит
// в строке «Подробнее» с кнопкой «Копировать» (правило владельца).
//
// Состояние таймера (state) считает сервер (web-panel/server-timers.mjs, timerViews); метка, действия,
// порядок, время словами и поля окна — чистые вычисления dash.js (AgentDash), их проверяет
// tests/test-web-dash.mjs. Опирается на код страницы (app-*.js): h, t, api, icon, toast, state, refresh, withCode,
// navigate, restartPanel, openRowMenu, field, uiLocale, actionLabel, runAction, fleet, pad2, copyButton.
"use strict";

const {
  relWhen, exactWhen, timerBadge, timerGroup, timerCounts, sortTimers, timerActions, lastRunLine, timerFormOf, timerBodyOf,
} = globalThis.AgentDash;

/** Пояс машины, где открыта страница (у панели и страницы он один — машина одна). */
function localZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

/** Действие с таймером: «Запустить сейчас», «Продолжить» и правка задания — по коду при 2FA; пауза и удаление — без. */
async function timerAction(method, path, body, done, redraw) {
  try {
    const result = await withCode(() => api(method, path, body), "guard.instruct_code_prompt");
    toast(typeof done === "function" ? done(result) : done);
    await refresh();
    await redraw?.();
  } catch (error) { toast(error.message, true); }
}

/** Кто был рядом, когда агент завёл таймер (поле origin), — одной строкой с кнопкой «Всё верно». */
function timerOriginLine(tm, redraw) {
  const origin = tm.origin;
  const list = Array.isArray(origin?.foreignRecent) ? origin.foreignRecent : [];
  if (!list.length && !origin?.unknown) return null;
  const who = list.map((e) => (e.chatType === "private" ? t("timer.origin.who_dm", { sender: e.sender || "?" }) : t("timer.origin.who_group", { chat: e.chatName || e.chat || "?", sender: e.sender || "?" }))).join("; ");
  return h("div", { class: "tmr-origin", title: t("timer.origin_hint") },
    h("span", {}, who ? t("timer.origin_warn", { who }) : t("timer.origin_unknown")),
    // Сохранённый владельцем текст задания снимает пометку (console-core/timers.mjs, updateTimer).
    h("button", { type: "button", class: "small", "data-act": "origin-ok", onclick: (e) => { e.stopPropagation(); timerAction("PATCH", `/api/timers/${tm.id}`, { prompt: tm.prompt }, t("timer.origin_cleared"), redraw); } }, t("timer.origin_ok")));
}

/** Под расписанием: срок окончания и что будет, если агент выключен, — только когда это что-то меняет. */
function timerWhenNotes(tm) {
  const notes = [];
  if (tm.until) {
    const date = untilText(tm.until);
    notes.push(h("div", { class: "hint", title: exactWhen(tm.until) }, tm.state === "ended" ? t("timer.ended_on", { date }) : t("timer.until_on", { date })));
  }
  if (tm.state === "on") {
    if (tm.whenOffline === "start") notes.push(h("div", { class: "hint" }, t("timer.offline_note_start")));
    // Спящего агента панель будит всегда; пропуск — только у выключенного.
    else if (!tm.agentRunning && !tm.agentAsleep) notes.push(h("div", { class: "hint warn" }, t("timer.offline_note_skip")));
  }
  return notes;
}

/** «28 дек., 23:50»; в 23:59 — только дата. */
function untilText(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const lang = uiLocale();
  const date = d.toLocaleDateString(lang, { day: "numeric", month: "short", ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) });
  if (d.getHours() === 23 && d.getMinutes() === 59) return date;
  return `${date}, ${globalThis.AgentDash.clockOf(d)}`;
}

/** Метка состояния: слово и цвет (не только цвет). */
function timerBadgeEl(code) {
  return h("span", { class: `tmr-badge b-${code}` }, t(`timer.badge.${code}`));
}

const TIMER_ACTION_LABELS = {
  fire: "timer.fire", fire_once: "timer.fire_once", pause: "timer.pause", resume: "timer.resume", edit: "common.edit",
  delete: "common.delete", extend: "timer.extend", open_agent: "timer.open_agent", fix_schedule: "timer.fix_schedule",
};

/** Что делает действие с таймером. */
function runTimerAction(id, tm, redraw) {
  const fired = () => t("timer.fired", { agent: tm.agentName || tm.agent });
  switch (id) {
    case "fire": case "fire_once": return timerAction("POST", `/api/timers/${tm.id}/fire`, undefined, fired, redraw);
    case "pause": return timerAction("PATCH", `/api/timers/${tm.id}`, { enabled: false }, t("timer.paused_done"), redraw);
    case "resume": return timerAction("PATCH", `/api/timers/${tm.id}`, { enabled: true }, t("timer.resumed"), redraw);
    case "edit": return openTimerDialog({ timer: tm, onDone: redraw });
    case "fix_schedule": return openTimerDialog({ timer: tm, focus: "when", onDone: redraw });
    case "extend": return openTimerDialog({ timer: tm, focus: "until", onDone: redraw });
    case "open_agent": return navigate(`/agent/${encodeURIComponent(tm.agent)}`);
    case "delete":
      if (!confirm(t("timer.delete_confirm", { title: tm.title }))) return null;
      return timerAction("DELETE", `/api/timers/${tm.id}`, undefined, t("timer.deleted"), redraw);
    default: return null;
  }
}

/** Строка «Подробнее»: всё техническое о таймере. */
function timerDetails(tm) {
  const by = tm.createdBy === "operator" ? t("timer.info.by_operator")
    : String(tm.createdBy ?? "").startsWith("agent:") ? t("timer.info.by_agent", { agent: tm.createdBy.slice(6) }) : String(tm.createdBy ?? "—");
  const result = tm.lastResult ?? null;
  const rows = [
    [t("timer.info.id"), [h("code", {}, tm.id), copyButton(tm.id)]],
    [t("timer.info.agent"), h("code", {}, tm.agent)],
    [t("timer.info.raw"), [h("code", { class: "raw" }, tm.scheduleRaw || "—"), tm.scheduleRaw ? copyButton(tm.scheduleRaw) : null]],
    tm.schedule?.timeZone ? [t("timer.info.zone"), h("code", {}, tm.schedule.timeZone)] : null,
    [t("timer.info.offline"), tm.whenOffline === "start" ? t("timer.f.offline_start") : t("timer.f.offline_skip")],
    [t("timer.info.created"), `${tm.createdAt ? exactWhen(tm.createdAt) : "—"} · ${by}`],
    result ? [t("timer.info.last"), `${exactWhen(result.at)} · ${result.status}${result.detail ? ` · ${result.detail}` : ""}`] : null,
    [t("timer.info.task"), h("div", { class: "tmr-prompt" }, tm.prompt ?? "")],
  ].filter(Boolean);
  return h("dl", { class: "tmr-info" }, rows.map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
}

/**
 * Список таймеров. showAgent — строка с именем агента (страница «Таймеры»); compact — вкладка
 * карточки агента (она узкая: список и так карточками); daemonAlive — планировщик работает
 * (иначе «Запустить сейчас» недоступна). Метка состояния — и в заголовке, и в колонке
 * «Состояние»: какую показать, решает ширина (style.css, @container tmr). into — показанный список: обновить его
 * строки на месте.
 */
function timerList(timers, { showAgent = false, compact = false, daemonAlive = true, redraw, into = null } = {}) {
  const now = new Date();
  const head = h("div", { class: "tmr tmr-head", role: "row" },
    [t("timer.col.task"), t("timer.col.when"), t("timer.col.next"), t("timer.col.last"), t("timer.col.status")].map((label) => h("div", { role: "columnheader" }, label)));
  const item = (tm) => {
    const badge = timerBadge(tm);
    const { primary, menu } = timerActions(tm);
    const last = lastRunLine(tm.lastRun, now);
    const hasNext = (tm.state === "on" || tm.state === "agent_off") && tm.nextFireAt;
    const details = h("div", { class: "tmr-more", role: "region", hidden: true }, timerDetails(tm));
    const chevron = h("button", { type: "button", class: "tmr-toggle", "aria-expanded": "false", "data-act": "details" }, icon("chevron", 14), t("timer.details"));
    const toggle = () => {
      details.hidden = !details.hidden;
      details.classList.toggle("appear", !details.hidden);
      chevron.setAttribute("aria-expanded", details.hidden ? "false" : "true");
      box.classList.toggle("open", !details.hidden);
    };
    chevron.addEventListener("click", (e) => { e.stopPropagation(); toggle(); });
    const noDaemon = !daemonAlive && (primary === "fire");
    const primaryButton = h("button", {
      type: "button", class: `small${primary === "delete" ? " danger" : ""}`, "data-act": primary,
      disabled: noDaemon, title: noDaemon ? t("timer.daemon_down_tip") : null,
      onclick: (e) => { e.stopPropagation(); runTimerAction(primary, tm, redraw); },
    }, t(TIMER_ACTION_LABELS[primary]));
    const more = menu.length ? h("button", {
      type: "button", class: "small ghost tmr-kebab", "data-act": "more", "aria-label": t("timer.more"), title: t("timer.more"), "aria-haspopup": "menu",
      onclick: (e) => {
        e.stopPropagation();
        openRowMenu(e.currentTarget, menu.map((id) => [t(TIMER_ACTION_LABELS[id]), () => runTimerAction(id, tm, redraw), id === "delete" ? "accent" : ""]));
      },
    }, icon("more")) : null;
    const row = h("div", { class: "tmr", role: "row", onclick: (e) => { if (!e.target.closest("a, button, input, select, textarea")) toggle(); } },
      h("div", { class: "tmr-task", role: "cell" },
        h("div", { class: "tmr-title" }, h("strong", { title: tm.title }, tm.title),
          String(tm.createdBy ?? "").startsWith("agent:") ? h("span", { class: "tmr-tag" }, t("timer.tag_agent")) : null,
          timerBadgeEl(badge)),
        showAgent ? h("a", { class: "tmr-agent", href: `#/?agent=${encodeURIComponent(tm.agent)}`, title: tm.agent }, tm.agentName || tm.agent) : null,
        timerOriginLine(tm, redraw), chevron),
      h("div", { class: "tmr-when", role: "cell" }, h("div", { title: tm.scheduleRaw || null }, tm.scheduleText), timerWhenNotes(tm)),
      h("div", { class: "tmr-next", role: "cell" }, h("span", { class: "tmr-lbl" }, t("timer.next_prefix")),
        hasNext ? h("time", { datetime: tm.nextFireAt, title: exactWhen(tm.nextFireAt) }, relWhen(tm.nextFireAt, now)) : h("span", { class: "dim" }, "—")),
      h("div", { class: `tmr-last l-${last.cls}`, role: "cell", title: tm.lastRun?.at ? exactWhen(tm.lastRun.at) : null }, last.text),
      h("div", { class: "tmr-acts", role: "cell" }, timerBadgeEl(badge), primaryButton, more));
    const box = h("div", { class: `tmr-item s-${badge}${tm.state === "ended" ? " ended" : ""}`, "data-id": tm.id, "data-state": badge }, row, details);
    return box;
  };
  const grid = h("div", { class: "tmr-grid", role: "table", "aria-label": t("nav.timers") });
  const list = into ?? h("div", { class: `tmr-list${compact ? " compact" : ""}` }, grid);
  // Сроки — относительные («через 5 мин»): со временем меняется и строка, у которой данные прежние.
  PageParts.place(into ? into.querySelector(".tmr-grid") : grid, [head, sortTimers(timers).map((tm) => PageParts.part(tm.id,
    [tm, daemonAlive, tm.nextFireAt ? relWhen(tm.nextFireAt, now) : "", lastRunLine(tm.lastRun, now).text], () => item(tm)))], { enter: into ? "new" : "" });
  return list;
}

/** Кнопка «+ Новый таймер». Агентов нет — кнопка выключена, рядом сказано, что сделать сначала. */
function newTimerButton(open, { small = false } = {}) {
  const none = !(state.agents ?? []).length;
  const button = h("button", { type: "button", class: `primary${small ? " small" : ""}`, "data-act": "new-timer", disabled: none,
    title: none ? t("timer.need_agent") : null, onclick: open }, icon("plus", 14), t("timer.new"));
  return none ? h("span", { class: "tmr-new-off" }, button, " ", h("span", { class: "hint" }, t("timer.need_agent"))) : button;
}

/** Плашка «планировщик не запущен» с кнопкой «Перезапустить Liver». */
function daemonDownNote(key) {
  return h("div", { class: "callout danger" }, t(key),
    h("div", { class: "actions" }, h("button", { type: "button", class: "small", onclick: () => restartPanel().catch((e) => toast(e.message, true)) }, t("timer.daemon_restart"))));
}

// --- Страница «Таймеры» ---------------------------------------------------------------
// Фильтр живёт, пока открыта программа: вернулись на страницу — он тот же.
const timerFilter = { group: "all", agent: "" };

/** Выбор агента: имена по проектам. first — первая строка («Все агенты»), если нужна. */
function agentPicker({ value = "", first = null, name = "agent" } = {}) {
  const groups = (state.projects ?? []).map((p) => [p.name || p.id, state.agents.filter((a) => a.project === p.id)]);
  const loose = state.agents.filter((a) => !(state.projects ?? []).some((p) => p.id === a.project));
  if (loose.length) groups.push(["—", loose]);
  return h("select", { name },
    first ? h("option", { value: "" }, first) : null,
    groups.filter(([, list]) => list.length).map(([label, list]) => h("optgroup", { label },
      list.map((a) => h("option", { value: a.id, selected: a.id === value, title: a.id }, a.purpose || a.id)))));
}

function viewTimers() {
  const { part, waiting } = PageParts;
  const data = known("/api/timers");
  const top = [part("head", state.agents.length, () => h("div", { class: "page-head tmr-head-row" }, h("h1", {}, t("nav.timers")),
    newTimerButton(() => openTimerDialog({ agentId: timerFilter.agent, onDone: render })))),
  h("p", { class: "lead" }, t("timer.page_lead"))];
  if (!data) return [...top, waiting("list", "", 8, "card tmr-card")];
  if (timerFilter.agent && !state.agents.some((a) => a.id === timerFilter.agent)) timerFilter.agent = "";
  const own = timerFilter.agent ? data.timers.filter((tm) => tm.agent === timerFilter.agent) : data.timers;
  const counts = timerCounts(own);
  if (timerFilter.group !== "all" && !counts[timerFilter.group]) timerFilter.group = "all";
  const shown = timerFilter.group === "all" ? own : own.filter((tm) => timerGroup(tm) === timerFilter.group);
  const redraw = () => drawSection("/timers");
  const pick = (change) => () => { Object.assign(timerFilter, change); redraw(); };
  const notes = [
    state.timersError ? part("error", state.timersError, () => h("div", { class: "callout danger" }, state.timersError)) : null,
    data.daemon.alive ? null : part("daemon", 0, () => daemonDownNote("timer.daemon_down_page")),
  ];
  if (!data.timers.length) {
    return [...top, ...notes, part("empty", state.agents.length, () => h("div", { class: "card empty tmr-empty" }, h("p", {}, t("timer.empty")), newTimerButton(() => openTimerDialog({ onDone: render }))))];
  }
  const bar = part("bar", [counts, timerFilter, state.agents.map((a) => [a.id, a.purpose, a.project]), state.projects.map((p) => [p.id, p.name])], () => {
    const picker = agentPicker({ value: timerFilter.agent, first: t("timer.filter.agent_all"), name: "timer-agent" });
    picker.setAttribute("data-instant", "");
    picker.addEventListener("change", () => pick({ agent: picker.value })());
    return h("div", { class: "tmr-bar" }, h("div", { class: "seg tmr-filter", role: "group", "aria-label": t("timer.filter.label") },
      ["all", "active", "paused", "ended", "failed"].filter((g) => g === "all" || counts[g]).map((g) => h("button", {
        type: "button", "data-group": g, "aria-pressed": timerFilter.group === g ? "true" : "false", onclick: pick({ group: g }),
      }, t(`timer.filter.${g}`), h("b", {}, String(counts[g]))))), picker);
  });
  const options = { showAgent: true, daemonAlive: data.daemon.alive, redraw: render };
  return [...top, ...notes, bar, shown.length
    ? part("list", "list", () => h("div", { class: "card tmr-card" }, timerList(shown, options)), (card) => timerList(shown, { ...options, into: card.querySelector(".tmr-list") }))
    : part("none", 0, () => h("div", { class: "card empty" }, h("p", {}, t("timer.empty_filtered")),
      h("button", { type: "button", onclick: pick({ group: "all", agent: "" }) }, t("timer.show_all"))))];
}

// --- Блок «Таймеры» на странице агента ------------------------------------------------
function timersCard(agent, path) {
  const card = h("div", { class: "card", id: "agent-timers" });
  const draw = async () => { await newest(path).catch(() => { /* прежний список и причина — на виду */ }); paint(); };
  const paint = () => {
    const data = known(path);
    if (!data) { card.replaceChildren(h("h2", {}, t("nav.timers")), h("div", { class: "callout danger" }, askErrors.get(path)?.message ?? "")); return; }
    card.replaceChildren(h("h2", {}, t("nav.timers")), h("p", { class: "hint" }, t("timer.card_hint")));
    if (!data.daemon.alive) card.append(daemonDownNote("timer.daemon_down_card"));
    if (engineCaps(agent.engine)?.timerInbox && agent.alive && !data.listener?.alive && data.timers.length) {
      card.append(h("div", { class: "callout" }, t("timer.no_listener")));
    }
    if (data.timers.length) card.append(timerList(data.timers, { daemonAlive: data.daemon.alive, redraw: draw }));
    else card.append(h("p", { class: "hint" }, t("timer.none")));
    card.append(h("div", { class: "actions" }, newTimerButton(() => openTimerDialog({ agentId: agent.id, onDone: draw }), { small: true }),
      // Супервизор обработает таймеры агента сейчас, а не на очередном обходе (до 30 с):
      // поднимет к сроку, доставит ждущее. Это действие пульта «timers» (panel-actions.json).
      fleet?.supervisor.running ? h("button", { type: "button", class: "small ghost", "data-action": "timers", title: actionLabel("timers"),
        onclick: (e) => runAction("timers", agent.key, "sync", e.currentTarget) }, t("common.refresh")) : null));
    if (data.history.length) {
      // Запуски таймеров с пометкой «заведён, когда писали другие люди» — с той же пометкой.
      const marked = new Set(data.timers.filter((tm) => tm.origin).map((tm) => tm.id));
      card.append(h("details", {}, h("summary", {}, t("timer.history")),
        h("ul", { class: "tmr-log" }, data.history.map((i) => h("li", { title: exactWhen(i.at) },
          t("timer.history_line", { at: relWhen(i.at), title: i.title, result: RESULT_STATUSES.has(i.status) ? t(`timer.result.${i.status}`) : i.status })
          + (i.detail ? `: ${i.detail}` : "") + (marked.has(i.timerId) ? t("timer.history_origin") : ""))))));
    }
  };
  paint();
  return card;
}
const RESULT_STATUSES = new Set(["delivered", "queued", "skipped", "failed", "finished"]);

// --- Окно «Новый таймер» / «Изменить таймер» -------------------------------------------
//
// Одно окно для страницы «Таймеры», страницы агента, вкладки карточки и «Расписания».
// Агент при правке не меняется (сервер отказывает: timer.error.agent_fixed). Правка шлёт только
// изменённое: имя и пауза кода не требуют, а расписание и задание — указание агенту (2FA).
// focus — "until" (кнопка «Продлить») или "when" («Исправить расписание»).
function openTimerDialog({ agentId = "", timer = null, focus = "", onDone } = {}) {
  document.querySelector("dialog.timer-dialog")?.remove();
  const editing = Boolean(timer);
  const zone = localZone();
  const form = timerFormOf(timer, { localZone: zone });
  // «Было» — до подсказок окна: предложенный новый срок считается изменением и уходит на сервер.
  const initial = editing ? JSON.stringify(timerBodyOf(form)) : "";
  if (focus === "until") {
    // «Продлить»: прошедший срок заменяется предложением — через 30 дней.
    form.keep = "until";
    if (!(Date.parse(timer?.until) > Date.now())) {
      const d = new Date(Date.now() + 30 * 86_400_000);
      form.untilDate = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    }
  }
  const dialog = h("dialog", { class: "log-dialog timer-dialog", "aria-labelledby": "timer-dialog-title" });
  const close = () => { clearTimeout(previewTimer); if (dialog.open) dialog.close(); dialog.remove(); };
  dialog.addEventListener("close", () => { clearTimeout(previewTimer); dialog.remove(); });

  // 1. Агент.
  const firstAgent = agentId && state.agents.some((a) => a.id === agentId) ? agentId : state.agents[0]?.id ?? "";
  const agentSelect = editing ? null : agentPicker({ value: firstAgent });
  const agentField = editing
    ? field(t("timer.f.agent"), h("div", { class: "tmr-ro", title: timer.agent }, timer.agentName || timer.agent))
    : field(t("timer.f.agent"), agentSelect);
  // 2–3. Задание и название.
  const prompt = h("textarea", { name: "prompt", class: "plain", rows: "4", required: true, placeholder: t("timer.prompt_placeholder") });
  prompt.value = timer?.prompt ?? "";
  const title = h("input", { name: "title", value: timer?.title ?? "", maxlength: "120", placeholder: t("timer.f.name_placeholder") });
  // 4. Когда: вид расписания и его поля.
  const timeInput = (value, name) => h("input", { type: "time", name, value, required: true });
  const time = timeInput(form.time, "time");
  const dayButtons = [1, 2, 3, 4, 5, 6, 0].map((d) => h("button", { type: "button", class: "day", "data-day": String(d), "aria-pressed": form.days.includes(d) ? "true" : "false",
    onclick: (e) => { e.currentTarget.setAttribute("aria-pressed", e.currentTarget.getAttribute("aria-pressed") === "true" ? "false" : "true"); update(); } }, t(`timer.when.dow_short.${d}`)));
  const setDays = (list) => { for (const b of dayButtons) b.setAttribute("aria-pressed", list.includes(Number(b.dataset.day)) ? "true" : "false"); update(); };
  const everyN = h("input", { type: "number", name: "n", min: "1", max: "999", value: String(form.n), class: "num" });
  const everyUnit = h("select", { name: "unit" }, ["minutes", "hours", "days"].map((u) => h("option", { value: u, selected: form.unit === u }, t(`timer.unit.${u}`))));
  const first = h("input", { type: "time", name: "first", value: form.first });
  const monthDay = h("input", { type: "number", name: "day", min: "1", max: "28", value: String(form.day), class: "num" });
  const cron = h("input", { name: "cron", class: "mono", value: form.cron, spellcheck: "false", placeholder: t("timer.cron_placeholder") });
  const zones = (() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return []; } })();
  const tz = h("select", { name: "tz", class: "mono" }, [...new Set([form.tz || zone, zone, ...zones])].map((z) => h("option", { value: z, selected: z === (form.tz || zone) }, z)));
  let kind = form.kind;
  const kinds = ["daily", "weekly", "every", "monthly"];
  const seg = h("div", { class: "seg tmr-kinds", role: "group", "aria-label": t("timer.f.when") }, kinds.map((k) => h("button", {
    type: "button", "data-kind": k, onclick: () => { kind = k; paintKind(); update(); } }, t(`timer.kind.${k}`))));
  const panels = {
    daily: h("div", { class: "tmr-kind" }),
    weekly: h("div", { class: "tmr-kind" }, h("div", { class: "tmr-days" }, dayButtons,
      h("button", { type: "button", class: "small ghost", onclick: () => setDays([1, 2, 3, 4, 5]) }, t("timer.f.weekdays")),
      h("button", { type: "button", class: "small ghost", onclick: () => setDays([0, 6]) }, t("timer.f.weekends")))),
    every: h("div", { class: "tmr-kind tmr-row" }, field(t("timer.f.every"), h("div", { class: "tmr-row" }, everyN, everyUnit)), field(t("timer.f.first"), first, t("timer.f.first_hint"))),
    monthly: h("div", { class: "tmr-kind tmr-row" }, field(t("timer.f.day"), monthDay)),
  };
  // Время — одно поле на «каждый день», «по дням недели» и «раз в месяц».
  const timeHolder = h("div", { class: "tmr-time" }, field(t("timer.f.time"), time));
  const advanced = h("details", { class: "tmr-adv", open: form.advanced },
    h("summary", {}, t("timer.f.advanced")),
    field(t("timer.kind.cron"), cron, t("timer.cron_hint")),
    field(t("timer.timezone"), tz));
  cron.addEventListener("input", () => { kind = "cron"; paintKind(); update(); });
  function paintKind() {
    for (const b of seg.querySelectorAll("button")) b.setAttribute("aria-pressed", b.dataset.kind === kind ? "true" : "false");
    for (const [k, panel] of Object.entries(panels)) panel.hidden = k !== kind;
    const withTime = ["daily", "weekly", "monthly"].includes(kind);
    timeHolder.hidden = !withTime;
    cron.classList.toggle("active", kind === "cron");
  }
  // 5. Живой пример.
  const preview = h("p", { class: "tmr-preview", "aria-live": "polite" });
  // 6. Сколько работать.
  const radio = (name, value, checked, label) => h("label", { class: "tmr-radio" }, h("input", { type: "radio", name, value, checked, onchange: update }), label);
  const untilDate = h("input", { type: "date", name: "untilDate", value: form.untilDate });
  const untilTime = h("input", { type: "time", name: "untilTime", value: form.untilTime });
  const keep = h("fieldset", { class: "tmr-fs" }, h("legend", {}, t("timer.f.keep")),
    radio("keep", "forever", form.keep === "forever", t("timer.f.keep_forever")),
    h("div", { class: "tmr-row" }, radio("keep", "until", form.keep === "until", t("timer.f.keep_until")), untilDate, untilTime));
  for (const el of [untilDate, untilTime]) el.addEventListener("input", () => { keep.querySelector('input[value="until"]').checked = true; update(); });
  // 7. Если агент выключен.
  const offline = h("fieldset", { class: "tmr-fs" }, h("legend", {}, t("timer.f.offline")),
    radio("whenOffline", "start", form.whenOffline === "start", t("timer.f.offline_start")),
    radio("whenOffline", "skip", form.whenOffline !== "start", t("timer.f.offline_skip")),
    h("p", { class: "hint" }, t("timer.f.offline_hint")));
  const error = h("p", { class: "callout danger", hidden: true });

  const read = () => ({
    ...form, kind, time: time.value, days: dayButtons.filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => Number(b.dataset.day)),
    n: Number(everyN.value), unit: everyUnit.value, first: first.value, day: Number(monthDay.value), cron: cron.value, tz: tz.value,
    keep: keep.querySelector('input[name="keep"]:checked')?.value ?? "forever", untilDate: untilDate.value, untilTime: untilTime.value,
    whenOffline: offline.querySelector('input[name="whenOffline"]:checked')?.value ?? "skip",
  });
  let previewTimer = null;
  let previewSeq = 0;
  const pick = (b) => JSON.stringify({ every: b.every, first: b.first, cron: b.cron, tz: b.tz });
  const showPreview = (next, text) => {
    preview.className = "tmr-preview";
    preview.textContent = next.length ? t("timer.preview", { when: relWhen(next[0]), schedule: text }) : t("timer.preview_none");
    preview.title = next.map((x) => exactWhen(x)).join("\n");
  };
  function update() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const seq = ++previewSeq;
      const body = timerBodyOf(read());
      if (body.error) { preview.className = "tmr-preview bad"; preview.textContent = t(body.error); return; }
      // Расписание не трогали — следующий запуск тот, что уже стоит у таймера («Начать с»
      // из старого начала отсчёта иначе сдвинул бы его на завтра).
      const stored = editing && pick(body) === pick(JSON.parse(initial)) && Date.parse(timer.nextFireAt) > Date.now() ? timer.nextFireAt : null;
      if (stored) {
        ++previewSeq;
        showPreview(body.until && Date.parse(body.until) < Date.parse(stored) ? [] : [stored], timer.scheduleText);
        return;
      }
      try {
        const answer = await api("POST", "/api/timers/preview", body);
        if (seq !== previewSeq) return;
        if (answer.error) { preview.className = "tmr-preview bad"; preview.textContent = answer.error; return; }
        showPreview(answer.next, answer.text);
      } catch (e) { if (seq === previewSeq) { preview.className = "tmr-preview bad"; preview.textContent = e.message; } }
    }, 250);
  }
  for (const el of [time, everyN, everyUnit, first, monthDay, tz]) el.addEventListener("input", update);
  everyUnit.addEventListener("change", update);
  tz.addEventListener("change", update);

  const save = h("button", { type: "submit", class: "primary", "data-act": "save" }, editing ? t("common.save") : t("timer.create"));
  const formEl = h("form", { class: "timer-form", onsubmit: async (e) => {
    e.preventDefault();
    error.hidden = true;
    const body = timerBodyOf(read());
    if (body.error) { error.textContent = t(body.error); error.hidden = false; return; }
    // Таймер заводится на агента из списка: пустой выбор ушёл бы запросом на /api/agents//timers.
    if (!editing && !state.agents.some((a) => a.id === agentSelect.value)) {
      error.textContent = t(state.agents.length ? "timer.f.no_agent" : "timer.need_agent"); error.hidden = false; return;
    }
    if (!prompt.value.trim()) { error.textContent = t("timer.f.no_task"); error.hidden = false; prompt.focus(); return; }
    let request = { ...body, prompt: prompt.value, title: title.value.trim() };
    if (editing) {
      // Только изменённое: расписание, срок и «если выключен» — одним куском, если что-то в нём другое.
      const changed = {};
      if (JSON.stringify(body) !== initial) {
        const before = JSON.parse(initial);
        for (const key of ["whenOffline", "until"]) if (JSON.stringify(body[key]) !== JSON.stringify(before[key])) changed[key] = body[key];
        if (pick(body) !== pick(before)) Object.assign(changed, body.every ? { every: body.every, first: body.first } : { cron: body.cron, tz: body.tz });
      }
      if (prompt.value !== timer.prompt) changed.prompt = prompt.value;
      if (title.value.trim() !== timer.title) changed.title = title.value.trim();
      request = changed;
      if (!Object.keys(request).length) { close(); return; }
    }
    save.disabled = true;
    try {
      const answer = editing
        ? await withCode(() => api("PATCH", `/api/timers/${timer.id}`, request), "guard.instruct_code_prompt")
        : await withCode(() => api("POST", `/api/agents/${encodeURIComponent(agentSelect.value)}/timers`, request), "guard.instruct_code_prompt");
      close();
      toast(editing ? t("timer.changed") : t("timer.created", { when: relWhen(answer.timer?.nextFireAt) }));
      await refresh();
      await onDone?.(answer.timer);
    } catch (err) {
      error.textContent = err.message; error.hidden = false; save.disabled = false;
    }
  } },
  h("h2", { id: "timer-dialog-title" }, editing ? t("timer.dialog.edit") : t("timer.dialog.new")),
  agentField,
  field(t("timer.f.task"), prompt, t("timer.f.task_hint")),
  field(t("timer.f.name"), title, t("timer.f.name_hint")),
  h("div", { class: "field tmr-when-field", "data-sec": "when" }, h("label", {}, t("timer.f.when")), seg, ...Object.values(panels), timeHolder, advanced),
  preview,
  keep,
  offline,
  editing ? h("details", { class: "tmr-adv" }, h("summary", {}, t("timer.details")), timerDetails(timer)) : null,
  error,
  h("div", { class: "update-actions" }, h("button", { type: "button", onclick: close }, t("common.cancel")), save));
  dialog.append(formEl);
  document.body.append(dialog);
  paintKind();
  dialog.showModal();
  update();
  if (focus === "until") untilDate.focus();
  else if (focus === "when") (kind === "cron" ? cron : seg.querySelector('[aria-pressed="true"]') ?? seg.querySelector("button")).focus();
  else (editing ? title : prompt).focus();
  return dialog;
}

/** Открыть окно таймера по его номеру (строка «Расписания»): свежий таймер — с сервера. */
async function openTimerById(id) {
  try {
    const { timers } = await api("GET", "/api/timers");
    const timer = timers.find((x) => x.id === id);
    if (!timer) { toast(t("timer.gone"), true); return; }
    openTimerDialog({ timer, onDone: () => render() });
  } catch (error) { toast(error.message, true); }
}

// --- Расписание: запуски сегодня и на сутки вперёд ---------------------------------------
// Прошедшие запуски — из истории таймеров (что случилось на деле), предстоящие — из
// расписания (console-core/timers.mjs, dayRuns, на сутки вперёд). Страница раскладывает их по
// часам; час — заголовок группы, в строке — точное время. Щелчок по запуску открывает окно таймера.
function viewSchedule() {
  const { part, waiting } = PageParts;
  const data = known("/api/timers/today");
  const top = [part("head", state.agents.length, () => h("div", { class: "page-head tmr-head-row" }, h("h1", {}, t("nav.schedule")),
    newTimerButton(() => openTimerDialog({ onDone: () => render() })))),
  h("p", { class: "lead" }, t("schedule.lead"))];
  if (!data) return [...top, waiting("sum", "", 1, "sched-sum"), waiting("line", "", 8, "timeline")];
  const now = new Date(data.now);
  const names = new Map(state.agents.map((a) => [a.id, a.purpose]));
  for (const a of fleet?.agents ?? []) { const id = a.key.split(":").slice(1).join(":"); if (!names.has(id)) names.set(id, a.name || id); }
  const s = scheduleSummary(data.runs);
  const hours = scheduleByHour(data.runs, now);
  const dateText = now.toLocaleDateString(uiLocale(), { weekday: "long", day: "numeric", month: "long" });
  const nowLine = () => part("now", globalThis.AgentDash.clockOf(now), () => h("div", { class: "now" }, t("schedule.now", { time: globalThis.AgentDash.clockOf(now) })));
  const counter = (value, key, cls = "") => (value ? h("div", {}, h("b", { class: cls }, String(value)), h("span", {}, t(key))) : null);

  const out = [...top];
  if (state.timersError) out.push(part("error", state.timersError, () => h("div", { class: "callout danger" }, state.timersError)));
  if (!data.daemon?.alive) out.push(h("div", { class: "callout danger" }, h("strong", {}, t("schedule.daemon_down_title")), t("schedule.daemon_down_text")));
  out.push(part("sum", [s, dateText], () => h("div", { class: "sched-sum" },
    counter(s.done + s.failed + s.skipped, "schedule.sum.past"),
    counter(s.failed, "schedule.sum.failed", "bad"),
    counter(s.upcoming, "schedule.sum.upcoming"),
    counter(s.paused, "schedule.sum.paused"),
    h("div", { class: "grow" }), h("div", { class: "dim date" }, dateText))));

  if (!hours.length) {
    out.push(part("line", state.agents.length, () => h("div", { class: "card empty" }, h("p", {}, t("schedule.empty")), newTimerButton(() => openTimerDialog({ onDone: () => render() })))));
    return out;
  }
  const tomorrow = new Date(now.getTime() + 86_400_000).toLocaleDateString(uiLocale(), { weekday: "long", day: "numeric", month: "long" });
  const runName = (run) => names.get(run.agent) ?? run.agent;
  const hourParts = (block) => [
    block.nowAbove ? nowLine() : null,
    block.newDay ? part("day", tomorrow, () => h("div", { class: "day-split" }, h("b", {}, t("schedule.tomorrow")), h("span", { class: "dim" }, tomorrow))) : null,
    part(`${block.later ? "later " : ""}${block.label}`, block.later, () => h("div", { class: `hour${block.later ? " later" : ""}` },
      h("div", { class: "hl mono" }, block.label), h("div", { class: "evs" })), (hour) => PageParts.place(hour.querySelector(".evs"), [block.runs.map((run, i) => [
        run.nowBefore ? nowLine() : null,
        part(`${run.timerId} ${run.time} ${i}`, [run, runName(run)], () => h("button", {
          type: "button",
          class: `ev${run.past ? " past" : ""}${run.status === "failed" ? " f" : ""}${run.status === "paused" ? " p" : ""}${run.status === "skipped" ? " s" : ""}`,
          title: [run.time, runName(run), run.title, RUN_NOTES[run.status], run.manual ? t("schedule.manual") : "", run.detail].filter(Boolean).join(" · "),
          "data-timer": run.timerId, onclick: () => openTimerById(run.timerId),
        },
        h("span", { class: "t mono" }, run.time),
        h("span", { class: "w" }, h("b", {}, runName(run)), h("i", {}, ` · ${run.title}`)),
        h("span", { class: "x" }, [run.manual ? t("schedule.manual") : "", RUN_NOTES[run.status] ?? run.status].filter(Boolean).join(" · ")))),
      ]), block.nowAfter ? nowLine() : null])),
  ];
  out.push(part("line", "line", () => h("section", { class: "timeline", "aria-label": t("schedule.timeline") }), (line) => PageParts.place(line, hours.map(hourParts))));
  for (const cut of data.truncated ?? []) {
    out.push(h("p", { class: "hint" }, t(cut.capped ? "schedule.truncated_capped" : "schedule.truncated", { title: cut.title, agent: names.get(cut.agent) ?? cut.agent, count: cut.more })));
  }
  return out;
}
