// Лимит подписки (docs/ЭКСПЛУАТАЦИЯ.md, состояние «ЛИМИТ»): разбор отказа «лимит исчерпан»
// у Codex (ChatGPT) и Claude, время, когда он восстановится, и слова человеку.
//
// Сам по себе агент с исчерпанным лимитом выглядит «простаивающим», а единственный след —
// сырая английская строка в его консоли. Поэтому мост Codex, роутер чатов и разбор транскрипта
// Claude спрашивают здесь, лимит ли это, и сохраняют {at, until}; панель показывает
// состояние limit, а человек в Telegram получает понятное «лимит закончился, напишите после …».
//
// Текст отказа — единственный признак: машинного кода у Codex в ошибке хода нет, а у Claude
// поле error = rate_limit бывает и у разового 429. Поэтому лимитом считается только
// узнаваемая фраза, а «Rate limit reached for requests» (предел запросов API) — нет.
// Формы сняты с отказов CLI (Codex 0.1xx, Claude Code 1.x–2.x):
//   You've hit your usage limit. Upgrade to Pro (…), visit … or try again at 4:09 AM.
//   You've hit your usage limit. Try again in 2 hours 13 minutes.
//   You've hit your usage limit. … try again at Jan 3rd, 2027 4:09 AM.
//   Claude AI usage limit reached|1767225600
//   5-hour limit reached ∙ resets 4am
//   You've hit your limit · resets 4:30pm (Europe/Berlin)
//   Weekly limit reached ∙ resets Mon 9am

import { engineOf } from "./engines.mjs";
import { stripBom } from "./fsutil.mjs";
import { SUPERVISOR_POLICY } from "./supervisor-policy.mjs";

/** Срок неизвестен: лимит считается действующим столько после отказа, потом — снят
 *  (console-core/supervisor-policy.json, usageLimit; его же читает супервизор Windows). */
export const UNKNOWN_LIMIT_MS = SUPERVISOR_POLICY.usageLimit.unknownHours * 3600_000;

const LIMIT_PATTERNS = [
  /usage limit/i,
  /hit your (?:[\w-]+ )?limit/i,
  /(?<!rate )\blimit reached\b/i,
  /usage_limit_reached/i,
];

/** Похоже ли на отказ «лимит подписки исчерпан». */
export function isUsageLimitText(text) {
  const s = String(text ?? "");
  if (!s.trim()) return false;
  return LIMIT_PATTERNS.some((re) => re.test(s));
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** Смещение часового пояса tz в момент ts (мс): местное время минус UTC. */
function zoneOffset(ts, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ts)).map((p) => [p.type, p.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute), Number(parts.second)) - ts;
}

/** Календарная дата момента ts в поясе tz (null — пояс машины): {y, m, d, wd}. */
function dateIn(ts, tz) {
  if (!tz) { const d = new Date(ts); return { y: d.getFullYear(), m: d.getMonth(), d: d.getDate(), wd: d.getDay() }; }
  const shifted = new Date(ts + zoneOffset(ts, tz));
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth(), d: shifted.getUTCDate(), wd: shifted.getUTCDay() };
}

/** Момент (мс) по местному времени y-m-d h:min в поясе tz (null — пояс машины). */
function atLocal(y, m, d, h, min, tz) {
  if (!tz) return new Date(y, m, d, h, min, 0, 0).getTime();
  const guess = Date.UTC(y, m, d, h, min);
  const first = guess - zoneOffset(guess, tz);
  return guess - zoneOffset(first, tz);
}

function validZone(tz) {
  if (!tz) return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; } catch { return null; }
}

const UNITS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
function durationMs(text) {
  let total = 0;
  for (const m of String(text).matchAll(/(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi)) {
    total += Number(m[1]) * UNITS[m[2][0].toLowerCase()];
  }
  return total;
}

/**
 * Когда лимит восстановится: ISO или null (срок в тексте не назван или не разобран).
 * base — когда пришёл отказ (мс): «try again at 4:09 AM» — ближайшие 4:09 после него.
 * Время без пояса — пояс этой машины: CLI пишет его по местным часам.
 */
export function parseResetTime(text, { base = Date.now() } = {}) {
  const s = stripBom(String(text ?? ""));
  let m = /limit reached\|(\d{9,11})\b/i.exec(s) ?? /"?resets?_at"?\s*[:=]\s*(\d{9,11})\b/i.exec(s);
  if (m) return new Date(Number(m[1]) * 1000).toISOString();
  m = /"?resets?_in_seconds"?\s*[:=]\s*(\d{1,9})\b/i.exec(s);
  if (m) return new Date(base + Number(m[1]) * 1000).toISOString();
  m = /\b(?:try again|resets?|available again)\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(s);
  if (m) {
    const ms = durationMs(m[1]);
    return ms > 0 ? new Date(base + ms).toISOString() : null;
  }
  // «try again at Jan 3rd, 2027 4:09 AM», «resets Mon 9am», «resets 4:30pm (Europe/Berlin)».
  m = /\b(?:try again at|resets?(?: at)?|available again at)\s+(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?,?\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)\))?/i.exec(s);
  if (!m) return null;
  const [, weekday, month, day, year, hourText, minuteText, meridiem, zone] = m;
  if (!meridiem && minuteText === undefined) return null; // «resets 5» — не время
  let hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    const pm = meridiem.toLowerCase().startsWith("p");
    hour = (hour % 12) + (pm ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return null;
  const tz = validZone(zone);
  const today = dateIn(base, tz);
  let at;
  if (month) {
    const mon = MONTHS.indexOf(month.toLowerCase());
    let y = year ? Number(year) : today.y;
    at = atLocal(y, mon, Number(day), hour, minute, tz);
    if (!year && at < base - 86_400_000) at = atLocal(++y, mon, Number(day), hour, minute, tz);
  } else {
    let offset = 0;
    if (weekday) offset = (WEEKDAYS.indexOf(weekday.toLowerCase()) - today.wd + 7) % 7;
    at = atLocal(today.y, today.m, today.d + offset, hour, minute, tz);
    // Время уже прошло сегодня — значит, следующие (через день или неделю).
    if (at < base - 60_000) at = atLocal(today.y, today.m, today.d + offset + (weekday ? 7 : 1), hour, minute, tz);
  }
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** Отказ «лимит исчерпан» → {at, until}; не лимит — null. at — когда пришёл отказ. */
export function parseUsageLimit(text, { at = Date.now() } = {}) {
  if (!isUsageLimitText(text)) return null;
  const base = typeof at === "number" ? at : Date.parse(at);
  const when = Number.isFinite(base) ? base : Date.now();
  return { at: new Date(when).toISOString(), until: parseResetTime(text, { base: when }) };
}

/** Действует ли лимит сейчас: до срока; без срока — UNKNOWN_LIMIT_MS после отказа. */
export function limitActive(limit, now = Date.now()) {
  if (!limit || typeof limit !== "object") return false;
  const until = Date.parse(String(limit.until ?? ""));
  if (Number.isFinite(until)) return until > now;
  const at = Date.parse(String(limit.at ?? ""));
  return Number.isFinite(at) && now - at < UNKNOWN_LIMIT_MS;
}

/** Срок лимита для показа: ISO или null; прошедший срок — null. */
export function limitUntil(limit, now = Date.now()) {
  if (!limitActive(limit, now)) return null;
  const until = Date.parse(String(limit.until ?? ""));
  return Number.isFinite(until) ? new Date(until).toISOString() : null;
}

/** Чей лимит: подписка Codex — ChatGPT, Claude — Claude. */
export const limitService = (engine) => engineOf(engine).service;

/**
 * Время срока коротко на языке lang: сегодня — «04:09», иначе — с датой. Пояс — машины
 * (zone — только для проверок).
 */
export function limitClock(until, { lang = "ru", now = Date.now(), zone } = {}) {
  const d = new Date(until);
  if (Number.isNaN(d.getTime())) return "";
  const opts = { hour: "2-digit", minute: "2-digit", ...(zone ? { timeZone: zone } : {}) };
  const sameDay = new Intl.DateTimeFormat("en-CA", { dateStyle: "short", ...(zone ? { timeZone: zone } : {}) });
  if (sameDay.format(d) === sameDay.format(new Date(now))) return new Intl.DateTimeFormat(lang, opts).format(d);
  return new Intl.DateTimeFormat(lang, { day: "numeric", month: "short", ...opts }).format(d);
}

/**
 * Строка о лимите на языке t: kind attention — для панели («агент ответит после 04:09»),
 * telegram — человеку в чате («напишите после 04:09»).
 */
export function limitText(t, { engine, until = null }, { kind = "attention", lang = "ru", now = Date.now(), zone } = {}) {
  const service = limitService(engine);
  const time = until ? limitClock(until, { lang, now, zone }) : "";
  return time ? t(`limit.${kind}.until`, { service, time }) : t(`limit.${kind}.unknown`, { service });
}

/**
 * Мост Codex: отказ хода — лимит ли это. Да — в state.usageLimit кладётся {at, until, message}
 * (его читают обе панели, как authFailure) и возвращается он же; нет — null, state не трогается.
 */
export function noteUsageLimit(state, errorText, { now = Date.now() } = {}) {
  const limit = parseUsageLimit(errorText, { at: now });
  if (!limit) return null;
  state.usageLimit = { ...limit, message: String(errorText ?? "").slice(0, 300) };
  return state.usageLimit;
}

/** Ход прошёл — лимита больше нет. true — метка была и снята. */
export function clearUsageLimit(state) {
  if (!state?.usageLimit) return false;
  state.usageLimit = null;
  return true;
}
