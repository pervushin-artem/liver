// Кого служба Linux и macOS может запускать и что каждый делает (docs/ПЕРЕНОС.md).
// Только чтение. Запуск, остановка и память о процессах — agent-process.mjs.
// Чтение файлов агентов (readRegistry, readSecretaries, readActivityFiles) отделено от того,
// что из прочитанного следует (fleetFrom, activityFrom): вторые файлов агентов не читают
// (пути каталогов строит paths.mjs).

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseAgentKey } from "../agent-status.mjs";
import { hasCodexToken, readCodexToken } from "../codex-token.mjs";
import { normalizeConfig } from "../config.mjs";
import { chatsDirOf, engineOf, guardKindsOf, isEngine, knownEngine, perChatAgent, routerDirOf, routerStatusPath } from "../engines.mjs";
import { hasBotToken, readBotToken } from "../envfile.mjs";
import { readJsonOptional, readJsonOrDefault, stripBom } from "../fsutil.mjs";
import { TextError } from "../i18n.mjs";
import { accessStatus, approvalStore } from "../guard.mjs";
import { pathOwnerProject } from "../isolation.mjs";
import { isolationLaunchPlan } from "../launch-plan.mjs";
import { configPath, secretaryRoot, stateDirOrProblem } from "../paths.mjs";
import { SUPERVISOR_POLICY } from "../supervisor-policy.mjs";
import { createConsoles } from "../platform/consoles.mjs";
import { readInbox } from "../timers.mjs";
import { limitActive, limitUntil } from "../usage-limit.mjs";

const launcher = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const SCRIPTS = { codex: launcher("launch-codex.mjs"), claude: launcher("launch-claude-chats.mjs"), shared: launcher("launch-claude-shared.mjs"), secretary: launcher("launch-secretary.mjs") };
// Файл состояния моложе этого — его владелец жив и работает (supervisor-policy.json, router).
const ROUTER_FRESH_MS = SUPERVISOR_POLICY.router.freshSeconds * 1000;

// Есть ли tmux: снимок флота собирается каждые несколько секунд, поэтому «есть» запоминается,
// а «нет» перепроверяется раз в минуту — поставили tmux, и служба увидит без перезапуска.
let tmuxSeen = { ok: false, at: -Infinity };
function hasConsoles(now = Date.now()) {
  if (!tmuxSeen.ok && now - tmuxSeen.at >= 60_000) tmuxSeen = { ok: createConsoles().available(), at: now };
  return tmuxSeen.ok;
}

/** Ведущий строки флота: claude | codex (по таблице движков) или secretary. Чтение файлов
 *  состояния — по ведущему: у агента под мостом Codex они в state, у Claude — свои. */
export const harnessOf = (agent) => knownEngine(agent?.kind)?.harness ?? String(agent?.kind ?? "");
/** Движок агента флота для путей (engines.mjs); не движок (секретарь) — движок по умолчанию. */
export const pathEngineOf = (agent) => knownEngine(agent?.kind)?.id;

// Реестр для службы. Разобранный помнится, пока текст файла тот же: флот собирается каждые
// несколько секунд. Испорченный (правка руками, запись на полуслове) — служба работает по
// последнему прочитанному списку, как супервизор Windows (Update-BotsFromRegistry), а
// причину отдаёт registryProblem: служба пишет её в журнал один раз. Удалённый на ходу — тоже
// прежний список (как у Windows); файла не было с запуска службы — агентов реестра нет.
// Разбирается тот же текст, что сравнивается: второе чтение могло бы застать другой файл.
const registries = new Map(); // путь реестра -> { raw, config, error }
export function readRegistry(env = process.env) {
  const path = configPath(env);
  const known = registries.get(path);
  let raw;
  try { raw = readFileSync(path, "utf8"); }
  catch (error) {
    if (error.code !== "ENOENT") return remember(path, { raw: undefined, config: known?.config ?? null, error });
    raw = null;
  }
  if (known && known.raw === raw) return known;
  if (raw === null) return remember(path, { raw, config: known?.config ?? null, error: null });
  let parsed;
  try { parsed = JSON.parse(stripBom(raw)); }
  catch (error) { return remember(path, { raw, config: known?.config ?? null, error: new TextError("registry.config.bad_json", { path, error: error.message }) }); }
  try { return remember(path, { raw, config: normalizeConfig(parsed), error: null }); }
  catch (error) { return remember(path, { raw, config: known?.config ?? null, error }); }
}
function remember(path, entry) {
  registries.set(path, entry);
  return entry;
}
/** Почему реестр не читается (ошибка ядра с ключом словаря) или null. */
export const registryProblem = (env = process.env) => readRegistry(env).error;

/**
 * Все агенты: {key, kind, name, role, model, project, enabled, stateDir, problem, script, arg, checks,
 * scripts, shared, unsupported}. problem — {key, params}, если каталог агента не определить
 * (stateDir тогда null): такого служба не запускает и не опрашивает. scripts — чьи процессы считать своими. shared — Claude в общем режиме: живёт в консоли tmux
 * (launch-claude-shared.mjs); unsupported — запустить нечем: нет tmux.
 */
export function listFleet({ env = process.env, consoles = hasConsoles } = {}) {
  return fleetFrom({ config: readRegistry(env).config, secretaries: readSecretaries(env), consoles, env });
}

/** Каталоги секретарей с настройками: [{name, stateDir, settings}]. Только чтение диска. */
function readSecretaries(env = process.env) {
  const root = secretaryRoot(env);
  const found = [];
  for (const entry of existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []) {
    const stateDir = join(root, entry.name);
    if (!entry.isDirectory() || !existsSync(join(stateDir, "secretary.json"))) continue;
    found.push({ name: entry.name, stateDir, settings: readJsonOrDefault(join(stateDir, "secretary.json")) ?? {} });
  }
  return found;
}

/**
 * Флот из прочитанного: разобранный реестр (config, может быть null) и секретари
 * (readSecretaries). Файлов агентов не читает; env — для путей их каталогов (stateDirOrProblem,
 * paths.mjs), consoles() — есть ли tmux.
 */
export function fleetFrom({ config, secretaries, consoles, env = process.env }) {
  // Агента незнакомого движка (реестр более новой версии) служба не поднимает вовсе — ни им
  // самим, ни как агента Claude; validateConfig называет его проблемой реестра.
  const fleet = (config?.agents ?? []).filter((agent) => isEngine(agent.engine)).map((agent) => {
    // Всё по таблице движков.
    const caps = engineOf(agent.engine);
    const kind = caps.id;
    // Общий режим — одна сессия в консоли tmux: у ведущего Claude без «сессии на чат».
    const shared = caps.harness === "claude" && !perChatAgent(agent);
    const guard = guardKindsOf(agent);
    // Каталог не определить (негодный проект в реестре) — только этот агент «сломан»: путей
    // у него нет, служба его не трогает, а команды отвечают причиной (problem).
    const { stateDir, problem } = stateDirOrProblem(agent, env);
    return {
      key: `${kind}:${agent.id}`, kind, name: agent.id, role: agent.role || agent.purpose, model: agent.defaultModel,
      project: agent.project || null, enabled: agent.enabled, stateDir, problem, script: SCRIPTS[shared ? "shared" : caps.harness], arg: agent.id,
      checks: guard.map((name) => ({ kind: name, id: agent.id })), shared,
      // «Сессия на чат» у движка под мостом Codex: состояние — из status.json моста (activityOf).
      perChat: caps.harness === "codex" && perChatAgent(agent),
      scripts: caps.harness === "claude" ? [SCRIPTS.claude, SCRIPTS.shared] : [SCRIPTS[caps.harness]],
      unsupported: shared && !consoles(),
    };
  });
  for (const { name, stateDir, settings } of secretaries) {
    // Проект — как у панели Windows: явный из настроек или тот, в чьей папке лежат знания.
    const project = config?.projects?.some((p) => p.id === settings.project) ? settings.project : pathOwnerProject(config, String(settings.knowledgeDir ?? "")) || null;
    fleet.push({
      key: `secretary:${name}`, kind: "secretary", name, role: "", model: String(settings.model ?? ""),
      // Режим виден в таблице: спутать «черновики» с «отвечает сам от вашего имени» — самая
      // дорогая ошибка чтения этой строки (панель Windows показывает его в колонке модели).
      autoReply: settings.draftMode === false,
      project, enabled: true, stateDir, problem: null, script: SCRIPTS.secretary, arg: stateDir,
      checks: [{ kind: "secretary", id: name, dir: stateDir }], scripts: [SCRIPTS.secretary], shared: false, unsupported: false,
    });
  }
  // Имя с недопустимыми знаками панель не примет ни в снимке, ни в команде.
  return fleet.filter((agent) => parseAgentKey(agent.key));
}

export function hasToken(agent, { env = process.env } = {}) {
  const store = knownEngine(agent.kind)?.tokenStore;
  if (store === "codex-token") return hasCodexToken(agent.stateDir, { env });
  if (store === "env-file") return hasBotToken(agent.stateDir);
  return Boolean(String(readJsonOrDefault(join(agent.stateDir, "secretary.json"))?.token ?? "").trim());
}

/** Доступ не одобрен или подделан: лаунчер всё равно откажет, и подъёмы только слали бы тревоги. */
export function accessBlocked(agent, { env = process.env, status = accessStatus } = {}) {
  // Хранилище — на одного агента, а не на проход службы: между агентами она ждёт, и одобрение могло смениться.
  const store = approvalStore(env);
  return agent.checks.some(({ kind, id, dir = "" }) => ["unapproved", "tampered", "error"].includes(status(kind, id, { env, dir, store }).state));
}

/**
 * Агента Codex нечем изолировать (проектов несколько, а песочница не делит их), и работа
 * без изоляции не разрешена: лаунчер откажет, подъёмы шли бы по кругу до «падает».
 * Как у супервизора Windows — состояние «НЕТ ИЗОЛЯЦИИ» без попыток подъёма.
 */
export function isolationBlocked(agent, { env = process.env, plan = isolationLaunchPlan } = {}) {
  if (harnessOf(agent) !== "codex") return false;
  const { config } = readRegistry(env);
  const entry = config?.agents?.find((a) => a.id === agent.name);
  // Нет в реестре — решать нечего: старой схеме изоляцию проверяет сам мост.
  if (!entry || entry.allowNoIsolation) return false;
  return plan(agent.name, { env, config }).problems.length > 0;
}

/** Токен для пробы Telegram. У секретаря не нужен: он не спит. */
export function botToken(agent, { env = process.env } = {}) {
  return knownEngine(agent.kind)?.tokenStore === "codex-token" ? readCodexToken(agent.stateDir, { env }) : readBotToken(agent.stateDir);
}

// Мост Codex сам выполнит задание, но должен успеть подняться к сроку.
const CODEX_LEAD_MS = SUPERVISOR_POLICY.schedule.codexLeadMinutes * 60_000;
const namesIn = (dir) => {
  try { return readdirSync(dir); } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
};
// Нет файла — null; не прочитался — исключение: «не знаю» не значит «пусто».
const readStrict = readJsonOptional;

/**
 * Есть ли у агента работа, о которой Telegram уже не скажет: принятые сообщения, задания
 * таймеров, срок расписания Codex. Не прочиталось — «да»: спать с такой работой нельзя.
 */
export function pendingWork(agent, { env = process.env, now = Date.now() } = {}) {
  try {
    if (harnessOf(agent) === "codex") {
      const state = readStrict(join(agent.stateDir, "state", "state.json"));
      if (state?.queuedInputs?.length || state?.startingInput) return true;
      const schedule = readStrict(join(agent.stateDir, "state", "schedule.json"));
      // Просроченное по сроку жизни задание мост просто удалит.
      const crons = (schedule?.crons ?? []).filter((c) => !(Date.parse(c.expiresAt) <= now)).map((c) => c.nextRunAt);
      return [...crons, ...(schedule?.wakeups ?? []).map((w) => w.runAt)].some((at) => Date.parse(at) - CODEX_LEAD_MS <= now);
    }
    if (namesIn(join(routerDirOf(agent.stateDir, pathEngineOf(agent)), "unsaved")).some((name) => name.endsWith(".json"))) return true;
    if (readInbox(agent.name, env).length) return true;
    const chats = chatsDirOf(agent.stateDir, pathEngineOf(agent));
    return namesIn(chats).some((chat) => {
      const queue = join(chats, chat, "queue");
      // Контекст группы хода не начинает: ради него не будят.
      return namesIn(queue).some((name) => /^\d{14}\.json$/.test(name) && !readStrict(join(queue, name))?.contextOnly);
    });
  } catch { return true; }
}

/**
 * Номер лаунчера, который агент сам записал о себе: bridge.pid (Codex, секретарь) или pid в
 * status.json роутера и общего режима. По нему служба находит копию, запущенную вручную,
 * мимо неё: иначе её подъём упирался бы в замок, а агент выглядел бы упавшим.
 */
export function claimedPid(agent) {
  let pid = null;
  if (harnessOf(agent) === "claude") pid = readJsonOrDefault(agent.shared ? join(agent.stateDir, "shared", "status.json") : routerStatusPath(agent.stateDir, pathEngineOf(agent)))?.pid;
  else {
    try { pid = Number(readFileSync(join(agent.stateDir, knownEngine(agent.kind)?.runtimeSubdir ?? "", "bridge.pid"), "utf8").trim()); } catch { pid = null; }
  }
  return Number.isSafeInteger(pid) && pid > 1 ? pid : 0;
}

/** Мост Codex при прошлом запуске сам проверил изоляцию, и она не прошла (state.isolation.ok). */
export function isolationSelfCheckFailed(agent) {
  if (harnessOf(agent) !== "codex") return false;
  return readJsonOrDefault(join(agent.stateDir, "state", "state.json"))?.isolation?.ok === false;
}

/**
 * Состояние агента «сессии на чат» по status.json роутера (Claude) или моста Codex: худшее из
 * состояний чатов. Лимит подписки общий для всех чатов агента: один чат упёрся — упрётся и любой.
 */
function chatsActivity(status, engine) {
  const chats = Array.isArray(status.chats) ? status.chats : [];
  const worst = ["isolation-blocked", "loop-paused", "permission-wait", "limit", "working", "queued"].find((state) => chats.some((c) => c.state === state));
  return { state: worst ?? "idle", chats, lastActivity: chats.map((c) => c.lastActivity).filter(Boolean).sort().at(-1) ?? null,
    limit: worst === "limit" ? { until: chats.map((c) => (c.state === "limit" ? c.limitUntil : null)).filter(Boolean).sort().at(-1) ?? null, engine } : null };
}

/**
 * Последнее сообщение секретаря (ISO или null): самая свежая запись переписки
 * (conversations/<чат>.json) или разговора с оператором (operator-dialogue.json). Не время
 * запуска службы: по нему «последнее сообщение» давно запущенного секретаря врало. Та же
 * формула на Windows — Get-SecretaryLastActivity в panel/secretary-watch.ps1.
 */
export function secretaryLastActivity(stateDir) {
  const dir = join(stateDir, "conversations");
  let names = [];
  try { names = readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => join(dir, name)); } catch { /* переписки ещё нет */ }
  let newest = 0;
  for (const path of [join(stateDir, "operator-dialogue.json"), ...names]) {
    try { newest = Math.max(newest, statSync(path).mtimeMs); } catch { /* файла нет */ }
  }
  return newest ? new Date(newest).toISOString() : null;
}

/** Чем занят живой агент: {state, channel, chats, lastActivity}. pid — процесс лаунчера, он же и мост. */
export function activityOf(agent, pid, { now = Date.now() } = {}) {
  return activityFrom(agent, pid, readActivityFiles(agent, pid), { now });
}

/**
 * Файлы, по которым видно, чем занят живой агент (только чтение): статус лаунчера общего
 * режима (shared), статус роутера чатов или моста «сессии на чат» (router), bridge.pid моста
 * и секретаря (bridgePid, 0 — нет), state.json моста (state), последнее сообщение секретаря.
 * bridge.pid не этого процесса — остальное не читается: мост ещё поднимается.
 */
function readActivityFiles(agent, pid) {
  // Пишет лаунчер общего режима по транскрипту сессии (launch-claude-shared.mjs).
  if (agent.shared) return { shared: readJsonOrDefault(join(agent.stateDir, "shared", "status.json")) };
  if (harnessOf(agent) === "claude") return { router: readJsonOrDefault(routerStatusPath(agent.stateDir, pathEngineOf(agent))) };
  const own = join(agent.stateDir, knownEngine(agent.kind)?.runtimeSubdir ?? "");
  let bridgePid = 0;
  try { bridgePid = Number(readFileSync(join(own, "bridge.pid"), "utf8")); } catch { /* мост ещё не поднялся */ }
  if (bridgePid !== pid) return { bridgePid };
  if (agent.kind === "secretary") return { bridgePid, secretaryLastActivity: secretaryLastActivity(agent.stateDir) };
  const state = readJsonOrDefault(join(own, "state.json"));
  // Разлогин решает раньше чатов (activityFrom): статус роутера тогда не нужен.
  return { bridgePid, state, router: agent.perChat && !state?.authFailure ? readJsonOrDefault(routerStatusPath(agent.stateDir, pathEngineOf(agent))) : null };
}

/**
 * Чем занят живой агент — по прочитанным файлам (readActivityFiles). Диска не трогает. channel —
 * слышит ли он Telegram: роутер чатов, мост и секретарь держат канал сами (их процесс поднялся и
 * отметился), за плагин общего режима отвечает его лаунчер; null — лаунчер прошлой версии молчит.
 */
export function activityFrom(agent, pid, files, options) {
  const seen = activityState(agent, pid, files, options);
  const up = seen.state !== "starting";
  return { ...seen, channel: up && agent.shared ? files.shared.channel ?? null : up };
}

function activityState(agent, pid, files, { now = Date.now() } = {}) {
  const starting = { state: "starting", chats: null, lastActivity: null };
  if (agent.shared) {
    const status = files.shared;
    if (status?.pid !== pid || !(now - Date.parse(status.updatedAt) < ROUTER_FRESH_MS)) return starting;
    const consolePid = Number.isSafeInteger(status.consolePid) && status.consolePid > 0 ? status.consolePid : null;
    const state = String(status.state || "idle");
    return { state, chats: null, lastActivity: status.lastActivity ?? null, wake: status.wake ?? null, consolePid, helpers: status.helpers === true,
      limit: state === "limit" ? { until: limitUntil(status.limit, now), engine: "claude" } : null };
  }
  if (harnessOf(agent) === "claude") {
    const status = files.router;
    // Чужой или старый файл остался от прошлого запуска.
    if (status?.pid !== pid || !(now - Date.parse(status.updatedAt) < ROUTER_FRESH_MS)) return starting;
    return chatsActivity(status, "claude");
  }
  if (files.bridgePid !== pid) return starting;
  if (agent.kind === "secretary") return { ...starting, state: "online", lastActivity: files.secretaryLastActivity };
  const state = files.state;
  // Разлогин должен увидеть человек: со сном он выглядел бы обычным спящим.
  if (state?.authFailure) return { ...starting, state: "need-login" };
  // «Сессия на чат» у моста Codex: чаты и их состояния — в status.json моста, формат роутера Claude.
  if (agent.perChat) {
    const status = files.router;
    if (status?.pid === pid && now - Date.parse(status.updatedAt) < ROUTER_FRESH_MS) {
      const activity = chatsActivity(status, "codex");
      // Лимит подписки общий для всех чатов агента (state.usageLimit): чат, ещё не упиравшийся в
      // него, и чаты прошлого запуска моста его не показывают, а агент всё равно «ЛИМИТ».
      if (["working", "queued", "idle"].includes(activity.state) && limitActive(state?.usageLimit, now)) {
        return { ...activity, state: "limit", limit: { until: limitUntil(state.usageLimit, now), engine: "codex" } };
      }
      return activity;
    }
  }
  if (state?.activeTurnId || state?.startingInput || state?.queuedInputs?.length) return { ...starting, state: "working" };
  // Лимит подписки ChatGPT: мост отметил отказ хода (usageLimit), срок ещё не прошёл.
  if (limitActive(state?.usageLimit, now)) return { ...starting, state: "limit", limit: { until: limitUntil(state.usageLimit, now), engine: "codex" } };
  // Ход закончен, а помощники агента работают (codex-bridge/helper-threads.mjs). Лимит важнее: новый ход не пойдёт.
  return { ...starting, state: state?.helpersActive ? "working" : "idle" };
}
