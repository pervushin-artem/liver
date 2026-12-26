// Консоли агентов внизу окна Liver — как терминал в VS Code: вкладка на каждого агента с
// консолью, экран и ввод. Консоли держит не окно: закрытое окно агентов не останавливает.
// Опирается на app.js (api, withCode, askCode, h, t, toast, i18nReady) и xterm.js (window.Terminal, FitAddon).
// Подписи — только из словаря: полоса рисуется и опрос начинается, когда он загружен.
"use strict";

(() => {
  const POLL_MS = 4000;
  const HEIGHT_KEY = "liver.terminals.height";
  const OPEN_KEY = "liver.terminals.open";
  const TAB_KEY = "liver.terminals.tab";
  const MIN_HEIGHT = 140;
  const COLLAPSED_HEIGHT = 44;   // .term-dock.collapsed в style.css

  const dock = document.getElementById("term-dock");
  if (!dock || typeof window.Terminal !== "function") return;

  let list = { mode: "terminal", supported: false, terminals: [], typing: true };
  let active = localStorage.getItem(TAB_KEY) || "";
  let open = localStorage.getItem(OPEN_KEY) !== "0";
  let height = Math.max(MIN_HEIGHT, Number(localStorage.getItem(HEIGHT_KEY)) || 300);
  let term = null, fit = null, stream = null, streamFor = "";
  let typing = true;
  // Агент Claude в режиме «сессия на чат» (item.perChat): в консоли — только строка роутера,
  // поэтому вкладка по умолчанию показывает его чаты и их разговоры (chatview.js), а консоль —
  // по кнопке «Консоль». Выбор — на вкладку, до перезагрузки страницы.
  const views = new Map();
  let chats = null, chatsFor = "";

  const bar = h("div", { class: "term-bar" });
  // Вкладки — своей полосой: она листается вбок (колесом тоже), а шапка дока остаётся
  // одной высоты — без вертикальной прокрутки и сужения (жалоба владельца 04.12.2026).
  const tabsEl = h("div", { class: "term-tabs", role: "tablist" });
  tabsEl.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    tabsEl.scrollLeft += e.deltaY;
    e.preventDefault();
  }, { passive: false });
  const body = h("div", { class: "term-body" });
  const empty = h("p", { class: "term-empty muted" });
  const handle = h("div", { class: "term-resize", role: "separator", "aria-orientation": "horizontal" });
  dock.append(handle, bar, body);

  // --- xterm ----------------------------------------------------------------------
  // Стили xterm ставит своими элементами <style>: им нужен nonce страницы (CSP, server.mjs).
  const nonce = document.querySelector('meta[name="style-nonce"]')?.content || "";
  const createElement = Document.prototype.createElement;
  function withNonce(fn) {
    document.createElement = function (tag, options) {
      const el = createElement.call(this, tag, options);
      if (String(tag).toLowerCase() === "style" && nonce) el.nonce = nonce;
      return el;
    };
    try { return fn(); } finally { delete document.createElement; }
  }

  // Цвета — из гаммы панели (style.css): светлый фон, чернильный текст, единственный яркий
  // цвет — акцентный кирпичный (красный ANSI); остальные приглушены, как всё в панели.
  const THEME = {
    background: "#fafaf8", foreground: "#141518", cursor: "#141518", cursorAccent: "#fafaf8",
    selectionBackground: "#f3dccf", selectionInactiveBackground: "#ececE8",
    black: "#141518", red: "#b5380c", green: "#3d6b45", yellow: "#86650f", blue: "#2f5788", magenta: "#7a4479", cyan: "#2f6f72", white: "#8a8c91",
    brightBlack: "#5f6269", brightRed: "#c4491d", brightGreen: "#4b7d54", brightYellow: "#9a7716", brightBlue: "#3b6aa0", brightMagenta: "#8d5590", brightCyan: "#3a8185", brightWhite: "#c6c7c3",
  };

  function ensureTerm() {
    if (term) return term;
    withNonce(() => {
      term = new window.Terminal({
        fontFamily: '"JetBrains Mono", "Cascadia Mono", Consolas, monospace', fontSize: 12.5, lineHeight: 1.15, cursorBlink: true, scrollback: 5000,
        theme: THEME,
        // Агент может быть в тёмной теме и рисовать светлым по светлому: терминал сам
        // затемняет такие цвета до читаемых (контраст WCAG AA).
        minimumContrastRatio: 4.5,
        allowProposedApi: false,
      });
      fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(body);
    });
    // На запросы программы отвечает держатель консоли; окно глотает их, иначе каждое окно
    // ответило бы ещё раз и ответы попали бы в агента как нажатия клавиш.
    const swallow = () => true;
    for (const id of [{ final: "n" }, { prefix: "?", final: "n" }, { final: "c" }, { prefix: ">", final: "c" }, { prefix: "=", final: "c" },
      { final: "t" }, { prefix: ">", final: "q" }, { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" }, { prefix: "?", final: "u" }]) {
      term.parser.registerCsiHandler(id, swallow);
    }
    for (const code of [4, 10, 11, 12, 52]) term.parser.registerOscHandler(code, swallow);
    term.parser.registerDcsHandler({ intermediates: "$", final: "q" }, swallow);
    term.parser.registerDcsHandler({ intermediates: "+", final: "q" }, swallow);
    // Отчёты фокуса и мыши окно не включает (AgentDash.viewerModes): остальные режимы — как есть.
    for (const final of ["h", "l"]) {
      term.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
        const { blocked, allowed } = window.AgentDash.viewerModes(params);
        if (!blocked.length) return false;
        if (allowed.length) term.write(`\x1b[?${allowed.join(";")}${final}`);
        return true;
      });
    }
    // Ctrl+C (на macOS и Cmd+C) с выделением — копировать; Ctrl+C без выделения уходит
    // агенту (прервать). Клавиша C — на любой раскладке (e.code).
    const mac = /Mac/i.test(navigator.platform || navigator.userAgent);
    term.attachCustomKeyEventHandler((e) => {
      if (e.type === "keydown") lastHuman = Date.now();
      const copyKey = (e.ctrlKey || (mac && e.metaKey)) && !e.shiftKey && !e.altKey;
      if (e.type === "keydown" && copyKey && e.code === "KeyC" && term.hasSelection()) {
        navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        term.clearSelection();
        return false;
      }
      return true;
    });
    // Вставка — тоже человек (Ctrl+V, меню правой кнопки): событие paste до xterm.
    body.addEventListener("paste", () => { lastHuman = Date.now(); }, true);
    term.onData((data) => {
      const keys = window.AgentDash.stripTerminalReports(data);
      if (keys) queueInput(keys, Date.now() - lastHuman < HUMAN_MS);
    });
    return term;
  }

  // --- ввод: по очереди, одним куском, что накопилось за запрос ----------------------
  // Код 2FA спрашивается только на ввод человека: нажатие или вставка в последние HUMAN_MS.
  // Что окно отправило само, без кода молча отбрасывается — окно с кодом не всплывает ни с того ни с сего.
  const HUMAN_MS = 1500;
  let pending = "", sending = false, pendingHuman = false, lastHuman = 0;
  function queueInput(data, human) {
    if (!streamFor) return;
    pending += data;
    pendingHuman ||= human;
    if (!sending) flush();
  }
  async function flush() {
    sending = true;
    try {
      while (pending) {
        const id = streamFor, chunk = pending.slice(0, 8000);
        pending = pending.slice(chunk.length);
        const human = pendingHuman;
        pendingHuman = false;
        const send = () => api("POST", `/api/terminals/${encodeURIComponent(id)}/input`, { data: chunk });
        try {
          await (human ? withCode(send, "terminal.code_prompt") : send());
          if (!typing) { typing = true; paintBar(); }   // код введён — замок снят
        } catch (error) {
          pending = "";
          if (!human && error.needs === "code") continue;
          toast(error.message, true);
        }
      }
    } finally { sending = false; }
  }

  // --- поток экрана ------------------------------------------------------------------
  const decode = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

  function closeStream() {
    stream?.abort();
    stream = null;
    streamFor = "";
    // Напечатанное в прежнюю вкладку и ещё не отправленное — не в новую; размер новой
    // консоли (после перезапуска агента — снова 120x30) задаётся заново.
    pending = "";
    pendingHuman = false;
    lastSize = "";
  }

  async function openStream(id) {
    closeStream();
    const controller = new AbortController();
    stream = controller;
    streamFor = id;
    const view = ensureTerm();
    view.reset();
    view.write(`\x1b[90m${t("terminal.connecting")}\x1b[0m`);
    try {
      const response = await fetch(`/api/terminals/${encodeURIComponent(id)}/stream`, { headers: { "X-CSRF-Token": csrf }, credentials: "same-origin", signal: controller.signal });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || t("common.error_status", { status: response.status }));
      }
      const reader = response.body.getReader();
      const text = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += text.decode(value, { stream: true });
        let i;
        while ((i = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          if (line) onMessage(JSON.parse(line));
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      view.write(`\r\n\x1b[31m${error.message}\x1b[0m\r\n`);
    }
    if (stream === controller) { stream = null; streamFor = ""; }
  }

  function onMessage(message) {
    if (message.type === "snapshot") {
      term.reset();
      term.write(message.data);
      // Пустой экран не должен выглядеть белым полем: агент ещё ничего не вывел.
      if (!String(message.data ?? "").trim()) term.write(`[90m${t("terminal.blank")}[0m`);
      sendSize();
    } else if (message.type === "out") {
      term.write(decode(message.data));
    } else if (message.type === "exit") {
      term.write(`\r\n\x1b[90m${t("terminal.exited", { code: message.code })}\x1b[0m\r\n`);
      setTimeout(poll, 500);
    }
  }

  // --- размер: окно задаёт размер консоли, пока на неё смотрит -----------------------
  let sizeTimer = null, lastSize = "";
  function sendSize() {
    if (!term || !fit || !open || !streamFor) return;
    try { fit.fit(); } catch { return; }
    const size = `${streamFor}:${term.cols}x${term.rows}`;
    if (size === lastSize) return;
    clearTimeout(sizeTimer);
    sizeTimer = setTimeout(() => {
      lastSize = size;
      api("POST", `/api/terminals/${encodeURIComponent(streamFor)}/resize`, { cols: term.cols, rows: term.rows }).catch(() => {});
    }, 150);
  }
  new ResizeObserver(() => sendSize()).observe(body);

  // --- высота и сворачивание --------------------------------------------------------
  function applyLayout() {
    dock.classList.toggle("collapsed", !open);
    dock.style.setProperty("--term-height", `${height}px`);
    document.body.style.setProperty("--term-dock", dock.hidden ? "0px" : open ? `${height}px` : `${COLLAPSED_HEIGHT}px`);
  }
  handle.addEventListener("pointerdown", (e) => {
    if (!open) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const startY = e.clientY, startH = height;
    const move = (ev) => { height = Math.min(Math.max(MIN_HEIGHT, startH + startY - ev.clientY), Math.round(window.innerHeight * 0.85)); applyLayout(); };
    const up = () => { handle.removeEventListener("pointermove", move); localStorage.setItem(HEIGHT_KEY, String(height)); sendSize(); };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up, { once: true });
  });

  // --- вкладки ----------------------------------------------------------------------
  function select(id) {
    active = id;
    localStorage.setItem(TAB_KEY, id);
    if (!open) { open = true; localStorage.setItem(OPEN_KEY, "1"); }
    paintBar();
    applyLayout();
    applyView();
  }

  // --- чаты или консоль ---------------------------------------------------------------
  const activeItem = () => list.terminals.find((x) => x.id === active) ?? null;
  function chatsShown() {
    const item = activeItem();
    // chatsOnly — вкладка без консоли (агент работает без неё): только чаты.
    return Boolean(item?.chatsOnly) || (Boolean(item?.perChat) && (views.get(item.id) ?? "chats") === "chats");
  }
  function unmountChats() {
    chats?.stop();
    chats?.el.remove();
    chats = null;
    chatsFor = "";
    body.classList.remove("chats");
  }
  /** Показать на вкладке то, что выбрано: разговоры чатов или экран консоли. */
  function applyView() {
    if (!open || !active) { chats?.stop(); return; }
    if (chatsShown()) {
      const item = activeItem();
      closeStream();
      if (term?.element) term.element.hidden = true;
      if (chatsFor !== item.id) {
        unmountChats();
        chats = window.ChatView.create({ agentId: item.agentId });
        chatsFor = item.id;
        body.append(chats.el);
      }
      body.classList.add("chats");
      chats.start();
    } else {
      unmountChats();
      if (term?.element) term.element.hidden = false;
      if (streamFor !== active) openStream(active);
    }
  }
  function setView(mode) {
    views.set(active, mode);
    paintBar();
    applyView();
    if (mode === "console") sendSize();
  }

  /** Имя агента без движка и модели: «Художник — Codex gpt-5.6» → «Художник»; целиком — в подсказке. */
  const tabName = (title) => String(title ?? "").split(" — ")[0];

  async function unlockTyping(button) {
    button.disabled = true;
    try {
      const code = await askCode(t("terminal.code_prompt"));
      if (!code) return;
      await api("POST", "/api/elevate", { code: code.trim() });
      typing = true;
      paintBar();
      term?.focus();
    } catch (error) { toast(error.message, true); }
    finally { button.disabled = false; }
  }

  // Вкладка, к которой полоса уже прокручена: перерисовка раз в секунду не должна сбрасывать
  // прокрутку, которую сделал человек, — к выбранной вкладке листаем только при её смене.
  let scrolledTo = null;
  function paintBar() {
    tabsEl.setAttribute("aria-label", t("terminal.title"));
    handle.setAttribute("aria-label", t("terminal.resize"));
    const keepScroll = tabsEl.scrollLeft;
    // Агенты разных проектов — отдельными группами с коротким названием проекта перед каждой:
    // так видно, чей агент, без названия проекта на каждой вкладке.
    const groups = [];
    for (const item of list.terminals) {
      const key = item.project ?? "";
      let group = groups.find((g) => g.key === key);
      if (!group) groups.push(group = { key, name: item.projectName ?? "", order: item.projectOrder ?? Infinity, items: [] });
      group.items.push(item);
    }
    groups.sort((a, b) => a.order - b.order);
    const labelled = groups.length > 1;
    tabsEl.replaceChildren(...groups.flatMap((group) => [
      ...(labelled ? [h("span", { class: "term-group", role: "presentation" }, group.name || t("terminal.no_project"))] : []),
      ...group.items.map((item) => h("button", {
        class: `term-tab${item.id === active ? " on" : ""}`, type: "button", role: "tab", "aria-selected": item.id === active ? "true" : "false",
        title: item.projectName ? `${item.title} · ${item.projectName}` : item.title, onclick: () => select(item.id),
      }, tabName(item.title))),
    ]));
    const showActive = scrolledTo !== active;
    // Печать под кодом — кнопка: нажали, ввели код — можно печатать 30 минут.
    const lock = !typing && list.terminals.length
      ? h("button", { class: "small term-lock", type: "button", title: t("terminal.typing_locked_title"), onclick: (e) => unlockTyping(e.currentTarget) },
        h("span", { "aria-hidden": "true" }, "🔒"), t("terminal.typing_locked"))
      : null;
    const toggle = h("button", { class: "small term-toggle", type: "button", "aria-expanded": open ? "true" : "false", title: t(open ? "terminal.collapse" : "terminal.expand"),
      "aria-label": t(open ? "terminal.collapse" : "terminal.expand"),
      onclick: () => {
        open = !open;
        localStorage.setItem(OPEN_KEY, open ? "1" : "0");
        paintBar(); applyLayout();
        applyView();
        if (open && !chatsShown()) sendSize();
      } }, open ? "▾" : "▴");
    // Чаты или консоль — у агента в режиме «сессия на чат».
    const mode = activeItem()?.perChat && !activeItem()?.chatsOnly ? (views.get(active) ?? "chats") : "";
    const viewSwitch = mode ? h("span", { class: "seg term-view", role: "group" },
      [["chats", t("chatview.tab_chats")], ["console", t("chatview.tab_console")]].map(([value, label]) => h("button", {
        type: "button", class: "small", "aria-pressed": value === mode ? "true" : "false", onclick: () => { if (value !== mode) setView(value); },
      }, label))) : null;
    bar.replaceChildren(...[h("span", { class: "lbl term-label" }, t("terminal.title")), tabsEl, viewSwitch, lock, toggle].filter(Boolean));
    tabsEl.scrollLeft = keepScroll;
    if (showActive) {
      tabsEl.querySelector(".term-tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
      scrolledTo = active;
    }
    if (list.terminals.length) {
      empty.remove();
      if (term?.element) term.element.hidden = chatsShown();
    } else {
      closeStream();
      unmountChats();
      empty.textContent = t(!list.supported ? "terminal.unsupported" : "terminal.none");
      if (term?.element) term.element.hidden = true;
      body.append(empty);
    }
  }

  async function poll() {
    try {
      list = await api("GET", "/api/terminals");
    } catch { return; }
    typing = Boolean(list.typing);
    // Полоса видна, когда агенты открываются здесь или здесь есть консоли. Где открывать
    // агентов (Windows Terminal или Liver), выбирается в «Настройках».
    const show = list.mode === "liver" || list.terminals.length > 0;
    dock.hidden = !show;
    if (!show) { closeStream(); unmountChats(); applyLayout(); return; }
    if (!list.terminals.length) lastSize = "";
    if (!list.terminals.some((x) => x.id === active)) active = list.terminals[0]?.id ?? "";
    paintBar();
    applyLayout();
    applyView();
  }

  applyLayout();
  // Страница просит показать консоль (вход в Claude на Linux и macOS): открыть её вкладку.
  window.addEventListener("liver:open-terminal", async (event) => {
    await poll();
    if (list.terminals.some((item) => item.id === event.detail)) select(event.detail);
  });

  i18nReady.then(() => {
    poll();
    setInterval(poll, POLL_MS);
  });
})();
