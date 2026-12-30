// Таблица возможностей движков: что умеет и как устроен каждый движок агента.
//
// Один источник — engines.json рядом с этим модулем; его же читает консольная панель
// (panel/engines.ps1), так что ветки Node и PowerShell расходиться не могут.
// Решение «у этого движка так, у того иначе» берётся отсюда, а не сравнением
// `engine === "codex" ? … : …`: третий движок при таком сравнении молча стал бы Claude.
// Неизвестный движок — отказ с понятным текстом (engineOf), а не чужое поведение.
// Отсутствующее поле engine в реестре — Claude: так записаны агенты первых версий.
// Список полей и их смысл — docs/АРХИТЕКТУРА.md, «Таблица движков».

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(readFileSync(join(here, "engines.json"), "utf8").replace(/^\uFEFF/, ""));

const freezeValue = (v) => (Array.isArray(v) ? Object.freeze([...v]) : v && typeof v === "object" ? Object.freeze({ ...v }) : v);
const freeze = (entry) => Object.freeze(Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, freezeValue(v)])));

/** { id → возможности } — только чтение. */
export const ENGINE_TABLE = Object.freeze(Object.fromEntries(raw.engines.map((e) => [e.id, freeze(e)])));
/** Движки по порядку таблицы: ["claude", "codex", "local", "deepseek"]. */
export const ENGINES = Object.freeze(raw.engines.map((e) => e.id));
/** Движок агента, у которого в реестре поле engine не записано. */
export const DEFAULT_ENGINE = raw.default;

/** Поля, которые обязана задать каждая запись таблицы (tests/test-engines.mjs). */
export const ENGINE_FIELDS = Object.freeze([
  "id", "label", "service", "harness", "guardKind", "chatsGuardKind", "tokenStore", "runtimeSubdir", "pidFile",
  "ownFiles", "channelsEnv", "registryFields", "defaultModel", "modelSource", "efforts", "defaultEffort", "fieldScales", "needsLogin", "account",
  "hasSubscriptionUsage", "authFailureKind", "dmPolicies", "defaultDmPolicy", "pairing", "groups", "perChat",
  "replyTool", "timerInbox", "timerCli", "liveModelSwitch", "wake", "voiceInput", "photoInput", "imageGen",
  "webSearch", "maxConcurrency", "trust", "modelServer", "windowsSandbox", "groupTextApprovals", "sharedGroupOrders", "toolProfile", "turnLimits",
]);

const blank = (id) => id === undefined || id === null || id === "";

/** Отказ «движок … пока не поддерживается» — ключом словаря, как TextError (messageOf
 *  переведёт его на язык панели). i18n.mjs здесь не подключается: таблицу читает paths.mjs,
 *  а он должен грузиться без словарей. Русский текст равен словарю (tests/test-engines.mjs). */
export class EngineError extends Error {
  constructor(engine) {
    super(`движок ${engine} пока не поддерживается`);
    this.key = "registry.agent.engine_unsupported";
    this.params = { engine };
  }
}

/** Знает ли таблица этот движок (пустой — движок по умолчанию). */
export function isEngine(id) {
  return blank(id) || Object.hasOwn(ENGINE_TABLE, String(id));
}

/** Возможности движка; неизвестный — исключение «движок … пока не поддерживается». */
export function engineOf(id) {
  const key = blank(id) ? DEFAULT_ENGINE : String(id);
  if (!Object.hasOwn(ENGINE_TABLE, key)) throw new EngineError(key);
  return ENGINE_TABLE[key];
}

/** Возможности движка агента реестра (agent.engine). */
export const engineOfAgent = (agent) => engineOf(agent?.engine);

/** Движок агента — его id после проверки по таблице: "claude" | "codex" | "local" | "deepseek". */
export const engineIdOf = (agent) => engineOfAgent(agent).id;

/** Агент в режиме «сессия на чат»: только у движка, который этот режим умеет. */
export const perChatAgent = (agent) => engineOfAgent(agent).perChat && agent?.chatRouting?.mode === "per-chat";

/** Вид списка доступа агента для сверки 2FA (console-core/guard.mjs). */
export const guardKindOf = (engine) => engineOf(engine).guardKind;

/** Виды сверки доступа агента: общий список и, в режиме «сессия на чат», полномочия чатов. */
export function guardKindsOf(agent) {
  const caps = engineOfAgent(agent);
  return [caps.guardKind, ...(caps.chatsGuardKind && perChatAgent(agent) ? [caps.chatsGuardKind] : [])];
}

/** Вся таблица для веб-страницы: она решает по тем же полям, что и сервер. */
export function engineTableForPage() {
  return Object.fromEntries(ENGINES.map((id) => [id, { ...ENGINE_TABLE[id] }]));
}

/**
 * Движок, чьи каталоги агентов делит этот (одна переменная channelsEnv — один корень): у
 * агента на локальной модели каталог там же, где у агентов Codex, — ведущий у них один.
 */
export const dirEngineOf = (id) => {
  const caps = engineOf(id);
  return ENGINES.find((e) => ENGINE_TABLE[e].channelsEnv === caps.channelsEnv);
};

/** Возможности движка или null, если такого нет (для разбора чужих данных: ключей, снимков). */
export const knownEngine = (id) => (typeof id === "string" && Object.hasOwn(ENGINE_TABLE, id) ? ENGINE_TABLE[id] : null);

// Роутер чатов и чаты «сессии на чат» лежат в каталоге состояния движка (runtimeSubdir): у
// Claude — прямо в каталоге агента (router\status.json, chats\<ключ>), у движков под мостом
// Codex — в его state. Путь строится только здесь: панель, служба и веб читают одно и то же
// (зеркало для PowerShell — Get-EngineRouterStatusPath и Get-EngineChatsDir в panel/engines.ps1).
/** Каталог роутера чатов агента: <stateDir>[/<runtimeSubdir>]/router. */
export const routerDirOf = (stateDir, engine) => join(stateDir, engineOf(engine).runtimeSubdir, "router");
/** status.json роутера чатов: его pid и чаты с состояниями. */
export const routerStatusPath = (stateDir, engine) => join(routerDirOf(stateDir, engine), "status.json");
/** Каталог чатов «сессии на чат»: <stateDir>[/<runtimeSubdir>]/chats; с ключом — каталог одного чата. */
export const chatsDirOf = (stateDir, engine, key = "") => join(stateDir, engineOf(engine).runtimeSubdir, "chats", key);
