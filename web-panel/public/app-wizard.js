// Страница панели: новый агент — мастер по шагам (#/new-agent).
"use strict";

// --- Новый агент: мастер по шагам ---------------------------------------------------
// Один вопрос — один экран, а не куча форм в одном. Порядок шагов и
// проверка ответов — в dash.js (AgentDash.wizardProblem), здесь только экраны.
// Черновик живёт в памяти страницы: опрос состояния мастер не перерисовывает, а
// возврат на шаг назад ничего не теряет. Токен бота в черновике — только до создания.
// Подписи — ключами словаря: словарь приходит позже, чем загружается модуль.
const WIZARD_TITLES = {
  engine: "wizard.step.engine", name: "wizard.step.name", project: "wizard.step.project", bot: "wizard.step.bot",
  access: "wizard.step.access", model: "wizard.step.model", review: "wizard.step.review",
};
const wizardTitle = (step) => (WIZARD_TITLES[step] ? t(WIZARD_TITLES[step]) : step);
let wizard = null;
// Черновик живёт в памяти страницы и переживает переход в другой раздел. Начат ли он, говорит его
// содержимое, а не шаг: с любого шага можно вернуться на первый.
LiverUnfinished.page("wizard", () => Boolean(wizard && !wizard.created && JSON.stringify(wizard.draft) !== wizard.blank));

function newWizard(params) {
  const firstProject = params.get("project") || state.projects[0]?.id || "";
  const draft = {
    engine: "", purpose: "", role: "",
    project: firstProject, newProject: state.projects.length === 0, newProjectName: "",
    token: "", tokenCheck: null, users: state.guard?.ownerUserId ?? "", model: "", prompt: "", id: "", codex: {},
  };
  return { step: "engine", created: null, busy: false, promptTouched: false, draft, blank: JSON.stringify(draft) };
}

function wizardCtx() {
  // На Windows агент на модели этой машины — только с галочкой «понимаю» (docs/БЕЗОПАСНОСТЬ.md).
  return { projects: state.projects, accounts, localNeedsConsent: state.localModels?.platform === "win32" };
}

function viewNewAgent() {
  const params = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const restart = params.has("fresh") || params.has("project");
  if (!wizard || restart || wizard.created) wizard = newWizard(params);
  // Параметр одноразовый: иначе любая перерисовка (вход в аккаунт, возврат) сбросила бы черновик.
  if (restart) history.replaceState(null, "", "#/new-agent");
  return [PageParts.part("wizard", [state.projects, state.localModels, state.deepseek, state.models, state.codex], () => {
    const root = h("div", { class: "wz" });
    const draw = () => root.replaceChildren(...wizardScreen(draw));
    draw();
    if (!accounts) refreshAccounts().then(() => { if (wizard?.step === "engine") draw(); }).catch(() => {});
    return root;
  })];
}

function wizardScreen(draw) {
  const { draft } = wizard;
  if (wizard.created) return wizardDone(wizard.created);
  const steps = AgentDash.WIZARD_STEPS;
  const index = steps.indexOf(wizard.step);
  const go = (step) => { wizard.step = step; wizard.error = ""; wizard.flush = null; draw(); window.scrollTo({ top: 0 }); };
  const next = async () => {
    // Вписанное, но не добавленное («Дальше» вместо «Добавить») — не теряется.
    if (wizard.flush && wizard.flush() === false) return;
    const problem = AgentDash.wizardProblem(wizard.step, draft, wizardCtx());
    if (problem) { wizard.error = problem; draw(); return; }
    if (wizard.step === "model" && !wizard.promptTouched) await fillWizardPrompt();
    go(steps[index + 1]);
  };
  const body = { engine: stepEngine, name: stepName, project: stepProject, bot: stepBot, access: stepAccess, model: stepModel, review: stepReview }[wizard.step](draw);
  const last = wizard.step === "review";
  return [
    h("div", { class: "wz-head" },
      h("h1", {}, t("nav.new_agent")),
      h("span", { class: "wz-count" }, t("wizard.step_of", { step: index + 1, total: steps.length }))),
    h("ol", { class: "wz-steps", "aria-label": t("wizard.steps") }, steps.map((s, i) => h("li", { class: i < index ? "done" : i === index ? "current" : "" },
      i < index ? h("button", { type: "button", onclick: () => go(s) }, wizardTitle(s)) : h("span", {}, wizardTitle(s))))),
    h("section", { class: "wz-card" }, ...body,
      wizard.error ? h("p", { class: "wz-error", role: "alert" }, wizard.error) : null,
      h("div", { class: "wz-foot" },
        index > 0 ? h("button", { type: "button", class: "ghost", onclick: () => go(steps[index - 1]) }, `← ${t("wizard.back")}`) : h("a", { class: "wz-cancel", href: "#/", onclick: () => { wizard = null; } }, t("common.cancel")),
        h("div", { class: "grow" }),
        last
          ? h("button", { type: "button", class: "primary big", disabled: wizard.busy, onclick: () => createFromWizard(draw) }, wizard.busy ? t("wizard.creating") : t("wizard.create"))
          : h("button", { type: "button", class: "primary big", onclick: next }, `${t("wizard.next")} →`))),
  ];
}

function wzQuestion(title, text) {
  return [h("h2", { class: "wz-q" }, title), text ? h("p", { class: "wz-text" }, text) : null];
}

/** Карточка выбора: кнопка с ролью radio — вся карточка кликабельна, выбор виден рамкой. */
function choice({ selected, title, note, extra, onpick, disabled, tip, engine }) {
  return h("div", { class: `choice${selected ? " on" : ""}${disabled ? " off" : ""}`, role: "radio", "aria-checked": selected ? "true" : "false", tabindex: "0", title: tip, "data-engine": engine,
    onclick: () => onpick(), onkeydown: (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); onpick(); } } },
  h("span", { class: "choice-dot", "aria-hidden": "true" }),
  h("span", { class: "choice-body" }, h("b", {}, title), note ? h("span", { class: "choice-note" }, note) : null, extra ?? null));
}

/** Имя папки из полного пути (последняя часть, и для «C:\\…» и для «/…»). */
function folderName(path) { return String(path ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || String(path ?? ""); }

/** Подписка с заглавной: «max» → «Max». */
function planName(plan) { return String(plan).charAt(0).toUpperCase() + String(plan).slice(1); }

function accountLine(kind, draw) {
  const acc = accounts?.[kind];
  if (!accounts) return h("span", { class: "choice-status" }, t("wizard.account_checking"));
  if (kind === "codex" && acc?.available === false) return h("span", { class: "choice-status warn" }, t("wizard.codex_missing"));
  if (acc?.connected) return h("span", { class: "choice-status ok" }, `✓ ${acc.plan ? t("account.connected_plan", { plan: planName(acc.plan) }) : t("account.connected")}`);
  return h("span", { class: "choice-status" }, h("span", { class: "warn" }, t("account.not_connected")), " ",
    h("button", { type: "button", class: "small primary", onclick: (e) => { e.stopPropagation(); connectAccount(kind, draw); } }, kind === "codex" ? t("account.connect_chatgpt") : t("account.connect_claude")));
}

function stepEngine(draw) {
  // Выбранное раньше, а с тех пор выключенное в «Настройках», выбранным не остаётся.
  if ({ local: !state.localModels?.enabled, deepseek: !state.deepseek?.enabled }[wizard.draft.engine]) { wizard.draft.engine = ""; wizard.draft.model = ""; }
  const pick = (engine) => { if (wizard.draft.engine !== engine) { wizard.draft.engine = engine; wizard.draft.model = ""; } wizard.error = ""; draw(); };
  return [...wzQuestion(t("wizard.engine.title"), t("wizard.engine.text")),
    h("div", { class: "choices", role: "radiogroup" },
      choice({ engine: "claude", selected: wizard.draft.engine === "claude", title: "Claude", note: t("wizard.engine.claude_note"), extra: accountLine("claude", draw), onpick: () => pick("claude") }),
      choice({ engine: "codex", selected: wizard.draft.engine === "codex", title: "ChatGPT", note: t("wizard.engine.codex_note"), extra: accountLine("codex", draw), onpick: () => pick("codex") }),
      // Модель этой машины — выбрать можно только при включённом сервере моделей, DeepSeek — когда
      // в настройках сохранён ключ и дано согласие. Иначе вариант всё равно на месте, того же
      // размера, но неактивный: почему — словами и кнопка прямо к нужной карточке «Настроек».
      // Подсказки под списком владелец не замечал и решил, что этих вариантов больше нет.
      !engineCaps("local") ? null : state.localModels?.enabled ? localChoice(draw, pick)
        : offChoice("local", t("engine.local"), t("wizard.engine.local_note"), "wizard.engine.local_off", "local-models"),
      !engineCaps("deepseek") ? null : state.deepseek?.enabled ? deepseekChoice(draw, pick)
        : offChoice("deepseek", "DeepSeek", t("wizard.engine.deepseek_note_off"), "wizard.engine.deepseek_off", "deepseek"))];
}

/** Вариант, который сейчас выбрать нельзя: виден, но выбора не ставит; кнопка — к карточке «Настроек». */
function offChoice(engine, title, note, whyKey, card) {
  return h("div", { class: "choice off", role: "radio", "aria-checked": "false", "aria-disabled": "true", "data-engine": engine },
    h("span", { class: "choice-dot", "aria-hidden": "true" }),
    h("span", { class: "choice-body" }, h("b", {}, title), h("span", { class: "choice-note" }, note),
      h("span", { class: "choice-status warn" }, t(whyKey)),
      h("span", { class: "actions" }, h("a", { class: "btn small", href: `#/settings?focus=${card}` }, t("wizard.engine.open_settings")))));
}

/** Вариант «DeepSeek»: облако, платно; галочка согласия на этого агента; на Windows — и про чтение файлов. */
function deepseekChoice(draw, pick) {
  const d = wizard.draft;
  const selected = d.engine === "deepseek";
  const stop = { onclick: (e) => e.stopPropagation(), onkeydown: (e) => e.stopPropagation() };
  const windows = wizardCtx().localNeedsConsent;
  return choice({
    engine: "deepseek", selected, title: "DeepSeek", note: t("wizard.engine.deepseek_note", { model: state.deepseek?.label ?? "" }),
    onpick: () => pick("deepseek"),
    extra: selected ? h("div", { class: "wz-local" },
      h("p", { class: "wz-warn", "data-warn": "cloud" }, t("deepseek.consent.agent_text")),
      h("label", { class: "wz-consent", ...stop },
        h("input", { type: "checkbox", name: "cloudConsent", checked: d.cloudConsent === true, onchange: (e) => { d.cloudConsent = e.target.checked; wizard.error = ""; } }),
        ` ${t("deepseek.consent.agent_box")}`),
      windows ? h("p", { class: "wz-warn", "data-warn": "windows" }, t("deepseek.windows.wizard")) : null,
      windows ? h("label", { class: "wz-consent", ...stop },
        h("input", { type: "checkbox", checked: d.localRisk === true, onchange: (e) => { d.localRisk = e.target.checked; wizard.error = ""; } }),
        ` ${t("local.windows.consent")}`) : null) : null,
  });
}

/** Вариант «Модель на этом компьютере»: что умеет и чего нет; на Windows — предупреждение и галочка. */
function localChoice(draw, pick) {
  const d = wizard.draft;
  const limits = engineCaps("local")?.turnLimits ?? {};
  const minutes = [limits.gpuSeconds, limits.cpuSeconds].filter(Number.isFinite).map((sec) => Math.round(sec / 60));
  const model = state.localModels?.models?.[0]?.label ?? "";
  const selected = d.engine === "local";
  const windows = wizardCtx().localNeedsConsent;
  const consent = windows && selected ? h("label", { class: "wz-consent", onclick: (e) => e.stopPropagation(), onkeydown: (e) => e.stopPropagation() },
    h("input", { type: "checkbox", checked: d.localRisk === true, onchange: (e) => { d.localRisk = e.target.checked; wizard.error = ""; } }),
    ` ${t("local.windows.consent")}`) : null;
  return choice({
    engine: "local", selected, title: t("engine.local"), note: model ? `${t("wizard.engine.local_note")} ${t("wizard.engine.local_model", { model })}` : t("wizard.engine.local_note"),
    onpick: () => pick("local"),
    extra: h("div", { class: "wz-local" },
      h("p", { class: "wz-note" }, t("wizard.engine.local_limits", {
        actions: limits.toolCalls ?? 12, messages: limits.telegramMessages ?? 5,
        from: Math.min(...minutes, 3), to: Math.max(...minutes, 5),
      })),
      windows ? h("p", { class: "wz-warn", "data-warn": "windows" }, t("local.windows.wizard")) : null,
      consent),
  });
}

function stepName() {
  const d = wizard.draft;
  const purpose = h("input", { class: "big", value: d.purpose, placeholder: t("wizard.name.placeholder"), maxlength: "60", oninput: (e) => { d.purpose = e.target.value; } });
  const role = h("textarea", { class: "plain", rows: "3", placeholder: t("wizard.name.role_placeholder"), oninput: (e) => { d.role = e.target.value; } });
  role.value = d.role;
  setTimeout(() => purpose.focus(), 0);
  return [...wzQuestion(t("wizard.name.title"), t("wizard.name.text")),
    h("label", { class: "wz-label" }, t("agent.name"), purpose),
    h("label", { class: "wz-label" }, t("wizard.name.role"), h("span", { class: "opt" }, t("wizard.optional")), role)];
}

function stepProject(draw) {
  const d = wizard.draft;
  const nameInput = h("input", { value: d.newProjectName, placeholder: t("project.name_placeholder"), oninput: (e) => { d.newProjectName = e.target.value; } });
  const pick = (id) => { d.project = id; d.newProject = false; wizard.error = ""; draw(); };
  return [...wzQuestion(t("wizard.project.title"), t("wizard.project.text")),
    h("div", { class: "choices", role: "radiogroup" },
      // Папка — именем, полный путь — в подсказке (правило владельца: пути с глаз долой).
      ...state.projects.map((p) => choice({ selected: !d.newProject && d.project === p.id, title: p.name, tip: p.workDir,
        note: [p.agentCount ? t("wizard.project.agents", { count: p.agentCount }) : "", p.workDir ? t("wizard.project.folder", { folder: folderName(p.workDir) }) : ""].filter(Boolean).join(" · "), onpick: () => pick(p.id) })),
      choice({ selected: d.newProject, title: t("project.new"), note: t("wizard.project.new_note"), onpick: () => { d.newProject = true; wizard.error = ""; draw(); setTimeout(() => nameInput.focus(), 0); },
        extra: d.newProject ? h("label", { class: "wz-label inset", onclick: (e) => e.stopPropagation() }, t("wizard.project.name"), nameInput) : null }))];
}

function stepBot(draw) {
  const d = wizard.draft;
  const status = h("p", { class: "wz-check" });
  const show = () => {
    const c = d.tokenCheck;
    status.className = `wz-check${c?.ok === false ? " bad" : c?.ok ? " ok" : ""}`;
    status.textContent = !c ? "" : c.pending ? t("wizard.bot.checking") : c.ok === false ? c.error
      : c.unchecked ? t("wizard.bot.unchecked")
      : `✓ ${c.name ? t("wizard.bot.found_named", { username: c.username, name: c.name }) : t("wizard.bot.found", { username: c.username })}`;
  };
  let timer = 0;
  const token = h("input", { class: "big mono", type: "password", autocomplete: "off", spellcheck: "false", value: d.token, placeholder: "123456789:AAH…",
    oninput: (e) => {
      d.token = e.target.value.trim(); d.tokenCheck = null; show(); clearTimeout(timer);
      if (!/^\d{5,12}:[A-Za-z0-9_-]{30,}$/.test(d.token)) return;
      timer = setTimeout(async () => {
        const asked = d.token;
        d.tokenCheck = { pending: true }; show();
        try { const r = await api("POST", "/api/telegram/check-token", { token: asked }); if (d.token === asked) { d.tokenCheck = r; show(); } }
        catch (error) { d.tokenCheck = null; status.textContent = error.message; }
      }, 400);
    } });
  const reveal = h("button", { type: "button", class: "small ghost", onclick: () => { token.type = token.type === "password" ? "text" : "password"; reveal.textContent = token.type === "password" ? t("wizard.bot.show") : t("wizard.bot.hide"); } }, t("wizard.bot.show"));
  show();
  void draw;
  return [...wzQuestion(t("wizard.bot.title"), t("wizard.bot.text")),
    h("ol", { class: "wz-howto" },
      h("li", {}, tNodes("wizard.bot.step_open", { bot: botFatherLink() })),
      h("li", {}, tNodes("wizard.bot.step_newbot", { cmd: h("code", {}, "/newbot") })),
      h("li", {}, tNodes("wizard.bot.step_name", { suffix: h("code", {}, "bot"), example: h("code", {}, "my_helper_bot") })),
      h("li", {}, tNodes("wizard.bot.step_token", { token: h("code", {}, "123456789:AAH…") }))),
    h("label", { class: "wz-label" }, t("wizard.bot.token_label"), h("span", { class: "inline" }, token, reveal)),
    status,
    h("p", { class: "wz-note" }, t("wizard.bot.note"))];
}

/**
 * Шаг «Кто пишет»: люди — плашками. Свой id владельца (задан при включении защиты) — плашка
 * «Вы (42)»; другие добавляются по Telegram id полем и «Добавить» (или Enter), × убирает.
 * Черновик держит список строкой через запятую — как и раньше (AgentDash.wizardUsers).
 */
function stepAccess(draw) {
  const d = wizard.draft;
  const own = String(state.guard?.ownerUserId ?? "");
  const list = AgentDash.wizardUsers(d.users);
  const set = (next) => { d.users = next.join(", "); wizard.error = ""; draw(); };
  const input = h("input", { class: "big mono", inputmode: "numeric", placeholder: "123456789", "aria-label": t("wizard.access.add_label") });
  // Вставленный список («1234, 5678» или через пробел) — все id разом; хоть один не id — ошибка, ничего не добавлено.
  const add = () => {
    const values = AgentDash.wizardUsers(input.value);
    if (!values.length) return true;
    if (!values.every(AgentDash.isTelegramId)) { wizard.error = t("wizard.problem.user_digits"); draw(); return false; }
    set([...new Set([...list, ...values])]);
    return true;
  };
  wizard.flush = add;
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(); } });
  const chip = (u) => h("span", { class: "chip person" }, u === own ? t("access.you_chip", { id: u }) : u,
    h("button", { type: "button", title: t("access.remove_user"), "aria-label": `${t("access.remove_user")}: ${u}`, onclick: () => set(list.filter((x) => x !== u)) }, "×"));
  return [...wzQuestion(t("wizard.access.title"), own && list.includes(own) ? t("wizard.access.text_own") : t("wizard.access.text")),
    h("div", { class: "chips people wz-users" }, list.length ? list.map(chip) : h("span", { class: "hint" }, t("access.nobody"))),
    h("label", { class: "wz-label" }, t("wizard.access.add_label"), h("span", { class: "inline" }, input, h("button", { type: "button", "data-act": "add-user", onclick: add }, t("access.add")))),
    h("p", { class: "wz-note" }, t("wizard.access.how_id")),
    h("p", { class: "wz-warn" }, t("wizard.access.warn")),
    engineCaps(wizard.draft.engine)?.pairing ? h("p", { class: "wz-note" }, t("wizard.access.later")) : null,
    state.guard?.enrolled ? h("p", { class: "wz-note" }, t("wizard.access.code_note")) : null];
}

function stepModel(draw) {
  const d = wizard.draft;
  const caps = engineCaps(d.engine);
  const list = modelsFor(d.engine);
  // Кэш Codex — первая модель списка; каталог панели — модель движка по умолчанию. Пояснение
  // модели (note) — ключ словаря из каталога Claude (console-core/claude-models.json).
  if (!d.model) d.model = caps?.modelSource === "cache" ? list[0]?.id ?? "" : (list.find((m) => m.id === caps?.defaultModel) ?? list[0])?.id ?? "";
  return [...wzQuestion(t("wizard.model.title"), t("wizard.model.text")),
    h("div", { class: "choices", role: "radiogroup" }, list.map((m) => choice({ selected: d.model === m.id, title: m.label, note: m.note ? t(m.note) : "", onpick: () => { d.model = m.id; wizard.error = ""; draw(); } })))];
}

async function fillWizardPrompt() {
  const d = wizard.draft;
  const projectName = d.newProject ? d.newProjectName : state.projects.find((p) => p.id === d.project)?.name;
  try { d.prompt = (await api("POST", "/api/prompt-template", { purpose: d.purpose, role: d.role, projectName, engine: d.engine })).prompt; }
  catch { /* заготовку подставит сервер при создании */ }
}

function stepReview(draw) {
  const d = wizard.draft;
  const project = d.newProject ? t("wizard.review.new_project", { name: d.newProjectName }) : state.projects.find((p) => p.id === d.project)?.name ?? d.project;
  const users = AgentDash.wizardUsers(d.users);
  const own = String(state.guard?.ownerUserId ?? "");
  // Кто пишет: только владелец — «только вы»; иначе — список, где свой id — «вы».
  const who = !users.length ? t("wizard.review.nobody_yet")
    : users.length === 1 && users[0] === own ? t("wizard.review.only_you")
    : users.map((u) => (u === own ? t("access.you_name") : u)).join(", ");
  const bot = d.tokenCheck?.username ? `@${d.tokenCheck.username}` : t("wizard.review.token_pasted");
  const go = (step) => { wizard.step = step; wizard.error = ""; draw(); };
  const row = (step, value, label = wizardTitle(step)) => h("div", { class: "sum-row" }, h("dt", {}, label), h("dd", {}, value), h("button", { type: "button", class: "small ghost", onclick: () => go(step) }, t("wizard.review.change")));
  const prompt = h("textarea", { spellcheck: "false", oninput: (e) => { d.prompt = e.target.value; wizard.promptTouched = true; } });
  prompt.value = d.prompt;
  const codex = engineCaps(d.engine)?.harness === "codex";
  const advanced = codex ? h("details", { class: "extra" }, h("summary", {}, t("wizard.review.codex_advanced")),
    h("form", { class: "wz-codex", onchange: (e) => { d.codex = codexFieldValues(new FormData(e.currentTarget)); } }, codexFields({ engine: d.engine }))) : null;
  return [...wzQuestion(t("wizard.review.title"), t("wizard.review.text")),
    h("dl", { class: "sum" },
      row("engine", engineTitle(d.engine)),
      // Название и описание — разными строками: вместе через тире они читались одним названием.
      row("name", d.purpose, t("agent.name")),
      d.role.trim() ? row("name", d.role.trim(), t("wizard.name.role")) : null,
      row("project", project),
      row("bot", bot),
      row("access", who),
      row("model", modelLabel(d.model, d.engine))),
    h("details", { class: "extra" }, h("summary", {}, t("wizard.review.prompt")), prompt,
      h("div", { class: "actions" }, h("button", { type: "button", class: "small", onclick: async () => { wizard.promptTouched = false; await fillWizardPrompt(); prompt.value = d.prompt; } }, t("wizard.review.rebuild")))),
    advanced];
}

async function createFromWizard(draw) {
  const d = wizard.draft;
  const first = AgentDash.wizardFirstProblem(d, wizardCtx());
  if (first) { wizard.step = first.step; wizard.error = first.problem; draw(); return; }
  wizard.busy = true; wizard.error = ""; draw();
  try {
    let project = d.project;
    if (d.newProject) {
      const before = new Set(state.projects.map((p) => p.id));
      const after = await withCode(() => api("POST", "/api/projects", { name: d.newProjectName.trim() }));
      project = after.projects.find((p) => !before.has(p.id))?.id;
      if (!project) throw new Error(t("wizard.project_failed"));
      d.project = project; d.newProject = false;
    }
    const users = AgentDash.wizardUsers(d.users);
    const body = {
      engine: d.engine, project, purpose: d.purpose.trim(), role: d.role.trim(), defaultModel: d.model,
      prompt: d.prompt || undefined, token: d.token, allowedUsers: users, ...(engineCaps(d.engine)?.harness === "codex" ? d.codex : {}),
      ...(engineCaps(d.engine)?.modelSource === "api" ? { cloudConsent: d.cloudConsent === true } : {}),
    };
    const created = await withCode(() => api("POST", "/api/agents", body));
    await refresh();
    wizard.created = { id: created.created, name: d.purpose.trim(), username: d.tokenCheck?.username ?? "", users: users.length };
    d.token = "";
  } catch (error) {
    wizard.error = error.message;
  } finally {
    wizard.busy = false;
    draw();
  }
}

function wizardDone(created) {
  const link = created.username ? `https://t.me/${created.username}` : "";
  return [h("section", { class: "wz-card wz-done" },
    h("div", { class: "wz-done-mark", "aria-hidden": "true" }, "✓"),
    h("h1", {}, t("wizard.done.title", { name: created.name })),
    created.users
      ? h("p", { class: "wz-text" }, t("wizard.done.text"))
      : h("p", { class: "wz-text" }, t("wizard.done.text_no_users")),
    h("div", { class: "wz-foot center" },
      created.users && link ? h("a", { class: "btn primary big", href: link, target: "_blank", rel: "noopener" }, t("wizard.done.open_bot", { username: created.username })) : null,
      created.users ? null : h("a", { class: "btn primary big", href: `#/agent/${created.id}?focus=access` }, t("wizard.done.allow")),
      h("a", { class: "btn", href: `#/agent/${created.id}` }, t("wizard.done.agent_page")),
      h("a", { class: "btn", href: "#/new-agent?fresh=1" }, t("wizard.done.another"))))];
}
