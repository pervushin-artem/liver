// Расписание таймера: разбор интервала и времени, проверка пределов, следующий срок,
// «закончился», расписание словами. Часть таймеров панели (console-core/timers.mjs —
// корень, docs/ТАЙМЕРЫ.md).

import { nextRun } from "./cron-schedule.mjs";
import { TextError } from "./i18n.mjs";
import { ru } from "./timers-text.mjs";

// Пределы для таймеров, которые агент заводит сам: без них ошибка агента («каждую
// минуту») превращается в бесконечный расход подписки.
export const AGENT_LIMITS = { minEveryMinutes: 5, maxTimers: 20, maxPromptLength: 4000 };
export const OPERATOR_LIMITS = { minEveryMinutes: 1, maxTimers: 200, maxPromptLength: 20000 };
const MAX_EVERY_MINUTES = 366 * 24 * 60;

// --- расписание -------------------------------------------------------------------

/** «90», «90m», «2h», «1d», «1h30m» → минуты. */
export function parseEvery(text) {
  const value = String(text ?? "").trim().toLowerCase();
  if (/^\d+$/.test(value)) return Number(value);
  const re = /(\d+)\s*(мин|d|h|m|д|ч|м)/g;
  let total = 0; let consumed = "";
  for (const m of value.matchAll(re)) {
    const n = Number(m[1]);
    total += /^[dд]/.test(m[2]) ? n * 1440 : /^[hч]/.test(m[2]) ? n * 60 : n;
    consumed += m[0];
  }
  if (!total || consumed.replace(/\s/g, "") !== value.replace(/\s/g, "")) throw new TextError("timer.error.bad_interval", { text });
  return total;
}

function localTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

// errorKey — ключ ошибки «<поле>: не дата «{value}»» (timer.error.bad_time и т. п.).
export function isoOrNull(value, errorKey) {
  if (value === null || value === undefined || value === "" || value === "none") return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new TextError(errorKey, { value: String(value) });
  return d.toISOString();
}

/** «09:30» сегодня/завтра в местном времени или ISO-дата. */
export function parseMoment(text, now = new Date()) {
  const value = String(text ?? "").trim();
  const hm = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (hm) {
    const d = new Date(now.getTime());
    d.setHours(Number(hm[1]), Number(hm[2]), 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d.toISOString();
  }
  return isoOrNull(value, "timer.error.bad_time");
}

/** Расписание из полей формы: { every: "1h", first? } или { cron: "0 9 * * *", tz? }. */
export function scheduleFromInput({ every, cron, tz, first } = {}, now = new Date()) {
  const hasEvery = every !== undefined && every !== null && String(every).trim() !== "";
  const hasCron = cron !== undefined && cron !== null && String(cron).trim() !== "";
  if (hasEvery === hasCron) throw new TextError("timer.error.every_or_cron");
  if (hasEvery) return { kind: "interval", everyMinutes: parseEvery(every), anchor: first ? parseMoment(first, now) : null };
  return { kind: "cron", expression: String(cron).trim(), timeZone: tz ? String(tz) : undefined };
}

export function validateSchedule(schedule, limits = OPERATOR_LIMITS) {
  if (!schedule || typeof schedule !== "object") throw new TextError("timer.error.no_schedule");
  if (schedule.kind === "interval") {
    const every = Number(schedule.everyMinutes);
    if (!Number.isInteger(every) || every < limits.minEveryMinutes || every > MAX_EVERY_MINUTES) {
      throw new TextError("timer.error.interval_range", { min: limits.minEveryMinutes, max: MAX_EVERY_MINUTES });
    }
    return { kind: "interval", everyMinutes: every, anchor: isoOrNull(schedule.anchor, "timer.error.bad_anchor") };
  }
  if (schedule.kind === "cron") {
    const expression = String(schedule.expression ?? "").trim();
    const timeZone = String(schedule.timeZone || localTimeZone());
    nextRun(expression, timeZone, new Date());   // бросит понятную ошибку
    if (limits.minEveryMinutes > 1) {
      // Агенту cron «каждую минуту» не даём тем же пределом, что и интервал.
      const a = nextRun(expression, timeZone, new Date());
      const b = nextRun(expression, timeZone, a);
      if (b.getTime() - a.getTime() < limits.minEveryMinutes * 60_000) throw new TextError("timer.error.too_frequent", { min: limits.minEveryMinutes });
    }
    return { kind: "cron", expression, timeZone };
  }
  throw new TextError("timer.error.bad_kind");
}

/**
 * Таймер закончился: срок окончания прошёл или следующий запуск уже после него. Решает по
 * `until`, а не по итогу «закончился»: ручной запуск переписывает итог, и закончившийся
 * таймер выглядел бы снова действующим (найдено 28.12.2026).
 */
export function timerEnded(timer, now = new Date()) {
  if (!timer?.until) return false;
  const until = Date.parse(timer.until);
  if (!Number.isFinite(until)) return false;
  const next = Date.parse(timer.nextFireAt);
  return until < now.getTime() || (Number.isFinite(next) && next > until);
}

/** Первый срок СТРОГО после `after`. */
export function computeNext(schedule, after) {
  const t = after.getTime();
  if (schedule.kind === "interval") {
    const period = schedule.everyMinutes * 60_000;
    const anchor = schedule.anchor ? Date.parse(schedule.anchor) : t;
    if (t < anchor) return new Date(anchor);
    return new Date(anchor + (Math.floor((t - anchor) / period) + 1) * period);
  }
  return nextRun(schedule.expression, schedule.timeZone, after);
}

// t — переводчик языка панели (console-core/i18n.mjs) для веб-панели; без него —
// по-русски, как в консоли и в ответах агентам (timers-cli).
export function describeSchedule(schedule, t = ru()) {
  if (!schedule) return "—";
  if (schedule.kind === "interval") {
    const m = schedule.everyMinutes;
    if (m % 1440 === 0) return t("timer.every_days", { count: m / 1440 });
    if (m === 60) return t("timer.every_hour");
    if (m % 60 === 0) return t("timer.every_hours", { count: m / 60 });
    if (m > 60) return t("timer.every_hours_minutes", { hours: Math.floor(m / 60), minutes: m % 60 });
    return t("timer.every_minutes", { count: m });
  }
  return t("timer.cron", { expression: schedule.expression, zone: schedule.timeZone });
}
