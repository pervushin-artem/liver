// Расписание таймера словами человека: «каждый день в 12:00», «по будням в 8:30»,
// «каждые 15 минут с 9:00 до 19:00 по будням». Это главная строка страницы «Таймеры» и
// живой пример в окне таймера (POST /api/timers/preview). Сырой вид (cron, пояс,
// точка отсчёта интервала) не теряется: он в «Подробнее» (scheduleRaw), там же полное имя
// часового пояса. Консоль и ответы агентам говорят по-прежнему (describeSchedule в timers.mjs).
//
// Фразы — в словаре (locales/*/core-timers.json, timer.when.*): формы числа там же
// («каждые 2 часа», «каждые 5 часов», «каждый 21 час»), падежи дней недели — отдельными
// ключами («по пятницам», «в пятницу»). Время — по правилам языка через Intl: «9:05» по-русски,
// «9:05 AM» по-английски; пробел перед AM/PM неразрывный, чтобы время не переносилось.
//
// Cron разбирается только в тех видах, что встречаются у людей (таблица в docs/ТАЙМЕРЫ.md);
// всё прочее — «по особому расписанию», а само выражение видно в подсказке и в «Подробнее».

// Дни недели в порядке показа: с понедельника.
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

/** Часовой пояс машины панели. */
function machineZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

const langOf = (t) => (typeof t?.lang === "string" && t.lang ? t.lang : "en");
const pad2 = (n) => String(n).padStart(2, "0");
const nbsp = (text) => String(text).replace(/[\u202f ]/g, "\u00a0");

/** Время суток словами языка: «9:05», «09:05» — в любом языке 24 часа, как на всей странице. */
export function clockText(hour, minute, lang) {
  try {
    return nbsp(new Intl.DateTimeFormat(lang, { hour: "numeric", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" }).format(Date.UTC(2000, 0, 1, hour, minute)));
  } catch { return `${hour}:${pad2(minute)}`; }
}

/** Часы, минуты и день недели момента в часовом поясе. */
function zoned(date, timeZone) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "numeric", weekday: "short", hourCycle: "h23" })
      .formatToParts(date).map((p) => [p.type, p.value]));
    return { hour: Number(parts.hour) % 24, minute: Number(parts.minute), weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday) };
  } catch { return { hour: date.getHours(), minute: date.getMinutes(), weekday: date.getDay() }; }
}

/** «UTC+3» для пояса в момент now; null — пояс не знаком. */
export function zoneOffset(timeZone, now = new Date()) {
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" }).formatToParts(now).find((p) => p.type === "timeZoneName")?.value;
    // «GMT+0» в одних сборках ICU и «GMT» в других — одно и то же: «UTC».
    return name ? name.replace(/^GMT/, "UTC").replace(/^UTC[+-]0$/, "UTC") : null;
  } catch { return null; }
}

/** «пн, ср и пт», «Mon, Wed and Fri». */
function joinList(items, t) {
  if (items.length < 2) return items.join("");
  return t("timer.when.and", { rest: items.slice(0, -1).join(", "), last: items.at(-1) });
}

// --- разбор cron ------------------------------------------------------------------------

/** Целое в границах или null. */
const num = (s, lo, hi) => (/^\d+$/.test(s) && Number(s) >= lo && Number(s) <= hi ? Number(s) : null);

/** «1,3,5», «1-5», «6-7» → числа; null — не список. */
function numbers(s, lo, hi) {
  const out = [];
  for (const part of s.split(",")) {
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (range) {
      const a = num(range[1], lo, hi), b = num(range[2], lo, hi);
      if (a === null || b === null || a > b) return null;
      for (let i = a; i <= b; i += 1) out.push(i);
    } else {
      const n = num(part, lo, hi);
      if (n === null) return null;
      out.push(n);
    }
  }
  return [...new Set(out)].sort((x, y) => x - y);
}

/** Дни недели поля cron: null — каждый день; иначе набор 0–6 (7 — тоже воскресенье). */
function weekdays(field) {
  if (field === "*") return null;
  const list = numbers(field, 0, 7);
  if (!list) return undefined;
  const set = [...new Set(list.map((d) => d % 7))];
  return set.length === 7 ? null : set;
}

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

/** «по будням», «по пятницам», «по пн, ср и пт»; prefix — в начале фразы (en: «every Friday»). */
function daysPhrase(days, t, prefix) {
  if (sameSet(days, [1, 2, 3, 4, 5])) return t("timer.when.weekdays");
  if (sameSet(days, [0, 6])) return t("timer.when.weekends");
  if (days.length === 1) return t(`timer.when.${prefix ? "day_every" : "day_on"}.${days[0]}`);
  const ordered = WEEK_ORDER.filter((d) => days.includes(d));
  return t("timer.when.days_list", { list: joinList(ordered.map((d) => t(`timer.when.dow_short.${d}`)), t) });
}

/** Шаг «*\/N» минут или часов; null — не шаг. */
const stepOf = (s, max) => { const m = /^\*\/(\d+)$/.exec(s); return m && Number(m[1]) >= 1 && Number(m[1]) <= max ? Number(m[1]) : null; };

/** Cron словами без пояса; null — вид не из таблицы. */
function cronWords(expression, t) {
  const fields = String(expression ?? "").trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [mi, ho, dom, mon, dow] = fields;
  const lang = langOf(t);
  const days = weekdays(dow);
  if (days === undefined) return null;
  const withDays = (what) => (days ? t("timer.when.with_days", { what, days: daysPhrase(days, t, false) }) : what);
  const minute = num(mi, 0, 59);

  // Определённые минута и часы: «каждый день в 9:00, 13:00 и 18:00», «по будням в 8:30».
  const hours = numbers(ho, 0, 23);
  if (minute !== null && hours && !ho.includes("-") && dom === "*" && mon === "*") {
    const times = joinList(hours.map((h) => clockText(h, minute, lang)), t);
    return days ? t("timer.when.days_at", { days: daysPhrase(days, t, true), time: times }) : t("timer.when.daily_at", { time: times });
  }
  // Число месяца: «каждый месяц 5-го числа в 9:00»; с месяцем — «каждый год 31 декабря в 9:00».
  const hour = num(ho, 0, 23);
  const day = num(dom, 1, 31);
  if (minute !== null && hour !== null && day !== null && dow === "*") {
    const time = clockText(hour, minute, lang);
    if (mon === "*") {
      let form = "other";
      try { form = new Intl.PluralRules(lang, { type: "ordinal" }).select(day); } catch { /* язык без правил — общая форма */ }
      const key = t.has?.(`timer.when.ord.${form}`) === false ? "timer.when.ord.other" : `timer.when.ord.${form}`;
      return t("timer.when.monthly", { day: t(key, { day }), time });
    }
    const month = num(mon, 1, 12);
    if (month === null) return null;
    let date;
    try { date = new Intl.DateTimeFormat(lang, { day: "numeric", month: "long", timeZone: "UTC" }).format(Date.UTC(2000, month - 1, day)); }
    catch { date = `${day}.${pad2(month)}`; }
    return t("timer.when.yearly", { date, time });
  }
  if (dom !== "*" || mon !== "*") return null;
  // Каждый час: «каждый час», «каждый час в :05».
  if (minute !== null && ho === "*") return withDays(minute === 0 ? t("timer.when.every_hour") : t("timer.when.every_hour_at", { minute: pad2(minute) }));
  // Каждые N минут — весь день или в часы «с 9:00 до 19:00» (конец — час после последнего).
  // Только когда N делит час: «*/7» — это :00, :07 … :56 и снова :00 через 4 минуты, не «каждые 7».
  const everyMin = mi === "*" ? 1 : stepOf(mi, 59);
  if (everyMin !== null && 60 % everyMin === 0) {
    const what = everyMin === 1 ? t("timer.when.every_minute") : t("timer.when.every_minutes", { count: everyMin });
    if (ho === "*") return withDays(what);
    const range = /^(\d+)-(\d+)$/.exec(ho);
    const from = range ? num(range[1], 0, 23) : null, to = range ? num(range[2], 0, 23) : null;
    if (from === null || to === null || from > to) return null;
    return withDays(t("timer.when.between", { what, from: clockText(from, 0, lang), to: clockText((to + 1) % 24, 0, lang) }));
  }
  // Каждые N часов ровно: «каждые 3 часа» — только когда N делит сутки; иначе («*/5»: 0, 5, 10,
  // 15, 20 и снова 0 через 4 часа) — списком часов: «каждый день в 0:00, 5:00 … и 20:00».
  const everyHours = stepOf(ho, 23);
  if (minute !== null && everyHours !== null && 24 % everyHours !== 0) {
    const list = Array.from({ length: Math.ceil(24 / everyHours) }, (_, i) => i * everyHours);
    const times = joinList(list.map((h) => clockText(h, minute, lang)), t);
    return days ? t("timer.when.days_at", { days: daysPhrase(days, t, true), time: times }) : t("timer.when.daily_at", { time: times });
  }
  if (minute === 0 && everyHours !== null) return withDays(everyHours === 1 ? t("timer.when.every_hour") : t("timer.when.every_hours", { count: everyHours }));
  return null;
}

// --- интервал ---------------------------------------------------------------------------

// Интервал в целые сутки идёт по сетке UTC: в поясе с переводом часов он после перевода
// срабатывает часом раньше или позже, и «каждый день в 9:00» от начала отсчёта было бы
// неправдой. Поэтому время дня у него — от ближайшего срока (nextFireAt), а окно таймера
// «каждый день» и «каждую неделю» заводит cron в поясе (dash.js, timerBodyOf).
function intervalWords(schedule, t, localZone, nextFireAt) {
  const m = Number(schedule.everyMinutes);
  const lang = langOf(t);
  const anchor = schedule.anchor ? new Date(schedule.anchor) : null;
  const at = anchor && !Number.isNaN(anchor.getTime()) ? zoned(anchor, localZone) : null;
  const time = at ? clockText(at.hour, at.minute, lang) : null;
  const next = nextFireAt ? new Date(nextFireAt) : null;
  const dayAt = next && !Number.isNaN(next.getTime()) ? zoned(next, localZone) : at;
  if (m % 1440 === 0 && dayAt) {
    const days = m / 1440;
    const dayTime = clockText(dayAt.hour, dayAt.minute, lang);
    if (days === 1) return t("timer.when.daily_at", { time: dayTime });
    if (days === 7) return t("timer.when.weekly", { day: t(`timer.when.dow_acc.${dayAt.weekday}`), time: dayTime });
    return t("timer.when.every_days_at", { count: days, time: dayTime });
  }
  let text;
  if (m === 1) text = t("timer.when.every_minute");
  else if (m < 60) text = t("timer.when.every_minutes", { count: m });
  else if (m === 60) text = t("timer.when.every_hour");
  else if (m % 60 === 0) text = t("timer.when.every_hours", { count: m / 60 });
  else text = t("timer.when.every_hours_minutes", { hours: Math.floor(m / 60), minutes: m % 60 });
  // Сетка не от начала часа (каждые 2 часа от 0:14) — от какого времени она идёт.
  const aligned = at && 1440 % m === 0 && (at.hour * 60 + at.minute) % m === 0;
  return at && !aligned ? `${text}${t("timer.when.from", { time })}` : text;
}

/**
 * Расписание словами (язык — переводчик t, console-core/i18n.mjs).
 * localZone — пояс машины панели: интервал показан в нём, а у cron в другом поясе
 * добавлено « (время UTC+3)». nextFireAt — ближайший срок: время дня интервала в целые сутки.
 */
export function scheduleWords(schedule, t, { localZone = machineZone(), now = new Date(), nextFireAt = null } = {}) {
  if (!schedule || typeof schedule !== "object") return t("timer.when.custom");
  if (schedule.kind === "interval" && Number.isInteger(Number(schedule.everyMinutes)) && Number(schedule.everyMinutes) > 0) {
    return intervalWords(schedule, t, localZone, nextFireAt);
  }
  if (schedule.kind !== "cron") return t("timer.when.custom");
  const text = cronWords(schedule.expression, t) ?? t("timer.when.custom");
  const zone = schedule.timeZone;
  if (!zone || zone === localZone) return text;
  const offset = zoneOffset(zone, now);
  // Тот же сдвиг, что у машины (другое имя того же пояса), — ничего не добавляем.
  if (!offset || offset === zoneOffset(localZone, now)) return text;
  return `${text}${t("timer.when.zone", { offset })}`;
}

/** Расписание как хранится — для «Подробнее»: «0 12 * * * · Europe/Moscow», «120m · <начало отсчёта>». */
export function scheduleRaw(schedule) {
  if (!schedule) return "";
  if (schedule.kind === "interval") return [`${schedule.everyMinutes}m`, schedule.anchor].filter(Boolean).join(" · ");
  return [schedule.expression, schedule.timeZone].filter(Boolean).join(" · ");
}
