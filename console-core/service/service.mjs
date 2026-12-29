// Служба агентов для Linux и macOS (docs/ПЕРЕНОС.md): поднимает агентов без окон,
// перезапускает упавших, публикует снимок и исполняет команды веб-панели. Формат обмена —
// тот же, что у супервизора Windows (runtime/status.json, commands, results).
//   node console-core/service/service.mjs
//
// - Кого держать запущенным — решение владельца, оно на диске: агенты реестра — в
//   <каталог консоли>/service.json, секретарь — пока нет operator-stop.json в его
//   каталоге (как на Windows). Перезапуск службы и машины его не меняет.
// - Агенты — отдельные процессы и переживают перезапуск службы. Процесс узнаётся по
//   номеру, команде И отметке старта: номер система выдаёт заново, и сигнал ушёл бы чужому.
//   Жив, но не опознан (ps не ответил) — неизвестно: ни второй копии, ни сигнала.
// - Таймер с offline=start поднимает агента Claude, которого не держат запущенным. Упавшего
//   поднимают только правила перезапуска: иначе таймер обходил бы «падает раз за разом».
// - Сон (sleep.mjs): простаивающего агента служба мягко останавливает, а поднимает на
//   сообщение, к сроку задания и по команде. Кто спит, хранится на диске: сон переживает
//   перезапуск службы. Остановленный кнопкой агент Claude или Codex тоже спит (как на
//   Windows): проснётся на новое сообщение. При выключенном сне спящий — «закрыт».
// - Будильник при сбое API будит агента общего режима в его лаунчере; служба показывает
//   «СБОЙ API 2/3» и сообщает владельцу о каждой попытке.
// - Долговечное расписание (durable-schedule.mjs): задания, которые агент Claude поставил
//   себе сам (CronCreate, ScheduleWakeup), служба раз в минуту снимает с транскрипта в
//   panel-schedule.json и к сроку поднимает спящего или набирает задание в консоль
//   простаивающего — как супервизор Windows, тем же файлом.

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync } from "node:fs";
import { basename, join } from "node:path";

import { acquirePosixLease, defaultRunDir } from "../platform/posix-lease.mjs";
import { createStateRecorder, lastStateEntry } from "../agent-history.mjs";
import { nextSince } from "../state-since.mjs";
import { AGENT_STATES, PANEL_ACTIONS, commandsDir, resultsDir, runtimeDir, statusPath, validateCommand } from "../agent-status.mjs";
import { readJsonOptional, stripBom, writeFileAtomic } from "../fsutil.mjs";
import { TextError, messageOf, panelTranslator, translator } from "../i18n.mjs";
import { refuseOnWindows, runLauncher, waitForStop } from "../launcher.mjs";
import { createRetryGate } from "../console-retry.mjs";
import { CONSOLE_READY_MS, createDurableSchedule, sharedTranscriptPath } from "../durable-schedule.mjs";
import { consoleHome } from "../paths.mjs";
import { moveHold } from "../panel-stop-mark.mjs";
import { createProblemLog } from "../problem-log.mjs";
import { hasBackgroundWork, processIdentity, processMemoryMb } from "../platform/processes.mjs";
import { securePrivateRoots } from "../private-dirs.mjs";
import { setAgentModel } from "../provision.mjs";
import { claudeProjectsRoot } from "../session-state.mjs";
import { apiBaseFromEnv } from "../telegram-api.mjs";
import {
  claimConsole, clearStartRequest, failPending, listStartRequests, loadTimers, markConsoleTyped, markDelivered, readInbox, releaseConsole, staleEvents,
  writePanelState,
} from "../timers.mjs";
import { createConsoles, sessionName } from "../platform/consoles.mjs";
import { nodeChildEnv } from "../platform/programs.mjs";
import { ensureDaemon } from "../timers-cli.mjs";
import { ensureModelServer } from "../model-server/index.mjs";
import { ENGINES, chatsDirOf, knownEngine, routerDirOf } from "../engines.mjs";
import { accessBlocked, activityOf, botToken, claimedPid, harnessOf, hasToken, isolationBlocked, isolationSelfCheckFailed, listFleet, pathEngineOf, pendingWork, registryProblem } from "./fleet.mjs";
import { IDLE_MS, createSleepWatch, pendingUpdates } from "./sleep.mjs";
import { MAX_RESTARTS, decideRestart, newRestartState, noteRestartAttempt } from "./restart-policy.mjs";
import { OUTDATED_IDLE_MINUTES, codeChangedAt, isOutdated } from "../agent-code.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке

const TICK_MS = 1000;
const PUBLISH_MS = 5000;
const STOP_MS = 30_000;
// Ответ лаунчера общего режима «сон отложен: агент занят» (launch-claude-shared.mjs).
const DEFERRED_FILE = "stop.deferred";
// Подъёмов за один проход присмотра (проход — раз в секунду). После загрузки машины
// хотят подняться все агенты сразу: двадцать claude и мостов в одну секунду забивают
// память и сеть (супервизор Windows тоже поднимает их порциями).
// Сколько агентов поднимать после запуска службы, если сон выключен (как у Windows).
export const STARTUP_LIMIT = 12;
const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);
// Сколько держится строка уведомлений.
export const NOTICE_MS = 30 * 60_000;
export const START_BURST = 3;
const COMMAND_MAX_AGE_MS = 120_000;
const RESULT_KEEP_MS = 600_000;
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const CHAT_ACTIONS = { "chat-stop": "stop", "chat-restart": "restart", "chat-reset-context": "reset-context", "chat-resume-loop": "resume-loop" };

/** Окружение агента: без токенов, сессий Claude и переменных ДРУГОГО агента. Пути консоли остаются. */
export function agentEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => (
    !/^(TELEGRAM_|CODEX_TELEGRAM_|CODEX_AGENT_|CHAT_|AGENT_PROJECT_|AGENT_CONSOLE_(AGENT_ID|PROJECT_ID|EXTRA_INSTRUCTIONS)$|CLAUDECODE$|CLAUDE_PID$|CLAUDE_AGENT_SDK_|CLAUDE_CODE_(CHILD_SESSION|SESSION_ID|ENTRYPOINT)$)/i.test(name)
  )));
}

/**
 * Тот ли это процесс. Решает отметка старта; команда — вторая проверка. Полный путь не
 * сверяется: не-ASCII знаки ps при LC_ALL=C может исказить, а имена лаунчеров латинские.
 * У Claude лаунчера два (по чатам и общий): режим переключили на ходу — работающий
 * лаунчер прежнего режима всё равно свой, иначе служба его не видела бы и не остановила.
 */
export function isAgentProcess(info, agent, stamp) {
  if (!info || !stamp || info.stamp !== stamp) return false;
  if (!(agent.scripts ?? [agent.script]).some((script) => info.commandLine.includes(basename(script)))) return false;
  return /[^\x21-\x7e]/.test(agent.arg) || info.commandLine.endsWith(` ${agent.arg}`);
}

/** Настоящие процессы; в проверках подменяются. */
export const realProcesses = {
  identity: processIdentity,
  signal: (pid, signal) => process.kill(pid, signal),
  // EPERM — процесс другого пользователя: номер выдан заново, это не наш.
  exists(pid) { try { process.kill(pid, 0); return true; } catch { return false; } },
  start(agent, env) {
    mkdirSync(agent.stateDir, { recursive: true, mode: 0o700 });
    const open = (name) => {
      const file = join(agent.stateDir, name);
      if (existsSync(file) && statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.old`);
      return openSync(file, "a", 0o600);
    };
    const out = open("bridge.log");
    // Мост Codex сам пишет ошибки в launch.log — второй копии там не нужно.
    const err = harnessOf(agent) === "codex" ? out : open("launch.log");
    try {
      // Своя группа: агент переживает службу, а принудительная остановка снимает и его программы.
      const child = spawn(process.execPath, [agent.script, agent.arg], { windowsHide: true, detached: true, stdio: ["ignore", out, err], env: nodeChildEnv(agentEnv(env)) });
      child.unref();
      return new Promise((done, fail) => {
        child.once("spawn", () => done(child.pid));
        child.once("error", fail);
      });
    } finally {
      for (const fd of new Set([out, err])) closeSync(fd);
    }
  },
};

/**
 * Сервер моделей (console-core/model-server): тот же присмотр «жив ли», что у планировщика
 * таймеров. Без включённых локальных моделей ensureModelServer ничего не запускает.
 */
export const realModels = {
  ensure: (env) => ensureModelServer(agentEnv(env)),
};
const MODELS_ENSURE_MS = 30_000;

/** Таймеры панели; в проверках планировщик подменяется. */
export const realTimers = {
  ensureDaemon: (env) => ensureDaemon(agentEnv(env)),
  requests: (env) => listStartRequests(env),
  // У Claude задание ждёт в очереди таймеров, у Codex — в расписании его моста.
  waiting: (id, env, agent) => (harnessOf(agent) === "codex" ? pendingWork(agent, { env }) : readInbox(id, env).length > 0),
  clear: (agent, env) => clearStartRequest(agent, env),
  fail: (agent, reason, env) => failPending(agent, reason, { env }),
  // Без этого таймер с offline=skip счёл бы спящего закрытым и пропустил срабатывание.
  reportSleeping: (ids, env, now) => writePanelState({ sleeping: ids }, { env, now: new Date(now) }),
  // События, которые слушатель сессии не забрал (сессия поднята до таймеров, хук отказал).
  stale: (env, now) => staleEvents({ env, now: new Date(now) }),
  delivered: (id, eventIds, env) => markDelivered(id, eventIds, { env, via: "console" }),
  // Одно событие — один доставщик (timers.mjs claimConsole): захват до ввода, квитанция после.
  claim: (id, eventIds, env, now) => claimConsole(id, eventIds, { env, now: new Date(now) }).claimed,
  typed: (id, eventIds, env, now) => markConsoleTyped(id, eventIds, { env, now: new Date(now) }),
  release: (id, eventIds, env, now) => releaseConsole(id, eventIds, { env, now: new Date(now) }),
};

export function createService({
  env = process.env, processes = realProcesses, fleet = () => listFleet({ env }), now = Date.now, log = console.error,
  tokenReady = (agent) => hasToken(agent, { env }), blocked = (agent) => accessBlocked(agent, { env }), unisolated = (agent) => isolationBlocked(agent, { env }), selfCheckFailed = (agent) => isolationSelfCheckFailed(agent), claimed = (agent) => claimedPid(agent),
  typeInto = (name, text) => createConsoles().type(name, text), stopMs = STOP_MS, stopLimitMs = stopMs + 15_000, timers = realTimers, models = realModels,
  activity = (agent, pid) => activityOf(agent, pid, { now: now() }), pending = (agent) => pendingWork(agent, { env, now: now() }),
  memory = processMemoryMb, background = hasBackgroundWork, probe = (token) => pendingUpdates(token, { base: apiBaseFromEnv(env) }), token = (agent) => botToken(agent, { env }),
  pause = (ms) => new Promise((done) => setTimeout(done, ms)),
  transcriptOf = (agent) => sharedTranscriptPath(agent.stateDir, claudeProjectsRoot(env)), scheduleTimeZone,
  codeChanged = () => codeChangedAt({ env }), registry = () => registryProblem(env),
} = {}) {
  const startedAt = now();
  // Когда сменился код агентов (console-core/agent-code.mjs): отпечаток — раз в минуту.
  let codeCheck = { at: -Infinity, value: null };
  const changedAt = () => {
    if (now() - codeCheck.at >= 60_000) {
      try { codeCheck = { at: now(), value: codeChanged() }; } catch (error) { codeCheck = { at: now(), value: null }; log(`отпечаток кода агентов: ${error.message}`); }
    }
    return codeCheck.value;
  };
  const wantedFile = join(consoleHome(env), "service.json");
  const processDir = join(runtimeDir(env), "processes");
  const restarts = new Map(); // key -> состояние перезапусков
  const busy = new Map(); // key -> очередь команд этого агента
  const since = new Map(); // key -> {state, at, approx}; at — мс или null; первый взгляд — console-core/state-since.mjs
  // Смены состояния — во вкладку «История» карточки, как у супервизора Windows (agent-history.mjs).
  const history = createStateRecorder({ env, now });
  let quitting = false;
  const watch = createSleepWatch({ now, probe, log });

  // --- что решил владелец -------------------------------------------------------------
  const stopMarker = (agent) => join(agent.stateDir, "operator-stop.json");
  // Не прочитался — исключение: пустой список молча оставил бы всех агентов лежать.
  function readDecisions() {
    const saved = readJsonOptional(wantedFile) ?? {};
    return { wanted: new Set(saved.wanted ?? []), sleeping: new Set(saved.sleeping ?? []), sleepEnabled: saved.sleepEnabled !== false };
  }
  function writeDecisions({ wanted, sleeping, sleepEnabled }) {
    writeFileAtomic(wantedFile, `${JSON.stringify({ version: 1, wanted: [...wanted].sort(), sleeping: [...sleeping].sort(), sleepEnabled }, null, 2)}\n`);
  }
  const wantedKeys = () => readDecisions().wanted;
  function isWanted(agent, keys) {
    return agent.kind === "secretary" ? !existsSync(stopMarker(agent)) : keys.has(agent.key);
  }
  function setWanted(agent, wanted) {
    if (agent.kind === "secretary") {
      if (wanted) rmSync(stopMarker(agent), { force: true });
      else writeFileAtomic(stopMarker(agent), JSON.stringify({ stoppedAt: new Date(now()).toISOString(), by: "operator" }));
      return;
    }
    const decisions = readDecisions();
    if (wanted) decisions.wanted.add(agent.key); else decisions.wanted.delete(agent.key);
    decisions.sleeping.delete(agent.key); // любое решение человека отменяет сон
    writeDecisions(decisions);
    watch.forget(agent.key);
  }
  function setSleeping(agent, sleeping) {
    const decisions = readDecisions();
    if (sleeping) decisions.sleeping.add(agent.key); else decisions.sleeping.delete(agent.key);
    writeDecisions(decisions);
  }

  // --- процессы -----------------------------------------------------------------------
  const processFile = (agent) => join(processDir, `${createHash("sha256").update(agent.key).digest("hex").slice(0, 24)}.json`);
  /** Номер живого процесса агента или 0. Жив, но не опознан — исключение. */
  function pidOf(agent) {
    let saved = null;
    try { saved = readJsonOptional(processFile(agent)); } catch { /* испорчена — процесс неизвестен, сигналов не шлём */ }
    if (Number.isSafeInteger(saved?.pid) && saved.pid > 1) {
      const info = processes.identity(saved.pid);
      // Порядок важен: процесс мог завершиться между опознанием и этой проверкой.
      if (!info && processes.exists(saved.pid)) throw new TextError("registry.service.process_unknown", { pid: saved.pid });
      if (isAgentProcess(info, agent, saved.stamp)) return saved.pid;
    }
    return adopt(agent);
  }
  /**
   * Копия, запущенная мимо службы (вручную из терминала): номер — из файлов самого агента,
   * а свой ли это лаунчер — по командной строке. Свой — служба берёт его под присмотр, как
   * поднятый ею: виден, останавливается, не считается упавшим. Чужой или мёртвый — 0.
   */
  function adopt(agent) {
    const pid = claimed(agent);
    if (!pid || !processes.exists(pid)) return 0;
    const info = processes.identity(pid);
    // Отметку старта сверить не с чем (процесс не наш) — значит, нужна точная командная
    // строка: агент, его скрипт и его аргумент. Без неё номер из устаревшего файла мог бы
    // указать на лаунчер ДРУГОГО агента, и «остановить» снимало бы чужого.
    if (!isAgentProcess(info, agent, info?.stamp) || !info.commandLine.endsWith(` ${agent.arg}`)) return 0;
    writeFileAtomic(processFile(agent), JSON.stringify({ key: agent.key, pid, stamp: info.stamp }));
    log(`${agent.key}: найден запущенный мимо службы, pid ${pid} — беру под присмотр`);
    return pid;
  }
  async function startProcess(agent) {
    const pid = await processes.start(agent, env);
    const info = processes.identity(pid);
    if (!info) {
      if (!processes.exists(pid)) { log(`${agent.key}: завершился сразу после запуска`); return; }
      // Без отметки старта им нельзя управлять — неуправляемых не оставляем.
      processes.signal(-pid, "SIGKILL");
      throw new TextError("registry.service.process_unknown_killed", { pid });
    }
    writeFileAtomic(processFile(agent), JSON.stringify({ key: agent.key, pid, stamp: info.stamp }));
    log(`${agent.key}: запущен, pid ${pid}`);
  }
  async function stopProcess(agent) {
    let pid = pidOf(agent);
    if (!pid) return;
    processes.signal(pid, "SIGTERM");
    for (const deadline = now() + stopMs; now() < deadline;) {
      await pause(200);
      if (!(pid = pidOf(agent))) break;
    }
    if (pid) {
      log(`${agent.key}: не остановился за ${stopMs / 1000} с — снимаю принудительно`);
      // Группой — вместе с детьми; запущенный вручную может не быть главой группы — тогда сам.
      try { processes.signal(-pid, "SIGKILL"); } catch { processes.signal(pid, "SIGKILL"); }
      for (let i = 0; i < 25 && pidOf(agent); i++) await pause(200);
      if (pidOf(agent)) throw new TextError("registry.service.process_not_stopped", { pid });
    }
    rmSync(processFile(agent), { force: true });
    log(`${agent.key}: остановлен`);
  }

  /** Команды и подъёмы одного агента идут строго по очереди, разных — не ждут друг друга. */
  function exclusive(agent, work) {
    const next = (busy.get(agent.key) ?? Promise.resolve()).catch(() => {}).then(work);
    busy.set(agent.key, next);
    const done = () => { if (busy.get(agent.key) === next) busy.delete(agent.key); };
    next.then(done, done);
    return next;
  }

  // --- строка уведомлений -------------------------------------------------------------------
  // Последнее заметное событие (сон, пробуждение, таймер, будильник) — строкой над таблицей,
  // как у супервизора Windows. Тексты — те же ключи ps.notice.*; через NOTICE_MS строка гаснет.
  let notice = null;
  const notify = (key, params) => { notice = { key, params, at: now() }; };
  // Повторяющаяся неполадка — в журнал один раз (как Write-SupervisorProblem у Windows).
  // Журнал — по-русски, как все журналы; ключ словаря — тот же, что у супервизора Windows.
  const logText = translator("ru");
  const problems = createProblemLog(log);
  const wakesSeen = new Map();

  // --- сон --------------------------------------------------------------------------------
  /** Мягко остановить простаивающего. Пока просьба ждала очереди, всё могло измениться. */
  async function putToSleep(agent) {
    const pid = pidOf(agent);
    const decisions = readDecisions();
    if (quitting || !pid || !decisions.sleepEnabled || !decisions.wanted.has(agent.key) || decisions.sleeping.has(agent.key)) return;
    // Идёт работа — это не простой: отсчёт с начала.
    const seen = activity(agent, pid);
    // Общий режим: claude — в консоли tmux, его дерево растёт от consolePid, а не от лаунчера.
    if (seen.state !== "idle" || pending(agent) || background(pid) || (seen.consolePid && background(seen.consolePid))) { watch.resetIdle(agent.key); return; }
    // Отметка — до остановки: иначе служба, упавшая между ними, приняла бы сон за падение.
    setSleeping(agent, true);
    const dir = harnessOf(agent) === "codex" ? join(agent.stateDir, "state") : agent.shared ? join(agent.stateDir, "shared") : routerDirOf(agent.stateDir, pathEngineOf(agent));
    try {
      rmSync(join(dir, DEFERRED_FILE), { force: true }); // ответ на прошлую просьбу
      writeFileAtomic(join(dir, "stop.request"), `drain ${new Date(now()).toISOString()}`);
    } catch (error) {
      setSleeping(agent, false);
      throw error;
    }
    watch.forget(agent.key);
    log(`${agent.key}: засыпает после ${IDLE_MS / 60_000} мин простоя`);
    notify("ps.notice.sleep.asleep", { bot: agent.name, minutes: IDLE_MS / 60_000 });
  }
  /**
   * Лаунчер общего режима застал агента за работой и отказался от сна: просьбу он удалил, а
   * в ответ положил shared/stop.deferred. Роутер чатов и мост Codex сон не откладывают —
   * доводят начатое и выходят.
   */
  function sleepDeferred(agent) {
    if (harnessOf(agent) !== "claude" || !agent.shared) return false;
    const file = join(agent.stateDir, "shared", DEFERRED_FILE);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }
  /** Снять сон. Поднимет агента обычный присмотр, с теми же проверками. */
  function wake(agent, reason) {
    setSleeping(agent, false);
    restarts.delete(agent.key);
    watch.forget(agent.key);
    log(`${agent.key}: просыпается (${reason})`);
  }

  // --- команды --------------------------------------------------------------------------
  const answer = (ok, key, params) => ({ ok, message: panelTranslator(env)(key, params) });
  // Каталог агента не определить (негодный проект в реестре): ответ — причиной, путей нет.
  const brokenAnswer = (agent) => (agent?.problem ? answer(false, agent.problem.key, agent.problem.params) : null);
  async function start(agent) {
    const name = agent.key;
    const broken = brokenAnswer(agent);
    if (broken) return broken;
    if (agent.unsupported) return answer(false, "registry.service.shared_mode", { name });
    if (!agent.enabled) return answer(false, "registry.service.disabled", { name });
    if (!tokenReady(agent)) return answer(false, "registry.service.no_token", { name });
    if (unisolated(agent)) return answer(false, "registry.service.isolation_blocked", { name });
    // Команда человека снимает «падает»: счёт подъёмов начинается заново.
    restarts.set(agent.key, newRestartState());
    setWanted(agent, true);
    if (pidOf(agent)) return answer(false, "registry.service.already_running", { name });
    await startProcess(agent);
    return answer(true, "registry.service.starting", { name });
  }
  /**
   * «Остановить» — одного или всех, как на Windows: гасится живой агент (или упавший, которого
   * поднимают правила перезапуска). Claude и Codex после остановки спят: при включённом сне
   * проснутся на новое сообщение и к сроку таймера, при выключенном — «закрыт», пока их не
   * запустят. Секретаря сообщением не разбудить — ему отметка «остановлен оператором».
   * Спящего, закрытого и уже остановленного команда не трогает.
   */
  async function stop(agent) {
    const name = agent.key;
    const decisions = readDecisions();
    if (!pidOf(agent) && (!isWanted(agent, decisions.wanted) || decisions.sleeping.has(name))) return answer(false, "ps.action.not_running", { name });
    // Сначала решение: служба, упавшая посреди остановки, не поднимет агента снова.
    if (agent.kind === "secretary") setWanted(agent, false);
    else {
      decisions.wanted.add(name);
      decisions.sleeping.add(name);
      writeDecisions(decisions);
      watch.forget(name);
    }
    restarts.delete(name);
    await stopProcess(agent);
    return answer(true, "registry.service.stopped", { name });
  }
  /** Модель — в реестре. Работающий перезапускается: запущенные сессии идут на прежней. */
  async function changeModel(agent, model) {
    if (!knownEngine(agent.kind)?.liveModelSwitch) return answer(false, "registry.service.model_claude_only");
    if (agent.model === model) return answer(true, "registry.service.model_same", { model });
    setAgentModel(agent.name, model, { env });
    // Остановленного и спящего смена модели не запускает.
    if (!pidOf(agent) || !wantedKeys().has(agent.key)) return answer(true, "registry.service.model_set", { name: agent.key, model });
    await stopProcess(agent);
    const started = await start(agent);
    return started.ok ? answer(true, "registry.service.model_restarted", { name: agent.key, model }) : started;
  }
  function chatControl(agent, chat, action) {
    const dir = chatsDirOf(agent.stateDir, pathEngineOf(agent), chat);
    if (!existsSync(dir)) return answer(false, "registry.service.no_chat", { chat });
    mkdirSync(join(dir, "control"), { recursive: true, mode: 0o700 });
    const name = `${String(now()).padStart(19, "0")}-${createHash("sha256").update(`${Math.random()}`).digest("hex").slice(0, 16)}.json`;
    writeFileAtomic(join(dir, "control", name), JSON.stringify({ action, at: new Date(now()).toISOString() }));
    return answer(true, "registry.service.chat_done", { chat });
  }

  async function execute(command) {
    const { action, target, value } = validateCommand(command);
    const listed = fleet();
    // Агент без каталога (problem) в общих командах не участвует: путей у него нет.
    const agents = listed.filter((a) => !a.problem);
    if (action === "refresh") return answer(true, "registry.service.refreshed");
    if (action === "sleep") {
      const decisions = readDecisions();
      decisions.sleepEnabled = value === "on" || (value !== "off" && !decisions.sleepEnabled);
      // Выключен — спящие остаются лежать («закрыт»), как на Windows; включён снова — опять спят.
      writeDecisions(decisions);
      return decisions.sleepEnabled ? answer(true, "registry.service.sleep_on", { minutes: IDLE_MS / 60_000 }) : answer(true, "registry.service.sleep_off");
    }
    // Только живые и те, чей подъём уже в очереди (он доведётся, затем остановка). Спящие
    // остаются спящими: при включённом сне проснутся на новое сообщение.
    //
    // Все разом и с пределом на каждого (stopLimitMs): ответ на команду приходит всегда — кто
    // остановлен, кто нет и почему. Без предела агент, чья очередь занята (подъём посреди
    // команды), держал бы ответ сколько угодно, и переезд ждал бы его впустую (27.12.2026).
    const stopAll = async () => {
      const alive = agents.filter((agent) => {
        if (busy.has(agent.key)) return true;
        try { return pidOf(agent) > 0; } catch { return true; } // не опознан — пусть stop скажет почему
      });
      const tr = panelTranslator(env);
      const results = await Promise.allSettled(alive.map((agent) => {
        let timer;
        const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new TextError("registry.service.stop_timeout", { seconds: Math.max(1, Math.round(stopLimitMs / 1000)) })), stopLimitMs); });
        return Promise.race([exclusive(agent, () => stop(agent)), limit]).finally(() => clearTimeout(timer));
      }));
      const stopped = alive.filter((_, i) => results[i].status === "fulfilled").map((agent) => agent.key);
      const failed = alive.map((agent, i) => (results[i].status === "rejected" ? `${agent.key} (${messageOf(results[i].reason, tr)})` : null)).filter(Boolean);
      return { stopped, failed };
    };
    const partial = ({ stopped, failed }) => answer(false, "registry.service.stop_failed", { stopped: stopped.join(", ") || panelTranslator(env)("ps.quit.nobody"), names: failed.join("; ") });
    const sleepTail = () => (readDecisions().sleepEnabled ? ` ${panelTranslator(env)("ps.action.stop_all_sleep_tail")}` : "");
    if (action === "quit") {
      // Сначала отметка выхода: присмотр, сон и таймеры больше никого не поднимают.
      quitting = true;
      if (value !== "agents") return answer(true, "registry.service.quit");
      const outcome = await stopAll();
      return outcome.failed.length ? partial(outcome) : answer(true, "registry.service.quit_all");
    }
    if (action === "stop-all") {
      const outcome = await stopAll();
      if (outcome.failed.length) return partial(outcome);
      const done = answer(true, "registry.service.stopped_all");
      return { ...done, message: done.message + sleepTail() };
    }
    const agent = agents.find((a) => a.key === target);
    const broken = brokenAnswer(listed.find((a) => a.key === target));
    if (broken) return broken;
    if (PANEL_ACTIONS.find((a) => a.id === action).scope !== "fleet" && !agent) return answer(false, "registry.service.no_agent", { name: target });
    if (CHAT_ACTIONS[action]) return chatControl(agent, value, CHAT_ACTIONS[action]);
    if (action === "start") return exclusive(agent, () => start(agent));
    if (action === "stop") return exclusive(agent, () => stop(agent));
    if (action === "restart") return exclusive(agent, async () => { await stopProcess(agent); return start(agent); });
    // Список читается заново: пока команда ждала очереди, модель могли сменить.
    if (action === "model") return exclusive(agent, () => changeModel(fleet().find((a) => a.key === target) ?? agent, value));
    // «Таймеры» из веб-панели: обработать сейчас, а не ждать обхода (как супервизор Windows).
    if (action === "timers") {
      if (!knownEngine(agent.kind)) return answer(false, "registry.service.timers_unsupported");
      syncTimers();
      const count = loadTimers(env).timers.filter((x) => x.agent === agent.name).length;
      return answer(true, "registry.service.timers_synced", { name: agent.key, count });
    }
    if (action === "wake") {
      // Ручной будильник (кнопка у «СБОЙ API»): текст в консоль набирает лаунчер общего режима.
      if (!knownEngine(agent.kind)?.wake) return answer(false, "ps.action.wake_claude_only");
      if (!agent.shared) return answer(false, "registry.service.wake_per_chat", { name: agent.key });
      if (!pidOf(agent)) return answer(false, "ps.action.wake_no_window", { name: agent.key });
      mkdirSync(join(agent.stateDir, "shared"), { recursive: true });
      writeFileAtomic(join(agent.stateDir, "shared", "wake.request"), new Date(now()).toISOString());
      return answer(true, "ps.action.wake_sent", { name: agent.key });
    }
    return answer(false, "registry.service.unsupported_action");
  }

  function writeResult(id, { ok, message }) {
    writeFileAtomic(join(resultsDir(env), `${id}.json`), JSON.stringify({ id, ok, message: String(message), at: new Date(now()).toISOString() }));
  }

  /** Забрать команды: файл удаляется ДО исполнения — падение службы не повторит команду. */
  function takeCommands() {
    const dir = commandsDir(env);
    const running = [];
    for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
      const id = basename(name, ".json");
      if (!name.endsWith(".json") || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) continue;
      let text;
      try {
        text = readFileSync(join(dir, name), "utf8");
        rmSync(join(dir, name));
      } catch { continue; } // заберём на следующем тике
      running.push((async () => {
        let result;
        try {
          const command = JSON.parse(stripBom(text));
          // Старая команда (служба не работала) не должна исполниться внезапно. !(<=) — и для NaN.
          if (!(Math.abs(now() - Date.parse(command.issuedAt)) <= COMMAND_MAX_AGE_MS)) result = answer(false, "registry.service.expired");
          else result = await execute(command);
        } catch (error) {
          log(`команда ${id}: ${error.message}`);
          result = { ok: false, message: messageOf(error, panelTranslator(env)) };
        }
        try { writeResult(id, result); } catch (error) { log(`ответ на команду ${id} не записан: ${error.message}`); }
      })());
    }
    return running;
  }

  // --- присмотр и снимок -------------------------------------------------------------------
  /** Один проход: поднять упавших и собрать строки снимка. Сбой одного агента других не касается. */
  /**
   * Первый проход службы (обычно — загрузка машины), как у супервизора Windows: со сном не
   * поднимается никто, кроме секретарей, — лежащие агенты отмечаются спящими и встанут по
   * сообщению или к сроку таймера. Сотня агентов, поднятых разом, съела бы всю память раньше,
   * чем сработает засыпание. Без сна — не больше STARTUP_LIMIT, остальных поднимет человек.
   * Работающих (служба перезапустилась, агенты живы) это не касается.
   */
  let booted = false;
  function bootstrap(agents) {
    booted = true;
    const decisions = readDecisions();
    const down = agents.filter((a) => a.kind !== "secretary" && a.enabled && !a.unsupported && decisions.wanted.has(a.key) && !decisions.sleeping.has(a.key) && !pidOf(a));
    if (!down.length) return;
    if (decisions.sleepEnabled) {
      for (const agent of down) decisions.sleeping.add(agent.key);
      notify("ps.startup.sleep_on", { count: down.length });
      log(`после запуска службы оставлены спящими: ${down.map((a) => a.key).join(", ")}`);
    } else if (down.length > STARTUP_LIMIT) {
      const rest = down.slice(STARTUP_LIMIT);
      for (const agent of rest) decisions.wanted.delete(agent.key);
      notify("registry.service.boot_limit", { raised: STARTUP_LIMIT, total: down.length });
      log(`сон выключен: после запуска службы не подняты (предел ${STARTUP_LIMIT}): ${rest.map((a) => a.key).join(", ")}`);
    } else return;
    writeDecisions(decisions);
  }

  /**
   * Реестр не читается — как у супервизора Windows: агенты — по прежнему списку (readRegistry),
   * причина — в журнал один раз, в строку уведомлений — коротко, без пути. Исправили — строка
   * снята, следующая порча будет записана заново. Возвращает true, пока реестр испорчен.
   */
  function checkRegistry() {
    const broken = registry();
    if (broken) {
      if (problems.report("registry", "ps.log.registry_unreadable", logText("ps.log.registry_unreadable", { error: messageOf(broken, logText) }))) notify("ps.notice.registry_unreadable");
      return true;
    }
    if (problems.has("registry")) {
      problems.clear("registry");
      if (notice?.key === "ps.notice.registry_unreadable") notice = null;
    }
    return false;
  }

  function supervise() {
    const registryBroken = checkRegistry();
    const agents = fleet();
    // Первый проход — по прочитанному реестру: иначе агенты, которых испорченный реестр
    // спрятал, после исправления поднялись бы мимо правил первого прохода (сон, порция).
    if (!booted && !registryBroken) bootstrap(agents.filter((a) => !a.problem));
    const { wanted: keys, sleeping, sleepEnabled } = readDecisions();
    let launches = 0;
    return agents.map((agent) => {
      const row = { agent, pid: 0, state: "unknown", chats: null, lastActivity: null };
      // Без каталога: не запущен и не запустится; причина — в ответе на команду.
      if (agent.problem) return Object.assign(row, { state: "closed" });
      try {
        row.pid = pidOf(agent);
        if (row.pid) {
          const restart = restarts.get(agent.key) ?? newRestartState();
          // Поднят после падения: когда упал и когда ожил — чтобы утром было видно, что было ночью.
          if (restart.awaitingUp && restart.downSince !== null && !restart.quietUp && restart.attempts.length) {
            notify("registry.service.notice.recovered", { name: agent.name, down: clock(restart.downSince), up: clock(now()) });
          }
          // Лаунчер общего режима отложил сон (агент был занят): отметка «спит» снимается,
          // иначе работающий числился бы спящим и больше не засыпал.
          if (sleeping.has(agent.key) && sleepDeferred(agent)) {
            setSleeping(agent, false);
            sleeping.delete(agent.key);
            watch.forget(agent.key);
            log(`${agent.key}: сон отложен лаунчером — агент занят`);
          }
          restart.gaveUpNoticed = false;
          restart.quietUp = false;
          decideRestart(restart, { alive: true, now: now() });
          const { wake: woken, consolePid, ...seen } = activity(agent, row.pid);
          row.consolePid = consolePid ?? null;
          row.wake = woken ?? null;
          Object.assign(row, seen);
          // Будильник общего режима работает в лаунчере; служба только сообщает о попытке.
          if (woken?.at && wakesSeen.get(agent.key) !== woken.at) {
            if (wakesSeen.has(agent.key) || now() - Date.parse(woken.at) < NOTICE_MS) notify("ps.notice.wake.sent", { bot: agent.name, attempt: woken.attempt, max: woken.max });
            wakesSeen.set(agent.key, woken.at);
          }
          // Уже засыпающий доводит начатое: второй просьбы не нужно.
          const maySleep = sleepEnabled && agent.kind !== "secretary" && keys.has(agent.key) && !sleeping.has(agent.key) && !busy.has(agent.key);
          // Поднят до смены кода — спит после короткого простоя и проснётся уже с новым. Простой —
          // с последнего хода (row.lastActivity), не раньше запуска процесса (row.startedAt).
          const outdated = isOutdated((row.startedAt = processStart(row)), changedAt());
          if (watch.idleLongEnough(agent.key, maySleep && row.state === "idle", outdated ? OUTDATED_IDLE_MINUTES * 60_000 : IDLE_MS, row) && !quitting) {
            exclusive(agent, () => putToSleep(agent)).catch((error) => log(`${agent.key}: не заснул: ${error.message}`));
          }
          return row;
        }
        if (!agent.enabled) return Object.assign(row, { state: "disabled" });
        if (!tokenReady(agent)) return Object.assign(row, { state: "need-token" });
        if (!isWanted(agent, keys) || agent.unsupported) return Object.assign(row, { state: agent.kind === "secretary" ? "stopped" : "closed" });
        if (busy.has(agent.key)) return Object.assign(row, { state: "starting" });
        if (sleeping.has(agent.key)) {
          const work = pending(agent) ? "есть принятая работа" : "";
          // Сон выключен — спящий лежит «закрытым», как на Windows: Telegram о нём не спрашивают.
          if (!sleepEnabled && !work) return Object.assign(row, { state: "closed" });
          const checked = work ? "wake" : watch.check(agent.key, () => token(agent));
          if (checked !== "wake" || quitting) return Object.assign(row, { state: checked === "failed" ? "sleep-probe-failed" : "sleeping" });
          wake(agent, work || "новое сообщение");
          if (!work) notify("ps.notice.sleep.waking", { bot: agent.name });
        }
        if (blocked(agent)) return Object.assign(row, { state: "access-blocked" });
        // Самопроверка моста не прошла — подъёмы по кругу ничего не дадут; «запустить» человеком
        // проверку повторит (start проверяет только план).
        if (unisolated(agent) || selfCheckFailed(agent)) return Object.assign(row, { state: "isolation-blocked" });
        let state = restarts.get(agent.key);
        if (!state) {
          // Первая встреча с тех пор, как поднялась служба (загрузка машины): поднять сразу.
          state = newRestartState();
          restarts.set(agent.key, state);
          state.downSince = now() - 24 * 3600_000;
          state.boot = true; // первый подъём после запуска службы — не падение, в уведомления не идёт
        }
        const decision = decideRestart(state, { alive: false, now: now() });
        if (decision === "restart" && !quitting) {
          // Сверх порции — на следующем проходе: попытка не тратится.
          if (launches >= START_BURST) return Object.assign(row, { state: "starting" });
          launches++;
          noteRestartAttempt(state, now());
          state.quietUp = state.boot; // подъём после запуска службы — и его «ожил» тоже не новость
          if (state.boot) state.boot = false;
          else notify("registry.service.notice.reviving", { name: agent.name, attempt: state.attempts.length, max: MAX_RESTARTS });
          // Пока подъём ждал очереди, владелец мог остановить агента или уже запустить его.
          exclusive(agent, async () => { if (!quitting && isWanted(agent, wantedKeys()) && !pidOf(agent)) await startProcess(agent); })
            .catch((error) => log(`${agent.key}: не поднялся: ${error.message}`));
          return Object.assign(row, { state: "starting" });
        }
        if (decision === "gave-up" && !state.gaveUpNoticed) {
          state.gaveUpNoticed = true;
          notify("registry.service.notice.gave_up", { name: agent.name, count: MAX_RESTARTS });
        }
        return Object.assign(row, { state: decision === "gave-up" ? "crash-loop" : "crashed" });
      } catch (error) {
        log(`${agent.key}: ${error.message}`);
        return row;
      }
    });
  }

  // --- таймеры ---------------------------------------------------------------------------
  const raising = new Set(); // агенты, чью просьбу уже исполняем
  let modelsEnsuredAt = -Infinity;

  /**
   * Поднять агента к сроку (таймер, расписание). Решение проверяется в очереди агента: пока
   * просьба ждала, владелец мог его запустить или остановить, а правила перезапуска — поднять.
   * Упавшего поднимают правила перезапуска, а не срок. Спящего и закрытого — как кнопкой
   * «Запустить» (так и на Windows): отказ возвращается с причиной. null — служба выходит.
   */
  function raiseForWork(agent) {
    return exclusive(agent, async () => {
      if (quitting) return null;
      const broken = brokenAnswer(agent);
      if (broken) return broken;
      const decisions = readDecisions();
      if (pidOf(agent) || (isWanted(agent, decisions.wanted) && !decisions.sleeping.has(agent.key))) return answer(true, "registry.service.starting", { name: agent.key });
      if (blocked(agent)) return answer(false, "registry.service.access_blocked", { name: agent.key });
      return start(agent);
    });
  }

  /** Просьба планировщика поднять агента. Снимается в конце: упавшая служба её повторит. */
  async function raiseForTimer(id) {
    const agent = fleet().find((a) => a.key === `claude:${id}` || a.key === `codex:${id}`);
    const broken = brokenAnswer(agent);
    if (broken) {
      timers.fail(id, broken.message, env);
      log(`${agent.key}: таймер не поднял: ${broken.message}`);
    } else if (agent && timers.waiting(id, env, agent) && !pidOf(agent)) {
      const result = await raiseForWork(agent);
      if (!result) return; // служба останавливается — просьба остаётся следующей
      if (!result.ok) {
        timers.fail(id, result.message, env);
        log(`${agent.key}: таймер не поднял: ${result.message}`);
        notify("ps.notice.timers.start_failed", { bot: agent.name, reason: result.message });
      } else notify("ps.notice.timers.starting", { bot: agent.name });
    }
    timers.clear(id, env);
  }

  function syncTimers() {
    // Служба выходит («Остановить → Всё» гасит и планировщик): не поднимать его снова.
    if (quitting) return;
    // Сбой планировщика и одной просьбы присмотра за агентами не касается.
    try { timers.ensureDaemon(env); } catch (error) { log(`планировщик таймеров: ${error.message}`); }
    if (now() - modelsEnsuredAt >= MODELS_ENSURE_MS) {
      modelsEnsuredAt = now();
      try { models.ensure(env); } catch (error) { log(`сервер моделей: ${error.message}`); }
    }
    let requests = [];
    try { requests = timers.requests(env); } catch (error) { log(`просьбы таймеров: ${error.message}`); }
    for (const { agent: id } of requests) {
      if (quitting || raising.has(id)) continue;
      raising.add(id);
      raiseForTimer(id)
        .catch((error) => {
          log(`таймер, агент ${id}: ${error.message}`);
          // Запуск не удался — сбой виден в таймере, и просьба не повторяется каждые 5 секунд.
          timers.fail(id, messageOf(error, panelTranslator(env)), env);
          timers.clear(id, env);
        })
        .catch((error) => log(`таймер, агент ${id}: ${error.message}`))
        .finally(() => raising.delete(id));
    }
  }

  /**
   * Как консольная панель Windows: событие таймера, которое слушатель сессии не забрал, —
   * вводом в консоль общего режима, и только простаивающему (строка смешалась бы с ходом).
   * Только что поднятому (разбуженному этим же таймером) — когда экран claude встал, как у
   * расписания: набранное в поднимающийся экран пропало бы, а событие уже считалось бы
   * доставленным. Отметка — только после ввода.
   *
   * Одно событие — один доставщик (timers.mjs claimConsole): события захватываются до ввода,
   * и слушатель, оживший посреди него, их не берёт. Набранное помечается в самом событии —
   * второй раз его не набирают и после перезапуска службы, в каком бы наборе оно ни оказалось,
   * а не записанную отметку «доставлено» повторяет следующий проход (stale.typed).
   *
   * Неудача захвата, ввода или отметки — как у супервизора Windows: в журнал один раз на
   * набор и вид сбоя (problems), повтор — с растущей паузой (console-retry.mjs). Ключ набора —
   * агент и его события, как Get-TimerInputKey; темы журнала — те же, что у Windows.
   */
  // Набрано, а квитанция в событии не записалась (хранилище занято): помним здесь, пока
  // квитанция или отметка не запишется, — иначе захват протух бы и событие набралось снова.
  // «агент|событие»; снимается, когда событие ушло из ящика.
  const unmarked = new Set();
  const timerRetries = createRetryGate();
  const timerInputKey = (agent, ids) => `timer|${agent}|${[...ids].sort().join(",")}`;
  // Отметка — своя пауза: её неудача не должна откладывать ввод нового набора и наоборот.
  const markRetryKey = (key) => `mark|${key}`;
  /** Отметить набранное доставленным; не вышло — в журнал один раз, повтор с паузой. */
  function saveTimerMark(agent, ids, key) {
    try { timers.delivered(agent, ids, env); }
    catch (error) {
      problems.report(`timer-mark:${key}`, "ps.log.timer_mark_failed", logText("ps.log.timer_mark_failed", { bot: agent, error: error.message }));
      timerRetries.fail(markRetryKey(key), now());
      return false;
    }
    timerRetries.ok(markRetryKey(key));
    problems.clear(`timer-mark:${key}`);
    problems.clear(`timer-receipt:${key}`);
    return true;
  }
  /** Пометка «набрано» в событиях; не вышло — помним набранное в памяти (unmarked). */
  function saveTimerTyped(agent, ids, key) {
    try { timers.typed(agent, ids, env, now()); return true; }
    catch (error) {
      for (const id of ids) unmarked.add(`${agent}|${id}`);
      problems.report(`timer-receipt:${key}`, "ps.log.timer_typed_failed", logText("ps.log.timer_typed_failed", { bot: agent, error: error.message }));
      return false;
    }
  }
  function injectStale(rows) {
    let stale = [];
    try { stale = timers.stale?.(env, now()) ?? []; problems.clear("timer-stale"); }
    catch (error) {
      // Ящик не прочитан — паузы и память о наборах не трогаем: ничего не изменилось.
      problems.report("timer-stale", "failed", `таймеры, недоставленные: ${error.message}`);
      return;
    }
    const inbox = new Set(stale.flatMap((item) => [...item.eventIds, ...(item.typed ?? []), ...(item.pending ?? [])].map((id) => `${item.agent}|${id}`)));
    for (const key of unmarked) if (!inbox.has(key)) unmarked.delete(key);
    for (const item of stale) {
      const remembered = [...item.eventIds, ...(item.pending ?? [])].filter((id) => unmarked.has(`${item.agent}|${id}`));
      const typed = [...(item.typed ?? []), ...remembered];
      if (typed.length) {
        const key = timerInputKey(item.agent, typed);
        if (timerRetries.ready(markRetryKey(key), now())) {
          if (remembered.length) saveTimerTyped(item.agent, remembered, key);
          saveTimerMark(item.agent, typed, key);
        }
      }
      // Строка несёт все свободные события разом: пока набранное не отмечено, новые ждут.
      if (!item.eventIds.length || remembered.length) continue;
      const row = rows.find((r) => harnessOf(r.agent) === "claude" && r.agent.name === item.agent);
      if (!row?.agent.shared || !row.pid || row.state !== "idle") continue;
      const since = processStart(row);
      if (since === null || now() - since < CONSOLE_READY_MS) continue;
      const key = timerInputKey(item.agent, item.eventIds);
      if (!timerRetries.ready(key, now())) continue;
      const bot = row.agent.name;
      let claimed;
      try { claimed = timers.claim(item.agent, item.eventIds, env, now()); }
      catch (error) {
        // Ядро не ответило: набор ждёт повтора, а не выбрасывается.
        problems.report(`timer-claim:${key}`, "ps.log.timer_claim_failed", logText("ps.log.timer_claim_failed", { bot, error: error.message }));
        timerRetries.fail(key, now());
        continue;
      }
      problems.clear(`timer-claim:${key}`);
      if (!claimed) continue;   // забрал слушатель или ввод уже идёт
      try { typeInto(sessionName(row.agent.name), item.prompt); }
      catch (error) {
        problems.report(`console-input:${key}`, "ps.log.console_type_failed", logText("ps.log.console_type_failed", { bot, error: error.message }));
        timerRetries.fail(key, now());
        try { timers.release(item.agent, item.eventIds, env, now()); problems.clear(`timer-release:${key}`); }
        catch (releaseError) { problems.report(`timer-release:${key}`, "ps.log.timer_release_failed", logText("ps.log.timer_release_failed", { bot, error: releaseError.message })); }
        continue;
      }
      timerRetries.ok(key);
      problems.clear(`console-input:${key}`);
      // Набрано. Квитанция в событиях — раньше отметки: не запишется отметка, второй раз не наберём.
      saveTimerTyped(item.agent, item.eventIds, key);
      if (saveTimerMark(item.agent, item.eventIds, key)) {
        notify("ps.notice.timers.injected", { bot });
        log(`${row.agent.key}: таймер доставлен вводом в консоль`);
      }
    }
    // Набор, событий которого в ящике больше нет (доставлены, забрал слушатель, сдались), —
    // паузу и темы журнала забыть: память не растёт. Набор, который на этом проходе просто не
    // пробовали (агент занят, поднимается, захват ещё не протух), помнится — и пауза, и строка
    // журнала, иначе первый же свободный проход записал бы ту же неудачу снова.
    const waiting = (key) => {
      const [, agent, ids = ""] = key.slice(key.indexOf("timer|")).split("|");
      return ids.split(",").every((id) => inbox.has(`${agent}|${id}`));
    };
    timerRetries.retain(waiting);
    problems.retain((topic) => !topic.includes(":timer|") || waiting(topic));
  }

  // --- долговечное расписание ------------------------------------------------------------
  /** Когда поднят текущий claude: консоль (claude-shim), а до её отметки — лаунчер. */
  function processStart(row) {
    for (const pid of [row.consolePid, row.pid]) {
      if (!pid) continue;
      const created = processes.identity(pid)?.created;
      if (Number.isFinite(created)) return created;
    }
    return null;
  }
  const schedule = createDurableSchedule({ now, log, notify, transcriptOf, processStart, timeZone: scheduleTimeZone });
  function runSchedule(rows) {
    if (quitting) return;
    try { schedule.sweep(rows); } catch (error) { log(`расписание: сбой обхода: ${error.message}`); }
    try {
      schedule.deliver(rows, {
        start: (agent) => raiseForWork(agent).then((result) => result ?? answer(false, "registry.service.quit")),
        type: (agent, prompt) => typeInto(sessionName(agent.name), prompt),
      }).catch((error) => log(`расписание: сбой доставки: ${error.message}`));
    } catch (error) { log(`расписание: сбой доставки: ${error.message}`); }
  }

  function publish(rows) {
    const t = panelTranslator(env);
    const at = now();
    const used = memory(rows.flatMap((row) => [row.pid, row.consolePid]).filter(Boolean));
    const agents = rows.map(({ agent, pid, consolePid, wake, state, chats, lastActivity, limit, startedAt }) => {
      const entry = since.set(agent.key, nextSince(since.get(agent.key), { state, now: at, lastActivity, processStart: startedAt ?? null, history: () => (ENGINES.includes(agent.kind) ? lastStateEntry(agent.name, env) : null) })).get(agent.key);
      return {
        key: agent.key, kind: agent.kind, name: agent.name, role: agent.role, project: agent.project,
        model: agent.kind === "secretary" ? t(agent.autoReply ? "ps.secretary.mode.auto" : "ps.secretary.mode.drafts") : agent.model,
        state, label: (AGENT_STATES.some((s) => s.code === state) ? t(`state.${state}.label`) : state)
          // Сколько раз будили за эту полосу сбоя — как «СБОЙ API 2/3» у панели Windows.
          + (state === "api-stall" && wake?.attempt ? ` ${wake.attempt}/${wake.max}` : ""),
        since: entry.at === null ? null : new Date(entry.at).toISOString(), sinceApprox: entry.approx, lastActivity, pid: pid || null, memoryMb: (used.get(pid) ?? 0) + (consolePid ? used.get(consolePid) ?? 0 : 0), rootPids: [pid, consolePid].filter(Boolean),
        disabled: !agent.enabled, outsideTab: false, chats,
        // Лимит подписки: срок и чей (console-core/usage-limit.mjs) — для «Требуют внимания».
        limit: state === "limit" && limit ? { until: limit.until ?? null, engine: limit.engine } : null,
      };
    });
    writeFileAtomic(statusPath(env), JSON.stringify({
      version: 1, supervisor: { pid: process.pid, mode: "service", startedAt: new Date(startedAt).toISOString() },
      writtenAt: new Date(at).toISOString(), sleepEnabled: readDecisions().sleepEnabled,
      notice: notice && at - notice.at < NOTICE_MS ? `${new Date(notice.at).toTimeString().slice(0, 5)} ${t(notice.key, notice.params)}` : null, agents,
    }));
    history.note(rows.filter((row) => ENGINES.includes(row.agent.kind))
      .map((row) => ({ agentId: row.agent.name, engine: row.agent.kind, state: row.state, limitUntil: row.limit?.until ?? null })));
  }

  function cleanResults() {
    const dir = resultsDir(env);
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      try { if (now() - statSync(join(dir, name)).mtimeMs > RESULT_KEEP_MS) rmSync(join(dir, name)); } catch { /* уже нет */ }
    }
  }

  let publishedAt = 0;
  /** Один тик. Возвращает обещания взятых команд (службе ждать их не нужно). */
  function tick() {
    const commands = takeCommands();
    if (now() - publishedAt >= PUBLISH_MS || commands.length) {
      publishedAt = now();
      const all = supervise();
      publish(all);
      // Дальше — по агентам с каталогом: таймерам и расписанию у «сломанного» читать нечего.
      const rows = all.filter((row) => !row.agent.problem);
      const asleep = rows.filter((row) => ENGINES.includes(row.agent.kind) && ["sleeping", "sleep-probe-failed"].includes(row.state));
      try { timers.reportSleeping(asleep.map((row) => row.agent.name), env, now()); } catch (error) { log(`список спящих для таймеров: ${error.message}`); }
      syncTimers();
      injectStale(rows);
      runSchedule(rows);
      cleanResults();
    }
    return commands;
  }

  return {
    tick, supervise, syncTimers, pidOf, schedule,
    get quitting() { return quitting; },
    /** Новых подъёмов нет; начатые команды и остановки доводятся до конца. Агенты остаются работать. */
    async finish() {
      quitting = true;
      await Promise.allSettled([...busy.values()]);
    },
  };
}

/** Служба целиком: одна на каталог консоли. Вторая сразу выходит — это не сбой. */
// Журнал службы (service.log): в него пишет stdout службы, открытый с O_APPEND. Переименовать
// файл нельзя — служба продолжала бы писать в старый; поэтому копия в service.log.1 и
// обрезка до нуля, как у supervisor.log на Windows (1 МБ).
export const LOG_MAX_BYTES = 1024 * 1024;
export function rotateServiceLog(env = process.env, { max = LOG_MAX_BYTES } = {}) {
  const file = join(consoleHome(env), "service.log");
  try {
    if (statSync(file).size <= max) return false;
    copyFileSync(file, `${file}.1`);
    truncateSync(file, 0);
    return true;
  } catch { return false; }
}

export async function runService({ env = process.env, platform = process.platform, runDir = defaultRunDir(), log = console.error, wait = waitForStop, timers = realTimers, hold = moveHold } = {}) {
  refuseOnWindows("panel/launch-all.ps1", platform);
  // Переезд данных остановил службу нарочно и поднимет её сам (метка «move», panel-stop-mark.mjs).
  if (hold(env)) { log("идёт переезд каталогов агентов: служба поднимется по его окончании"); return; }
  securePrivateRoots(env, [runDir]);
  const digest = createHash("sha256").update(`service:${consoleHome(env)}`).digest("hex").slice(0, 16);
  const lease = await acquirePosixLease(digest, { runDir });
  if (!lease) { log("служба уже запущена"); return; }
  try {
    const service = createService({ env, log, timers });
    let stopped = false;
    const pending = new Set();
    let rotatedAt = 0;
    const loop = (async () => {
      while (!stopped && !service.quitting) {
        if (Date.now() - rotatedAt > 10 * 60_000) { rotatedAt = Date.now(); rotateServiceLog(env); }
        try {
          for (const command of service.tick()) { pending.add(command); command.finally(() => pending.delete(command)); }
        } catch (error) { log(`служба: ${error.message}`); }
        await new Promise((done) => setTimeout(done, TICK_MS));
      }
    })();
    await Promise.race([loop, wait(async () => { stopped = true; await loop; })]);
    await Promise.allSettled([...pending]);
    await service.finish();
    // Снимка нет — панель сразу видит, что служба остановлена, а не ждёт устаревания.
    rmSync(statusPath(env), { force: true });
  } finally {
    await lease.release();
  }
}

await runLauncher(import.meta.url, "", () => runService());
