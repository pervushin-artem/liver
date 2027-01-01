// Заведение нового агента целиком: реестр, роль, каталог состояния, токен, доступ.
//
// Порядок намеренный: сначала всё проверяется, потом пишутся файлы агента и
// ТОЛЬКО ПОСЛЕДНИМ — реестр. Панель поднимает тех, кто есть в реестре; запись
// реестра первой дала бы агента без токена и роли, который падает на старте.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { addAgent, addProject, checkedConfig, emptyConfig, loadConfig, promptTemplate, updateAgent, updateRegistry, writePrompt } from "./config.mjs";
import { accessPath, readAccess, withAllowedUser, writeAccess } from "./access.mjs";
import { hasCodexToken, writeCodexToken } from "./codex-token.mjs";
import { hasBotToken, isPlausibleBotToken, writeBotToken } from "./envfile.mjs";
import { engineOf } from "./engines.mjs";
import { readConfig as readModelServerConfig } from "./model-server/index.mjs";
import { deepseekAgentModel, recordDeepseekConsent } from "./deepseek.mjs";
import { TextError, translator } from "./i18n.mjs";
import { idFromName, normalizeUserId } from "./ids.mjs";
import { placeNewAgent } from "./agent-place.mjs";
import { agentStateDir, configPath } from "./paths.mjs";
import { undoJournal } from "./undo-journal.mjs";

/** Без 2FA список пишется прямо. При 2FA панель передаёт changeAccessApproved: посчитать,
 *  сверить, записать и подписать одно и то же, не перечитывая файл (L2, 01.12.2026). */
const writeDirectly = (kind) => (id, transform, stateDir) => writeAccess(stateDir, transform(readAccess(stateDir, { engine: kind })));

/** Нового файла ещё нет — сначала полностью закрытый: основа изменения не впускает никого. */
function closeIfNew(stateDir) {
  const fresh = !existsSync(accessPath(stateDir));
  if (fresh) writeAccess(stateDir, { dmPolicy: "disabled", allowFrom: [], groups: {}, pending: {} });
  return fresh;
}

/**
 * Новый проект. Новичку достаточно названия: id выводится из него, папка — в agent-projects
 * профиля. Папка создаётся до замка реестра (диск бывает сетевым), а не записался проект —
 * пустая убирается.
 */
export function createProject(input, { env = process.env, path = configPath(env) } = {}) {
  const found = loadConfig(path) ?? emptyConfig();
  const id = String(input?.id ?? "").trim() || idFromName(input?.name, { taken: found.projects.map((p) => p.id), fallback: "project" });
  const workDir = String(input?.workDir ?? "").trim() || join(env.USERPROFILE || homedir(), "agent-projects", id);
  const withProject = (config) => addProject(config ?? emptyConfig(), { ...input, id, workDir }, { createDir: false });
  const project = checkedConfig(withProject(found)).projects.find((p) => p.id === id);
  const journal = undoJournal();
  try {
    journal.mkdir(project.workDir);
    return updateRegistry(withProject, path);
  } catch (error) { return journal.fail(error); }
}

/** Запись нового агента — поверх реестра с диска: id заняли или проект убрали, пока писались файлы, — отказ. */
function register(agent, path) {
  return updateRegistry((config) => addAgent(registryOf(config), agent), path);
}
function registryOf(config) {
  if (!config) throw new TextError("registry.provision.no_registry");
  return config;
}

/** t — переводчик заготовки роли (язык панели); без него роль по-русски. */
export function createClaudeAgent(input, { env = process.env, path = configPath(env), t = translator("ru"), changeAccess = writeDirectly("claude") } = {}) {
  const agent = { ...input, engine: "claude" };
  const next = addAgent(registryOf(loadConfig(path)), agent);   // бросает на неверном id/проекте/модели
  const project = next.projects.find((p) => p.id === input.project);
  const allowed = (input.allowedUsers ?? []).map(normalizeUserId);
  const token = String(input.token ?? "").trim();
  const stateDir = placeNewAgent(next.agents.find((a) => a.id === input.id), env);
  if (token && !isPlausibleBotToken(token)) throw new TextError("registry.provision.bad_token");
  if (!token && !hasBotToken(stateDir)) throw new TextError("registry.provision.need_token");

  mkdirSync(stateDir, { recursive: true });
  writePrompt(next, input.id, input.prompt || promptTemplate({
    purpose: input.purpose || input.id, role: input.role, projectName: project.name,
  }, t), env);
  if (token) writeBotToken(stateDir, token);

  // Существующий access.json (каталог заводили раньше) не перезаписываем —
  // только дописываем людей: в нём могут быть группы и незавершённые привязки.
  // Новый файл — всегда allowlist, даже с пустым списком. Без файла плагин
  // работает в «pairing»: любой написавший боту получает код привязки, и одно
  // подтверждение в терминале впускает незнакомца. Список — только явный.
  const fresh = closeIfNew(stateDir);
  changeAccess(input.id, (access) => allowed.reduce(withAllowedUser, fresh ? { ...access, dmPolicy: "allowlist" } : access), stateDir);

  return { config: register(agent, path), stateDir };
}

/** Агент Codex: тот же порядок, свои файлы — token.dpapi и access.json в
 *  %USERPROFILE%\.codex\channels\<id>. Мост Codex не умеет спаривания, поэтому
 *  без хотя бы одного допущенного агент не слышал бы никого — это ошибка сразу,
 *  а не молчаливый агент. writeToken — для проверок. */
export function createCodexAgent(input, { env = process.env, path = configPath(env), writeToken = writeCodexToken, t = translator("ru"), changeAccess = writeDirectly("codex") } = {}) {
  const config = registryOf(loadConfig(path));

  // Движок под мостом Codex: сам Codex или модель на этой машине (local).
  const engine = input.engine && engineOf(input.engine).harness === "codex" ? engineOf(input.engine).id : "codex";
  const defaultModel = gatewayAgentModel(engine, input.defaultModel, { env, consent: input.cloudConsent === true });
  const agent = { ...input, engine, defaultModel };
  const next = addAgent(config, agent);
  const project = next.projects.find((p) => p.id === input.project);
  const stateDir = placeNewAgent(next.agents.find((a) => a.id === input.id), env);
  const token = String(input.token ?? "").trim();
  if (token && !isPlausibleBotToken(token)) throw new TextError("registry.provision.bad_token");
  if (!token && !hasCodexToken(stateDir, { env })) throw new TextError("registry.provision.need_token");

  const allowed = (input.allowedUsers ?? []).map(normalizeUserId);
  const withPeople = (access) => {
    const next = allowed.reduce(withAllowedUser, access);
    if (!next.allowFrom.length) throw new TextError("registry.provision.codex_need_user");
    return next;
  };
  withPeople(readAccess(stateDir, { engine: "codex" })); // отказ до записи чего-либо

  mkdirSync(stateDir, { recursive: true });
  writePrompt(next, input.id, input.prompt || promptTemplate({
    purpose: input.purpose || input.id, role: input.role, projectName: project.name, engine: "codex",
  }, t), env);
  if (token) writeToken(stateDir, token, { env });
  const fresh = closeIfNew(stateDir);
  changeAccess(input.id, (access) => {
    const next = withPeople(access);
    return fresh || next.dmPolicy !== "disabled" ? { ...next, dmPolicy: "allowlist" } : next;
  }, stateDir);

  const saved = register(agent, path);
  if (engineOf(engine).modelSource === "api") recordDeepseekConsent(input.id, { env });
  return { config: saved, stateDir };
}

/**
 * Модель агента движка за сервером моделей: на этой машине — та, что стоит на сервере; DeepSeek —
 * только при включённом DeepSeek и с галочкой согласия на этого агента. Прочим — как задано.
 */
export function gatewayAgentModel(engine, model, { env = process.env, consent = false } = {}) {
  const caps = engineOf(engine);
  if (caps.modelSource === "installed") return localAgentModel(model, env);
  if (caps.modelSource === "api") return deepseekAgentModel(model, { env, consent });
  return model;
}

/**
 * Агента на локальной модели заводят, только когда сервер моделей включён: без него агент
 * не ответил бы ни на одно сообщение. Модель — та, что стоит на сервере (одна на машину).
 */
export function localAgentModel(model, env = process.env) {
  const config = readModelServerConfig(env);
  if (config?.enabled !== true) throw new TextError("registry.provision.local_disabled");
  return String(model ?? "").trim() || config.modelId || "";
}

// Заведение агента — по ведущему движка (harness в engines.json).
const CREATE_BY_HARNESS = { claude: createClaudeAgent, codex: createCodexAgent };

/** Неизвестный движок — отказ «движок … пока не поддерживается», а не агент Claude. */
export function createAgent(input, options = {}) {
  return CREATE_BY_HARNESS[engineOf(input.engine).harness](input, options);
}

/**
 * Модель агента: реестр и model.txt вместе. Лаунчер Claude берёт модель из model.txt,
 * который пишет при первом запуске; правка одного реестра поэтому не действовала
 * никогда (06.11.2026: агенты остались на средней модели после смены в реестре).
 */
export function setAgentModel(id, model, { env = process.env, path = configPath(env) } = {}) {
  const saved = updateRegistry((config) => updateAgent(registryOf(config), id, { defaultModel: model }), path);
  const agent = saved.agents.find((a) => a.id === id);
  // Движок, сменяющий модель на ходу (Claude), берёт её из model.txt.
  if (engineOf(agent.engine).liveModelSwitch) {
    const dir = agentStateDir(id, env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "model.txt"), agent.defaultModel, "ascii");
  }
  return agent;
}

/** Ступень рассуждения агента в реестре (шкала его движка; "" — умолчание движка). Действует со следующего запуска. */
export function setAgentEffort(id, effort, { env = process.env, path = configPath(env) } = {}) {
  const saved = updateRegistry((config) => updateAgent(registryOf(config), id, { effort }), path);
  return saved.agents.find((a) => a.id === id);
}
