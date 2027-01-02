// Лента «Что происходит» ящика «Работа агента» (terminals.js): ходы агента, шаги между
// сообщениями, сбои и лимиты — словами, а не сырым экраном консоли. Данные —
// GET /api/agents/<id>/activity?after=<курсор>&chat=<ключ чата>:
//   { cursor, reset, entries: [{ id, time, kind, text, detail, chat, turn }], now: { kind, text, since } }
// Разбор записей — AgentDash.activityRows (dash-agent.js), подписи — activity.kind.<вид>.
// Опирается на код страницы (app-*.js: api, h, t, clock). Опрашивает не сама: когда — решает ящик (и карточка
// агента, card.js, для «Переписки» — та же лента, только сообщения: kinds ["in", "out"]).
"use strict";

(() => {
  const MAX_ROWS = 600;
  // Сервер ещё не знает ленты (404, панель до обновления) — спрашиваем редко.
  const UNAVAILABLE_RETRY_MS = 60_000;

  const timeText = (iso) => (iso && Number.isFinite(Date.parse(iso)) ? clock(iso) : "");

  /**
   * Лента одного агента (и чата): { el, poll(), destroy(), entries, now, state, lastPoll }.
   * kinds — показывать только эти виды записей; emptyKey — подпись пустой ленты; onOpenChat(chat)
   * — у сообщения ссылка «→ в Переписке» (карточка агента).
   */
  function create({ agentId, chat = "", onUpdate = () => {}, kinds = null, emptyKey = "activity.empty", onOpenChat = null }) {
    const rows = h("ol", { class: "act-log" });
    const note = h("p", { class: "act-note muted" });
    const el = h("div", { class: "act" }, rows, note);
    let cursor = null, entries = [], now = null, seen = new Set(), busy = false, gone = false;
    let state = "loading";   // loading | ok | unavailable | error
    let lastPoll = 0;

    function row(r) {
      const toChat = onOpenChat && (r.kind === "in" || r.kind === "out")
        ? h("button", { type: "button", class: "linkish act-to-chat", "data-act": "to-chat", onclick: () => onOpenChat(r.chat) }, t("activity.to_chat")) : null;
      return h("li", { class: `act-row k-${r.kind}${r.nested ? " nested" : ""}${r.alert ? " alert" : ""}`, "data-kind": r.kind },
        h("time", {}, timeText(r.time)),
        h("b", {}, r.nested ? h("span", { class: "act-tree", "aria-hidden": "true" }, "└") : null, t(r.label)),
        h("span", { class: "act-text" }, r.text, toChat ? " " : null, toChat,
          // Сама команда — для тех, кому она нужна: одной строкой, целиком — в подсказке.
          r.detail ? h("code", { class: "act-cmd", title: r.detail }, r.detail) : null));
    }
    function nowRow() {
      if (!now?.text) return null;
      // Время «сейчас» — с какого момента это длится (now.since).
      return h("li", { class: "act-row act-now" },
        h("time", {}, timeText(now.since)),
        h("b", {}, t("activity.now")),
        h("span", { class: "act-text" }, h("span", { class: "act-dots", "aria-hidden": "true" }, "•••"), " ", now.text));
    }
    function paint(fresh, replace) {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      rows.querySelector(".act-now")?.remove();
      if (replace) rows.replaceChildren();
      addChildren(rows, ...fresh.map(row));
      while (rows.childElementCount > MAX_ROWS) rows.firstElementChild.remove();
      const current = kinds ? null : nowRow();
      if (current) addChildren(rows, current);
      note.textContent = state === "unavailable" ? t("activity.unavailable")
        : state === "error" ? note.textContent
          : !entries.length && (kinds || !now?.text) ? t(emptyKey) : "";
      if (replace || atBottom) el.scrollTop = el.scrollHeight;
    }

    async function poll() {
      if (busy || gone) return;
      if (state === "unavailable" && Date.now() - lastPoll < UNAVAILABLE_RETRY_MS) return;
      busy = true;
      lastPoll = Date.now();
      try {
        const query = [cursor !== null ? `after=${encodeURIComponent(cursor)}` : "", chat ? `chat=${encodeURIComponent(chat)}` : ""].filter(Boolean).join("&");
        const data = await api("GET", `/api/agents/${encodeURIComponent(agentId)}/activity${query ? `?${query}` : ""}`);
        if (gone) return;
        const replace = cursor === null || Boolean(data?.reset);
        if (replace) { entries = []; seen = new Set(); }
        // Запись, уже показанная (тот же id), второй раз не рисуется.
        const known = new Set(entries.map((e) => e.id).filter((id) => id !== undefined && id !== null));
        const added = (data?.entries ?? []).filter((e) => (e?.id === undefined || e?.id === null || !known.has(e.id)) && (!kinds || kinds.includes(e?.kind)));
        const fresh = window.AgentDash.activityRows(added, seen);
        entries = [...entries, ...added].slice(-MAX_ROWS);
        now = data?.now ?? null;
        cursor = data?.cursor ?? cursor;
        state = "ok";
        paint(fresh, replace);
      } catch (error) {
        if (gone) return;
        if (error.status === 404) {
          state = "unavailable";
          rows.replaceChildren();
          entries = []; now = null; cursor = null;
          paint([], true);
        } else {
          state = "error";
          note.textContent = error.message;
        }
      } finally {
        busy = false;
        if (!gone) onUpdate();
      }
    }

    return {
      el, poll,
      destroy() { gone = true; el.remove(); },
      get entries() { return entries; },
      get now() { return now; },
      get state() { return state; },
      get lastPoll() { return lastPoll; },
    };
  }

  window.AgentActivity = { create };
})();
