// Правка реестра панели: проекты и агенты (guard-cli.mjs registry …).
//
// Реестр (config.json, роли агентов) лежит в каталоге панели, закрытом агентам: иначе
// любой агент выдал бы себе что угодно. Но владелец ставит задачи голосом из Telegram и
// сам в панель не идёт («переименуй проект, перепиши инструкции агентам»). Поэтому правка
// идёт через эту команду. Право на неё — одно из двух:
//   - уровень «весь компьютер» (`guard-cli reach … computer`): владелец выдал его своим
//     кодом, и такой агент правит реестр без кода на каждую правку. Что команду запустил
//     именно он, проверяется по процессам: она — потомок процесса этого агента в снимке
//     службы. Переменной AGENT_CONSOLE_AGENT_ID одной не верим: её задаст кто угодно;
//   - код второго фактора владельца — для всех остальных (и для владельца в консоли).
// Списки доступа (кто пишет агентам в Telegram) здесь не меняются: они только под кодом.
//
// Изоляция проекта (isolated, «только свои файлы»): включить — сузить, без кода; выключить —
// открыть проект другим, и это только кодом (или уровнем «весь компьютер»).
//
// Чтение (show) кода не требует, но видно только то, что агенту и так открыто: свой
// проект и проекты, не закрытые изоляцией (projectClosed), а с уровнем «весь компьютер» —
// все. Токены ботов и списки доступа не показываются никогда: их здесь просто нет (они не
// в реестре).

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { readFleetStatus } from "./agent-status.mjs";
import { weakCaller } from "./caller.mjs";
import { processAncestors } from "./platform/processes.mjs";
import { checkedConfig, loadConfig, readPrompt, updateAgent, updateProject, updateRegistry, writePrompt } from "./config.mjs";
import { knownEngine } from "./engines.mjs";
import { stripBom } from "./fsutil.mjs";
import { logEvent, readReach, requireOwnerCode } from "./guard.mjs";
import { TextError } from "./i18n.mjs";
import { claudeProjectKey, projectClosed } from "./isolation.mjs";
import { configPath } from "./paths.mjs";
import { claudeProjectsRoot } from "./session-state.mjs";
import { isPathWithin } from "./platform/paths.mjs";
import { undoJournal } from "./undo-journal.mjs";

/** Кто спрашивает: владелец в консоли или агент (AGENT_CONSOLE_AGENT_ID). */
export function registryCaller(env = process.env) {
  const id = String(env.AGENT_CONSOLE_AGENT_ID ?? "").trim();
  return id ? { kind: "agent", id } : { kind: "operator" };
}

/**
 * Правит ли спрашивающий реестр без кода: агент с уровнем «весь компьютер», и команда —
 * потомок его процесса из снимка службы. ancestors и fleet — для тестов; ancestors: null —
 * «предков не узнать» (как отказ processAncestors), а не «узнать самим».
 */
export function editsWithoutCode({ env = process.env, caller = registryCaller(env), ancestors, fleet } = {}) {
  if (caller.kind !== "agent" || readReach(caller.id, env) !== "computer") return false;
  // Агенту на слабой модели правка без кода не даётся и с уровнем «весь компьютер» (caller.mjs).
  if (weakCaller(env)) return false;
  const status = fleet ?? readFleetStatus(env);
  const pids = new Set((status.agents ?? [])
    .filter((row) => row.key.split(":")[1] === caller.id && Number(row.pid) > 0)
    .map((row) => Number(row.pid)));
  if (!pids.size) return false;
  const chain = ancestors === undefined ? processAncestors() : ancestors;
  return Boolean(chain?.some((pid) => pids.has(pid)));
}

/** Код владельца или уровень «весь компьютер» (editsWithoutCode). → кто разрешил. */
function authorize(env, code, now, trust) {
  if (!code && editsWithoutCode({ env, ...trust })) return `reach:${registryCaller(env).id}`;
  requireOwnerCode(env, code, now);
  return "code";
}

/**
 * Какие проекты видит спрашивающий: все — владелец и агент с уровнем «весь компьютер»;
 * остальной агент — свой и не закрытые изоляцией. Агент не из реестра — ничего.
 */
function visibleProjects(config, caller, env) {
  if (caller.kind !== "agent") return config.projects;
  const agent = config.agents.find((a) => a.id === caller.id);
  if (!agent) return [];
  const reach = readReach(caller.id, env);
  return config.projects.filter((p) => !projectClosed(config, agent.project, p.id, reach));
}

/**
 * Проекты и их агенты для показа: [{ id, name, workDir, dataDir, agents: [{ id, name, role,
 * engine, model, enabled, mode, prompt }] }]. project — только этот проект.
 */
export function registryView({ env = process.env, caller = registryCaller(env), project = "" } = {}) {
  const config = loadConfig(configPath(env));
  if (!config) throw new TextError("registry.edit.no_config");
  const visible = visibleProjects(config, caller, env);
  if (project && !visible.some((p) => p.id === project)) {
    throw new TextError(config.projects.some((p) => p.id === project) ? "registry.edit.not_visible" : "registry.project.missing", { id: project });
  }
  return visible.filter((p) => !project || p.id === project).map((p) => ({
    id: p.id, name: p.name, workDir: p.workDir, dataDir: p.dataDir ?? "",
    agents: config.agents.filter((a) => a.project === p.id).map((a) => ({
      id: a.id, name: a.purpose, role: a.role, engine: a.engine, model: a.defaultModel, enabled: a.enabled,
      mode: knownEngine(a.engine)?.perChat ? a.chatRouting?.mode ?? "shared" : "",
      prompt: readPrompt(config, a.id, env),
    })),
  }));
}

// Состояния, в которых агент не держит рабочую папку: процесса нет.
const AT_REST = new Set(["reserve", "closed", "disabled", "sleeping", "crashed", "crash-loop", "need-token", "isolation-blocked", "access-blocked"]);

/**
 * Агенты проекта, которые сейчас работают (их процесс держит папку). Служба не работает —
 * узнать нельзя: null, и перенос отказывает.
 */
function liveAgents(config, projectId, env, fleet) {
  const status = fleet ?? readFleetStatus(env);
  if (!status.running) return null;
  const ids = new Set(config.agents.filter((a) => a.project === projectId).map((a) => a.id));
  return status.agents
    .filter((row) => ids.has(row.key.split(":")[1]))
    .filter((row) => row.pid !== null || !AT_REST.has(row.state))
    .map((row) => row.key.split(":")[1]);
}

/**
 * Переименовать проект; с workDir — перенести его папку на диске (move) или только
 * переписать путь (папка уже на новом месте). Перенос — только когда все агенты проекта
 * остановлены: работающий держит папку, и Windows не даст её переместить, а поднявшийся
 * посреди переноса начал бы в старой. Папка разговоров Claude Code (projects/<ключ пути>)
 * переносится вместе с ней: иначе агенты начали бы разговор заново.
 * isolated — «только свои файлы»: true без кода (сужение), false — кодом.
 * Реестр не записался или проект за это время изменили из другого места — папки возвращаются.
 * → { project, moved: { from, to } | null, transcripts: bool }
 */
export function editProject(id, { name, workDir, move = false, isolated } = {}, code, { env = process.env, now = Date.now(), fleet = null, trust = {} } = {}) {
  const path = configPath(env);
  const config = loadConfig(path);
  if (!config) throw new TextError("registry.edit.no_config");
  const project = config.projects.find((p) => p.id === id);
  if (!project) throw new TextError("registry.project.missing", { id });
  const changes = {};
  if (name !== undefined && String(name).trim()) changes.name = String(name).trim();
  let moved = null;
  if (workDir !== undefined && String(workDir).trim()) {
    const to = resolve(String(workDir).trim());
    const from = resolve(project.workDir);
    if (to !== from) {
      if (move) {
        if (!existsSync(from)) throw new TextError("registry.edit.move_missing", { path: from });
        if (existsSync(to)) throw new TextError("registry.edit.move_exists", { path: to });
        if (isPathWithin(to, from)) throw new TextError("registry.edit.move_inside", { path: to });
        if (!existsSync(dirname(to))) throw new TextError("registry.edit.move_no_parent", { path: dirname(to) });
        const live = liveAgents(config, id, env, fleet);
        if (live === null) throw new TextError("registry.edit.move_no_service");
        if (live.length) throw new TextError("registry.edit.move_busy", { agents: live.join(", ") });
        moved = { from, to };
      } else if (!existsSync(to)) {
        throw new TextError("registry.edit.workdir_missing", { path: to });
      }
      changes.workDir = to;
    }
  }
  if (isolated !== undefined && isolated !== (project.isolated === true)) changes.isolated = isolated;
  if (!Object.keys(changes).length) throw new TextError("guard.change.nothing");
  checkedConfig(updateProject(config, id, changes)); // негодную правку отвергнуть до кода и переноса
  // Код — после всех проверок, перед первой записью: отказ по данным не тратит код.
  // Только включить изоляцию — сужение: без кода, как вернуть уровень «свой проект».
  const narrowing = Object.keys(changes).length === 1 && changes.isolated === true;
  const by = narrowing ? "narrowing" : authorize(env, code, now, trust);
  let transcripts = false;
  let saved;
  const journal = undoJournal();
  try {
    if (moved) {
      journal.rename(moved.from, moved.to);
      const root = claudeProjectsRoot(env);
      const oldKey = resolve(root, claudeProjectKey(moved.from));
      const newKey = resolve(root, claudeProjectKey(moved.to));
      if (existsSync(oldKey) && !existsSync(newKey)) {
        try { journal.rename(oldKey, newKey); transcripts = true; } catch { /* разговоры останутся по старому пути */ }
      }
    }
    saved = updateRegistry((fresh) => {
      const current = fresh?.projects.find((p) => p.id === id);
      if (!current) throw new TextError("registry.project.missing", { id });
      // Код и проверки — про те значения, что видели: сменились — не поверх чужой правки.
      if (Object.keys(changes).some((key) => current[key] !== project[key])) throw new TextError("registry.config.conflict", { id });
      return updateProject(fresh, id, changes);
    }, path);
  } catch (error) { journal.fail(error); }
  logEvent(env, { type: "registry-project", id, changes, moved: Boolean(moved), by });
  return { project: saved.projects.find((p) => p.id === id), moved, transcripts };
}

/**
 * Имя (purpose), кратко (role) и инструкции (роль, promptFile) агента. Инструкции —
 * из файла: текст роли длинный и многострочный, в командной строке он ломается.
 */
export function editAgent(id, { name, role, promptFile } = {}, code, { env = process.env, now = Date.now(), trust = {} } = {}) {
  const path = configPath(env);
  const config = loadConfig(path);
  if (!config) throw new TextError("registry.edit.no_config");
  if (!config.agents.some((a) => a.id === id)) throw new TextError("registry.agent.missing", { id });
  const changes = {};
  if (name !== undefined && String(name).trim()) changes.purpose = String(name).trim();
  if (role !== undefined) changes.role = String(role).trim();
  let prompt = null;
  if (promptFile) {
    if (!existsSync(promptFile)) throw new TextError("registry.edit.prompt_missing", { path: promptFile });
    prompt = stripBom(readFileSync(promptFile, "utf8"));
    if (!prompt.trim()) throw new TextError("registry.prompt.empty");
  }
  if (!Object.keys(changes).length && prompt === null) throw new TextError("guard.change.nothing");
  const edit = (registry) => {
    if (!registry) throw new TextError("registry.edit.no_config");
    return updateAgent(registry, id, changes);
  };
  if (Object.keys(changes).length) checkedConfig(edit(config)); // негодную правку отвергнуть до кода
  const by = authorize(env, code, now, trust);
  const saved = Object.keys(changes).length ? updateRegistry(edit, path) : config;
  if (prompt !== null) writePrompt(saved, id, prompt, env);
  logEvent(env, { type: "registry-agent", id, changes, prompt: prompt !== null, by });
  return { agent: saved.agents.find((a) => a.id === id), prompt: prompt !== null };
}
