// Чистые вычисления обзора и расписания — без DOM и без сети. Страница берёт их
// из globalThis.AgentDash, тесты (tests/test-web-dash.mjs) — тем же файлом через vm:
// одна копия логики, а не страница и её пересказ в тесте.
"use strict";

(function (root) {
  // Переводчик страницы (app.js ставит его после загрузки словаря); без него — ключи.
  let tr = (key) => key;
  function setTranslator(fn) { tr = typeof fn === "function" ? fn : (key) => key; }
  const weekday = (d) => {
    try { return new Intl.DateTimeFormat(tr.lang || "en", { weekday: "short" }).format(d).replace(/\.$/, ""); }
    catch { return String(d.getDay()); }
  };
  const pad2 = (n) => String(n).padStart(2, "0");
  const hm = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameDay = (a, b) => a.toDateString() === b.toDateString();

  /** Состояния, при которых нужен человек: у них в каталоге задано fix. */
  function attentionStates(states) {
    return new Map((states ?? []).filter((s) => s.fix).map((s) => [s.code, s]));
  }

  /** Что не так у агента реестра помимо состояния: токен, доступ, вход и изоляция Codex. */
  function registryWarnings(agent) {
    const warnings = [];
    if (!agent) return warnings;
    if (!agent.tokenSet) warnings.push(tr("dash.warn.no_token"));
    if (agent.access && !agent.access.ok) warnings.push(tr("dash.warn.access_unreadable"));
    // Зовём только по рискам: пояснения к осознанным режимам (группа по белому списку и т. п.) живут на странице агента.
    else if (agent.access?.risks?.length) warnings.push(tr("dash.warn.access_risks", { count: agent.access.risks.length }));
    const guard = agent.access?.guard;
    if (["drift", "unapproved", "tampered"].includes(guard?.state) || guard?.pending) warnings.push(tr("dash.warn.access_bypassed"));
    if (agent.engine === "codex" && agent.bridge?.authFailure) warnings.push(tr("dash.warn.codex_login"));
    if (agent.engine === "codex" && agent.bridge?.isolation && !agent.bridge.isolation.ok) warnings.push(tr("dash.warn.isolation_failed"));
    return warnings;
  }

  /**
   * Полоса «Требуют внимания»: агент попадает в неё, если его состояние требует
   * человека (fix в каталоге) или у агента реестра есть предупреждение. Порядок —
   * порядок строк обзора (rows), один агент — одна строка.
   * rows: [{ key, name, project, projectName, entry, registry }]
   */
  function attentionItems(rows, states, { supervisorRunning = true } = {}) {
    const byCode = attentionStates(states);
    const items = [];
    for (const row of rows) {
      // Пока супервизор молчит, снимок устарел: «состояние» в нём — прошлое, звать по нему нельзя.
      const state = supervisorRunning && row.entry ? byCode.get(row.entry.state) : null;
      const warnings = row.registry ? registryWarnings(row.registry) : [];
      if (!state && warnings.length === 0) continue;
      let fix;
      if (state?.fix?.action) {
        const claudeOnly = state.fix.action === "wake" && !String(row.key).startsWith("claude:");
        fix = claudeOnly ? { page: "agent", label: tr("dash.open") } : { action: state.fix.action };
      } else if (state?.fix?.page) fix = { page: state.fix.page, label: state.fix.label };
      // Проверка защиты агента Codex не прошла при старте: чинится новым запуском, а не
      // разбором настроек — кнопка сразу запускает его снова (владелец, 04.12.2026).
      else if (row.registry?.engine === "codex" && row.registry.bridge?.isolation && !row.registry.bridge.isolation.ok) fix = { action: row.entry?.pid ? "restart" : "start" };
      else fix = { page: "agent", label: tr("dash.open") };
      items.push({
        key: row.key, name: row.name, project: row.projectName ?? "", tag: state ? row.entry.label || state.label : "",
        // Лимит подписки — своей строкой с ответом «когда» (сервер, console-core/usage-limit.mjs).
        hint: state ? row.entry.limit?.message || state.hint : warnings.join("; "), warnings, fix,
      });
    }
    return items;
  }

  /** Короткая метка срока: сегодня — «15:00», в ближайшую неделю — «пн 10:00», дальше — «12.11». */
  function shortWhen(iso, now = new Date()) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    if (sameDay(d, now)) return hm(d);
    const days = (d.getTime() - now.getTime()) / 86_400_000;
    if (days > -1 && days < 6) return `${weekday(d)} ${hm(d)}`;
    return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}`;
  }

  /**
   * Таймеры агента для колонки обзора: сначала действующие по ближайшему сроку, потом на паузе.
   * Закончившиеся (until) не показываются: срока у них больше нет.
   */
  function timerChips(timers, agentId, now = new Date()) {
    const own = (timers ?? []).filter((t) => t.agent === agentId && t.status !== "finished");
    const order = (t) => (t.enabled ? 0 : 1);
    own.sort((a, b) => order(a) - order(b) || String(a.nextFireAt).localeCompare(String(b.nextFireAt)));
    return own.map((t) => ({
      id: t.id, title: t.title, when: shortWhen(t.nextFireAt, now), paused: !t.enabled, failed: t.status === "failed",
      scheduleText: t.scheduleText ?? "",
    }));
  }

  /**
   * Расписание дня по часам. Возвращает блоки часов по порядку; в блоке — запуски,
   * у каждого past (уже было) и флаг nowBefore у первого предстоящего запуска,
   * перед которым рисуется линия «сейчас». Если всё уже было — nowAfter у последнего блока.
   */
  function scheduleByHour(runs, now = new Date()) {
    const t = now.getTime();
    const hours = [];
    let placed = false;
    for (const run of runs ?? []) {
      const at = new Date(run.at);
      const past = !["upcoming", "paused"].includes(run.status);
      const item = { ...run, time: hm(at), past, nowBefore: false };
      if (!placed && !past && at.getTime() >= t) { item.nowBefore = true; placed = true; }
      const hour = at.getHours();
      let block = hours[hours.length - 1];
      if (!block || block.hour !== hour) { block = { hour, label: `${pad2(hour)}:00`, runs: [] }; hours.push(block); }
      block.runs.push(item);
    }
    // Просроченный предстоящий запуск (обход ещё не прошёл) стоит раньше «сейчас»: линия — после него.
    if (!placed && hours.length) hours[hours.length - 1].nowAfter = true;
    return hours;
  }

  /** Итог дня одной строкой: сколько было, сколько сорвалось, сколько впереди. */
  function scheduleSummary(runs) {
    const s = { total: 0, done: 0, failed: 0, skipped: 0, upcoming: 0, paused: 0 };
    for (const run of runs ?? []) {
      s.total += 1;
      if (run.status === "upcoming") s.upcoming += 1;
      else if (run.status === "paused") s.paused += 1;
      else if (run.status === "failed") s.failed += 1;
      else if (run.status === "skipped") s.skipped += 1;
      else s.done += 1;
    }
    return s;
  }

  /** Подписи итогов прошедшего запуска — из статусов истории таймеров (console-core/timers.mjs). */
  const RUN_NOTES = {};
  for (const status of ["delivered", "queued", "skipped", "failed", "upcoming", "paused"]) {
    Object.defineProperty(RUN_NOTES, status, { enumerable: true, get: () => (["delivered", "upcoming"].includes(status) ? "" : tr(`dash.run.${status}`)) });
  }

  /**
   * «Первые шаги» нового владельца — в том порядке, в котором без предыдущего шага
   * следующий не сделать: защита доступа нужна раньше агента, потому что вписать
   * себя в доступ без неё нельзя. next — первый несделанный шаг; все сделаны —
   * блок на обзоре не показывается.
   */
  function onboardingSteps(state, fleet) {
    const agents = state?.agents ?? [];
    const steps = [
      { id: "supervisor", done: Boolean(fleet?.supervisor?.running) },
      { id: "guard", done: Boolean(state?.guard?.enrolled) },
      { id: "project", done: (state?.projects ?? []).length > 0 },
      { id: "agent", done: agents.some((a) => a.tokenSet) },
      { id: "access", done: agents.some((a) => (a.access?.allowFrom ?? []).length > 0) },
    ];
    const next = steps.find((s) => !s.done)?.id ?? null;
    // Блок нужен, пока никому не открыт ни один агент. У владельца, который уже
    // пользуется панелью, остановленный надзор — обычное предупреждение, а не «первый шаг».
    const show = !steps[steps.length - 1].done;
    return { steps, next, done: next === null, show };
  }

  // --- Мастер «Новый агент» -----------------------------------------------------
  //
  // Раньше новый агент заводился одной длинной формой с «Дополнительно», и владелец
  // признался, что всегда просил создать агента другого агента (23.11.2026). Мастер
  // спрашивает по одному вопросу за экран. Здесь — только порядок шагов и проверка
  // ответов (без DOM), чтобы их можно было проверить исполнением.

  const BOT_TOKEN_RE = /^\d{5,12}:[A-Za-z0-9_-]{30,}$/;
  const WIZARD_STEPS = ["engine", "name", "project", "bot", "access", "model", "review"];

  /** Что мешает уйти с шага дальше; пустая строка — можно. */
  function wizardProblem(step, draft, ctx = {}) {
    const d = draft ?? {};
    switch (step) {
      case "engine":
        if (d.engine !== "claude" && d.engine !== "codex") return tr("wizard.problem.engine");
        if (ctx.accounts && ctx.accounts[d.engine] && ctx.accounts[d.engine].connected === false) {
          return tr(d.engine === "codex" ? "wizard.problem.connect_codex" : "wizard.problem.connect_claude");
        }
        return "";
      case "name":
        return String(d.purpose ?? "").trim() ? "" : tr("wizard.problem.name");
      case "project":
        if (d.newProject) return String(d.newProjectName ?? "").trim() ? "" : tr("wizard.problem.new_project");
        return (ctx.projects ?? []).some((p) => p.id === d.project) ? "" : tr("wizard.problem.project");
      case "bot":
        if (!BOT_TOKEN_RE.test(String(d.token ?? "").trim())) return tr("wizard.problem.token_shape");
        if (d.tokenCheck && d.tokenCheck.ok === false) return d.tokenCheck.error || tr("wizard.problem.token_unknown");
        return "";
      case "access": {
        const users = wizardUsers(d.users);
        if (users.some((u) => !/^\d{3,15}$/.test(u))) return tr("wizard.problem.user_digits");
        if (d.engine === "codex" && users.length === 0) return tr("wizard.problem.codex_needs_user");
        return "";
      }
      case "model":
        return String(d.model ?? "").trim() ? "" : tr("wizard.problem.model");
      default:
        return "";
    }
  }

  function wizardUsers(text) {
    return String(text ?? "").split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  }

  /** Первый шаг, на котором что-то не так (для кнопки «Создать» на последнем экране). */
  function wizardFirstProblem(draft, ctx) {
    for (const step of WIZARD_STEPS) {
      const problem = wizardProblem(step, draft, ctx);
      if (problem) return { step, problem };
    }
    return null;
  }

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

  root.AgentDash = { setTranslator, chatDefault, chatEntryView, viewerModes, stripTerminalReports, WIZARD_STEPS, wizardProblem, wizardFirstProblem, wizardUsers, onboardingSteps, attentionStates, registryWarnings, attentionItems, shortWhen, timerChips, scheduleByHour, scheduleSummary, RUN_NOTES };
})(globalThis);
