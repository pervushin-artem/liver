// Служба агентов для Linux и macOS (docs/ПЕРЕНОС.md): поднимает агентов без окон,
// перезапускает упавших, публикует снимок и исполняет команды веб-панели. Формат обмена —
// тот же, что у супервизора Windows (runtime/status.json, commands, results).
//   node console-core/service/service.mjs
//
// - Кого держать запущенным — решение владельца, оно на диске: агенты реестра — в
//   <каталог консоли>/service.json, секретарь — пока нет operator-stop.json в его каталоге
//   («в резерве», как на Windows). Перезапуск службы и машины его не меняет.
// - Агенты — отдельные процессы и переживают перезапуск службы (agent-process.mjs).
// - Решения прохода — чистые функции supervise-plan.mjs; здесь факты для них и исполнение.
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
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { acquirePosixLease, defaultRunDir } from "../platform/posix-lease.mjs";
import { supervisorLeaseDigest } from "../platform/win-mutex.mjs";
import { createStateRecorder, lastStateEntry } from "../agent-history.mjs";
import { nextSince } from "../state-since.mjs";
import { AGENT_STATES, PANEL_ACTIONS, commandsDir, resultsDir, statusPath, validateCommand } from "../agent-status.mjs";
import { stripBom, writeFileAtomic } from "../fsutil.mjs";
import { TextError, messageOf, panelTranslator, translator } from "../i18n.mjs";
import { refuseOnWindows, runLauncher, waitForStop } from "../launcher.mjs";
import { trimHeldLog } from "../log-file.mjs";
import { createDurableSchedule, sharedTranscriptPath } from "../durable-schedule.mjs";
import { consoleHome } from "../paths.mjs";
import { unfinishedMoveError } from "../move-pending.mjs";
import { moveHold } from "../panel-stop-mark.mjs";
import { createProblemLog } from "../problem-log.mjs";
import { hasBackgroundWork, processMemoryMb } from "../platform/processes.mjs";
import { securePrivateRoots } from "../private-dirs.mjs";
import { setAgentModel } from "../provision.mjs";
import { agentModelOn } from "../model-server/index.mjs";
import { claudeProjectsRoot } from "../session-state.mjs";
import { apiBaseFromEnv } from "../telegram-api.mjs";
import { loadTimers } from "../timers.mjs";
import { createConsoles, sessionName } from "../platform/consoles.mjs";
import { ENGINES, chatsDirOf, knownEngine } from "../engines.mjs";
import { requestStop, takeStopDeferred } from "../stop-request.mjs";
import { activityOf, botToken, claimedPid, hasToken, isolationSelfCheckFailed, listFleet, pathEngineOf, pendingWork, registryProblem, secretaryLastActivity } from "./fleet.mjs";
import { reserveSecretary } from "./reserve.mjs";
import { MODELS_ENSURE_MS, realModels, realProcesses, realTimers } from "./real.mjs";
import { createServicePause } from "./pause.mjs";
import { createDecisions } from "./decisions.mjs";
import { createLockWatch } from "./lock-watch.mjs";
import { createTimerInput } from "./timer-input.mjs";
import { agentMarker, reapMarked } from "../agent-reap.mjs";
import { trimAgentLogs } from "../platform/agent-launch.mjs";
import { hasProcessMarkers } from "../platform/agent-processes.mjs";
import { IDLE_MS, createSleepWatch, pendingUpdates } from "./sleep.mjs";
import { createStartBarriers } from "./start-barriers.mjs";
import { newRestartState } from "./restart-policy.mjs";
import { planRestarts, planSleep, planStartup, rowState } from "./supervise-plan.mjs";
import { NOTICE_MS, createNoticeLine } from "./notice.mjs";
import { createAgentProcesses } from "./agent-process.mjs";
import { codeChangedAt } from "../agent-code.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке

// Настоящие процессы и таймеры живут в real.mjs; проверки берут их отсюда, как прежде.
export { realProcesses, realTimers } from "./real.mjs";

const TICK_MS = 1000;
const PUBLISH_MS = 5000;
const STOP_MS = 30_000;
const COMMAND_MAX_AGE_MS = 120_000;
const RESULT_KEEP_MS = 600_000;
const CHAT_ACTIONS = { "chat-stop": "stop", "chat-restart": "restart", "chat-reset-context": "reset-context", "chat-resume-loop": "resume-loop" };

export function createService({
  env = process.env, processes = realProcesses, fleet = () => listFleet({ env }), now = Date.now, log = console.error,
  tokenReady = (agent) => hasToken(agent, { env }), barriers = createStartBarriers({ env }), blocked = barriers.access, unisolated = barriers.isolation, selfCheckFailed = (agent) => isolationSelfCheckFailed(agent), claimed = (agent) => claimedPid(agent),
  typeInto = (name, text) => createConsoles().type(name, text), stopMs = STOP_MS, stopLimitMs = stopMs + 15_000, timers = realTimers, models = realModels,
  activity = (agent, pid) => activityOf(agent, pid, { now: now() }), pending = (agent) => pendingWork(agent, { env, now: now() }),
  memory = processMemoryMb, background = hasBackgroundWork, probe = (token) => pendingUpdates(token, { base: apiBaseFromEnv(env) }), token = (agent) => botToken(agent, { env }),
  pause = (ms) => new Promise((done) => setTimeout(done, ms)),
  transcriptOf = (agent) => sharedTranscriptPath(agent.stateDir, claudeProjectsRoot(env)), scheduleTimeZone,
  codeChanged = () => codeChangedAt({ env }), registry = () => registryProblem(env),
  // Уборка по метке — Linux и macOS (на Windows служба не работает, там задание лаунчера).
  reap = (agent) => (!hasProcessMarkers() ? null : reapMarked(agentMarker({ kind: agent.kind, id: agent.name }), { env, log })), pauseDeps = {},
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
  const restarts = new Map(); // key -> состояние перезапусков
  const busy = new Map(); // key -> очередь команд этого агента
  const since = new Map(); // key -> {state, at, approx}; at — мс или null; первый взгляд — console-core/state-since.mjs
  // Смены состояния — во вкладку «История» карточки, как у супервизора Windows (agent-history.mjs).
  const history = createStateRecorder({ env, now });
  let quitting = false;
  const watch = createSleepWatch({ now, probe, log });

  // --- что решил владелец -------------------------------------------------------------
  const { readDecisions, writeDecisions, wantedKeys, isWanted, setWanted, setSleeping } = createDecisions({ wantedFile, now, watch });

  // --- процессы (agent-process.mjs) -------------------------------------------------------
  const { pidOf, startProcess, stopProcess } = createAgentProcesses({ env, processes, claimed, log, now, stopMs, pause, reap });

  /** Команды и подъёмы одного агента идут строго по очереди, разных — не ждут друг друга. */
  function exclusive(agent, work) {
    const next = (busy.get(agent.key) ?? Promise.resolve()).catch(() => {}).then(work);
    busy.set(agent.key, next);
    const done = () => { if (busy.get(agent.key) === next) busy.delete(agent.key); };
    next.then(done, done);
    return next;
  }

  // --- строка уведомлений (notice.mjs) ----------------------------------------------------
  const noticeLine = createNoticeLine({ now });
  const { notify } = noticeLine;
  // Повторяющаяся неполадка — в журнал один раз (как Write-SupervisorProblem у Windows).
  // Журнал — по-русски, как все журналы; ключ словаря — тот же, что у супервизора Windows.
  const logText = translator("ru");
  const problems = createProblemLog(log);
  const wakesSeen = new Map();
  // Агент, чей процесс не найден, а замок экземпляра занят: запущен мимо панели.
  const locks = createLockWatch({ held: processes.agentLocked ?? null, now, onError: (error) => problems.report("agent-locks", "ps.log.agent_locks_failed", logText("ps.log.agent_locks_failed", { error: error.message })) });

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
    try { requestStop(agent, "drain", now()); } catch (error) { setSleeping(agent, false); throw error; }
    watch.forget(agent.key);
    log(`${agent.key}: засыпает после ${IDLE_MS / 60_000} мин простоя`);
    notify("ps.notice.sleep.asleep", { bot: agent.name, minutes: IDLE_MS / 60_000 });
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
    if (locks.check(agent)) return answer(false, "registry.service.locked_elsewhere", { name });
    await startProcess(agent);
    // Модель этой машины или DeepSeek не включена в веб-панели — агент ответит «работать не могу»: сказать сразу.
    if (!agentModelOn(agent.kind, agent.name, env)) return answer(true, knownEngine(agent.kind)?.modelSource === "api" ? "ps.action.starting_deepseek_off" : "ps.action.starting_local_off", { name });
    return answer(true, "registry.service.starting", { name });
  }
  /**
   * «Остановить» — одного или всех, как на Windows: гасится живой агент (или упавший, которого поднимают
   * правила перезапуска). Claude и Codex после остановки спят (сон выключен — «закрыт», пока не запустят);
   * секретарю — отметка «в резерве» (reserve.mjs). Спящего, закрытого и уже остановленного не трогает.
   */
  async function stop(agent) {
    const name = agent.key;
    const decisions = readDecisions();
    if (!pidOf(agent) && locks.check(agent)) {
      setWanted(agent, false); // закроют его там, где запустили, — служба не поднимет снова
      return answer(false, "registry.service.locked_elsewhere", { name });
    }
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

  // Только живые и те, чей подъём уже в очереди (он доведётся, затем остановка). Спящие
  // остаются спящими: при включённом сне проснутся на новое сообщение.
  //
  // Все разом и с пределом на каждого (stopLimitMs): ответ на команду приходит всегда — кто
  // остановлен, кто нет и почему. Без предела агент, чья очередь занята (подъём посреди
  // команды), держал бы ответ сколько угодно, и переезд ждал бы его впустую (27.12.2026).
  // lifted — чей подъём после паузы отменён этой же командой: он мог упасть, едва встав, и правила
  // перезапуска подняли бы его снова.
  async function stopAll(agents, lifted = []) {
    const alive = agents.filter((agent) => {
      if (busy.has(agent.key) || lifted.includes(agent.key)) return true;
      try { return pidOf(agent) > 0; } catch { return true; } // не опознан — пусть stop скажет почему
    });
    const tr = panelTranslator(env);
    // Чей замок держит неизвестный процесс — тот работает, и флот не остановлен. Спрашивается сразу, без выдержки.
    const down = processes.agentLocked ? agents.filter((agent) => !alive.includes(agent)) : [];
    const locked = Promise.all(down.map((agent) => locks.ask(agent).catch(() => false)));
    const results = await Promise.allSettled(alive.map((agent) => {
      let timer;
      const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new TextError("registry.service.stop_timeout", { seconds: Math.max(1, Math.round(stopLimitMs / 1000)) })), stopLimitMs); });
      return Promise.race([exclusive(agent, () => stop(agent)), limit]).finally(() => clearTimeout(timer));
    }));
    const stopped = alive.filter((_, i) => results[i].status === "fulfilled").map((agent) => agent.key);
    const failed = alive.map((agent, i) => (results[i].status === "rejected" ? `${agent.key} (${messageOf(results[i].reason, tr)})` : null)).filter(Boolean);
    const held = down.length ? await locked : [];
    return { stopped, failed: [...failed, ...down.filter((_, i) => held[i]).map((agent) => tr("registry.service.locked_elsewhere", { name: agent.key }))] };
  }

  /**
   * Подъём после паузы — как «Запустить», но уже работающий — удача: пока просьба ждала очереди,
   * его могли поднять человек или прежний проход. Жив ли он, решает процесс, а не строка прохода.
   */
  async function raiseForPause(agent) {
    const result = await start(agent);
    return !result.ok && pidOf(agent) ? answer(true, "registry.service.starting", { name: agent.key }) : result;
  }

  // Пауза агентов (service/pause.mjs): останавливает как «Остановить всех», поднимает как «Запустить».
  const servicePause = createServicePause({ env, now, log, notify, stopAll: (keys) => stopAll(fleet().filter((a) => !a.problem && (!keys || keys.has(a.key)))),
    start: (agent, due) => exclusive(agent, () => (due() ? raiseForPause(agent) : null)), release: (agent) => { if (agent.kind === "secretary") setWanted(agent, true); }, agentOf: (key) => fleet().find((a) => a.key === key && !a.problem), ...pauseDeps });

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
    const partial = ({ stopped, failed }) => answer(false, "registry.service.stop_failed", { stopped: stopped.join(", ") || panelTranslator(env)("ps.quit.nobody"), names: failed.join("; ") });
    const sleepTail = () => (readDecisions().sleepEnabled ? ` ${panelTranslator(env)("ps.action.stop_all_sleep_tail")}` : "");
    if (action === "pause") return servicePause.command(value);
    if (action === "quit") {
      // Сначала отметка выхода: присмотр, сон и таймеры больше никого не поднимают.
      quitting = true;
      if (value !== "agents") return answer(true, "registry.service.quit");
      const outcome = await stopAll(agents, servicePause.dismiss(agents));
      return outcome.failed.length ? partial(outcome) : answer(true, "registry.service.quit_all");
    }
    if (action === "stop-all") {
      const outcome = await stopAll(agents, servicePause.dismiss(agents));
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
    if (action === "stop" || action === "reserve") {
      // Подъём после паузы отменяется сразу, не дожидаясь очереди агента. Ждавший его ещё не
      // запущен: отмена и есть остановка.
      const lifted = (action === "stop" || agent.kind === "secretary") && servicePause.dismiss([agent]).length > 0;
      const halt = async () => {
        const result = await stop(agent);
        return lifted && !result.ok ? answer(true, "pause.answer.dismissed", { names: agent.key }) : result;
      };
      return exclusive(agent, action === "stop" ? halt : () => reserveSecretary(agent, { alive: pidOf(agent) > 0, reserved: !lifted && !isWanted(agent, new Set()), stop: halt, answer }));
    }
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
      if (!pidOf(agent)) return answer(false, locks.check(agent) ? "ps.action.wake_manual" : "ps.action.wake_no_window", { name: agent.key });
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
  let booted = false;
  /** Первый проход службы: лежащих — спать или не больше предела (planStartup). */
  function bootstrap(agents) {
    booted = true;
    const plan = planStartup(agents, readDecisions(), { running: (agent) => pidOf(agent) > 0 });
    if (!plan) return;
    notify(plan.notice.key, plan.notice.params);
    log(plan.log);
    writeDecisions(plan.decisions);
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
      noticeLine.clear("ps.notice.registry_unreadable");
    }
    return false;
  }

  /**
   * Живой агент: чем занят. Лаунчер общего режима отложил сон (агент был занят) — отметка
   * «спит» снимается, иначе работающий числился бы спящим и больше не засыпал (decisions —
   * снимок этого прохода, правится вместе с диском).
   */
  function observeAlive(agent, row, decisions, said) {
    locks.forget(agent);
    if (decisions.sleeping.has(agent.key) && takeStopDeferred(agent)) {
      setSleeping(agent, false);
      decisions.sleeping.delete(agent.key);
      watch.forget(agent.key);
      log(`${agent.key}: сон отложен лаунчером — агент занят`);
    }
    const { wake: woken, consolePid, ...seen } = activity(agent, row.pid);
    row.consolePid = consolePid ?? null;
    row.wake = woken ?? null;
    Object.assign(row, seen, rowState({ alive: true, activity: seen }));
    // Будильник общего режима работает в лаунчере; служба только сообщает о попытке.
    if (woken?.at && wakesSeen.get(agent.key) !== woken.at) {
      if (wakesSeen.has(agent.key) || now() - Date.parse(woken.at) < NOTICE_MS) said.push({ key: "ps.notice.wake.sent", params: { bot: agent.name, attempt: woken.attempt, max: woken.max } });
      wakesSeen.set(agent.key, woken.at);
    }
    row.startedAt = processStart(row);
  }

  /**
   * Лежащий агент: ступень лестницы (rowState). Факты — геттерами: диск, доступ и проба Telegram
   * спрашиваются, только когда ступень до них дошла. Спящего пора будить — сон снимается здесь,
   * а поднимут его правила перезапуска (planRestarts), с теми же проверками.
   */
  function observeDown(agent, row, decisions, held, said) {
    const facts = {
      alive: false, get lockHeld() { return locks.check(agent); }, kind: agent.kind, enabled: agent.enabled, unsupported: agent.unsupported,
      get accessBlocked() { return blocked(agent); },
      get isolationBlocked() { return unisolated(agent) || selfCheckFailed(agent); },
      get tokenReady() { return tokenReady(agent); },
      get wanted() { return isWanted(agent, decisions.wanted); },
      busy: busy.has(agent.key), paused: held(agent.key), sleeping: decisions.sleeping.has(agent.key), sleepEnabled: decisions.sleepEnabled,
      get pendingWork() { return pending(agent); },
      get probe() { return watch.check(agent.key, () => token(agent)); },
      quitting,
    };
    const { state, wake: reason } = rowState(facts);
    if (reason) {
      wake(agent, reason === "work" ? "есть принятая работа" : "новое сообщение");
      if (reason === "message") said.push({ key: "ps.notice.sleep.waking", params: { bot: agent.name } });
    }
    row.state = state;
  }

  /**
   * Строка агента по фактам. Сбой одного агента других не касается: строка — «неизвестно», и
   * усыплять его на этом проходе не решают (failed).
   */
  function observe(agent, decisions, held, said, failed) {
    const row = { agent, pid: 0, state: "unknown", chats: null, lastActivity: agent.kind === "secretary" ? secretaryLastActivity(agent.stateDir) : null };
    // Без каталога: не запущен и не запустится; причина — в ответе на команду.
    if (agent.problem) return Object.assign(row, rowState({ problem: agent.problem }));
    try {
      row.pid = pidOf(agent);
      if (row.pid) observeAlive(agent, row, decisions, said);
      else observeDown(agent, row, decisions, held, said);
    } catch (error) {
      log(`${agent.key}: ${error.message}`);
      failed.add(row);
    }
    return row;
  }

  /**
   * Один проход: строки снимка, затем решения (перезапуск, сон) и их исполнение — по строкам
   * в порядке флота, уведомления каждой — в порядке событий.
   */
  function supervise() {
    const registryBroken = checkRegistry();
    const agents = fleet();
    // Первый проход — по прочитанному реестру: иначе агенты, которых испорченный реестр
    // спрятал, после исправления поднялись бы мимо правил первого прохода (сон, порция).
    if (!booted && !registryBroken) bootstrap(agents.filter((a) => !a.problem));
    const decisions = readDecisions();
    const held = servicePause.holds();
    const said = new Map(agents.map((agent) => [agent.key, []]));
    const failed = new Set();
    const rows = agents.map((agent) => observe(agent, decisions, held, said.get(agent.key), failed));
    const restartPlans = planRestarts(rows, restarts, { now: now(), quitting });
    const live = rows.filter((row) => row.pid && !failed.has(row));
    const sleepy = new Set(planSleep(live, watch, { decisions, busy: (key) => busy.has(key), quitting, codeChangedAt: live.length ? changedAt() : null }));
    for (const row of rows) {
      const { agent } = row;
      try {
        const plan = restartPlans.get(agent.key);
        for (const { key, params } of [...plan?.first ?? [], ...said.get(agent.key) ?? [], ...plan?.notices ?? []]) notify(key, params);
        if (plan?.state) row.state = plan.state;
        if (plan?.start) {
          // Пока подъём ждал очереди, владелец мог остановить агента или уже запустить его.
          exclusive(agent, async () => { if (!quitting && isWanted(agent, wantedKeys()) && !pidOf(agent)) await startProcess(agent); })
            .catch((error) => log(`${agent.key}: не поднялся: ${error.message}`));
        }
        if (sleepy.has(row)) exclusive(agent, () => putToSleep(agent)).catch((error) => log(`${agent.key}: не заснул: ${error.message}`));
      } catch (error) {
        log(`${agent.key}: ${error.message}`);
      }
    }
    return rows;
  }

  // --- таймеры ---------------------------------------------------------------------------
  const raising = new Set(); // агенты, чью просьбу уже исполняем
  let modelsEnsuredAt = -Infinity;

  /**
   * Поднять агента к сроку (таймер, расписание). Решение проверяется в очереди агента: пока
   * просьба ждала, владелец мог его запустить или остановить, а правила перезапуска — поднять.
   * Упавшего поднимают правила перезапуска, а не срок, ждущего порции после паузы — пауза. Спящего и закрытого — как кнопкой
   * «Запустить» (так и на Windows): отказ возвращается с причиной. null — служба выходит.
   */
  function raiseForWork(agent) {
    return exclusive(agent, async () => {
      if (quitting) return null;
      const broken = brokenAnswer(agent);
      if (broken) return broken;
      const decisions = readDecisions();
      if (pidOf(agent) || servicePause.holds()(agent.key) || (isWanted(agent, decisions.wanted) && !decisions.sleeping.has(agent.key))) return answer(true, "registry.service.starting", { name: agent.key });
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
    // По отметке о коде ensureDaemon узнаёт демона прежней версии: она нужна и когда живых агентов нет.
    changedAt();
    // Сбой планировщика и одной просьбы присмотра за агентами не касается.
    try { timers.ensureDaemon(env); } catch (error) { log(`планировщик таймеров: ${error.message}`); }
    // Пауза агентов: сервер моделей погашен, просьбы таймеров ждут — подниматься нечему.
    if (servicePause.paused()) return;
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

  // Событие таймера, которое не забрал слушатель сессии, — вводом в консоль (timer-input.mjs).
  const { injectStale } = createTimerInput({ env, timers, problems, logText, now, notify, log, typeInto, processStart });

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
      notice: noticeLine.text(at, t), agents,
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
      servicePause.tick(all).catch((error) => log(`пауза агентов: ${error.message}`));
      // Дальше — по агентам с каталогом: таймерам и расписанию у «сломанного» читать нечего.
      const rows = all.filter((row) => !row.agent.problem);
      const asleep = rows.filter((row) => ENGINES.includes(row.agent.kind) && ["sleeping", "sleep-probe-failed"].includes(row.state));
      try { timers.reportSleeping(asleep.map((row) => row.agent.name), env, now()); } catch (error) { log(`список спящих для таймеров: ${error.message}`); }
      syncTimers();
      if (!servicePause.paused()) { injectStale(rows); runSchedule(rows); }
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
// файл нельзя — служба продолжала бы писать в старый; поэтому копия в service.log.1 и обрезка
// (trimHeldLog). Так же — журналы, которые держит вывод агентов (agent-launch.mjs).
export function trimLogs(env = process.env, { log = () => {} } = {}) {
  trimHeldLog(join(consoleHome(env), "service.log"));
  try { for (const { stateDir } of listFleet({ env })) if (stateDir) trimAgentLogs(stateDir); } catch (error) { log(`журналы агентов не проверены: ${error.message}`); }
}

export async function runService({ env = process.env, platform = process.platform, runDir = defaultRunDir(), log = console.error, wait = waitForStop, timers = realTimers, hold = moveHold } = {}) {
  refuseOnWindows("panel/launch-all.ps1", platform);
  // Переезд данных остановил службу нарочно и поднимет её сам (метка «move», panel-stop-mark.mjs).
  const held = hold(env);
  if (held) { log(held.unfinished ? unfinishedMoveError(env).message : "идёт переезд каталогов агентов: служба поднимется по его окончании"); return; }
  securePrivateRoots(env, [runDir]);
  const lease = await acquirePosixLease(supervisorLeaseDigest(env), { runDir });
  if (!lease) { log("служба уже запущена"); return; }
  try {
    const service = createService({ env, log, timers });
    let stopped = false;
    const pending = new Set();
    let rotatedAt = 0;
    const loop = (async () => {
      while (!stopped && !service.quitting) {
        if (Date.now() - rotatedAt > 10 * 60_000) { rotatedAt = Date.now(); trimLogs(env, { log }); }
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
