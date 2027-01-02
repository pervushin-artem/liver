// Служба агентов для Linux и macOS (docs/ПЕРЕНОС.md): поднимает агентов без окон,
// перезапускает упавших, публикует снимок и исполняет команды веб-панели. Формат обмена —
// тот же, что у супервизора Windows (runtime/status.json, commands, results).
//   node console-core/service/service.mjs
//
// - Кого держать запущенным — решение владельца, оно на диске: агенты реестра — в
//   <каталог консоли>/service.json, секретарь — пока нет operator-stop.json в его каталоге
//   («в резерве», как на Windows). Перезапуск службы и машины его не меняет.
// - Агенты — отдельные процессы и переживают перезапуск службы (agent-process.mjs).
// - Решения прохода — чистые функции supervise-plan.mjs, факты для них и исполнение — supervise.mjs.
//   Здесь — сборка модулей службы, её такт и запуск.
// - Таймер с offline=start поднимает агента Claude, которого не держат запущенным. Упавшего
//   поднимают только правила перезапуска: иначе таймер обходил бы «падает раз за разом».
// - Сон (sleep.mjs): простаивающего агента служба мягко останавливает, а поднимает на
//   сообщение, к сроку задания и по команде. Кто спит, хранится на диске: сон переживает
//   перезапуск службы. Остановленный кнопкой агент Claude или Codex тоже спит, а принятая
//   до остановки работа его не поднимает (operator-stop.mjs). При выключенном сне спящий — «закрыт».
// - Будильник при сбое API будит агента общего режима в его лаунчере; служба показывает
//   «СБОЙ API 2/3» и сообщает владельцу о каждой попытке.
// - Долговечное расписание (durable-schedule.mjs): задания, которые агент Claude поставил
//   себе сам (CronCreate, ScheduleWakeup), служба раз в минуту снимает с транскрипта в
//   panel-schedule.json и к сроку поднимает спящего или набирает задание в консоль
//   простаивающего — как супервизор Windows, тем же файлом.

import { rmSync } from "node:fs";
import { join } from "node:path";

import { codeChangedAt } from "../agent-code.mjs";
import { agentMarker, reapMarked } from "../agent-reap.mjs";
import { statusPath } from "../agent-status.mjs";
import { sharedTranscriptPath } from "../durable-schedule.mjs";
import { ENGINES } from "../engines.mjs";
import { translator } from "../i18n.mjs";
import { refuseOnWindows, runLauncher, waitForStop } from "../launcher.mjs";
import { trimHeldLog } from "../log-file.mjs";
import { unfinishedMoveError } from "../move-pending.mjs";
import { moveHold } from "../panel-stop-mark.mjs";
import { consoleHome } from "../paths.mjs";
import { trimAgentLogs } from "../platform/agent-launch.mjs";
import { hasProcessMarkers } from "../platform/agent-processes.mjs";
import { createConsoles } from "../platform/consoles.mjs";
import { acquirePosixLease, defaultRunDir } from "../platform/posix-lease.mjs";
import { hasBackgroundWork, processMemoryMb } from "../platform/processes.mjs";
import { supervisorLeaseDigest } from "../platform/win-mutex.mjs";
import { securePrivateRoots } from "../private-dirs.mjs";
import { createProblemLog } from "../problem-log.mjs";
import { claudeProjectsRoot } from "../session-state.mjs";
import { apiBaseFromEnv } from "../telegram-api.mjs";
import { assertWired } from "../wiring.mjs";
import { createAgentActions } from "./agent-actions.mjs";
import { createAgentProcesses } from "./agent-process.mjs";
import { pendingWork, wakingWork } from "./agent-work.mjs";
import { createCommands } from "./commands.mjs";
import { createDecisions } from "./decisions.mjs";
import { createDueWork } from "./due-work.mjs";
import { activityOf, botToken, claimedPid, hasToken, isolationSelfCheckFailed, listFleet, registryProblem } from "./fleet.mjs";
import { createLockWatch } from "./lock-watch.mjs";
import { createNoticeLine } from "./notice.mjs";
import { createServicePause } from "./pause.mjs";
import { realModels, realProcesses, realTimers } from "./real.mjs";
import { createSleepWatch, pendingUpdates } from "./sleep.mjs";
import { createSnapshot } from "./snapshot.mjs";
import { createStartBarriers } from "./start-barriers.mjs";
import { createSupervise } from "./supervise.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке

// Настоящие процессы и таймеры живут в real.mjs; проверки берут их отсюда, как прежде.
export { realProcesses, realTimers } from "./real.mjs";

const TICK_MS = 1000;
const PUBLISH_MS = 5000;
const STOP_MS = 30_000;

export function createService({
  env = process.env, processes = realProcesses, fleet = () => listFleet({ env }), now = Date.now, log = console.error,
  tokenReady = (agent) => hasToken(agent, { env }), barriers = createStartBarriers({ env }), blocked = barriers.access, unisolated = barriers.isolation, selfCheckFailed = (agent) => isolationSelfCheckFailed(agent), claimed = (agent) => claimedPid(agent),
  typeInto = (name, text) => createConsoles().type(name, text), stopMs = STOP_MS, stopLimitMs = stopMs + 15_000, timers = realTimers, models = realModels,
  activity = (agent, pid) => activityOf(agent, pid, { now: now() }), pending = (agent) => pendingWork(agent, { env, now: now() }),
  waking = (agent) => wakingWork(agent, { env, now: now() }),
  memory = processMemoryMb, background = hasBackgroundWork, probe = (token) => pendingUpdates(token, { base: apiBaseFromEnv(env) }), token = (agent) => botToken(agent, { env }),
  pause = (ms) => new Promise((done) => setTimeout(done, ms)),
  transcriptOf = (agent) => sharedTranscriptPath(agent.stateDir, claudeProjectsRoot(env)), scheduleTimeZone,
  codeChanged = () => codeChangedAt({ env }), registry = () => registryProblem(env),
  // Уборка по метке — Linux и macOS (на Windows служба не работает, там задание лаунчера).
  reap = (agent) => (!hasProcessMarkers() ? null : reapMarked(agentMarker({ kind: agent.kind, id: agent.name }), { env, log })), pauseDeps = {},
} = {}) {
  const run = { quitting: false }; // служба выходит: новых подъёмов нет
  const restarts = new Map(); // key -> состояние перезапусков
  const busy = new Map(); // key -> очередь команд этого агента
  const watch = createSleepWatch({ now, probe, log });

  /** Команды и подъёмы одного агента идут строго по очереди, разных — не ждут друг друга. */
  function exclusive(agent, work) {
    const next = (busy.get(agent.key) ?? Promise.resolve()).catch(() => { /* сбой прежней работы назвал тот, кто её поставил */ }).then(work);
    busy.set(agent.key, next);
    const done = () => { if (busy.get(agent.key) === next) busy.delete(agent.key); };
    next.then(done, done);
    return next;
  }

  const noticeLine = createNoticeLine({ now });
  const { notify } = noticeLine;
  // Повторяющаяся неполадка — в журнал один раз (как Write-SupervisorProblem у Windows).
  // Журнал — по-русски, как все журналы; ключ словаря — тот же, что у супервизора Windows.
  const logText = translator("ru");
  const problems = createProblemLog(log);
  // Агент, чей процесс не найден, а замок экземпляра занят: запущен мимо панели.
  const locks = createLockWatch({ held: processes.agentLocked ?? null, now, onError: (error) => problems.report("agent-locks", "ps.log.agent_locks_failed", logText("ps.log.agent_locks_failed", { error: error.message })) });

  // --- сборка модулей ----------------------------------------------------------------------
  // Модуль берёт из service значения сразу, функции других модулей — при вызове (wiring.mjs).
  const service = {
    env, processes, fleet, now, log, tokenReady, blocked, unisolated, selfCheckFailed, typeInto, stopLimitMs, timers, models,
    activity, pending, waking, memory, background, token, transcriptOf, scheduleTimeZone, codeChanged, registry,
    run, restarts, busy, watch, exclusive, noticeLine, notify, logText, problems, locks,
    ...createDecisions({ wantedFile: join(consoleHome(env), "service.json"), now, watch, log }),
    ...createAgentProcesses({ env, processes, claimed, log, now, stopMs, pause, reap }),
  };
  const { pidOf } = service;
  const { stopAll, raiseForPause } = Object.assign(service, createAgentActions(service));
  // Пауза агентов (pause.mjs): останавливает как «Остановить всех», поднимает как «Запустить».
  const servicePause = service.servicePause = createServicePause({ env, now, log, notify, stopAll: (keys) => stopAll(fleet().filter((a) => !a.problem && (!keys || keys.has(a.key))), [], { byOwner: false }),
    start: (agent, due) => exclusive(agent, () => (due() ? raiseForPause(agent) : null)), release: (agent) => { if (agent.kind === "secretary") service.setWanted(agent, true); }, agentOf: (key) => fleet().find((a) => a.key === key && !a.problem), ...pauseDeps });
  for (const create of [createSupervise, createDueWork, createCommands, createSnapshot]) Object.assign(service, create(service));
  assertWired(service, "служба");
  const { supervise, syncTimers, injectStale, schedule, runSchedule, takeCommands, cleanResults, publish } = service;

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
    get quitting() { return run.quitting; },
    /** Новых подъёмов нет; начатые команды и остановки доводятся до конца. Агенты остаются работать. */
    async finish() {
      run.quitting = true;
      await Promise.allSettled([...busy.values()]);
    },
  };
}

// Журнал службы (service.log): в него пишет stdout службы, открытый с O_APPEND. Переименовать
// файл нельзя — служба продолжала бы писать в старый; поэтому копия в service.log.1 и обрезка
// (trimHeldLog). Так же — журналы, которые держит вывод агентов (agent-launch.mjs).
export function trimLogs(env = process.env, { log = () => {} } = {}) {
  trimHeldLog(join(consoleHome(env), "service.log"));
  try { for (const { stateDir } of listFleet({ env })) if (stateDir) trimAgentLogs(stateDir); } catch (error) { log(`журналы агентов не проверены: ${error.message}`); }
}

/** Служба целиком: одна на каталог консоли. Вторая сразу выходит — это не сбой. */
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
