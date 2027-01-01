// Перенос агентов Codex старой схемы в реестр.
//
// Старая схема: агент — папка %USERPROFILE%\.codex\channels\<имя> с agent.json
// (модель, ступень, песочница, рабочая папка, файл роли, допущенный id), панель
// находила такие папки сама. Новая — запись в реестре с engine "codex", роль в
// %AGENT_CONSOLE_HOME%\agents\<id>\prompt.md, доступ в access.json.
//
// Каталог состояния НЕ переносится и не меняется: id = имя прежней папки, поэтому
// token.dpapi, thread, расписание и квитанции подхватываются как были. agent.json
// тоже не трогается: пока панель не перезапущена новой версией, старый лаунчер
// продолжает работать по нему, а новая версия видит, что агент уже в реестре, и
// старую запись больше не показывает.
//
// Повторный запуск ничего не дублирует: агент, уже записанный в реестр, —
// «пропущен». dryRun ничего не пишет и показывает тот же план.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

import { addAgent, CODEX_APPROVAL_POLICIES, CODEX_EFFORTS, CODEX_SANDBOXES, checkedConfig, loadConfig, modelProblem, promptPath, updateRegistry, writePrompt } from "./config.mjs";
import { accessPath, writeAccess } from "./access.mjs";
import { idProblem, normalizeUserId } from "./ids.mjs";
import { readJsonRequired, stripBom } from "./fsutil.mjs";
import { moveAgentDir } from "./agent-place.mjs";
import { codexChannelsRoot, configPath, stateDirOf } from "./paths.mjs";
import { carryCodexApproval } from "./guard.mjs";
import { messageOf, TextError, translator } from "./i18n.mjs";
import { undoJournal } from "./undo-journal.mjs";

function inside(child, parent) {
  const c = `${resolve(child).toLowerCase()}${sep}`;
  const p = `${resolve(parent).toLowerCase().replace(/[\\/]+$/, "")}${sep}`;
  return c.startsWith(p);
}

/** Проект, чьей рабочей папке (или папке данных) принадлежит путь; при вложенных
 *  проектах — самый глубокий. Та же логика, что Get-PathOwnerProject в панели. */
export function ownerProject(config, path) {
  if (!path) return null;
  let best = null;
  let bestLength = -1;
  for (const project of config.projects) {
    for (const root of [project.workDir, project.dataDir]) {
      if (!root) continue;
      if (inside(path, root) && resolve(root).length > bestLength) { best = project; bestLength = resolve(root).length; }
    }
  }
  return best;
}

/** План переноса: что будет добавлено и что пропущено — с причиной. Причины и заметки —
 *  на языке переводчика t (по умолчанию по-русски, как печатает installimport-codex-agents.mjs). */
export function planCodexImport({ env = process.env, path = configPath(env), project: projectOverride = "", t = translator("ru") } = {}) {
  const config = loadConfig(path);
  if (!config) throw new TextError("cli.migrate.no_registry", { path });
  const root = codexChannelsRoot(env);
  const items = [];
  if (!existsSync(root)) return { config, root, items };

  let working = config;
  for (const name of readdirSync(root).sort()) {
    const dir = join(root, name);
    if (!statSync(dir).isDirectory() || !existsSync(join(dir, "agent.json"))) continue;
    const item = { id: name, dir, action: "skip", reason: "", notes: [] };
    items.push(item);

    const existing = working.agents.find((a) => a.id === name);
    if (existing) {
      item.reason = existing.engine === "codex" ? t("cli.migrate.in_registry") : t("cli.migrate.id_taken", { engine: existing.engine });
      continue;
    }
    const badId = idProblem(name, t);
    if (badId) { item.reason = t("cli.migrate.bad_id", { problem: badId }); continue; }

    let legacy;
    try { legacy = readJsonRequired(join(dir, "agent.json")); } catch (error) { item.reason = t("cli.migrate.unreadable", { error: error.message }); continue; }

    const owner = projectOverride ? working.projects.find((p) => p.id === projectOverride) : ownerProject(working, legacy.workspace);
    if (!owner) {
      item.reason = projectOverride
        ? t("cli.migrate.no_project", { project: projectOverride })
        : t("cli.migrate.orphan", { workspace: legacy.workspace || t("cli.migrate.workspace_unset") });
      continue;
    }
    if (legacy.workspace && resolve(legacy.workspace).toLowerCase() !== resolve(owner.workDir).toLowerCase()) {
      item.notes.push(t("cli.migrate.other_workdir", { workDir: owner.workDir, workspace: legacy.workspace }));
    }

    const roleSetting = String(legacy.roleFile || "role.md");
    const roleFile = isAbsolute(roleSetting) ? roleSetting : join(dir, roleSetting);
    if (!existsSync(roleFile)) { item.reason = t("cli.migrate.no_role", { file: roleFile }); continue; }
    const prompt = stripBom(readFileSync(roleFile, "utf8")).replace(/\r\n?/g, "\n");
    if (!prompt.trim()) { item.reason = t("cli.migrate.empty_role", { file: roleFile }); continue; }

    const model = String(legacy.model || "").trim() || undefined;
    if (model && modelProblem("codex", model)) { item.reason = modelProblem("codex", model, t); continue; }
    const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);
    const agent = {
      id: name,
      engine: "codex",
      project: owner.id,
      purpose: String(legacy.tabTitle || legacy.name || name),
      role: String(legacy.role || ""),
      defaultModel: model,
      effort: pick(legacy.effort, CODEX_EFFORTS, "high"),
      sandbox: pick(legacy.sandbox, CODEX_SANDBOXES, "workspace-write"),
      networkAccess: legacy.networkAccess === true,
      approvalPolicy: pick(legacy.approvalPolicy, CODEX_APPROVAL_POLICIES, "never"),
      enabled: legacy.enabled !== false,
    };
    try { working = addAgent(working, agent); } catch (error) { item.reason = messageOf(error, t); continue; }

    let access = null;
    if (!existsSync(accessPath(dir))) {
      try {
        access = { dmPolicy: "allowlist", allowFrom: [normalizeUserId(legacy.allowedUserId)], groups: {}, pending: {} };
      } catch {
        working = { ...working, agents: working.agents.filter((a) => a.id !== name) };
        item.reason = t("cli.migrate.no_user");
        continue;
      }
    } else {
      item.notes.push(t("cli.migrate.access_kept"));
    }
    if (legacy.runtime) item.notes.push(t("cli.migrate.runtime"));
    if (agent.sandbox === "danger-full-access") item.notes.push(t("cli.migrate.danger"));

    const target = promptPath(working, name, env);
    const existingPrompt = existsSync(target) ? stripBom(readFileSync(target, "utf8")).replace(/\r\n?/g, "\n") : null;
    if (existingPrompt !== null && existingPrompt.trim() !== prompt.trim()) item.notes.push(t("cli.migrate.prompt_differs", { file: target }));

    Object.assign(item, {
      action: "add",
      project: owner.id,
      agent,
      prompt: existingPrompt === null ? prompt : null,
      roleFile,
      access,
    });
  }
  return { config, root, items };
}

/** Выполнить план: файлы агентов, затем реестр одной записью. Сбой возвращает папки и файлы. */
export function applyCodexImport(plan, { env = process.env, path = configPath(env) } = {}) {
  const adds = plan.items.filter((item) => item.action === "add");
  if (!adds.length) return { added: 0, config: plan.config };
  // Реестр перечитывается: между планом и выполнением его могла поменять панель.
  const found = loadConfig(path);
  const added = adds.filter((item) => !found.agents.some((a) => a.id === item.id));
  const withAdded = (config) => added.reduce((next, item) => addAgent(next, item.agent), config);
  const config = checkedConfig(withAdded(found));
  const places = new Map();
  const journal = undoJournal();
  let saved;
  try {
    for (const item of added) {
      if (item.prompt) { journal.keep(promptPath(config, item.id, env)); writePrompt(config, item.id, item.prompt, env); }
      if (item.access) { journal.keep(accessPath(item.dir)); writeAccess(item.dir, item.access); }
      // Агент встаёт в папку своего проекта (при прежней раскладке место то же).
      const place = stateDirOf(config.agents.find((a) => a.id === item.id), env);
      if (place !== item.dir) { moveAgentDir(item.dir, place); journal.add(place, () => moveAgentDir(place, item.dir)); }
      places.set(item, place);
    }
    // id заняли, пока переносились папки, — отказ: следующий план такого агента пропустит.
    saved = updateRegistry((fresh) => withAdded(fresh), path);
  } catch (error) { journal.fail(error); }
  for (const [item, place] of places) item.dir = place;
  // Одобренный владельцем список прежней схемы — на новый access.json, если это
  // тот же человек (console-core/guard.mjs, carryCodexApproval). Иначе агент
  // встанет «доступ не одобрен» до одобрения владельцем — и это видно в выводе.
  for (const item of added) item.approval = carryCodexApproval(item.id, { env });
  return { added: added.length, items: added, config: saved };
}
