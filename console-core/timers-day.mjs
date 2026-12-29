// Запуски таймеров за сутки (страница «Расписание» веб-панели): прошедшие — по истории,
// предстоящие — по расписанию. Часть таймеров панели (console-core/timers.mjs — корень,
// docs/ТАЙМЕРЫ.md).

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { isValidId } from "./ids.mjs";
import { HISTORY_KEEP, readHistory } from "./timers-events.mjs";
import { callerFromEnv, listTimers } from "./timers-ops.mjs";
import { computeNext, timerEnded } from "./timers-schedule.mjs";
import { timersDir } from "./timers-store.mjs";
import { resultText } from "./timers-text.mjs";

// --- запуски за день (страница «Расписание» веб-панели) ---------------------------
//
// Прошедшие запуски берутся из ИСТОРИИ, а не пересчитываются из расписания: из
// расписания видно, когда таймер должен был сработать, а не что случилось на деле
// (агент выключен, доставка сорвалась, сработал вручную). Предстоящие — из
// расписания, начиная с nextFireAt: именно этот срок исполнит планировщик.
// Одно срабатывание пишет в историю несколько строк с одним eventId («в очереди»,
// затем «доставлено» или «сбой») — в день оно попадает одной строкой с последним итогом.

/** Сколько предстоящих запусков одного таймера показывать за день: таймер «каждую минуту» не должен заслонить остальные. */
export const DAY_RUNS_PER_TIMER = 48;
/** Сколько ещё запусков cron досчитывать за пределом DAY_RUNS_PER_TIMER; дальше — «ещё 48+». */
export const DAY_RUNS_MORE_CAP = 48;

/** Начало и конец местных суток, в которые попадает `now`. */
export function localDay(now = new Date()) {
  const start = new Date(now.getTime());
  start.setHours(0, 0, 0, 0);
  const end = new Date(start.getTime());
  end.setDate(end.getDate() + 1);
  return { start, end };
}

/**
 * Запуски таймеров за сутки: прошедшие (по истории) и предстоящие (по расписанию).
 * @param timers   таймеры из timers.json
 * @param history  { [agentId]: строки истории в любом порядке }
 * @returns {{ runs: Array<{ at, timerId, agent, title, status, detail, manual }>, truncated: Array<{ timerId, agent, title, more, capped }> }}
 *   truncated.capped — запусков cron больше, чем more (досчитано до DAY_RUNS_MORE_CAP).
 *   status: delivered | queued | skipped | failed — прошедшие; upcoming — предстоящий; paused — предстоящий у таймера на паузе.
 */
export function dayRuns(timers, history, { now = new Date(), day = localDay(now), perTimer = DAY_RUNS_PER_TIMER, t = null, horizonMs = 0 } = {}) {
  const from = day.start.getTime();
  // horizonMs — предстоящие не до полуночи, а на столько вперёд от «сейчас» (страница
  // «Расписание» — на сутки: поздно вечером до полуночи почти пусто).
  const to = Math.max(day.end.getTime(), now.getTime() + horizonMs);
  const byId = new Map(timers.map((t) => [t.id, t]));
  const runs = [];
  const truncated = [];

  // Прошедшие: по одной строке на срабатывание, итог — самая поздняя запись.
  const past = new Map();
  for (const [agent, lines] of Object.entries(history ?? {})) {
    for (const line of Array.isArray(lines) ? lines : []) {
      if (!line || line.status === "finished") continue;
      const at = Date.parse(line.scheduledFor ?? line.at);
      const recorded = Date.parse(line.at);
      if (!Number.isFinite(at) || at < from || at >= to) continue;
      const key = line.eventId ? `${agent}|${line.eventId}` : `${agent}|${line.timerId}|${line.at}|${line.status}`;
      const seen = past.get(key);
      if (seen && seen.recorded > recorded) continue;
      past.set(key, {
        recorded, at: new Date(at).toISOString(), timerId: String(line.timerId ?? ""), agent,
        title: String(line.title ?? byId.get(line.timerId)?.title ?? ""), status: String(line.status ?? ""),
        detail: t ? resultText(line, t) : String(line.detail ?? ""), manual: line.manual === true,
      });
    }
  }
  for (const { recorded, ...run } of past.values()) runs.push(run);

  // Предстоящие: от nextFireAt (просроченный срок — тоже предстоящий: его исполнит следующий обход).
  for (const timer of timers) {
    if (timerEnded(timer, now)) continue;
    const until = timer.until ? Date.parse(timer.until) : Infinity;
    let next = Date.parse(timer.nextFireAt);
    if (!timer.enabled) {
      // Таймер на паузе: при возобновлении срок считается от «сейчас» — показываем, что пропадёт сегодня.
      try { next = computeNext(timer.schedule, now).getTime(); } catch { continue; }
    }
    if (!Number.isFinite(next)) continue;
    const status = timer.enabled ? "upcoming" : "paused";
    const last = Math.min(to - 1, until);
    // Просроченный срок до начала суток не показывается: следующий — от начала суток.
    if (next < from) { try { next = computeNext(timer.schedule, new Date(from - 1)).getTime(); } catch { continue; } }
    let count = 0;
    while (next <= last && count < perTimer) {
      runs.push({ at: new Date(next).toISOString(), timerId: timer.id, agent: timer.agent, title: timer.title, status, detail: "", manual: false });
      count += 1;
      let following;
      try { following = computeNext(timer.schedule, new Date(next)).getTime(); } catch { following = NaN; }
      next = following > next ? following : NaN;
    }
    // Сколько ещё не показано — без перебора до конца суток: таймер «каждую минуту» иначе
    // считал бы 1440 сроков, а 50 таких в Нью-Йорке держали страницу 48 секунд (28.12.2026).
    // Интервал — арифметикой по сетке; cron — перебором не дальше DAY_RUNS_MORE_CAP, а
    // больше — «ещё 48+» (capped).
    let more = 0;
    let capped = false;
    if (count === perTimer && next <= last) {
      if (timer.schedule?.kind === "interval") more = Math.floor((last - next) / (timer.schedule.everyMinutes * 60_000)) + 1;
      else {
        while (next <= last && more < DAY_RUNS_MORE_CAP) {
          more += 1;
          let following;
          try { following = computeNext(timer.schedule, new Date(next)).getTime(); } catch { following = NaN; }
          next = following > next ? following : NaN;
        }
        capped = more === DAY_RUNS_MORE_CAP && next <= last;
      }
    }
    if (more) truncated.push({ timerId: timer.id, agent: timer.agent, title: timer.title, more, capped });
  }
  runs.sort((a, b) => a.at.localeCompare(b.at) || a.agent.localeCompare(b.agent) || a.title.localeCompare(b.title));
  return { runs, truncated };
}

/** dayRuns по живым файлам: таймеры и история каждого агента, у которого они есть. */
// t — переводчик веб-панели для detail прошедших запусков (как в readHistory).
export function readDayRuns({ env = process.env, caller = callerFromEnv(env), now = new Date(), t = null, horizonMs = 0 } = {}) {
  const timers = listTimers({ env, caller });
  const agents = new Set(timers.map((t) => t.agent));
  const dir = join(timersDir(env), "history");
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const id = name.replace(/\.jsonl$/, "");
      if (name.endsWith(".jsonl") && isValidId(id) && (caller.kind !== "agent" || id === caller.agentId)) agents.add(id);
    }
  }
  const history = Object.fromEntries([...agents].map((id) => [id, readHistory(id, { env, limit: HISTORY_KEEP * 2 })]));
  const day = localDay(now);
  const end = new Date(Math.max(day.end.getTime(), now.getTime() + horizonMs));
  return { now: now.toISOString(), dayStart: day.start.toISOString(), dayEnd: end.toISOString(), ...dayRuns(timers, history, { now, day, t, horizonMs }) };
}
