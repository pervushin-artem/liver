// Где что лежит. Единственное место, где пути выводятся из окружения.
//
// Реестр (config.json) и роли агентов живут ВНЕ репозитория: репозиторий — это
// код панели, а не список чьих-то агентов. Каталоги состояния агентов — в данных Liver
// (agents/claude, agents/codex); Telegram-плагину путь передаёт лаунчер.
// Переменные AGENT_CONSOLE_* нужны тестам: проверка обязана работать на
// временных каталогах и не трогать живое состояние.
//
// Папка Liver (просьба владельца 02.12.2026: всё в одной понятной папке, без скрытых
// кешей): app — программа, data — данные, рядом. Установщик (install/install.mjs) ставит её,
// куда выбрал человек, и кладёт в data метку: данные рядом с программой сильнее остальных
// правил (ownDataRoot). Без установщика место — <рабочий стол>/Liver/data на любой системе.
// Установка с данными в прежних местах (~/.agent-console и соседи) работает с ними, пока install/move-to-liver.mjs их не перенесёт; последним шагом он кладёт метку
// liver-data.json. Итого: есть метка или нет прежнего каталога панели — Liver, иначе
// прежние места. Явные переменные AGENT_CONSOLE_* сильнее обоих. Зеркало для PowerShell —
// Get-LiverDataRoot в panel/agent-config.ps1 (и Get-PanelI18nHome в panel/i18n.ps1).

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readJsonRequired } from "./fsutil.mjs";

import { ENGINES, ENGINE_TABLE, dirEngineOf, engineIdOf } from "./engines.mjs";
import { idIssue } from "./id-rules.mjs";

export const LIVER_MARKER = "liver-data.json";

/**
 * Рабочий стол. Windows и macOS — Desktop в профиле. Linux — XDG_DESKTOP_DIR из
 * ~/.config/user-dirs.dirs: в русской системе это «Рабочий стол», а не Desktop.
 */
export function desktopDir(env = process.env, platform = process.platform) {
  const home = env.USERPROFILE || env.HOME || homedir();
  if (platform === "linux") {
    const config = String(env.XDG_CONFIG_HOME ?? "").trim() || join(home, ".config");
    try {
      const line = /^\s*XDG_DESKTOP_DIR\s*=\s*"([^"]*)"/m.exec(readFileSync(join(config, "user-dirs.dirs"), "utf8"));
      const dir = line?.[1].replace(/^\$HOME(?=\/|$)/, home);
      // Каталог, равный самому профилю, — «рабочего стола нет»: папку Liver в корень профиля не кладём.
      if (dir && isAbsolute(dir) && resolve(dir) !== resolve(home)) return resolve(dir);
    } catch { /* файла нет — обычный Desktop */ }
  }
  return resolve(join(home, "Desktop"));
}

/** <рабочий стол>/Liver/data — без оглядки на метку: куда переезжать. */
export function liverDataTarget(env = process.env) {
  return resolve(join(desktopDir(env), "Liver", "data"));
}

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const samePath = (a, b) => (process.platform === "linux" ? resolve(a) === resolve(b) : resolve(a).toLowerCase() === resolve(b).toLowerCase());

/**
 * Данные рядом с программой: <Liver>/app → <Liver>/data с меткой. Только в настоящем профиле:
 * проверка с подставным профилем, запущенная из установленной папки, не должна дойти до
 * живых данных.
 */
export function ownDataRoot(env = process.env, repo = REPO) {
  const dir = join(dirname(repo), "data");
  if (!existsSync(join(dir, LIVER_MARKER))) return null;
  try { return samePath(env.USERPROFILE || env.HOME || homedir(), userInfo().homedir) ? dir : null; } catch { return null; }
}

/** Папка данных Liver с меткой: рядом с программой или на рабочем столе; иначе null. */
export function liverDataRoot(env = process.env, repo = REPO) {
  const own = ownDataRoot(env, repo);
  if (own) return own;
  const dir = liverDataTarget(env);
  return existsSync(join(dir, LIVER_MARKER)) ? dir : null;
}

/** Прежнее место (до Liver) — для переезда и сообщений. */
export function legacyDataDirs(env = process.env) {
  const home = env.USERPROFILE || homedir();
  return {
    panel: resolve(join(home, ".agent-console")),
    claude: resolve(join(home, ".claude", "channels")),
    codex: resolve(join(home, ".codex", "channels")),
    secretary: resolve(join(home, ".secretary")),
  };
}

/**
 * Есть ли данные в прежнем месте. Папка run в нём — не данные: на Linux и macOS там сокеты
 * запущенных мостов (console-core/platform/posix-lease.mjs), и появляются они у любой установки.
 */
export function hasLegacyData(env = process.env) {
  try { return readdirSync(legacyDataDirs(env).panel).join() !== "run"; } catch { return false; }
}

/** Место в Liver для части данных: panel | claude | codex | secretary. */
export function liverDirs(root) {
  return { panel: join(root, "panel"), claude: join(root, "agents", "claude"), codex: join(root, "agents", "codex"), secretary: join(root, "secretary") };
}

/** Где сейчас данные: папка Liver (метка или новая установка) или прежние места — null. */
export function activeLiverRoot(env = process.env) {
  return liverDataRoot(env) ?? (hasLegacyData(env) ? null : liverDataTarget(env));
}

function dataDir(env, part) {
  const root = activeLiverRoot(env);
  return root ? liverDirs(root)[part] : legacyDataDirs(env)[part];
}

/** Каталог панели без AGENT_CONSOLE_HOME — как Get-AgentDataDir 'panel' в panel/agent-config.ps1. */
export function defaultConsoleHome(env = process.env) {
  return resolve(dataDir(env, "panel"));
}

export function consoleHome(env = process.env) {
  const override = String(env.AGENT_CONSOLE_HOME ?? "").trim();
  return override ? resolve(override) : defaultConsoleHome(env);
}

/**
 * Программы и модели, которые панель ставит сама (распознавание голоса, позже локальные
 * модели): <Liver>/data/runtime/<часть> — рядом с данными, а не в app (app обновляется git'ом)
 * и не в panel (там секреты). AGENT_CONSOLE_VOICE_DIR — явное место; при подставном
 * AGENT_CONSOLE_HOME (проверки) — рядом с ним, до живых данных не дойдёт.
 */
export function runtimeDir(part, env = process.env) {
  if (part === "voice" && String(env.AGENT_CONSOLE_VOICE_DIR ?? "").trim()) return resolve(String(env.AGENT_CONSOLE_VOICE_DIR).trim());
  // От каталога консоли, а не от метки: панель, мост и плагин должны прийти в одно место,
  // даже если кому-то из них AGENT_CONSOLE_HOME задан явно. data/panel → data/runtime;
  // прежнее место (~/.agent-console, до переезда) — внутри него.
  const home = consoleHome(env);
  return basename(home) === "panel" ? resolve(home, "..", "runtime", part) : join(home, "runtime-parts", part);
}

export function configPath(env = process.env) {
  return join(consoleHome(env), "config.json");
}

// Каталоги агентов по проектам (просьба владельца 13.12.2026: «зайти в проект, к которому
// агент относится»): data/projects/<проект>/<агент>, движок в пути не участвует — id в реестре
// общие. Действует, если метка говорит layout: 2: её пишет установщик и последним шагом —
// переезд (install/move-to-projects.mjs). Прежнее место — data/agents/<движок>/<агент>.
// Зеркало для PowerShell — Get-ProjectsRoot в panel/agent-config.ps1.
export const PROJECTS_LAYOUT = 2;
/** Каталоги агентов, которых нет в реестре (Codex старой схемы): id проекта с «_» не бывает. */
export const OUTSIDE_PROJECT = "_outside";

const parsed = new Map();
/** JSON с памятью до изменения файла: место агента спрашивают на каждом проходе службы. */
function readJsonOnce(path) {
  const { mtimeMs, size, ino } = statSync(path);
  const stamp = `${mtimeMs}:${size}:${ino}`;
  const known = parsed.get(path);
  if (known?.stamp === stamp) return known.value;
  const value = readJsonRequired(path);
  parsed.set(path, { stamp, value });
  return value;
}

/** data/projects, если агенты разложены по проектам, иначе null. */
export function projectsRoot(env = process.env) {
  const root = liverDataRoot(env);
  return root && Number(readJsonOnce(join(root, LIVER_MARKER))?.layout) === PROJECTS_LAYOUT ? join(root, "projects") : null;
}

// Реестр не читается — исключение: назвать в ответ другую папку значило бы показать агента без
// токена и списка доступа.
function registeredProject(agentId, env) {
  const path = configPath(env);
  if (!existsSync(path)) return "";
  return String(readJsonOnce(path)?.agents?.find((a) => a?.id === agentId)?.project ?? "");
}

const channelsOverride = (env, engine) => String(env[ENGINE_TABLE[engine].channelsEnv] ?? "").trim();

// Корень каталогов — общий у движков с одной channelsEnv (агент на локальной модели живёт
// рядом с агентами Codex: ведущий тот же): папка data/agents/<движок> — первого из них.
function channelsRoot(env, engine) {
  const override = channelsOverride(env, engine);
  if (override) return resolve(override);
  const projects = projectsRoot(env);
  return projects ? join(projects, OUTSIDE_PROJECT) : resolve(dataDir(env, dirEngineOf(engine)));
}

// Ошибка пути ключом словаря (как Get-AgentStateDirIn в panel\agent-config.ps1): панель скажет
// её на своём языке; stateDirOrProblem отдаёт ключ как есть.
const pathError = (message, key, params) => Object.assign(new Error(message), { key, params });

function stateDir(engine, agentId, env, project) {
  // id агента — имя каталога: «..\\x», «a/b» или «con», вписанные в config.json руками или
  // пришедшие запросом, вывели бы каталог с токеном за пределы корня агентов. Правило — то же,
  // что у id реестра (id-rules.mjs) и у Test-AgentId на PowerShell.
  if (idIssue(agentId)) throw pathError(`bad agent id: ${JSON.stringify(String(agentId ?? ""))}`, "registry.agent.bad_id", { name: JSON.stringify(String(agentId ?? "")) });
  const projects = channelsOverride(env, engine) ? null : projectsRoot(env);
  const owner = projects ? project || registeredProject(agentId, env) : "";
  // id проекта проверяется и здесь, а не только при записи реестра: «..\\..\\x», вписанный в
  // config.json руками, вывел бы каталог с токеном за пределы projects. Негодный — исключение,
  // как нечитаемый реестр (ключ словаря — панель скажет на своём языке).
  const issue = owner ? idIssue(owner) : null;
  if (issue) throw Object.assign(new Error(`bad project id in the registry: ${JSON.stringify(owner)}`), issue);
  return projects && owner ? join(projects, owner, agentId) : join(channelsRoot(env, engine), agentId);
}

/** Каталоги агентов Claude вне проектов: при раскладке по проектам — projects/_outside. */
export const claudeChannelsRoot = (env = process.env) => channelsRoot(env, "claude");
export const codexChannelsRoot = (env = process.env) => channelsRoot(env, "codex");

/** Корни, внутри которых лежат каталоги агентов, и глубина каталога агента в каждом. */
export function agentRoots(env = process.env) {
  const projects = projectsRoot(env);
  // По корню на движок со своими каталогами: делящий чужой корень (local) — не второй раз.
  return ENGINES.filter((engine) => dirEngineOf(engine) === engine).map((engine) => (projects && !channelsOverride(env, engine)
    ? { engine, root: projects, depth: 2 } : { engine, root: channelsRoot(env, engine), depth: 1 }));
}

/** Каталог состояния Claude-агента: токен, access.json, session.id, model.txt. */
export function agentStateDir(agentId, env = process.env, project = "") {
  return stateDir("claude", agentId, env, project);
}

/** Каталог состояния агента Codex: token.dpapi, access.json, state\ моста. */
export function codexAgentStateDir(agentId, env = process.env, project = "") {
  return stateDir("codex", agentId, env, project);
}

/** Каталог состояния агента любого движка; неизвестный движок — отказ (engines.mjs). */
export function stateDirOf(agent, env = process.env) {
  return stateDir(engineIdOf(agent), agent.id, env, agent.project);
}

/**
 * Каталог состояния или причина, почему его нет: { stateDir, problem }. Для списков всех
 * агентов (служба, веб-панель): один агент с негодным проектом, вписанным руками, не роняет
 * список — у него stateDir: null (путей нет, запускать нечего), problem — ключ словаря.
 */
export function stateDirOrProblem(agent, env = process.env) {
  try {
    return { stateDir: stateDirOf(agent, env), problem: null };
  } catch (error) {
    const name = String(agent?.id ?? "");
    const key = String(error?.key ?? "");
    if (key === "registry.agent.bad_id") return { stateDir: null, problem: { key, params: error.params } };
    return { stateDir: null, problem: key.startsWith("registry.id.")
      ? { key: "registry.agent.bad_project", params: { name, project: JSON.stringify(agent?.project ?? "") } }
      // Причина ключом словаря — вложенной фразой: её переведёт тот, кто покажет (i18n.js).
      : { key: "registry.agent.no_state_dir", params: { name, error: key ? { key, params: error.params ?? {}, text: String(error.message ?? "") } : String(error?.message ?? error) } } };
  }
}

/** Домашняя папка самого Codex (config.toml, models_cache.json). */
export function codexHome(env = process.env) {
  const override = String(env.CODEX_HOME ?? "").trim();
  return resolve(override || join(env.USERPROFILE || homedir(), ".codex"));
}

/** Промпт по умолчанию — рядом с реестром, в agents\<id>\prompt.md. */
export function defaultPromptFile(agentId) {
  return `agents/${agentId}/prompt.md`;
}

/** Агенты-секретари: каталог на аккаунт с secretary.json (вне реестра). */
export function secretaryRoot(env = process.env) {
  const override = String(env.AGENT_CONSOLE_SECRETARY_HOME ?? "").trim();
  return resolve(override || dataDir(env, "secretary"));
}

/** Второй фактор и одобренные списки доступа: %AGENT_CONSOLE_HOME%\security. */
export function securityDir(env = process.env) {
  return join(consoleHome(env), "security");
}

/** Относительный путь в реестре считается от каталога реестра. */
export function resolveFromHome(path, env = process.env) {
  if (!path) return "";
  return isAbsolute(path) ? resolve(path) : resolve(consoleHome(env), path);
}
