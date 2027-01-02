// Решатель службы агентов Windows: по снимку процессов и файлам агентов — состояние каждой строки и
// что с ней делать (сон, пробуждение, подъём упавшего, расписание, таймеры). Правила — те же модули,
// что у службы Linux и macOS (service.mjs): поиск агентов, факты общего режима, лестница rowState,
// planSleep, restart-policy.mjs, расписание. Здесь — только сбор фактов для них в мире Windows.
//
// Ничего не исполняет и ничего не меняет: файлов не пишет, программ не запускает, в сеть не ходит.
// Исполняет супервизор PowerShell (panel/supervisor-shadow.ps1); о сделанном он сообщает в следующем
// запросе (done), и память решателя идёт за ним. Протокол — docs/АРХИТЕКТУРА.md, «Решатель Windows».
//
// То, что знает только супервизор, приходит в запросе: снимок процессов, замки экземпляров
// (мьютексы Windows), кого он только что запустил, кого держит пауза, итог проб Telegram.

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { agentCodeFile } from "../agent-code.mjs";
import { createAgentSearch, readHolder, readPidFile } from "../agent-search.mjs";
import { createClaudeFacts } from "../claude-shared-facts.mjs";
import { readStore, sharedSessionId, sweepSchedules } from "../durable-schedule.mjs";
import { routerStatusPath } from "../engines.mjs";
import { readJsonOrDefault } from "../fsutil.mjs";
import { codexChannelsRoot } from "../paths.mjs";
import { indexSnapshot, workingDescendantsIn } from "../platform/processes.mjs";
import { stoppedAt } from "../operator-stop.mjs";
import { claudeProjectsRoot } from "../session-state.mjs";
import { SUPERVISOR_POLICY } from "../supervisor-policy.mjs";
import { createTranscriptFinder } from "../transcript-activity.mjs";
import { limitUntil } from "../usage-limit.mjs";
import { pendingWork, wakingWork } from "./agent-work.mjs";
import { activityFrom, activityOf, harnessOf, hasToken, isolationSelfCheckFailed, listFleet, pathEngineOf, secretaryLastActivity } from "./fleet.mjs";
import { decideRestart, isSteady, newRestartState, noteRestartAttempt, restartDueAt } from "./restart-policy.mjs";
import { createSleepWatch } from "./sleep.mjs";
import { createStartBarriers } from "./start-barriers.mjs";
import { planSleep, rowState, sleepLimitMs } from "./supervise-plan.mjs";
import { typesTimerInto } from "./timer-input.mjs";

const ROUTER_FRESH_MS = SUPERVISOR_POLICY.router.freshSeconds * 1000;
/** Сколько до сна остаётся, когда занятость спрашивают на каждом проходе: прошлый проход уже знает ответ. */
const SLEEP_NEAR_MS = 30_000;
/** Во сколько могут разойтись сроки сна у двух сторон, не будучи разными решениями. */
const SLEEP_SLACK_MS = 20_000;
const idOf = (key) => key.slice(key.indexOf(":") + 1);
const timeOf = (iso) => { const at = Date.parse(iso ?? ""); return Number.isFinite(at) ? at : null; };
const mtimeOf = (file) => { try { return statSync(file).mtimeMs; } catch { return null; } }; // файла ещё нет — и времени нет

/**
 * Агенты Codex старой схемы: каталог с agent.json, которого нет в реестре (их поднимает только
 * супервизор Windows, Get-CodexBotsFromConfig). Изоляции по реестру у них нет.
 */
function legacyCodexAgents(env, known) {
  const root = codexChannelsRoot(env);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !known.has(entry.name.toLowerCase())).flatMap(({ name }) => {
    const settings = readJsonOrDefault(join(root, name, "agent.json"));
    if (!settings || settings.enabled === false) return [];
    return [{ key: `codex:${name}`, kind: "codex", name, enabled: true, stateDir: join(root, name), problem: null, checks: [{ kind: "codex", id: name }], shared: false, perChat: false, unsupported: false }];
  });
}

/** Решатель с памятью между проходами; pass(запрос) → ответ. Время — только из запроса (at). */
export function createWindowsDecider({ env = process.env } = {}) {
  let at = 0;
  const now = () => at;
  const processes = new Map(); // номер → строка снимка; супервизор присылает разницу
  let index = indexSnapshot([]);
  let search = createAgentSearch(index);
  const findTranscript = createTranscriptFinder({ projectsRoot: claudeProjectsRoot(env) });
  const claude = createClaudeFacts({ env, now, find: findTranscript });
  const watch = createSleepWatch({ now, probe: () => 0 }); // пробы Telegram — у супервизора
  const barriers = createStartBarriers({ env });
  const restarts = new Map(); // агент → память подъёмов: упавшего секретаря, лежащего с принятой работой
  let last = null; // прошлый проход: Map ключ → строка, и его указатели снимка

  function takeProcesses({ all, add = [], gone = [] }) {
    if (all) processes.clear();
    for (const pid of gone) processes.delete(pid);
    for (const [pid, ppid, created, name, command] of all ?? add) processes.set(pid, { pid, ppid, created, name, command });
    if (!all && !add.length && !gone.length) return;
    index = indexSnapshot(processes.values());
    search = createAgentSearch(index);
  }

  /** Память супервизора — новому решателю: отсчёты продолжаются, а не начинаются заново. */
  function remember(memory) {
    for (const [key, saved] of Object.entries(memory)) {
      if (saved.idleSince) watch.restore(key, { since: saved.idleSince, startedAt: saved.startedAt });
      if (saved.lostSince) claude.restore(idOf(key), { lostSince: saved.lostSince });
      if (saved.restart) restarts.set(key, { ...newRestartState(), ...saved.restart });
    }
  }

  const working = (row, where) => workingDescendantsIn(where, row.pid, 1).length > 0;
  /** Чем занят простаивающий: принятой работой, фоновым процессом или ничем (null). */
  const workOf = (row) => (pendingWork(row.agent, { env, now: at }) ? "pending" : working(row, index) ? "background" : null);

  function lookClaude(agent, row) {
    const status = readJsonOrDefault(routerStatusPath(agent.stateDir, pathEngineOf(agent)));
    const fresh = at - Date.parse(status?.updatedAt) < ROUTER_FRESH_MS;
    const { sessions, primary, channel } = search.claude({
      id: agent.name, dir: agent.stateDir, plugin: readPidFile(join(agent.stateDir, "bot.pid")), routerPid: fresh ? status.pid : 0, holder: readHolder(agent.stateDir),
    });
    const heard = channel && Boolean(primary?.router);
    const startedAt = primary?.process.created ?? null;
    const seen = claude.look({ agentId: agent.name, sessionId: heard ? null : sharedSessionId(agent.stateDir), startedAt, channel: primary ? channel : true });
    row.lastActivity = seen.lastMessageAt;
    row.helpers = seen.helpers;
    if (!primary) return;
    // Режим — тот, в котором агент запущен: в реестре его могли сменить, пока он работает.
    row.agent = { ...agent, shared: !primary.router };
    Object.assign(row, { pid: primary.process.pid, pids: sessions.map((session) => session.process.pid), startedAt, channel, tab: primary.inTab });
    const lost = ["no-channel", "trust-prompt"].includes(seen.state);
    const chats = primary.router ? activityFrom(row.agent, row.pid, { router: status }, { now: at }) : null;
    row.state = sessions.length > 1 ? "duplicate" : lost || !chats ? seen.state : chats.state;
    if (row.state === "limit") row.limitUntil = timeOf(chats ? chats.limit?.until : limitUntil(seen.limit, at));
    if (heard) row.lastActivity = timeOf(chats.lastActivity);
  }

  function lookBridge(agent, row) {
    const runtime = join(agent.stateDir, "state");
    const found = search.codex({ id: agent.name, dir: agent.stateDir, bridge: readPidFile(join(runtime, "bridge.pid")), holder: readHolder(agent.stateDir) });
    row.lastActivity = mtimeOf(join(runtime, "state.json"));
    if (!found) return;
    Object.assign(row, { pid: found.process.pid, pids: [found.process.pid], startedAt: found.process.created, channel: true });
    const seen = activityOf(agent, row.pid, { now: at });
    row.state = seen.state;
    row.limitUntil = timeOf(seen.limit?.until);
    if (seen.chats) row.lastActivity = timeOf(seen.lastActivity);
  }

  function lookSecretary(agent, row) {
    const { primary, copies } = search.secretary({ dir: agent.stateDir, bridge: readPidFile(join(agent.stateDir, "bridge.pid")), holder: readHolder(agent.stateDir) });
    row.lastActivity = timeOf(secretaryLastActivity(agent.stateDir));
    if (!primary) return;
    Object.assign(row, { pid: primary.process.pid, pids: copies.map((copy) => copy.process.pid), startedAt: primary.process.created, channel: true });
    row.state = copies.length > 1 ? "duplicate" : "online";
  }

  /**
   * Лежащий Claude или Codex, которого ждёт работа: первый подъём — сразу, дальше — выдержка и предел
   * правил перезапуска, как у службы. Работы больше нет (или её удерживает решение человека) — счёт забыт; у
   * поднятого ради сообщения — падение засчитано, а поднимет его следующее (Update-RaiseFall).
   */
  function lookRaised(agent, row, wake, work) {
    const lying = ["sleeping", "sleep-probe-failed", "closed"].includes(row.state);
    const memory = restarts.get(agent.key);
    if (wake && (!memory || decideRestart(memory, { alive: false, now: at }) === "restart")) row.wake = wake;
    if (!memory) return;
    if (memory.message && lying && (work === "none" || work === "unknown")) decideRestart(memory, { alive: false, now: at });
    const gaveUp = memory.gaveUpAt !== null;
    if (work === "none" && !(memory.message && (gaveUp || memory.attempts.length))) { restarts.delete(agent.key); return; }
    // Поднимали, а он снова лежит: не «спит», а упал.
    if (!lying || !(gaveUp || (memory.attempts.length && memory.downSince !== null))) return;
    row.state = gaveUp ? "crash-loop" : "crashed";
    row.restartAt = restartDueAt(memory);
  }

  /** Лежащий: та же лестница, что у службы. Лежащий агент Claude или Codex на Windows всегда спит. */
  function lookDown(agent, row, known, sleepEnabled) {
    const secretary = agent.kind === "secretary";
    const wanted = secretary ? stoppedAt(agent) === null : true;
    let work; // спрошено, только когда ступень дошла
    const { state, wake } = rowState({
      alive: false, lockHeld: known.manual, kind: agent.kind, enabled: agent.enabled, unsupported: false,
      get accessBlocked() { return barriers.access(agent); },
      get isolationBlocked() { return barriers.isolation(agent) || isolationSelfCheckFailed(agent); },
      get tokenReady() { return !known.noToken && hasToken(agent, { env }); },
      wanted, busy: known.launching, paused: known.paused, sleeping: !secretary, sleepEnabled,
      get pendingWork() { work = wakingWork(agent, { env, now: at }); return work === "work" || work === "due"; },
      probe: known.probeFailed ? "failed" : "sleep", quitting: false,
    });
    row.state = state;
    if (!secretary) {
      // Поднимает супервизор: пока он этого не сделал, агент по-прежнему спит.
      if (wake) row.state = !sleepEnabled ? "closed" : known.probeFailed ? "sleep-probe-failed" : "sleeping";
      lookRaised(agent, row, wake, work);
      return;
    }
    if (!wanted) restarts.delete(agent.key);
    if (state !== "down") return;
    const memory = restarts.get(agent.key) ?? newRestartState();
    restarts.set(agent.key, memory);
    decideRestart(memory, { alive: false, now: at });
    row.state = memory.gaveUpAt === null ? "crashed" : "crash-loop";
    row.restartAt = restartDueAt(memory);
  }

  function look(agent, known, sleepEnabled) {
    const row = { agent, state: "closed", pid: 0, pids: [], startedAt: null, channel: false, tab: true, lastActivity: null, limitUntil: null };
    if (agent.problem) return row;
    try {
      if (agent.kind === "secretary") lookSecretary(agent, row);
      else if (harnessOf(agent) === "claude") lookClaude(agent, row);
      else lookBridge(agent, row);
      if (!row.pid) lookDown(agent, row, known, sleepEnabled);
      else if (restarts.has(agent.key)) {
        const memory = restarts.get(agent.key);
        decideRestart(memory, { alive: true, now: at });
        if (memory.message && memory.gaveUpAt === null && isSteady(memory, at)) restarts.delete(agent.key);
      }
    } catch (error) {
      // Сбой одного агента других не касается; текст ошибки мог бы нести путь — наружу только её вид.
      Object.assign(row, { state: "unknown", error: String(error.code ?? error.name) });
    }
    return row;
  }

  /**
   * Кто и когда уснёт. Дошёл до срока, но занят (фоновая или принятая работа) — отсчёт заново, как у службы.
   * work — чем занят тот, кому пора или вот-вот: по нему судят сон, который супервизор исполнит до
   * следующего прохода.
   */
  function sleepOf(rows, sleepEnabled) {
    const live = rows.filter((row) => row.pid && !row.error);
    const codeChangedAt = readJsonOrDefault(agentCodeFile(env))?.changedAt ?? null;
    const wanted = new Set(live.filter(({ agent }) => agent.enabled).map(({ agent }) => agent.key));
    const due = new Set(planSleep(live, watch, { decisions: { wanted, sleeping: new Set(), sleepEnabled }, busy: () => false, quitting: false, codeChangedAt }));
    const sleepAt = (row) => { const since = watch.idleSince(row.agent.key); return since === null ? null : since + sleepLimitMs(row, codeChangedAt); };
    for (const row of live) {
      const when = sleepAt(row);
      if (when === null) continue;
      if (when - at <= SLEEP_NEAR_MS) row.work = workOf(row);
      if (row.work && due.has(row)) watch.resetIdle(row.agent.key);
      row.sleepAt = sleepAt(row);
    }
  }

  // Разовые решения супервизора — по строкам прошлого прохода: по ним он их и принимал.
  const lastRow = (id) => [...last.rows.values()].find((row) => row.agent.name === id && row.agent.kind !== "secretary");

  /**
   * Что подошло по расписанию на момент request.at. ran — уже отправленное с тех пор: отметка о
   * выполнении легла раньше, чем решатель прочитал копию.
   */
  function scheduleOf(request) {
    const agents = [...last.rows.values()].filter((row) => harnessOf(row.agent) === "claude" && row.agent.shared && row.agent.enabled && !row.agent.problem && !row.error).map((row) => ({
      key: row.agent.key, dir: row.agent.stateDir, transcript: findTranscript(sharedSessionId(row.agent.stateDir)) ?? "",
      processStart: row.startedAt === null ? null : new Date(row.startedAt).toISOString(), startUnknown: row.state === "manual" || (row.pid > 0 && row.startedAt === null),
    }));
    const answers = sweepSchedules(agents, { now: request.at, timeZone: request.timeZone, save: false });
    return answers.map((answer, i) => ({ key: agents[i].key, due: answer.firable.map((job) => job.id),
      ran: readStore(answer.dir).filter((job) => Date.parse(job.LastRunAt) >= request.at).map((job) => job.Id) })).filter(({ due, ran }) => due.length || ran.length);
  }

  /** Что сделать по ответу демона таймеров: поднять, снять просьбу, отметить набранное, набрать. */
  function timersOf({ requests = [], stale = [] }) {
    const actions = requests.map((id) => {
      const row = lastRow(id);
      return { agent: id, do: !row || !row.agent.enabled || row.agent.problem || row.pid || row.state === "manual" ? "clear" : "start" };
    });
    for (const item of stale) {
      if (item.typed) actions.push({ agent: item.agent, do: "mark" });
      if (item.waiting && typesTimerInto(lastRow(item.agent))) actions.push({ agent: item.agent, do: "inject" });
    }
    return actions;
  }

  /**
   * Супервизор усыпил агента в момент when — верно ли: по строке и снимку прохода ДО остановки (остановленного в
   * новом снимке может уже не быть). Ответ — чем агент был занят, early — ему ещё не было пора, null — верно.
   */
  function sleptWrongly(key, when, before) {
    const was = before?.rows.get(key);
    if (!was?.pid) return null;
    if (was.work) return was.work;
    if (working(was, before.index)) return "background";
    return was.sleepAt && was.sleepAt <= when + SLEEP_SLACK_MS ? null : "early";
  }

  function pass(request) {
    at = request.at;
    const before = last;
    const decisions = before ? { schedule: request.schedule ? scheduleOf(request.schedule) : null, timers: request.timers ? timersOf(request.timers) : null } : {};
    takeProcesses(request.processes);
    if (request.memory) remember(request.memory);
    const fleet = listFleet({ env, consoles: () => true });
    fleet.push(...legacyCodexAgents(env, new Set(fleet.filter((agent) => harnessOf(agent) === "codex").map((agent) => agent.name.toLowerCase()))));
    const present = new Set(fleet.map((agent) => agent.key));
    for (const key of before?.rows.keys() ?? []) if (!present.has(key)) { watch.forget(key); restarts.delete(key); claude.forget(idOf(key)); }
    for (const { do: what, key, at: when } of request.done ?? []) {
      if (what === "reset") restarts.delete(key); // решил человек или погасила сама панель: счёт подъёмов — заново
      if (what !== "restart" && what !== "message") continue;
      if (!restarts.has(key)) restarts.set(key, { ...newRestartState(), downSince: when });
      if (what === "message") restarts.get(key).message = true;
      noteRestartAttempt(restarts.get(key), when);
    }
    const rows = new Map(fleet.map((agent) => [agent.key, look(agent, request.agents?.[agent.key] ?? {}, request.sleepEnabled)]));
    const slept = (request.done ?? []).filter((item) => item.do === "sleep").map(({ key, at: when }) => ({ key, work: sleptWrongly(key, when, before) }));
    for (const { key } of slept) watch.resetIdle(key);
    sleepOf([...rows.values()], request.sleepEnabled);
    last = { rows, index };
    return {
      id: request.id, ...decisions, slept,
      rows: [...rows.values()].map(({ agent, state, pid, pids, channel, tab, lastActivity, limitUntil: until, sleepAt, wake, restartAt, error, helpers }) => ({
        key: agent.key, state, pid, copies: pids.length, channel, tab, lastActivity: lastActivity && Math.round(lastActivity), limitUntil: until,
        sleepAt: sleepAt && Math.round(sleepAt), wake, restartAt: restartAt ?? undefined, error,
        // Супервизор строит по ответу свои строки: ему нужны и сами процессы.
        ...(request.forRows ? { pids, router: pid > 0 && harnessOf(agent) === "claude" && !agent.shared, helpers: Boolean(helpers) } : {}),
      })),
    };
  }

  return { pass };
}
