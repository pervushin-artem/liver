// Снимки веб-панели: состояние панели (реестр, агенты, таймеры, модели — GET /api/state),
// статус флота от супервизора (GET /api/status), словарь страницы и язык, действия пульта.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  AGENT_STATES, PANEL_ACTIONS, enqueueCommand, readCommandResult, readFleetStatus, summarizeStates, validateCommand, waitForCommandResult,
  CLAUDE_MODELS, CODEX_APPROVAL_POLICIES, CODEX_EFFORTS, CODEX_SANDBOXES, ENGINES, ISOLATION_MODES, codexModels, formatUsage, hasBotToken,
  hasCodexToken, readUsage, stateDirOrProblem,
} from "../console-core/index.mjs";
import { HANDOVER_MESSAGES, agentAlive } from "../console-core/engine-switch.mjs";
import { CLAUDE_LEGACY_MODELS, isClaudeModel } from "../console-core/claude-models.mjs";
import { defaultModelFor } from "../console-core/config.mjs";
import { installedModelChoices } from "../console-core/engine-models.mjs";
import { engineOf, engineTableForPage, isEngine, knownEngine } from "../console-core/engines.mjs";
import { formatVersion } from "../console-core/update.mjs";
import { modelServerStatus, readConfig as readModelServerConfig } from "../console-core/model-server/index.mjs";
import { readCatalog } from "../console-core/model-install.mjs";
import { deepseekSettings, readDeepseekCatalog } from "../console-core/deepseek.mjs";
import { FALLBACK, availableLanguages, loadMessages, panelTranslator, readLanguage, writeLanguage } from "../console-core/i18n.mjs";
import { limitText } from "../console-core/usage-limit.mjs";
import { approvalStore } from "../console-core/guard.mjs";
import { recordEvent } from "../console-core/agent-history.mjs";
import { pauseView, readPause } from "../console-core/agent-pause.mjs";
import { readShadow } from "../console-core/shadow-report.mjs";
import { readDaemon, timerEnded } from "../console-core/timers.mjs";
import { moveHold, startTimeInBackground } from "../console-core/panel-stop-mark.mjs";
import { leaseStale, readLeaseFile } from "../console-core/computer-lease.mjs";
import { RUNNING_VERSION } from "./build-stamp.mjs";
import { HttpError } from "./server-errors.mjs";
import { accessSummary } from "./server-guard.mjs";
import { timerViews } from "./server-timers.mjs";

/** Кто сейчас за компьютером (аренда console-core/computer-lease.mjs) — для карточки агента. */
export function computerForPage(env) {
  try {
    const { holder } = readLeaseFile(env);
    return holder && !leaseStale(env, holder) ? { agentId: holder.agentId, since: holder.since, task: String(holder.task ?? "") } : null;
  } catch { return null; }
}

/** Сервер моделей коротко для страницы (мастер, карточка агента): включён ли, на какой
 *  модели (одна на машину), что с ним сейчас и на какой системе панель — на Windows мастер
 *  предлагает агента на модели этой машины только с предупреждением (docs/БЕЗОПАСНОСТЬ.md). */
function localModelsForPage(env, { platform = process.platform, catalog = readCatalog, serverStatus = modelServerStatus } = {}) {
  let config = null;
  try { config = readModelServerConfig(env); } catch { config = null; }
  const enabled = config?.enabled === true;
  let server = null;
  try {
    const s = serverStatus(env);
    server = { running: s.running, state: s.status?.state ?? null, memoryMb: s.status?.memory?.rssMb ?? null, configError: s.configError };
  } catch { server = null; }
  return { enabled, platform, server, models: installedModelChoices(config, catalog) };
}

/** DeepSeek коротко для страницы (мастер): включён ли и на какой модели. Ключа здесь нет. */
function deepseekForPage(env) {
  try {
    const s = deepseekSettings(env);
    const model = readDeepseekCatalog().models.find((m) => m.id === s.model);
    return { enabled: s.enabled, model: s.model, label: model?.label ?? s.model, models: readDeepseekCatalog().models.map(({ id, label }) => ({ id, label })) };
  } catch { return { enabled: false, model: null, label: null, models: [] }; }
}

// Жив ли агент — одна проверка на панель и смену движка (console-core/engine-switch.mjs).
const pluginAlive = agentAlive;

function currentModel(stateDir, fallback) {
  const file = join(stateDir, "model.txt");
  if (!existsSync(file)) return fallback;
  const value = readFileSync(file, "utf8").trim().toLowerCase();
  return isClaudeModel(value) ? value : fallback;
}

/** Что мост Codex сообщил о себе в state.json: разлогин (loginRestart — сменили аккаунт, нужен перезапуск, а не вход) и итог проверки изоляции
 *  при последнем старте (codex-bridge/bridge.mjs, checkIsolationOrStop). */
export function codexBridgeState(stateDir, t) {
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
      loginRestart: raw?.authFailure?.restart === true,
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
    return { authFailure: false, loginRestart: false, isolation: null };
  }
}

/** Подпись причины, по которой статуса нет: каждая значит своё (server.supervisor.<причина>). */
const SUPERVISOR_REASONS = ["not-started", "starting", "process-gone", "stale", "unreadable", "moving"];

/**
 * guardInfo — 2FA этой сессии (server-guard.mjs), timersOrError — таймеры (server-timers.mjs);
 * остальное — подмены createPanel (web-panel/server.mjs).
 */
export function createStateViews({ env, tr, platform, path, loadOrEmpty }, {
  guardInfo, timersOrError, localModels, deepseekRoutes, codeChanged, stopMarkDir, startSupervisor, resultWaitMs,
}) {
  // Общее для всех агентов — реестр, одобрения, язык, таймеры — читается один раз на ответ:
  // число чтений диска на агента не зависит от того, сколько агентов рядом.
  function state(session) {
    const config = loadOrEmpty();
    const t = panelTranslator(env);
    const approvals = approvalStore(env);
    const { timers: allTimers, error: timersError } = timersOrError();
    const timersOf = new Map();
    for (const timer of allTimers) {
      if (!timersOf.has(timer.agent)) timersOf.set(timer.agent, []);
      timersOf.get(timer.agent).push(timer);
    }
    // Агент незнакомого движка (реестр более новой версии) не показывается: этой версии нечем
    // им управлять, а его каталог и доступ она не знает. Его действия отвергает findAgent.
    const agents = config.agents.filter((agent) => isEngine(agent.engine)).map((agent) => {
      const { stateDir, problem } = stateDirOrProblem(agent, env);
      const caps = engineOf(agent.engine);
      const codex = caps.harness === "codex";
      const own = timersOf.get(agent.id) ?? [];
      const active = own.filter((timer) => timer.enabled && !timerEnded(timer)).sort((a, b) => String(a.nextFireAt).localeCompare(String(b.nextFireAt)));
      const timers = { total: own.length, active: active.length, next: active[0]?.nextFireAt ?? null,
        failed: own.filter((timer) => timer.lastResult?.status === "failed").length };
      // Каталог не определить (негодный проект в реестре): строка этого агента — с причиной
      // (problem, «Требуют внимания»), файлов его не читаем; остальные агенты — как обычно.
      if (problem) {
        const text = t(problem.key, problem.params);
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
        access: accessSummary(stateDir, env, agent.id, agent.engine, { t, store: approvals }),
        // Режим чатов и адресат в группе — у движка с группами (у моста Codex режим всегда общий).
        ...(caps.groups || caps.perChat ? { chatRouting: agent.chatRouting } : {}),
        // Ступень рассуждения — у движка со своей шкалой (engines.json, efforts); "" — умолчание движка.
        ...(caps.registryFields.includes("effort") ? { effort: agent.effort ?? "" } : {}),
        ...(codex ? {
          sandbox: agent.sandbox, networkAccess: agent.networkAccess,
          approvalPolicy: agent.approvalPolicy, allowNoIsolation: agent.allowNoIsolation,
          bridge: codexBridgeState(stateDir, t),
        } : { browser: agent.browser === true }),
        timers,
      };
    });
    const usage = readUsage(env);
    return {
      panelTitle: config.panelTitle,
      // Версия словами человека («1.3052»), с которой запущен сервер, — для заголовка окна (app-state.js).
      version: formatVersion(RUNNING_VERSION),
      configPath: path,
      configExists: existsSync(path),
      // Модели Claude (console-core/claude-models.json): models — для выбора, legacyModels — прошлые,
      // только для подписи и для поля агента, который на такой уже работает.
      models: CLAUDE_MODELS,
      legacyModels: CLAUDE_LEGACY_MODELS,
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
      usage: usage ? { ...usage, text: formatUsage(usage, t) } : null,
      guard: guardInfo(session),
      // Таймеры коротко — для колонки «Таймеры» обзора: ближайший срок, пауза, сбой, закончился.
      timers: timerViews(allTimers, { env, t, config }).map((timer) => ({
        id: timer.id, agent: timer.agent, agentName: timer.agentName, title: timer.title, enabled: timer.enabled, nextFireAt: timer.nextFireAt,
        scheduleText: timer.scheduleText, state: timer.state, status: timer.lastResult?.status ?? null,
      })),
      timersDaemon: readDaemon(env),
      timersError,
      outdated: codeChanged(),
    };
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
    const lang = readLanguage(env) ?? FALLBACK;
    // Подписи состояний и действий — на языке панели: супервизор пишет их по-русски
    // (так их видит и консольная панель), а перевод — по коду состояния.
    const label = (code, fallback) => (t.has(`state.${code}.label`) ? t(`state.${code}.label`) : fallback);
    return {
      now: new Date().toISOString(),
      supervisor: { running: status.running, reason: status.reason, starting: status.reason === "starting", moving: status.reason === "moving",
        message: status.running || !SUPERVISOR_REASONS.includes(status.reason) ? "" : t(`server.supervisor.${status.reason}`),
        mode: status.supervisor?.mode ?? null, startedAt: status.supervisor?.startedAt ?? null, writtenAt: status.writtenAt },
      sleepEnabled: status.sleepEnabled,
      // Пауза агентов — из её файла (runtime/pause.json), а не из снимка: видна и без службы.
      pause: pauseView(readPause(env)),
      notice: status.notice,
      states: AGENT_STATES.map((s) => ({
        ...s, label: label(s.code, s.label), hint: t.has(`state.${s.code}.hint`) ? t(`state.${s.code}.hint`) : s.hint,
        fix: s.fix ? { ...s.fix, ...(s.fix.label ? { label: t(`state.${s.code}.fix`) } : {}) } : s.fix,
      })),
      actions: PANEL_ACTIONS.map((a) => ({ ...a, label: t.has(`action.${a.id}.label`) ? t(`action.${a.id}.label`) : a.label })),
      agents: (status.agents ?? []).map((a) => ({ ...a, label: label(a.state, a.label),
        // Лимит подписки: срок, чей и строка для «Требуют внимания» на языке панели.
        limit: a.limit ? { ...a.limit, message: limitText(t, a.limit, { lang }) } : null,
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

  const routes = [
    ["GET", /^\/api\/i18n$/, () => i18nView(null)],
    ["GET", /^\/api\/i18n\/([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)$/, (_, [lang]) => i18nView(lang)],
    ["PUT", /^\/api\/language$/, (body) => ({ language: writeLanguage(env, String(body?.language ?? "")) })],
    ["GET", /^\/api\/state$/, (_, __, session) => state(session)],
    ["GET", /^\/api\/diagnostics$/, () => ({ shadow: readShadow(env) })],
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
  ];

  // Часть «status» живого состояния (server-live.mjs). Время ответа и пульс службы меняются каждые
  // несколько секунд, а memoryMb — число консольной панели: страница их не показывает.
  const live = { everyMs: 4000, read: fleet, same: (view) => ({ ...view, now: null, supervisor: { ...view.supervisor, writtenAt: null },
    agents: view.agents.map((agent) => ({ ...agent, memoryMb: null })) }) };
  return { state, fleet, live, routes };
}
