// Виды списков доступа агентов (guard.mjs): что из файла решает «кто может командовать»
// (проекция), сравнение с одобренным (уже, шире), общая часть для отката, замечания о виде
// файла и путь файла по id агента. Одобрения и сверка при запуске — guard.mjs.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { engineOf, isEngine } from "./engines.mjs";
import { folderNameIssue, idIssue } from "./id-rules.mjs";
import { readJsonOptional, stripBom } from "./fsutil.mjs";
import { TextError } from "./i18n.mjs";
import { agentStateDir, codexAgentStateDir, codexChannelsRoot, configPath, consoleHome, secretaryRoot } from "./paths.mjs";
import { canonical, text } from "./guard-store.mjs";

// --- Поверхности доступа агентов -----------------------------------------------
//
// Из файла берётся только то, что решает «кто может командовать агентом»
// (проекция). Остальное — оформление, незавершённые привязки — свободно меняется
// без одобрения: плагин сам пишет pending при каждом сообщении незнакомца.

const sortedUnique = (list) => [...new Set((Array.isArray(list) ? list : []).map((x) => String(x).trim()).filter(Boolean))].sort();

function projectClaude(raw) {
  const access = raw ?? {};
  const groups = {};
  for (const [id, group] of Object.entries(access.groups && typeof access.groups === "object" ? access.groups : {})) {
    groups[String(id)] = { requireMention: group?.requireMention !== false, allowFrom: sortedUnique(group?.allowFrom) };
  }
  return {
    dmPolicy: ["pairing", "allowlist", "disabled"].includes(access.dmPolicy) ? access.dmPolicy : "pairing",
    allowFrom: sortedUnique(access.allowFrom),
    groups,
    mentionPatterns: Array.isArray(access.mentionPatterns) ? sortedUnique(access.mentionPatterns) : [],
  };
}

/**
 * Поля, которые плагин прочитал бы НЕ так, как проекция. Плагин доверяет файлу:
 * `allowFrom.includes(id)` на СТРОКЕ — поиск подстроки («1001 6666» впускает
 * 6666), `requireMention ?? true` на 0 — «без упоминания», `mentionPatterns`
 * строкой — каждый символ как регулярное выражение. Проекция же отбросила бы
 * такие поля как пустые и назвала бы файл «сужением». Поэтому файл не того вида
 * сам по себе считается расширением и при запуске переписывается в канонический
 * вид — плагин читает ровно то, что сверили. Найдено ревью 31.10.2026.
 */
function claudeShapeProblems(raw) {
  const problems = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [text("guard.shape.not_object")];
  const ids = (list) => Array.isArray(list) && list.every((x) => typeof x === "string" && /^\d{1,20}$/.test(x));
  if (raw.dmPolicy !== undefined && !["pairing", "allowlist", "disabled"].includes(raw.dmPolicy)) problems.push(text("guard.shape.dm_policy"));
  if (raw.allowFrom !== undefined && !ids(raw.allowFrom)) problems.push(text("guard.shape.allow_from"));
  if (raw.groups !== undefined) {
    if (!raw.groups || typeof raw.groups !== "object" || Array.isArray(raw.groups)) problems.push(text("guard.shape.groups"));
    else for (const [gid, group] of Object.entries(raw.groups)) {
      if (!/^-\d{1,20}$/.test(gid)) problems.push(text("guard.shape.group_id", { group: gid }));
      if (!group || typeof group !== "object" || Array.isArray(group)) { problems.push(text("guard.shape.group_not_object", { group: gid })); continue; }
      if (group.requireMention !== undefined && typeof group.requireMention !== "boolean") problems.push(text("guard.shape.group_mention", { group: gid }));
      if (group.allowFrom !== undefined && !ids(group.allowFrom)) problems.push(text("guard.shape.group_allow_from", { group: gid }));
    }
  }
  if (raw.mentionPatterns !== undefined && !(Array.isArray(raw.mentionPatterns) && raw.mentionPatterns.every((p) => typeof p === "string"))) {
    problems.push(text("guard.shape.mention_patterns"));
  }
  return problems;
}
function applyClaude(raw, projection) {
  const next = { ...(raw ?? {}), dmPolicy: projection.dmPolicy, allowFrom: [...projection.allowFrom], pending: {} };
  const groups = {};
  for (const [id, group] of Object.entries(projection.groups)) {
    groups[id] = { ...((raw?.groups ?? {})[id] ?? {}), requireMention: group.requireMention, allowFrom: [...group.allowFrom] };
  }
  next.groups = groups;
  if (projection.mentionPatterns.length) next.mentionPatterns = [...projection.mentionPatterns];
  else delete next.mentionPatterns;
  return next;
}

/** Кто может писать агенту и при каких условиях. */
function compareClaude(approved, current) {
  if (canonical(approved) === canonical(current)) return "same";
  // «disabled» сам по себе списков не сужает: выключенная личка с дописанным
  // человеком, принятая как сужение, внесла бы его в одобренное, и он получил бы
  // доступ при следующем включении. Поэтому списки сравниваются всегда.
  const rank = { disabled: 0, allowlist: 1, pairing: 2 };
  let wider = false;
  if (rank[current.dmPolicy] > rank[approved.dmPolicy]) wider = true;
  if (current.allowFrom.some((id) => !approved.allowFrom.includes(id))) wider = true;
  for (const [id, group] of Object.entries(current.groups)) {
    const before = approved.groups[id];
    if (!before) { wider = true; continue; }
    if (before.requireMention && !group.requireMention) wider = true;
    // Пустой allowFrom группы у плагина — «любой участник».
    if (before.allowFrom.length > 0 && (group.allowFrom.length === 0 || group.allowFrom.some((u) => !before.allowFrom.includes(u)))) wider = true;
  }
  if (current.mentionPatterns.some((p) => !approved.mentionPatterns.includes(p))) wider = true;
  return wider ? "wider" : "narrower";
}

// --- Откат: только то, что разрешают И одобренное, И файл ------------------------------
//
// Откат целиком к одобренному возвращал и тех, кого владелец убрал, если в том же файле
// кого-то дописали: без кода, при каждом запуске (воспроизведено 01.12.2026). Общая часть
// никогда не шире одобренного, поэтому код ей не нужен. Часть файла, вид которой не
// разобрать, — не «всех убрали»: для неё берётся одобренное. raw — файл, из которого
// получена проекция current.
const common = (a, b) => a.filter((x) => b.includes(x));
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function meetClaude(approved, current, raw) {
  if (!isObject(raw)) return approved;
  const listed = (value) => value === undefined || Array.isArray(value);
  const rank = { disabled: 0, allowlist: 1, pairing: 2 };
  const policyKnown = raw.dmPolicy === undefined || raw.dmPolicy in rank;
  let { groups } = approved;
  if (raw.groups === undefined || isObject(raw.groups)) {
    groups = {};
    for (const [id, before] of Object.entries(approved.groups)) {
      const now = current.groups[id];
      if (!now) continue;
      const rawGroup = raw.groups[id];
      if (!isObject(rawGroup) || !listed(rawGroup.allowFrom)) { groups[id] = before; continue; }
      // Пустой allowFrom группы — «любой участник», поэтому пустое пересечение двух
      // непустых списков — это «никто»: группы быть не должно.
      const open = [before, now].filter((group) => group.allowFrom.length === 0).length;
      const allowFrom = open === 0 ? common(before.allowFrom, now.allowFrom) : [...before.allowFrom, ...now.allowFrom];
      if (open === 0 && allowFrom.length === 0) continue;
      groups[id] = { requireMention: before.requireMention || now.requireMention, allowFrom };
    }
  }
  return {
    dmPolicy: policyKnown && rank[current.dmPolicy] < rank[approved.dmPolicy] ? current.dmPolicy : approved.dmPolicy,
    allowFrom: listed(raw.allowFrom) ? common(approved.allowFrom, current.allowFrom) : approved.allowFrom,
    groups,
    mentionPatterns: listed(raw.mentionPatterns) ? common(approved.mentionPatterns, current.mentionPatterns) : approved.mentionPatterns,
  };
}

function meetChatProfiles(approved, current, raw) {
  return isObject(raw) && (raw.chats === undefined || isObject(raw.chats)) ? { full: common(approved.full, current.full) } : approved;
}

/** В списке есть кто-то (или любой — pairing). Выключенная личка не в счёт:
 *  люди в выключенном списке получат доступ, как только её включат. */
// --- Профили чатов агента Claude в режиме «сессия на чат» (docs/ЧАТЫ.md) ----------
// chats.json: { "chats": { "grp-123": { "profile": "full" } } }. Охраняется то, что
// РАСШИРЯЕТ доступ: список чатов с профилем full. Ограниченный профиль — умолчание, и
// запись «restricted» никому ничего не даёт, поэтому в проекцию не входит.
const CHAT_KEY_RE = /^(dm|grp)-\d{1,20}$/;
function projectChatProfiles(raw) {
  const chats = raw?.chats && typeof raw.chats === "object" ? raw.chats : {};
  return { full: Object.entries(chats).filter(([k, v]) => CHAT_KEY_RE.test(k) && v?.profile === "full").map(([k]) => k).sort() };
}
function chatProfileProblems(raw) {
  const problems = [];
  if (raw && typeof raw === "object" && raw.chats !== undefined && (typeof raw.chats !== "object" || Array.isArray(raw.chats))) problems.push(text("guard.shape.chats"));
  for (const [k, v] of Object.entries(raw?.chats && typeof raw.chats === "object" ? raw.chats : {})) {
    if (!CHAT_KEY_RE.test(k)) problems.push(text("guard.shape.chat_key", { chat: k }));
    else if (!["full", "restricted"].includes(v?.profile)) problems.push(text("guard.shape.chat_profile", { chat: k }));
  }
  return problems;
}
function applyChatProfiles(raw, projection) {
  const chats = raw?.chats && typeof raw.chats === "object" ? raw.chats : {};
  const kept = Object.fromEntries(Object.entries(chats).filter(([k, v]) => CHAT_KEY_RE.test(k) && v?.profile === "restricted"));
  for (const k of projection.full) kept[k] = { profile: "full" };
  return { ...(raw && typeof raw === "object" ? raw : {}), chats: kept };
}
function compareChatProfiles(approved, current) {
  if (canonical(approved) === canonical(current)) return "same";
  return current.full.every((k) => approved.full.includes(k)) ? "narrower" : "wider";
}

export function grantsSomeone(kind, projection) {
  if (kind === "claude-chats") return projection.full.length > 0;
  if (kind === "claude" || kind === "codex-registry") {
    return projection.dmPolicy === "pairing" || projection.allowFrom.length > 0 || Object.keys(projection.groups).length > 0;
  }
  return Object.values(projection).some(Boolean);
}

/** Сравнение одиночных полей: стало пустым — уже, стало другим — шире. */
function compareFields(approved, current) {
  if (canonical(approved) === canonical(current)) return "same";
  for (const key of Object.keys(current)) if (current[key] && current[key] !== approved[key]) return "wider";
  return "narrower";
}

export const KINDS = {
  claude: {
    labelKey: "guard.kind.claude",
    source: (id, env) => join(agentStateDir(id, env), "access.json"),
    // Нет файла — дефолт плагина: pairing с пустым списком.
    read: (path) => (existsSync(path) ? readJsonOptional(path) : {}),
    project: projectClaude,
    problems: claudeShapeProblems,
    apply: applyClaude,
    compare: compareClaude,
    meet: meetClaude,
    tokenFrom: (path) => {
      const envFile = join(resolve(path, ".."), ".env");
      if (!existsSync(envFile)) return "";
      const line = stripBom(readFileSync(envFile, "utf8")).split(/\r?\n/).find((l) => l.startsWith("TELEGRAM_BOT_TOKEN="));
      return line ? line.slice("TELEGRAM_BOT_TOKEN=".length).trim() : "";
    },
    ownerReachable: (projection, owner) => projection.allowFrom.includes(owner),
  },
  codex: {
    labelKey: "guard.kind.codex",
    // id — имя прежней папки агента, а не id реестра (folderNameIssue).
    folderId: true,
    source: (id, env) => join(codexChannelsRoot(env), id, "agent.json"),
    read: (path) => readJsonOptional(path) ?? {},
    project: (raw) => ({ allowedUserId: String(raw?.allowedUserId ?? "").trim() }),
    apply: (raw, projection) => ({ ...raw, allowedUserId: projection.allowedUserId }),
    compare: compareFields,
    tokenFrom: () => "",   // токен Codex зашифрован DPAPI; лаунчер передаёт его сам
    ownerReachable: (projection, owner) => projection.allowedUserId === owner,
  },
  // Агент реестра под мостом Codex (codex, deepseek, local): access.json в его каталоге —
  // формат плагина Claude: личка по списку допущенных и группы, как у плагина. Спаривания
  // у моста нет: оно в этом файле — «нестандартный вид», мост его не исполнит, а одобрять
  // то, что не действует, значило бы одобрять неизвестно что. Нет файла — никого
  // (у моста нет спаривания), а не дефолт плагина. Агент старой схемы (вид codex,
  // agent.json) по-прежнему знает только личку одного человека.
  "codex-registry": {
    labelKey: "guard.kind.codex",
    source: (id, env) => join(codexAgentStateDir(id, env), "access.json"),
    read: (path) => (existsSync(path) ? readJsonOptional(path) : { dmPolicy: "allowlist", allowFrom: [], groups: {} }),
    project: projectClaude,
    problems: (raw) => {
      const problems = claudeShapeProblems(raw);
      if (raw && typeof raw === "object" && raw.dmPolicy === "pairing") problems.push(text("guard.shape.codex_pairing"));
      return problems;
    },
    apply: applyClaude,
    compare: compareClaude,
    meet: meetClaude,
    tokenFrom: () => "",   // токен Codex зашифрован DPAPI; лаунчер передаёт его сам
    ownerReachable: (projection, owner) => projection.allowFrom.includes(owner),
  },
  // Кому из чатов агента расширен профиль инструментов (режим «сессия на чат»: роутер Claude и
  // мост Codex). Токен — по движку агента в реестре: у агента Claude — его .env, у агента под
  // мостом Codex токен зашифрован, и его передаёт лаунчер (.env Claude с тем же id — чужой бот:
  // остался от прежнего движка). Нет файла — расширений нет: личка владельца full и без него,
  // остальные restricted.
  "claude-chats": {
    labelKey: "guard.kind.claude_chats",
    source: (id, env) => join(consoleHome(env), "agents", id, "chats.json"),
    read: (path) => (existsSync(path) ? readJsonOptional(path) : { chats: {} }),
    project: projectChatProfiles,
    problems: chatProfileProblems,
    apply: applyChatProfiles,
    compare: compareChatProfiles,
    meet: meetChatProfiles,
    tokenFrom: (path, env = process.env) => {
      const id = resolve(path, "..").split(/[\\/]/).pop();
      if (registryGuardKind(id, env) !== "claude") return "";
      const envFile = join(agentStateDir(id, env), ".env");
      if (!existsSync(envFile)) return "";
      const line = stripBom(readFileSync(envFile, "utf8")).split(/\r?\n/).find((l) => l.startsWith("TELEGRAM_BOT_TOKEN="));
      return line ? line.slice("TELEGRAM_BOT_TOKEN=".length).trim() : "";
    },
    // Адресат тревоги — владелец из 2FA; писал ли он боту, видно только по списку доступа
    // агента, а не по профилям. Не дошло — alertOwner честно вернёт причину.
    ownerReachable: () => true,
  },
  secretary: {
    labelKey: "guard.kind.secretary",
    folderId: true,
    source: (id, env) => join(secretaryRoot(env), id, "secretary.json"),
    read: (path) => readJsonOptional(path) ?? {},
    project: (raw) => ({
      businessOwnerUsername: String(raw?.businessOwnerUsername ?? "").trim().replace(/^@/, "").toLowerCase(),
      operatorChatId: String(raw?.operatorChatId ?? "").trim(),
      // Поле есть, только если задано: прежние одобрения остаются верными.
      ...(String(raw?.businessOwnerId ?? "").trim() ? { businessOwnerId: String(raw.businessOwnerId).trim() } : {}),
    }),
    apply: ({ businessOwnerId: _dropped, ...raw }, projection) => ({ ...raw, ...projection }),
    // Удаление businessOwnerId меняет обслуживаемый аккаунт, а не сужает доступ.
    compare: (approved, current) => (approved.businessOwnerId && !current.businessOwnerId ? "wider" : compareFields(approved, current)),
    tokenFrom: (path) => { try { return String(readJsonOptional(path)?.token ?? "").trim(); } catch { return ""; } },
    ownerReachable: (projection, owner) => projection.operatorChatId === owner,
  },
};

export function kindOf(kind) {
  const spec = KINDS[kind];
  if (!spec) throw new TextError("guard.error.unknown_kind", { kind });
  return spec;
}

/** id, из которого строится путь: «..\\x», «a/b», «con» или пустой вывели бы файл за пределы
 *  корня. У агентов реестра — правило id (как stateDir в paths.mjs), у видов, чей id — имя
 *  прежней папки (folderId: Codex старой схемы, секретарь), — имя одной папки: такие имена
 *  старше правила id и бывают с заглавными и «_», и данные прошлых версий должны читаться. */
export function checkPathId(id, folder) {
  const issue = folder ? folderNameIssue(id) : idIssue(id);
  if (issue) throw new TextError("guard.error.bad_id", { id: JSON.stringify(String(id ?? "")), reason: issue });
}

/** Каталог вне стандартного корня (лаунчер секретаря получает -AgentDir) — путь из него. */
export function sourcePath(kind, id, env, dir) {
  const spec = kindOf(kind);
  if (!dir) {
    checkPathId(id, spec.folderId);
    return spec.source(id, env);
  }
  const name = { claude: "access.json", codex: "agent.json", "codex-registry": "access.json", "claude-chats": "chats.json", secretary: "secretary.json" }[kind];
  return join(resolve(dir), name);
}

export function readProjection(kind, id, { env = process.env, dir = "" } = {}) {
  const spec = kindOf(kind);
  const path = sourcePath(kind, id, env, dir);
  return { path, raw: spec.read(path), projection: spec.project(spec.read(path)) };
}

/** Вид общего списка агента реестра (guardKind его движка) или null — агента нет. */
function registryGuardKind(id, env = process.env) {
  let agents = [];
  try { agents = readJsonOptional(configPath(env))?.agents; } catch { agents = []; }
  const agent = (Array.isArray(agents) ? agents : []).find((a) => String(a?.id) === String(id));
  return agent && isEngine(agent.engine) ? engineOf(agent.engine).guardKind : null;
}
