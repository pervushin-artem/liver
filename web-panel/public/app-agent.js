// Страница панели: страница агента (#/agent/<id>) — журнал, блок «Сейчас», «Основное»,
// поля Codex, браузер, смена движка, указания, токен, доступ, удаление, чаты «сессии на чат».
"use strict";

// --- Журнал агента -------------------------------------------------------------
// Кто говорит — в записи журнала приходит словом ядра (console-core/agent-status.mjs:
// «агент», «входящее», «сбой», «служба», «инструмент») или кодом. Отсюда — класс строки
// и подпись из словаря; незнакомое показывается как есть. Сравнение — регулярными
// выражениями: это разбор данных ядра, а не фразы интерфейса.
const LOG_WHO = [
  [/^(агент|agent)$/, "agent", "log.who.agent"],
  [/^(входящее|in)$/, "in", "log.who.in"],
  [/^(сбой|error)$/, "err", "log.who.error"],
  [/^(служба|service)$/, "tool", "log.who.service"],
  [/^(инструмент|tool)$/, "tool", "log.who.tool"],
];
function logWho(who) {
  const hit = LOG_WHO.find(([re]) => re.test(String(who ?? "")));
  return hit ? { cls: hit[1], key: hit[2] } : null;
}
async function openLog(key, title) {
  const [kind, ...rest] = key.split(":");
  const dialog = h("dialog", { class: "log-dialog" });
  const body = h("div", { class: "log-body" }, t("common.loading"));
  const load = async () => {
    try {
      const log = await api("GET", `/api/logs/${kind}/${encodeURIComponent(rest.join(":"))}`);
      if (!log.available) { body.replaceChildren(h("p", { class: "muted" }, log.reason)); return; }
      if (log.entries.length === 0) { body.replaceChildren(h("p", { class: "muted" }, t("log.empty"))); return; }
      body.replaceChildren(h("ol", { class: "log-lines" }, log.entries.map((e) => {
        const who = logWho(e.who);
        return h("li", { class: `who-${who?.cls ?? "tool"}` },
          h("time", {}, e.at ? clock(e.at) : ""), h("b", {}, who ? t(who.key) : e.who), h("span", {}, e.text));
      })));
      body.scrollTop = body.scrollHeight;
    } catch (error) { body.replaceChildren(h("p", { class: "callout danger" }, error.message)); }
  };
  dialog.append(
    h("div", { class: "log-head" }, h("strong", {}, t("log.title", { name: title })),
      h("span", { class: "actions" }, h("button", { class: "small", type: "button", onclick: load }, t("common.refresh")),
        h("button", { class: "small", type: "button", onclick: () => dialog.close() }, t("common.close")))),
    h("p", { class: "hint" }, t("log.hint")), body);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  await load();
}

/**
 * Блок «Сейчас» на странице агента обновляется по опросу статуса. Чтобы страница не
 * прыгала и кнопки ниже не уезжали из-под курсора: тот же вид — не трогаем; человек
 * работает внутри блока (выбирает модель) — не трогаем; иначе меняем, не давая блоку
 * стать ниже прежнего, пока человек на странице.
 */
function replaceLiveBlock(old, next) {
  if (old.contains(document.activeElement) && document.activeElement !== document.body) return false;
  next.style.minHeight = old.style.minHeight;
  if (old.outerHTML === next.outerHTML) return false;
  const floor = Math.max(old.offsetHeight, parseFloat(old.style.minHeight) || 0);
  if (floor) next.style.minHeight = `${floor}px`;
  PageParts.replace(old, next);
  return true;
}

function agentLiveBlock(key) {
  const entry = fleetAgent(key);
  const agent = state.agents.find((a) => a.key === key);
  const running = fleet?.supervisor.running;
  // Модель здесь не выбирается: выбор один — в «Основном» (agentSettingsCard).
  const log = h("button", { class: "small", type: "button", "data-act": "log", onclick: () => openLog(key, agent?.purpose ?? key) }, t("log.title_short"));
  return h("div", { class: "card live", id: "agent-live", "data-key": key },
    h("h2", {}, t("agent.live.title")),
    h("div", { class: "row" }, statusBadge(entry, { stale: !running }),
      h("span", { class: "muted" }, [sinceText(entry), entry?.lastActivity ? t("agent.live.last_message", { ago: ago(entry.lastActivity) }) : ""].filter(Boolean).join(" · "))),
    entry && stateOf(entry.state)?.hint ? h("p", { class: "hint" }, AgentDash.stateHint(stateOf(entry.state), agent)) : null,
    running ? h("div", { class: "actions" }, ...cardActions(entry, agent && !agent.enabled),
      AgentDash.wakeOffered(entry, engineCaps(agent?.engine)) ? actionButton("wake", key) : null, log) :
      [h("p", { class: "hint" }, fleet?.supervisor.message ?? ""), h("div", { class: "actions" }, log)]);
}

/** «Память»: агент со всеми своими процессами, крупные — первыми; номера и команды — под «Подробнее». */
// Набор процессов тот же — цифры меняются на месте (applyMemory): выделение в командах и
// прокрутка не сбрасываются; новый или ушедший процесс — блок собирается заново.
function memoryLead(mine) { return t("mem.lead", { total: memText(mine.mb) ?? "—", count: mine.processes.length, seconds: MEMORY_SECONDS }); }
function memorySignature(key) {
  const mine = AgentMemory.agentMemory(memory, key);
  return !memory ? "loading" : memory.unavailable ? "unavailable" : (mine?.processes ?? []).map((p) => p.pid).sort((a, b) => a - b).join(",");
}
function agentMemoryBlock(key) {
  const mine = AgentMemory.agentMemory(memory, key);
  const list = mine?.processes ?? [];
  let body;
  if (!memory) body = h("p", { class: "hint" }, t("mem.loading"));
  else if (memory.unavailable) body = h("p", { class: "hint" }, t("mem.unavailable"));
  else if (!list.length) body = h("p", { class: "hint" }, t("mem.none"));
  else {
    // Как считается память и номера с командами — под «Подробнее».
    const details = techDetails(list.map((p) => [t("mem.process_label", { name: p.name || "—", pid: p.pid }), p.command || String(p.pid)]), undefined, `mem:${key}`);
    details.insertBefore(h("p", { class: "hint" }, AgentMemory.metricHint(memory)), details.querySelector("dl"));
    body = [h("p", { class: "mem-lead" }, memoryLead(mine)),
      h("ul", { class: "mem-list" }, list.map((p) => h("li", {}, h("span", { class: "mem-name" }, p.name || "—"), h("span", { class: "mem-mb", "data-mem-pid": String(p.pid) }, memText(p.mb) ?? "—")))),
      details];
  }
  return h("div", { class: "card", id: "agent-mem", "data-key": key, "data-sig": memorySignature(key) }, h("h2", {}, t("mem.title")), body);
}
/** Новый отчёт на странице агента: тот же набор процессов — цифры на месте, иначе блок заново. */
function refreshMemoryBlock(block) {
  if (block.dataset.sig !== memorySignature(block.dataset.key)) { replaceLiveBlock(block, agentMemoryBlock(block.dataset.key)); return; }
  const mine = AgentMemory.agentMemory(memory, block.dataset.key);
  if (!mine?.processes.length) return;
  setText(block.querySelector(".mem-lead"), memoryLead(mine));
  for (const p of mine.processes) {
    const cell = block.querySelector(`[data-mem-pid="${p.pid}"]`);
    if (cell) setText(cell, memText(p.mb) ?? "—");
  }
}

// --- Агент ------------------------------------------------------------------

function modelSelect(value, name = "defaultModel", engine = "claude") {
  const list = modelsFor(engine);
  // Модель вне списка (кэш Codex обновился, прошлая модель Claude, модель из реестра) — тоже
  // вариант со своей подписью: иначе поле было бы пустым, а форма молча подменила бы её первой
  // из списка при сохранении.
  const options = list.some((m) => m.id === value) || !value ? list : [{ id: value, label: modelLabel(value, engine) }, ...list];
  return h("select", { name }, options.map((m) => h("option", { value: m.id, selected: m.id === value }, m.label)));
}

/**
 * «Насколько тщательно думать» — по шкале движка (engines.json, efforts); нет шкалы (модель этой
 * машины, DeepSeek) — поля нет. У движка без своего умолчания (Claude) первый вариант — «По
 * умолчанию»: тогда лаунчер флага не передаёт.
 */
function effortField(agent) {
  const caps = engineCaps(agent.engine || "codex");
  const efforts = caps?.efforts ?? [];
  if (!efforts.length) return null;
  const free = caps.defaultEffort === null;
  const options = free ? ["", ...efforts] : efforts;
  const labels = { ...effortLabels(), ...(free ? { "": t("agent.effort_default") } : {}) };
  return field(t("agent.effort"), optionSelect("effort", options, labels, agent.effort || caps.defaultEffort || ""), free ? t("agent.effort_hint") : undefined);
}

/** Поля агента Codex: как он думает. */
function codexRunFields(agent) {
  return [
    h("div", { class: "two" },
      effortField(agent),
      field(t("codex.approvals"), optionSelect("approvalPolicy", state.codex.approvalPolicies, approvalLabels(), agent.approvalPolicy || "never"))),
  ];
}

/** Поля агента Codex: что ему можно — песочница и есть изоляция проектов. */
function codexIsolationFields(agent) {
  return [
    field(t("codex.sandbox"), optionSelect("sandbox", state.codex.sandboxes, sandboxLabels(), agent.sandbox || "workspace-write"),
      t("codex.sandbox_hint")),
    checkbox("networkAccess", agent.networkAccess === true, t("codex.network"), t("codex.network_hint")),
    checkbox("allowNoIsolation", agent.allowNoIsolation === true, t("codex.allow_no_isolation"),
      t("codex.allow_no_isolation_hint")),
  ];
}

/** Все поля агента Codex — форма заведения. На странице агента они разнесены по карточкам. */
function codexFields(agent) {
  return [...codexRunFields(agent), ...codexIsolationFields(agent)];
}

/** Не поднимется из-за изоляции: без песочницы и без разрешения, или проверка при старте не прошла. */
function codexIsolationBlocked(agent) {
  const noSandbox = state.projects.length > 1 && agent.sandbox === "danger-full-access" && !agent.allowNoIsolation;
  return noSandbox || agent.bridge?.isolation?.ok === false;
}

function codexFieldValues(f) {
  return {
    effort: f.get("effort") ?? undefined, sandbox: f.get("sandbox"), approvalPolicy: f.get("approvalPolicy"),
    networkAccess: f.get("networkAccess") === "on", allowNoIsolation: f.get("allowNoIsolation") === "on",
  };
}

/** Работа в Chrome владельца (claude --chrome через расширение «Claude»). */
function browserCard(agent) {
  const perChat = agent.chatRouting?.mode === "per-chat";
  const save = async (on, button) => {
    if (on && !confirm(t("browser.enable_confirm"))) return;
    button.disabled = true;
    try {
      await withCode(() => api("PATCH", `/api/agents/${agent.id}`, { browser: on }));
      await refresh(); render();
      toast(t("agent.saved_after_restart"));
    } catch (error) { toast(error.message, true); button.disabled = false; }
  };
  return h("div", { class: "card", id: "agent-browser" }, h("h2", {}, t("browser.title")),
    h("p", { class: "hint" }, t("browser.hint")),
    agent.browser
      ? h("div", { class: "callout" }, h("strong", {}, t("browser.on")), perChat
        ? ` ${t("browser.on_per_chat")}`
        : ` ${t("browser.on_note")}`)
      : null,
    h("div", { class: "actions" }, agent.browser
      ? h("button", { type: "button", onclick: (e) => save(false, e.currentTarget) }, t("browser.disable"))
      : h("button", { type: "button", class: "primary", onclick: (e) => save(true, e.currentTarget) }, t("browser.enable"))));
}

/**
 * Изоляция проекта: что она значит для агента (последствиями, а не терминами) и настройки,
 * которые её задают, — в одной карточке: иначе человек видит проблему («не поднимется, выберите
 * песочницу») и не видит, где её решить.
 */
function codexIsolationCard(agent) {
  const save = async (changes, button) => {
    if (button) button.disabled = true;
    try {
      await withCode(() => api("PATCH", `/api/agents/${agent.id}`, changes));
      await refresh(); render();
      toast(t("agent.saved_next_start"));
    } catch (error) { toast(error.message, true); if (button) button.disabled = false; }
  };
  const card = h("form", { class: "card", onsubmit: (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    save({ sandbox: f.get("sandbox"), networkAccess: f.get("networkAccess") === "on", allowNoIsolation: f.get("allowNoIsolation") === "on" }, e.submitter);
  } }, h("h2", {}, t("isolation.title")));
  card.id = "agent-isolation";
  const multi = state.projects.length > 1;
  if (!multi) card.append(h("p", { class: "hint" }, t("isolation.single_project")));
  else if (agent.sandbox === "danger-full-access") {
    card.append(h("div", { class: "callout danger" }, h("strong", {}, agent.allowNoIsolation ? t("isolation.no_sandbox_allowed_title") : t("isolation.no_sandbox_blocked_title")),
      agent.allowNoIsolation ? t("isolation.no_sandbox_allowed_text") : t("isolation.no_sandbox_blocked_text"),
      agent.allowNoIsolation ? null : h("div", { class: "actions" }, h("button", { type: "button", class: "primary", onclick: (e) => save({ sandbox: "workspace-write" }, e.currentTarget) }, t("isolation.enable_sandbox")))));
  } else {
    // Суть — одной строкой; как именно это устроено — под «Подробнее».
    card.append(h("p", { class: "hint" }, t("isolation.summary")),
      h("details", { class: "tech" }, h("summary", {}, t("common.details")), h("ul", {},
        h("li", {}, t("isolation.rule_write")),
        h("li", {}, t("isolation.rule_tokens")),
        h("li", {}, t("isolation.rule_read")))));
  }
  const check = agent.bridge?.isolation;
  if (check) {
    card.append(check.ok
      ? h("p", { class: "hint" }, t("isolation.check_ok", { count: check.checked }))
      : h("div", { class: "callout danger" }, h("strong", {}, t("isolation.check_failed")), t("isolation.check_failed_text"),
        // Чинится новым запуском; технические подробности — свёрнуты.
        fleet?.supervisor.running ? h("div", { class: "actions" }, actionButton(isAlive(fleetAgent(agent.key)) ? "restart" : "start", agent.key, { primary: true })) : null,
        h("details", {}, h("summary", {}, t("isolation.check_details")), h("p", { class: "mono" }, check.problems.join("; ")))));
  }
  card.append(...codexIsolationFields(agent), h("div", { class: "actions" }, h("button", {}, t("isolation.save"))));
  return card;
}

/** Как называть движок в «Кто отвечает»: облако — с пометкой «облако». */
function engineTitle(id) {
  return engineCaps(id)?.modelSource === "api" ? t("deepseek.engine_label") : kindLabel(id);
}
/** Что за движок — те же пояснения, что в мастере. */
function engineNote(id) {
  const caps = engineCaps(id);
  if (caps?.modelSource === "api") return t("wizard.engine.deepseek_note", { model: state.deepseek?.label ?? "" });
  if (caps?.modelSource === "installed") {
    const model = state.localModels?.models?.[0]?.label ?? "";
    return model ? `${t("wizard.engine.local_note")} ${t("wizard.engine.local_model", { model })}` : t("wizard.engine.local_note");
  }
  return caps?.harness === "codex" ? t("wizard.engine.codex_note") : t("wizard.engine.claude_note");
}
/** Модель по умолчанию у движка: та, что стоит (эта машина), выбранная в настройках (DeepSeek) или из таблицы. */
function engineDefaultModel(id) {
  const source = engineCaps(id)?.modelSource;
  if (source === "installed") return state.localModels?.models?.[0]?.id ?? "";
  if (source === "api") return state.deepseek?.model ?? "";
  return state.defaultModels?.[id] ?? "";
}

/**
 * «Кто отвечает»: перевести агента на другой движок (POST /api/agents/<id>/engine,
 * console-core/engine-switch.mjs). Варианты — все движки таблицы (AgentDash.engineSwitchTargets);
 * модель этой машины и DeepSeek — с теми же условиями, что в мастере: на Windows — предупреждение
 * и «Понимаю…», DeepSeek — галочка согласия на этого агента. Код 2FA спрашивает withCode.
 */
function engineSwitchCard(agent) {
  const card = h("div", { class: "card", id: "agent-engine", "data-card": "engine" });
  const pick = { engine: "", model: "", localRisk: false, cloudConsent: false, error: "", busy: false };
  LiverUnfinished.own(card, "engine", () => Boolean(pick.engine));
  const windows = state.localModels?.platform === "win32";
  const settings = () => h("a", { href: "#/settings" }, t("nav.settings"));
  const choose = (id) => {
    if (pick.engine === id) return;
    Object.assign(pick, { engine: id, model: engineDefaultModel(id), localRisk: false, cloudConsent: false, error: "" });
    draw();
  };
  const submit = async () => {
    const problem = AgentDash.engineSwitchProblem(pick, { localNeedsConsent: windows, accounts });
    if (problem) { pick.error = problem; draw(); return; }
    if (!confirm(t("agent.engine.confirm", { name: agent.purpose, target: engineTitle(pick.engine) }))) return;
    pick.busy = true; pick.error = ""; draw();
    try {
      const body = { engine: pick.engine, model: pick.model, ...(engineCaps(pick.engine)?.modelSource === "api" ? { consent: pick.cloudConsent === true } : {}) };
      const result = await withCode(() => api("POST", `/api/agents/${agent.id}/engine`, body));
      await refresh(); render(); toast(result.message);
    } catch (error) {
      pick.busy = false; pick.error = error.message; draw();
      toast(error.message, true);
    }
  };
  function details() {
    if (!pick.engine) return [];
    const caps = engineCaps(pick.engine);
    const model = modelSelect(pick.model, "model", pick.engine);
    model.addEventListener("change", (e) => { pick.model = e.target.value; });
    if (!pick.model) pick.model = model.value;
    const box = (key, field, text) => h("label", { class: "wz-consent", "data-consent": key },
      h("input", { type: "checkbox", checked: pick[field] === true, onchange: (e) => { pick[field] = e.target.checked; pick.error = ""; } }), ` ${text}`);
    return [
      field(t("agent.engine.model"), model),
      caps?.modelSource === "api" ? h("p", { class: "wz-warn", "data-warn": "cloud" }, t("deepseek.consent.agent_text")) : null,
      caps?.modelSource === "api" ? box("cloud", "cloudConsent", t("deepseek.consent.agent_box")) : null,
      caps?.modelServer && windows ? h("p", { class: "wz-warn", "data-warn": "windows" }, t(caps.modelSource === "api" ? "deepseek.windows.wizard" : "local.windows.wizard")) : null,
      caps?.modelServer && windows ? box("windows", "localRisk", t("local.windows.consent")) : null,
    ];
  }
  function draw() {
    const targets = AgentDash.engineSwitchTargets(agent.engine, { localModels: state.localModels, deepseek: state.deepseek });
    const open = targets.filter((x) => x.available);
    card.replaceChildren(...[
      h("h2", {}, t("agent.engine.title")),
      h("p", { class: "hint" }, t("agent.engine.hint", { engine: engineTitle(agent.engine) })),
      h("p", { class: "hint", "data-engine": "carry" }, t("agent.engine.carry", { messages: state.handoverMessages ?? 30 })),
      h("div", { class: "wz-label" }, t("agent.engine.pick")),
      h("div", { class: "choices", role: "radiogroup", "aria-label": t("agent.engine.pick") },
        open.map((x) => choice({ selected: pick.engine === x.id, title: engineTitle(x.id), note: engineNote(x.id), onpick: () => choose(x.id) }))),
      ...targets.filter((x) => !x.available).map((x) => h("p", { class: "wz-note", "data-off": x.id }, tNodes(`agent.engine.${x.reason}`, { settings: settings() }))),
      ...details(),
      pick.error ? h("p", { class: "wz-error", role: "alert" }, pick.error) : null,
      h("div", { class: "actions" }, h("button", { type: "button", class: "primary", "data-act": "switch-engine", disabled: pick.busy || !pick.engine, onclick: submit },
        pick.busy ? t("agent.engine.busy") : t("agent.engine.button")),
        // Серая кнопка без пояснения непонятна: пока ничего не выбрано — сказать, что выбрать.
        pick.engine ? null : h("span", { class: "hint", "data-engine": "pick-first" }, t("agent.engine.pick_problem"))),
    ].filter(Boolean));
  }
  draw();
  return card;
}

function projectSelect(value) {
  // Название проекта — на виду, его id — в подсказке варианта.
  return h("select", { name: "project" }, state.projects.map((p) => h("option", { value: p.id, selected: p.id === value, title: p.id }, p.name || p.id)));
}

/**
 * Заголовок страницы агента: название, под ним — проект и подписка. Id, папка агента, движок
 * и id модели не стираются, а лежат под свёрнутым «Подробнее» с «Копировать» (правило владельца).
 */
function agentHead(agent) {
  const project = state.projects.find((p) => p.id === agent.project);
  const tech = techDetails([
    [t("agent.tech.id"), agent.id], [t("agent.tech.folder"), agent.stateDir],
    [t("agent.tech.engine"), agent.engine], [t("agent.tech.model"), agent.model || agent.defaultModel],
  ], t("common.details"), `agent-head:${agent.id}`);
  tech.classList.add("agent-tech");
  return [h("h1", {}, agent.purpose),
    h("p", { class: "lead agent-lead" }, [project?.name || agent.project, engineTitle(agent.engine)].filter(Boolean).join(" · ")), tech];
}

/**
 * Полоса разделов под заголовком: страница длинная (до десятка карточек). Кнопки, а не ссылки:
 * адрес страницы — маршрут (#/agent/<id>), якорь в нём сломал бы его. Раздел без карточки
 * (у движка его нет) в полосу не попадает.
 */
function agentSectionNav(ids) {
  const labels = {
    "agent-live": t("agent.nav.live"), "agent-mem": t("agent.nav.memory"), "agent-settings": t("agent.nav.main"), "agent-isolation": t("agent.nav.isolation"),
    "agent-chats": t("agent.nav.chats"), "agent-browser": t("agent.nav.browser"), "agent-timers": t("agent.nav.timers"),
    "agent-prompt": t("agent.nav.role"), "agent-token": t("agent.nav.bot"), access: t("agent.nav.access"),
    "agent-engine": t("agent.nav.engine"), "agent-danger": t("agent.nav.danger"),
  };
  const nav = h("nav", { class: "sec-nav", "aria-label": t("agent.nav.label") },
    ids.filter((id) => labels[id]).map((id) => h("button", { type: "button", class: "small ghost", "data-to": id,
      onclick: () => document.getElementById(id)?.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }) }, labels[id])));
  // Полоса переносится на вторую и третью строку при любой ширине: её высота — в --sec-nav-h,
  // от неё отступ карточки при прокрутке (scroll-margin-top, style.css). Полоса на странице одна:
  // прежнюю наблюдать незачем.
  secNavObserver.disconnect();
  secNavObserver.observe(nav);
  return nav;
}
const secNavObserver = new ResizeObserver((entries) => {
  const box = entries.at(-1)?.borderBoxSize?.[0];
  // Снятая со страницы полоса сообщает высоту 0 — та ничего не значит.
  if (box?.blockSize > 0) document.documentElement.style.setProperty("--sec-nav-h", `${Math.ceil(box.blockSize)}px`);
});

/**
 * «Основное»: название, описание, модель, проект, включён ли. Модель — здесь и только здесь.
 * У Claude она меняется сразу: живого агента действие «model» перезапускает с тем же разговором
 * (panel/launch-all.ps1); у остальных — со следующего запуска. Сохраняет одна кнопка.
 */
function agentSettingsCard(agent) {
  const caps = engineCaps(agent.engine);
  const codex = caps?.harness === "codex";
  const live = caps?.liveModelSwitch === true;
  const current = live ? agent.model || agent.defaultModel : agent.defaultModel;
  const modelHint = caps?.modelSource === "api" ? t("deepseek.here") : caps?.modelServer ? t("local.here")
    : live ? t("agent.model_live_hint") : t("agent.model_next_start");
  return h("form", { class: "card", id: "agent-settings", onsubmit: async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const model = f.get("defaultModel");
    const switchLive = live && model !== current && fleet?.supervisor.running && isAlive(fleetAgent(agent.key));
    const button = e.submitter;
    if (button) button.disabled = true;
    try {
      await withCode(() => api("PATCH", `/api/agents/${agent.id}`, {
        purpose: f.get("purpose"), role: f.get("role"), project: f.get("project"), enabled: f.get("enabled") === "on",
        ...(switchLive || model === current ? {} : { defaultModel: model }),
        ...(f.has("effort") ? { effort: f.get("effort") } : {}),
        ...(codex ? { approvalPolicy: f.get("approvalPolicy") } : {}),
      }));
      const effortChanged = f.has("effort") && f.get("effort") !== (agent.effort ?? "");
      if (switchLive) {
        await runAction("model", agent.key, model);
        // Модель сменилась на ходу, а ступень рассуждения — только со следующего запуска.
        if (effortChanged) toast(t("agent.model_live_effort_next_start"));
      } else toast(codex || effortChanged ? t("agent.saved_next_start") : t("agent.saved"));
      await refresh(); render();
    } catch (error) { toast(error.message, true); if (button) button.disabled = false; }
  } },
  h("h2", {}, t("agent.main.title")),
  h("div", { class: "two" },
    field(t("agent.name"), h("input", { name: "purpose", value: agent.purpose, required: true })),
    field(t("agent.role_short"), h("input", { name: "role", value: agent.role }))),
  h("div", { class: "two" },
    field(t("agent.model"), modelSelect(current, "defaultModel", agent.engine), modelHint),
    field(t("dash.col.project"), projectSelect(agent.project), t("agent.project_hint"))),
  checkbox("enabled", agent.enabled, t("agent.enabled"), t("agent.enabled_hint")),
  codex ? codexRunFields(agent) : effortField(agent),
  h("div", { class: "actions" }, h("button", { class: "primary" }, t("common.save"))));
}

/** «Роль агента»: инструкция, которую агент читает при запуске; «Сохранить и перезапустить» — чтобы заработала сразу. */
function agentPromptCard(agent, prompt) {
  const box = h("textarea", { name: "prompt", spellcheck: "false" });
  box.value = prompt;
  const save = async (restart, button) => {
    button.disabled = true;
    const accepted = LiverUnfinished.sent(box);   // страница после сохранения остаётся та же
    const prompt = box.value;
    try {
      await withCode(() => api("PUT", `/api/agents/${agent.id}/prompt`, { prompt }), "guard.instruct_code_prompt");
      accepted();
      // Перезапуск — только живому: остановленного «Сохранить и перезапустить» не поднимает.
      // Не перезапустили — сказать почему: служба не работает или агент и так не запущен.
      const alive = isAlive(fleetAgent(agent.key));
      if (restart && fleet?.supervisor.running && alive) await runAction("restart", agent.key);
      else if (restart && !fleet?.supervisor.running) toast(t("agent.prompt.saved_no_service"), true);
      else if (restart && !alive) toast(t("agent.prompt.saved_not_running"));
      else toast(t("agent.prompt.saved"));
    } catch (error) { toast(error.message, true); }
    finally { button.disabled = false; }
  };
  return h("form", { class: "card", id: "agent-prompt", onsubmit: (e) => { e.preventDefault(); save(false, e.submitter ?? e.target.querySelector("button")); } },
    h("h2", {}, t("agent.prompt.title")), h("p", { class: "hint" }, t("agent.prompt.hint")), box,
    h("div", { class: "actions" }, h("button", { class: "primary" }, t("agent.prompt.save")),
      h("button", { type: "button", "data-act": "save-restart", onclick: (e) => save(true, e.currentTarget) }, t("agent.prompt.save_restart"))));
}

/**
 * «Бот Telegram»: через какого бота агент отвечает (@имя — getMe по сохранённому токену,
 * GET /api/agents/<id>/bot), «Заменить бота». Поле токена — под свёрнутым «Заменить токен»;
 * токена нет — поле на виду и одна кнопка «Подключить бота».
 */
function agentTokenCard(agent, bot) {
  const input = h("input", { type: "password", name: "token", autocomplete: "off", spellcheck: "false", placeholder: "123456789:AA…" });
  const who = h("p", { class: "bot-who", "data-bot": "" }, agent.tokenSet ? t("agent.token.bot_set") : t("agent.token.missing_hint"));
  const submit = h("button", { class: agent.tokenSet ? "" : "primary" }, agent.tokenSet ? t("agent.token.replace_bot") : t("agent.token.save"));
  const form = h("form", { class: "card", id: "agent-token", onsubmit: async (e) => {
    e.preventDefault();
    submit.disabled = true;
    try { await withCode(() => api("PUT", `/api/agents/${agent.id}/token`, { token: input.value })); input.value = ""; await refresh(); render(); toast(t("agent.token.saved")); }
    catch (error) { toast(error.message, true); submit.disabled = false; }
  } }, h("h2", {}, t("agent.token.title")), who);
  const fields = [h("div", { class: "inline" }, input, submit), h("p", { class: "hint" }, t("agent.token.set_hint"))];
  if (agent.tokenSet) {
    form.append(h("details", { class: "extra bot-replace" }, h("summary", {}, t("agent.token.replace_token")),
      h("p", { class: "hint" }, t("agent.token.replace_hint")), ...fields));
    // Имя бота — у самого Telegram; нет связи — остаётся «Бот подключён».
    if (bot?.ok && bot.username) {
      const link = h("a", { href: `https://t.me/${encodeURIComponent(bot.username)}`, target: "_blank", rel: "noopener" }, `@${bot.username}`);
      who.replaceChildren(...tNodes("agent.token.bot_is", { bot: link }));
    } else if (bot?.ok === false && bot.error) who.replaceChildren(h("span", { class: "warn" }, bot.error));
  } else form.append(...fields);
  return form;
}

/** «Опасные действия» — последней: убрать агента из панели (файлы остаются на диске). */
function agentDangerCard(agent) {
  return h("div", { class: "card danger-zone", id: "agent-danger" }, h("h2", {}, t("agent.danger.title")),
    h("p", {}, h("strong", {}, t("agent.remove.title"))),
    h("p", { class: "hint" }, t("agent.remove.hint")),
    h("div", { class: "actions" }, h("button", { type: "button", class: "danger", onclick: async () => {
      if (!confirm(t("agent.remove.confirm", { name: agent.purpose }))) return;
      try { await api("DELETE", `/api/agents/${agent.id}`); await refresh(); toast(t("agent.remove.done")); navigate("/"); }
      catch (error) { toast(error.message, true); }
    } }, t("agent.remove.button"))));
}

/** Страница агента как раздел (app.js, SECTIONS): роль — то, без чего её нет, имя бота и таймеры — по готовности. */
function agentSection(id) {
  const agent = state.agents.find((a) => a.id === id);
  const at = (what) => `/api/agents/${encodeURIComponent(id)}/${what}`;
  return { view: () => viewAgent(agent, at), drawn: rerenderLive, needs: agent ? [at("prompt")] : [], extra: agent ? [at("timers"), ...(agent.tokenSet ? [at("bot")] : [])] : [] };
}

function viewAgent(agent, at) {
  if (!agent) return [h("p", {}, `${t("agent.not_found")} `, h("a", { href: "#/" }, t("agent.to_overview")))];
  const { part, waiting } = PageParts;
  const role = known(at("prompt")), timers = known(at("timers")), bot = known(at("bot"));
  const codex = engineCaps(agent.engine)?.harness === "codex";
  // Всё общее, что берут карточки: модели и движки, проекты, защита кодом; живое состояние — только чатам и доступу.
  const { timers: _, computer, agents, ...rest } = state;
  const shared = settled(rest);
  const entry = fleetAgent(agent.key);
  const card = (name, build, ...about) => part(name, [agent, shared, ...about], build);
  const settings = card("agent-settings", () => agentSettingsCard(agent), fleet?.supervisor.running);
  const extras = [...(codex ? [card("agent-isolation", () => codexIsolationCard(agent))] : []),
    ...(engineCaps(agent.engine)?.groups ? [card("agent-chats", () => chatsCard(agent), entry?.chats, fleet?.supervisor.running)] : []), ...(codex ? [] : [card("agent-browser", () => browserCard(agent))])];
  // «Сейчас» и «Память» обновляют себя сами (rerenderLive, applyMemory).
  const live = [part("agent-live", agent.key, () => agentLiveBlock(agent.key)), part("agent-mem", agent.key, () => agentMemoryBlock(agent.key))];
  // Изоляция, из-за которой агент не стартует, — первое, что нужно человеку: сразу под «Сейчас».
  const top = codex && codexIsolationBlocked(agent) ? [...live, extras[0], settings, ...extras.slice(1)] : [...live, settings, ...extras];
  // «Кто отвечает»: тот же бот, люди, роль и история чата; разговор начинается заново.
  const cards = [...top,
    timers || askErrors.has(at("timers")) ? card("agent-timers", () => timersCard(agent, at("timers")), timers, fleet?.supervisor.running) : waiting("agent-timers", t("nav.timers")),
    role ? card("agent-prompt", () => agentPromptCard(agent, role.prompt), role) : waiting("agent-prompt", t("agent.prompt.title"), 8),
    card("agent-token", () => agentTokenCard(agent, bot), bot), card("access", () => accessCard(agent), (entry?.chats ?? []).map((chat) => [chat.key, chat.label])),
    card("agent-engine", () => engineSwitchCard(agent)), card("agent-danger", () => agentDangerCard(agent))];
  return [card("back", overviewBackLink), ...agentHead(agent).map((node, i) => card(`head${i}`, () => node)), part("nav", cards.map(({ name }) => name), () => agentSectionNav(cards.map(({ name }) => name))), ...cards];
}

// --- Таймеры панели -------------------------------------------------------------
// Страница «Таймеры», блок на странице агента, окно таймера и «Расписание» — timers.js.

/**
 * Имена людей доступа, которые панель знает: свой id владельца — «Вы», остальные — подпись их
 * лички с ботом у «сессии на чат» (чат dm-<id>, подпись — @имя из Telegram). Неизвестный — только id.
 */
function knownPeople(agent) {
  const names = new Map();
  for (const chat of fleetAgent(agent.key)?.chats ?? []) {
    const m = /^dm-(\d+)$/.exec(String(chat.key ?? ""));
    // Роутер помнит у лички имя пользователя Telegram без «@» (router.mjs, labels).
    if (m && chat.label) names.set(m[1], String(chat.label).startsWith("@") ? String(chat.label) : `@${chat.label}`);
  }
  if (state.guard?.ownerUserId) names.set(String(state.guard.ownerUserId), t("access.you_name"));
  return names;
}

function accessCard(agent) {
  const card = h("div", { class: "card", id: "access" });
  const draw = (access) => {
    card.replaceChildren();
    card.append(h("h2", {}, t("access.title")));
    if (!access.ok) { card.append(h("div", { class: "callout danger" }, access.error)); return; }
    card.append(h("div", { class: "callout" }, h("strong", {}, t("access.full_rights")),
      t("access.full_rights_text")));
    const risks = new Set(access.risks ?? []);
    for (const warning of access.warnings) card.append(h("div", { class: risks.has(warning) ? "callout danger" : "callout" }, warning));

    const call = async (method, path, body) => {
      try {
        draw(await withCode(() => api(method, `/api/agents/${agent.id}/access${path}`, body)));
        await refresh();
        if (state.guard.enrolled) toast(t("access.saved"));
      }
      catch (error) { toast(error.message, true); await refresh().then(() => draw(state.agents.find((a) => a.id === agent.id)?.access ?? access)).catch(() => {}); }
    };

    // Второй фактор: без него список не меняется, а изменение в обход панели
    // показывается здесь с выбором «одобрить» (код) или «отменить» (без кода).
    const guard = access.guard;
    if (!state.guard.enrolled) {
      card.append(h("div", { class: "callout danger banner" }, h("div", { class: "banner-text" }, h("strong", {}, t("access.no_guard_title")),
        h("span", {}, t("access.no_guard_text")), guardCliDetails()), enrollButton()));
    } else if (guard?.approve) {
      // Кнопка «Одобрить» одобряет ровно перечисленное ниже: сервер получает
      // отпечаток показанного и откажет, если с тех пор список изменился.
      const pending = guard.approve.source === "pending";
      const title = pending
        ? t("access.guard.pending")
        : {
          drift: t("access.guard.drift"),
          unapproved: t("access.guard.unapproved"),
          tampered: t("access.guard.tampered"),
          narrowed: t("access.guard.narrowed"),
        }[guard.state];
      const quiet = guard.state === "narrowed" && !pending;
      card.append(h("div", { class: quiet ? "callout" : "callout danger" }, h("strong", {}, title),
        guard.approve.changes.length ? h("ul", {}, guard.approve.changes.map((c) => h("li", {}, c))) : null,
        pending && guard.state === "drift" ? h("p", { class: "hint" }, t("access.guard.also_in_file", { changes: guard.changes.join("; ") })) : null,
        quiet ? null : h("div", { class: "actions" },
          h("button", { type: "button", onclick: () => call("POST", "/approve", { expect: guard.approve.hash }) }, t("access.guard.approve")),
          pending || guard.state === "drift" ? h("button", { type: "button", class: "danger", onclick: () => call("POST", "/revert") }, pending ? t("access.guard.discard") : t("access.guard.revert")) : null)));
    }

    const caps = engineCaps(agent.engine);
    // Политики лички — те, что движок умеет (у Codex нет спаривания).
    const policyLabels = { allowlist: t("access.policy.allowlist"), pairing: t("access.policy.pairing"), disabled: t("access.policy.disabled") };
    const policies = (caps?.dmPolicies ?? []).map((p) => [p, policyLabels[p] ?? p]);
    card.append(field(t("access.dm"), h("select", { onchange: (e) => call("PUT", "/dm-policy", { policy: e.target.value }) },
      policies.map(([v, label]) => h("option", { value: v, selected: v === access.dmPolicy }, label))),
      caps?.pairing ? null : t("access.dm_codex_hint")));

    // Свой id владельца (задан при включении защиты) подставляется, пока в списке никого нет.
    const ownerId = state.guard?.ownerUserId && !access.allowFrom.length ? state.guard.ownerUserId : "";
    const userInput = h("input", { name: "userId", placeholder: t("access.user_placeholder"), inputmode: "numeric", value: ownerId });
    const names = knownPeople(agent);
    const addUser = () => {
      const userId = userInput.value.trim();
      // Не число — сказать словами сразу, не спрашивая код и сервер.
      if (!AgentDash.isTelegramId(userId)) { toast(t("wizard.problem.user_digits"), true); return; }
      call("POST", "/users", { userId });
    };
    card.append(h("label", {}, t("access.dm_allowed")),
      // Человек — именем, когда оно известно («Вы», «@имя» из его лички с ботом); id — рядом, приглушённо.
      h("div", { class: "chips people" }, access.allowFrom.length ? access.allowFrom.map((u) => h("span", { class: "chip person", title: u },
        names.get(u) ? [h("span", { class: "person-name" }, names.get(u)), " ", h("span", { class: "person-id" }, u)] : u,
        h("button", { type: "button", title: t("access.remove_user"), "aria-label": `${t("access.remove_user")}: ${names.get(u) ?? u}`, onclick: () => call("DELETE", `/users/${u}`) }, "×"))) : h("span", { class: "hint" }, t("access.nobody"))),
      h("div", { class: "inline", style: "margin:8px 0 4px" }, userInput,
        h("button", { type: "button", "data-act": "add-user", onclick: addUser }, t("access.add"))),
      h("p", { class: "hint", style: "margin:0 0 18px" }, t("access.userinfobot")));

    // Движок без групп (Codex) — дальше рисовать нечего.
    if (!caps?.groups) {
      if (access.pendingCount) card.append(h("p", { class: "hint" }, t("access.pending_pairings", { count: access.pendingCount })));
      return;
    }
    card.append(h("label", {}, t("access.groups")));
    // Режим приватности бота: в группе он видит только упоминания и ответы на свои сообщения.
    if (agent.bridge?.groupPrivacy && access.groups.length) card.append(h("p", { class: "hint" }, t("access.group.privacy_mode")));
    // Группа на паузе петли ботов (мост Codex): ответы агента туда не уходят — сказать почему.
    for (const p of agent.bridge?.groupPauses ?? []) {
      card.append(h("p", { class: "callout" }, t("access.group.loop_paused", { chat: p.chat }),
        p.droppedAt ? ` ${t("access.group.loop_dropped", { at: new Date(p.droppedAt).toLocaleString(uiLocale()) })}` : ""));
    }
    if (access.groups.length) {
      card.append(h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, t("access.group.number")), h("th", {}, t("access.group.mention_only")), h("th", {}, t("access.group.who_commands")), h("th", {}))),
        h("tbody", {}, access.groups.map((g) => h("tr", {},
          h("td", { class: "mono" }, g.id),
          h("td", {}, g.requireMention ? t("common.yes") : h("span", { class: "pill danger" }, t("common.no"))),
          h("td", { class: "mono" }, g.allowFrom.length ? g.allowFrom.join(", ") : h("span", { class: "pill danger" }, t("access.group.anyone"))),
          h("td", {}, h("button", { type: "button", class: "small danger", onclick: () => call("DELETE", `/groups/${g.id}`) }, t("common.remove"))))))));
    } else card.append(h("p", { class: "hint" }, t("access.no_groups")));
    // Группы, где бот есть, но их нет в списке (console-core/seen-groups.mjs; отмечает тот, кто
    // слушает Telegram за агента, у любого движка). «Разрешить» — то же добавление группы, что и
    // форма ниже («только по упоминанию», командуют те же, что в личке), и тоже под код 2FA.
    if (access.seenGroups?.length) {
      card.append(h("label", {}, t("access.seen.title")), h("p", { class: "hint" }, t("access.seen.hint")),
        h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, t("access.seen.group")), h("th", {}, t("access.group.number")), h("th", {}, t("access.seen.last")), h("th", {}))),
          h("tbody", {}, access.seenGroups.map((g) => h("tr", {},
            h("td", {}, g.title || "—"),
            h("td", { class: "mono" }, g.id),
            h("td", {}, new Date(g.lastSeen).toLocaleString(uiLocale())),
            h("td", {}, h("button", { type: "button", class: "small", disabled: !state.guard.enrolled, onclick: () => call("PUT", `/groups/${encodeURIComponent(g.id)}`, { requireMention: true }) }, t("access.seen.allow"))))))));
    }
    // Агент Claude в общем режиме: группы делят сессию с личкой владельца — посоветовать
    // «сессию на чат» (пометки таймеров и писем — не граница, docs/БЕЗОПАСНОСТЬ.md).
    // Что в общем режиме бывает с таймерами, письмами и расписаниями при сообщениях группы — по
    // движку (engines.json, sharedGroupOrders): у Claude — пометка, у моста Codex — отказ.
    if (caps?.perChat === true && agent.chatRouting?.mode !== "per-chat") card.append(h("p", { class: "hint" }, t(caps.sharedGroupOrders === "refuse" ? "access.group.shared_hint_refuse" : "access.group.shared_hint")));

    const groupId = h("input", { placeholder: t("access.group.id_placeholder") });
    const groupUsers = h("input", { placeholder: t("access.group.users_placeholder") });
    const mention = h("input", { type: "checkbox", checked: true, style: "width:auto;margin-right:6px" });
    // Группу проще разрешить из списка выше (бот её уже видел); вписать номер руками — под «Дополнительно».
    card.append(h("details", { class: "extra group-manual" }, h("summary", {}, t("access.group.manual")),
      h("div", { class: "callout", style: "margin-top:10px" }, h("strong", {}, t("access.group.warn_title")),
        // Подтверждения «yes <код>» в чате — только у движка, где они есть (engines.json,
        // groupTextApprovals); у моста Codex риск группы — просьбы участников. Простыми словами —
        // на виду, как это устроено технически — в подсказке.
        h("span", { title: caps?.groupTextApprovals ? t("access.group.warn_text_tech") : null }, t(caps?.groupTextApprovals ? "access.group.warn_text" : "access.group.warn_text_codex")),
        h("ul", {}, h("li", {}, t("access.group.warn_mention")), h("li", {}, t("access.group.warn_trusted")), h("li", {}, t(caps?.groupTextApprovals ? "access.group.warn_dm" : "access.group.warn_per_chat")))),
      field(t("access.group.new"), groupId), field(t("access.group.who_commands_label"), groupUsers),
      h("div", { class: "field" }, h("label", {}, mention, t("access.group.mention_only_label"))),
      h("button", { type: "button", onclick: () => {
        const list = groupUsers.value.split(",").map((s) => s.trim()).filter(Boolean);
        call("PUT", `/groups/${encodeURIComponent(groupId.value.trim())}`, { requireMention: mention.checked, allowFrom: list.length ? list : undefined });
      } }, t("access.group.add"))));
    if (access.pendingCount) card.append(h("p", { class: "hint" }, t("access.pending_pairings", { count: access.pendingCount })));
  };
  draw(agent.access);
  return card;
}

function chatsCard(agent) {
  const routing = agent.chatRouting ?? { mode: "shared", unaddressed: "all" };
  const entry = fleetAgent(agent.key);
  // Режимы — те, что умеет движок (engines.json): у моста Codex «сессии на чат» пока нет.
  const perChatCaps = engineCaps(agent.engine)?.perChat === true;
  const form = h("form", { class: "chat-form", onsubmit: async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      const mode = f.get("mode");
      const switching = mode !== (routing.mode ?? "shared");
      if (switching && !confirm(t("chat.mode_switch_confirm"))) return;
      // Общий режим отдаёт допущенным чатам полную сессию: при 2FA — по коду.
      await withCode(() => api("PATCH", `/api/agents/${agent.id}`, { chatRouting: { mode, unaddressed: f.get("unaddressed") }, ...(switching ? { confirmModeSwitch: true } : {}) }));
      await refresh(); render();
      toast(t("agent.saved_after_restart"));
    } catch (error) { toast(error.message, true); }
  } },
  // Подписи — парами: optionSelect ждёт объект подписей, и массив показывал сырые shared/all.
  // Подписи — словами, у каждого выбора — своя: «Разговоры» и «В группе, если ни к кому не обратились».
  h("div", { class: "two" },
    perChatCaps
      ? field(t("chat.mode_label"), h("select", { name: "mode" }, [["shared", t("chat.mode_shared")], ["per-chat", t("chat.mode_per_chat")]].map(([v, label]) => h("option", { value: v, selected: v === (routing.mode ?? "shared"), title: v }, label))))
      : h("input", { type: "hidden", name: "mode", value: "shared" }),
    field(t("chat.unaddressed_label"), h("select", { name: "unaddressed" }, [["all", t("chat.unaddressed_all")], ["first-responder", t("chat.unaddressed_first")], ["none", t("chat.unaddressed_none")]].map(([v, label]) => h("option", { value: v, selected: v === (routing.unaddressed ?? "all"), title: v }, label))))),
  h("div", { class: "actions" }, h("button", {}, t("common.save"))));
  const chats = entry?.chats ?? [];
  return h("div", { class: "card", id: "agent-chats" }, h("h2", {}, t("chat.title")),
    h("p", { class: "hint" }, routing.mode === "per-chat"
      ? t("chat.hint_per_chat")
      : perChatCaps ? t("chat.hint_shared") : t("chat.hint_shared_only")),
    form,
    routing.mode === "per-chat" ? (chats.length
      ? h("div", { class: "chat-list" }, chats.map((chat) => h("div", { class: "chat-item" },
        h("div", {}, h("b", {}, chatTitle(chat)), " ", statusBadge({ state: chat.state, label: chat.stateLabel }),
          h("span", { class: "hint" }, ` · ${chat.profile === "full" ? t("chat.profile_full") : t("chat.profile_limited")}${chat.queue ? ` · ${t("chat.queue", { count: chat.queue })}` : ""}${chat.lastActivity ? ` · ${ago(chat.lastActivity)}` : ""}`)),
        chat.blocked ? h("p", { class: "hint" }, chat.blocked) : null,
        // Разговор чата — тот же, что во вкладке консоли (chatview.js): и когда агенты открываются в Windows Terminal.
        h("div", { class: "actions" }, h("button", { class: "small", type: "button", onclick: () => window.ChatView.openDialog({ agentId: agent.id, title: t("chatview.title", { name: agent.purpose || agent.id }), key: chat.key }) }, t("chatview.watch")),
          fleet?.supervisor.running ? chatButtons(agent.key, chat) : null))))
      : h("p", { class: "hint" }, t("chat.none")))
      : null);
}
