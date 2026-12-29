// Изоляция проектов: что чужое для агента и чем это закрыть у Claude и Codex.
// Отсюда расчёт берут лаунчеры (launch-plan.mjs). В panel/agent-isolation.ps1 остался свой —
// для строки состояния в панели, до службы на Node (docs/ПЕРЕНОС.md); одинаковыми их
// держат Test-AgentConfig.ps1 и Test-CodexAgents.ps1. Пределы защиты — docs/БЕЗОПАСНОСТЬ.md.
//
// Ссылки (симлинк, junction). Папка проекта может быть ссылкой, поэтому запрет ставится и
// на путь из реестра, и на настоящий. Но что СВОЁ, решает только путь из реестра: рабочую
// папку агент может подменить ссылкой внутрь чужого проекта, и по настоящему пути чужой
// проект стал бы «содержащим свою папку», то есть открылся бы. Настоящий путь может
// только добавить запрет и никогда не снимает его.

import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";

import { readReach } from "./guard.mjs";
import { basename, dirname, join, resolve } from "node:path";

import { engineOf, isEngine } from "./engines.mjs";
import { stripBom } from "./fsutil.mjs";
import { translator } from "./i18n.mjs";
import { idIssue } from "./id-rules.mjs";
import { agentRoots, codexChannelsRoot, codexHome, consoleHome, resolveFromHome, secretaryRoot, stateDirOf, stateDirOrProblem } from "./paths.mjs";
import { claudeDenyPath, isPathWithin, pathKey } from "./platform/paths.mjs";
import { codexUsesWindowsSandbox } from "./platform/codex-binary.mjs";

/**
 * Папки в корне проекта и данных, из которых Claude, Codex или git берут команды и
 * настройки. Агенту Codex они только для чтения. Сам Codex закрывает .git, .codex и
 * .agents, лишь если папка уже есть: новую вместе с хуком создавала одна команда
 * (исполнением, 0.166). Тот же список — в panel/agent-isolation.ps1.
 */
export const PROJECT_READONLY_DIRS = [".git", ".claude", ".codex", ".agents"];

/** Настоящий путь; несуществующий хвост — как есть. Не узнать — null. */
export function realPathOf(path) {
  const tail = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    try { return join(realpathSync.native(current), ...tail); } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code) || dirname(current) === current) return null;
      tail.unshift(basename(current));
    }
  }
}

/**
 * Каталоги состояния ДРУГОГО агента — чтобы закрыть их. Обычно один. Проект агента в реестре
 * негоден (вписан руками) — каталог не вычислить: закрываются все места, где он может лежать
 * (каталог с его id в каждом корне агентов), а не падает изоляция всех остальных. Сам такой
 * агент не запускается: его собственный расчёт (stateDirOf) по-прежнему бросает.
 */
function otherStateDirs(agent, env) {
  const { stateDir, problem } = stateDirOrProblem(agent, env);
  if (!problem) return [stateDir];
  if (idIssue(agent.id)) return [];
  const found = [];
  for (const { root, depth } of agentRoots(env)) {
    if (!existsSync(root)) continue;
    const parents = depth === 1 ? [root] : readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(root, e.name));
    for (const parent of parents) if (existsSync(join(parent, agent.id))) found.push(join(parent, agent.id));
  }
  return found;
}

/** Проект, чьей папке принадлежит путь (самый глубокий); пусто — ничей. */
export function pathOwnerProject(config, path) {
  if (!path) return "";
  let best = "";
  let bestLength = -1;
  for (const project of config.projects) {
    for (const root of [project.workDir, project.dataDir]) {
      if (!root) continue;
      const { length } = resolve(root);
      if (isPathWithin(path, root) && length > bestLength) { best = project.id; bestLength = length; }
    }
  }
  return best;
}

/** Каталоги агентов вне реестра: Codex старой схемы и секретари. Настройка не читается — ничей. */
export function unregisteredAgentDirs(config, env = process.env) {
  const registered = new Set(config.agents.filter((a) => isEngine(a.engine) && engineOf(a.engine).harness === "codex").map((a) => a.id));
  const found = [];
  for (const { root, file, field, kind } of [
    { root: codexChannelsRoot(env), file: "agent.json", field: "workspace", kind: "outside-codex" },
    { root: secretaryRoot(env), file: "secretary.json", field: "knowledgeDir", kind: "outside-secretary" },
  ]) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (kind === "outside-codex" && registered.has(entry.name)) continue;
      const settings = join(root, entry.name, file);
      if (!existsSync(settings)) continue;
      let anchor = "";
      try { anchor = String(JSON.parse(stripBom(readFileSync(settings, "utf8")))[field] ?? ""); } catch { anchor = ""; }
      found.push({ dir: join(root, entry.name), anchor, kind });
    }
  }
  return found;
}

/**
 * Изолирован ли проект (поле реестра isolated): его агенты работают только со своими
 * файлами, а агенты других проектов не видят его файлов и не пишут его агентам.
 */
export const projectIsolated = (config, projectId) => config.projects.some((p) => p.id === projectId && p.isolated === true);

/**
 * Закрыт ли проект other агенту проекта own. По умолчанию проекты друг другу открыты;
 * закрыты, если изолирован любой из двух (симметрично). Уровень «весь компьютер»
 * (guard.mjs, readReach) открывает и изолированные. Ничей ("") — не изолирован.
 */
export function projectClosed(config, own, other, reach = "project") {
  if (reach === "computer" || own === other) return false;
  return projectIsolated(config, own) || projectIsolated(config, other);
}

/**
 * Что чужое для агента: {own, foreign: [{path, kind}], skipped, reach, isolated, open}.
 * kind — чем это закрывает движок: project, state-claude, state-codex, prompt,
 * outside-codex, outside-secretary, console. open — другие проекты, открытые агенту.
 */
export function isolationParts(config, agentId, { env = process.env, realPath = realPathOf } = {}) {
  const agent = config.agents.find((a) => a.id === agentId);
  if (!agent) throw new Error(`в реестре нет агента ${agentId}`);
  const project = config.projects.find((p) => p.id === agent.project);
  const own = [project?.workDir, project?.dataDir, stateDirOf(agent, env)].filter(Boolean);
  const holdsOwn = (path) => own.some((mine) => isPathWithin(mine, path));
  // Уровень «весь компьютер»: чужие проекты и агенты открыты, каталог панели — нет.
  // Токены и списки доступа закрывают отдельные правила (claudeDenyRules, codexIsolationPlan).
  const reach = readReach(agentId, env);
  const closed = (projectId) => projectClosed(config, agent.project, projectId, reach);

  const found = [];
  const add = (path, kind) => { if (path) found.push({ path: resolve(path), kind }); };
  const others = config.projects.filter((p) => p.id !== agent.project);
  for (const other of others.filter((p) => closed(p.id))) {
    add(other.workDir, "project");
    add(other.dataDir, "project");
  }
  // Агент движка, которого эта версия не знает (реестр от более новой панели), здесь не
  // запускается и где держит состояние — неизвестно: его пропускаем, а не роняем изоляцию всех.
  for (const other of config.agents.filter((a) => isEngine(a.engine) && a.project !== agent.project && closed(a.project))) {
    for (const dir of otherStateDirs(other, env)) add(dir, `state-${engineOf(other.engine).harness}`); // каталог local устроен как у Codex
    add(dirname(resolveFromHome(other.promptFile || `agents/${other.id}/prompt.md`, env)), "prompt");
  }
  // Агенты вне реестра закрыты, если их проект закрыт (ничей — когда изолирован свой) —
  // когда есть от кого изолировать.
  if (found.length) {
    for (const outside of unregisteredAgentDirs(config, env)) {
      const owner = pathOwnerProject(config, outside.anchor);
      if (owner !== agent.project && closed(owner)) add(outside.dir, outside.kind);
    }
  }
  const open = others.filter((p) => !closed(p.id));

  // Каталог консоли (реестр, 2FA, секрет панели) закрыт всем, даже при одном проекте;
  // то, что лежит внутри него, отдельно не нужно.
  const home = consoleHome(env);
  // Проект внутри каталога консоли: закрыть каталог — значит закрыть агенту его работу, а
  // оставить открытым — отдать ему 2FA, реестр и токены. Такой агент не запускается.
  const inside = [project?.workDir, project?.dataDir].find((dir) => dir && isPathWithin(dir, home));
  if (inside) throw new Error(`папка проекта ${inside} лежит внутри каталога панели ${home}: перенесите проект в другое место`);
  const closeHome = !holdsOwn(home);
  const listed = closeHome ? [{ path: home, kind: "console" }, ...found.filter((f) => !isPathWithin(f.path, home))] : found;

  const seen = new Set();
  const foreign = [];
  const skipped = [];
  const keep = (item) => {
    const key = pathKey(item.path);
    if (seen.has(key)) return;
    seen.add(key);
    foreign.push(item);
  };
  for (const item of listed) {
    // Чужая папка СОДЕРЖИТ свою: запрет закрыл бы агенту его работу.
    if (holdsOwn(item.path)) { if (!skipped.includes(item.path)) skipped.push(item.path); continue; }
    keep(item);
    // Настоящий путь — ещё один запрет, если он не задевает своё (по реестру): иначе
    // чужой агент ссылкой на чужую для него папку закрыл бы её хозяевам.
    const real = realPath(item.path);
    if (real && !holdsOwn(real) && !own.some((mine) => isPathWithin(real, mine))) keep({ path: real, kind: item.kind });
  }
  return { own, foreign, skipped, reach, isolated: projectIsolated(config, agent.project), open };
}

/**
 * Общие данные самих движков в домашней папке, которые не нужны ни одному агенту, а
 * читаются инструментами без вопроса (аудит 03.12.2026): вход Claude и Codex (украденный
 * токен — чужой доступ к подписке), история запросов всех сессий, настройки MCP владельца
 * с ключами, разговоры Codex. Сами движки читают их не через инструменты агента, поэтому
 * запрет им не мешает. {files, dirs}.
 */
export function engineSecretPaths(env = process.env) {
  const home = env.USERPROFILE || env.HOME || homedir();
  const claudeDir = join(home, ".claude");
  const codex = codexHome(env);
  return {
    files: [join(claudeDir, ".credentials.json"), join(claudeDir, "history.jsonl"), join(home, ".claude.json"), join(codex, "auth.json"), join(codex, "history.jsonl")],
    dirs: [join(codex, "sessions"), join(codex, "archived_sessions")],
  };
}

/** Папка Claude Code в профиле: песочнице Codex закрыта целиком (см. codexIsolationPlan). */
export const codexClaudeDir = (env = process.env) => join(env.USERPROFILE || env.HOME || homedir(), ".claude");

/**
 * Папка разговоров Claude Code для рабочей папки: projects/<путь, где всё, кроме букв и
 * цифр, — дефис>. Подпапки проекта получают имена с тем же началом и дефисом.
 */
export const claudeProjectKey = (path) => resolve(path).replace(/[^a-zA-Z0-9]/g, "-");

/** Запреты Claude Code: {deny, skipped}. Только Read и Edit — остальные с путями не сверяются. */
export function claudeDenyRules(config, agentId, { env = process.env, realPath = realPathOf } = {}) {
  const parts = isolationParts(config, agentId, { env, realPath });
  const deny = [];
  const both = (pattern) => deny.push(`Read(${pattern})`, `Edit(${pattern})`);
  for (const { path } of parts.foreign) both(`${claudeDenyPath(path)}/**`);
  // Разговоры агентов чужих проектов: в них файлы, которые те читали, и сообщения их людей.
  const projects = join(env.USERPROFILE || env.HOME || homedir(), ".claude", "projects");
  const ownKeys = parts.own.map(claudeProjectKey);
  for (const { path, kind } of parts.foreign) {
    if (kind !== "project") continue;
    const key = claudeProjectKey(path);
    both(`${claudeDenyPath(join(projects, key))}/**`);
    // Подпапки проекта — «<ключ>-…»; не ставить, если так начинается своя папка.
    if (!ownKeys.some((mine) => mine.toLowerCase().startsWith(`${key.toLowerCase()}-`))) both(`${claudeDenyPath(join(projects, key))}-*/**`);
  }
  // Каталоги секретарей — всегда, и в своём проекте, и при одном проекте (как у Codex):
  // там сессия личного аккаунта владельца, а не общие у проекта папки.
  for (const { dir, kind } of unregisteredAgentDirs(config, env)) {
    if (kind === "outside-secretary" && !parts.own.some((mine) => isPathWithin(mine, dir))) both(`${claudeDenyPath(dir)}/**`);
  }
  const engine = engineSecretPaths(env);
  for (const file of engine.files) both(claudeDenyPath(file));
  for (const dir of engine.dirs) both(`${claudeDenyPath(dir)}/**`);
  // Токены ботов и файлы секретарей закрыты всем, свои тоже. Списки «кто командует агентом»
  // агент читает (владелец просит их проверить), но не правит: менять их можно только кодом
  // владельца, правку в обход лаунчер видит и откатывает (console-core/guard.mjs).
  const leaves = { claude: [[".env", true], ["access.json", false]], codex: [["agent.json", false], ["access.json", false]] };
  for (const [root, leaf, depth, read] of [
    ...agentRoots(env).flatMap(({ engine: name, root, depth }) => leaves[name].map(([leaf, read]) => [root, leaf, depth, read])),
    [secretaryRoot(env), "secretary.json", 1, true],
  ]) {
    for (const path of new Set([root, realPath(root) ?? root].map((p) => claudeDenyPath(p)))) {
      const pattern = `${path}${"/*".repeat(depth)}/${leaf}`;
      if (read) both(pattern); else deny.push(`Edit(${pattern})`);
    }
  }
  return { deny: [...new Set(deny)], skipped: parts.skipped };
}

/** Включена ли elevated-песочница Codex на Windows: только она умеет запрет чтения. */
export function codexElevatedSandbox(env = process.env) {
  const file = join(codexHome(env), "config.toml");
  if (!existsSync(file)) return false;
  let section = "";
  for (const raw of stripBom(readFileSync(file, "utf8")).split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const header = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (header) { section = header[1]; continue; }
    if (section === "windows" && /^sandbox\s*=\s*"elevated"$/i.test(line)) return true;
    if (section === "" && /^windows\.sandbox\s*=\s*"elevated"$/i.test(line)) return true;
  }
  return false;
}

/**
 * Права агента Codex. Запись — свои папки и папки открытых ему проектов (isolationParts,
 * open): что агенту открыто, он и правит, как агент Claude. Закрытым проектам — только
 * чтение, его ограничивает песочница. Чтение — "none", и только на то, что не нужно ни
 * одной песочнице машины: на Windows Codex ставит этот запрет на общую группу всех
 * песочниц. Закрытые проекты и каталоги агентов Codex поэтому остаются читаемыми. На
 * Linux это отдельно не проверено, решение то же.
 *
 * Настоящие пути ссылок сюда НЕ добавляются: каталог состояния агент может подменить
 * ссылкой на папку другого проекта, и оставшийся запрет отрезал бы от неё все песочницы.
 */
export function codexIsolationPlan(config, agentId, { env = process.env, platform = process.platform } = {}) {
  const parts = isolationParts(config, agentId, { env, realPath: () => null });
  const agent = config.agents.find((a) => a.id === agentId);
  const project = config.projects.find((p) => p.id === agent.project);
  const shared = new Set(["project", "state-codex", "outside-codex"]);
  const readable = parts.foreign.filter((f) => shared.has(f.kind)).map((f) => f.path);
  const denied = parts.foreign.filter((f) => !shared.has(f.kind)).map((f) => f.path);
  // Общие у проекта папки, а не токены ботов: каталоги агентов Claude и секретарей (токены
  // там открытым текстом) закрыты и в своём проекте, и при одном проекте. Ни одной
  // песочнице Codex они не нужны, так что общий запрет Windows никому не мешает.
  for (const path of [
    ...config.agents.filter((a) => isEngine(a.engine) && engineOf(a.engine).tokenStore === "env-file").flatMap((a) => otherStateDirs(a, env)),
    ...unregisteredAgentDirs(config, env).filter((o) => o.kind === "outside-secretary").map((o) => o.dir),
  ]) {
    const covered = denied.some((d) => isPathWithin(path, d)) || parts.own.some((mine) => isPathWithin(mine, path));
    if (!covered) denied.push(resolve(path));
  }
  // Вход и история движков (engineSecretPaths). Песочница Codex закрывает только папки:
  // запрет одного файла она не исполняет (проверено чтением 04.12.2026, агент не стартовал).
  // Поэтому папка Claude закрыта целиком — песочнице Codex она не нужна, — а вход и история
  // в папке самого Codex остаются открыты его командам: закрыть их можно только вместе со
  // всей папкой Codex, а в ней навыки и картинки, нужные агенту.
  const engine = engineSecretPaths(env);
  for (const path of [codexClaudeDir(env), ...engine.dirs]) {
    if (!denied.some((d) => isPathWithin(path, d))) denied.push(resolve(path));
  }
  // Открытые проекты — на запись, кроме того, что лежит внутри закрытого (каталог панели,
  // токены): запись глубже запрета открыла бы его.
  const openDirs = [];
  for (const path of parts.open.flatMap((p) => [p.workDir, p.dataDir]).filter(Boolean).map((dir) => resolve(dir))) {
    const taken = [...parts.own, ...openDirs].some((dir) => pathKey(dir) === pathKey(path));
    if (!taken && !denied.some((d) => isPathWithin(path, d))) openDirs.push(path);
  }
  // Закрытый проект внутри открытого остаётся только для чтения.
  const nestedClosed = readable.filter((path) => openDirs.some((dir) => isPathWithin(path, dir) && pathKey(dir) !== pathKey(path)));
  const needed = parts.foreign.some((f) => f.kind !== "console");
  let profile = null;
  // Причина — ключом словаря (locales/*/core-isolation.json): problems/warnings — её
  // русский текст для журналов, problemKeys/warningKeys — для окна и панели на их языке.
  let reasonKey = "";
  // Агент на локальной модели — всегда в песочнице без elevated (её задаёт мост): запись она
  // закрывает по профилю, а запрет чтения ("none") в ней не исполняется вовсе — Codex с таким
  // профилем команды не запускает («cannot enforce deny-read restrictions», исполнением
  // 0.179). Поэтому профиль — тот же, но без запретов чтения. Elevated владельца ему не дают.
  const windowsSandbox = codexUsesWindowsSandbox(platform);
  const unelevated = windowsSandbox && engineOf(agent.engine).windowsSandbox === "unelevated";
  if (agent.sandbox === "danger-full-access") {
    reasonKey = "isolation.problem.danger_full_access";
  } else if (denied.length && windowsSandbox && !unelevated && !codexElevatedSandbox(env)) {
    reasonKey = "isolation.problem.needs_elevated";
  } else if (denied.length) {
    if (unelevated) reasonKey = "isolation.problem.unelevated_reads";
    const ownMode = agent.sandbox === "read-only" ? "read" : "write";
    // Служебные папки проекта — только чтение: хук, дописанный агентом Codex, Claude или
    // git исполнили бы без песочницы. Действует и на ещё не созданные (исполнением, 0.166).
    const writeDirs = [project?.workDir, project?.dataDir, ...openDirs].filter(Boolean);
    const readOnlyDirs = ownMode === "write"
      ? writeDirs.flatMap((path) => PROJECT_READONLY_DIRS.map((name) => join(path, name)))
      : [];
    profile = {
      filesystem: [
        [":root", "read"],
        ...[project?.workDir, project?.dataDir, ...openDirs, join(stateDirOf(agent, env), "state", "outbox")].filter(Boolean).map((path) => [path, ownMode]),
        ...[...readOnlyDirs, ...(ownMode === "write" ? nestedClosed : [])].map((path) => [path, "read"]),
        ...(unelevated ? [] : denied.map((path) => [path, "none"])),
      ],
      network: agent.networkAccess === true,
    };
  }
  const reason = reasonKey ? translator("ru")(reasonKey) : "";
  return {
    // Без профиля (песочница workspace-write моста) рабочая папка пишется и так.
    needed, profile, writableRoots: [...(project?.dataDir ? [project.dataDir] : []), ...openDirs], denied, readable,
    // Отказ запуска — только когда агенту закрыт хоть один проект; иначе предупреждение.
    problems: reasonKey && needed ? [reason] : [], warnings: reasonKey && !needed ? [reason] : [],
    problemKeys: reasonKey && needed ? [reasonKey] : [], warningKeys: reasonKey && !needed ? [reasonKey] : [],
  };
}
