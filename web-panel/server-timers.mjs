// Таймеры в веб-панели (console-core/timers.mjs): вид для страницы, живой пример расписания,
// маршруты /api/timers и /api/agents/<id>/timers.

import {
  addTimer, agentWhere, computeNext, deleteTimer, fireNow, localizeResult, listTimers, readDaemon, readDayRuns, readHistory, readListener,
  resolveAgent, scheduleFromInput, sleepersOnce, timerEnded, updateTimer, validateSchedule,
} from "../console-core/timers.mjs";
import { scheduleRaw, scheduleWords } from "../console-core/schedule-text.mjs";
import { TextError, messageOf, panelTranslator } from "../console-core/i18n.mjs";
import { OPERATOR } from "./server-context.mjs";
import { HttpError } from "./server-errors.mjs";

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

/**
 * Таймеры для страницы. К самому таймеру — имя агента и проекта, расписание словами
 * (scheduleText) и как хранится (scheduleRaw, для «Подробнее»), состояние state:
 * on | paused | ended | agent_off | agent_gone, запущен ли агент сейчас (agentRunning, agentAsleep)
 * и последний настоящий запуск lastRun — итог «закончился» запуском не считается, вместо него
 * прошлый запуск из истории. Закончился — по сроку окончания, а не по итогу (timerEnded).
 * config — реестр, прочитанный один раз на все таймеры.
 */
export function timerViews(timers, { env = process.env, t, config, now = new Date() }) {
  const agents = new Map();
  const histories = new Map();
  const sleepers = sleepersOnce(env, now);
  const projects = new Map((config?.projects ?? []).map((p) => [p.id, p]));
  const agentOf = (id) => {
    if (!agents.has(id)) {
      const agent = resolveAgent(id, env, { config });
      agents.set(id, { agent, where: agent ? agentWhere(agent, { env, now, sleepers }) : null });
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
function timerPreview(body, t, now = new Date()) {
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

/** requireInstructing — указание агенту под кодом 2FA (server-guard.mjs). */
export function createTimers({ env, tr, loadOrEmpty, findAgent }, { requireInstructing }) {
  const timerViewsOf = (list) => timerViews(list, { env, t: panelTranslator(env), config: loadOrEmpty() });

  function timersOrError() {
    try { return { timers: listTimers({ env, caller: OPERATOR }), error: null }; }
    catch (error) { return { timers: [], error: messageOf(error, panelTranslator(env)) }; }
  }

  const routes = [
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
  ];

  return { timersOrError, routes };
}
