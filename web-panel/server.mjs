// Веб-панель управления реестром агентов: http://127.0.0.1:<порт>.
//
// Безопасность — главное требование, а не украшение: через этот сервер
// заводят агентов с полными правами на машине и вписывают токены ботов.
//
// - Слушаем ТОЛЬКО 127.0.0.1. Заголовок Host сверяется с ним же: иначе страница
//   постороннего сайта, перепривязавшая своё имя на 127.0.0.1 (DNS rebinding),
//   получила бы доступ к API.
// - Вход — одноразовым кодом из ссылки, которую выдаёт open.mjs. Код получают
//   по секрету из %AGENT_CONSOLE_HOME%\web-panel.json (файл в профиле
//   пользователя), действует 60 секунд и один раз. Сам секрет по проводу НЕ
//   передаётся ни в одну сторону — только подписи HMAC (см. auth.mjs): иначе
//   процесс, занявший порт раньше панели, получил бы его. После входа — cookie
//   сессии HttpOnly + SameSite=Strict.
// - Cookie НЕ разделяются по портам (RFC 6265, §8.5): браузер отдаёт ac_session
//   любому серверу на 127.0.0.1 — dev-серверу агента, чужому процессу. Поэтому
//   cookie одной мало: КАЖДЫЙ запрос к API (и чтение тоже) несёт X-CSRF-Token,
//   а токен живёт только в sessionStorage страницы, который по портам разделён.
//   Страница получает его во фрагменте адреса после входа (#k=…): фрагмент не
//   уходит ни на сервер, ни в Referer. Выдавать токен по одной cookie нельзя —
//   так было до ревью, и украденная cookie давала полный доступ.
// - Изменяющие запросы вдобавок требуют Origin, равный адресу панели.
// - Значение токена бота сервер не отдаёт никогда: только «задан / не задан».
// - Никаких внешних CDN: все файлы интерфейса — из web-panel/public.

import { seenGroupsDirOf, unallowedSeenGroups } from "../console-core/seen-groups.mjs";
import { dropExpired, setBounded } from "../console-core/bounded.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AGENT_STATES, PANEL_ACTIONS, agentLogTail, enqueueCommand, ensureSupervisor, readCommandResult, readFleetStatus,
  summarizeStates, validateCommand, waitForCommandResult,
  CLAUDE_MODELS, CODEX_APPROVAL_POLICIES, CODEX_EFFORTS, CODEX_SANDBOXES, ENGINES, ISOLATION_MODES, accessRisks, accessWarnings,
  addProject, checkAccessForEngine, codexModels, configPath, createAgent, emptyConfig, formatUsage, hasBotToken,
  codexTokenPath, hasCodexToken, openCodexToken, openCodexTokenAsync, readBotToken, idFromName, idProblem, loadConfig, promptTemplate, readAccess, readPrompt, readUsage, removeAgent, leftoverDir,
  saveAgentChanges, saveConfig, liverDataRoot, projectsRoot, setAgentModel, stateDirOf, stateDirOrProblem, updateProject, withAllowedUser, withDmPolicy, withGroup, withoutAllowedUser, withoutGroup,
  writeBotToken, writeCodexToken, writePrompt,
} from "../console-core/index.mjs";
import { createAccounts } from "../console-core/accounts.mjs";
import { HANDOVER_MESSAGES, agentAlive, changeEngine, changeEngineText } from "../console-core/engine-switch.mjs";
import { defaultModelFor } from "../console-core/config.mjs";
import { engineOf, engineTableForPage, guardKindOf, isEngine, knownEngine, perChatAgent } from "../console-core/engines.mjs";
import { applyUpdate, checkForUpdate, currentVersion, formatVersion } from "../console-core/update.mjs";
import { cleanPartial, ensureVoice, ensureVoiceGpu, installVoice, readParts, removeVoice, voiceStatus, voiceTarget } from "../console-core/voice-runtime.mjs";
import { setCudaWanted, voiceDevice } from "../console-core/voice-gpu.mjs";
import { detectHardware, effectiveRam } from "../console-core/hardware.mjs";
import { accelerationView, disableModelServer, installAcceleration, installLocalModel, installNeeds, localModelsStatus, readCatalog, recommend, removeLocalModel, useExternalModel } from "../console-core/model-install.mjs";
import { externalId, findExternalModels } from "../console-core/model-import.mjs";
import { modelServerStatus } from "../console-core/model-server/index.mjs";
import { createAutoUpdater } from "./auto-update.mjs";
import { CLOCK_SKEW_MS, isNonce, parseLaunchAuthorization, sign, signatureMatches } from "./auth.mjs";
import {
  ELEVATION_MS, accessStatus, beginEnrollment, confirmEnrollment, approvalTarget, approveAccessVerified, changeAccessApproved, codeProblem, disableAccess, forgetReach,
  isEnrolled, readReach, readTotpConfig, revertAccess, verifyCode,
} from "../console-core/guard.mjs";
import { pathKey } from "../console-core/platform/paths.mjs";
import {
  addTimer, agentWhere, computeNext, deleteTimer, fireNow, localizeResult, listTimers, readDaemon, readDayRuns, readHistory, readListener,
  resolveAgent, scheduleFromInput, stopDaemon, timerEnded, updateTimer, validateSchedule,
} from "../console-core/timers.mjs";
import { scheduleRaw, scheduleWords } from "../console-core/schedule-text.mjs";
import { ensureDaemon } from "../console-core/timers-cli.mjs";
import { PROBE_TIMEOUT_MS, controlRequest, ensureModelServer, externalLabel, externalState, modelServerWanted, readConfig as readModelServerConfig, readModelServer, stopModelServer } from "../console-core/model-server/index.mjs";
import {
  disableDeepseek, enableDeepseek, forgetDeepseekAgent, hasDeepseekKey, readDeepseekCatalog, removeDeepseekKey, setDeepseekCap, setDeepseekModel,
  deepseekSettings, writeDeepseekKey,
} from "../console-core/deepseek.mjs";
import { FALLBACK, TextError, availableLanguages, loadMessages, messageOf, panelTranslator, readConsolesMode, readLanguage, writeConsolesMode, writeLanguage } from "../console-core/i18n.mjs";
import { chatTranscript, routerChats } from "../console-core/chat-transcript.mjs";
import { limitText } from "../console-core/usage-limit.mjs";
import { activityNow, agentActivitySources, buildActivity } from "../console-core/activity-feed.mjs";
import { SETTING_FIELDS, describeEvent, readEvents, recordEvent } from "../console-core/agent-history.mjs";
import { readNotices } from "../console-core/notices.mjs";
import { claudeProjectsRoot } from "../console-core/session-state.mjs";
import { createTerminals } from "./terminals.mjs";
import { createTmuxTerminals } from "./terminals-tmux.mjs";

// Консоли агентов: на Windows — держатели (console-host), на Linux и macOS — tmux.
const defaultTerminals = (env) => (process.platform === "win32" ? createTerminals({ env }) : createTmuxTerminals({ env }));
import { ASSET_RE, readAssets, watchCode } from "./build-stamp.mjs";
import { diskUsage } from "../console-core/disk-usage.mjs";
import { peerIsSameUser } from "../console-core/platform/peer-owner.mjs";
import { nodeChildEnv } from "../console-core/platform/programs.mjs";
import { launchRestartHelper } from "./restart-launch.mjs";
import { openRestartLog } from "./restart.mjs";
import { consoleHome } from "../console-core/paths.mjs";
import { maskSecrets } from "../console-core/agent-status.mjs";
import { moveHold, startTimeInBackground, writeStopMark } from "../console-core/panel-stop-mark.mjs";
import { launcherPlan } from "../install/install-desktop.mjs";
import { launchMove, planProjects, readMoveResult } from "../install/move-to-projects.mjs";
import { busyAgents, moveActive, readMoveProgress, registryOrNull } from "../console-core/move-progress.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { isMain } from "../console-core/platform/is-main.mjs";
import { leaseStale, readLeaseFile } from "../console-core/computer-lease.mjs";
import { createTelegramApi } from "../console-core/telegram-api.mjs";

// Веб-панель — всегда оператор: вошли одноразовой ссылкой с ярлыка. Переменная агента,
// унаследованная процессом сервера, его права не сужает и не расширяет.
const OPERATOR = { kind: "operator" };
// Метка этого запуска сервера (/api/health): сменилась — значит, отвечает уже новый сервер.
const BOOT_ID = randomBytes(9).toString("base64url");

// QR-код ссылки otpauth для приложения-аутентификатора — готовым SVG с сервера.
// Кодировщик — web-panel/vendor (MIT); в браузер сторонний скрипт не попадает.
const qrcode = createRequire(import.meta.url)("./vendor/qrcode-generator.cjs");
export function qrSvg(text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 4;
  let path = "";
  for (let row = 0; row < count; row++) for (let col = 0; col < count; col++) {
    if (qr.isDark(row, col)) path += `M${col + quiet} ${row + quiet}h1v1h-1z`;
  }
  const size = count + quiet * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

/** Сервер моделей коротко для страницы (мастер, карточка агента): включён ли, на какой
 *  модели (одна на машину), что с ним сейчас и на какой системе панель — на Windows мастер
 *  предлагает агента на модели этой машины только с предупреждением (docs/БЕЗОПАСНОСТЬ.md). */
/** Кто сейчас за компьютером (аренда console-core/computer-lease.mjs) — для карточки агента. */
export function computerForPage(env) {
  try {
    const { holder } = readLeaseFile(env);
    return holder && !leaseStale(env, holder) ? { agentId: holder.agentId, since: holder.since, task: String(holder.task ?? "") } : null;
  } catch { return null; }
}

function localModelsForPage(env, { platform = process.platform, catalog = readCatalog, serverStatus = modelServerStatus } = {}) {
  let config = null;
  try { config = readModelServerConfig(env); } catch { config = null; }
  const enabled = config?.enabled === true;
  let name = null;
  if (enabled && config.modelId) {
    try { name = catalog().models.find((m) => m.id === config.modelId)?.name ?? null; } catch { name = null; }
    // Уже скачанная своя модель (Ollama, LM Studio) — её имя оттуда.
    if (!name && config.modelPath && config.modelName) name = config.modelName;
  }
  let server = null;
  try {
    const s = serverStatus(env);
    server = { running: s.running, state: s.status?.state ?? null, memoryMb: s.status?.memory?.rssMb ?? null, configError: s.configError };
  } catch { server = null; }
  return { enabled, platform, server, models: enabled && config.modelId ? [{ id: config.modelId, label: name ?? config.modelId }] : [] };
}

/** DeepSeek коротко для страницы (мастер): включён ли и на какой модели. Ключа здесь нет. */
function deepseekForPage(env) {
  try {
    const s = deepseekSettings(env);
    const model = readDeepseekCatalog().models.find((m) => m.id === s.model);
    return { enabled: s.enabled, model: s.model, label: model?.label ?? s.model, models: readDeepseekCatalog().models.map(({ id, label }) => ({ id, label })) };
  } catch { return { enabled: false, model: null, label: null, models: [] }; }
}

/** Поля формы таймера → изменения для ядра (только заданные). */
function timerChanges(body, now) {
  const changes = {};
  if (body.every !== undefined || body.cron !== undefined) changes.schedule = scheduleFromInput(body, now);
  for (const name of ["title", "prompt", "whenOffline", "enabled"]) if (body[name] !== undefined) changes[name] = body[name];
  if (body.until !== undefined) changes.until = body.until || null;
  return changes;
}

/** Правка таймера даёт агенту работу: всё, кроме имени, паузы и «не запускать агента». */
export function timerGivesWork(body) {
  const free = { title: () => true, enabled: (v) => v === false, whenOffline: (v) => v === "skip" };
  return Object.entries(body ?? {}).some(([key, value]) => value !== undefined && !free[key]?.(value));
}

// Настройки, которые расширяют досягаемость агента (другой проект или папка, песочница
// слабее, сеть, работа без изоляции, браузер владельца, общая сессия вместо сессии на чат),
// — под кодом, когда 2FA включена (аудит 03.12.2026): иначе украденная cookie или CSRF,
// которым список доступа не поменять, открыли бы агенту чужой проект. Сужение — без кода.
export function widensAgent(agent, changes) {
  const rank = (sandbox) => CODEX_SANDBOXES.indexOf(sandbox);
  const turnsOn = (key) => changes[key] === true && agent[key] !== true;
  // Общий режим отдаёт каждому допущенному чату сессию с полными правами (docs/ЧАТЫ.md),
  // а в режиме «сессия на чат» чужие чаты ограничены.
  const shares = changes.chatRouting?.mode === "shared" && (agent.chatRouting?.mode ?? "shared") !== "shared";
  return (changes.project !== undefined && changes.project !== agent.project)
    || (changes.sandbox !== undefined && rank(changes.sandbox) > rank(agent.sandbox ?? "workspace-write"))
    || turnsOn("networkAccess") || turnsOn("allowNoIsolation") || turnsOn("browser") || shares;
}

/** Папка сравнивается по правилам системы: на Linux «/W» и «/w» — разные папки. */
export function widensProject(project, changes, platform = process.platform) {
  const moved = (key) => changes[key] !== undefined && String(changes[key] ?? "").trim() !== ""
    && pathKey(String(changes[key]).trim(), platform) !== pathKey(String(project[key] ?? ""), platform);
  // Снять «только свои файлы» — открыть проект агентам других проектов, а его агентам — их.
  const opened = changes.isolated !== undefined && changes.isolated !== true && project.isolated === true;
  return moved("workDir") || moved("dataDir") || (changes.isolation === "shared-user" && project.isolation === "separate-user") || opened;
}

/**
 * Таймеры для страницы. К самому таймеру — имя агента и проекта, расписание словами
 * (scheduleText) и как хранится (scheduleRaw, для «Подробнее»), состояние state:
 * on | paused | ended | agent_off | agent_gone, запущен ли агент сейчас (agentRunning, agentAsleep)
 * и последний настоящий запуск lastRun — итог «закончился» запуском не считается, вместо него
 * прошлый запуск из истории. Закончился — по сроку окончания, а не по итогу (timerEnded).
 */
export function timerViews(timers, { env = process.env, t, config, now = new Date() }) {
  const agents = new Map();
  const histories = new Map();
  const projects = new Map((config?.projects ?? []).map((p) => [p.id, p]));
  const agentOf = (id) => {
    if (!agents.has(id)) {
      const agent = resolveAgent(id, env);
      agents.set(id, { agent, where: agent ? agentWhere(agent, { env, now }) : null });
    }
    return agents.get(id);
  };
  const lastRunOf = (timer) => {
    if (timer.lastResult?.status !== "finished") return timer.lastResult ?? null;
    if (!histories.has(timer.agent)) histories.set(timer.agent, readHistory(timer.agent, { env, limit: 400 }));
    return histories.get(timer.agent).find((line) => line.timerId === timer.id && line.status !== "finished") ?? null;
  };
  return timers.map((timer) => {
    const { agent, where } = agentOf(timer.agent);
    const state = timerEnded(timer, now) ? "ended" : !timer.enabled ? "paused" : !agent ? "agent_gone" : !agent.enabled ? "agent_off" : "on";
    return {
      ...timer, agentName: agent?.purpose || timer.agent, project: agent?.project ?? "", projectName: projects.get(agent?.project)?.name || agent?.project || "",
      scheduleText: scheduleWords(timer.schedule, t, { now, nextFireAt: timer.nextFireAt }), scheduleRaw: scheduleRaw(timer.schedule), state,
      agentRunning: where === "online", agentAsleep: where === "sleeping",
      lastResult: localizeResult(timer.lastResult, t), lastRun: localizeResult(lastRunOf(timer), t),
    };
  });
}

/**
 * Живой пример окна таймера (POST /api/timers/preview): расписание словами и три ближайших
 * запуска — тем же разбором и расчётом, что заведёт таймер (addTimer). Ошибку — словами в error.
 */
export function timerPreview(body, t, now = new Date()) {
  try {
    const input = scheduleFromInput(body ?? {}, now);
    const anchored = input.kind === "interval" && Boolean(input.anchor);
    const schedule = validateSchedule(input);
    if (schedule.kind === "interval" && !schedule.anchor) schedule.anchor = now.toISOString();
    const until = body?.until ? Date.parse(body.until) : Infinity;
    if (Number.isNaN(until)) throw new TextError("timer.error.bad_until", { value: String(body.until) });
    // Интервал без начала отсчёта — через интервал от «сейчас», как при создании.
    let at = schedule.kind === "interval" && !anchored ? computeNext(schedule, now) : computeNext(schedule, new Date(now.getTime() - 1));
    const next = [];
    while (next.length < 3 && at.getTime() <= until) {
      next.push(at.toISOString());
      at = computeNext(schedule, at);
    }
    return { text: scheduleWords(schedule, t, { now, nextFireAt: next[0] }), next, error: null };
  } catch (error) {
    return { text: "", next: [], error: messageOf(error, t) };
  }
}

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "public");
const MAX_BODY = 256 * 1024;
const CODE_TTL_MS = 60_000;
// Одноразовые коды ссылок входа, ещё не использованные. Живут CODE_TTL_MS; просроченные
// убираются при выдаче нового кода, а разом их не больше MAX_LOGIN_CODES: за минуту человек
// открывает панель ярлыком считанные разы, а сервер живёт неделями и без уборки помнил бы
// каждую выданную и брошенную ссылку. Сверх предела уходит самая старая ссылка.
export const MAX_LOGIN_CODES = 16;
const SESSION_TTL_MS = 12 * 3600_000;

// Шрифты (Onest, JetBrains Mono; лицензия OFL — web-panel/fonts-license) лежат рядом:
// внешний шрифтовый сервис узнавал бы о каждом открытии панели и не работал бы без сети.
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".woff2": "font/woff2",
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

function token(bytes = 24) {
  return randomBytes(bytes).toString("base64url");
}

// Ошибки самого кода: человеку — общими словами, в журнал — стек.
const CODE_ERRORS = [TypeError, ReferenceError, RangeError, SyntaxError, EvalError, URIError, AggregateError];

/**
 * Чем была ошибка обработчика: "refusal" — отказ нашего кода на ввод (Error или его наследник
 * с причиной словами: TextError, CronError, TelegramError…) — 400; "system" — сбой системы
 * (у ошибки есть syscall, errno или код E…, обрыв по сроку) — 500 с причиной; "bug" — всё прочее:
 * ошибка кода, внутренняя ошибка Node (code ERR_…, в том числе нарушенный assert), брошено
 * не Error или Error без текста — 500 общими словами. Неизвестное — сбой, а не «плохой ввод».
 */
export function handlerFailure(error) {
  if (!(error instanceof Error) || !String(error.message ?? "").trim()) return "bug";
  // Код системы (ECONNRESET, ECONNREFUSED у AggregateError соединения…) — сбой системы, даже без syscall.
  if (typeof error.syscall === "string" || typeof error.errno === "number" || /^E[A-Z0-9]+$/.test(String(error.code ?? "")) || ["AbortError", "TimeoutError"].includes(error.name)) return "system";
  if (CODE_ERRORS.some((type) => error instanceof type) || /^ERR_/.test(String(error.code ?? ""))) return "bug";
  return "refusal";
}

class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

// Жив ли агент — одна проверка на панель и смену движка (console-core/engine-switch.mjs).
const pluginAlive = agentAlive;

function currentModel(stateDir, fallback) {
  const file = join(stateDir, "model.txt");
  if (!existsSync(file)) return fallback;
  const value = readFileSync(file, "utf8").trim().toLowerCase();
  return CLAUDE_MODELS.some((m) => m.id === value) ? value : fallback;
}

/** Вид агента для сверки доступа (console-core/guard.mjs) — по таблице движков: у агента
 *  Codex реестра свой список — access.json его каталога. */
const guardKind = guardKindOf;

/** Сверка с одобренным списком (console-core/guard.mjs) — для показа. */
function guardSummary(env, agentId, engine = "claude") {
  const kind = guardKind(engine);
  try {
    const status = accessStatus(kind, agentId, { env, t: panelTranslator(env) });
    return {
      state: status.state, changes: status.changes ?? [], approvedAt: status.approvedAt ?? null,
      pending: status.pending ? { detectedAt: status.pending.detectedAt, changes: status.pending.changes ?? [] } : null,
      // Что одобрит кнопка «Одобрить» — ровно это и показывается, и отпечаток
      // этого же уходит обратно: сервер одобрит только то, что видел человек.
      approve: ["drift", "unapproved", "tampered", "narrowed"].includes(status.state) || status.pending
        ? (({ source, changes, hash }) => ({ source, changes, hash }))(approvalTarget(kind, agentId, { env, t: panelTranslator(env) }) ?? { source: "none", changes: [], hash: "" })
        : null,
    };
  } catch (error) {
    return { state: "error", changes: [messageOf(error, panelTranslator(env))], pending: false, approvedAt: null };
  }
}

/** Что мост Codex сообщил о себе в state.json: разлогин и итог проверки изоляции
 *  при последнем старте (codex-bridge/bridge.mjs, checkIsolationOrStop). */
function codexBridgeState(stateDir, t) {
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, "state", "state.json"), "utf8").replace(/^\uFEFF/, ""));
    // Проблемы — ключами (issues) на языке панели; мост прежней версии оставил только
    // русский текст (problems) — его и показываем.
    const issues = Array.isArray(raw?.isolation?.issues) && raw.isolation.issues.every((i) => typeof i?.key === "string" && t.has(i.key)) ? raw.isolation.issues : null;
    // Агент на модели этой машины: доступен ли шлюз и последняя остановка хода пределом.
    const lm = raw?.localModels && typeof raw.localModels === "object" ? raw.localModels : null;
    const limit = lm?.lastLimit && typeof lm.lastLimit.kind === "string" && /^[a-z_]{1,32}$/.test(lm.lastLimit.kind) ? { kind: lm.lastLimit.kind, at: String(lm.lastLimit.at ?? "") } : null;
    return {
      authFailure: Boolean(raw?.authFailure),
      // Режим приватности бота (getMe can_read_all_group_messages): в группе видны только упоминания.
      groupPrivacy: raw?.botPrivacy === true,
      // Группы на паузе петли ботов: туда не уходят ответы агента, и финальный — тоже (bridge.mjs noteDroppedFinal).
      groupPauses: Object.entries(raw?.groupLoops && typeof raw.groupLoops === "object" ? raw.groupLoops : {})
        .filter(([key, g]) => /^grp-\d{1,20}$/.test(key) && g?.loopPaused === true)
        .map(([key, g]) => ({ chat: `-${key.slice(4)}`, droppedAt: typeof g.droppedAt === "string" ? g.droppedAt : null })),
      ...(lm ? { local: { ok: lm.ok === true, reason: typeof lm.reason === "string" ? lm.reason : null, lastLimit: limit } } : {}),
      isolation: raw?.isolation && typeof raw.isolation === "object"
        ? {
          ok: raw.isolation.ok === true, at: String(raw.isolation.at ?? ""), checked: Number(raw.isolation.checked ?? 0),
          problems: issues ? issues.map((i) => t(i.key, i.params && typeof i.params === "object" ? i.params : {}))
            : Array.isArray(raw.isolation.problems) ? raw.isolation.problems.map(String) : [],
        }
        : null,
    };
  } catch {
    return { authFailure: false, isolation: null };
  }
}

function accessSummary(stateDir, env, agentId, engine = "claude") {
  const guard = agentId ? guardSummary(env, agentId, engine) : null;
  try {
    const access = readAccess(stateDir, { engine });
    return {
      ok: true,
      dmPolicy: access.dmPolicy,
      allowFrom: access.allowFrom,
      groups: Object.entries(access.groups).map(([id, g]) => ({
        id, requireMention: g?.requireMention !== false, allowFrom: Array.isArray(g?.allowFrom) ? g.allowFrom.map(String) : [],
      })),
      pendingCount: Object.keys(access.pending ?? {}).length,
      // Группы, где бот есть, но их нет в списке (console-core/seen-groups.mjs): разрешить — та же
      // кнопка добавления группы, под код 2FA.
      seenGroups: unallowedSeenGroups(seenGroupsDirOf(stateDir, engine), access.groups).map(({ id, title, lastSeen }) => ({ id, title, lastSeen })),
      warnings: accessWarnings(access, panelTranslator(env), { engine }),
      risks: accessRisks(access, panelTranslator(env), { engine }),
      guard,
    };
  } catch (error) {
    return { ok: false, error: panelTranslator(env)("server.access_unreadable", { error: messageOf(error, panelTranslator(env)) }), guard };
  }
}

/** Подпись причины, по которой статуса нет: каждая значит своё (server.supervisor.<причина>). */
const SUPERVISOR_REASONS = ["not-started", "starting", "process-gone", "stale", "unreadable", "moving"];

const BOT_TOKEN_RE = /^\d{5,12}:[A-Za-z0-9_-]{30,}$/;
// Имена, которые даёт установщик (install\install.ps1, install\Открыть панель.cmd).
const SHORTCUT_NAME = "Liver.lnk";
const LAUNCH_FILE = "\u041e\u0442\u043a\u0440\u044b\u0442\u044c \u043f\u0430\u043d\u0435\u043b\u044c.cmd";

/**
 * После обновления и по кнопке «Включить новую версию»: перезапуск отдельным процессом
 * (web-panel/restart.mjs). Сервер выходит, только когда помощник точно запущен
 * (web-panel/restart-launch.mjs); не запустился — исключение, сервер работает дальше.
 */
async function restartPanelProcess({ env = process.env } = {}) {
  await launchRestartHelper({ env, serverPid: process.pid });
  setTimeout(() => process.exit(0), 300);
}

export function createPanel({ env = process.env, secret, port: expectedPort = null, stopMarkDir = undefined, startSupervisor = ensureSupervisor, resultWaitMs = 2500, clock = () => Date.now(),
  accounts = createAccounts({ env }), fetchImpl = globalThis.fetch,
  updater = { check: checkForUpdate, apply: applyUpdate }, restartAfterUpdate = restartPanelProcess,
  voice = {
    status: voiceStatus, install: installVoice, ensure: ensureVoice, remove: removeVoice, parts: readParts, target: voiceTarget, clean: cleanPartial,
    gpu: ensureVoiceGpu, device: voiceDevice, cuda: setCudaWanted,
  },
  localModels = {
    catalog: readCatalog, recommend, status: localModelsStatus, install: installLocalModel, remove: removeLocalModel,
    external: findExternalModels, detect: detectHardware, server: modelServerStatus, needs: installNeeds, disable: disableModelServer,
    accelerate: installAcceleration, acceleration: accelerationView, useExternal: useExternalModel,
  },
  deepseekRoutes = {
    hasKey: hasDeepseekKey, writeKey: writeDeepseekKey, removeKey: removeDeepseekKey,
    alive: (e) => readModelServer(e).alive, ensure: (e) => ensureModelServer(e), reload: (e) => controlRequest(e, "reload"),
    stop: (e) => stopModelServer(e), check: (e) => controlRequest(e, "deepseek-check", {}, { timeoutMs: 30_000 }),
  },
  // «Тестовый вопрос» модели агента — через сервер моделей (control probe, daemon.mjs).
  probeModel = (e, body) => controlRequest(e, "probe", body, { timeoutMs: PROBE_TIMEOUT_MS + 30_000 }),
  platform = process.platform,
  startProjectsMove = ({ waitMinutes = 0 } = {}) => launchMove("run", { env: nodeChildEnv(env), waitMinutes }),
  exitProcess = () => setTimeout(() => process.exit(0), 300), samePeer = peerIsSameUser,
  publicDir = PUBLIC_DIR, codeChanged = watchCode(), terminals = defaultTerminals(env), killProcess = (pid) => process.kill(pid),
  openToken = openCodexTokenAsync, logError = null } = {}) {
  if (!secret) throw new Error("panel secret is required");
  // Сбои обработчиков — в server.log каталога консоли (открывается при первом сбое): stdout и
  // stderr сервера никуда не ведут (open.mjs). Токены и ключи в тексте ошибки — замаскированы.
  // Журнал ограничен и во время работы (больше 256 КБ — в server.log.1), а та же ошибка того
  // же обработчика в пределах минуты не пишется снова: опрос страницы повторяет запрос.
  let serverLog = null;
  const failed = (where, text) => (logError ?? (serverLog ??= openRestartLog(join(consoleHome(env), "server.log"), { repeatMs: 60_000 })))(where, maskSecrets(text));
  // Страница и все словари — той же версии, что и этот сервер (build-stamp.mjs).
  const assets = readAssets(publicDir);
  for (const { id } of availableLanguages()) loadMessages(id);
  // Ответы сервера — на языке панели (console-core/i18n.mjs): он один на машину.
  const tr = (key, params) => panelTranslator(env)(key, params);
  const path = configPath(env);
  const codes = new Map();      // одноразовый код -> срок (issueLoginCode)
  const usedNonces = new Map(); // nonce запроса ссылки -> до какого времени помнить
  const sessions = new Map();   // id сессии -> { csrf, expires }
  let boundPort = expectedPort;

  function issueLoginCode() {
    const now = clock();
    dropExpired(codes, now);
    const code = token(18);
    setBounded(codes, code, now + CODE_TTL_MS, MAX_LOGIN_CODES);
    return code;
  }

  const loadOrEmpty = () => loadConfig(path) ?? emptyConfig();
  // Консоли — с проектом агента и пометкой «сессия на чат»: ящик «Работа агента»
  // (terminals.js) ищет консоль выбранного агента по agentId.
  const withProjects = (list) => {
    const config = loadOrEmpty();
    const order = new Map(config.projects.map((p, i) => [p.id, i]));
    return list.map((item) => {
      const agent = config.agents.find((a) => a.id === item.agentId);
      const project = agent && config.projects.find((p) => p.id === agent.project);
      // Агент Claude в режиме «сессия на чат»: в его консоли только строка роутера — печатать
      // туда нечего; ящик показывает её лишь по ссылке «Служебная консоль роутера».
      const perChat = Boolean(agent) && isEngine(agent.engine) && perChatAgent(agent);
      const view = perChat ? { ...item, perChat: true } : item;
      return project ? { ...view, project: project.id, projectName: project.name || project.id, projectOrder: order.get(project.id) } : view;
    });
  };

  const timerViewsOf = (list) => timerViews(list, { env, t: panelTranslator(env), config: loadOrEmpty() });

  function timersOrError() {
    try { return { timers: listTimers({ env, caller: OPERATOR }), error: null }; }
    catch (error) { return { timers: [], error: messageOf(error, panelTranslator(env)) }; }
  }


  function guardInfo(session) {
    const enrolled = isEnrolled(env);
    const until = session?.elevatedUntil ?? 0;
    const owner = enrolled ? String(readTotpConfig(env)?.ownerUserId ?? "") : "";
    // ownerUserId — свой же Telegram id владельца, только оператору панели: им
    // подставляется «кто может писать» новому агенту.
    return { enrolled, ownerSet: Boolean(owner), ownerUserId: owner, elevatedUntil: until > clock() ? until : 0 };
  }

  function state(session) {
    const config = loadOrEmpty();
    const { timers: allTimers, error: timersError } = timersOrError();
    // Агент незнакомого движка (реестр более новой версии) не показывается: этой версии нечем
    // им управлять, а его каталог и доступ она не знает. Его действия отвергает findAgent.
    const agents = config.agents.filter((agent) => isEngine(agent.engine)).map((agent) => {
      const { stateDir, problem } = stateDirOrProblem(agent, env);
      const caps = engineOf(agent.engine);
      const codex = caps.harness === "codex";
      const own = allTimers.filter((t) => t.agent === agent.id);
      const active = own.filter((t) => t.enabled && !timerEnded(t)).sort((a, b) => String(a.nextFireAt).localeCompare(String(b.nextFireAt)));
      const timers = { total: own.length, active: active.length, next: active[0]?.nextFireAt ?? null,
        failed: own.filter((t) => t.lastResult?.status === "failed").length };
      // Каталог не определить (негодный проект в реестре): строка этого агента — с причиной
      // (problem, «Требуют внимания»), файлов его не читаем; остальные агенты — как обычно.
      if (problem) {
        const text = panelTranslator(env)(problem.key, problem.params);
        return {
          key: `${agent.engine}:${agent.id}`, id: agent.id, engine: agent.engine, project: agent.project, purpose: agent.purpose, role: agent.role,
          defaultModel: agent.defaultModel, model: agent.defaultModel, enabled: agent.enabled,
          tokenSet: false, alive: false, stateDir: null, access: { ok: false, error: text, guard: null }, problem: text, timers,
        };
      }
      return {
        key: `${agent.engine}:${agent.id}`, id: agent.id, engine: agent.engine, project: agent.project, purpose: agent.purpose, role: agent.role,
        // Модель на ходу (model.txt) — у движка, который её так меняет; иначе — из реестра.
        defaultModel: agent.defaultModel, model: caps.liveModelSwitch ? currentModel(stateDir, agent.defaultModel) : agent.defaultModel,
        enabled: agent.enabled,
        tokenSet: caps.tokenStore === "codex-token" ? hasCodexToken(stateDir, { env }) : hasBotToken(stateDir), alive: pluginAlive(stateDir, agent.engine), stateDir,
        access: accessSummary(stateDir, env, agent.id, agent.engine),
        // Режим чатов и адресат в группе — у движка с группами (у моста Codex режим всегда общий).
        ...(caps.groups || caps.perChat ? { chatRouting: agent.chatRouting } : {}),
        ...(codex ? {
          effort: agent.effort, sandbox: agent.sandbox, networkAccess: agent.networkAccess,
          approvalPolicy: agent.approvalPolicy, allowNoIsolation: agent.allowNoIsolation,
          bridge: codexBridgeState(stateDir, panelTranslator(env)),
        } : { browser: agent.browser === true }),
        timers,
      };
    });
    const usage = readUsage(env);
    return {
      panelTitle: config.panelTitle,
      // Версия словами человека («1.3001») — для заголовка окна (app-state.js).
      version: formatVersion(currentVersion()),
      configPath: path,
      configExists: existsSync(path),
      models: CLAUDE_MODELS,
      engines: ENGINES,
      // Возможности движков (console-core/engines.json): страница решает по ним, а не по имени.
      engineCaps: engineTableForPage(),
      defaultModels: Object.fromEntries(ENGINES.map((e) => [e, defaultModelFor(e)])),
      // Смена движка: сколько последних сообщений лички новый движок получит письмом панели.
      handoverMessages: HANDOVER_MESSAGES,
      codex: { models: codexModels(env), efforts: CODEX_EFFORTS, sandboxes: CODEX_SANDBOXES, approvalPolicies: CODEX_APPROVAL_POLICIES },
      // Модель этой машины (сервер моделей): агента на ней мастер предлагает, только когда он включён.
      localModels: localModelsForPage(env, { platform, catalog: localModels.catalog, serverStatus: localModels.server }),
      // Компьютер один на всех агентов: кто сейчас за ним (карточка агента — «Компьютер»).
      computer: computerForPage(env),
      // DeepSeek (облако по ключу): мастер предлагает его, только когда ключ сохранён и согласие дано.
      // keySaved — для смены движка: DeepSeek предлагается, только когда ключ сохранён и он включён.
      deepseek: { ...deepseekForPage(env), keySaved: (() => { try { return deepseekRoutes.hasKey({ env }) === true; } catch { return false; } })() },
      isolationModes: ISOLATION_MODES,
      projects: config.projects.map((p) => ({
        ...p, agentCount: agents.filter((a) => a.project === p.id).length,
        workDirExists: existsSync(p.workDir),
      })),
      agents,
      usage: usage ? { ...usage, text: formatUsage(usage, panelTranslator(env)) } : null,
      guard: guardInfo(session),
      // Таймеры коротко — для колонки «Таймеры» обзора: ближайший срок, пауза, сбой, закончился.
      timers: timerViews(allTimers, { env, t: panelTranslator(env), config }).map((t) => ({
        id: t.id, agent: t.agent, agentName: t.agentName, title: t.title, enabled: t.enabled, nextFireAt: t.nextFireAt,
        scheduleText: t.scheduleText, state: t.state, status: t.lastResult?.status ?? null,
      })),
      timersDaemon: readDaemon(env),
      timersError,
      outdated: codeChanged(),
    };
  }

  // --- второй фактор ----------------------------------------------------------
  //
  // Кто может командовать агентом, меняется только в режиме изменения доступа:
  // владелец вводит код из приложения-аутентификатора, и СЕССИЯ ЭТОЙ СТРАНИЦЫ
  // на 5 минут получает право менять списки (как sudo). Украденная cookie без
  // кода, CSRF и любая страница, сумевшая дёрнуть API, список не меняют.
  // Исключение одно — «выключить личку»: аварийная остановка никому не даёт доступа.
  // Агентов Codex это касается так же: их список — access.json (вид codex-registry).
  function requireElevation(session) {
    if (!isEnrolled(env)) {
      throw new HttpError(403, tr("server.2fa_off"), { needs: "enroll" });
    }
    if (!session || !(session.elevatedUntil > clock())) {
      throw new HttpError(403, tr("server.code_needed"), { needs: "code" });
    }
  }

  // Расширить досягаемость агента (widensAgent, widensProject, новый проект или агент,
  // другой бот) — тем же кодом и на те же 5 минут, что список доступа. Без 2FA защищать
  // нечем, и панель работает как раньше.
  const elevateIfEnrolled = (session) => { if (isEnrolled(env)) requireElevation(session); };

  // Дать агенту указания — та же власть, что командовать им: печать в его консоль (в Claude
  // Code строка с «!» выполняет команду оболочки без разрешений), задание таймера, роль. Всё
  // это агент выполнит с полными правами. При включённой 2FA — под кодом, иначе украденная
  // cookie с CSRF, которой список доступа не поменять, командовала бы агентом. Чтобы
  // владельца не спрашивали часто, код открывает указания на 6 часов для этой страницы
  // (просьба владельца: не чаще раза в 6 часов). Смотреть экран, журналы, таймеры и роль,
  // остановить таймер — без кода.
  const INSTRUCTING_MS = 6 * 60 * 60_000;
  function requireInstructing(session, messageKey = "server.instruct_code_needed") {
    if (!isEnrolled(env)) return;
    if (session.elevatedUntil > clock()) session.typingUntil = Math.max(session.typingUntil ?? 0, clock() + INSTRUCTING_MS);
    if (!(session.typingUntil > clock())) throw new HttpError(403, tr(messageKey), { needs: "code" });
  }
  const terminalError = (error) => {
    if (error?.code === "ENOTERM") return new HttpError(404, tr("server.terminal_gone"));
    if (error?.code === "ETOOLONG") return new HttpError(413, tr("server.terminal_input_long"));
    return error;
  };

  function changeAccess(id, session, transform, change = "") {
    requireElevation(session);
    const { stateDir, engine } = findAgent(id);
    // Список даёт guard: второе чтение файла здесь захватило бы правку, сделанную после сверки.
    // Что движок не умеет (у Codex — спаривание и группы), отвергается ДО записи и
    // до одобрения: одобрить правило, которое мост не исполнит, нельзя.
    changeAccessApproved(guardKind(engine), id, (access) => {
      const next = transform(access);
      checkAccessForEngine(engine, next);
      return next;
    }, { env, how: "panel" });
    if (change) recordEvent(id, "access", typeof change === "string" ? { change } : change, { env });
    return accessSummary(stateDir, env, id, engine);
  }

  /** Действие пульта — в историю агента (console-core/agent-history.mjs); у флота агента нет. */
  function recordAction(command, result) {
    const [engine, id] = String(command.target ?? "").split(":");
    if (!id || !knownEngine(engine)) return;
    if (PANEL_ACTIONS.find((a) => a.id === command.action)?.scope === "fleet") return;
    recordEvent(id, "action", { action: command.action, ...(command.action === "model" ? { model: String(command.value ?? "") } : {}), ...(result ? { ok: Boolean(result.ok) } : {}) }, { env });
  }

  // Статус флота — снимок супервизора, а не своё вычисление (console-core/agent-status.mjs).
  function fleet() {
    const read = readFleetStatus(env);
    // Службу остановил переезд каталогов агентов и поднимет сам: это не «не работает».
    // Время запуска переезда — в фоне: синхронный PowerShell держал бы каждый запрос (и весь сервер) секунды.
    const status = !read.running && moveHold(env, { dir: stopMarkDir, startTimeOf: startTimeInBackground }) ? { ...read, reason: "moving" } : read;
    const t = panelTranslator(env);
    // Подписи состояний и действий — на языке панели: супервизор пишет их по-русски
    // (так их видит и консольная панель), а перевод — по коду состояния.
    const label = (code, fallback) => (t.has(`state.${code}.label`) ? t(`state.${code}.label`) : fallback);
    return {
      now: new Date().toISOString(),
      supervisor: { running: status.running, reason: status.reason, starting: status.reason === "starting", moving: status.reason === "moving",
        message: status.running || !SUPERVISOR_REASONS.includes(status.reason) ? "" : t(`server.supervisor.${status.reason}`),
        mode: status.supervisor?.mode ?? null, startedAt: status.supervisor?.startedAt ?? null, writtenAt: status.writtenAt },
      sleepEnabled: status.sleepEnabled,
      notice: status.notice,
      states: AGENT_STATES.map((s) => ({
        ...s, label: label(s.code, s.label), hint: t.has(`state.${s.code}.hint`) ? t(`state.${s.code}.hint`) : s.hint,
        fix: s.fix ? { ...s.fix, ...(s.fix.label ? { label: t(`state.${s.code}.fix`) } : {}) } : s.fix,
      })),
      actions: PANEL_ACTIONS.map((a) => ({ ...a, label: t.has(`action.${a.id}.label`) ? t(`action.${a.id}.label`) : a.label })),
      agents: (status.agents ?? []).map((a) => ({ ...a, label: label(a.state, a.label),
        // Лимит подписки: срок, чей и строка для «Требуют внимания» на языке панели.
        limit: a.limit ? { ...a.limit, message: limitText(t, a.limit, { lang: readLanguage(env) ?? FALLBACK }) } : null,
        chats: Array.isArray(a.chats) ? a.chats.map((c) => ({ ...c, stateLabel: label(c.state, c.stateLabel) })) : a.chats })),
      summary: summarizeStates(status.agents),
    };
  }

  // --- маршруты API --------------------------------------------------------
  // Словарь страницы: язык панели (null — ещё не выбирали, страница спросит) и фразы.
  // С языком в адресе — словарь этого языка, чтобы окно выбора переводилось на лету.
  function i18nView(lang) {
    const chosen = readLanguage(env);
    const id = lang ?? chosen ?? FALLBACK;
    const languages = availableLanguages();
    if (!languages.some((l) => l.id === id)) throw new HttpError(404, tr("server.no_language", { lang: id }));
    return { language: chosen, lang: id, languages, messages: loadMessages(id), fallback: id === FALLBACK ? {} : loadMessages(FALLBACK) };
  }

  // Обновление панели (console-core/update.mjs): проверка с сетью — при запуске и не чаще
  // раза в сутки (auto-update.mjs) или по кнопке «Проверить»; страница берёт уже узнанное.
  // Установка — по кнопке (или сама, если владелец включил автообновление), затем перезапуск.
  const UPDATE_TTL_MS = 24 * 3600_000;
  let updateCache = null;
  let updating = false;
  async function updateView(force) {
    if (!force && updateCache && clock() - updateCache.at < UPDATE_TTL_MS) return withAuto(updateCache.value);
    let value;
    try { value = await updater.check({ fetch: true }); }
    catch { value = { supported: true, current: currentVersion(), latest: null, available: false, notes: "", tag: null, failed: true }; }
    updateCache = { at: clock(), value };
    return withAuto(value);
  }
  // Перезапуск один за раз: второе нажатие ждёт того же помощника, а не запускает второго.
  let restartJob = null;
  function restartOnce() {
    restartJob ??= Promise.resolve().then(() => restartAfterUpdate({ env })).catch((error) => { restartJob = null; throw error; });
    return restartJob;
  }
  /** Поставить версию и перезапуститься — кнопкой и автообновлением, под одним замком. */
  async function installUpdate(tag) {
    if (updating) throw new HttpError(409, tr("update.running"));
    updating = true;
    try {
      // Обновление само ставит части новой версии (update.mjs) — в ту же папку; идущую установку дожидаемся.
      clearTimeout(voiceRetry);
      if (voiceJob?.running) await voicePending;
      let result;
      try { result = await updater.apply(String(tag ?? ""), { env }); }
      // Не встало — распознавание повторяется, как прежде (если повтор был запущен при старте).
      catch (error) { updating = false; if (voiceAutoOn) startVoiceAuto(); throw error; }
      updateCache = null;
      // Версия уже стоит; не начался перезапуск — сервер остаётся на прежней, страница скажет почему.
      try { await restartOnce(); } catch (error) { return { ...result, restarting: false, restartError: messageOf(error, panelTranslator(env)) }; }
      return { ...result, restarting: true };
    } finally { updating = false; }
  }
  // Исправления своей версии — сами (auto-update.mjs); запускает цикл только настоящий сервер.
  const autoUpdater = createAutoUpdater({ env, now: clock, check: () => updateView(true), install: installUpdate, busy: () => updating, log: (line) => console.error(line) });
  /** Что показать владельцу: записка о поставленном исправлении и не вставшее исправление. */
  function withAuto(value) {
    // Не встало — показываем, пока автообновление включено и то исправление ещё не стоит.
    const failure = autoUpdater.enabled() ? autoUpdater.failure() : null;
    const stuck = failure && value?.patchTag === failure.tag
      ? { tag: failure.tag, version: failure.version, error: messageOf(failure.key ? failure : { message: failure.error }, panelTranslator(env)) }
      : null;
    return { ...value, auto: autoUpdater.enabled(), autoNotice: autoUpdater.notice(value?.current ?? currentVersion()), autoFailed: stuck };
  }

  // Распознавание голоса (console-core/voice-runtime.mjs): часть установки панели. Запуск сам
  // доводит его до voice-parts.json — из файлов установщика, иначе из сети; не вышло (нет сети) —
  // повтор через VOICE_RETRY_MS. Кнопка в настройках — переустановить или вернуть убранное.
  // Страница спрашивает ход. Одна установка за раз; обрыв прошлой — стирается при старте.
  const VOICE_RETRY_MS = 10 * 60_000;
  let voiceJob = null;
  let voiceRetry = null;
  let voicePending = null;
  let voiceAutoOn = false;   // повтор при запуске включён (настоящий сервер, не проверка)   // идущая установка: обновление ждёт её, чтобы не ставить в ту же папку вдвоём
  try { voice.clean({ env }); } catch { /* папки ещё нет */ }
  function voiceView() {
    const status = voice.status({ env });
    let available = false;
    try { available = Boolean(voice.parts().engine?.targets?.[voice.target()]); } catch { available = false; }
    // Видеокарта или процессор и почему (console-core/voice-gpu.mjs) — только по отметкам, без опроса железа.
    let device = null;
    if (status.state === "installed") { try { device = voice.device?.({ env }) ?? null; } catch { device = null; } }
    return {
      state: status.state, removed: status.removed === true, version: status.version ?? null, model: status.modelName ?? null, installedAt: status.installedAt ?? null,
      available, target: voice.target(), job: voiceJob, device,
    };
  }
  function voiceJobRun(action, { auto = false } = {}) {
    voiceJob = { running: true, auto, step: "engine", done: 0, total: 0, error: null };
    const onProgress = (p) => { voiceJob = { ...voiceJob, ...p }; };
    voicePending = action(onProgress)
      .then((result) => { voiceJob = result?.skipped ? null : { running: false, auto, step: "done", done: 1, total: 1, error: null }; return true; })
      .catch((error) => { voiceJob = { running: false, auto, step: "failed", done: 0, total: 0, error: error?.key ? tr(error.key, error.params) : String(error?.message ?? error) }; return false; });
    return voicePending;
  }
  function startVoiceInstall() {
    if (voiceJob?.running || updating) throw new HttpError(409, tr("voice.error.running"));
    clearTimeout(voiceRetry);
    // «Поставить заново» решает и о видеокарте заново (новая видеокарта, драйвер, сбой).
    voiceJobRun(async (onProgress) => {
      const status = await voice.install({ env, onProgress });
      await voice.gpu?.({ env, onProgress, force: true });
      return status;
    });
    return voiceView();
  }
  /** Включить или убрать CUDA (NVIDIA, сотни МБ): решение о видеокарте — заново; CUDA не прошла пробу — Vulkan, не скачалась — прежняя сборка. */
  function startVoiceCuda(body) {
    if (typeof body?.on !== "boolean") throw new HttpError(400, tr("voice.error.bad_request"));
    if (voiceJob?.running || updating) throw new HttpError(409, tr("voice.error.running"));
    if (voice.status({ env }).state !== "installed" || !voice.cuda || !voice.gpu) throw new HttpError(409, tr("voice.error.not_installed"));
    voice.cuda(voice.status({ env }).dir, body.on);
    voiceJobRun((onProgress) => voice.gpu({ env, onProgress, force: true }));
    return voiceView();
  }
  // Claude Code и плагин Telegram — тоже часть установки (console-core/claude-setup.mjs --prepare):
  // нет — ставятся при запуске в фоне, без окон; не вышло (нет сети) — повтор через час.
  // Пока ставятся, «Подключить» ждёт: два установщика разом в одну папку не пускаем.
  const CLAUDE_RETRY_MS = 3600_000;
  let claudePrep = null;
  let claudeRetry = null;
  function startClaudePrepare() {
    clearTimeout(claudeRetry);
    if (claudePrep) return;
    const script = fileURLToPath(new URL("../console-core/claude-setup.mjs", import.meta.url));
    try { claudePrep = spawn(process.execPath, [script, "--prepare"], { env, stdio: "ignore", windowsHide: true }); }
    catch { claudePrep = null; return; }
    const done = (code) => {
      claudePrep = null;
      if (code !== 0) { claudeRetry = setTimeout(startClaudePrepare, CLAUDE_RETRY_MS); claudeRetry.unref?.(); }
    };
    claudePrep.once("error", () => done(1));
    claudePrep.once("exit", (code) => done(code));
  }

  // ffmpeg из установщика (console-core/runtime-parts.mjs): у поставленного до того, как он появился
  // в установщике, его нет — доставляем при запуске; не скачалось — повтор через час.
  let ffmpegRetry = null;
  function startFfmpegEnsure() {
    clearTimeout(ffmpegRetry);
    import("../console-core/runtime-parts.mjs").then(({ ensureBundledFfmpeg }) => ensureBundledFfmpeg())
      .catch(() => { ffmpegRetry = setTimeout(startFfmpegEnsure, CLAUDE_RETRY_MS); ffmpegRetry.unref?.(); });
  }

  /** При запуске панели: поставить недостающее; не вышло — повторять, пока не встанет. */
  function startVoiceAuto() {
    voiceAutoOn = true;
    clearTimeout(voiceRetry);
    if (voiceJob?.running) return;
    if (updating) { voiceRetry = setTimeout(startVoiceAuto, VOICE_RETRY_MS); voiceRetry.unref?.(); return; }
    voiceJobRun((onProgress) => voice.ensure({ env, onProgress }), { auto: true }).then((ok) => {
      if (!ok) { voiceRetry = setTimeout(startVoiceAuto, VOICE_RETRY_MS); voiceRetry.unref?.(); }
    });
  }

  // Локальные модели (console-core/model-install.mjs): каталог, совет по железу, что стоит,
  // установка в фоне с ходом (байты, скорость, время до конца), отмена, удаление. Одна
  // установка за раз; во время неё удалять нельзя (409). Железо узнаётся до 20 с — помним
  // 10 минут; чужие модели (Ollama, LM Studio) — тоже, это обход папок.
  let probeBusy = false;
  let localJob = null;
  let localAbort = null;
  let localHw = null;
  // Уже скачанные модели: обход папок асинхронный, помнится 10 минут; страница ждёт его не
  // дольше EXTERNAL_WAIT_MS — дальше прежний список (или пустой), а поиск доходит в фоне.
  let localExternal = null;      // {at, list}
  let externalPending = null;    // идущий поиск
  const EXTERNAL_WAIT_MS = 5_000;
  function scanExternal() {
    if (!externalPending) {
      externalPending = Promise.resolve().then(() => localModels.external({ env, catalog: localModels.catalog() })).catch(() => [])
        .then((list) => { localExternal = { at: clock(), list: Array.isArray(list) ? list : [] }; return localExternal.list; })
        .finally(() => { externalPending = null; });
    }
    return externalPending;
  }
  async function externalList(refresh) {
    if (!refresh && localExternal && clock() - localExternal.at <= 10 * 60_000) return localExternal.list;
    const scan = scanExternal();
    let timer;
    const waited = new Promise((ok) => { timer = setTimeout(() => ok(null), EXTERNAL_WAIT_MS); timer.unref?.(); });
    const list = await Promise.race([scan, waited]);
    clearTimeout(timer);
    return list ?? localExternal?.list ?? [];
  }
  function localHardware(refresh) {
    if (refresh || !localHw || clock() - localHw.at > 10 * 60_000) {
      const pending = Promise.resolve().then(() => localModels.detect()).catch((error) => { if (localHw?.pending === pending) localHw = null; throw error; });
      localHw = { at: clock(), pending };
    }
    return localHw.pending;
  }
  const localError = (error) => (error?.key ? tr(error.key, error.params) : String(error?.message ?? error));
  async function localModelsView(refresh = false) {
    const catalog = localModels.catalog();
    const hw = await localHardware(refresh);
    const externalFound = await externalList(refresh);
    const recommendation = localModels.recommend(hw, catalog);
    let needs = null;
    try { needs = localModels.needs({ env, catalog, rec: recommendation }); } catch { needs = null; }
    const need = (id) => needs?.models?.find((m) => m.id === id) ?? null;
    const gpu = recommendation.device;
    return {
      // Система панели: на Windows страница предупреждает, что агент на этой модели читает всё (docs/БЕЗОПАСНОСТЬ.md).
      platform,
      // Железо — коротко, для строки «Видеокарта …, 16 ГБ — подойдёт …»; полный отчёт — node console-core/hardware.mjs.
      hardware: {
        ramBytes: effectiveRam(hw) ?? null, cpu: hw?.cpu?.model ?? null,
        gpu: gpu ? { name: gpu.name ?? null, vendor: gpu.vendor ?? null, vramBytes: gpu.vramBytes ?? null, unifiedMemory: gpu.unifiedMemory === true } : null,
      },
      disk: { freeBytes: needs?.freeBytes ?? null },
      engine: { name: catalog.engine.name, build: catalog.engine.build, license: catalog.engine.license },
      models: catalog.models.map(({ id, name, role, quant, file, size, license, repo }) => ({
        id, name, role, quant, file, size, license, repo, downloadBytes: need(id)?.downloadBytes ?? null, diskBytes: need(id)?.diskBytes ?? null,
      })),
      recommendation,
      // Ускорение CUDA: null — не предлагается; иначе {cuda, state: none|idle|active, downloadBytes, diskBytes, installedBytes}.
      acceleration: (() => { try { return (localModels.acceleration ?? accelerationView)({ env, catalog, rec: recommendation }); } catch { return null; } })(),
      installed: localModels.status({ env, catalog }),
      // Уже скачанные модели Ollama и LM Studio — без путей: выбирают по id (POST /api/local-models/use).
      external: (() => {
        let inUse = null;
        try { inUse = readModelServerConfig(env)?.modelPath ?? null; } catch { inUse = null; }
        return externalFound.map(({ id, source, name, size, catalogId, verified, verifiedBy, info, path }) => ({
          id, source, name, size, catalogId, verified, verifiedBy: verifiedBy ?? null, inUse: Boolean(inUse && path && inUse === path),
          info: info ? { architecture: info.architecture ?? null, title: info.title ?? null, sizeLabel: info.sizeLabel ?? null, quant: info.quant ?? null } : null,
        }));
      })(),
      server: localModels.server(env),
      // Сколько агентов работает на модели этой машины: выключение и удаление их остановят.
      agents: (() => { try { return loadOrEmpty().agents.filter((a) => isEngine(a.engine) && engineOf(a.engine).modelServer === true).length; } catch { return 0; } })(),
      job: localJob,
    };
  }
  // DeepSeek (console-core/deepseek.mjs): ключ — поле только для записи (назад не отдаётся ни
  // здесь, ни в журнале), согласие, модель, предел расходов, проверка ключа через демон сервера
  // моделей (ключ читает только он). Сохранить ключ и включить — под кодом 2FA, если она включена.
  const deepseek = deepseekRoutes;
  function deepseekView() {
    const settings = deepseekSettings(env);
    const catalog = readDeepseekCatalog();
    let server = null;
    try { server = localModels.server(env); } catch { server = null; }
    let agents = 0;
    try { agents = loadOrEmpty().agents.filter((a) => isEngine(a.engine) && engineOf(a.engine).modelSource === "api").length; } catch { agents = 0; }
    return {
      platform,
      keySaved: deepseek.hasKey({ env }),
      enabled: settings.enabled, consentOutdated: settings.consentOutdated === true, consentAt: settings.consentAt, model: settings.model, dailyCapUsd: settings.dailyCapUsd,
      catalog: { checkedAt: catalog.checkedAt, source: catalog.sources[0], currency: catalog.currency, peak: catalog.peak,
        models: catalog.models.map(({ id, label, contextTokens, pricePer1M }) => ({ id, label, contextTokens, pricePer1M })) },
      running: server?.running === true,
      // Из демона: готов ли шлюз, последняя проверка ключа, расход за сутки, последняя ошибка — без ключа.
      status: server?.status?.deepseek ?? null,
      agents,
    };
  }
  async function deepseekApply() {
    // Демон нужен — поднять; работает — перечитать настройку (и ключ); не нужен — остановить.
    if (!modelServerWanted(env)) { try { await deepseek.stop(env); } catch { /* не работал */ } return; }
    if (deepseek.alive(env)) { try { await deepseek.reload(env); } catch { /* перечитает при следующем пульсе */ } }
    else deepseek.ensure(env);
  }
  // Согласие на агента снято (удалён, ушёл с DeepSeek): работающий демон перечитывает
  // настройку и отзывает его ключ шлюза сразу. Не работает — отзывать нечего, поднимать незачем.
  async function deepseekRevoke() {
    if (deepseek.alive(env)) { try { await deepseek.reload(env); } catch { /* демон и сам не пустит: согласие он читает на ходу */ } }
  }
  const deepseekError = (error) => new HttpError(400, error?.key ? tr(error.key, error.params) : String(error?.message ?? error));

  // Замок одного хода с локальными моделями — localJob.running. Ставится синхронно, до первого
  // await (железо узнаётся до 20 с): второй запрос в это окно получает 409, а не второй ход.
  function claimLocal(job) {
    if (localJob?.running) throw new HttpError(409, tr("models.install.error.running"));
    localJob = { running: true, model: null, done: 0, total: 0, speed: 0, eta: null, error: null, result: null, ...job };
  }
  /** Короткий ход под тем же замком (убрать, выключить): пока он идёт, установка не начнётся. */
  async function holdLocal(step, fn) {
    claimLocal({ kind: "remove", step });
    try { return await fn(); } finally { localJob = null; }
  }

  async function startLocalInstall(body) {
    if (localJob?.running) throw new HttpError(409, tr("models.install.error.running"));
    const model = String(body?.model ?? "");
    if (!localModels.catalog().models.some((m) => m.id === model)) throw new HttpError(400, tr("models.install.error.unknown_model", { model }));
    const backend = body?.backend == null ? null : String(body.backend);
    if (backend !== null && !/^[a-z]{3,10}$/.test(backend)) throw new HttpError(400, tr("models.install.error.bad_request"));
    claimLocal({ model, step: "engine" });
    const abort = new AbortController();
    localAbort = abort;
    let hardware;
    try { hardware = await localHardware(false); } catch (error) { localJob = null; localAbort = null; throw error; }
    localModels.install({
      env, hardware, model, enable: body?.enable === true, anyway: body?.anyway === true, backend, signal: abort.signal,
      onProgress: (p) => { if (localAbort === abort) localJob = { ...localJob, speed: 0, eta: null, ...p, running: true }; },
    })
      .then((result) => {
        // Ускорение снято при переустановке (новая сборка llama.cpp, CUDA не встала) — причина словами.
        const dropped = result?.accelerationDropped ? { ...result.accelerationDropped, text: tr(result.accelerationDropped.key, result.accelerationDropped.params) } : null;
        localJob = { running: false, model, step: "done", done: 1, total: 1, speed: 0, eta: null, error: null, result: dropped ? { ...result, accelerationDropped: dropped } : result };
      })
      .catch((error) => { localJob = { running: false, model, step: error?.code === "cancelled" ? "cancelled" : "failed", done: 0, total: 0, speed: 0, eta: null, error: localError(error), errorCode: error?.code ?? null, result: null }; })
      .finally(() => { if (localAbort === abort) localAbort = null; });
    return localModelsView();
  }

  // Уже скачанная модель (Ollama, LM Studio): та же фоновая работа (движок, если его нет, сверка,
  // настройка), файл модели не копируется. Находку ищем заново по id — путь страница не видит.
  async function findExternal(match) {
    const cached = localExternal?.list?.find(match);
    if (cached) return cached;
    return (await scanExternal()).find(match) ?? null;
  }
  async function startExternalUse(found) {
    const base = { kind: "external", model: null, name: found.name, source: found.source };
    claimLocal({ ...base, step: "check" });
    const abort = new AbortController();
    localAbort = abort;
    let hardware;
    try { hardware = await localHardware(false); } catch (error) { localJob = null; localAbort = null; throw error; }
    localModels.useExternal({
      env, hardware, found, enable: true, signal: abort.signal,
      onProgress: (p) => { if (localAbort === abort) localJob = { ...localJob, speed: 0, eta: null, ...p, running: true }; },
    })
      .then((result) => { localJob = { running: false, ...base, step: "done", done: 1, total: 1, speed: 0, eta: null, error: null, result }; })
      .catch((error) => { localJob = { running: false, ...base, step: error?.code === "cancelled" ? "cancelled" : "failed", done: 0, total: 0, speed: 0, eta: null, error: localError(error), errorCode: error?.code ?? null, result: null }; })
      .finally(() => { if (localAbort === abort) localAbort = null; });
    return localModelsView();
  }

  // Ускорение CUDA — та же фоновая работа, что установка (один ход за раз, отмена, ход в job).
  async function startAcceleration() {
    const base = { kind: "acceleration", model: null };
    claimLocal({ ...base, step: "acceleration" });
    const abort = new AbortController();
    localAbort = abort;
    let hardware;
    try { hardware = await localHardware(false); } catch (error) { localJob = null; localAbort = null; throw error; }
    localModels.accelerate({
      env, hardware, signal: abort.signal,
      onProgress: (p) => { if (localAbort === abort) localJob = { ...localJob, speed: 0, eta: null, ...p, running: true }; },
    })
      .then((result) => { localJob = { running: false, ...base, step: "done", done: 1, total: 1, speed: 0, eta: null, error: null, result }; })
      .catch((error) => { localJob = { running: false, ...base, step: error?.code === "cancelled" ? "cancelled" : "failed", done: 0, total: 0, speed: 0, eta: null, error: localError(error), errorCode: error?.code ?? null, result: null }; })
      .finally(() => { if (localAbort === abort) localAbort = null; });
    return localModelsView();
  }

  // Остановить Liver из панели (владелец, 29.11.2026: «закрыл браузер — агенты всё равно
  // отвечают; нужна кнопка остановки»). agents: true — ещё и всех агентов и планировщик
  // таймеров. Потом сервер выходит сам; запуск — снова ярлыком.
  // Чем запускать снова — у этого человека на этой машине. В программе Liver — её значок
  // (ярлык «Liver» на рабочем столе Windows, Liver.command на macOS, пункт меню Linux —
  // install/install-desktop.mjs), если он поставлен: shortcut — путь к нему. Запасной путь
  // есть всегда: файл запуска в папке панели (Windows) или команда. Страница открыта в
  // браузере (browser) — команда с --browser: значок и файл открыли бы программу, а не браузер.
  function launchHint({ browser = false } = {}) {
    const here = dirname(fileURLToPath(import.meta.url));
    const command = `node "${join(here, "open.mjs")}"`;
    if (browser) return { browser: true, shortcut: null, command: `${command} --browser` };
    const shortcut = installedLauncher();
    if (process.platform !== "win32") return { browser: false, shortcut, command };
    return { browser: false, shortcut, file: join(here, "..", "install", LAUNCH_FILE) };
  }
  function installedLauncher() {
    if (process.platform !== "win32") {
      const { path } = launcherPlan({ home: env.HOME || env.USERPROFILE || homedir() });
      return existsSync(path) ? path : null;
    }
    const profile = env.USERPROFILE ?? homedir();
    const desktops = [join(profile, "Desktop"), join(profile, "OneDrive", "Desktop"), join(profile, "OneDrive", "\u0420\u0430\u0431\u043e\u0447\u0438\u0439 \u0441\u0442\u043e\u043b")];
    return desktops.map((d) => join(d, SHORTCUT_NAME)).find((f) => existsSync(f)) ?? null;
  }

  // «Остановить → Всё»: служба одной командой гасит агентов и выходит (quit agents — между
  // остановкой и выходом никто не поднимет агента заново), потом планировщик таймеров и сервер моделей (раньше
  // нельзя: работающая служба подняла бы его снова), консоли, которые остались, и сервер.
  // Codex сохраняет историю до 25 секунд на агента — ждём до трёх минут, а не минуту.
  // Службы нет или она не ответила — агентов остановить некому: страница говорит это прямо,
  // а не «всё остановлено» (agentsStopped).
  async function shutdown({ agents, browser }) {
    const steps = [];
    const run = async (action, value, timeoutMs) => {
      const id = enqueueCommand(env, validateCommand({ action, value }));
      const result = await waitForCommandResult(env, id, { timeoutMs });
      steps.push({ action, ok: Boolean(result?.ok), message: String(result?.message ?? tr("server.shutdown_no_answer")) });
      return Boolean(result?.ok);
    };
    const service = readFleetStatus(env).running;
    const quit = service ? await run("quit", agents ? "agents" : "", agents ? 180_000 : 15_000) : false;
    if (agents) {
      if (stopDaemon(env, { kill: killProcess })) steps.push({ action: "timers", ok: true });
      // Сервер моделей держит гигабайты памяти — «Всё» гасит и его (вместе с llama-server).
      try { if (await stopModelServer(env)) steps.push({ action: "models", ok: true }); } catch { /* не запущен */ }
      for (const holder of await terminals.list()) {
        if (!holder.pid) continue;   // tmux: сессии закрывают лаунчеры агентов при остановке
        try { killProcess(holder.pid); steps.push({ action: "console", ok: true, message: holder.id }); } catch { /* уже вышел */ }
        // Убитый держатель свой файл не уберёт, а его pid достанется другому процессу.
        try { rmSync(holder.statusFile, { force: true }); } catch { /* нет — и хорошо */ }
      }
      if (!service) steps.push({ action: "agents", ok: false, message: tr("server.shutdown_no_service") });
    }
    terminals.close();
    // Остановлен нарочно: программа Liver не поднимает сервер сама (console-core/panel-stop-mark.mjs),
    // в том числе когда «Остановить» нажали во вкладке браузера.
    // Без метки сторож поднимет сервер снова: остановку это не отменяет, но молчать нельзя.
    try { if (boundPort) writeStopMark(boundPort, "stop", { dir: stopMarkDir }); } catch (error) { failed("stop mark", String(error?.stack ?? error)); }
    exitProcess();
    return { stopped: true, agents: Boolean(agents), agentsStopped: Boolean(agents) && quit, steps, launch: launchHint({ browser }) };
  }

  // Место на диске считается долго (записи разговоров бывают в гигабайты): результат живёт
  // 5 минут, одновременные запросы ждут один подсчёт.
  let disk = null;
  function diskView(refresh) {
    if (refresh || !disk || clock() - disk.at > 5 * 60_000) {
      const pending = diskUsage({ env }).catch((error) => { if (disk?.pending === pending) disk = null; throw error; });
      disk = { at: clock(), pending };
    }
    return disk.pending;
  }

  // Каталоги агентов по проектам (install/move-to-projects.mjs): данные в папке Liver, а
  // раскладка прежняя — страница предлагает разложить. busy — кто посреди хода прямо сейчас:
  // страница предлагает подождать их или остановить сразу. progress — шаг идущего переезда
  // (console-core/move-progress.mjs), failure — почему не удался прошлый: код и подробности,
  // текст — на странице, на языке панели.
  let movingSince = 0;
  function layoutView() {
    if (!liverDataRoot(env) || projectsRoot(env)) return { available: false };
    const { moves, problems } = planProjects({ env });
    const last = readMoveResult(env);
    const active = moveActive(env);
    // Между кнопкой и первой записью хода — секунды запуска процесса: «идёт» и тогда.
    const moving = active || (movingSince > 0 && !(Date.parse(last?.at) >= movingSince) && Date.now() - movingSince < 60_000);
    const failure = last?.ok === false ? { code: String(last.code ?? "other"), params: last.params ?? {}, error: String(last.error ?? "") } : null;
    return {
      available: true, agents: moves.length, problems, moving, error: failure?.error ?? "", failure,
      busy: moving ? [] : busyAgents(readFleetStatus(env), registryOrNull(env)), progress: active ? readMoveProgress(env) : null,
    };
  }

  const routes = [
    ["GET", /^\/api\/layout$/, () => layoutView()],
    // { wait: минуты } — сначала дождаться занятых (не дольше); { interrupt: true } — прервать
    // их сразу («Остановить сейчас»). Ни того, ни другого — только если никто не занят прямо
    // сейчас: занятые проверяются заново, а не по странице, открытой минуты назад; заняты —
    // 409 со списком, страница снова предлагает выбор.
    ["POST", /^\/api\/layout$/, (body) => {
      const view = layoutView();
      if (!view.available || view.moving) throw new HttpError(409, tr("server.layout.not_now"));
      if (view.problems.length) throw new HttpError(409, tr("server.layout.blocked", { problems: view.problems.join("; ") }));
      const wait = Number(body?.wait ?? 0);
      if (!Number.isFinite(wait) || wait < 0 || wait > 60) throw new HttpError(400, tr("server.layout.bad_wait"));
      if (wait === 0 && body?.interrupt !== true && view.busy.length) {
        throw new HttpError(409, tr("server.layout.busy", { names: view.busy.map((a) => a.name).join(", ") }), { busy: view.busy });
      }
      movingSince = Date.now();
      startProjectsMove({ waitMinutes: Math.round(wait) });
      return { started: true };
    }],
    ["GET", /^\/api\/disk$/, () => diskView(false)],
    ["POST", /^\/api\/disk\/refresh$/, () => diskView(true)],
    ["POST", /^\/api\/shutdown$/, (body) => shutdown({ agents: body?.agents === true, browser: body?.browser === true })],
    // Панель обновилась на диске, а сервер работает прежней версией: перезапустить сервер и
    // службу тем же путём, что после обновления. Агенты не останавливаются.
    ["POST", /^\/api\/restart$/, async () => {
      try { await restartOnce(); } catch (error) { throw new HttpError(503, messageOf(error, panelTranslator(env))); }
      return { restarting: true };
    }],
    ["GET", /^\/api\/voice$/, () => voiceView()],
    ["POST", /^\/api\/voice\/install$/, () => startVoiceInstall()],
    ["POST", /^\/api\/voice\/cuda$/, (body) => startVoiceCuda(body)],
    ["POST", /^\/api\/voice\/remove$/, () => {
      if (voiceJob?.running || updating) throw new HttpError(409, tr("voice.error.running"));
      clearTimeout(voiceRetry);
      voice.remove({ env }); voiceJob = null; return voiceView();
    }],
    ["GET", /^\/api\/local-models$/, () => localModelsView(false)],
    ["POST", /^\/api\/local-models\/refresh$/, () => localModelsView(true)],
    ["POST", /^\/api\/local-models\/install$/, (body) => startLocalInstall(body)],
    // {id} — уже скачанную модель Ollama или LM Studio (id из external) использовать на месте.
    ["POST", /^\/api\/local-models\/use$/, async (body) => {
      if (localJob?.running) throw new HttpError(409, tr("models.install.error.running"));
      const id = String(body?.id ?? "");
      if (!/^[0-9a-f]{16}$/.test(id)) throw new HttpError(400, tr("models.install.error.bad_request"));
      const found = await findExternal((m) => m.id === id);
      if (!found) throw new HttpError(404, tr("models.install.error.external_not_found"));
      return startExternalUse(found);
    }],
    // Ускорение CUDA: {enabled: true} — скачать и включить в фоне; {enabled: false} — убрать (снова Vulkan, файлы CUDA стёрты).
    ["POST", /^\/api\/local-models\/acceleration$/, async (body) => {
      if (body?.enabled === true) return startAcceleration();
      await holdLocal("remove", async () => {
        try { await localModels.remove({ env, what: "acceleration" }); } catch (error) { throw new HttpError(400, localError(error)); }
      });
      return localModelsView();
    }],
    ["POST", /^\/api\/local-models\/cancel$/, () => {
      if (!localJob?.running || !localAbort) throw new HttpError(409, tr("models.install.error.not_running"));
      localAbort.abort();
      return { cancelling: true };
    }],
    // Включить — та же установка с enable (файлы на месте — ничего не качается, только сверка);
    // выключить — настройка enabled: false и остановка сервера моделей.
    ["POST", /^\/api\/local-models\/server$/, async (body) => {
      if (localJob?.running) throw new HttpError(409, tr("models.install.error.running"));
      if (body?.enabled === true) {
        // Уже скачанная модель: тот же выбор заново (файл пропал — понятный отказ с выходом).
        // Находку собираем из настройки, а не новым поиском: OLLAMA_MODELS или папка LM Studio
        // могли смениться, а файл — на месте. Пропал или подменён — 409 с причиной.
        const external = readModelServerConfig(env);
        if (external?.modelPath) {
          const now = externalState(external);
          if (now.state !== "present") throw new HttpError(409, tr(`models.server.error.external_${now.state}`, externalLabel(external)));
          return startExternalUse({
            id: externalId(external.modelSource, external.modelPath), source: external.modelSource, name: external.modelName ?? "",
            path: external.modelPath, size: now.size, mtimeMs: now.mtimeMs, sha256: external.modelSource === "ollama" ? external.modelSha256 : null,
          });
        }
        const id = external?.modelId ?? null;
        const installed = id && localModels.status({ env, catalog: localModels.catalog() }).models.find((m) => m.id === id && m.state === "installed");
        if (!installed) throw new HttpError(409, tr("models.install.error.nothing_installed"));
        return startLocalInstall({ model: id, enable: true, anyway: true });
      }
      await holdLocal("remove", () => localModels.disable({ env }));
      return localModelsView();
    }],
    ["POST", /^\/api\/local-models\/remove$/, async (body) => {
      if (localJob?.running) throw new HttpError(409, tr("models.install.error.running"));
      const what = String(body?.what ?? "");
      // external — забыть уже скачанную модель Ollama или LM Studio: её файл не стирается никогда.
      if (!["engine", "model", "external"].includes(what)) throw new HttpError(400, tr("models.install.error.bad_request"));
      await holdLocal("remove", async () => {
        try { await localModels.remove({ env, what, model: body?.model == null ? null : String(body.model) }); } catch (error) { throw new HttpError(400, localError(error)); }
      });
      return localModelsView();
    }],
    ["GET", /^\/api\/deepseek$/, () => deepseekView()],
    ["POST", /^\/api\/deepseek\/key$/, async (body, _, session) => {
      elevateIfEnrolled(session);
      try { deepseek.writeKey(String(body?.key ?? ""), { env }); } catch (error) { throw deepseekError(error); }
      await deepseekApply();
      return deepseekView();
    }],
    ["POST", /^\/api\/deepseek\/enable$/, async (body, _, session) => {
      elevateIfEnrolled(session);
      try { enableDeepseek({ env, consent: body?.consent === true, model: body?.model == null ? null : String(body.model), keySaved: deepseek.hasKey({ env }) }); } catch (error) { throw deepseekError(error); }
      await deepseekApply();
      return deepseekView();
    }],
    ["POST", /^\/api\/deepseek\/disable$/, async () => { disableDeepseek({ env }); await deepseekApply(); return deepseekView(); }],
    ["POST", /^\/api\/deepseek\/remove$/, async () => { disableDeepseek({ env }); deepseek.removeKey({ env }); await deepseekApply(); return deepseekView(); }],
    // Предел дня: опустить — без кода (это сужение), поднять или снять — под кодом 2FA, как
    // включение: это разрешение тратить больше денег владельца.
    ["PUT", /^\/api\/deepseek\/cap$/, async (body, _, session) => {
      const current = deepseekSettings(env).dailyCapUsd;
      const raw = body?.dailyCapUsd ?? null;
      const next = raw === null || raw === "" ? null : Number(raw);
      // Без предела было — любой предел сужение; снять предел или поднять его — расширение.
      const widens = next === null ? current !== null : current !== null && Number.isFinite(next) && next > current;
      if (widens) elevateIfEnrolled(session);
      try { setDeepseekCap(raw, { env }); } catch (error) { throw deepseekError(error); }
      await deepseekApply();
      return deepseekView();
    }],
    // Другая модель — другая цена (и другая модель получает данные): под кодом 2FA.
    ["PUT", /^\/api\/deepseek\/model$/, async (body, _, session) => {
      elevateIfEnrolled(session);
      try { setDeepseekModel(String(body?.model ?? ""), { env }); } catch (error) { throw deepseekError(error); }
      await deepseekApply();
      return deepseekView();
    }],
    // Проверить ключ: демон спрашивает баланс DeepSeek (без токенов модели).
    ["POST", /^\/api\/deepseek\/check$/, async () => {
      if (!deepseekSettings(env).enabled) throw new HttpError(409, tr("deepseek.check.need_enable"));
      if (!deepseek.alive(env)) { deepseek.ensure(env); throw new HttpError(409, tr("deepseek.check.starting")); }
      try { await deepseek.check(env); } catch (error) { throw new HttpError(409, error?.key ? tr(error.key, error.params) : tr("deepseek.check.starting")); }
      return deepseekView();
    }],
    ["GET", /^\/api\/update$/, () => updateView(false)],
    ["POST", /^\/api\/update\/check$/, () => updateView(true)],
    ["POST", /^\/api\/update$/, (body) => installUpdate(body?.tag)],
    ["POST", /^\/api\/update\/notice\/dismiss$/, () => { autoUpdater.dismiss(); return { ok: true }; }],
    ["PUT", /^\/api\/update\/auto$/, (body) => ({ auto: autoUpdater.setEnabled(body?.auto === true) })],
    ["GET", /^\/api\/terminals$/, async (_, __, session) => ({
      // На Linux и macOS консоли и так в tmux, без окон, — режим там всегда «в Liver».
      mode: process.platform === "win32" ? readConsolesMode(env) : "liver", platform: process.platform, supported: terminals.supported, terminals: withProjects(await terminals.list()),
      typing: !isEnrolled(env) || (session.typingUntil ?? 0) > clock() || (session.elevatedUntil ?? 0) > clock(),
    })],
    ["PUT", /^\/api\/consoles-mode$/, (body) => ({ mode: writeConsolesMode(env, String(body?.mode ?? "")) })],
    ["POST", /^\/api\/terminals\/([a-z0-9-]+)\/input$/, async (body, [id], session) => {
      requireInstructing(session, "server.typing_code_needed");
      try { await terminals.input(id, body?.data); } catch (error) { throw terminalError(error); }
      return { ok: true };
    }],
    // Размер — без кода: окно, которое только смотрит, должно уместить экран. Он ничего не
    // печатает и не запускает: два целых числа в пределах, остальное — отказ до держателя.
    ["POST", /^\/api\/terminals\/([a-z0-9-]+)\/resize$/, async (body, [id]) => {
      const cols = body?.cols, rows = body?.rows;
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 20 || cols > 500 || rows < 5 || rows > 200) {
        throw new HttpError(400, tr("server.terminal_bad_size"));
      }
      try { await terminals.resize(id, cols, rows); } catch (error) { throw terminalError(error); }
      return { ok: true };
    }],
    ["GET", /^\/api\/i18n$/, () => i18nView(null)],
    ["GET", /^\/api\/i18n\/([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)$/, (_, [lang]) => i18nView(lang)],
    ["PUT", /^\/api\/language$/, (body) => ({ language: writeLanguage(env, String(body?.language ?? "")) })],
    ["GET", /^\/api\/state$/, (_, __, session) => state(session)],
    ["GET", /^\/api\/status$/, () => fleet()],
    ["POST", /^\/api\/actions$/, async (body) => {
      const command = validateCommand({ action: body.action, target: body.target, value: body.value });
      if (!readFleetStatus(env).running) throw new HttpError(409, tr("server.supervisor_not_running"));
      const id = enqueueCommand(env, command);
      const result = await waitForCommandResult(env, id, { timeoutMs: resultWaitMs });
      recordAction(command, result);
      return result ? { id, done: true, ok: Boolean(result.ok), message: String(result.message ?? "") } : { id, done: false };
    }],
    ["GET", /^\/api\/actions\/([A-Za-z0-9_-]{8,64})$/, (_, [id]) => {
      const result = readCommandResult(env, id);
      return result ? { id, done: true, ok: Boolean(result.ok), message: String(result.message ?? "") } : { id, done: false };
    }],
    ["POST", /^\/api\/supervisor\/start$/, async () => {
      const result = await startSupervisor({ env });
      if (result === "held") throw new HttpError(409, tr("server.supervisor.moving"));
      return { result };
    }],
    // Чаты агента в режиме «сессия на чат» (Claude и движки под мостом Codex) и разговор одного из них — только чтение
    // (console-core/chat-transcript.mjs). Ключ — только из списка чатов агента; after — байт,
    // до которого окно уже показало разговор.
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/chats$/, (_, [id]) => {
      const { stateDir, engine } = claudeChatAgent(id);
      const t = panelTranslator(env);
      return { chats: routerChats(stateDir, { ownerUserId: ownerUserIdOf(), engine }).map((c) => ({ ...c, stateLabel: t.has(`state.${c.state}.label`) ? t(`state.${c.state}.label`) : c.state })) };
    }],
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/chats\/([^/]{1,80})\/transcript$/, (_, [id, key], __, url) => {
      const { config, agent, stateDir, engine } = claudeChatAgent(id);
      if (!routerChats(stateDir, { engine }).some((c) => c.key === key)) throw new HttpError(404, tr("server.no_chat"));
      const raw = url.searchParams.get("after");
      const after = raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
      const workDirs = [config.projects.find((p) => p.id === agent.project)?.workDir].filter(Boolean);
      const session = String(url.searchParams.get("session") ?? "").toLowerCase() || null;
      return { key, ...chatTranscript({ stateDir, engine, key, projectsRoot: claudeProjectsRoot(env), workDirs, after, session, env }) };
    }],
    // Лента «Что происходит» агента — только чтение (console-core/activity-feed.mjs): ходы,
    // шаги, сообщения, сбои. after — непрозрачный курсор прошлого ответа, chat — ключ чата.
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/activity$/, (_, [id], __, url) => {
      const { config, agent, stateDir, engine } = findAgent(id);
      const rawChat = url.searchParams.get("chat");
      if (rawChat !== null && rawChat !== "" && !/^(dm|grp)-\d{1,20}$/.test(rawChat)) throw new HttpError(400, tr("server.no_chat"));
      const chat = rawChat || null;
      const t = panelTranslator(env);
      const lang = readLanguage(env) ?? FALLBACK;
      const workDirs = [config.projects.find((p) => p.id === agent.project)?.workDir].filter(Boolean);
      const sources = agentActivitySources({ engine, stateDir, perChat: perChatAgent(agent), chat, projectsRoot: claudeProjectsRoot(env), workDirs, env });
      const { cursor, reset, entries, last } = buildActivity({ sources, after: url.searchParams.get("after"), chat, t, lang });
      const view = fleet();
      const entry = view.supervisor.running ? view.agents.find((a) => a.key === `${engine}:${id}`) ?? null : null;
      return { cursor, reset, entries, now: activityNow({ entry, states: view.states, last, chat, t }) };
    }],
    // Лицензии панели и программ в установке (console-core/notices.mjs).
    ["GET", /^\/api\/notices$/, () => ({ notices: readNotices() })],
    // История агента — вкладка «История» карточки (console-core/agent-history.mjs): новые
    // сверху, before — id последней показанной записи.
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/history$/, (_, [id], __, url) => {
      findAgent(id);
      const before = url.searchParams.get("before");
      if (before !== null && before !== "" && !/^[0-9a-z]{6,12}-[0-9a-f]{6}$/.test(before)) throw new HttpError(400, tr("server.bad_cursor"));
      const t = panelTranslator(env);
      const lang = readLanguage(env) ?? FALLBACK;
      const { entries, more } = readEvents(id, { env, before: before || null, limit: url.searchParams.get("limit") ?? undefined });
      return { entries: entries.map((e) => describeEvent(e, t, { lang })), more };
    }],
    ["GET", /^\/api\/logs\/(claude|codex|secretary)\/([^/]{1,80})$/, (_, [kind, name]) => agentLogTail(env, `${kind}:${name}`, { t: panelTranslator(env) })],

    ["POST", /^\/api\/elevate$/, (body, _, session) => {
      const result = verifyCode(env, body.code, clock());
      if (!result.ok) throw new HttpError(result.reason === "locked" ? 429 : 403, codeProblem(result, panelTranslator(env)), { needs: result.reason === "not-enrolled" ? "enroll" : "code" });
      session.elevatedUntil = clock() + ELEVATION_MS;
      return guardInfo(session);
    }],
    ["POST", /^\/api\/elevate\/end$/, (_, __, session) => { session.elevatedUntil = 0; return guardInfo(session); }],

    // Включение 2FA из панели — только ПЕРВОЕ: пока 2FA нет, защищать ещё нечего, и
    // ровно то же без всякого кода делает guard-cli enroll из консоли. Замена секрета
    // (новый телефон) требует текущего кода и остаётся в консоли (enroll --reset).
    // Секрет уходит только этой сессии и только в ответ на этот запрос. Подтверждение
    // кодом сразу открывает сессии режим изменения доступа: новичок тут же вписывает
    // себя в доступ агента, не вводя второй код.
    ["POST", /^\/api\/guard\/enroll$/, (body) => {
      if (isEnrolled(env)) throw new HttpError(409, tr("server.2fa_already_reset"));
      const started = beginEnrollment(env, { ownerUserId: String(body?.ownerUserId ?? "").trim(), account: "owner", now: clock() });
      return { secret: started.secret.replace(/(.{4})/g, "$1 ").trim(), uri: started.uri, qr: qrSvg(started.uri) };
    }],
    ["POST", /^\/api\/guard\/enroll\/confirm$/, (body, _, session) => {
      if (isEnrolled(env)) throw new HttpError(409, tr("server.2fa_already"));
      confirmEnrollment(env, String(body?.code ?? "").replace(/\s+/g, ""), clock());
      session.elevatedUntil = clock() + ELEVATION_MS;
      return state(session);
    }],

    // Новый проект — новая папка для агентов (и существующая годится): расширение, как
    // перенос проекта в другую папку.
    ["POST", /^\/api\/projects$/, (body, _, session) => {
      elevateIfEnrolled(session);
      const config = loadOrEmpty();
      // Новичку достаточно названия: id выводится из него, папка — в agent-projects профиля.
      const id = String(body?.id ?? "").trim() || idFromName(body?.name, { taken: config.projects.map((p) => p.id), fallback: "project" });
      const workDir = String(body?.workDir ?? "").trim() || join(env.USERPROFILE || homedir(), "agent-projects", id);
      saveConfig(addProject(config, { ...body, id, workDir }), path);
      return state(session);
    }],
    ["PATCH", /^\/api\/projects\/([a-z0-9-]+)$/, (body, [id], session) => {
      const config = loadOrEmpty();
      const project = config.projects.find((p) => p.id === id);
      if (project && widensProject(project, body ?? {})) elevateIfEnrolled(session);
      saveConfig(updateProject(config, id, body), path);
      return state(session);
    }],

    ["POST", /^\/api\/agents$/, (input, _, session) => {
      // id можно не задавать: он выводится из названия агента (purpose).
      const body = { ...input, id: String(input?.id ?? "").trim() || idFromName(input?.purpose, { taken: loadOrEmpty().agents.map((a) => a.id), fallback: "agent" }) };
      const allowedUsers = Array.isArray(body.allowedUsers) ? body.allowedUsers : [];
      // Без движка — движок по умолчанию; неизвестный — отказ, а не агент Claude.
      const engine = engineOf(body.engine).id;
      // Новый агент — роль, бот, проект и песочница сразу: при 2FA — по коду, как любое
      // расширение. С допущенными это ещё и «вписать людей в доступ»: без 2FA — нельзя.
      elevateIfEnrolled(session);
      if (allowedUsers.length > 0) requireElevation(session);
      // Уровень «весь компьютер» хранится по id (guard.mjs, readReach): оставшийся от
      // прежнего агента с тем же id достался бы новому без кода.
      if (idProblem(body.id) === "" && readReach(String(body.id), env) === "computer") {
        throw new HttpError(409, tr("server.reach_leftover", { id: String(body.id) }));
      }
      const futureDir = idProblem(body.id) === "" ? leftoverDir({ engine, id: String(body.id), project: idProblem(body.project) === "" ? body.project : "" }, env) : null;
      if (isEnrolled(env) && futureDir && existsSync(join(futureDir, "access.json"))) {
        // Каталог мог остаться от прежнего агента с неодобренным списком:
        // дописать к нему людей и одобрить разом значило бы одобрить и чужих.
        const before = accessStatus(guardKind(engine), String(body.id), { env, dir: futureDir });
        if (["drift", "unapproved", "tampered"].includes(before.state)) {
          throw new HttpError(409, tr("server.unapproved_leftover"));
        }
      }
      createAgent({
        id: body.id, engine, project: body.project, purpose: body.purpose, role: body.role,
        defaultModel: body.defaultModel, prompt: body.prompt, token: body.token, allowedUsers,
        effort: body.effort, sandbox: body.sandbox, networkAccess: body.networkAccess === true,
        approvalPolicy: body.approvalPolicy, allowNoIsolation: body.allowNoIsolation === true,
        // DeepSeek: галочка «данные этого агента уходят в DeepSeek» — на каждого агента.
        cloudConsent: body.cloudConsent === true,
      }, {
        env, path, t: panelTranslator(env),
        // Подписан ровно посчитанный список: перечитанный мог бы уже содержать чужую правку.
        ...(isEnrolled(env) ? {
          changeAccess: (id, transform, dir) => changeAccessApproved(guardKind(engine), id, (access) => {
            const next = transform(access);
            checkAccessForEngine(engine, next);
            return next;
          }, { env, how: "panel", dir }),
        } : {}),
      });
      recordEvent(String(body.id), "created", { engine }, { env });
      return { ...state(session), created: body.id };
    }],
    ["PATCH", /^\/api\/agents\/([a-z0-9-]+)$/, (body, [id], session) => {
      const { agent, stateDir } = findAgent(id);
      if (widensAgent(agent, body ?? {})) elevateIfEnrolled(session);
      const { defaultModel, ...rest } = body ?? {};
      // Каталог агента лежит в папке проекта и переезжает вместе с ним.
      if (rest.project !== undefined && rest.project !== agent.project && projectsRoot(env) && pluginAlive(stateDir, agent.engine)) throw new HttpError(409, tr("server.agent_online"));
      if (Object.keys(rest).length) saveAgentChanges(loadOrEmpty(), id, rest, { env, path });
      if (defaultModel !== undefined) setAgentModel(id, defaultModel, { env, path });
      recordSettings(agent, loadOrEmpty().agents.find((a) => a.id === id));
      return state(session);
    }],
    // Сменить движок: тот же бот, люди, роль и история чата (console-core/engine-switch.mjs).
    // На Claude у агента права пользователя, а не песочница Codex, — при 2FA это по коду.
    ["POST", /^\/api\/agents\/([a-z0-9-]+)\/engine$/, async (body, [id], session) => {
      const { agent } = findAgent(id);
      const engine = String(body?.engine ?? "");
      // Ведущий Claude работает с правами пользователя, без песочницы Codex.
      if (knownEngine(engine)?.harness === "claude" && agent.engine !== engine) elevateIfEnrolled(session);
      // Облачная модель по ключу: данные агента уходят поставщику и тратятся деньги владельца —
      // под кодом, как заведение такого агента.
      if (knownEngine(engine)?.modelSource === "api" && agent.engine !== engine) elevateIfEnrolled(session);
      const result = await changeEngine(id, engine, { model: body?.model || undefined, consent: body?.consent === true, env, path });
      if (agent.engine !== engine) recordEvent(id, "engine", { from: agent.engine, to: engine }, { env });
      if (knownEngine(agent.engine)?.modelSource === "api" && agent.engine !== engine) await deepseekRevoke();
      return { ...state(session), message: changeEngineText(result, panelTranslator(env)) };
    }],
    // «Тестовый вопрос» агенту на модели этой машины или DeepSeek: один неизменный вопрос
    // (probe.prompt) его модели тем же путём, что его ходы, — его шлюз, согласие и предел
    // расходов (control probe, model-server/daemon.mjs). Без переписки, инструментов и
    // Telegram: ответ — только сюда. Только владелец (сессия, CSRF и Origin — как у всех
    // /api); без 2FA: ничего не меняет и никого не допускает. Один вопрос за раз.
    ["POST", /^\/api\/agents\/([a-z0-9-]+)\/probe$/, async (_, [id]) => {
      const { agent } = findAgent(id);
      const caps = engineOf(agent.engine);
      if (caps.modelServer !== true) throw new HttpError(400, tr("probe.error.not_model"));
      if (probeBusy) throw new HttpError(409, tr("models.server.error.probe_busy"));
      probeBusy = true;
      try {
        let reply;
        try { reply = await probeModel(env, { agent: id, engine: caps.id, lang: readLanguage(env) ?? FALLBACK }); }
        catch (error) { throw new HttpError(409, error?.key ? tr(error.key, error.params) : String(error?.message ?? error)); }
        const ms = Number.isFinite(reply?.ms) ? reply.ms : null;
        if (reply?.ok === true) return { ok: true, answer: String(reply.answer ?? ""), ms };
        const kind = String(reply?.kind ?? "failed");
        const error = kind.startsWith("cloud_") ? tr(`codex.cloud.error.${kind.slice(6)}`) : tr(`probe.error.${kind}`);
        return { ok: false, kind, error, ms };
      } finally { probeBusy = false; }
    }],
    // Убрать из реестра. Каталог состояния (токен, доступ, история) и роль
    // остаются на диске: удалить их — решение человека, а не кнопки. Живого
    // агента убрать нельзя: консольная панель потеряла бы его и не остановила.
    // Уровень «весь компьютер» уходит вместе с агентом: он одобрен этому агенту, а не id.
    ["DELETE", /^\/api\/agents\/([a-z0-9-]+)$/, async (_, [id], session) => {
      const { agent, stateDir } = findAgent(id);
      if (pluginAlive(stateDir, agent.engine)) throw new HttpError(409, tr("server.agent_online"));
      // Согласие DeepSeek снимается до удаления из реестра: не снялось (настройка занята) — отказ,
      // и агент на месте; наоборот осталось бы согласие на id, который получит новый агент.
      if (forgetDeepseekAgent(id, { env })) await deepseekRevoke();
      forgetReach(id, env);
      saveConfig(removeAgent(loadOrEmpty(), id), path);
      return state(session);
    }],
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/prompt$/, (_, [id]) => {
      const { config } = findAgent(id);
      return { prompt: readPrompt(config, id, env) };
    }],
    ["PUT", /^\/api\/agents\/([a-z0-9-]+)\/prompt$/, (body, [id], session) => {
      const { config } = findAgent(id);
      requireInstructing(session);
      writePrompt(config, id, body.prompt, env);
      recordEvent(id, "prompt", {}, { env });
      return { saved: true };
    }],
    ["PUT", /^\/api\/agents\/([a-z0-9-]+)\/token$/, (body, [id], session) => {
      // Другой бот — другой хозяин переписки: всё, что агент пишет, читал бы владелец бота.
      elevateIfEnrolled(session);
      const { stateDir, engine } = findAgent(id);
      if (engineOf(engine).tokenStore === "codex-token") writeCodexToken(stateDir, body.token, { env });
      else writeBotToken(stateDir, body.token);
      recordEvent(id, "token", {}, { env });
      return { tokenSet: true };
    }],
    ["POST", /^\/api\/agents\/([a-z0-9-]+)\/access\/users$/, (body, [id], session) =>
      changeAccess(id, session, (a) => withAllowedUser(a, body.userId), "user-added")],
    ["DELETE", /^\/api\/agents\/([a-z0-9-]+)\/access\/users\/(\d+)$/, (_, [id, user], session) =>
      changeAccess(id, session, (a) => withoutAllowedUser(a, user), "user-removed")],
    ["PUT", /^\/api\/agents\/([a-z0-9-]+)\/access\/dm-policy$/, (body, [id], session) => {
      if (body.policy === "disabled") {
        const { stateDir, engine } = findAgent(id);
        disableAccess(guardKind(engine), id, { env });
        recordEvent(id, "access", { change: "disabled" }, { env });
        return accessSummary(stateDir, env, id, engine);
      }
      return changeAccess(id, session, (a) => withDmPolicy(a, body.policy), { change: "dm-policy", policy: String(body.policy ?? "") });
    }],
    ["PUT", /^\/api\/agents\/([a-z0-9-]+)\/access\/groups\/(-\d+)$/, (body, [id, chat], session) =>
      changeAccess(id, session, (a) => withGroup(a, chat, {
        requireMention: body.requireMention !== false,
        allowFrom: Array.isArray(body.allowFrom) ? body.allowFrom : undefined,
      }), "group-added")],
    ["DELETE", /^\/api\/agents\/([a-z0-9-]+)\/access\/groups\/(-\d+)$/, (_, [id, chat], session) =>
      changeAccess(id, session, (a) => withoutGroup(a, chat), "group-removed")],
    // Изменение, сделанное в обход панели: одобрить (нужен код) или отменить (сужение — без кода).
    ["POST", /^\/api\/agents\/([a-z0-9-]+)\/access\/approve$/, (body, [id], session) => {
      requireElevation(session);
      const { stateDir, engine } = findAgent(id);
      if (!body.expect) throw new HttpError(400, tr("server.approve_expect_missing"));
      approveAccessVerified(guardKind(engine), id, { env, expect: String(body.expect) });
      recordEvent(id, "access", { change: "approved" }, { env });
      return accessSummary(stateDir, env, id, engine);
    }],
    ["POST", /^\/api\/agents\/([a-z0-9-]+)\/access\/revert$/, (_, [id]) => {
      const { stateDir, engine } = findAgent(id);
      revertAccess(guardKind(engine), id, { env });
      recordEvent(id, "access", { change: "reverted" }, { env });
      return accessSummary(stateDir, env, id, engine);
    }],
    // --- таймеры панели ---
    ["GET", /^\/api\/timers$/, () => ({ timers: timerViewsOf(listTimers({ env, caller: OPERATOR })), daemon: readDaemon(env) })],
    // Запуски на странице «Расписание»: прошедшие сегодня — по истории, предстоящие — по расписанию на сутки вперёд.
    ["GET", /^\/api\/timers\/today$/, () => ({ ...readDayRuns({ env, caller: OPERATOR, now: new Date(), t: panelTranslator(env), horizonMs: 24 * 3600_000 }), daemon: readDaemon(env) })],
    // Пример расписания для окна таймера: ничего не меняет, кода не требует.
    ["POST", /^\/api\/timers\/preview$/, (body) => timerPreview(body, panelTranslator(env))],
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/timers$/, (_, [id]) => {
      findAgent(id);
      return {
        timers: timerViewsOf(listTimers({ env, caller: OPERATOR, agent: id })),
        history: readHistory(id, { env, limit: 15, t: panelTranslator(env) }),
        listener: readListener(id, env),
        daemon: readDaemon(env),
      };
    }],
    // Задание таймера агент выполнит с полными правами: завести, поменять задание или
    // расписание, возобновить, запустить сейчас — указание агенту (requireInstructing).
    // Пауза, имя и удаление никому ничего не дают — без кода.
    ["POST", /^\/api\/agents\/([a-z0-9-]+)\/timers$/, (body, [id], session) => {
      findAgent(id);
      requireInstructing(session);
      const now = new Date();
      const changes = timerChanges(body, now);
      if (!changes.schedule) throw new HttpError(400, tr("server.schedule_needed"));
      const timer = addTimer({ ...changes, agent: id }, { env, caller: OPERATOR, now });
      return { timer: timerViewsOf([timer])[0] };
    }],
    ["PATCH", /^\/api\/timers\/(t-[0-9a-f]{8})$/, (body, [tid], session) => {
      if (timerGivesWork(body)) requireInstructing(session);
      return { timer: timerViewsOf([updateTimer(tid, timerChanges(body, new Date()), { env, caller: OPERATOR })])[0] };
    }],
    ["POST", /^\/api\/timers\/(t-[0-9a-f]{8})\/fire$/, (_, [tid], session) => {
      requireInstructing(session);
      // Закончившийся таймер ядро не запускает (timer.error.ended): сначала продлить.
      return { timer: timerViewsOf([fireNow(tid, { env, caller: OPERATOR })])[0] };
    }],
    ["DELETE", /^\/api\/timers\/(t-[0-9a-f]{8})$/, (_, [tid]) => ({ deleted: deleteTimer(tid, { env, caller: OPERATOR }).id })],

    ["POST", /^\/api\/prompt-template$/, (body) => ({ prompt: promptTemplate(body, panelTranslator(env)) })],
    ["POST", /^\/api\/validate-id$/, (body) => ({ problem: idProblem(body.id, panelTranslator(env)) })],

    // Аккаунты провайдеров (console-core/accounts.mjs): подключено ли и сколько лимита.
    // Claude — расход из снимка строки состояния, Codex — из app-server.
    ["GET", /^\/api\/accounts$/, async () => accountsView(await accounts.status())],
    ["POST", /^\/api\/accounts\/refresh$/, async () => accountsView(await accounts.status({ force: true }))],
    ["POST", /^\/api\/accounts\/claude\/login$/, () => {
      if (claudePrep) throw new HttpError(409, tr("claude.setup.preparing"));
      return accounts.loginClaude();
    }],
    ["POST", /^\/api\/accounts\/codex\/login$/, () => accounts.loginCodex()],

    // Мастер нового агента: токен проверяется у самого Telegram (getMe) — человек сразу
    // видит имя своего бота, а опечатка не всплывает только после «Создать». Токен
    // уходит только в Telegram (console-core/telegram-api.mjs) и в ответе не возвращается.
    ["POST", /^\/api\/telegram\/check-token$/, async (body) => {
      const { permanent, ...view } = await checkBotToken(String(body?.token ?? "").trim());
      return view;
    }],
    // Страница агента: имя бота агента (getMe по сохранённому токену). Токен в ответ не уходит.
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/bot$/, async (_, [id]) => agentBot(id)],
  ];

  // Имя бота помнится 10 минут по отпечатку сохранённого токена: страница агента не спрашивает
  // Telegram на каждом открытии, а замена токена (другой отпечаток) спрашивает сразу. Токен
  // Codex на Windows зашифрован, и отпечаток у него — файла (размер, время, номер), поэтому
  // запомненный ответ не требует расшифровки; расшифровка — только при промахе и без остановки
  // сервера (openCodexTokenAsync). Помнятся ответ Telegram «бот такой-то» и «такого токена нет»
  // (401/404); без связи, 429 и сбой Telegram — нет: следующее открытие спросит снова.
  const botNames = new Map();
  function storedBotToken(agent, stateDir) {
    if (engineOf(agent.engine).tokenStore !== "codex-token") {
      const token = readBotToken(stateDir);
      return token ? { key: createHash("sha256").update(token).digest("hex"), open: async () => token } : null;
    }
    let info;
    try { info = statSync(codexTokenPath(stateDir, { env })); } catch { return null; }
    if (!info.isFile()) return null;
    return { key: `file:${info.size}:${info.mtimeMs}:${info.ino}`, open: () => openToken(stateDir, { env }) };
  }
  // Несколько открытий страницы, пока ответа ещё нет, ждут один и тот же запрос (одна расшифровка).
  const botAsking = new Map();
  async function agentBot(id) {
    const { agent, stateDir } = findAgent(id);
    const stored = storedBotToken(agent, stateDir);
    if (!stored) return { ok: false, missing: true };
    const known = botNames.get(id);
    if (known?.key === stored.key && clock() - known.at < 10 * 60_000) return known.view;
    const asking = botAsking.get(id);
    if (asking?.key === stored.key) return asking.promise;
    const promise = askBot(id, stored).finally(() => { if (botAsking.get(id)?.promise === promise) botAsking.delete(id); });
    botAsking.set(id, { key: stored.key, promise });
    return promise;
  }
  async function askBot(id, stored) {
    const token = await stored.open();
    if (!token) return { ok: false, missing: true };
    const check = await checkBotToken(token);
    const view = check.ok ? { ok: true, username: check.username, name: check.name, unchecked: check.unchecked === true } : { ok: false, error: check.error };
    if ((check.ok && !check.unchecked) || check.permanent) botNames.set(id, { key: stored.key, at: clock(), view });
    else botNames.delete(id);
    return view;
  }

  function accountsView(status) {
    const usage = readUsage(env);
    return {
      claude: { ...status.claude, usage: usage ? { five_hour: usage.five_hour, seven_day: usage.seven_day, stale: usage.stale, age_minutes: usage.age_minutes } : null },
      codex: status.codex,
    };
  }

  /** permanent — ответ не изменится сам (неверный формат, 401/404): его можно помнить; наружу не уходит. */
  async function checkBotToken(token) {
    if (!BOT_TOKEN_RE.test(token)) return { ok: false, error: tr("server.token_shape"), permanent: true };
    try {
      const res = await createTelegramApi(token, { fetchImpl }).request("getMe", undefined, { timeoutMs: 10_000 });
      const data = await res.json().catch(() => null);
      if (data?.ok && data.result?.is_bot) return { ok: true, username: String(data.result.username ?? ""), name: String(data.result.first_name ?? "") };
      if (res.status === 401 || res.status === 404) return { ok: false, error: tr("server.token_unknown"), permanent: true };
      return { ok: false, error: tr("server.token_unconfirmed") };
    } catch {
      // Нет сети — не повод не дать завести агента: формат верный, проверит запуск.
      return { ok: true, username: "", name: "", unchecked: true };
    }
  }

  /** Агент, у которого бывают чаты «сессии на чат» (engines.json, perChat); у движка без них — 404, а не пустой список. */
  function claudeChatAgent(id) {
    const found = findAgent(id);
    if (!engineOf(found.engine).perChat) throw new HttpError(404, tr("server.no_chat"));
    return found;
  }
  function ownerUserIdOf() {
    return isEnrolled(env) ? String(readTotpConfig(env)?.ownerUserId ?? "") : "";
  }

  /** Правка реестра в историю: модель — отдельной строкой, прочее — названиями полей, без значений. */
  function recordSettings(before, after) {
    if (!before || !after) return;
    if ((before.defaultModel ?? "") !== (after.defaultModel ?? "")) recordEvent(after.id, "model", { from: before.defaultModel ?? "", to: after.defaultModel ?? "" }, { env });
    const fields = SETTING_FIELDS.filter((f) => JSON.stringify(before[f] ?? null) !== JSON.stringify(after[f] ?? null));
    if (fields.length) recordEvent(after.id, "settings", { fields, ...(fields.includes("enabled") ? { enabled: after.enabled !== false } : {}) }, { env });
  }

  function findAgent(id) {
    const config = loadOrEmpty();
    const agent = config.agents.find((a) => a.id === id);
    if (!agent) throw new HttpError(404, tr("server.no_agent", { id }));
    return { config, agent, stateDir: stateDirOf(agent, env), engine: agent.engine };
  }

  // --- вспомогательное ------------------------------------------------------
  function send(res, status, payload, headers = {}) {
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    res.writeHead(status, {
      "Content-Type": typeof payload === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...headers,
    });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          // Не destroy(): так клиент получал обрыв соединения вместо ответа.
          // Остаток тела не копим, соединение закрывается после ответа.
          if (!tooBig) { tooBig = true; chunks.length = 0; reject(new HttpError(413, tr("server.too_large"))); }
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (tooBig) return;
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new HttpError(400, tr("server.not_json"))); }
      });
      req.on("error", reject);
    });
  }

  function cookie(req, name) {
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === name) return v.join("=");
    }
    return "";
  }

  function sessionOf(req) {
    const id = cookie(req, "ac_session");
    const session = id && sessions.get(id);
    if (!session) return null;
    if (session.expires < Date.now()) { sessions.delete(id); return null; }
    return session;
  }

  // Сессия вкладки. Cookie у браузера одна на все вкладки, а токен страницы у
  // каждой вкладки свой (sessionStorage). Новый вход ярлыком переписывает cookie,
  // и раньше старая вкладка при обновлении падала в «нет токена сессии страницы»
  // (владелец, 23.11.2026). Поэтому входы одного браузера связаны общей группой:
  // токен вкладки принимается, если его сессия жива и из той же группы, что и
  // cookie. Без cookie (чужой сайт, другой браузер) токен по-прежнему не проходит.
  function tabSessionOf(req, cookieSession) {
    const header = req.headers["x-csrf-token"];
    if (!cookieSession || typeof header !== "string" || !header) return null;
    if (safeEqual(header, cookieSession.csrf)) return cookieSession;
    const now = Date.now();
    for (const [id, candidate] of sessions) {
      if (candidate.expires < now) { sessions.delete(id); continue; }
      if (candidate.group === cookieSession.group && safeEqual(header, candidate.csrf)) return candidate;
    }
    return null;
  }

  function origin() { return `http://127.0.0.1:${boundPort}`; }

  function hostAllowed(req) {
    return boundPort !== null && (req.headers.host === `127.0.0.1:${boundPort}` || req.headers.host === `localhost:${boundPort}`);
  }

  const securityHeaders = {
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    "X-Frame-Options": "DENY",
  };

  // Страница «нужен вход» (HTML на языке панели): без сессии, после использованной ссылки, в
  // браузере без токена страницы. Человеку — как открыть Liver заново на его системе; команды
  // консоли — под свёрнутым «Для разработчика». Своя строгая CSP: ни скриптов, ни запросов, стиль —
  // только встроенный с одноразовым nonce. Все тексты — из словаря, и всё равно экранируются.
  const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const SIGNIN_STYLE = "body{margin:0;font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;background:#f6f6f3;color:#141518}"
    + "main{max-width:520px;margin:12vh auto 0;padding:28px 24px;background:#fff;border:1px solid #e2e2dc;border-radius:12px;box-sizing:border-box}"
    + "@media (max-width:600px){main{margin:0;border:0;border-radius:0;min-height:100vh}}"
    + ".mark{font-weight:700;letter-spacing:.32em;font-size:13px}.mark i{color:#d9480f;font-style:normal}"
    + "h1{font-size:22px;margin:18px 0 8px}p{margin:8px 0}.reason{color:#8a2c0d}"
    + "details{margin-top:20px;color:#5c5d63;font-size:13px}summary{cursor:pointer}"
    + "code{display:block;margin-top:6px;padding:8px 10px;background:#f1f1ec;border-radius:6px;font:12.5px ui-monospace,Consolas,monospace;overflow-wrap:anywhere}";
  function sendSignin(res, status, reasonKey = null) {
    const saved = readLanguage(env);
    const lang = availableLanguages().some((l) => l.id === saved) ? saved : FALLBACK;
    const nonce = token(16);
    const where = process.platform === "win32" ? "server.signin.text_win" : process.platform === "darwin" ? "server.signin.text_mac" : "server.signin.text_linux";
    const command = "node web-panel/open.mjs --browser";
    const html = `<!DOCTYPE html><html lang="${escapeHtml(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
      + `<title>${escapeHtml(tr("server.signin.title"))} · Liver</title><style nonce="${nonce}">${SIGNIN_STYLE}</style></head><body><main>`
      + `<div class="mark">LIVER<i>_</i></div><h1>${escapeHtml(tr("server.signin.title"))}</h1>`
      + (reasonKey ? `<p class="reason">${escapeHtml(tr(reasonKey))}</p>` : "")
      + `<p>${escapeHtml(tr(where))}</p><p>${escapeHtml(tr("server.signin.tray"))}</p>`
      + `<details><summary>${escapeHtml(tr("server.signin.developers"))}</summary><p>${escapeHtml(tr("server.signin.browser"))}</p><code>${escapeHtml(command)}</code></details>`
      + "</main></body></html>";
    res.writeHead(status, {
      "Content-Type": TYPES[".html"], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
    res.end(html);
  }

  async function handle(req, res) {
    try {
      if (!hostAllowed(req)) return send(res, 421, "bad Host");
      const url = new URL(req.url, origin());

      // Выдача одноразового кода — только по секрету из профиля пользователя.
      if (url.pathname === "/api/launch-code" && req.method === "POST") {
        const auth = parseLaunchAuthorization(req.headers.authorization);
        const now = Date.now();
        for (const [nonce, expires] of usedNonces) if (expires < now) usedNonces.delete(nonce);
        if (!auth || Math.abs(now - auth.ts) > CLOCK_SKEW_MS || usedNonces.has(auth.nonce) ||
            !signatureMatches(sign(secret, "launch-code", auth.ts, auth.nonce), auth.sig)) {
          return send(res, 401, { error: "forbidden" });
        }
        usedNonces.set(auth.nonce, now + 2 * CLOCK_SKEW_MS);   // повтор перехваченного заголовка не пройдёт
        const code = issueLoginCode();
        const link = `${origin()}/login?code=${code}`;
        return send(res, 200, { url: link, proof: sign(secret, "launch-url", auth.nonce, link) });
      }
      if (url.pathname === "/api/health") {
        // Сервер доказывает, что знает секрет, не раскрывая его: подпись над
        // nonce клиента. Подделать её процесс, занявший порт, не может.
        const nonce = url.searchParams.get("nonce") ?? "";
        if (!isNonce(nonce)) return send(res, 400, { error: "nonce required" });
        // boot — метка этого запуска сервера: по ней страница видит, что перезапуск прошёл.
        return send(res, 200, { ok: true, proof: sign(secret, "health", nonce), boot: BOOT_ID });
      }
      if (url.pathname === "/login" && req.method === "GET") {
        const code = url.searchParams.get("code") ?? "";
        const valid = () => codes.get(code) >= clock();
        // Ссылка видна в аргументах браузера, и чужой пользователь компьютера мог открыть её
        // первым. Его попытка код не сжигает: владелец войдёт по этой же ссылке.
        if (valid() && !(await samePeer({ clientPort: req.socket.remotePort, serverPort: boundPort }))) {
          return sendSignin(res, 403, "server.login_other_user");
        }
        // Пока шла проверка, код мог использовать другой запрос.
        const usable = valid();
        codes.delete(code);
        if (!usable) return sendSignin(res, 403, "server.login_link_used");
        const id = token(32);
        const csrf = token(24);
        const group = sessionOf(req)?.group ?? token(16);   // тот же браузер — та же группа
        // Сессии ушедших вкладок убираются здесь: каждый вход добавляет новую.
        dropExpired(sessions, Date.now(), (session) => session.expires);
        sessions.set(id, { csrf, group, expires: Date.now() + SESSION_TTL_MS });
        res.writeHead(303, {
          Location: `/#k=${csrf}`,
          "Set-Cookie": `ac_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`,
          "Cache-Control": "no-store",
        });
        return res.end();
      }

      // Страница входа сама по себе: на неё уходит вкладка браузера без токена страницы (app.js, app-api.js).
      if (url.pathname === "/signin" && req.method === "GET") return sendSignin(res, 200);

      const cookieSession = sessionOf(req);
      if (url.pathname.startsWith("/api/")) {
        if (!cookieSession) return send(res, 401, { error: tr("server.login_again") });
        const session = tabSessionOf(req, cookieSession);
        if (!session) return send(res, 403, { error: tr("server.tab_without_login") });
        if (req.method !== "GET" && req.headers.origin !== origin()) return send(res, 403, { error: "foreign Origin" });
        // Поток консоли — не JSON-ответ, а строки JSON, пока окно смотрит.
        const streamMatch = req.method === "GET" && /^\/api\/terminals\/([a-z0-9-]+)\/stream$/.exec(url.pathname);
        if (streamMatch) {
          let opened;
          try { opened = await terminals.stream(streamMatch[1], res); } catch (error) {
            if (error?.code === "EBUSYTERM") return send(res, 429, { error: tr("server.terminal_busy") });
            // Держатель консолей не ответил — 502; ошибка кода — та же строка человеку, но в журнал.
            if (handlerFailure(error) === "bug") failed(`GET ${url.pathname}`, String(error?.stack ?? error));
            return send(res, 502, { error: tr("server.terminal_unreachable") });
          }
          if (!opened) return send(res, 404, { error: tr("server.terminal_gone") });
          return;
        }
        for (const [method, pattern, handler] of routes) {
          if (method !== req.method) continue;
          const match = pattern.exec(url.pathname);
          if (!match) continue;
          let params;
          try { params = match.slice(1).map(decodeURIComponent); } catch { return send(res, 404, { error: tr("server.no_method") }); }
          const body = method === "GET" || method === "DELETE" ? {} : await readBody(req);
          try {
            return send(res, 200, await handler(body, params, session, url));
          } catch (error) {
            if (error instanceof HttpError) throw error;
            const t = panelTranslator(env);
            // Отказ ядра (TextError с ключом словаря или Error с причиной) — ответ на ввод: 400.
            const kind = handlerFailure(error);
            if (kind === "refusal") return send(res, 400, { error: messageOf(error, t) });
            // Ошибка кода или системы (диск, процесс) — не ввод человека: 500 и строка в журнале
            // со стеком (секреты замаскированы); человеку ошибка кода — общими словами, системы — с причиной.
            failed(`${req.method} ${url.pathname}`, String(error?.stack ?? error));
            return send(res, 500, { error: kind === "bug" ? t("server.internal") : messageOf(error, t) });
          }
        }
        return send(res, 404, { error: tr("server.no_method") });
      }

      // Статика интерфейса. Без сессии — только страница-заглушка о входе.
      if (req.method !== "GET") return send(res, 405, "method not allowed");
      if (!cookieSession) return sendSignin(res, 401);
      const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const body = ASSET_RE.test(name) ? assets.get(name) : undefined;
      if (!body) return send(res, 404, "not found", securityHeaders);
      if (name === "index.html") {
        // Терминал (xterm.js) рисует экран своими элементами <style>, а style-src 'self' их
        // запрещает. Не 'unsafe-inline', а одноразовый nonce на страницу: стили с ним ставит
        // только код страницы (terminals.js), внедрённая разметка его не знает. Скрипты — как были.
        const nonce = token(16);
        // Заголовок окна — с версией этого сервера, как у других программ: «Liver 1.3001».
        // VERSION читается на каждую страницу: после обновления новый сервер отдаёт новую.
        const page = body.toString("utf8").replace('<meta name="style-nonce" content="">', `<meta name="style-nonce" content="${nonce}">`)
          .replace("<title>Liver</title>", `<title>Liver ${formatVersion(currentVersion())}</title>`);
        const csp = securityHeaders["Content-Security-Policy"].replace("style-src 'self'", `style-src 'self' 'nonce-${nonce}'`);
        res.writeHead(200, { "Content-Type": TYPES[".html"], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...securityHeaders, "Content-Security-Policy": csp });
        return res.end(page);
      }
      res.writeHead(200, { "Content-Type": TYPES[extname(name)], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...securityHeaders });
      return res.end(body);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) failed(`${req.method} ${String(req.url ?? "").split("?")[0]}`, String(error?.stack ?? error));
      return send(res, status, { error: status === 500 ? tr("server.internal") : messageOf(error, panelTranslator(env)), ...(error?.extra ?? {}) }, status === 413 ? { Connection: "close" } : {});
    }
  }

  return {
    handle,
    startAutoUpdate: () => autoUpdater.start(),
    startVoiceAuto,
    startClaudePrepare,
    startFfmpegEnsure,
    setPort(port) { boundPort = port; },
  };
}

/** Запуск: node web-panel/server.mjs (обычно его поднимает open.mjs). */
export async function startServer({ env = process.env, port = 0, secret, ...options } = {}) {
  const panel = createPanel({ env, secret, port, ...options });
  const server = createServer((req, res) => { panel.handle(req, res); });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  panel.setPort(server.address().port);
  return { server, panel, port: server.address().port };
}

if (isMain(import.meta.url)) {
  const { readPanelSettings } = await import("./settings.mjs");
  const settings = readPanelSettings(process.env, { create: true });
  const { port, panel } = await startServer({ env: process.env, port: settings.port, secret: settings.secret });
  console.log(`web panel: http://127.0.0.1:${port}`);
  panel.startAutoUpdate();
  // Доставка недостающего (голос, Claude Code, ffmpeg) — у настоящей панели. Под проверками
  // (node --test, AGENT_CONSOLE_TEST) сервер не качает сотни мегабайт и не ставит Claude в чужой профиль.
  if (!process.env.NODE_TEST_CONTEXT && process.env.AGENT_CONSOLE_TEST !== "1") {
    panel.startVoiceAuto();
    panel.startClaudePrepare();
    panel.startFfmpegEnsure();
  }
  // Планировщик таймеров живёт отдельным процессом и переживает и эту панель, и
  // консольную; здесь лишь поднимаем его, если он не запущен.
  try { ensureDaemon(process.env); } catch (error) { console.error(`timers: scheduler not started: ${error.message}`); }
  // Библиотеки консолей агентов (Windows): версии, что на диске, — в фоне, сервер не ждёт.
  // Нет их — супервизор откроет агента вкладкой Windows Terminal, как раньше.
  import("../console-host/runtime.mjs").then(({ ensureRuntime }) => ensureRuntime({ env: process.env }))
    .catch((error) => console.error(`consoles: libraries not installed: ${error.message}`));
}
