// Агент на локальной модели (движок local таблицы движков): тот же мост и тот же
// `codex app-server`, но модель — на этой машине, за шлюзом сервера моделей
// (console-core/model-server/, console-core/model-gateway/). Здесь — всё, чем такой агент
// отличается от агента Codex, отдельными функциями без побочных эффектов: где шлюз, ключи
// провайдера для `-c`, урезанный набор инструментов и памятка, класс хода для очереди
// шлюза и пределы хода. Устройство и проверки — docs/АРХИТЕКТУРА.md, «Агент на локальной
// модели»; цифры — спайк 2 (PLAN 5.9).
//
// Ключ агента к шлюзу (issueAgentKey) живёт только в памяти моста и в окружении app-server
// (LIVER_LOCAL_KEY, его называет env_key провайдера): не в командной строке, не в файлах, не в
// журнале. Командам модели его не видно — shell_environment_policy моста (child-env.mjs) его
// не пропускает.
//
// Агент на DeepSeek (движок deepseek) идёт тем же путём: шлюз — свой, в том же сервере моделей
// (порт deepseekPort), ключ шлюза — свой на агента; ключа DeepSeek мост не видит. Отличия —
// полный набор инструментов и правил моста (toolProfile "full"), своё имя провайдера и окно.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { CODEX_PROVIDER_LIMITS, modelServerStatus, readConfig } from "../console-core/model-server/index.mjs";
import { readDeepseekCatalog } from "../console-core/deepseek.mjs";
import { TURN_CLASS_PATH } from "../console-core/model-gateway/index.mjs";
import { codexUsesWindowsSandbox } from "../console-core/platform/codex-binary.mjs";
import { pathFlavor } from "../console-core/platform/paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** Имя провайдера в `-c model_providers.<имя>` и переменная его ключа. */
export const LOCAL_PROVIDER = "liver_local";
export const LOCAL_KEY_ENV = "LIVER_LOCAL_KEY";
/** Провайдер Codex по движку агента: имя в `-c model_providers.<имя>` и подпись. */
export const PROVIDERS = Object.freeze({
  local: Object.freeze({ id: LOCAL_PROVIDER, name: "Liver local model" }),
  deepseek: Object.freeze({ id: "liver_deepseek", name: "Liver DeepSeek" }),
});

/**
 * Функции Codex, которые урезанная сборка выключает (спайк 2, «slim»): их инструменты и
 * подсказки — тысячи токенов промпта, а слабой модели они только мешают. Проверено
 * исполнением на Codex 0.179: `-c features.<имя>=false` app-server принимает.
 */
export const LOCAL_FEATURES_OFF = Object.freeze([
  "goals", "view_image", "apps", "image_generation", "plugins", "tool_suggest", "computer_use", "browser_use",
  "sleep_tool", "hooks", "multi_agent",
]);

/**
 * Функции Codex, которые агенту на облачной модели (полный набор инструментов) выключены: у
 * DeepSeek нет генерации картинок и управления компьютером через Codex, а картинки модели шлюз
 * заменяет пометкой; подагенты умножили бы расход денег.
 */
export const CLOUD_FEATURES_OFF = Object.freeze(["view_image", "image_generation", "computer_use", "browser_use", "multi_agent"]);

/** Инструменты панели урезанной сборки: файл в Telegram, письмо агенту, таймеры (спайк 2). */
export const SLIM_PANEL_TOOLS = Object.freeze(["TelegramFileReply", "AgentMessage", "PanelTimers"]);

/** Доля окна, после которой Codex сжимает разговор (PLAN 5.5: ≈ 60 %). */
export const AUTO_COMPACT_SHARE = 0.6;

/**
 * Где шлюз сервера моделей сейчас. → { ok: true, port, modelId, contextWindow, backend } |
 * { ok: false, reason: "disabled" | "config" | "not_running" }. Только файлы демона: ни сети,
 * ни ключа.
 */
export function readLocalGateway(env = process.env, engine = "local") {
  const status = modelServerStatus(env);
  if (engine === "deepseek") {
    if (!status.deepseek?.enabled) return { ok: false, reason: status.configError ? "config" : "deepseek_disabled" };
    if (!status.running || !Number.isInteger(status.deepseek.gatewayPort) || status.deepseek.gatewayPort <= 0) return { ok: false, reason: "not_running" };
    const catalog = readDeepseekCatalog();
    return {
      ok: true, port: status.deepseek.gatewayPort, modelId: String(readConfig(env)?.deepseek?.model || catalog.defaultModel),
      contextWindow: catalog.contextWindow, backend: "cloud",
    };
  }
  if (!status.enabled) return { ok: false, reason: status.configError ? "config" : "disabled" };
  if (!status.running || !Number.isInteger(status.gatewayPort) || status.gatewayPort <= 0) return { ok: false, reason: "not_running" };
  const config = readConfig(env) ?? {};
  const parallel = Number.isInteger(config.parallel) && config.parallel > 0 ? config.parallel : 1;
  const context = Number.isInteger(config.contextSize) ? config.contextSize : 32_768;
  return {
    ok: true,
    port: status.gatewayPort,
    modelId: String(status.status?.model?.id || config.modelId || ""),
    // Окно одного места llama-server (-c делится на -np).
    contextWindow: Math.max(2048, Math.floor(context / parallel)),
    backend: status.status?.engine?.backend ?? null,
  };
}

/** Каталог Codex агента на локальной модели: свой, рядом с state (не ~/.codex владельца). */
export const localCodexHome = (stateDir) => join(dirname(stateDir), "codex-home");

const tomlString = (value) => JSON.stringify(String(value));

/**
 * Аргументы `codex app-server` для агента на локальной модели — ключами `-c`, как
 * commandEnvArgs: общий config.toml не трогается. Ключа здесь нет — он в окружении.
 */
export function localAppServerArgs({ port, contextWindow = 32_768, instructionsFile, platform = process.platform, engine = "local", profile = "slim" }) {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw new Error("порт шлюза моделей неизвестен");
  const provider = PROVIDERS[engine];
  if (!provider) throw new Error(`движок ${engine} не за шлюзом моделей`);
  const p = `model_providers.${provider.id}`;
  const values = [
    `model_provider=${tomlString(provider.id)}`,
    `${p}.name=${tomlString(provider.name)}`,
    `${p}.base_url=${tomlString(`http://127.0.0.1:${port}/v1`)}`,
    `${p}.wire_api="responses"`,
    `${p}.env_key=${tomlString(LOCAL_KEY_ENV)}`,
    // Повторы — только шлюз и только на прогреве (CODEX_PROVIDER_LIMITS, PLAN 5.10).
    `${p}.request_max_retries=${CODEX_PROVIDER_LIMITS.request_max_retries}`,
    `${p}.stream_max_retries=${CODEX_PROVIDER_LIMITS.stream_max_retries}`,
    `${p}.stream_idle_timeout_ms=${CODEX_PROVIDER_LIMITS.stream_idle_timeout_ms}`,
    `model_context_window=${contextWindow}`,
    `model_auto_compact_token_limit=${Math.floor(contextWindow * AUTO_COMPACT_SHARE)}`,
    'model_reasoning_summary="none"',
    ...(instructionsFile ? [`model_instructions_file=${tomlString(instructionsFile)}`] : []),
    'web_search="disabled"',
    "check_for_update_on_startup=false",
    ...(profile === "slim" ? LOCAL_FEATURES_OFF : CLOUD_FEATURES_OFF).map((name) => `features.${name}=false`),
    // ОБЯЗАТЕЛЬНО на Windows (спайк 2): без бэкенда песочницы команды модели отклоняются, а
    // command/exec моста идёт вовсе без песочницы. Elevated (UAC) агенту не даётся: эта
    // песочница закрывает запись, чтение — нет (docs/БЕЗОПАСНОСТЬ.md).
    ...(codexUsesWindowsSandbox(platform) ? ['windows.sandbox="unelevated"'] : []),
  ];
  return values.flatMap((value) => ["-c", value]);
}

/** Добавка к окружению app-server: своё CODEX_HOME и ключ — только здесь. */
export function localAppServerEnv({ codexHome, key }) {
  if (typeof key !== "string" || key.length < 32) throw new Error("ключ шлюза моделей не выдан");
  return { CODEX_HOME: codexHome, [LOCAL_KEY_ENV]: key };
}

// Шаблоны: {{ИМЯ}} — подстановка, {{#win32}}…{{/win32}} и {{#posix}}…{{/posix}} — по системе.
function render(file, values, platform) {
  const os = pathFlavor(platform);
  return readFileSync(join(here, file), "utf8").replace(/^\uFEFF/, "")
    .replace(/\{\{#(win32|posix)\}\}\r?\n([^]*?)\{\{\/\1\}\}\r?\n?/g, (_, name, body) => (name === os ? body : ""))
    .replace(/\{\{(\w+)\}\}/g, (_, name) => {
      if (!Object.hasOwn(values, name)) throw new Error(`${file}: неизвестная подстановка ${name}`);
      return String(values[name]);
    })
    .replace(/(\r?\n){3,}/g, "\n\n").trim();
}

/**
 * Короткий базовый промпт вместо промпта Codex (≈ 250 токенов вместо 3,7k, спайк 2) —
 * файлом в CODEX_HOME агента (model_instructions_file). Песочница туда не пишет.
 */
export function writeLocalBaseInstructions(codexHome, platform = process.platform) {
  mkdirSync(codexHome, { recursive: true });
  const file = join(codexHome, "liver-local-base.md");
  writeFileSync(file, `${render("local-base.md", {}, platform)}\n`, "utf8");
  return file;
}

/** Памятка агента на локальной модели — вместо правил доставки и agent-guide (≤ 500 токенов). */
export function localMemo({ agentId = "", projectId = "", projectDir = "", outboxDir = "", platform = process.platform }) {
  return render("local-memo.md", {
    AGENT_ID: agentId || "—", PROJECT_ID: projectId || "—", PROJECT_DIR: projectDir || "—", OUTBOX: outboxDir,
  }, platform);
}

/**
 * Класс хода для очереди шлюза: личка владельца — первой (PLAN 5.10, вопрос 1). Таймеры, письма,
 * группы и личка других людей — «other». chatKey — ключ чата хода (dm-<id> | grp-<id>), ownerKey —
 * личка владельца из 2FA; владелец не задан — первой идёт любая личка, как было до групп.
 */
export function turnClassOf(messageId, { chatKey = "", ownerKey = "" } = {}) {
  if (String(messageId).startsWith("schedule-")) return "other";
  if (!chatKey) return "dm";
  if (ownerKey) return chatKey === ownerKey ? "dm" : "other";
  return chatKey.startsWith("dm-") ? "dm" : "other";
}

/**
 * Сказать шлюзу, чей сейчас ход: POST /liver/v1/turn-class своим ключом. thread — поток хода:
 * в «сессии на чат» ходы чатов идут разом, и класс — у каждого потока свой (шлюз узнаёт поток
 * по заголовку thread-id запросов Codex); без него — класс всего агента, как в общем режиме.
 * Сбой — не повод не начать ход: очередь просто обслужит его по порядку. → true | false, без исключений.
 */
export function postTurnClass({ port, key, cls, thread = null, timeoutMs = 2000 }) {
  const body = Buffer.from(JSON.stringify({ class: cls, ...(thread ? { thread } : {}) }), "utf8");
  return new Promise((done) => {
    const req = http.request({
      host: "127.0.0.1", port, path: TURN_CLASS_PATH, method: "POST", timeout: timeoutMs,
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": body.length },
    }, (res) => { res.resume(); res.on("end", () => done(res.statusCode === 200 || res.statusCode === 204)); });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => done(false));
    req.end(body);
  });
}

// --- пределы хода -------------------------------------------------------------------------
//
// Слабая модель зацикливается (спайк 1: ~30 одинаковых команд за 6 минут) и путает
// инструменты. Пределы считает мост по уведомлениям app-server: превысил — ход прерывается
// (turn/interrupt), а в чат уходит короткое «⚙️ Панель: агент остановлен — …».

/** Нормализованный ключ вызова: имя + аргументы с упорядоченными полями и сжатыми пробелами. */
export function callKey(name, args) {
  const stable = (value) => (Array.isArray(value) ? value.map(stable)
    : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable(value[k])]))
      : typeof value === "string" ? value.replace(/\s+/g, " ").trim() : value);
  return `${name}:${JSON.stringify(stable(args ?? null))}`;
}

/** Ключ вызова из item/started; null — это не вызов инструмента (сообщение, рассуждение). */
export function itemCallKey(item) {
  if (!item || typeof item !== "object") return null;
  if (item.type === "commandExecution") return callKey("command", String(item.command ?? ""));
  if (item.type === "fileChange") return callKey("files", (item.changes ?? []).map((c) => String(c?.path ?? "")).sort());
  if (item.type === "mcpToolCall") return callKey(`${item.server}.${item.tool}`, item.arguments);
  if (item.type === "dynamicToolCall") return callKey(String(item.tool ?? "tool"), item.arguments);
  if (["webSearch", "imageGeneration", "collabAgentToolCall"].includes(item.type)) return callKey(item.type, item.query ?? item.id);
  return null;
}

/**
 * Счётчики одного хода. Ответы:
 * - { stop: вид } — прервать ход (вид: tool_calls, identical, failing, model_requests, time);
 * - { refuse: "identical" } — этот вызов инструмента панели отклонить (повтор);
 * - { hint: осталось } — сказать модели, что действий осталось немного;
 * - null — всё в пределах.
 */
export function createTurnLimits(limits, { now = () => Date.now() } = {}) {
  const counts = { tools: 0, requests: 0, messages: 0 };
  const same = new Map();
  const failed = new Map();
  let hinted = false;
  let stopped = null;
  const stop = (kind) => { stopped ??= kind; return { stop: stopped }; };
  return {
    counts,
    get stopped() { return stopped; },
    /** Вызов инструмента начат. panel — инструмент моста: его повтор можно отклонить, а не рвать ход. */
    toolCall(key, { panel = false } = {}) {
      if (stopped) return { stop: stopped };
      counts.tools++;
      const n = (same.get(key) ?? 0) + 1;
      same.set(key, n);
      if (counts.tools > limits.toolCalls) return stop("tool_calls");
      // Третий одинаковый вызов инструмента панели получает отказ, четвёртый рвёт ход; у
      // команды отказа нет (её уже исполняет Codex) — третий одинаковый сразу рвёт ход.
      if (n > limits.identicalCalls + (panel ? 1 : 0)) return stop("identical");
      if (n > limits.identicalCalls) return { refuse: "identical" };
      if (!hinted && counts.tools >= limits.hintAt) { hinted = true; return { hint: limits.toolCalls - counts.tools }; }
      return null;
    },
    /** Команда завершилась с ошибкой: одна и та же падающая команда — не больше failedRepeats раз. */
    toolFailed(key) {
      if (stopped) return { stop: stopped };
      const n = (failed.get(key) ?? 0) + 1;
      failed.set(key, n);
      return n >= limits.failedRepeats ? stop("failing") : null;
    },
    /** Ответ модели получен (thread/tokenUsage/updated: одно на запрос). */
    modelRequest() {
      if (stopped) return { stop: stopped };
      counts.requests++;
      return counts.requests > limits.modelRequests ? stop("model_requests") : null;
    },
    /** Можно ли ещё одно сообщение в Telegram посреди хода: одно место — финальному ответу. */
    mayMessage() {
      if (counts.messages + 1 >= limits.telegramMessages) return false;
      counts.messages++;
      return true;
    },
    timedOut() { return stop("time"); },
  };
}

/** Срок хода, с: процессор — дольше (PLAN 5.9: 180 с GPU, 300 с CPU). */
export function turnSeconds(limits, backend) {
  return backend === "cpu" ? limits.cpuSeconds : limits.gpuSeconds;
}

// --- папка .codex проекта под песочницей без elevated ------------------------------------
//
// Песочница Windows без elevated исполняет правила записи профиля с одним исключением: папку
// `.codex` в папке на запись, если её ещё нет, Codex создаёт сам — и открытой на запись
// (исполнением, Codex 0.179: .git, .claude, .agents закрыты и несуществующими, .codex — нет).
// А из `.codex` проекта Codex берёт настройку и хуки: подложенное туда исполнил бы другой
// агент этого проекта. Уже существующую папку песочница закрывает, поэтому мост создаёт её
// заранее, с правами владельца: пустая папка ничего не меняет.

/** Создать недостающие папки `.codex` в папках на запись. → созданные. */
export function ensureCodexDirs(writableDirs) {
  const created = [];
  for (const dir of writableDirs) {
    const path = join(dir, ".codex");
    if (existsSync(path) || !existsSync(dir)) continue;
    mkdirSync(path);
    created.push(path);
  }
  return created;
}
