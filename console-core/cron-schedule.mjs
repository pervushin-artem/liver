// Разбор cron-выражений и вычисление следующего запуска в заданной таймзоне.
//
// Свой разбор, а не библиотека: мосту нужны ровно классические пять полей
// («34 9 * * *»), а тянуть зависимость ради этого — лишний вектор обновлений в
// обвязке, которая должна просто работать. Поддержано то, что реально пишут в
// расписаниях: `*`, число, список `1,15`, диапазон `1-5`, шаг `*/15` и `0-30/10`.
//
// ТАЙМЗОНА СЧИТАЕТСЯ ЧЕРЕЗ Intl, а не сдвигом на фиксированные часы. Москва сейчас
// без перехода на летнее время, но зашивать это в арифметику нельзя: правило
// меняется решением государства, а расписание пережило бы такую правку молча
// сдвинутым на час. Intl берёт актуальные правила из ICU.

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "weekday", min: 0, max: 7 }, // 7 и 0 — оба воскресенье, как в классическом cron
];

export class CronError extends Error {}

/** Часовой пояс машины — там, где у расписания своего нет. */
export function localTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

function parseField(raw, { name, min, max }) {
  const allowed = new Set();
  for (const part of String(raw).split(",")) {
    const piece = part.trim();
    if (!piece) throw new CronError(`Пустой элемент в поле «${name}»: «${raw}»`);

    const [rangePart, stepPart] = piece.split("/");
    let step = 1;
    if (stepPart !== undefined) {
      step = Number(stepPart);
      if (!Number.isInteger(step) || step < 1) throw new CronError(`Плохой шаг в поле «${name}»: «${piece}»`);
    }

    let from;
    let to;
    if (rangePart === "*") {
      from = min;
      to = max;
    } else if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-").map(Number);
      from = a;
      to = b;
    } else {
      from = Number(rangePart);
      to = stepPart === undefined ? from : max;
    }

    if (!Number.isInteger(from) || !Number.isInteger(to)) {
      throw new CronError(`Не число в поле «${name}»: «${piece}»`);
    }
    if (from < min || to > max || from > to) {
      throw new CronError(`Поле «${name}» вне диапазона ${min}-${max}: «${piece}»`);
    }
    for (let value = from; value <= to; value += step) allowed.add(value);
  }
  return allowed;
}

export function parseCron(expression) {
  const parts = String(expression || "").trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new CronError(`Ожидается пять полей «мин час день месяц день-недели», получено ${parts.length}: «${expression}»`);
  }
  const parsed = {};
  FIELDS.forEach((field, index) => {
    parsed[field.name] = parseField(parts[index], field);
  });
  // Воскресенье пишут и как 0, и как 7 — приводим к одному виду, иначе «7» никогда не совпадёт.
  if (parsed.weekday.has(7)) parsed.weekday.add(0);
  return parsed;
}

// Создание форматтера во много раз дороже самого разбора, поэтому он один на таймзону.
const formatters = new Map();
function formatterFor(timeZone) {
  if (!formatters.has(timeZone)) formatters.set(timeZone, new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
  }));
  return formatters.get(timeZone);
}

/** Разложение момента времени в календарные поля ЗАДАННОЙ таймзоны. */
export function zonedParts(date, timeZone) {
  const formatter = formatterFor(timeZone);
  const parts = {};
  for (const { type, value } of formatter.formatToParts(date)) parts[type] = value;
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: weekdays[parts.weekday],
  };
}

function matches(parsed, parts) {
  return (
    parsed.minute.has(parts.minute) &&
    parsed.hour.has(parts.hour) &&
    parsed.day.has(parts.day) &&
    parsed.month.has(parts.month) &&
    parsed.weekday.has(parts.weekday)
  );
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// «29 февраля» бывает раз в 4 года (через 2100-й — раз в 8), а вместе с днём недели — до
// 40 лет. Дальше искать незачем: такой даты нет вовсе («31 февраля»).
const HORIZON_DAYS = 41 * 366;
// Местные сутки начинаются не раньше чем за 14 часов до полуночи UTC той же даты и
// заканчиваются не позже чем через 12 часов после её конца; час — запас на перевод часов.
const BEFORE = 15 * 60 * MINUTE;
const AFTER = 13 * 60 * MINUTE;
// Местная дата почти всегда только растёт, но не всегда: перевод часов назад в 0:01
// (America/St_Johns до 2011, Moncton, Goose_Bay) или на 3 часа (Antarctica/Casey, 2010)
// возвращает вчерашнюю дату на время сдвига. Сдвиг назад больше 6 часов не бывал: дальше
// 6 часов чужой даты эти сутки не ищем.
const BACK = 6 * 60 * MINUTE;

/** Сдвиг пояса в момент t, мс (местное минус UTC). */
function offsetAt(t, timeZone) {
  const p = zonedParts(new Date(t), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(t / MINUTE) * MINUTE;
}

/**
 * Ближайший запуск СТРОГО после `after`.
 *
 * Сначала подходящая ДАТА — по календарю, без таймзоны; затем минуты только этой даты —
 * через Intl, перебором. Арифметики с переводом часов по-прежнему нет, а дни, которые не
 * подходят, ничего не стоят. Перебор всех минут года занимает на «31 февраля» 26 секунд и на
 * это время остановил бы панель и таймеры всех агентов, а «29 февраля» требует искать дальше
 * года вперёд.
 *
 * Перебор дат начинается с МЕСТНОЙ даты `first`, а не с даты UTC за 13 часов до него:
 * иначе «* * * * *» в Нью-Йорке перебирает до 480 минут вчерашней даты на каждый запуск,
 * и страница «Расписание» с 50 такими таймерами считается 48 секунд.
 * Минуты чужой даты перед сутками тоже не перебираются заново: сутки начинают с минуты,
 * где кончились прошлые. Результат тот же, что у полного перебора минут (tests/test-cron-schedule.mjs).
 */
export function nextRun(expression, timeZone, after = new Date()) {
  const parsed = parseCron(expression);
  // Проверяем таймзону сразу: «Europe/Mosow» иначе всплыло бы через сутки молчания.
  try {
    formatterFor(timeZone);
  } catch {
    throw new CronError(`Неизвестная таймзона: «${timeZone}»`);
  }

  const first = Math.floor(after.getTime() / MINUTE) * MINUTE + MINUTE;
  const local = zonedParts(new Date(first), timeZone);
  let firstDay = Date.UTC(local.year, local.month - 1, local.day);
  // Вскоре после местной полуночи часы могут уйти назад, во вчерашнюю дату: начинаем с неё.
  if (local.hour * 60 * MINUTE < BACK && offsetAt(first + BACK, timeZone) < offsetAt(first, timeZone)) firstDay -= DAY;
  // Первая минута прошлых суток, где дата уже была позже их: раньше неё минут этих суток нет.
  let resume = null;
  for (let step = 0; step < HORIZON_DAYS; step++) {
    const midnight = firstDay + step * DAY;
    const date = new Date(midnight);
    const day = date.getUTCDate();
    if (!parsed.day.has(day) || !parsed.month.has(date.getUTCMonth() + 1) || !parsed.weekday.has(date.getUTCDay())) {
      resume = null;
      continue;
    }
    const end = midnight + DAY + AFTER;
    let later = null;
    for (let at = Math.max(first, midnight - BEFORE, resume ?? -Infinity); at < end; at += MINUTE) {
      const parts = zonedParts(new Date(at), timeZone);
      // Соседние сутки — не здесь: у них свой шаг, иначе сбился бы порядок.
      if (parts.day === day) {
        if (matches(parsed, parts)) return new Date(at);
        continue;
      }
      const ahead = Date.UTC(parts.year, parts.month - 1, parts.day) > midnight;
      if (!ahead) continue;
      if (later === null) later = at;
      if (at - later >= BACK) break;
    }
    resume = later;
  }
  throw new CronError(`Выражение «${expression}» не даёт ни одного запуска: такой даты не бывает`);
}
