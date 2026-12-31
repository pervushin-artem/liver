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
import { readStore, sharedSessionId, sharedTranscriptPath, sweepSchedules } from "../durable-schedule.mjs";
import { routerStatusPath } from "../engines.mjs";
import { readJsonOrDefault } from "../fsutil.mjs";
import { codexChannelsRoot } from "../paths.mjs";
import { indexSnapshot, workingDescendantsIn } from "../platform/processes.mjs";
import { claudeProjectsRoot } from "../session-state.mjs";
import { SUPERVISOR_POLICY } from "../supervisor-policy.mjs";
import { limitUntil } from "../usage-limit.mjs";
import { accessBlocked, activityFrom, activityOf, harnessOf, hasToken, isolationBlocked, isolationSelfCheckFailed, listFleet, pathEngineOf, pendingWork, secretaryLastActivity } from "./fleet.mjs";
import { decideRestart, newRestartState, noteRestartAttempt, restartDueAt } from "./restart-policy.mjs";
import { createSleepWatch } from "./sleep.mjs";
import { planSleep, rowState, sleepLimitMs } from "./supervise-plan.mjs";
import { typesTimerInto } from "./timer-input.mjs";

const ROUTER_FRESH_MS = SUPERVISOR_POLICY.router.freshSeconds * 1000;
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
  const claude = createClaudeFacts({ env, now });
  const watch = createSleepWatch({ now, probe: () => 0 }); // пробы Telegram — у супервизора
  const restarts = new Map(); // секретарь → память подъёмов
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

  /** Лежащий: та же лестница, что у службы. Лежащий агент Claude или Codex на Windows всегда спит. */
  function lookDown(agent, row, known, sleepEnabled) {
    const secretary = agent.kind === "secretary";
    const wanted = secretary ? !existsSync(join(agent.stateDir, "operator-stop.json")) : true;
    const { state, wake } = rowState({
      alive: false, lockHeld: known.manual, kind: agent.kind, enabled: agent.enabled, unsupported: false,
      get accessBlocked() { return accessBlocked(agent, { env }); },
      get isolationBlocked() { return isolationBlocked(agent, { env }) || isolationSelfCheckFailed(agent); },
      get tokenReady() { return hasToken(agent, { env }); },
      wanted, busy: known.launching, paused: known.paused, sleeping: !secretary, sleepEnabled,
      get pendingWork() { return pendingWork(agent, { env, now: at }); },
      probe: known.probeFailed ? "failed" : "sleep", quitting: false,
    });
    row.state = state;
    // Поднимает супервизор: пока он этого не сделал, агент по-прежнему спит.
    if (wake) Object.assign(row, { wake, state: !sleepEnabled ? "closed" : known.probeFailed ? "sleep-probe-failed" : "sleeping" });
    if (!secretary) return;
    if (!wanted) restarts.delete(agent.key);
    if (state !== "down") return;
    const memory = restarts.get(agent.key) ?? newRestartState();
    restarts.set(agent.key, memory);
    row.state = decideRestart(memory, { alive: false, now: at }) === "gave-up" ? "crash-loop" : "crashed";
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
      else if (restarts.has(agent.key)) decideRestart(restarts.get(agent.key), { alive: true, now: at });
    } catch (error) {
      // Сбой одного агента других не касается; текст ошибки мог бы нести путь — наружу только её вид.
      Object.assign(row, { state: "unknown", error: String(error.code ?? error.name) });
    }
    return row;
  }

  /** Кто и когда уснёт. Дошёл до срока, но занят (фоновая или принятая работа) — отсчёт заново, как у службы. */
  function sleepOf(rows, sleepEnabled) {
    const live = rows.filter((row) => row.pid && !row.error);
    const codeChangedAt = readJsonOrDefault(agentCodeFile(env))?.changedAt ?? null;
    const wanted = new Set(live.filter(({ agent }) => agent.enabled).map(({ agent }) => agent.key));
    for (const row of planSleep(live, watch, { decisions: { wanted, sleeping: new Set(), sleepEnabled }, busy: () => false, quitting: false, codeChangedAt })) {
      row.work = pendingWork(row.agent, { env, now: at }) ? "pending" : working(row, index) ? "background" : null;
      if (row.work) watch.resetIdle(row.agent.key);
    }
    for (const row of live) {
      const since = watch.idleSince(row.agent.key);
      if (since !== null) row.sleepAt = since + sleepLimitMs(row, codeChangedAt);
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
      key: row.agent.key, dir: row.agent.stateDir, transcript: sharedTranscriptPath(row.agent.stateDir, claudeProjectsRoot(env)) ?? "",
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

  /** Супервизор усыпил агента: занят ли он был фоновой или принятой работой — и до, и после. */
  function sleptWhileWorking(key, rows, before) {
    const was = before?.rows.get(key);
    const is = rows.get(key);
    if (!was?.pid || is?.pid !== was.pid) return null;
    if (pendingWork(is.agent, { env, now: at })) return "pending";
    return working(was, before.index) && working(is, index) ? "background" : null;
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
      if (what !== "restart") continue;
      if (!restarts.has(key)) restarts.set(key, { ...newRestartState(), downSince: when });
      noteRestartAttempt(restarts.get(key), when);
    }
    const rows = new Map(fleet.map((agent) => [agent.key, look(agent, request.agents?.[agent.key] ?? {}, request.sleepEnabled)]));
    const slept = (request.done ?? []).filter((item) => item.do === "sleep").map(({ key }) => ({ key, work: sleptWhileWorking(key, rows, before) }));
    for (const { key } of slept) watch.resetIdle(key);
    sleepOf([...rows.values()], request.sleepEnabled);
    last = { rows, index };
    return {
      v: 1, id: request.id, ...decisions, slept,
      rows: [...rows.values()].map(({ agent, state, pid, pids, channel, tab, lastActivity, limitUntil: until, sleepAt, work, wake, restartAt, error }) => ({
        key: agent.key, state, pid, copies: pids.length, channel, tab, lastActivity: lastActivity && Math.round(lastActivity), limitUntil: until,
        sleepAt: sleepAt && Math.round(sleepAt), work: work ?? undefined, wake, restartAt: restartAt ?? undefined, error,
      })),
    };
  }

  return { pass };
}
