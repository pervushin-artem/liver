// Ящик «Работа агента» внизу окна Liver: что делает ВЫБРАННЫЙ агент. Своего выбора у ящика
// нет — ни вкладок, ни списка агентов: агента выбирает app.js (щелчок по строке обзора,
// адрес #/?agent=<id>&chat=<ключ>), а ящик только показывает его — LiverDock.show(id, { chat }).
// Чат агента «сессия на чат» выбирают в «Переписке» карточки агента (card.js), не здесь.
// Карточка разворачивает ящик (LiverDock.expand) и берёт «сейчас» из его ленты (событие
// liver:activity): лента выбранного агента одна на окно.
// Два вида: «Что происходит» (лента словами, activity.js) и «Консоль» (экран агента и ввод,
// xterm). Внизу — «Сказать агенту» и замок печати под кодом. Консоли держит не окно:
// закрытое окно агентов не останавливает.
// Опирается на код страницы (app-*.js: api, withCode, askCode, h, t, icon, toast, state, fleet, fleetAgent,
// isAlive, chatTitle, statusBadge, sinceText, clock, i18nReady, LiverSelection), dash-agent.js
// (AgentDash.drawerConsole, drawerSummary, activityAlert), activity.js и xterm.js.
// Подписи — только из словаря: ящик рисуется и опрос начинается, когда он загружен.
// Где ящик есть: на обзоре и странице агента (адрес — routePathOf, app.js); на остальных
// страницах агента не выбирают, и полоса там только закрывала бы страницу. Консоль входа
// (special) — на любой странице. Без выбранного агента ящик не разворачивается. По умолчанию
// развёрнутый — «Пониже»; рядом с открытой карточкой агента — не выше «Пониже»: карточке
// остаётся больше половины окна.
// Окно до 720 px (раскладка sheet в AgentDash.cardLayout): ящик — последняя вкладка «Работа»
// открытой карточки агента. Карточка переносит его туда (LiverDock.embed(панель)) и обратно
// (embed(null)); перенесённый ящик всегда развёрнут, без высот и «Свернуть». Отдельной полосы
// в таком окне нет ни на одной странице — во весь экран ящик встаёт только вкладкой карточки
// (и консолью входа); выбора у ящика по-прежнему нет — только show() из app.js.
"use strict";

(() => {
  // Лента: пока её видно — раз в 2 с; свёрнутой строке хватает раза в 10 с.
  const FEED_FAST_MS = 2000;
  const FEED_SLOW_MS = 10_000;
  const OPEN_KEY = "liver.drawer.open";
  const SIZE_KEY = "liver.drawer.size";   // low | half | full | высота в px (ручка)
  const VIEW_KEY = "liver.drawer.view";   // activity | console
  const MIN_HEIGHT = 160;
  const COLLAPSED_HEIGHT = 40;   // .term-dock.collapsed в style.css
  const SIZES = ["low", "half", "full"];

  const dock = document.getElementById("term-dock");
  if (!dock || typeof window.Terminal !== "function") return;

  let list = { mode: "terminal", supported: false, platform: "", terminals: [], typing: true };
  let typing = true;
  let ready = false;
  // По умолчанию ящик свёрнут; разворачивает его только человек.
  let open = localStorage.getItem(OPEN_KEY) === "1";
  let size = localStorage.getItem(SIZE_KEY) || "low";
  let view = localStorage.getItem(VIEW_KEY) === "console" ? "console" : "activity";
  let sel = { agent: "", chat: "" };
  // Консоль без агента — вход в Claude на Linux и macOS (liver:open-terminal): свой заголовок.
  let special = "";
  // Консоль без агента, которую просили показать: её ждут в следующем ответе со списком консолей.
  let wanted = "";
  // «Сессия на чат»: служебная консоль роутера — только по ссылке, для поддержки.
  let routerShown = false;
  let feed = null, feedKey = "";
  let term = null, fit = null, stream = null, streamFor = "";
  // Окно до 720 px: панель «Работа» карточки агента, куда перенесён ящик; null — ящик на своём месте.
  let host = null;
  let hostShown = false; // вкладка «Работа» на виду: только тогда консоль тянет поток
  const spot = document.createComment("term-dock");
  dock.before(spot);
  /** Есть ли что показать развёрнутым: выбранный агент или консоль входа. */
  const hasSubject = () => { const c = current(); return Boolean(c.info || c.special); };
  /** Виден ли ящик развёрнутым: развернул человек или ящик во вкладке «Работа»; без выбора — нет. */
  const isOpen = () => (open || Boolean(host)) && hasSubject();
  /** Окно до 720 px: полосы внизу нет, работа агента — во вкладке «Работа» карточки. */
  const phone = () => window.AgentDash.cardLayout(window.innerWidth).mode === "sheet";
  const phoneOverview = () => phone() && routePathOf() === "/";
  /** Страница, где ящик есть: обзор и страница агента. */
  const dockRoute = () => { const path = routePathOf(); return path === "/" || path.startsWith("/agent/"); };
  /** Карточка агента открыта и окно шире 720 px: ящик не выше «Пониже». */
  const capped = () => !host && !phone() && document.body.classList.contains("sp-open");

  // Элементы создаются при загрузке скрипта, когда словаря ещё нет: без подписей.
  const handle = h("div", { class: "term-resize", role: "separator", "aria-orientation": "horizontal" });
  const bar = h("div", { class: "term-bar" });
  const feedBox = h("div", { class: "term-feed" });
  const body = h("div", { class: "term-body" });
  // Экран консоли бывает выше ящика (не меньше AgentDash.CONSOLE_MIN_ROWS строк): видна нижняя
  // часть, остальное — прокруткой этого слоя.
  const scroller = h("div", { class: "term-scroll" });
  body.append(scroller);
  const foot = h("div", { class: "term-foot" });
  dock.append(handle, bar, feedBox, body, foot);

  // --- xterm ----------------------------------------------------------------------
  // Стили xterm ставит своими элементами <style>: им нужен nonce страницы (CSP, server-static.mjs).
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
        // term.unicode (ширина знаков по таблице держателя, useWidths) — «предлагаемый» API xterm.js.
        allowProposedApi: true,
      });
      fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(scroller);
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
    term.onWriteParsed(() => pinSoon());
    term.onResize(() => pinSoon());
    return term;
  }

  // --- ввод: по очереди, одним куском, что накопилось за запрос ----------------------
  // Код 2FA спрашивается только на ввод человека: нажатие или вставка в последние HUMAN_MS.
  // Что окно отправило само, без кода молча отбрасывается — окно с кодом не всплывает ни с того ни с сего.
  const HUMAN_MS = 1500;
  let pending = "", sending = false, pendingHuman = false, lastHuman = 0;
  function queueInput(data, human) {
    if (!streamFor || consoleReadOnly()) return;
    pending += data;
    pendingHuman ||= human;
    if (!sending) flush();
  }
  // Ввод, который ещё не у агента, и консоль входа в аккаунт: её выбор — только здесь, а код входа
  // человек несёт из браузера, пока окно Liver убрано.
  const hasLogin = ({ terminals }) => Boolean(special && terminals.some((item) => item.id === special));
  window.LiverUnfinished.page("console", () => {
    const login = hasLogin(list);
    // В скрытом окне список консолей не обновляется, а вход мог кончиться: к следующему вопросу — узнать.
    if (login && !window.LiverPolls.visible()) api("GET", "/api/terminals").then((fresh) => { if (!hasLogin(fresh)) special = ""; }, () => {});
    return sending || login;
  });
  async function flush() {
    sending = true;
    // Консоль — та, в которую печатали: поток мог закрыться посреди отправки (окно скрыли).
    const id = streamFor;
    try {
      while (pending) {
        const chunk = pending.slice(0, 8000);
        pending = pending.slice(chunk.length);
        const human = pendingHuman;
        pendingHuman = false;
        const send = () => api("POST", `/api/terminals/${encodeURIComponent(id)}/input`, { data: chunk });
        try {
          await (human ? withCode(send, "terminal.code_prompt") : send());
          if (!typing) { typing = true; paint(); }   // код введён — замок снят
        } catch (error) {
          pending = "";
          if (!human && error.needs === "code") continue;
          toast(error.message, true);
        }
      }
    } finally { sending = false; }
  }

  // «Сказать агенту»: текст и Enter — тем же входом консоли и под тем же кодом. Enter — отдельно
  // и чуть позже: быстрый поток с переводом строки TUI принял бы за вставку многострочного текста.
  async function say(text, button) {
    const id = currentConsoleId();
    if (!id || !text.trim()) return false;
    const send = (data) => api("POST", `/api/terminals/${encodeURIComponent(id)}/input`, { data });
    if (button) button.disabled = true;
    try {
      await withCode(() => send(text), "terminal.code_prompt");
      await new Promise((r) => setTimeout(r, 200));
      await send("\r");
      if (!typing) typing = true;
      return true;
    } catch (error) {
      toast(error.message, true);
      return false;
    } finally {
      if (button) button.disabled = false;
      paint();
    }
  }

  // --- поток экрана ------------------------------------------------------------------
  const decode = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

  function closeStream({ keepInput = false } = {}) {
    stream?.abort();
    stream = null;
    streamFor = "";
    // Напечатанное в прежнюю консоль и ещё не отправленное — не в новую; размер новой
    // консоли (после перезапуска агента — снова 120x40) узнаётся из её снимка. Свежий снимок
    // той же консоли (resync) напечатанное не теряет.
    if (keepInput) return;
    pending = "";
    pendingHuman = false;
    lastSize = "";
    asked = "";
  }

  // Окно отстало (AgentDash.consoleBacklog): поток закрывается, и, когда xterm.js разберёт уже
  // отданное (иначе старый хвост лёг бы поверх снимка), та же консоль открывается заново —
  // свежий снимок. Пока ждём, на экран консоли переключиться могли: тогда заново не открываем.
  function resync(controller, id) {
    controller.abort();
    term.write("", () => { if (stream === controller) openStream(id, { keepInput: true }); });
  }

  async function openStream(id, { keepInput = false } = {}) {
    closeStream({ keepInput });
    const controller = new AbortController();
    // shown — пришёл снимок; ended — консоль сообщила выход или поток оборвался ошибкой.
    const feed = { controller, id, backlog: window.AgentDash.consoleBacklog(), shown: false, ended: false };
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
          if (controller.signal.aborted) return;
          if (line) onMessage(JSON.parse(line), feed);
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      feed.ended = true;
      view.write(`\r\n\x1b[31m${error.message}\x1b[0m\r\n`);
    }
    // Поток со снимком кончился сам, без выхода консоли и без ошибки (держатель или сервер
    // отключили отставшее окно): та же консоль — заново, тем же путём, что resync: после разбора
    // отданного и без потери напечатанного. Иначе экран стоял бы до следующего опроса, а клавиши
    // в паузе пропадали бы. Без снимка — только следующим опросом: так повтор не крутится.
    if (stream === controller && feed.shown && !feed.ended) { resync(controller, id); return; }
    if (stream === controller) { stream = null; streamFor = ""; }
  }

  function onMessage(message, feed) {
    const { controller, id, backlog } = feed;
    if (message.type === "snapshot") {
      // Кадры tmux идут один за другим: и они ждут разбора в той же очереди.
      const data = String(message.data ?? "");
      if (!backlog.snapshot(data.length)) { resync(controller, id); return; }
      feed.shown = true;
      term.reset();
      useWidths(message.unicode);
      fitToConsole(message);
      term.write(data, () => backlog.done(data.length));
      // Пустой экран не должен выглядеть белым полем: агент ещё ничего не вывел.
      if (!String(message.data ?? "").trim()) term.write(`[90m${t("terminal.blank")}[0m`);
      sendSize();
    } else if (message.type === "out") {
      const bytes = decode(message.data);
      if (!backlog.add(bytes.length)) { resync(controller, id); return; }
      term.write(bytes, () => backlog.done(bytes.length));
    } else if (message.type === "size") {
      fitToConsole(message);
    } else if (message.type === "exit") {
      feed.ended = true;
      term.write(`\r\n\x1b[90m${t("terminal.exited", { code: message.code })}\x1b[0m\r\n`);
      setTimeout(poll, 500);
    }
  }

  // Ширина знаков — как у той консоли, что прислала снимок: у держателя Windows — его таблица
  // ConPTY (иначе строки с эмодзи съезжают и оставляют куски прежних кадров,
  // console-core/console-width.mjs), без таблицы (tmux) — обычная xterm.js (Юникод 6).
  // До записи снимка: уже записанное xterm.js по новой ширине не переставляет.
  function useWidths(table) {
    const provider = window.AgentDash.consoleUnicode(table);
    if (provider && !term.unicode.versions.includes(provider.version)) term.unicode.register(provider);
    const version = provider ? provider.version : "6";
    if (term.unicode.activeVersion !== version) term.unicode.activeVersion = version;   // tmux шлёт снимок на каждый кадр
  }

  // --- размер: экран в окне — всегда размера консоли ----------------------------------
  // Программа рисует под размер своей псевдоконсоли, и экран в окне того же размера —
  // иначе её перемещения курсора попадали бы не туда. Размер приходит со снимком и
  // сообщением size, когда его сменило любое окно: несколько окон показывают один экран.
  // Окно лишь просит размер по своему ящику: ширину — по ширине, высоту — не меньше
  // AgentDash.CONSOLE_MIN_ROWS строк (в низкой консоли перерисовки Claude Code копятся в
  // прокрутке, console-core/holder-protocol.mjs). Просит редко: через SIZE_MS после последнего
  // изменения, не во время перетаскивания ручки и не из скрытой страницы или вкладки, и не
  // просит размер, который у консоли уже есть, — каждая смена размера у программы —
  // полная перерисовка. И не просит снова то, что уже просило само (asked): иначе два окна
  // разной ширины (на tmux — снимок на каждое изменение экрана) перетягивали бы размер друг у
  // друга без конца. Таймер не перезапускается: снимки tmux идут чаще SIZE_MS, и отложенная
  // просьба при работающем агенте не ушла бы никогда.
  const SIZE_MS = 300;
  let sizeTimer = null, lastSize = "", asked = "", dragging = false;
  function fitToConsole({ cols, rows }) {
    const c = Math.trunc(Number(cols)), r = Math.trunc(Number(rows));
    if (!(c > 0 && r > 0)) return;
    lastSize = `${c}x${r}`;
    if (term.cols !== c || term.rows !== r) term.resize(c, r);
  }
  function sendSize() {
    pinSoon();
    if (sizeTimer) return;
    sizeTimer = setTimeout(() => {
      sizeTimer = null;
      if (!term || !fit || !streamFor) return;
      let proposed = null;
      try { proposed = fit.proposeDimensions(); } catch { return; }
      const want = window.AgentDash.consoleSizeRequest({ proposed, last: lastSize, visible: isOpen() && !body.hidden, pageHidden: !window.LiverPolls.visible(), dragging });
      if (!want) return;
      const key = `${streamFor}:${want.cols}x${want.rows}`;
      if (key === asked) return;
      asked = key;
      lastSize = `${want.cols}x${want.rows}`;
      api("POST", `/api/terminals/${encodeURIComponent(streamFor)}/resize`, want).catch(() => { lastSize = ""; asked = ""; });
    }, SIZE_MS);
  }
  new ResizeObserver(() => sendSize()).observe(body);
  // Скрытое окно не держит поток экрана: он закрывается (напечатанное остаётся), а вернулось
  // окно — paint() открывает его заново со свежим снимком и просит размер (polls.js, watch).
  let resumeFor = "";   // консоль, чей поток закрыт из-за скрытого окна: ей напечатанное сохраняется
  window.LiverPolls.watch((shown) => {
    if (shown) paint();
    else if (streamFor) { resumeFor = streamFor; closeStream({ keepInput: true }); }
  });

  // Экран выше ящика: строка курсора (у Claude Code — низ поля ввода) держится у нижнего
  // края, пока человек сам не прокрутил выше; прокрутил обратно — снова держится.
  // pinned — куда окно прокрутило само: своя прокрутка слежение не снимает, даже если курсор
  // успел сдвинуться до события scroll.
  let follow = true, pinFrame = 0, pinned = -1;
  function pinTarget() {
    const screen = term?.element?.querySelector(".xterm-screen");
    const rowHeight = screen && term.rows ? screen.offsetHeight / term.rows : 0;
    if (!rowHeight) return null;
    // clientHeight включает верхний отступ слоя: без него строка курсора уходила на 8 px под край.
    const padTop = parseFloat(getComputedStyle(scroller).paddingTop) || 0;
    return { rowHeight, top: window.AgentDash.consoleScrollTop({ cursorRow: term.buffer.active.cursorY, rows: term.rows, rowHeight, viewHeight: scroller.clientHeight - padTop }) };
  }
  function pinSoon() {
    if (pinFrame) return;
    pinFrame = requestAnimationFrame(() => {
      pinFrame = 0;
      const target = follow && !body.hidden ? pinTarget() : null;
      if (target && Math.abs(scroller.scrollTop - target.top) >= 1) { scroller.scrollTop = target.top; pinned = scroller.scrollTop; }
    });
  }
  scroller.addEventListener("scroll", () => {
    if (Math.abs(scroller.scrollTop - pinned) < 1) { follow = true; return; }
    const target = pinTarget();
    if (target) follow = Math.abs(scroller.scrollTop - target.top) < target.rowHeight;
  }, { passive: true });

  // --- высота: «Пониже», «Половина», «Весь экран» или своя — ручкой ---------------------
  const topHeight = () => document.querySelector(".top")?.offsetHeight || 52;
  function sizePx(value) {
    const max = Math.max(MIN_HEIGHT, window.innerHeight - topHeight());
    if (value === "low") return Math.min(max, Math.max(MIN_HEIGHT, Math.round(window.innerHeight * 0.3)));
    if (value === "half") return Math.min(max, Math.max(MIN_HEIGHT, Math.round(window.innerHeight * 0.5)));
    if (value === "full") return max;
    return Math.min(max, Math.max(MIN_HEIGHT, Number(value) || 300));
  }
  /** Высота развёрнутого ящика. Рядом с карточкой — не выше «Пониже»; выбор человека не теряется. */
  const heightPx = () => (capped() ? Math.min(sizePx(size), sizePx("low")) : sizePx(size));
  /** Какая кнопка высоты нажата: рядом с карточкой «Половина» и «Весь экран» стоят как «Пониже». */
  const shownSize = () => (capped() && sizePx(size) > sizePx("low") ? "low" : size);
  function applyLayout() {
    dock.classList.toggle("collapsed", !isOpen());
    dock.classList.toggle("embedded", Boolean(host));
    const px = heightPx();
    dock.style.setProperty("--term-height", `${px}px`);
    // Во вкладке «Работа» ящик места внизу окна не занимает.
    document.body.style.setProperty("--term-dock", dock.hidden || host ? "0px" : isOpen() ? `${px}px` : `${COLLAPSED_HEIGHT}px`);
  }
  // Ширина и страница решают, есть ли полоса внизу (окно до 720 px, обзор): перерисовать.
  window.addEventListener("resize", () => paint());
  window.addEventListener("hashchange", () => paint());
  // Карточка агента открылась или закрылась (body.sp-open, card.js): высота ящика — заново.
  let cardShown = document.body.classList.contains("sp-open");
  new MutationObserver(() => {
    const now = document.body.classList.contains("sp-open");
    if (now === cardShown) return;
    cardShown = now;
    paint();
    applyLayout();
  }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  handle.addEventListener("pointerdown", (e) => {
    if (!isOpen()) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    dragging = true;
    // Щелчок без сдвига высоту не трогает: рядом с карточкой иначе запомнилась бы урезанная.
    let moved = false;
    const startY = e.clientY, startH = heightPx();
    const move = (ev) => { moved = true; size = String(Math.round(startH + startY - ev.clientY)); applyLayout(); paintBar(); };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      dragging = false;
      if (moved) { size = String(heightPx()); localStorage.setItem(SIZE_KEY, size); }
      sendSize();
    };
    handle.addEventListener("pointermove", move);
    // Захват кончается и при отпускании, и при отмене (окно потеряло фокус): размер — тогда.
    handle.addEventListener("lostpointercapture", up, { once: true });
  });

  function setOpen(value) {
    open = value;
    localStorage.setItem(OPEN_KEY, open ? "1" : "0");
    paint();
  }
  function setView(value) {
    view = value;
    if (value === "activity") routerShown = false;
    localStorage.setItem(VIEW_KEY, view);
    paint();
    if (value === "console") sendSize();
  }
  function setSize(value) {
    size = value;
    localStorage.setItem(SIZE_KEY, size);
    paint();
    sendSize();
  }

  // --- что показано: выбранный агент, его консоль и почему её нет ----------------------
  function agentInfo(id) {
    const agent = (typeof state === "object" && state?.agents || []).find((a) => a.id === id);
    if (!agent) return null;
    const entry = fleetAgent(agent.key);
    return { id, name: agent.purpose || id, perChat: Boolean(state?.engineCaps?.[agent.engine]?.perChat) && agent.chatRouting?.mode === "per-chat", alive: isAlive(entry), entry };
  }
  /** Что в ящике сейчас: { special } — консоль входа, { info, con } — агент, {} — никто не выбран. */
  function current() {
    if (special) {
      const item = list.terminals.find((x) => x.id === special);
      if (item) return { special: item };
      special = "";
    }
    const info = sel.agent ? agentInfo(sel.agent) : null;
    if (!info) return {};
    return { info, con: window.AgentDash.drawerConsole(list, info) };
  }
  function currentConsoleId() {
    const c = current();
    if (c.special) return c.special.id;
    if (!c.info) return "";
    return c.con.id || (routerShown ? c.con.router : "");
  }
  function consoleReadOnly() {
    const c = current();
    return Boolean(c.info && (c.con.readOnly || !c.con.id));
  }
  function shownView(c) {
    if (c.special) return "console";
    return view === "console" && currentConsoleId() ? "console" : "activity";
  }

  // --- лента выбранного агента ---------------------------------------------------------
  function syncFeed(c) {
    const key = c.info ? `${c.info.id}|${sel.chat}` : "";
    if (key === feedKey) return;
    feed?.destroy();
    feed = null;
    feedKey = key;
    if (!key) { feedBox.replaceChildren(); announce(); return; }
    const agentId = c.info.id, chat = sel.chat;
    feed = window.AgentActivity.create({ agentId, chat, onUpdate: () => { paintBar(); announce(); },
      onOpenChat: (key) => window.LiverCard?.openChat(agentId, key) });
    feedBox.replaceChildren(feed.el);
    feed.poll();
  }
  /** Что показывает лента сейчас — карточке агента: { agent, chat, now, state, entries } или null. */
  function activity() {
    if (!feed || !feedKey) return null;
    const [agent, chat] = feedKey.split("|");
    return { agent, chat, now: feed.now, state: feed.state, entries: feed.entries };
  }
  function announce() { document.dispatchEvent(new CustomEvent("liver:activity", { detail: activity() })); }
  // Опрос страницы (polls.js): в скрытом окне лента не спрашивает.
  window.LiverPolls.every(FEED_FAST_MS, () => {
    if (!feed) return;
    // Карточка агента открыта — её «Сейчас» тоже из этой ленты.
    const fast = (isOpen() && shownView(current()) === "activity") || document.body.classList.contains("sp-open");
    if (Date.now() - feed.lastPoll >= (fast ? FEED_FAST_MS : FEED_SLOW_MS) - 50) feed.poll();
  });

  // --- рисование ----------------------------------------------------------------------
  const pressed = (on) => (on ? "true" : "false");
  const reasonText = (con) => (con.reason === "outside_wt" ? t("terminal.mode_outside_wt") : t(`drawer.console_${con.reason}`));
  const chatName = (chat) => (chat.owner ? t("chatview.owner_dm") : chatTitle(chat));

  function summaryEl(c) {
    const attention = c.info || c.special ? [] : (window.LiverSelection?.attention() ?? []);
    const s = window.AgentDash.drawerSummary({
      selected: Boolean(c.info), alert: feed ? window.AgentDash.activityAlert(feed.entries) : null, now: feed?.now ?? null, attention,
    });
    if (s.tone === "alert") {
      const time = s.time && Number.isFinite(Date.parse(s.time)) ? `${clock(s.time)} ` : "";
      return h("span", { class: "term-sum alert", title: s.text }, h("span", { class: "term-sum-text" }, `${time}${s.text}`),
        h("button", { type: "button", class: "small", "data-act": "details", onclick: () => { view = "activity"; localStorage.setItem(VIEW_KEY, view); setOpen(true); } }, t("drawer.details")));
    }
    if (s.tone === "now") return h("span", { class: "term-sum now", title: s.text }, h("span", { class: "act-dots", "aria-hidden": "true" }, "•••"), " ", h("span", { class: "term-sum-text" }, s.text));
    if (s.tone === "quiet") {
      const entry = c.info.entry;
      return entry ? h("span", { class: "term-sum quiet" }, statusBadge(entry), " ", h("span", { class: "dim" }, sinceText(entry))) : null;
    }
    if (s.tone === "attention") {
      const text = `${t("drawer.waiting", { count: s.count })}: ${s.first.name}${s.first.hint ? ` — ${s.first.hint}` : ""}`;
      return h("span", { class: "term-sum alert", title: text }, h("span", { class: "term-sum-text" }, text),
        h("button", { type: "button", class: "small", "data-act": "show", onclick: () => { window.LiverSelection?.select(s.first.id); setOpen(true); } }, t("drawer.show")));
    }
    return null;
  }

  // Чаты агента «сессия на чат» — те же строки, что под агентом в таблице (снимок службы):
  // по ним — название выбранного чата в заголовке. Выбирают чат в карточке агента.
  const chatsOf = (c) => (c.info?.perChat && Array.isArray(c.info.entry?.chats) ? c.info.entry.chats : []);

  let barSig = "";
  function paintBar() {
    if (!ready) return;
    const c = current();
    const v = shownView(c);
    handle.setAttribute("aria-label", t("drawer.resize"));
    const chats = chatsOf(c);
    const chat = c.info && sel.chat ? chats.find((x) => x.key === sel.chat) : null;
    const summary = isOpen() ? null : summaryEl(c);
    // Перерисовка — только когда изменилось видимое: открытый выбор чата не захлопывается.
    const sig = JSON.stringify([isOpen(), Boolean(host), v, shownSize(), capped(), c.special?.id, c.info?.id, c.info?.name, c.con?.id, c.con?.reason, routerShown, sel.chat, chats.map((x) => x.key + chatName(x)), summary?.textContent ?? "", typing]);
    if (sig === barSig) return;
    barSig = sig;
    const title = c.special
      ? h("span", { class: "term-title" }, h("b", {}, c.special.title))
      : c.info
        ? h("span", { class: "term-title" }, h("span", { class: "term-pre" }, `${t("drawer.title")}: `), h("b", {}, c.info.name), chat ? h("b", {}, ` · ${chatName(chat)}`) : null)
        : h("span", { class: "term-title" }, h("b", {}, t("drawer.title")), h("span", { class: "dim" }, ` — ${t("drawer.pick")}`));
    const opened = isOpen();
    const views = opened && c.info ? h("span", { class: "seg term-view", role: "group", "aria-label": t("drawer.view") },
      h("button", { type: "button", class: "small", "data-view": "activity", "aria-pressed": pressed(v === "activity"), onclick: () => setView("activity") }, t("drawer.view_activity")),
      h("button", { type: "button", class: "small", "data-view": "console", "aria-pressed": pressed(v === "console"), disabled: !c.con.id,
        title: c.con.id ? null : reasonText(c.con), onclick: () => setView("console") }, t("drawer.view_console"))) : null;
    // Рядом с открытой карточкой выше «Пониже» нельзя: кнопки выше — недоступны, с подсказкой.
    const cap = capped();
    const sizes = opened && !host ? h("span", { class: "seg term-sizes", role: "group", "aria-label": t("drawer.height") },
      SIZES.map((value) => {
        const blocked = cap && value !== "low";
        return h("button", { type: "button", class: "small", "data-size": value, "aria-pressed": pressed(shownSize() === value), disabled: blocked,
          title: blocked ? t("drawer.size_card") : null, onclick: () => setSize(value) }, t(`drawer.size_${value}`));
      })) : null;
    // Без выбранного агента разворачивать нечего: кнопки нет.
    const toggle = host || !(c.info || c.special) ? null : h("button", { type: "button", class: "small term-toggle", "data-act": "toggle", "aria-expanded": pressed(opened), "aria-label": t(opened ? "drawer.collapse" : "drawer.expand"), onclick: () => setOpen(!opened) },
      icon("chevron", 14), h("span", { class: "term-toggle-label" }, t(opened ? "drawer.collapse" : "drawer.expand")));
    bar.replaceChildren(...[
      h("span", { class: `term-mark${c.info || c.special ? " on" : ""}`, "aria-hidden": "true" }), icon("terminal", 15), title,
      views, summary, h("span", { class: "grow" }), sizes, toggle,
    ].filter(Boolean));
  }

  let footSig = "";
  function paintFoot(c, v) {
    const consoleId = currentConsoleId();
    let mode = "";
    if (!isOpen()) mode = "";
    else if (c.info && c.con.reason === "per_chat") mode = "per_chat";
    else if (c.info && c.con.readOnly && c.con.id) mode = "read_only";
    else if (c.info && !c.con.id) mode = "no_console";
    else if (consoleId && !typing) mode = "locked";
    else if (consoleId) mode = "say";
    const sig = `${mode}|${c.con?.reason ?? ""}|${c.con?.router ?? ""}|${v}|${list.platform}`;
    if (sig === footSig) return;
    footSig = sig;
    foot.hidden = !mode;
    if (mode === "per_chat") {
      foot.replaceChildren(h("div", { class: "term-info" }, h("span", {}, t("drawer.per_chat")),
        c.con.router && v !== "console" ? h("button", { type: "button", class: "linkish", onclick: () => { routerShown = true; setView("console"); } }, t("drawer.router_console")) : null));
    } else if (mode === "read_only") {
      foot.replaceChildren(h("div", { class: "term-info" }, h("span", {}, t("drawer.read_only"))));
    } else if (mode === "no_console") {
      foot.replaceChildren(h("div", { class: "term-info" }, h("span", {}, reasonText(c.con))));
    } else if (mode === "locked") {
      // Печать под кодом — объяснение и кнопка у самого места ввода.
      const button = h("button", { type: "button", class: "small primary", "data-act": "code", onclick: (e) => unlockTyping(e.currentTarget) }, t("drawer.enter_code"));
      foot.replaceChildren(h("div", { class: "term-lock-row" }, icon("lock", 15),
        h("span", {}, h("b", {}, t("drawer.locked_title")), " ", t("drawer.locked_text")), button));
    } else if (mode === "say") {
      const input = h("input", { type: "text", class: "term-say-input", autocomplete: "off", spellcheck: "false", "aria-label": t("drawer.say_label"), placeholder: t("drawer.say_placeholder") });
      const send = h("button", { type: "submit", class: "small primary" }, t("drawer.say_send"));
      foot.replaceChildren(h("form", { class: "term-say", onsubmit: async (e) => {
        e.preventDefault();
        if (await say(input.value, send)) input.value = "";
        input.focus();
      } }, input, send, h("span", { class: "hint" }, t("drawer.say_hint"))));
    } else foot.replaceChildren();
  }

  /** Показать то, что выбрано: ленту или экран консоли, строку ввода, высоту. */
  function paint() {
    if (!ready) return;
    const c = current();
    const v = shownView(c);
    // Ящик есть, когда есть агенты (или консоль входа): новичку без агентов он не нужен. Только
    // на обзоре и странице агента; в окне до 720 px — только во вкладке «Работа» карточки. Консоль
    // входа — везде.
    const hasAgents = Boolean(typeof state === "object" && state?.agents?.length);
    dock.hidden = !c.special && (!hasAgents || !dockRoute() || (!host && phone()));
    syncFeed(c);
    paintBar();
    paintFoot(c, v);
    applyLayout();
    const showConsole = isOpen() && !dock.hidden && v === "console" && (!host || hostShown);
    const showFeed = isOpen() && !dock.hidden && v === "activity" && Boolean(c.info);
    feedBox.hidden = !showFeed;
    body.hidden = !showConsole;
    if (showConsole) {
      const id = currentConsoleId();
      // Скрытое окно поток не открывает: последний кадр остаётся, свежий — когда окно вернётся.
      if (streamFor !== id && window.LiverPolls.visible()) { openStream(id, { keepInput: id === resumeFor }); resumeFor = ""; }
      if (term?.element) term.element.hidden = false;
      sendSize();
    } else if (streamFor) closeStream();
  }

  async function unlockTyping(button) {
    button.disabled = true;
    try {
      const code = await askCode(t("terminal.code_prompt"));
      if (!code) return;
      await api("POST", "/api/elevate", { code: code.trim() });
      typing = true;
      paint();
      if (shownView(current()) === "console") term?.focus();
      else foot.querySelector("input")?.focus();
    } catch (error) { toast(error.message, true); }
    finally { button.disabled = false; }
  }

  /** Новый список консолей; asked — консоль, о которой спросили: её в нём нет — вход кончился. */
  function applyList(next, asked = "") {
    list = next;
    if (wanted && list.terminals.some((item) => item.id === wanted)) { special = wanted; wanted = ""; setOpen(true); }
    else if (wanted === asked) wanted = "";
    typing = Boolean(list.typing);
    if (!list.terminals.length) lastSize = "";
    paint();
  }

  /** Единственный вход выбора: агент (и чат) из app.js. Ящик от выбора не разворачивается. */
  function show(agentId, { chat = "" } = {}) {
    const agent = String(agentId ?? "");
    if (agent && agent !== sel.agent) { special = ""; routerShown = false; }
    sel = { agent, chat: agent ? String(chat ?? "") : "" };
    paint();
  }
  /** Развернуть ящик на виде view (activity | console): «ход виден внизу ↓» и «Журнал» строки. */
  function expand(value = "activity") {
    if (value === "console" || value === "activity") { view = value; localStorage.setItem(VIEW_KEY, view); }
    if (value === "activity") routerShown = false;
    // Обзор в окне до 720 px: развернуть — значит открыть вкладку «Работа» карточки; полосы нет.
    if (phoneOverview() && window.LiverCard?.showWork()) { paint(); return; }
    setOpen(true);
  }
  /**
   * Окно до 720 px: перенести ящик во вкладку «Работа» карточки агента (target — её панель) или
   * вернуть на место (null). Решает карточка (card.js); выбор агента ящик по-прежнему не держит.
   */
  function embed(target, { shown = true } = {}) {
    const next = target instanceof Element ? target : null;
    const nextShown = Boolean(next) && shown;
    if (next === host && nextShown === hostShown) return;
    hostShown = nextShown;
    if (next === host) { paint(); return; }
    host = next;
    if (host) host.append(dock); else spot.after(dock);
    barSig = "";
    footSig = "";
    paint();
    applyLayout();
  }
  /** Развёрнут ли, высота и вид — для возврата на обзор со страницы агента (app.js). */
  function snapshot() { return { open, size, view }; }
  function restore(saved = {}) {
    if (typeof saved.open === "boolean") { open = saved.open; localStorage.setItem(OPEN_KEY, open ? "1" : "0"); }
    if (saved.size) { size = String(saved.size); localStorage.setItem(SIZE_KEY, size); }
    if (saved.view === "console" || saved.view === "activity") { view = saved.view; localStorage.setItem(VIEW_KEY, view); }
    paint();
    if (view === "console") sendSize();
  }
  window.LiverDock = { show, expand, embed, activity, snapshot, restore };

  applyLayout();
  // Страница просит показать консоль без агента (вход в Claude на Linux и macOS): ящик
  // разворачивается на неё со своим заголовком. Список не пришёл — покажет живое состояние.
  window.addEventListener("liver:open-terminal", (event) => {
    const asked = wanted = event.detail;
    newest("/api/terminals").then((next) => applyList(next, asked), () => {});
  });

  i18nReady.then(() => {
    ready = true;
    paint();
    // Список консолей — часть живого состояния (live.js): приходит, когда изменился.
    liveState.part("terminals", { path: "/api/terminals", when: () => !stopped, onData: (next) => applyList(next) });
    liveState.wake();
  });
})();
