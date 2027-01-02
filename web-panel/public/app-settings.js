// Страница панели: «Проекты» (#/projects), «Настройки» (#/settings) — голос, DeepSeek, служба —
// и «Доступ и приватность» (#/privacy). Модели этой машины — app-local-models.js.
"use strict";

// --- Проекты --------------------------------------------------------------------
// Проект — карточкой: название, сколько агентов, «только свои файлы». Короткое имя (id), рабочая
// папка и пометка «отдельный пользователь» — под «Подробнее»: человеку они нужны редко. Таблица
// с выпадающим списком не помещалась в узкое окно.
function projectCard(p) {
  const patch = (body) => withCode(() => api("PATCH", `/api/projects/${p.id}`, body));
  const isolated = h("input", { type: "checkbox", checked: p.isolated === true, onchange: async (e) => {
    const box = e.currentTarget;
    // Включить — без кода (сужение), выключить — кодом владельца.
    try { await patch({ isolated: box.checked }); await refresh(); toast(t("project.isolated_saved")); render(); }
    catch (error) { box.checked = !box.checked; toast(error.message, true); }
  } });
  const marker = h("select", { name: "isolation", onchange: async (e) => {
    try { await patch({ isolation: e.target.value }); await refresh(); toast(t("common.saved")); render(); }
    catch (error) { toast(error.message, true); render(); }
  } }, [["shared-user", t("project.isolation_shared")], ["separate-user", t("project.isolation_separate")]].map(([v, label]) => h("option", { value: v, selected: v === p.isolation }, label)));
  const tech = techDetails([[t("project.id"), p.id], [t("project.workdir"), p.workDir]], t("common.details"), `project:${p.id}`);
  tech.append(field(t("project.isolation"), marker, t("project.isolation_hint")));
  return h("div", { class: "card project-card", "data-project": p.id },
    h("div", { class: "pj-card-head" }, h("h2", {}, p.name),
      h("span", { class: "muted" }, p.agentCount ? t("dash.agents_count", { count: p.agentCount }) : t("project.no_agents")),
      p.workDirExists ? null : h("span", { class: "pill danger" }, t("project.no_folder")),
      p.workDirExists ? null : h("span", { class: "hint" }, t("project.no_folder_hint"))),
    h("label", { class: "check-line" }, isolated, h("span", {}, h("strong", {}, t("project.isolated")), h("span", { class: "hint" }, t("project.isolated_hint")))),
    tech);
}

function newProjectCard() {
  const form = h("form", { class: "card", id: "new-project", onsubmit: async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    try {
      await withCode(() => api("POST", "/api/projects", { id: f.get("id"), name: f.get("name"), workDir: f.get("workDir"), isolation: f.get("isolation"), isolated: f.get("isolated") === "on" }));
      await refresh(); toast(t("project.created")); render();
    } catch (error) { toast(error.message, true); }
  } }, h("h2", {}, t("project.new")),
  field(t("agent.name"), h("input", { name: "name", required: true, placeholder: t("project.name_placeholder") })),
  h("label", { class: "check-line field" }, h("input", { type: "checkbox", name: "isolated" }), h("span", {}, h("strong", {}, t("project.isolated")), h("span", { class: "hint" }, t("project.isolated_hint")))),
  h("details", { class: "extra" }, h("summary", {}, t("project.advanced")),
    h("div", { class: "two" }, field(t("project.id"), h("input", { name: "id", placeholder: t("project.id_placeholder"), pattern: "[a-z0-9]+(-[a-z0-9]+)*" }), t("project.id_hint")),
      field(t("project.workdir"), h("input", { name: "workDir", placeholder: t("project.workdir_placeholder") }), t("project.workdir_hint"))),
    field(t("project.isolation"), h("select", { name: "isolation" }, h("option", { value: "shared-user" }, t("project.isolation_shared")), h("option", { value: "separate-user" }, t("project.isolation_separate"))), t("project.isolation_hint"))),
  h("div", { class: "actions" }, h("button", { class: "primary" }, t("project.create"))));
  return form;
}

function viewProjects() {
  // Пусто — подсказка, что такое проект; единственная кнопка — «Завести проект» формы ниже.
  const list = state.projects.length ? state.projects.map((p) => PageParts.part(`project:${p.id}`, p, () => projectCard(p)))
    : [PageParts.part("empty", 0, () => h("div", { class: "card empty", "data-empty": "projects" }, h("h2", {}, t("project.empty_title")), h("p", { class: "muted" }, t("project.empty_text")),
      h("div", { class: "actions" }, h("button", { type: "button", class: "primary", onclick: () => document.querySelector('#new-project input[name="name"]').focus() }, t("project.new")))))];
  return [h("h1", {}, t("nav.projects")), h("p", { class: "lead" }, t("project.lead")), ...list, PageParts.part("new", 0, newProjectCard)];
}

// --- Настройки ------------------------------------------------------------------------
// Редкое и опасное — здесь, а не на виду: язык, где открывать
// консоли агентов, сон и сведения о службе.
// --- Распознавание голоса -------------------------------------------------------
// Часть установки панели: ставится само при установке, обновлении и запуске (console-core/
// voice-runtime.mjs, ensureVoice); кнопка — вернуть убранное или поставить заново. Карточка следит за ходом.
let voiceTimer = null;
function voiceCard(v) {
  const card = h("div", { class: "card voice-card" });
  const paint = (v) => {
    if (v) remember("/api/voice", v);
    const job = v?.job;
    const percent = job?.total ? Math.floor((job.done / job.total) * 100) : 0;
    // Что сказать и какую кнопку показать — AgentDash.voiceCardView: «скоро будет готово» и
    // кнопка «Установить» рядом не стоят.
    const view = AgentDash.voiceCardView(v);
    const install = view.install ? h("button", { type: "button", class: v?.state === "installed" ? "" : "primary", onclick: async (e) => {
      e.currentTarget.disabled = true;
      try { paint(await api("POST", "/api/voice/install", {})); follow(); } catch (error) { toast(error.message, true); paint(v); }
    } }, t(view.install)) : null;
    const remove = view.remove ? h("button", { type: "button", onclick: async (e) => {
      if (!confirm(t("voice.remove_confirm"))) return;
      e.currentTarget.disabled = true;
      try { paint(await api("POST", "/api/voice/remove", {})); toast(t("voice.removed")); } catch (error) { toast(error.message, true); paint(v); }
    } }, t("voice.remove")) : null;
    // Видеокарта или процессор и почему; CUDA — по кнопке (AgentDash.voiceDeviceLines).
    const device = AgentDash.voiceDeviceLines(v?.device);
    const cuda = device.cuda && !job?.running ? h("button", { type: "button", onclick: async (e) => {
      e.currentTarget.disabled = true;
      try { paint(await api("POST", "/api/voice/cuda", { on: device.cuda.on })); follow(); } catch (error) { toast(error.message, true); paint(v); }
    } }, t(device.cuda.button, { size: device.cuda.size })) : null;
    card.replaceChildren(...[
      h("h2", {}, t("voice.title")),
      h("p", { class: "muted" }, t("voice.text")),
      view.text ? h("p", {}, t(...view.text)) : null,
      ...device.lines.map(([key, params]) => h("p", { class: "muted" }, t(key, params))),
      cuda ? h("div", { class: "actions" }, cuda) : null,
      view.progress ? h("p", { class: "callout", role: "status" }, t(`voice.step.${job.step}`, { percent })) : null,
      view.failed ? h("p", { class: "callout danger" }, t("voice.failed", { error: job.error }), job.auto ? ` ${t("voice.retry_auto")}` : "") : null,
      view.done ? h("p", { class: "callout", role: "status" }, t("voice.done")) : null,
      install || remove ? h("div", { class: "actions" }, install, remove) : null].filter(Boolean));
  };
  // Ход установки — разовыми опросами страницы (polls.js): в скрытом окне они ждут возврата.
  const follow = () => {
    voiceTimer?.stop();
    voiceTimer = LiverPolls.later(1000, async () => {
      if (!card.isConnected) return;
      const v = await api("GET", "/api/voice").catch(() => null);
      paint(v);
      if (v?.job?.running) follow();
    });
  };
  paint(v);
  if (v?.job?.running) follow();
  return card;
}

// DeepSeek: облачная модель по ключу. Ключ — поле только для записи: страница его не видит и
// назад не получает; хранит его панель как токен бота, читает — только сервер моделей.
const money = (usd) => `$${(Number(usd) || 0).toFixed(usd > 0 && usd < 0.01 ? 4 : 2)}`;
/** seen — что ответил сервер, { failed } или null (ещё не ответил). */
function deepseekCard(seen) {
  const card = h("div", { class: "card ds-card", id: "deepseek", "data-card": "deepseek" });
  let consent = false;
  LiverUnfinished.own(card, "deepseek", () => consent);
  const call = async (method, path, body, button) => {
    if (button) button.disabled = true;
    try { const v = await withCode(() => api(method, path, body)); paint(v); return v; } catch (error) { toast(error.message, true); if (button) button.disabled = false; return null; }
  };
  const paint = (v) => {
    if (v && !v.failed) remember("/api/deepseek", v);
    const parts = [h("h2", {}, t("deepseek.title")), h("p", { class: "muted" }, t("deepseek.text"))];
    if (!v) { card.replaceChildren(...parts, h("p", { role: "status" }, t("deepseek.loading"))); return; }
    if (v.failed) { card.replaceChildren(...parts, h("p", { class: "callout danger", role: "alert" }, v.failed)); return; }
    const model = v.catalog.models.find((m) => m.id === v.model) ?? v.catalog.models[0];
    const price = model?.pricePer1M?.offPeak;
    // Цена за миллион токенов — под «Сколько стоит»: на виду — «обычно центы в день» (deepseek.text).
    if (price) parts.push(h("details", { class: "tech", "data-ds": "price-details" }, h("summary", {}, t("deepseek.price_summary")),
      h("p", { class: "muted", "data-ds": "price" }, t("deepseek.price", {
        model: model.label, miss: money(price.inputCacheMiss), hit: money(price.inputCacheHit), out: money(price.output), date: v.catalog.checkedAt,
      }), " ", h("a", { href: v.catalog.source, target: "_blank", rel: "noopener noreferrer" }, t("deepseek.price_source")))));
    parts.push(h("div", { class: "callout danger", "data-ds": "consent-text" }, h("strong", {}, t("deepseek.consent.title")), t("deepseek.consent.text")));

    // Ключ: только записать, заменить или убрать — назад он не показывается.
    const keyInput = h("input", { type: "password", name: "deepseekKey", autocomplete: "off", spellcheck: "false", placeholder: v.keySaved ? t("deepseek.key.placeholder_set") : "sk-…" });
    parts.push(h("form", { class: "inline", "data-ds": "key", onsubmit: async (e) => {
      e.preventDefault();
      const value = keyInput.value;
      keyInput.value = "";
      if (await call("POST", "/api/deepseek/key", { key: value }, e.target.querySelector("button"))) toast(t("deepseek.key.saved"));
    } }, keyInput, h("button", {}, v.keySaved ? t("deepseek.key.replace") : t("deepseek.key.save"))));
    parts.push(h("p", { class: "muted" }, v.keySaved ? t("deepseek.key.is_saved") : t("deepseek.key.none")));

    if (v.enabled) consent = false;   // дано и принято сервером
    if (v.keySaved && !v.enabled) {
      if (v.consentOutdated) parts.push(h("p", { class: "callout", "data-ds": "consent-outdated" }, t("deepseek.consent.outdated")));
      const go = h("button", { type: "button", class: "primary", "data-act": "enable", disabled: !consent, onclick: (e) => call("POST", "/api/deepseek/enable", { consent: true }, e.currentTarget) }, t("deepseek.enable"));
      parts.push(h("label", { class: "wz-consent" }, h("input", { type: "checkbox", name: "deepseekConsent", checked: consent, onchange: (e) => { consent = e.target.checked; go.disabled = !consent; } }), ` ${t("deepseek.consent.box")}`),
        h("div", { class: "actions" }, go));
    }
    if (v.enabled) {
      const st = v.status;
      const check = st?.check;
      const mode = !v.running ? t("deepseek.state.starting") : st?.ready === false ? t("deepseek.state.error") : t("deepseek.state.on");
      parts.push(h("p", { "data-ds": "state" }, h("strong", {}, t("deepseek.state.label")), " ", mode,
        st?.lastError?.kind?.startsWith("cloud_") ? ` · ${t(`codex.cloud.error.${st.lastError.kind.slice(6)}`)}` : ""));
      if (check) parts.push(h("p", { "data-ds": "check" }, check.ok
        ? t(check.available ? "deepseek.check.ok" : "deepseek.check.ok_empty", { balance: (check.balances ?? []).map((b) => `${b.total} ${b.currency}`).join(", ") || "—" })
        : t(`codex.cloud.error.${check.kind}`)));
      const spend = st?.spend;
      parts.push(h("p", { "data-ds": "spend" }, t("deepseek.spend", { usd: money(spend?.usd ?? 0), requests: spend?.requests ?? 0, agents: v.agents })));
      if (spend?.unreadable) parts.push(h("p", { class: "callout danger", "data-ds": "spend-unreadable" }, t("deepseek.spend_unreadable")));
      const capInput = h("input", { type: "number", min: "0.01", step: "0.01", name: "dailyCapUsd", value: v.dailyCapUsd ?? "", placeholder: t("deepseek.cap.none"), style: "max-width: 160px" });
      parts.push(field(t("deepseek.cap.label"), h("form", { class: "inline", onsubmit: (e) => { e.preventDefault(); call("PUT", "/api/deepseek/cap", { dailyCapUsd: capInput.value === "" ? null : Number(capInput.value) }, e.target.querySelector("button")).then((r) => r && toast(t("deepseek.cap.saved"))); } },
        capInput, h("button", {}, t("common.save")))));
      const select = h("select", { name: "deepseekModel", onchange: (e) => call("PUT", "/api/deepseek/model", { model: e.target.value }) },
        v.catalog.models.map((m) => h("option", { value: m.id, selected: m.id === v.model }, m.label)));
      parts.push(field(t("deepseek.model"), select, t("deepseek.model_hint")));
    }
    // Одна строка кнопок: проверка и выключение — у включённого, удаление ключа — у сохранённого.
    const buttons = [];
    if (v.enabled) buttons.push(
      h("button", { type: "button", "data-act": "check", onclick: (e) => call("POST", "/api/deepseek/check", {}, e.currentTarget) }, t("deepseek.check.button")),
      h("button", { type: "button", "data-act": "disable", onclick: (e) => { if (confirm(t("deepseek.disable_confirm", { count: v.agents }))) call("POST", "/api/deepseek/disable", {}, e.currentTarget); } }, t("deepseek.disable")));
    if (v.keySaved) buttons.push(h("button", { type: "button", class: "danger", "data-act": "remove", onclick: (e) => {
      if (confirm(t("deepseek.remove_confirm", { count: v.agents }))) call("POST", "/api/deepseek/remove", {}, e.currentTarget);
    } }, t("deepseek.remove")));
    if (buttons.length) parts.push(h("div", { class: "actions" }, ...buttons));
    card.replaceChildren(...parts);
  };
  paint(seen);
  return card;
}

// Фоновая служба: что это — одной фразой, состояние — словом; не работает — кнопка запуска
// (та же, что в плашке обзора). Снимка службы нет вовсе (не прочитан) — «неизвестно» без
// кнопки, как и на обзоре. После запуска перерисовывается только эта карточка: введённое в
// других карточках остаётся.
function serviceCard() {
  const sup = fleet?.supervisor;
  const down = Boolean(sup) && !sup.running && !sup.starting && !sup.moving;
  const card = h("div", { class: "card", "data-card": "service" }, h("h2", {}, t("settings.service.title")),
    h("p", { class: "muted" }, t("settings.service.text")),
    h("p", { "data-service": !sup ? "unknown" : down ? "down" : "up" }, h("strong", {}, t("settings.now")), " ", !sup ? t("settings.service.unknown") : sup.running
      ? `${sup.mode === "console" ? t("sup.mode_console") : t("sup.mode_background")}${sup.startedAt ? ` · ${t("common.since", { time: clock(sup.startedAt) })}` : ""}`
      : sup.starting ? t("sup.going_up_title") : sup.moving ? sup.message : t("sup.down")),
    down ? h("p", { class: "callout danger" }, t("sup.callout_text")) : null,
    down ? h("div", { class: "actions" }, h("button", { type: "button", class: "primary", "data-act": "start-service", onclick: async (e) => {
      await startSupervisorNow(e.currentTarget);
      setTimeout(() => { if (card.isConnected) card.replaceWith(serviceCard()); }, 3200);
    } }, t("sup.start"))) : null);
  return card;
}

// Диагностика: новая часть службы считает рядом со старой и ничего не делает — где разошлись.
// Значения сторон (коды, время) — под «Подробнее». Сверки нет (не Windows) — нет и карточки.
function diagnosticsCard(shadow) {
  const { differences: found, faults } = shadow;
  const failed = faults.reduce((sum, fault) => sum + fault.count, 0);
  const last = faults.map((fault) => fault.lastAt).filter(Boolean).sort().at(-1);
  const verdict = shadow.state !== "running" ? shadow.state : failed || shadow.trusted === false ? "faulty" : found.length ? "differs" : "same";
  const details = [...faults.map((fault) => [t("settings.diag.fault"), `${fault.reason}: ${fault.count}`]), ...found.map((d) => [t(`settings.diag.kind.${d.kind}`), `${d.agent}: ${d.supervisor} ≠ ${d.part}`])];
  return h("div", { class: "card", "data-card": "diagnostics" }, h("h2", {}, t("settings.diag.title")),
    h("p", { class: "muted" }, t("settings.diag.text")),
    h("p", { "data-diag": verdict }, h("strong", {}, t("settings.now")), " ", t(`settings.diag.state.${shadow.state}`, { ms: shadow.part.passMs, mb: shadow.part.memoryMb })),
    h("p", {}, t("settings.diag.passes", { count: shadow.passes, since: shadow.since ? clock(shadow.since) : "—" }), shadow.missed ? ` ${t("settings.diag.missed", { count: shadow.missed })}` : "",
      shadow.trusted && !found.length ? ` ${t("settings.diag.same")}` : ""),
    failed ? h("p", { "data-faults": String(failed) }, t("settings.diag.faults", { count: failed, last: last ? clock(last) : "—" })) : null,
    shadow.trusted !== false ? null : h("p", { "data-untrusted": "" }, t("settings.diag.untrusted")),
    found.length ? h("ul", {}, found.map((d) => h("li", { "data-kind": d.kind }, h("strong", {}, t(`settings.diag.kind.${d.kind}`)), " — ",
      t("settings.diag.count", { count: d.count, last: d.lastAt ? clock(d.lastAt) : "—" }), d.open ? ` ${t("settings.diag.open")}` : ""))) : null,
    details.length ? techDetails(details, t("common.details"), "settings:diag") : null);
}

/** Что «Настройки» спрашивают у сервера: у каждой карточки — свой ответ, и ждёт его только она. */
const SETTINGS_DATA = ["/api/elevation", "/api/window", "/api/voice", "/api/local-models", "/api/deepseek", "/api/diagnostics"];
function viewSettings() {
  const { part, waiting } = PageParts;
  const sup = fleet?.supervisor;
  const terminals = known("/api/terminals");
  const windows = state.localModels?.platform === "win32";
  /** Карточка ответа на path. Не пришёл — место под неё, если она здесь бывает (here); не удался — карточки нет. */
  const answered = (name, path, title, build, here = true) => {
    const v = known(path);
    if (v) return build(v);
    return here && !askErrors.has(path) ? waiting(name, title) : null;
  };
  /** Карточка, которая сама показывает и ожидание, и отказ. */
  const own = (name, path, build) => {
    const v = known(path) ?? (askErrors.has(path) ? { failed: askErrors.get(path).message } : null);
    return part(name, [v, sup?.running], () => build(v));
  };
  const cards = [h("h1", {}, t("nav.settings"))];
  // Подписки и их расход целиком: шапка обрезает не влезшее, а в узком окне (до 900 px) расхода
  // в ней нет вовсе (style.css).
  const usage = usageBoxes();
  if (usage.length) cards.push(part("usage", [state.usage, accounts], () => h("div", { class: "card", id: "settings-usage" }, h("h2", {}, t("settings.usage.title")), h("div", { class: "usage" }, usage))));

  // Кнопка названа действием («Сменить язык»), а нынешний язык — словами рядом: кнопка с одним
  // «Русский» читалась как надпись, а не как то, что можно нажать.
  const langName = (i18n?.languages ?? []).find((l) => l.id === i18n?.lang)?.name ?? String(i18n?.lang ?? "").toUpperCase();
  cards.push(part("language", langName, () => h("div", { class: "card set-row", "data-card": "language" },
    h("div", {}, h("h2", {}, t("settings.language")), h("p", { class: "muted" }, t("settings.language_now", { name: langName }))),
    h("button", { type: "button", "data-act": "language", onclick: async () => {
      if (await chooseLanguage()) { await Promise.all([refresh(), refreshFleet()]).catch(() => {}); render(); toast(t("settings.language.saved")); }
    } }, t("settings.language_change")))));

  if (!terminals && windows) cards.push(waiting("consoles", t("settings.consoles.title"), 2));
  if (terminals && windows) {
    const inLiver = terminals.mode === "liver";
    const pick = (mode) => async (e) => {
      e.currentTarget.disabled = true;
      try { await api("PUT", "/api/consoles-mode", { mode }); toast(t(mode === "liver" ? "terminal.mode_liver_done" : "terminal.mode_terminal_done")); } catch (error) { toast(error.message, true); }
      render();
    };
    cards.push(part("consoles", terminals.mode, () => h("div", { class: "card", "data-card": "consoles" }, h("h2", {}, t("settings.consoles.title")),
      h("div", { class: "seg", role: "group", "aria-label": t("settings.consoles.title") },
        h("button", { type: "button", "aria-pressed": inLiver ? "true" : "false", onclick: inLiver ? null : pick("liver") }, t("settings.consoles.liver")),
        h("button", { type: "button", "aria-pressed": inLiver ? "false" : "true", onclick: inLiver ? pick("terminal") : null }, t("settings.consoles.terminal"))),
      h("p", { class: "muted" }, t(inLiver ? "terminal.mode_liver_title" : "terminal.mode_terminal_title")))));
  }

  // Права администратора — только на Windows (app-elevation.js; на других системах карточки нет).
  cards.push(answered("elevation", "/api/elevation", t("settings.elevation.title"), (v) => v.supported && part("elevation", v, () => elevationCard(v)), windows));

  // Каким окном открывать Liver (app-window.js); для этой системы программы нет — карточки нет.
  cards.push(answered("window", "/api/window", t("settings.window.title"), (v) => v.state !== "unsupported" && part("window", v, () => windowCard(v))));

  // Обновления: версия, «Проверить сейчас», автообновление исправлений (по умолчанию выключено).
  {
    const autoOn = update?.auto === true;
    const check = h("button", { type: "button", onclick: async (e) => {
      e.currentTarget.disabled = true;
      await refreshUpdate(true);
      // GitHub ответил, но git отказал (offline: false) — его причина, а не «нет связи».
      if (!update || update.failed) toast(update?.failed && update.offline === false && update.error ? update.error : t("settings.update.failed"), true);
      else if (!update.supported) toast(update.problem ? t("update.git_broken", { error: update.problem }) : t("update.not_git"), true);
      else toast(update.available ? (update.kind === "patch" ? t("update.available_patch", { version: latestName() }) : t("update.available_release", { version: latestName() })) : t("settings.update.none"));
      render();
    } }, t("settings.update.check"));
    const setAuto = (on) => async (e) => {
      e.currentTarget.disabled = true;
      try { await api("PUT", "/api/update/auto", { auto: on }); await refreshUpdate(); toast(t(on ? "settings.update.auto_on_done" : "settings.update.auto_off_done")); } catch (error) { toast(error.message, true); }
      render();
    };
    cards.push(part("update", update, () => h("div", { class: "card" },
      h("div", { class: "set-row" },
        h("div", {}, h("h2", {}, t("settings.update.title")), h("p", { class: "muted" }, t("settings.update.text", { version: update?.current ? ver(update.current) : "?" }))),
        check),
      ...(update?.supported === false ? [h("p", { class: "muted" }, t("update.not_git"))] : [
        h("h3", {}, t("settings.update.auto")),
        h("div", { class: "seg", role: "group", "aria-label": t("settings.update.auto") },
          h("button", { type: "button", "aria-pressed": autoOn ? "false" : "true", onclick: autoOn ? setAuto(false) : null }, t("settings.update.auto_off")),
          h("button", { type: "button", "aria-pressed": autoOn ? "true" : "false", onclick: autoOn ? null : setAuto(true) }, t("settings.update.auto_on"))),
        h("p", { class: "muted" }, t("settings.update.auto_text"))]))));
  }

  cards.push(answered("voice", "/api/voice", t("voice.title"), (v) => part("voice", v, () => voiceCard(v))) ?? part("voice", null, () => voiceCard(null)));
  cards.push(own("local-models", "/api/local-models", localModelsCard), own("deepseek", "/api/deepseek", deepseekCard));

  if (sup?.running) {
    const sleepOn = fleet.sleepEnabled === true;
    cards.push(part("sleep", sleepOn, () => h("div", { class: "card", "data-card": "sleep" }, h("h2", {}, t("settings.sleep.title")),
      h("p", {}, t("settings.sleep.text")),
      h("p", { "data-sleep": sleepOn ? "on" : "off" }, h("strong", {}, t("settings.now")), " ", t(sleepOn ? "settings.sleep.is_on" : "settings.sleep.is_off")),
      sleepOn ? null : h("div", { class: "callout danger" }, t("settings.sleep.off_warning")),
      h("div", { class: "actions" },
        h("button", { type: "button", class: sleepOn ? "" : "primary", "data-action": "sleep",
          onclick: async (e) => {
            if (sleepOn && !confirm(t("settings.sleep.confirm_off"))) return;
            await runAction("sleep", null, sleepOn ? "off" : "on", e.currentTarget);
            render();
          } }, t(sleepOn ? "settings.sleep.turn_off" : "settings.sleep.turn_on"))))));
  }

  cards.push(part("service", sup, () => serviceCard()));
  cards.push(answered("diagnostics", "/api/diagnostics", t("settings.diag.title"), ({ shadow }) => shadow && part("diagnostics", shadow, () => diagnosticsCard(shadow)), false));
  // Лицензии — отдельной строкой: к обновлениям они отношения не имеют.
  cards.push(part("notices", 0, () => h("div", { class: "card set-row", "data-card": "notices" },
    h("div", {}, h("h2", {}, t("settings.notices_title")), h("p", { class: "muted" }, t("settings.notices_card_text"))),
    h("button", { type: "button", "data-act": "notices", onclick: () => openNotices() }, t("settings.notices_show")))));
  return cards;
}

// --- Доступ и приватность ---------------------------------------------------------
// Человеку — что сейчас и где это поменять: защита кодом, кто пишет каждому агенту, что
// открыто между проектами. Как именно это устроено (песочницы, запреты инструментов, адрес
// панели) — под «Подробнее».

/** Кто может писать агенту — одной фразой: «3 человека», «никто», «личка закрыта». */
function accessSummaryText(access) {
  if (!access?.ok) return t("privacy.who.unreadable");
  if (access.dmPolicy === "disabled") return t("privacy.who.closed");
  const allowed = (access.allowFrom ?? []).map(String);
  const groups = (access.groups ?? []).length;
  // Свой id владельца (задан при включении защиты) — словом «вы», а не числом.
  const owner = String(state.guard?.ownerUserId ?? "");
  const you = Boolean(owner) && allowed.includes(owner);
  const others = allowed.length - (you ? 1 : 0);
  const parts = [you ? (others ? t("privacy.who.you_and", { count: others }) : t("privacy.who.only_you"))
    : others ? t("privacy.who.people", { count: others }) : t("privacy.who.nobody")];
  if (groups) parts.push(t("privacy.who.groups", { count: groups }));
  return parts.join(", ");
}

function privacyWhoCard() {
  const card = h("div", { class: "card", "data-card": "who" }, h("h2", {}, t("privacy.who.title")), h("p", { class: "muted" }, t("access.full_rights")));
  if (!state.agents.length) {
    card.append(h("p", { "data-empty": "agents" }, t("privacy.who.empty")),
      h("div", { class: "actions" }, h("a", { class: "btn primary", href: "#/new-agent?fresh=1" }, t("nav.new_agent"))));
    return card;
  }
  card.append(h("ul", { class: "who-list" }, state.agents.map((a) => h("li", { "data-agent": a.id },
    h("span", { class: "who-name", title: a.id }, a.purpose || a.id),
    h("span", { class: a.access?.ok === false ? "who-text danger-text" : "who-text muted" }, accessSummaryText(a.access)),
    h("a", { class: "btn small", href: `#/agent/${encodeURIComponent(a.id)}?focus=access` }, t("privacy.who.change"))))));
  card.append(h("div", { class: "callout" }, h("strong", {}, t("privacy.telegram.injection_title")), t("privacy.telegram.injection")),
    techDetails(state.agents.map((a) => [a.purpose || a.id, a.id]), t("common.details"), "privacy:who"));
  // Под тем же «Подробнее» — id агентов с копированием и как устроен доступ в группах.
  card.lastChild.append(h("p", {}, t("access.full_rights_text")), h("p", {}, t("privacy.telegram.groups")));
  return card;
}

function privacyGuardCard() {
  if (state.guard?.enrolled) {
    return h("div", { class: "card", "data-card": "guard" }, h("h2", {}, t("privacy.guard.title")),
      h("p", { "data-guard": "on" }, h("strong", {}, t("privacy.guard.on")), " ", t("privacy.guard.on_text")));
  }
  return h("div", { class: "card", "data-card": "guard" }, h("h2", {}, t("privacy.guard.title")),
    h("div", { class: "callout danger banner", "data-guard": "off" },
      h("div", { class: "banner-text" }, h("strong", {}, t("privacy.guard.off")), h("span", {}, t("privacy.guard.off_text")), guardCliDetails()),
      enrollButton()));
}

function viewPrivacy() {
  return [h("h1", {}, t("nav.access_title")), h("p", { class: "lead" }, t("privacy.lead")),
    PageParts.part("guard", state.guard, privacyGuardCard),
    PageParts.part("who", [state.guard?.ownerUserId, state.agents.map((a) => [a.id, a.purpose, a.access])], privacyWhoCard),
    PageParts.part("projects", 0, () => h("div", { class: "card", "data-card": "projects" }, h("h2", {}, t("privacy.files.title")),
      h("p", {}, t("privacy.files.text")),
      h("div", { class: "actions" }, h("a", { class: "btn", href: "#/projects" }, t("privacy.files.open_projects"))),
      h("div", { class: "callout danger" }, h("strong", {}, t("privacy.limit.title")), t("privacy.limit.text")),
      h("details", { class: "tech" }, h("summary", {}, t("privacy.files.how")),
        h("p", {}, t("privacy.inside.text")),
        h("p", {}, t("privacy.between.claude")),
        h("p", {}, t("privacy.between.codex")),
        h("p", {}, t("privacy.limit.tech"))))),
    PageParts.part("panel", 0, () => h("div", { class: "card", "data-card": "panel" }, h("h2", {}, t("privacy.panel.title")),
      h("p", {}, t("privacy.panel.text")),
      h("details", { class: "tech" }, h("summary", {}, t("common.details")), h("p", {}, t("privacy.panel.tech")))))];
}
