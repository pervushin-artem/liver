// Чистые вычисления окна агента — без DOM и без сети: консоль в окне (режимы, ширина знаков,
// размер, очередь вывода), разговоры чатов, выбор агента и ящик «Работа агента», карточка
// агента, бодрствует ли агент. Дополняет globalThis.AgentDash из dash.js и грузится после него;
// тесты берут оба файла так же, через vm.
"use strict";

(function (root) {
  const dash = root.AgentDash;
  // Таблица возможностей движков — та, что страница поставила в dash.js (setEngines).
  const caps = (engine) => dash.engineCaps(engine);

  // Консоль агента в окне — только экран и клавиши человека. Отчёты, которые терминал шлёт
  // сам (фокус окна, мышь), агенту не нужны: консолью владеет держатель, окон может быть
  // несколько. И они не ввод человека: на них панель спрашивала код 2FA, хотя никто не печатал.
  // Режимы, включающие такие отчёты, окно не включает: мышь (9, 1000–1003, кодировки
  // 1005/1006/1015/1016) и фокус (1004).
  const VIEWER_BLOCKED_MODES = new Set([9, 1000, 1001, 1002, 1003, 1004, 1005, 1006, 1015, 1016]);
  function viewerModes(params) {
    const codes = Array.from(params ?? [], (p) => (Array.isArray(p) ? p[0] : p)).map(Number);
    return { blocked: codes.filter((c) => VIEWER_BLOCKED_MODES.has(c)), allowed: codes.filter((c) => !VIEWER_BLOCKED_MODES.has(c)) };
  }
  /** Ввод без отчётов фокуса и мыши: то, что осталось, — клавиши и вставка. */
  function stripTerminalReports(data) {
    return String(data ?? "").replace(/\x1b\[(?:I|O|<\d+;\d+;\d+[Mm])/g, "").replace(/\x1b\[M[\s\S]{3}/g, "");
  }

  // --- ширина знаков консоли агента (terminals.js) -------------------------------
  // Держатель консоли Windows присылает со снимком таблицу ширин знаков ConPTY
  // {version, wide} (console-core/console-width.mjs — там же почему). Окно считает по ней:
  // ширина 2 — в диапазонах wide, иначе 1, знаки не склеиваются. Правило то же, что у
  // держателя: равенство по всему Юникоду держит tests/test-console-host.mjs.
  /** Набор ширин для term.unicode.register; null — таблицы нет (консоль tmux, держатель прежней версии). */
  function consoleUnicode(table) {
    const wide = table?.wide;
    if (!Array.isArray(wide) || typeof table.version !== "string" || !/^liver-conpty-[0-9a-f]+$/.test(table.version)) return null;
    // Испорченная таблица не должна ронять разбор вывода на каждом знаке: пары целых по возрастанию.
    if (wide.length > 4096) return null;
    let last = -1;
    for (const range of wide) {
      if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isInteger) || range[0] <= last || range[1] < range[0] || range[1] > 0x10ffff) return null;
      last = range[1];
    }
    const width = (cp) => {
      if (cp < 32) return 0;
      let lo = 0, hi = wide.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (cp < wide[mid][0]) hi = mid - 1;
        else if (cp > wide[mid][1]) lo = mid + 1;
        else return 2;
      }
      return 1;
    };
    return { version: table.version, wcwidth: width, charProperties: (cp) => width(cp) << 1 };
  }

  // --- размер консоли агента в окне (terminals.js) --------------------------------
  // Высота консоли — не меньше CONSOLE_MIN_ROWS строк (то же число — console-core/holder-protocol.mjs):
  // в низкой консоли перерисовки Claude Code оставляют копии в прокрутке. Низкий ящик
  // показывает нижнюю часть экрана — там, где курсор и поле ввода, — остальное прокруткой.
  const CONSOLE_MIN_ROWS = 40;
  /**
   * Какой размер просить у консоли сейчас: null — не просить. Не просим, пока консоль не на
   * виду (ящик свёрнут, вкладка «Что происходит», страница скрыта), пока тянут ручку высоты
   * (размер — когда отпустят), без замера и если такой размер уже просили.
   */
  function consoleSizeRequest({ proposed, last = "", visible = true, pageHidden = false, dragging = false } = {}) {
    if (!visible || pageHidden || dragging) return null;
    const cols = Math.trunc(Number(proposed?.cols)), rows = Math.trunc(Number(proposed?.rows));
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 20 || rows < 1) return null;
    const size = { cols: Math.min(500, cols), rows: Math.min(200, Math.max(CONSOLE_MIN_ROWS, rows)) };
    return `${size.cols}x${size.rows}` === last ? null : size;
  }
  /**
   * Прокрутка ящика, в котором экран консоли выше видимой части: строка курсора — у нижнего
   * края (под ней у Claude Code ничего нет), не выше начала экрана и не ниже его конца.
   */
  function consoleScrollTop({ cursorRow, rows, rowHeight, viewHeight }) {
    const max = Math.max(0, rows * rowHeight - viewHeight);
    const top = (Math.min(rows - 1, Math.max(0, cursorRow)) + 1) * rowHeight - viewHeight;
    return Math.round(Math.min(max, Math.max(0, top)));
  }

  // --- очередь вывода консоли в окне (terminals.js) ------------------------------
  // term.write у xterm.js не пишет сразу, а копит вывод (и кадры tmux) в своей очереди и
  // разбирает его кусками по таймеру. Скрытая вкладка разбирает раз в секунду, и под быстрым
  // выводом очередь росла бы без предела, а выше 50 МБ xterm.js отказывает в записи («write
  // data discarded») — экран рвётся. Сверх снимка в очереди — не больше CONSOLE_BACKLOG_LIMIT
  // знаков (то же число, что STREAM_BACKLOG_LIMIT у держателя и сервера,
  // console-core/bounded.mjs): дальше окно перестаёт писать и, когда очередь разойдётся,
  // открывает поток заново — свежий снимок возвращает экран целиком. Окно, которое успевает,
  // столько не копит никогда.
  const CONSOLE_BACKLOG_LIMIT = 4 * 1024 * 1024;
  /**
   * Счёт неразобранного: snapshot(n) или add(n) перед term.write, done(n) — из его колбэка.
   * Снимок держателя бывает почти с предел (прокрутка), он законно лежит в очереди целиком —
   * как у сервера, предел считается сверх него. false — окно отстало: этот и следующий вывод
   * не писать, нужен свежий снимок.
   */
  function consoleBacklog(limit = CONSOLE_BACKLOG_LIMIT) {
    let pending = 0, allowance = 0, over = false;
    const refuse = () => { over = true; return false; };
    return {
      snapshot(chars) {
        if (over || pending > limit) return refuse();   // кадры tmux — пока прежние не разобраны, не новый
        pending += chars;
        allowance = chars;
        return true;
      },
      add(chars) {
        if (over || pending + chars > limit + allowance) return refuse();
        pending += chars;
        return true;
      },
      done(chars) { pending = Math.max(0, pending - chars); },
      get pending() { return pending; },
      get over() { return over; },
    };
  }

  // --- разговоры чатов (chatview.js) ---------------------------------------------
  /**
   * Какой чат показать: прежний выбор, пока такой чат есть; иначе личка владельца; иначе
   * чат с самой свежей активностью; чатов нет — пусто.
   */
  function chatDefault(chats, current) {
    const list = Array.from(chats ?? []);
    if (current && list.some((c) => c.key === current)) return current;
    const owner = list.find((c) => c.owner);
    if (owner) return owner.key;
    const recent = list.filter((c) => c.lastActivity).sort((a, b) => String(b.lastActivity).localeCompare(String(a.lastActivity)))[0];
    return (recent ?? list[0])?.key ?? "";
  }
  /** Запись разговора (console-core/chat-transcript.mjs) → класс строки и ключ подписи. */
  const CHAT_ENTRY_VIEWS = {
    "user:text": ["in", "chatview.who.in"], "user:image": ["in", "chatview.who.in"],
    "user:result": ["result", "chatview.who.result"], "assistant:text": ["agent", "chatview.who.agent"],
    "assistant:reply": ["reply", "chatview.who.reply"], "assistant:tool": ["tool", "chatview.who.tool"],
    "assistant:thinking": ["thinking", "chatview.who.thinking"], "assistant:error": ["err", "chatview.who.error"],
    "system:system": ["system", "chatview.who.system"],
  };
  function chatEntryView(entry) {
    const hit = CHAT_ENTRY_VIEWS[`${entry?.role}:${entry?.kind}`] ?? ["system", "chatview.who.system"];
    const cls = entry?.kind === "result" && entry.error ? "err" : hit[0];
    return { cls, key: hit[1] };
  }

  // --- выбор агента и ящик «Работа агента» (app.js, terminals.js, activity.js) -------
  // Выбранный агент — один на окно: его держит app.js, адрес обзора его помнит
  // (#/?agent=<id>&chat=<ключ чата>), ящик внизу только читает (terminals.js, show()).
  const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
  const CHAT_KEY = /^[A-Za-z0-9_-]{1,80}$/;
  const decode = (s) => { try { return decodeURIComponent(String(s).replace(/\+/g, " ")); } catch { return ""; } };
  /** Выбор из адреса: на обзоре — ?agent=&chat=, на странице агента — сам агент, на прочих — ничего. */
  function selectionFromHash(hash) {
    const [rawPath, query = ""] = String(hash ?? "").replace(/^#/, "").split("?");
    const path = rawPath || "/";
    if (path.startsWith("/agent/")) {
      const agent = decode(path.slice(7));
      return { agent: AGENT_ID.test(agent) ? agent : "", chat: "", page: true };
    }
    if (path !== "/") return { agent: "", chat: "" };
    const params = new Map(query.split("&").filter(Boolean).map((pair) => {
      const i = pair.indexOf("=");
      return i < 0 ? [decode(pair), ""] : [decode(pair.slice(0, i)), decode(pair.slice(i + 1))];
    }));
    const agent = AGENT_ID.test(params.get("agent") ?? "") ? params.get("agent") : "";
    const chat = agent && CHAT_KEY.test(params.get("chat") ?? "") ? params.get("chat") : "";
    return { agent, chat };
  }
  /** Адрес обзора с выбором: #/?agent=<id>[&chat=<ключ>]; без выбора — #/. */
  function selectionHash({ agent = "", chat = "" } = {}) {
    if (!AGENT_ID.test(agent)) return "#/";
    return `#/?agent=${encodeURIComponent(agent)}${CHAT_KEY.test(chat) ? `&chat=${encodeURIComponent(chat)}` : ""}`;
  }

  /**
   * Консоль выбранного агента в ящике — по списку /api/terminals (agentId, perChat) — и
   * почему её нет. agent: { id, perChat, alive }. Ответ: { id, reason, readOnly, router }:
   * reason "" — консоль есть; per_chat — у «сессии на чат» печатать некуда (router — экран
   * роутера, если он здесь); asleep — агент не запущен; outside_wt — открыт в Windows
   * Terminal (только Windows); elsewhere — запущен не здесь; unsupported — консолей тут нет.
   */
  function drawerConsole(list, agent) {
    const item = Array.from(list?.terminals ?? []).find((x) => x.agentId === agent?.id && x.kind !== "login" && x.kind !== "chats") ?? null;
    if (agent?.perChat || item?.perChat) return { id: "", reason: "per_chat", readOnly: true, router: item?.id ?? "" };
    // Codex на Linux и macOS — журнал моста в tmux: только смотреть.
    if (item) return { id: item.id, reason: "", readOnly: caps(item.kind)?.harness === "codex" && Boolean(list?.platform) && list.platform !== "win32", router: "" };
    if (!list?.supported) return { id: "", reason: "unsupported", readOnly: true, router: "" };
    if (!agent?.alive) return { id: "", reason: "asleep", readOnly: true, router: "" };
    if (list.platform === "win32" && list.mode !== "liver") return { id: "", reason: "outside_wt", readOnly: true, router: "" };
    return { id: "", reason: "elsewhere", readOnly: true, router: "" };
  }

  /** Виды записей ленты (GET /api/agents/<id>/activity); подписи — activity.kind.<вид>. */
  const ACTIVITY_KINDS = ["turn", "step", "in", "out", "error", "limit", "system"];
  /**
   * Записи ленты → строки: шаг (и всё, кроме самого хода) — под своим ходом, если ход уже
   * показан; сбой и лимит — заметно. seen — ходы, показанные прежними опросами.
   */
  function activityRows(entries, seen = new Set()) {
    return Array.from(entries ?? []).map((entry) => {
      const kind = ACTIVITY_KINDS.includes(entry?.kind) ? entry.kind : "system";
      const turn = entry?.turn === undefined || entry?.turn === null || entry?.turn === "" ? null : String(entry.turn);
      if (kind === "turn" && turn !== null) seen.add(turn);
      return {
        id: entry?.id ?? null, time: entry?.time ?? "", kind, text: String(entry?.text ?? ""), detail: String(entry?.detail ?? ""), chat: entry?.chat ? String(entry.chat) : "",
        nested: kind !== "turn" && turn !== null && seen.has(turn), alert: kind === "error" || kind === "limit", label: `activity.kind.${kind}`,
      };
    });
  }
  /** Что из работы нужно владельцу: последний сбой или лимит последнего хода (новый ход его снимает). */
  function activityAlert(entries) {
    const list = Array.from(entries ?? []);
    let start = 0;
    for (let i = list.length - 1; i >= 0; i--) if (list[i]?.kind === "turn") { start = i; break; }
    for (let i = list.length - 1; i >= start; i--) if (list[i]?.kind === "error" || list[i]?.kind === "limit") return list[i];
    return null;
  }
  /**
   * Свёрнутая строка ящика: что сказать одной строкой. selected — выбран ли агент; alert —
   * activityAlert; now — «сейчас» ленты; attention — агенты, что ждут владельца [{ id, name, hint }].
   */
  function drawerSummary({ selected = false, alert = null, now = null, attention = [] } = {}) {
    if (selected && alert) return { tone: "alert", time: alert.time ?? "", text: String(alert.text ?? ""), action: "details" };
    if (selected && now?.text) return { tone: "now", text: String(now.text), since: now.since ?? "" };
    if (selected) return { tone: "quiet" };
    const list = Array.from(attention ?? []);
    if (list.length) return { tone: "attention", count: list.length, first: list[0], action: "show" };
    return { tone: "pick" };
  }

  // --- карточка агента справа (card.js) ------------------------------------------
  /**
   * Вкладки карточки агента по порядку. «Переписка» у «сессии на чат» — разговоры чатов
   * (chatview.js, view: "chats"), у остальных — сообщения из ленты агента (view: "messages").
   * «История» — что с агентом случалось (console-core/agent-history.mjs), у всех движков.
   * В окне до 720 px (phone: раскладка sheet) последняя вкладка — «Работа»: ящик «Работа агента»
   * переезжает в неё вместо отдельной полосы внизу (terminals.js, LiverDock.embed).
   */
  function cardTabs(agent, { phone = false } = {}) {
    const perChat = Boolean(caps(agent?.engine)?.perChat) && agent.chatRouting?.mode === "per-chat";
    const tabs = [{ id: "overview" }, { id: "chat", view: perChat ? "chats" : "messages" }, { id: "timers" }, { id: "history" }];
    return phone ? [...tabs, { id: "work" }] : tabs;
  }
  /**
   * Действия над одним чатом «сессии на чат» по его состоянию — одни на странице агента,
   * в строке чата таблицы и в «Переписке» карточки (app-overview.js chatButtons). id — действие пульта
   * (console-core/panel-actions.json), значение — ключ чата; confirm — ключ вопроса перед ним.
   */
  function chatActions(chat) {
    const s = chat?.state;
    return [
      s === "loop-paused" ? { id: "chat-resume-loop", primary: true } : null,
      s === "isolation-blocked" ? { id: "chat-restart", primary: true } : null,
      ["working", "idle", "permission-wait"].includes(s) ? { id: "chat-stop", ghost: true } : null,
      s !== "isolation-blocked" ? { id: "chat-restart", ghost: true } : null,
      { id: "chat-reset-context", ghost: true, danger: true, confirm: "chat.reset_confirm" },
    ].filter(Boolean);
  }
  /** Esc на обзоре: первый закрывает карточку (выбор и ящик остаются), второй снимает выбор. */
  function escapeStep({ cardOpen = false, selected = false } = {}) {
    if (cardOpen) return "close-card";
    return selected ? "clear" : "";
  }
  /**
   * Раскладка карточки по ширине окна и колонки таблицы, которые прячутся, пока она открыта
   * (style.css, body.sp-open — те же границы): beside — карточка рядом с таблицей без
   * «Движка» и «Таймеров»; narrow — у таблицы «агент · состояние»; overlay — карточка поверх
   * списка; sheet — окно до 720 px, лист во весь экран. «Шире» (wide) — только рядом с таблицей:
   * у таблицы остаются одни имена.
   */
  const CARD_LAYOUTS = [
    { mode: "beside", min: 1440, hide: ["engine", "timers"] },
    { mode: "narrow", min: 901, hide: ["last_message", "engine", "timers", "actions"] },
    { mode: "overlay", min: 721, hide: [] },
    { mode: "sheet", min: 0, hide: [] },
  ];
  const CARD_WIDE_HIDE = ["status", "last_message", "engine", "timers", "actions"];
  function cardLayout(width, { wide = false } = {}) {
    const layout = CARD_LAYOUTS.find((l) => Number(width) >= l.min) ?? CARD_LAYOUTS[CARD_LAYOUTS.length - 1];
    const canWiden = layout.mode === "beside" || layout.mode === "narrow";
    const isWide = Boolean(wide) && canWiden;
    return { mode: layout.mode, canWiden, wide: isWide, hide: [...(isWide ? CARD_WIDE_HIDE : layout.hide)] };
  }

  /**
   * «Только не спящие»: агент, у которого сейчас есть живая сессия, — на него и нажимают,
   * чтобы смотреть работу и консоль. Не спят все, кроме спящих, остановленных, выключенных
   * и тех, кто не поднялся (упал, нет токена, доступ или изоляция не пустили).
   */
  const ASLEEP_STATES = new Set(["sleeping", "sleep-probe-failed", "reserve", "closed", "disabled", "need-token", "crashed", "crash-loop", "access-blocked", "isolation-blocked"]);
  /**
   * entry — запись супервизора ({ state, chats }) или просто код состояния. У агента
   * «сессия на чат», пока он сам не уснул, жив лёгкий роутер, и его состояние «простаивает»,
   * даже когда все чаты спят: такой агент не спит, только если проснулся хоть один его чат.
   */
  function isAwake(entry) {
    const state = typeof entry === "string" ? entry : entry?.state;
    if (!state || ASLEEP_STATES.has(state)) return false;
    const chats = typeof entry === "object" ? entry?.chats : null;
    if (Array.isArray(chats)) return chats.some((chat) => isChatAwake(chat));
    return true;
  }
  function isChatAwake(chat) { return Boolean(chat?.state) && !ASLEEP_STATES.has(chat.state); }
  /** С какого времени в состоянии: exact «с 17:48», approx «с ~17:48», unknown «с ?» (не узнать — не время запуска панели), "" — записи нет. */
  const sinceView = (e) => (!e?.state ? { kind: "", time: null } : !e.since || !Number.isFinite(Date.parse(e.since)) ? { kind: "unknown", time: null }
    : { kind: e.sinceApprox ? "approx" : "exact", time: String(e.since) });

  Object.assign(dash, { isAwake, isChatAwake, sinceView, cardTabs, chatActions, escapeStep, cardLayout, CARD_LAYOUTS, ASLEEP_STATES, selectionFromHash, selectionHash, drawerConsole, activityRows, activityAlert, drawerSummary, ACTIVITY_KINDS,
    chatDefault, chatEntryView, viewerModes, stripTerminalReports, consoleUnicode, CONSOLE_MIN_ROWS, CONSOLE_BACKLOG_LIMIT, consoleBacklog, consoleSizeRequest, consoleScrollTop });
})(globalThis);
