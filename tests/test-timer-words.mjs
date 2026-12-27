// Расписание таймера словами (console-core/schedule-text.mjs) — каждая строка таблицы
// из docs/ТАЙМЕРЫ.md на обоих языках: формы числа, падежи дней, пояс, запасной вариант.
// Пояс машины передаётся явно — тест не зависит от пояса и языка компьютера, где идёт.

import assert from "node:assert/strict";
import test from "node:test";

import { clockText, scheduleRaw, scheduleWords, zoneOffset } from "../console-core/schedule-text.mjs";
import { translator } from "../console-core/i18n.mjs";

const ZONE = "Europe/Moscow"; // UTC+3 без перехода на летнее время
const NOW = new Date("2026-10-28T10:00:00Z");
const cron = (expression, timeZone = ZONE) => ({ kind: "cron", expression, timeZone });
const every = (everyMinutes, anchor = "2026-10-28T09:00:00+03:00") => ({ kind: "interval", everyMinutes, anchor });
const words = (lang, schedule) => scheduleWords(schedule, translator(lang), { localZone: ZONE, now: NOW }).replace(/\u00a0/g, " ");

// [расписание, ru, en]
const ROWS = [
  // Интервалы: формы числа (1, 21 — «каждую минуту»/«каждый час»; 2–4 и 22 — «минуты», 5+ — «минут»).
  [every(1), "каждую минуту", "every minute"],
  [every(5), "каждые 5 минут", "every 5 minutes"],
  [every(21), "каждую 21 минуту, от 9:00", "every 21 minutes, from 9:00 AM"],
  [every(22), "каждые 22 минуты, от 9:00", "every 22 minutes, from 9:00 AM"],
  [every(15, "2026-10-28T09:07:00+03:00"), "каждые 15 минут, от 9:07", "every 15 minutes, from 9:07 AM"],
  [every(15), "каждые 15 минут", "every 15 minutes"],
  [every(60), "каждый час", "every hour"],
  [every(120, "2026-10-28T00:00:00+03:00"), "каждые 2 часа", "every 2 hours"],
  [every(120, "2026-10-28T09:31:00+03:00"), "каждые 2 часа, от 9:31", "every 2 hours, from 9:31 AM"],
  [every(300), "каждые 5 часов, от 9:00", "every 5 hours, from 9:00 AM"],
  [every(1260), "каждый 21 час, от 9:00", "every 21 hours, from 9:00 AM"],
  [every(90), "каждые 1 ч 30 мин", "every 1 h 30 min"],
  [every(1440), "каждый день в 9:00", "every day at 9:00 AM"],
  [every(10080, "2026-10-25T23:48:00+03:00"), "каждую неделю: в воскресенье в 23:48", "every week on Sunday at 11:48 PM"],
  [every(10080, "2026-10-27T07:00:00+03:00"), "каждую неделю: во вторник в 7:00", "every week on Tuesday at 7:00 AM"],
  [every(2880), "каждые 2 дня в 9:00", "every 2 days at 9:00 AM"],
  [every(7200), "каждые 5 дней в 9:00", "every 5 days at 9:00 AM"],
  // Cron: строки таблицы.
  [cron("0 12 * * *"), "каждый день в 12:00", "every day at 12:00 PM"],
  [cron("30 8 * * 1-5"), "по будням в 8:30", "on weekdays at 8:30 AM"],
  [cron("0 10 * * 0,6"), "по выходным в 10:00", "on weekends at 10:00 AM"],
  [cron("0 10 * * 6,0"), "по выходным в 10:00", "on weekends at 10:00 AM"],
  [cron("0 10 * * 6-7"), "по выходным в 10:00", "on weekends at 10:00 AM"],
  [cron("0 18 * * 5"), "по пятницам в 18:00", "every Friday at 6:00 PM"],
  [cron("0 9 * * 1,3,5"), "по пн, ср и пт в 9:00", "on Mon, Wed and Fri at 9:00 AM"],
  [cron("0 9,13,18 * * *"), "каждый день в 9:00, 13:00 и 18:00", "every day at 9:00 AM, 1:00 PM and 6:00 PM"],
  [cron("0 * * * *"), "каждый час", "every hour"],
  [cron("5 * * * *"), "каждый час в :05", "every hour at :05"],
  [cron("*/15 * * * *"), "каждые 15 минут", "every 15 minutes"],
  [cron("0 */3 * * *"), "каждые 3 часа", "every 3 hours"],
  // Шаг, который не делит час или сутки, — не «каждые N»: после :56 следующий через 4 минуты.
  [cron("*/7 * * * *"), "по особому расписанию", "on a custom schedule"],
  [cron("*/40 9-18 * * 1-5"), "по особому расписанию", "on a custom schedule"],
  [cron("0 */5 * * *"), "каждый день в 0:00, 5:00, 10:00, 15:00 и 20:00", "every day at 12:00 AM, 5:00 AM, 10:00 AM, 3:00 PM and 8:00 PM"],
  [cron("30 */7 * * 1-5"), "по будням в 0:30, 7:30, 14:30 и 21:30", "on weekdays at 12:30 AM, 7:30 AM, 2:30 PM and 9:30 PM"],
  [cron("*/5 */5 * * *"), "по особому расписанию", "on a custom schedule"],
  [cron("*/15 9-18 * * 1-5"), "каждые 15 минут с 9:00 до 19:00 по будням", "every 15 minutes from 9:00 AM to 7:00 PM on weekdays"],
  [cron("0 9 5 * *"), "каждый месяц 5-го числа в 9:00", "every month on the 5th at 9:00 AM"],
  [cron("0 9 1 * *"), "каждый месяц 1-го числа в 9:00", "every month on the 1st at 9:00 AM"],
  [cron("0 9 22 * *"), "каждый месяц 22-го числа в 9:00", "every month on the 22nd at 9:00 AM"],
  [cron("0 9 23 * *"), "каждый месяц 23-го числа в 9:00", "every month on the 23rd at 9:00 AM"],
  [cron("0 9 31 12 *"), "каждый год 31 декабря в 9:00", "every year on December 31 at 9:00 AM"],
  [cron("0 9 1 1 1"), "по особому расписанию", "on a custom schedule"],
  [cron("не cron"), "по особому расписанию", "on a custom schedule"],
  [null, "по особому расписанию", "on a custom schedule"],
];

test("расписание словами: каждая строка таблицы на обоих языках", () => {
  for (const [schedule, ru, en] of ROWS) {
    assert.equal(words("ru", schedule), ru, JSON.stringify(schedule));
    assert.equal(words("en", schedule), en, JSON.stringify(schedule));
  }
});

test("дни недели в падежах: «по понедельникам» … «по воскресеньям»", () => {
  const ru = ["по воскресеньям", "по понедельникам", "по вторникам", "по средам", "по четвергам", "по пятницам", "по субботам"];
  const en = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  for (let d = 0; d < 7; d++) {
    assert.equal(words("ru", cron(`0 9 * * ${d}`)), `${ru[d]} в 9:00`);
    assert.equal(words("en", cron(`0 9 * * ${d}`)), `every ${en[d]} at 9:00 AM`);
  }
  assert.equal(words("ru", cron("0 9 * * 7")), "по воскресеньям в 9:00", "7 — тоже воскресенье");
});

test("пояс: свой — ничего, другой — сдвиг словами; тот же сдвиг под другим именем — ничего", () => {
  assert.equal(words("ru", cron("0 9 * * *", "America/New_York")), "каждый день в 9:00 (время UTC-4)");
  assert.equal(words("en", cron("0 9 * * *", "America/New_York")), "every day at 9:00 AM (UTC-4 time)");
  assert.equal(words("ru", cron("0 9 * * *", "Europe/Istanbul")), "каждый день в 9:00", "Стамбул — тоже UTC+3");
  assert.equal(words("ru", cron("0 9 * * *", "")), "каждый день в 9:00", "без пояса — время машины");
  assert.equal(zoneOffset("Asia/Kolkata", NOW), "UTC+5:30");
  assert.equal(zoneOffset("UTC", NOW), "UTC");
  assert.equal(clockText(13, 5, "ru"), "13:05");
  assert.equal(clockText(13, 5, "en").replace(/\u00a0/g, " "), "1:05 PM");
});

test("интервал в целые сутки в поясе с переводом часов: время дня — от ближайшего срока, не от начала отсчёта", () => {
  // Начало отсчёта — 9:00 по Нью-Йорку зимой (UTC-5); после перевода на летнее (8.03.2026)
  // сетка UTC срабатывает в 10:00. Текст обязан это сказать, а не «в 9:00».
  const t = (lang) => translator(lang);
  const ny = "America/New_York";
  const daily = { kind: "interval", everyMinutes: 1440, anchor: "2026-01-05T14:00:00.000Z" };
  const say = (lang, nextFireAt) => scheduleWords(daily, t(lang), { localZone: ny, now: NOW, nextFireAt }).replace(/\u00a0/g, " ");
  assert.equal(say("ru", "2026-03-07T14:00:00.000Z"), "каждый день в 9:00");
  assert.equal(say("ru", "2026-03-09T14:00:00.000Z"), "каждый день в 10:00");
  assert.equal(say("en", "2026-03-09T14:00:00.000Z"), "every day at 10:00 AM");
  assert.equal(say("ru", null), "каждый день в 9:00", "без срока — от начала отсчёта");
  const weekly = { kind: "interval", everyMinutes: 10080, anchor: "2026-01-05T14:00:00.000Z" };
  assert.equal(scheduleWords(weekly, t("ru"), { localZone: ny, now: NOW, nextFireAt: "2026-03-09T14:00:00.000Z" }).replace(/\u00a0/g, " "), "каждую неделю: в понедельник в 10:00");
});

test("расписание как хранится — для «Подробнее»", () => {
  assert.equal(scheduleRaw(cron("0 12 * * *")), "0 12 * * * · Europe/Moscow");
  assert.equal(scheduleRaw(every(120, "2026-10-28T06:00:00.000Z")), "120m · 2026-10-28T06:00:00.000Z");
  assert.equal(scheduleRaw(null), "");
});
