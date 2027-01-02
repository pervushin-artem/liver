// Реестр проектов и агентов: %USERPROFILE%\.agent-console\config.json.
//
// Схема описана в docs/КОНФИГУРАЦИЯ.md. Панель на PowerShell реестр только
// ЧИТАЕТ; всё, что его меняет, живёт здесь и покрыто тестами
// (tests/test-console-core.mjs). Два писателя одного файла на двух языках
// разошлись бы в мелочах — в кодировке, в порядке полей, в обработке пустого
// массива, — и расхождение всплыло бы у оператора, а не в тесте.
//
// Процессов, которые его правят, несколько: веб-панель, guard-cli, смена движка из консоли,
// установщики. Продукт пишет реестр только через updateRegistry — чтение, правка и запись под
// одним замком (tests/test-registry-lock.mjs).

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { withFileLock } from "./file-lock.mjs";
import { writeFileAtomic, stripBom } from "./fsutil.mjs";
import { TextError, translator } from "./i18n.mjs";
import { checkId, idProblem } from "./ids.mjs";
import { CLAUDE_MODELS, isClaudeModel } from "./claude-models.mjs";
import { DEFAULT_ENGINE, ENGINES, ENGINE_TABLE, engineOf, isEngine } from "./engines.mjs";
import { configPath, consoleHome, defaultPromptFile, resolveFromHome } from "./paths.mjs";

const CONFIG_VERSION = 1;
// Движки и их возможности — таблица console-core/engines.json (engines.mjs).
export { ENGINES };
// Модели Claude — таблица console-core/claude-models.json (claude-models.mjs).
export { CLAUDE_MODELS };
// Новый агент — на Opus: средняя модель с работой агента справляется заметно хуже. Другая
// модель — осознанно, выбором в панели.
export const DEFAULT_CLAUDE_MODEL = ENGINE_TABLE.claude.defaultModel;
export const ISOLATION_MODES = ["shared-user", "separate-user"];
// Не перевод, а метка в реестре: «Агенты» — заголовок по умолчанию, его узнают
// страница (app-state.js) и консольная панель (panel/*.ps1). Поэтому кодами, а не словарём.
const DEFAULT_PANEL_TITLE = "\u0410\u0433\u0435\u043d\u0442\u044b";

// --- Codex ---------------------------------------------------------------------
// Ступени рассуждения отдаёт сам Codex (app-server `model/list`,
// supportedReasoningEfforts). Тот же список проверяют лаунчер и мост; все три
// пинятся равенством в tests/test-turn-effort.mjs.
export const CODEX_EFFORTS = ENGINE_TABLE.codex.efforts;
export const CODEX_SANDBOXES = ["read-only", "workspace-write", "danger-full-access"];
export const CODEX_APPROVAL_POLICIES = ["untrusted", "on-request", "never"];
export const DEFAULT_CODEX_MODEL = ENGINE_TABLE.codex.defaultModel;
// Список моделей Codex меняется на стороне OpenAI (его отдаёт models_cache.json,
// см. codex-models.mjs), поэтому реестр проверяет ФОРМУ имени, а не членство в
// списке: закрытый список устарел бы с первой новой моделью.
const CODEX_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// id модели сервера моделей — та же форма, что принимает его настройка (readConfig, modelId).
const LOCAL_MODEL_RE = /^[A-Za-z0-9._:-]{1,128}$/;
// Облачные модели (DeepSeek) — каталог панели console-core/deepseek.json: членство в нём.
const API_MODELS = JSON.parse(stripBom(readFileSync(new URL("./deepseek.json", import.meta.url), "utf8"))).models.map((m) => m.id);

// --- Claude: режим «сессия на чат» (docs/ЧАТЫ.md) ------------------------------
const CHAT_ROUTING_MODES = ["shared", "per-chat"];
const UNADDRESSED_MODES = ["all", "none", "first-responder"];
const CHAT_LIMITS = {
  idleMinutes: [1, 1440, 10], maxLiveChats: [1, 20, 3], continuationMinutes: [0, 120, 5],
};
const LOOP_LIMITS = {
  maxConsecutive: [1, 100, 6], maxBotTurnsPerHour: [1, 1000, 20], debounceMs: [0, 60_000, 5000], replyBurst: [1, 100, 5], replyPer10Min: [1, 1000, 20],
};
const clampInt = (v, [min, max, def]) => (Number.isInteger(v) && v >= min && v <= max ? v : def);

/** chatRouting агента Claude в полной форме; по умолчанию — общий режим, как раньше. */
export function normalizeChatRouting(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const groups = {};
  for (const [id, g] of Object.entries(r.groups && typeof r.groups === "object" ? r.groups : {})) {
    if (/^-\d{1,20}$/.test(id) && UNADDRESSED_MODES.includes(g?.unaddressed)) groups[id] = { unaddressed: g.unaddressed };
  }
  const loop = r.botLoop && typeof r.botLoop === "object" ? r.botLoop : {};
  return {
    mode: CHAT_ROUTING_MODES.includes(r.mode) ? r.mode : "shared",
    idleMinutes: clampInt(r.idleMinutes, CHAT_LIMITS.idleMinutes),
    maxLiveChats: clampInt(r.maxLiveChats, CHAT_LIMITS.maxLiveChats),
    continuationMinutes: clampInt(r.continuationMinutes, CHAT_LIMITS.continuationMinutes),
    unaddressed: UNADDRESSED_MODES.includes(r.unaddressed) ? r.unaddressed : "all",
    groups,
    botLoop: Object.fromEntries(Object.entries(LOOP_LIMITS).map(([k, lim]) => [k, clampInt(loop[k], lim)])),
  };
}

/**
 * Строгая проверка правки chatRouting из панели: неверное значение — ошибка, а не тихое умолчание.
 * engine — движок агента: «сессию на чат» умеет не каждый (engines.json, perChat), и записать её
 * агенту, чей мост её не исполнит, значило бы показать режим, которого нет.
 */
export function checkChatRouting(raw, engine = DEFAULT_ENGINE) {
  if (!raw || typeof raw !== "object") throw new TextError("registry.routing.not_object");
  if (raw.mode !== undefined && !CHAT_ROUTING_MODES.includes(raw.mode)) throw new TextError("registry.routing.unknown_mode", { mode: raw.mode });
  if (raw.mode === "per-chat" && !engineOf(engine).perChat) throw new TextError("registry.routing.per_chat_unsupported", { engine: engineOf(engine).label });
  if (raw.unaddressed !== undefined && !UNADDRESSED_MODES.includes(raw.unaddressed)) throw new TextError("registry.routing.unknown_unaddressed", { value: raw.unaddressed });
  for (const [k, [min, max]] of Object.entries(CHAT_LIMITS)) {
    if (raw[k] !== undefined && !(Number.isInteger(raw[k]) && raw[k] >= min && raw[k] <= max)) throw new TextError("registry.routing.int_range", { field: k, min, max });
  }
  for (const [k, [min, max]] of Object.entries(LOOP_LIMITS)) {
    const v = raw.botLoop?.[k];
    if (v !== undefined && !(Number.isInteger(v) && v >= min && v <= max)) throw new TextError("registry.routing.int_range", { field: `botLoop.${k}`, min, max });
  }
  for (const [id, g] of Object.entries(raw.groups ?? {})) {
    if (!/^-\d{1,20}$/.test(id)) throw new TextError("registry.routing.group_id", { id });
    if (!UNADDRESSED_MODES.includes(g?.unaddressed)) throw new TextError("registry.routing.group_unaddressed", { id });
  }
}

function text(value) {
  return value === undefined || value === null ? "" : String(value).trim();
}

/** Ошибка модели ключом словаря ({ key, params }) или null — по движку агента. */
export function modelIssue(engine, model) {
  // Модели из кэша движка (Codex: models_cache.json) проверяются по форме имени, из
  // каталога панели — членством в нём.
  if (engineOf(engine).modelSource === "cache") return CODEX_MODEL_RE.test(String(model ?? "")) ? null : { key: "registry.model.bad_codex", params: { model } };
  // Модель на этой машине: id из настройки сервера моделей (model-server/index.mjs, modelId).
  if (engineOf(engine).modelSource === "installed") return LOCAL_MODEL_RE.test(String(model ?? "")) ? null : { key: "registry.model.bad_local", params: { model } };
  if (engineOf(engine).modelSource === "api") return API_MODELS.includes(String(model ?? "")) ? null : { key: "registry.model.unknown", params: { model } };
  // Прошлая модель Claude — тоже своя: агент на ней работает дальше (claude-models.mjs).
  return isClaudeModel(model) ? null : { key: "registry.model.unknown", params: { model } };
}

/** Текст ошибки модели (на языке t, по умолчанию по-русски) или пустая строка. */
export function modelProblem(engine, model, t = translator("ru")) {
  const issue = modelIssue(engine, model);
  return issue ? t(issue.key, issue.params) : "";
}

function checkModel(engine, model) {
  const issue = modelIssue(engine, model);
  if (issue) throw new TextError(issue.key, issue.params);
}

export function defaultModelFor(engine) {
  return engineOf(engine).defaultModel;
}

// --- Ступень рассуждения: у каждого движка своя шкала (engines.json, efforts) ----------
// Пустое значение — «как решит сам движок»: у движка без своей ступени по умолчанию
// (defaultEffort null, Claude) лаунчер тогда не передаёт флага вовсе.

/** Ошибка ступени рассуждения ключом словаря ({ key, params }) или null — по движку агента. */
export function effortIssue(engine, effort) {
  const caps = engineOf(engine);
  if (effort === "" && caps.defaultEffort === null) return null;
  return caps.efforts.includes(effort) ? null : { key: "registry.agent.unknown_effort", params: { value: effort } };
}

function checkEffort(engine, effort) {
  const issue = effort === undefined || !engineOf(engine).registryFields.includes("effort") ? null : effortIssue(engine, effort);
  if (issue) throw new TextError(issue.key, issue.params);
}

/** Ступень агента в полной форме: своя из шкалы движка, иначе его умолчание; нет умолчания — поля нет. */
function withEffort(agent, a, caps) {
  const effort = caps.registryFields.includes("effort") && caps.efforts.includes(a?.effort) ? a.effort : caps.defaultEffort;
  const out = { ...agent };
  if (effort) out.effort = effort;
  else delete out.effort;
  return out;
}

/** Проверка полей Codex; бросает с понятным текстом. */
function checkCodexFields(fields) {
  if (fields.sandbox !== undefined && !CODEX_SANDBOXES.includes(fields.sandbox)) throw new TextError("registry.codex.unknown_sandbox", { value: fields.sandbox });
  if (fields.approvalPolicy !== undefined && !CODEX_APPROVAL_POLICIES.includes(fields.approvalPolicy)) {
    throw new TextError("registry.codex.unknown_approval", { value: fields.approvalPolicy });
  }
}

/** Поля агента под мостом Codex в полной форме. У агентов Claude этих полей нет вовсе. */
function normalizeCodexFields(a, caps) {
  const routing = normalizeChatRouting(a?.chatRouting);
  return {
    sandbox: CODEX_SANDBOXES.includes(a?.sandbox) ? a.sandbox : "workspace-write",
    networkAccess: a?.networkAccess === true,
    approvalPolicy: CODEX_APPROVAL_POLICIES.includes(a?.approvalPolicy) ? a.approvalPolicy : "never",
    // Осознанный отказ от изоляции проектов для этого агента (см.
    // docs/БЕЗОПАСНОСТЬ.md, «Агенты Codex: песочница»). Без него лаунчер не поднимет агента, которого
    // изолировать нечем, — так же, как лаунчер Claude.
    allowNoIsolation: a?.allowNoIsolation === true,
    // Адресат в группе и сторож петли — те же, что у агента Claude (docs/ЧАТЫ.md). «Сессию на
    // чат» мост пока не ведёт: режим у такого движка — всегда общий.
    chatRouting: caps.perChat ? routing : { ...routing, mode: "shared" },
  };
}

/**
 * Приводит прочитанный реестр к полной форме. Неизвестные поля СОХРАНЯЮТСЯ:
 * реестр может прийти из более новой версии панели, и старая не должна молча
 * стирать то, чего не понимает.
 */
export function normalizeConfig(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const projects = Array.isArray(source.projects) ? source.projects : [];
  const agents = Array.isArray(source.agents) ? source.agents : [];
  return {
    ...source,
    version: source.version ?? CONFIG_VERSION,
    panelTitle: text(source.panelTitle) || DEFAULT_PANEL_TITLE,
    projects: projects.map((p) => ({
      ...p,
      id: text(p?.id),
      name: text(p?.name) || text(p?.id),
      workDir: text(p?.workDir),
      isolation: ISOLATION_MODES.includes(p?.isolation) ? p.isolation : "shared-user",
      // Агенты проекта работают только с его файлами, и другим проектам он закрыт
      // (console-core/isolation.mjs, projectClosed). По умолчанию проекты открыты друг другу.
      isolated: p?.isolated === true,
    })),
    agents: agents.map((a) => {
      const engine = text(a?.engine) || DEFAULT_ENGINE;
      // Неизвестный движок (реестр более новой версии) остаётся как есть: validateConfig
      // назовёт его проблемой, сохранить такой реестр нельзя, и полей чужого движка у него нет.
      const caps = isEngine(engine) ? engineOf(engine) : null;
      const agent = {
        ...a,
        id: text(a?.id),
        engine,
        project: text(a?.project),
        purpose: text(a?.purpose) || text(a?.id),
        role: text(a?.role),
        defaultModel: text(a?.defaultModel) || (caps ? caps.defaultModel : ""),
        promptFile: text(a?.promptFile) || defaultPromptFile(text(a?.id)),
        enabled: a?.enabled !== false,
        ...(!caps ? {} : caps.harness === "codex" ? normalizeCodexFields(a, caps) : {
          chatRouting: normalizeChatRouting(a?.chatRouting),
          // Работа в Chrome владельца через расширение «Claude» (claude --chrome). Выключено
          // по умолчанию: включённый браузер даёт агенту вход во все аккаунты этого Chrome.
          browser: a?.browser === true,
        }),
      };
      return caps ? withEffort(agent, a, caps) : agent;
    }),
  };
}

/** Список проблем реестра на языке t (по умолчанию по-русски); пустой — реестр годен. */
export function validateConfig(config, t = translator("ru")) {
  const problems = [];
  const projectIds = new Set();
  for (const project of config.projects) {
    const problem = idProblem(project.id, t);
    if (problem) problems.push(t("registry.problem.project_named", { name: project.name, problem }));
    if (projectIds.has(project.id)) problems.push(t("registry.problem.project_twice", { id: project.id }));
    projectIds.add(project.id);
    if (!project.workDir) problems.push(t("registry.problem.project_no_workdir", { id: project.id }));
  }
  const agentIds = new Set();
  for (const agent of config.agents) {
    const problem = idProblem(agent.id, t);
    if (problem) problems.push(t("registry.problem.agent_named", { name: agent.purpose, problem }));
    if (agentIds.has(agent.id)) problems.push(t("registry.problem.agent_twice", { id: agent.id }));
    agentIds.add(agent.id);
    if (!ENGINES.includes(agent.engine)) problems.push(t("registry.problem.agent_engine", { id: agent.id, engine: agent.engine }));
    if (!projectIds.has(agent.project)) problems.push(t("registry.problem.agent_no_project", { id: agent.id, project: agent.project || t("registry.problem.empty") }));
    if (ENGINES.includes(agent.engine)) {
      const problem = modelProblem(agent.engine, agent.defaultModel, t);
      if (problem) problems.push(t("registry.problem.agent", { id: agent.id, problem }));
    }
  }
  return problems;
}

export function emptyConfig() {
  return normalizeConfig({ version: CONFIG_VERSION, panelTitle: DEFAULT_PANEL_TITLE, projects: [], agents: [] });
}

/** null — реестра нет (первый запуск); бросает на нечитаемом JSON. */
export function loadConfig(path = configPath()) {
  if (!existsSync(path)) return null;
  const raw = stripBom(readFileSync(path, "utf8"));
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new TextError("registry.config.bad_json", { path, error: error.message });
  }
  return normalizeConfig(parsed);
}

/** Реестр там, где без него обходятся (имена агентов): нет его или не читается — null. */
export function registryOrNull(env = process.env) {
  try { return loadConfig(configPath(env)); } catch { return null; }
}

/** Реестр в полной форме, годный к записи; негодный — исключение со списком проблем. */
export function checkedConfig(config) {
  const normalized = normalizeConfig(config);
  const problems = validateConfig(normalized);
  // Список проблем — по-русски и в тексте для веб-панели: до сюда доходит только реестр,
  // испорченный руками, — функции правки выше проверяют каждое поле сами.
  if (problems.length) throw new TextError("registry.config.not_saved", { problems: problems.join("; ") });
  return normalized;
}

/** Записать реестр целиком, не глядя на прежний, — заготовки проверок. Правка — updateRegistry. */
export function saveConfig(config, path = configPath()) {
  const normalized = checkedConfig(config);
  writeFileAtomic(path, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

/**
 * Правка реестра: fn(реестр с диска) → новый реестр, всё под межпроцессным замком
 * (config.json.lock). Реестра нет — fn получает null; вернула null или то же самое — файл не
 * пишется. → реестр, который теперь на диске.
 *
 * fn короткая: долгое (перенос папок, шифрование, icacls) делается до неё, а в ней
 * сверяется, что запись, от которой считали, не сменилась (registry.config.conflict). Другого
 * замка и самой updateRegistry внутри fn не берут.
 */
export function updateRegistry(fn, path = configPath()) {
  const busy = () => new TextError("registry.config.busy");
  return withFileLock(`${path}.lock`, (held) => {
    const before = loadConfig(path);
    const next = fn(before);
    if (!next) return before;
    const checked = checkedConfig(next);
    if (before && JSON.stringify(checked) === JSON.stringify(before)) return before;
    // Простояли дольше срока замка, и его сняли: реестр мог измениться — не поверх.
    if (!held()) throw busy();
    return saveConfig(checked, path);
  }, { busy });
}

// --- Проекты ------------------------------------------------------------------

export function addProject(config, { id, name, workDir, dataDir, isolation, isolated }, { createDir = true } = {}) {
  checkId(id);
  if (config.projects.some((p) => p.id === id)) throw new TextError("registry.project.exists", { id });
  const dir = text(workDir);
  if (!dir) throw new TextError("registry.project.no_workdir");
  const absolute = resolve(dir);
  if (createDir) mkdirSync(absolute, { recursive: true });
  const project = { id, name: text(name) || id, workDir: absolute, isolation: isolation || "shared-user", isolated: isolated === true };
  if (text(dataDir)) project.dataDir = resolve(text(dataDir));
  return normalizeConfig({ ...config, projects: [...config.projects, project] });
}

export function updateProject(config, id, changes) {
  const index = config.projects.findIndex((p) => p.id === id);
  if (index < 0) throw new TextError("registry.project.missing", { id });
  const allowed = {};
  for (const key of ["name", "workDir", "dataDir", "isolation", "isolated"]) {
    if (changes[key] !== undefined) allowed[key] = changes[key];
  }
  if (allowed.isolated !== undefined && typeof allowed.isolated !== "boolean") {
    throw new TextError("registry.project.bad_isolated", { value: String(allowed.isolated) });
  }
  // Как в addProject: относительный путь лаунчер разрешил бы от СВОЕЙ текущей
  // папки, а панель — от своей, и это были бы разные папки.
  for (const key of ["workDir", "dataDir"]) {
    if (allowed[key] !== undefined && text(allowed[key])) allowed[key] = resolve(text(allowed[key]));
  }
  if (allowed.isolation !== undefined && !ISOLATION_MODES.includes(allowed.isolation)) {
    throw new TextError("registry.project.unknown_isolation", { value: allowed.isolation });
  }
  const projects = [...config.projects];
  projects[index] = { ...projects[index], ...allowed };
  return normalizeConfig({ ...config, projects });
}

// --- Агенты -------------------------------------------------------------------

export function addAgent(config, agent) {
  checkId(agent.id);
  if (config.agents.some((a) => a.id === agent.id)) throw new TextError("registry.agent.exists", { id: agent.id });
  if (!config.projects.some((p) => p.id === agent.project)) throw new TextError("registry.project.missing", { id: agent.project });
  const engine = engineOf(agent.engine).id;   // неизвестный — «движок … пока не поддерживается»
  const model = text(agent.defaultModel) || defaultModelFor(engine);
  checkModel(engine, model);
  const entry = {
    id: agent.id,
    engine,
    project: agent.project,
    purpose: text(agent.purpose) || agent.id,
    role: text(agent.role),
    defaultModel: model,
    promptFile: text(agent.promptFile) || defaultPromptFile(agent.id),
    enabled: agent.enabled !== false,
  };
  checkEffort(engine, agent.effort);
  if (engineOf(engine).registryFields.includes("effort") && agent.effort !== undefined) entry.effort = agent.effort;
  if (engineOf(engine).harness === "codex") {
    checkCodexFields(agent);
    Object.assign(entry, normalizeCodexFields(agent, engineOf(engine)));
  }
  return normalizeConfig({ ...config, agents: [...config.agents, entry] });
}

export function updateAgent(config, id, changes) {
  const index = config.agents.findIndex((a) => a.id === id);
  if (index < 0) throw new TextError("registry.agent.missing", { id });
  const current = config.agents[index];
  // Движок не меняется правкой: у Claude и Codex разные каталоги состояния, токены и
  // сессии — их переносит смена движка целиком (engine-switch.mjs).
  if (changes.engine !== undefined && changes.engine !== current.engine) {
    throw new TextError("registry.agent.engine_fixed");
  }
  const allowed = {};
  const keys = ["purpose", "role", "defaultModel", "project", "enabled", ...engineOf(current.engine).registryFields];
  for (const key of keys) {
    if (changes[key] !== undefined) allowed[key] = changes[key];
  }
  if (allowed.project !== undefined && !config.projects.some((p) => p.id === allowed.project)) {
    throw new TextError("registry.project.missing", { id: allowed.project });
  }
  if (allowed.defaultModel !== undefined) {
    checkModel(current.engine, allowed.defaultModel);
  }
  checkEffort(current.engine, allowed.effort);
  if (engineOf(current.engine).harness === "codex") checkCodexFields(allowed);
  if (allowed.chatRouting !== undefined) {
    // Правка частичная: незаданные поля остаются прежними, botLoop сливается по полям.
    checkChatRouting(allowed.chatRouting, current.engine);
    const prev = normalizeChatRouting(current.chatRouting);
    // Смена режима у живого агента — это другой агент для человека: у режимов разные
    // сессии и разное хранение памяти, разговор не переносится: смена «ради
    // мелкой правки» стёрла бы рабочий разговор посреди задачи. Поэтому только явно.
    if (allowed.chatRouting.mode !== undefined && allowed.chatRouting.mode !== prev.mode && changes.confirmModeSwitch !== true) {
      throw new TextError("registry.agent.mode_switch");
    }
    allowed.chatRouting = { ...prev, ...allowed.chatRouting, botLoop: { ...prev.botLoop, ...(allowed.chatRouting.botLoop ?? {}) } };
  }
  for (const key of ["enabled"]) if (allowed[key] !== undefined) allowed[key] = allowed[key] !== false;
  for (const key of ["networkAccess", "allowNoIsolation", "browser"]) if (allowed[key] !== undefined) allowed[key] = allowed[key] === true;
  const agents = [...config.agents];
  agents[index] = { ...agents[index], ...allowed };
  return normalizeConfig({ ...config, agents });
}

/** Убрать агента из реестра. Каталог состояния и роль НЕ удаляются: в них токен,
 *  доступы и история — это решение человека, а не побочный эффект кнопки. Вернуть
 *  агента можно, заведя его снова с тем же id. */
export function removeAgent(config, id) {
  if (!config.agents.some((a) => a.id === id)) throw new TextError("registry.agent.missing", { id });
  return normalizeConfig({ ...config, agents: config.agents.filter((a) => a.id !== id) });
}

// --- Промпты ------------------------------------------------------------------

export function promptPath(config, id, env = process.env) {
  const agent = config.agents.find((a) => a.id === id);
  if (!agent) throw new TextError("registry.agent.missing", { id });
  return resolveFromHome(agent.promptFile, env);
}

export function readPrompt(config, id, env = process.env) {
  const path = promptPath(config, id, env);
  return existsSync(path) ? stripBom(readFileSync(path, "utf8")) : "";
}

export function writePrompt(config, id, body, env = process.env) {
  const path = promptPath(config, id, env);
  const normalized = String(body ?? "").replace(/\r\n?/g, "\n");
  if (!normalized.trim()) throw new TextError("registry.prompt.empty");
  writeFileAtomic(path, normalized.endsWith("\n") ? normalized : `${normalized}\n`);
  return path;
}

/**
 * Заготовка роли для нового агента — на языке панели: t — её переводчик (веб-сервер
 * передаёт panelTranslator), lang — то же кодом языка. Без них — по-русски.
 */
export function promptTemplate({ purpose, role, projectName, engine = "claude", lang } = {}, t = translator(lang ?? "ru")) {
  // Пустые поля не оставляют дыр вида «агент «»» и «Твоя роль — .».
  const name = String(purpose ?? "").trim() || t("registry.prompt.default_name");
  const duties = String(role ?? "").trim().replace(/[.\s]+$/, "");
  const project = String(projectName ?? "").trim();
  const intro = project ? t("registry.prompt.intro_project", { name, project }) : t("registry.prompt.intro", { name });
  const job = duties ? t("registry.prompt.duties", { duties }) : t("registry.prompt.duties_unknown");
  if (!engineOf(engine).replyTool) {
    // У Codex нет инструмента reply: финальный ответ хода мост доставляет сам,
    // правила доставки он дописывает к роли (codex-bridge/bridge.mjs).
    return [t("registry.prompt.codex_channel", { intro }), job, t("registry.prompt.codex_reply"), ""].join("\n");
  }
  return [t("registry.prompt.claude_channel", { intro }), job, t("registry.prompt.claude_reply"), t("registry.prompt.wait"), ""].join("\n");
}

export { consoleHome, configPath };
