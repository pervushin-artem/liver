// Чистые вычисления обзора и расписания — без DOM и без сети. Страница берёт их
// из globalThis.AgentDash, тесты (tests/test-web-dash.mjs) — тем же файлом через vm:
// одна копия логики, а не страница и её пересказ в тесте.
"use strict";

(function (root) {
  // Переводчик страницы (app-i18n.js ставит его после загрузки словаря); без него — ключи.
  let tr = (key) => key;
  function setTranslator(fn) { tr = typeof fn === "function" ? fn : (key) => key; }
  // Таблица возможностей движков (console-core/engines.json): её отдаёт сервер в /api/state
  // (engineCaps), страница ставит её сюда. Решения — по полям, а не по имени движка;
  // неизвестный движок ничего не умеет.
  let engines = {};
  function setEngines(table) { engines = table && typeof table === "object" ? table : {}; }
  const caps = (engine) => (typeof engine === "string" && Object.prototype.hasOwnProperty.call(engines, engine) ? engines[engine] : null);
  const weekday = (d) => {
    try { return new Intl.DateTimeFormat(tr.lang || "en", { weekday: "short" }).format(d).replace(/\.$/, ""); }
    catch { return String(d.getDay()); }
  };
  const pad2 = (n) => String(n).padStart(2, "0");
  const hm = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameDay = (a, b) => a.toDateString() === b.toDateString();

  /** Состояния, при которых нужен человек: у них в каталоге задано fix. */
  function attentionStates(states) { return new Map((states ?? []).filter((s) => s.fix).map((s) => [s.code, s])); }

  /** Что не так у агента реестра помимо состояния: токен, доступ, вход и изоляция Codex. */
  function registryWarnings(agent) {
    const warnings = [];
    if (!agent) return warnings;
    // Каталог агента не определить (негодный проект в реестре): причина сервера — одна, она и
    // объясняет остальное (бот, доступ не прочитать).
    if (agent.problem) return [agent.problem];
    if (!agent.tokenSet) warnings.push(tr("dash.warn.no_token"));
    if (agent.access && !agent.access.ok) warnings.push(tr("dash.warn.access_unreadable"));
    // Зовём только по рискам: пояснения к осознанным режимам (группа по белому списку и т. п.) живут на странице агента.
    else if (agent.access?.risks?.length) warnings.push(tr("dash.warn.access_risks", { count: agent.access.risks.length }));
    const guard = agent.access?.guard;
    if (["drift", "unapproved", "tampered"].includes(guard?.state) || guard?.pending) warnings.push(tr("dash.warn.access_bypassed"));
    // Разлогин и проверку изоляции сообщает мост (state.json) — у движков, где их так узнают.
    const bridge = caps(agent.engine)?.authFailureKind === "bridge-state";
    if (bridge && agent.bridge?.authFailure) warnings.push(tr("dash.warn.codex_login"));
    if (bridge && agent.bridge?.isolation && !agent.bridge.isolation.ok) warnings.push(tr("dash.warn.isolation_failed"));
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
      else if (caps(row.registry?.engine)?.authFailureKind === "bridge-state" && row.registry.bridge?.isolation && !row.registry.bridge.isolation.ok) fix = { action: row.entry?.pid ? "restart" : "start" };
      else fix = { page: "agent", label: tr("dash.open") };
      // Нет токена — кнопка ведёт прямо к карточке бота на странице агента.
      if (fix.page && row.registry && !row.registry.tokenSet && !row.registry.problem) fix = { ...fix, focus: "agent-token", ...(state ? {} : { label: tr("dash.connect_bot") }) };
      items.push({
        key: row.key, name: row.name, project: row.projectName ?? "", tag: state ? row.entry.label || state.label : "",
        // Лимит подписки — своей строкой с ответом «когда» (сервер, console-core/usage-limit.mjs).
        hint: state ? row.entry.limit?.message || state.hint : warnings.join("; "), warnings, fix,
      });
    }
    return items;
  }

  /**
   * «Разбудить» на странице агента: ввести в живую консоль будильник («продолжай»). Только у
   * движка, который это умеет (engines.json wake), и только у живого агента, который стоит:
   * простаивает или оборван сбоем API. Работающему будильник не нужен (28.12.2026: кнопка
   * была и у работающего), спящего поднимает «Запустить».
   */
  const WAKE_STATES = new Set(["idle", "api-stall"]);
  function wakeOffered(entry, engineCaps) {
    return Boolean(entry && engineCaps?.wake === true && WAKE_STATES.has(entry.state));
  }

  /**
   * Карточка «Распознавание голоса» в «Настройках»: что сказать и какую кнопку показать. «Ставится —
   * скоро будет готово» — только пока установка идёт (с ходом), кнопка «Установить» — когда
   * не встало, убрано или не начиналось; рядом с идущей установкой кнопки нет.
   * Возвращает { text: [ключ, подстановки] | null, install: ключ | null, remove, progress, failed, done }.
   */
  function voiceCardView(v) {
    if (!v) return { text: null, install: null, remove: false, progress: false, failed: false, done: false };
    const job = v.job ?? null;
    const running = job?.running === true;
    const failed = job?.step === "failed";
    const base = { progress: running, failed, done: job?.step === "done" };
    if (v.state === "installed") return { ...base, text: ["voice.state.installed", { version: v.version ?? "?", model: v.model ?? "?" }], install: running ? null : "voice.reinstall", remove: !running };
    if (!v.available) return { ...base, text: ["voice.state.unavailable", { target: v.target }], install: null, remove: false };
    if (v.state === "broken") return { ...base, text: ["voice.state.broken"], install: running ? null : "voice.reinstall", remove: !running };
    if (running) return { ...base, text: ["voice.state.pending"], install: null, remove: false };
    if (v.removed) return { ...base, text: ["voice.state.removed"], install: "voice.install", remove: false };
    return { ...base, text: ["voice.state.missing"], install: "voice.install_first", remove: false };
  }

  /**
   * Чем распознаётся голос (ответ /api/voice, device — console-core/voice-gpu.mjs): строки
   * [ключ, подстановки] — что используется, почему процессор, как шло последнее голосовое; и кнопка CUDA.
   */
  function voiceDeviceLines(d) {
    if (!d) return { lines: [], cuda: null };
    const mb = (bytes) => String(Math.max(1, Math.round(Number(bytes || 0) / 1e6)));
    const reason = (code, error) => (code ? [`voice.reason.${code}`, { error: error || "—" }] : null);
    const lines = [];
    if (d.uses === "gpu") lines.push(d.backend === "metal" ? ["voice.device.gpu_apple", {}] : ["voice.device.gpu", { device: d.device || "—", backend: d.backend === "cuda" ? "CUDA" : "Vulkan" }]);
    else {
      lines.push(["voice.device.cpu", { threads: d.threads }]);
      if (d.reason) lines.push(reason(d.reason, d.error));
    }
    // Последнее голосовое шло не так, как идёт сейчас (видеокарта была занята или упала), — сказать.
    const last = d.last;
    if (last?.fellBack) lines.push(["voice.last.fell_back", {}]);
    else if (last && last.kind === "cpu" && d.uses === "gpu" && last.reason) {
      const [key, params] = reason(last.reason, d.error);
      lines.push(["voice.last.cpu", { reason: tr(key, params) }]);
    } else if (last && last.kind === "gpu" && d.uses === "cpu") lines.push(["voice.last.gpu", {}]);
    let cuda = null;
    // Включена владельцем: «включено» — только если стоит именно CUDA (не подошла — работает Vulkan), кнопка — убрать выбор.
    if (d.cuda?.on) { if (d.build === "cuda") lines.push(["voice.cuda.active", {}]); else if (d.cuda.failed) lines.push(["voice.cuda.failed", { error: d.cuda.failed }]); cuda = { button: "voice.cuda.off", on: false, size: mb(d.cuda.bytes) }; }
    else if (d.cuda?.offer) { lines.push(["voice.cuda.offer", { size: mb(d.cuda.bytes) }]); cuda = { button: "voice.cuda.on", on: true, size: mb(d.cuda.bytes) }; }
    return { lines, cuda };
  }

  /** Короткая метка срока: сегодня — «15:00», завтра — «завтра 09:00», в ближайшую неделю — «пн 10:00», дальше — «12.11». */
  function shortWhen(iso, now = new Date()) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    if (sameDay(d, now)) return hm(d);
    if (dayNumber(d) - dayNumber(now) === 1) return tr("when.short_tomorrow", { time: hm(d) });
    const days = (d.getTime() - now.getTime()) / 86_400_000;
    if (days > -1 && days < 6) return `${weekday(d)} ${hm(d)}`;
    return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}`;
  }

  // --- Время словами (таймеры, карточка, расписание) -------------------------------------
  //
  // «сегодня в 12:00», «завтра в 8:30», «вчера в 22:48», «в пятницу в 18:00», «1 янв. в 18:00»;
  // по-английски «today at 12:00 PM». Точное время — в подсказке (exactWhen). Падеж дня недели —
  // ключом словаря (timer.when.dow_acc.*: «в пятницу», «во вторник»), а не правилом в коде.

  const lang = () => tr.lang || "en";
  /** Номер местных суток: разница двух — сколько календарных дней между ними (с переходом на летнее время). */
  const dayNumber = (d) => Math.round(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86_400_000);
  /** Время суток по правилам языка: «9:05», «9:05 AM» (пробел неразрывный — время не переносится). */
  function clockOf(d) {
    try { return new Intl.DateTimeFormat(lang(), { hour: "numeric", minute: "2-digit" }).format(d).replace(/[\u202f ]/g, "\u00a0"); }
    catch { return hm(d); }
  }
  function relWhen(iso, now = new Date()) {
    const d = new Date(iso ?? NaN);
    if (Number.isNaN(d.getTime())) return "—";
    const time = clockOf(d);
    const diff = dayNumber(d) - dayNumber(now);
    if (diff === 0) return tr("when.today", { time });
    if (diff === 1) return tr("when.tomorrow", { time });
    if (diff === -1) return tr("when.yesterday", { time });
    if (diff > 1 && diff <= 6) return tr("when.weekday", { day: tr(`timer.when.dow_acc.${d.getDay()}`), time });
    let date;
    try { date = new Intl.DateTimeFormat(lang(), { day: "numeric", month: "short", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) }).format(d); }
    catch { date = `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}`; }
    return tr("when.date", { date, time });
  }
  /** «5 мин назад»: сколько прошло от iso до now (мс). Негодный момент — пусто. */
  function agoText(iso, now) {
    const ms = now - Date.parse(iso);
    if (!Number.isFinite(ms)) return "";
    const min = Math.round(ms / 60000);
    if (min < 1) return tr("time.just_now");
    if (min < 60) return tr("time.minutes_ago", { count: min });
    const hours = Math.round(min / 60);
    if (hours < 48) return tr("time.hours_ago", { count: hours });
    const days = Math.round(hours / 24);
    if (days < 60) return tr("time.days_ago", { count: days });
    return tr("time.months_ago", { count: Math.round(days / 30) });
  }
  /** «Посчитано 5 мин назад» у подсчёта места на момент now. Негодный момент — пусто. */
  function countedText(iso, now) {
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return "";
    return now - at < 60_000 ? tr("disk.counted_now") : tr("disk.counted", { ago: agoText(iso, now) });
  }
  /**
   * Часы для подписей «N мин назад»: страница отдаёт сюда update(now) каждой подписи, и
   * она тикает на месте, без запроса к серверу и без перерисовки страницы. update возвращает
   * false — подписи больше нет (узел ушёл со страницы), её забывают. Один таймер на всех и
   * только пока есть подписи; в скрытой вкладке не тикает (tick при возврате — сразу).
   */
  function createLiveClock({ everyMs = 30_000, now = () => Date.now(), setTimer = (fn, ms) => setInterval(fn, ms), clearTimer = (id) => clearInterval(id), visible = () => true } = {}) {
    const items = new Set();
    let timer = null;
    const stopIfIdle = () => { if (!items.size && timer !== null) { clearTimer(timer); timer = null; } };
    function tick() {
      if (!visible()) return;
      const at = now();
      for (const update of [...items]) if (update(at) === false) items.delete(update);
      stopIfIdle();
    }
    return {
      add(update) {
        if (update(now()) === false) return;
        items.add(update);
        if (timer === null) timer = setTimer(tick, everyMs);
      },
      tick,
      get size() { return items.size; },
      get running() { return timer !== null; },
    };
  }
  /** Точный момент для подсказки. */
  function exactWhen(iso) {
    const d = new Date(iso ?? NaN);
    if (Number.isNaN(d.getTime())) return "";
    try { return new Intl.DateTimeFormat(lang(), { dateStyle: "long", timeStyle: "medium" }).format(d); } catch { return d.toISOString(); }
  }

  /**
   * Таймеры агента для колонки обзора: сначала действующие по ближайшему сроку, потом на паузе.
   * Закончившиеся не показываются: срока у них больше нет (state считает сервер, по until).
   */
  function timerChips(timers, agentId, now = new Date()) {
    const own = (timers ?? []).filter((t) => t.agent === agentId && t.state !== "ended");
    const order = (t) => (t.enabled ? 0 : 1);
    own.sort((a, b) => order(a) - order(b) || String(a.nextFireAt).localeCompare(String(b.nextFireAt)));
    return own.map((t) => ({
      id: t.id, title: t.title, when: shortWhen(t.nextFireAt, now), at: t.nextFireAt, paused: !t.enabled, failed: t.status === "failed",
      scheduleText: t.scheduleText ?? "",
    }));
  }

  /**
   * «Следующий таймер» карточки агента: первый не на паузе (у таймера на паузе срок прежний,
   * он не наступит); все на паузе — «на паузе»; нет таймеров — none. more — сколько ещё таймеров.
   */
  function nextTimerOf(chips) {
    const list = chips ?? [];
    const next = list.find((c) => !c.paused);
    if (next) return { kind: "next", chip: next, more: list.length - 1 };
    return list.length ? { kind: "paused", more: list.length } : { kind: "none", more: 0 };
  }

  // --- Таймер: метка, действия, порядок, строка последнего запуска --------------------------
  //
  // Состояние таймера (state) считает сервер: on | paused | ended | agent_off | agent_gone
  // (web-panel/server-timers.mjs, timerViews). Метка строки — одна, первая подходящая по порядку:
  // закончился, на паузе, агент удалён, агент выключен, последний запуск — ошибка, ждёт агента, работает.

  function timerBadge(tm) {
    if (["ended", "paused", "agent_gone", "agent_off"].includes(tm?.state)) return tm.state;
    const status = tm?.lastRun?.status ?? tm?.lastResult?.status;
    if (status === "failed") return "failed";
    if (status === "queued") return "queued";
    return "on";
  }
  /** Группа фильтра страницы: active | paused | ended | failed. */
  function timerGroup(tm) {
    const badge = timerBadge(tm);
    if (badge === "ended" || badge === "paused") return badge;
    return badge === "failed" || badge === "agent_gone" ? "failed" : "active";
  }
  function timerCounts(timers) {
    const counts = { all: 0, active: 0, paused: 0, ended: 0, failed: 0 };
    for (const tm of timers ?? []) { counts.all += 1; counts[timerGroup(tm)] += 1; }
    return counts;
  }
  /** Порядок списка: действующие по ближайшему запуску, потом с ошибкой, на паузе, закончившиеся. */
  function sortTimers(timers) {
    const rank = { active: 0, failed: 1, paused: 2, ended: 3 };
    return [...(timers ?? [])].sort((a, b) => rank[timerGroup(a)] - rank[timerGroup(b)]
      || (timerGroup(a) === "active" ? String(a.nextFireAt ?? "~").localeCompare(String(b.nextFireAt ?? "~")) : 0)
      || String(a.title).localeCompare(String(b.title)));
  }
  /**
   * Действия по состоянию: primary — кнопка в строке, menu — меню «⋯». Одни и те же на
   * странице «Таймеры», на странице агента и во вкладке карточки.
   */
  function timerActions(tm) {
    const badge = timerBadge(tm);
    if (badge === "ended") return { primary: "extend", menu: ["delete"] };
    if (badge === "paused") return { primary: "resume", menu: ["fire_once", "edit", "delete"] };
    if (badge === "agent_gone") return { primary: "delete", menu: [] };
    if (badge === "agent_off") return { primary: "open_agent", menu: ["edit", "delete"] };
    const result = tm.lastRun ?? tm.lastResult;
    if (badge === "failed" && result?.detailKey === "timer.detail.bad_schedule") return { primary: "fix_schedule", menu: ["pause", "edit", "delete"] };
    return { primary: "fire", menu: ["pause", "edit", "delete"] };
  }
  /**
   * Последний запуск одной строкой: значок, когда и причина, только если она что-то добавляет.
   * cls — ok | wait | warn | bad | none (цвет строки). «Закончился» запуском не считается:
   * сервер отдаёт вместо него прошлый настоящий запуск (lastRun).
   */
  function lastRunLine(result, now = new Date()) {
    if (!result || result.status === "finished") return { cls: "none", text: tr("timer.last.none") };
    const when = relWhen(result.at, now);
    const reason = String(result.detail ?? "").trim();
    if (result.status === "delivered") return { cls: "ok", text: tr("timer.last.delivered", { when }) };
    if (result.status === "queued") {
      const at = new Date(result.at);
      const time = sameDay(at, now) ? clockOf(at) : when;
      return { cls: "wait", text: reason ? tr("timer.last.queued", { time, reason }) : tr("timer.last.queued_plain", { time }) };
    }
    if (result.status === "skipped") return { cls: "warn", text: reason ? tr("timer.last.skipped", { when, reason }) : tr("timer.last.skipped_plain", { when }) };
    if (result.status === "failed") return { cls: "bad", text: reason ? tr("timer.last.failed", { when, reason }) : tr("timer.last.failed_plain", { when }) };
    return { cls: "none", text: reason ? `${when} — ${reason}` : when };
  }

  // --- Окно таймера: расписание ↔ поля --------------------------------------------------
  //
  // Поля окна: kind — daily | weekly | every | monthly | cron (своё, под «Дополнительно»),
  // time «ЧЧ:ММ», days — дни недели 0–6, n и unit (minutes | hours | days), first — «Начать с»,
  // day — число месяца, cron и tz, keep — forever | until, untilDate и untilTime, whenOffline.
  // Сохранённый cron, который окно не умеет показать полями, открывается своим выражением.

  const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
  const hhmm = (h, m) => `${pad2(h)}:${pad2(m)}`;
  const isoDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

  function timerFormOf(timer, { localZone = "" } = {}) {
    const form = { kind: "daily", time: "09:00", days: [1, 2, 3, 4, 5], n: 1, unit: "hours", first: "", day: 1, cron: "", tz: localZone,
      keep: "forever", untilDate: "", untilTime: "23:59", whenOffline: "skip", advanced: false };
    if (!timer) return form;
    form.whenOffline = timer.whenOffline === "start" ? "start" : "skip";
    if (timer.until) {
      const u = new Date(timer.until);
      if (!Number.isNaN(u.getTime())) Object.assign(form, { keep: "until", untilDate: isoDate(u), untilTime: hhmm(u.getHours(), u.getMinutes()) });
    }
    const s = timer.schedule ?? {};
    if (s.kind === "interval") {
      const m = Number(s.everyMinutes);
      Object.assign(form, m % 1440 === 0 ? { n: m / 1440, unit: "days" } : m % 60 === 0 ? { n: m / 60, unit: "hours" } : { n: m, unit: "minutes" }, { kind: "every" });
      // «Начать с» — время начала отсчёта. Его же точный момент (anchor) уходит на сервер, пока
      // «Начать с» не тронули (timerBodyOf): иначе «ЧЧ:ММ» значило бы «ближайшие ЧЧ:ММ», и
      // правка шага у таймера, заведённого вчера в 1:26, сдвинула бы запуск на завтра.
      const a = s.anchor ? new Date(s.anchor) : null;
      if (a && !Number.isNaN(a.getTime())) Object.assign(form, { first: hhmm(a.getHours(), a.getMinutes()), anchor: a.toISOString(), anchorTime: hhmm(a.getHours(), a.getMinutes()) });
      return form;
    }
    form.cron = String(s.expression ?? "");
    form.tz = s.timeZone || localZone;
    form.advanced = Boolean(s.timeZone && localZone && s.timeZone !== localZone);
    const f = form.cron.trim().split(/\s+/);
    const n = (v, lo, hi) => (/^\d+$/.test(v ?? "") && Number(v) >= lo && Number(v) <= hi ? Number(v) : null);
    const minute = n(f[0], 0, 59), hour = n(f[1], 0, 23);
    if (f.length === 5 && minute !== null && hour !== null && f[3] === "*") {
      form.time = hhmm(hour, minute);
      if (f[2] === "*" && f[4] === "*") { form.kind = "daily"; return form; }
      const days = f[2] === "*" && /^[0-7](,[0-7])*$|^[0-7]-[0-7]$/.test(f[4]) ? (() => {
        const r = /^([0-7])-([0-7])$/.exec(f[4]);
        const list = r ? Array.from({ length: Math.max(0, Number(r[2]) - Number(r[1]) + 1) }, (_, i) => Number(r[1]) + i) : f[4].split(",").map(Number);
        return [...new Set(list.map((d) => d % 7))].sort((a, b) => a - b);
      })() : null;
      if (days?.length) { Object.assign(form, { kind: "weekly", days }); return form; }
      const day = n(f[2], 1, 28);
      if (day !== null && f[4] === "*") { Object.assign(form, { kind: "monthly", day }); return form; }
    }
    Object.assign(form, { kind: "cron", advanced: true });
    return form;
  }

  /**
   * Первый запуск «каждые N дней»: сохранённое начало отсчёта, пока «Начать с» не тронули;
   * иначе «Начать с» сегодня или завтра (как parseMoment сервера); пусто — сейчас.
   */
  function firstDayRun(form, now) {
    if (form.anchor && form.first === form.anchorTime) return new Date(form.anchor);
    const m = TIME_RE.exec(String(form.first ?? ""));
    if (!m) return new Date(now.getTime());
    const d = new Date(now.getTime());
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d;
  }

  /**
   * Поля окна → тело запроса ({every, first} или {cron, tz}, until, whenOffline); error — ключ словаря.
   * «Каждый день» и «каждую неделю» из «каждые N дней» — cron в поясе таймера: интервал в
   * сутки по сетке UTC после перевода часов ушёл бы на час («в 9:00» стало бы 10:00). «*\/N»
   * в поле дня месяца не годится (31-го и 1-го подряд), поэтому прочие N дней остаются интервалом.
   */
  function timerBodyOf(form, { now = new Date() } = {}) {
    const out = { whenOffline: form.whenOffline === "start" ? "start" : "skip" };
    const time = TIME_RE.exec(String(form.time ?? ""));
    const cronAt = (rest) => (time ? { cron: `${Number(time[2])} ${Number(time[1])} ${rest}`, tz: form.tz || undefined } : null);
    let schedule = null;
    if (form.kind === "daily") schedule = cronAt("* * *");
    else if (form.kind === "weekly") {
      const days = [...new Set((form.days ?? []).map(Number).filter((d) => d >= 0 && d <= 6))].sort((a, b) => a - b);
      if (!days.length) return { error: "timer.f.no_days" };
      schedule = cronAt(`* * ${days.join(",")}`);
    } else if (form.kind === "monthly") {
      const day = Number(form.day);
      if (!Number.isInteger(day) || day < 1 || day > 28) return { error: "timer.f.bad_day" };
      schedule = cronAt(`${day} * *`);
    } else if (form.kind === "every") {
      const count = Number(form.n);
      if (!Number.isInteger(count) || count < 1) return { error: "timer.f.bad_every" };
      if (form.first && !TIME_RE.test(form.first)) return { error: "timer.f.bad_time" };
      const keepAnchor = Boolean(form.anchor) && form.first === form.anchorTime;
      if (form.unit === "days" && (count === 1 || count === 7)) {
        const at = firstDayRun(form, now);
        schedule = { cron: `${at.getMinutes()} ${at.getHours()} * * ${count === 1 ? "*" : at.getDay()}`, tz: form.tz || undefined };
      } else {
        schedule = { every: `${count}${form.unit === "days" ? "d" : form.unit === "minutes" ? "m" : "h"}`, ...(form.first ? { first: keepAnchor ? form.anchor : form.first } : {}) };
      }
    } else {
      if (!String(form.cron ?? "").trim()) return { error: "timer.f.no_cron" };
      schedule = { cron: String(form.cron).trim(), tz: form.tz || undefined };
    }
    if (!schedule) return { error: "timer.f.bad_time" };
    Object.assign(out, schedule);
    if (form.keep === "until") {
      const until = new Date(`${form.untilDate}T${TIME_RE.test(form.untilTime ?? "") ? form.untilTime : "23:59"}`);
      if (!form.untilDate || Number.isNaN(until.getTime())) return { error: "timer.f.no_until" };
      out.until = until.toISOString();
    } else out.until = null;
    return out;
  }

  /**
   * Расписание по часам. Возвращает блоки часов по порядку; в блоке — запуски,
   * у каждого past (уже было) и флаг nowBefore у первого предстоящего запуска,
   * перед которым рисуется линия «сейчас»; если этот запуск открывает час позже текущего —
   * вместо него nowAbove у блока (линия над заголовком часа). Всё уже было — nowAfter у последнего блока.
   * Запуски идут на сутки вперёд: блок другого дня помечен later, первый такой — newDay
   * (перед ним — разделитель «Завтра»).
   */
  function scheduleByHour(runs, now = new Date()) {
    const t = now.getTime();
    const hours = [];
    let placed = false;
    for (const run of runs ?? []) {
      const at = new Date(run.at);
      const past = !["upcoming", "paused"].includes(run.status);
      const item = { ...run, time: hm(at), past, nowBefore: false };
      const hour = at.getHours();
      const day = dayNumber(at);
      let block = hours[hours.length - 1];
      if (!block || block.hour !== hour || block.day !== day) {
        const later = day !== dayNumber(now);
        block = { hour, day, label: `${pad2(hour)}:00`, later, newDay: later && (!hours.length || hours[hours.length - 1].day !== day), nowAbove: false, runs: [] };
        hours.push(block);
      }
      if (!placed && !past && at.getTime() >= t) {
        placed = true;
        // «Сейчас» в другом часе, чем этот запуск, и запуск первый в часе — линия над заголовком часа.
        if (!block.runs.length && (hour !== now.getHours() || day !== dayNumber(now))) block.nowAbove = true;
        else item.nowBefore = true;
      }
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
        if (!caps(d.engine)) return tr("wizard.problem.engine");
        // Windows: песочница не мешает агенту на модели этой машины читать файлы и ходить в сеть —
        // дальше только с явным согласием (ctx.localNeedsConsent, docs/БЕЗОПАСНОСТЬ.md).
        if (caps(d.engine)?.modelServer && ctx.localNeedsConsent && d.localRisk !== true) return tr("local.windows.problem");
        // Облако (DeepSeek): данные агента уходят поставщику — только с галочкой на этого агента.
        if (caps(d.engine)?.modelSource === "api" && d.cloudConsent !== true) return tr("deepseek.consent.agent_problem");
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
        if (!users.every(isTelegramId)) return tr("wizard.problem.user_digits");
        // Без спаривания (Codex) агента без допущенных никто не услышит.
        if (caps(d.engine)?.pairing === false && users.length === 0) return tr("wizard.problem.codex_needs_user");
        return "";
      }
      case "model":
        return String(d.model ?? "").trim() ? "" : tr("wizard.problem.model");
      default:
        return "";
    }
  }

  // «Кто отвечает» на странице агента — перевод на другой движок (console-core/engine-switch.mjs).
  // Варианты — вся таблица движков, кроме нынешнего. Модель этой машины — только когда сервер
  // моделей включён и модель стоит; DeepSeek — только когда ключ сохранён и DeepSeek включён;
  // иначе вариант недоступен с причиной (страница говорит, где включить).
  function engineSwitchTargets(current, { localModels = null, deepseek = null } = {}) {
    return Object.keys(engines).filter((id) => id !== current).map((id) => {
      const c = engines[id] ?? {};
      let reason = "";
      if (c.modelSource === "installed" && !(localModels?.enabled === true && (localModels.models ?? []).length > 0)) reason = "local_off";
      if (c.modelSource === "api" && !(deepseek?.enabled === true && deepseek.keySaved === true)) reason = "deepseek_off";
      return { id, available: !reason, reason };
    });
  }

  /** Что мешает перевести (пустая строка — можно): выбор и те же галочки, что у мастера. */
  function engineSwitchProblem(pick, ctx = {}) {
    if (!pick?.engine || !caps(pick.engine)) return tr("agent.engine.pick_problem");
    return wizardProblem("engine", { engine: pick.engine, localRisk: pick.localRisk, cloudConsent: pick.cloudConsent }, { localNeedsConsent: ctx.localNeedsConsent === true, accounts: ctx.accounts });
  }

  /** Telegram id человека — одно правило для мастера и карточки «Доступ». */
  const TELEGRAM_ID_RE = /^\d{3,15}$/;
  function isTelegramId(value) { return TELEGRAM_ID_RE.test(String(value ?? "").trim()); }

  function wizardUsers(text) { return String(text ?? "").split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean); }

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
  // Высота консоли — не меньше CONSOLE_MIN_ROWS строк (то же число — console-host/protocol.mjs):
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
        id: entry?.id ?? null, time: entry?.time ?? "", kind, text: String(entry?.text ?? ""), chat: entry?.chat ? String(entry.chat) : "",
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

  /**
   * Версия, как её видит человек: "1.3001.0" → "1.3001", прежняя "1.3.0" → "1.3000" (Y·1000 + Z).
   * Та же формула, что formatVersion в console-core/version.mjs (сверяет tests/test-version.mjs).
   */
  function formatVersion(version) {
    if (version == null || version === "") return "";
    const [major = 0, minor = 0, patch = 0] = String(version).trim().replace(/^v/, "").split(".").map((p) => Number(p) || 0);
    const value = minor >= 1000 ? minor : minor * 1000 + patch;
    return `${major}.${String(value).padStart(4, "0")}`;
  }

  // Сколько страница ждёт новый сервер после «Включить новую версию» и обновления.
  const RESTART_WAIT_MS = 45000;
  /**
   * Ждать, пока ответит НОВЫЙ сервер: probe() отдаёт ответ /api/health ({ boot }) или null,
   * если сервер не отвечает. Новый — метка boot есть и не равна прежней (у прежней версии
   * сервера метки нет: подойдёт любая). "back" — ответил новый, "timeout" — не за timeoutMs.
   */
  async function waitForRestart({ oldBoot = null, probe, sleep, now = () => Date.now(), timeoutMs = RESTART_WAIT_MS, everyMs = 1000 }) {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      await sleep(everyMs);
      let answer = null;
      try { answer = await probe(); } catch { answer = null; }
      if (answer && answer.boot && answer.boot !== oldBoot) return "back";
    }
    return "timeout";
  }

  root.AgentDash = { setTranslator, formatVersion, setEngines, isAwake, isChatAwake, sinceView, cardTabs, chatActions, escapeStep, cardLayout, CARD_LAYOUTS, ASLEEP_STATES, selectionFromHash, selectionHash, drawerConsole, activityRows, activityAlert, drawerSummary, ACTIVITY_KINDS,
    chatDefault, chatEntryView, viewerModes, stripTerminalReports, consoleUnicode, CONSOLE_MIN_ROWS, CONSOLE_BACKLOG_LIMIT, consoleBacklog, consoleSizeRequest, consoleScrollTop, WIZARD_STEPS, wizardProblem, wizardFirstProblem, wizardUsers, isTelegramId, engineSwitchTargets, engineSwitchProblem, onboardingSteps, attentionStates, registryWarnings, attentionItems, wakeOffered, voiceCardView, voiceDeviceLines, shortWhen, timerChips, nextTimerOf, scheduleByHour, scheduleSummary, RUN_NOTES,
    relWhen, exactWhen, clockOf, agoText, countedText, createLiveClock, timerBadge, timerGroup, timerCounts, sortTimers, timerActions, lastRunLine, timerFormOf, timerBodyOf,
    waitForRestart, RESTART_WAIT_MS };
})(globalThis);
