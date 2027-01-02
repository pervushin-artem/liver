// Разговоры чатов агента Claude в режиме «сессия на чат» (docs/ЧАТЫ.md, «Что видно в
// панели»). Сессии чатов — скрытые `claude -p`, в консоли агента только строка роутера:
// здесь слева — его чаты, справа — разговор выбранного, как в консоли обычного агента:
// что сессия получила, что думала и вызывала (коротко) и что ответила. Только просмотр.
// Опирается на код страницы (app-*.js: api, h, t, clock, ago, statusBadge, chatTitle) и dash-agent.js
// (AgentDash.chatDefault, AgentDash.chatEntryView). Использует app-agent.js: окно «Смотреть
// разговор» из карточки «Чаты» страницы агента, и card.js: «Переписка» карточки агента.
"use strict";

(() => {
  const POLL_MS = 2000;
  const MAX_ROWS = 600;
  const SELECTED_KEY = "liver.chatview.";

  /**
   * Окно чатов агента: { el, start(), stop(), select(key), current }. Опрос идёт между start
   * и stop и только пока страница на экране. onSelect(key) — человек выбрал другой чат
   * (карточка агента переводит на него выбор, и ящик «Работа агента» идёт следом).
   * onShow(key) — какой чат показан сейчас, по любой причине (и чат по умолчанию): карточка
   * ставит над разговором действия именно этого чата. actions — элемент под заголовком
   * показанного чата (кнопки чата; рисует их тот, кто передал).
   */
  function create({ agentId, selected = "", onSelect = null, onShow = null, actions = null }) {
    const side = h("div", { class: "chatview-side", role: "listbox" });
    const head = h("div", { class: "chatview-head" });
    const rows = h("ol", { class: "chatview-log" });
    const note = h("p", { class: "chatview-note muted" });
    const main = h("div", { class: "chatview-main" }, head, actions, rows, note);
    const el = h("div", { class: "chatview" }, side, main);

    let chats = [];
    let current = selected || localStorage.getItem(SELECTED_KEY + agentId) || "";
    let shown = { key: "", sessionId: null, cursor: null };
    let timer = null, busy = false, running = false;

    function paintSide() {
      side.setAttribute("aria-label", t("chat.title"));
      if (!chats.length) { side.replaceChildren(h("p", { class: "muted chatview-empty" }, t("chat.none"))); return; }
      side.replaceChildren(...chats.map((chat) => h("button", {
        type: "button", role: "option", class: `chatview-chat${chat.key === current ? " on" : ""}`, "aria-selected": chat.key === current ? "true" : "false",
        title: chat.key, onclick: () => select(chat.key, true),
      },
      h("b", {}, chat.owner ? t("chatview.owner_dm") : chatTitle(chat)),
      h("span", { class: "chatview-meta" }, statusBadge({ state: chat.state, label: chat.stateLabel }),
        chat.queue ? ` · ${t("chat.queue", { count: chat.queue })}` : "", chat.lastActivity ? ` · ${ago(chat.lastActivity)}` : ""))));
    }

    function paintHead() {
      const chat = chats.find((c) => c.key === current);
      head.replaceChildren(h("strong", {}, chat ? (chat.owner ? t("chatview.owner_dm") : chatTitle(chat)) : ""), h("span", { class: "hint" }, t("chatview.read_only")));
    }

    function row(entry) {
      const view = window.AgentDash.chatEntryView(entry);
      const label = h("b", {}, t(view.key));
      const time = h("time", {}, entry.at ? clock(entry.at) : "");
      let text;
      if (entry.kind === "image") text = h("span", { class: "muted" }, t("chatview.image"));
      else if (entry.kind === "thinking") text = h("details", {}, h("summary", {}, entry.text.slice(0, 140)), h("span", {}, entry.text));
      else if (entry.kind === "tool") text = entry.step
        ? h("span", {}, entry.step, entry.text ? h("code", { class: "act-cmd", title: entry.text }, entry.text) : null)
        : h("span", {}, h("code", {}, entry.name || "?"), entry.text ? ` ${entry.text}` : "");
      else text = h("span", {}, entry.text);
      return h("li", { class: `cv-${view.cls}` }, time, label, text);
    }

    function paintEntries(entries, replace) {
      const atBottom = rows.scrollHeight - rows.scrollTop - rows.clientHeight < 40;
      if (replace) rows.replaceChildren();
      addChildren(rows, ...entries.map(row));
      while (rows.childElementCount > MAX_ROWS) rows.firstElementChild.remove();
      if (replace || atBottom) rows.scrollTop = rows.scrollHeight;
    }

    async function loadTranscript() {
      if (!current) { rows.replaceChildren(); note.textContent = ""; return; }
      const same = shown.key === current && shown.cursor !== null;
      const query = same ? `?after=${shown.cursor}&session=${encodeURIComponent(shown.sessionId ?? "")}` : "";
      const data = await api("GET", `/api/agents/${encodeURIComponent(agentId)}/chats/${encodeURIComponent(current)}/transcript${query}`);
      if (data.key !== current) return; // за время запроса выбрали другой чат
      if (!data.available) {
        rows.replaceChildren();
        note.textContent = t("chatview.no_session");
        shown = { key: current, sessionId: data.sessionId, cursor: null };
        return;
      }
      note.textContent = "";
      const replace = !same || data.reset || data.sessionId !== shown.sessionId;
      paintEntries(data.entries, replace);
      if (replace && !data.entries.length) note.textContent = t("chatview.empty");
      shown = { key: current, sessionId: data.sessionId, cursor: data.cursor };
    }

    async function tick() {
      if (busy || !running) return;
      busy = true;
      try {
        chats = (await api("GET", `/api/agents/${encodeURIComponent(agentId)}/chats`)).chats ?? [];
        const next = window.AgentDash.chatDefault(chats, current);
        if (next !== current) { current = next; shown = { key: "", sessionId: null, cursor: null }; onShow?.(current); }
        paintSide();
        paintHead();
        await loadTranscript();
      } catch (error) {
        note.textContent = error.message;
      } finally { busy = false; }
    }

    function select(key, byHuman = false) {
      if (key === current && shown.key === key) return;
      current = key;
      onShow?.(key);
      if (byHuman) {
        localStorage.setItem(SELECTED_KEY + agentId, key);
        onSelect?.(key);
      }
      shown = { key: "", sessionId: null, cursor: null };
      rows.replaceChildren();
      note.textContent = t("common.loading");
      paintSide();
      paintHead();
      busy = false;
      tick();
    }

    return {
      el,
      select,
      start() {
        if (running) return;
        running = true;
        tick();
        // Опрос страницы (polls.js): в скрытом окне не спрашивает, вернулось — сразу.
        timer = window.LiverPolls.every(POLL_MS, tick);
      },
      stop() { running = false; timer?.stop(); timer = null; },
      get current() { return current; },
    };
  }

  /** Окно поверх страницы: разговоры агента, выбран чат key. */
  function openDialog({ agentId, title, key }) {
    const view = create({ agentId, selected: key });
    const dialog = h("dialog", { class: "log-dialog chatview-dialog" },
      h("div", { class: "log-head" }, h("strong", {}, title),
        h("span", { class: "actions" }, h("button", { class: "small", type: "button", onclick: () => dialog.close() }, t("common.close")))),
      view.el);
    dialog.addEventListener("close", () => { view.stop(); dialog.remove(); });
    document.body.append(dialog);
    dialog.showModal();
    view.start();
  }

  window.ChatView = { create, openDialog };
})();
