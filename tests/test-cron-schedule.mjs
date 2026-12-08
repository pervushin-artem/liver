// Разбор cron и вычисление следующего запуска — исполнением.
//
// Расписание ошибается тихо: неверно посчитанный «следующий запуск» выглядит как
// работающий агент, который просто не проснулся. Поэтому проверяем не форму
// выражения, а КОНКРЕТНЫЕ моменты времени, включая московскую зону и границы суток.
import { parseCron, nextRun, zonedParts, CronError } from "../codex-bridge/cron-schedule.mjs";

let failed = 0;
let passed = 0;
const check = (name, condition, details = "") => {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  ПРОВАЛ ${name}${details ? ": " + details : ""}`);
  }
};
const throws = (name, fn) => {
  try {
    fn();
    check(name, false, "исключения не было");
  } catch (error) {
    check(name, error instanceof CronError, `не CronError: ${error}`);
  }
};

const MSK = "Europe/Moscow";
// Момент отсчёта: 20.08.2026 06:00 UTC = 09:00 МСК.
const base = new Date("2026-08-20T06:00:00.000Z");

console.log("Разбор выражений:");
check("пять полей разбираются", parseCron("34 9 * * *").hour.has(9));
check("звёздочка раскрывается в диапазон", parseCron("* * * * *").minute.size === 60);
check("список", [1, 15].every((m) => parseCron("1,15 * * * *").minute.has(m)));
check("диапазон", parseCron("0 9-17 * * *").hour.has(13) && !parseCron("0 9-17 * * *").hour.has(18));
check("шаг", parseCron("*/15 * * * *").minute.has(45) && !parseCron("*/15 * * * *").minute.has(46));
check("шаг внутри диапазона", parseCron("0-30/10 * * * *").minute.has(30) && !parseCron("0-30/10 * * * *").minute.has(40));
// Классический cron допускает и 0, и 7 для воскресенья; без приведения «7» не совпал бы никогда.
check("воскресенье как 7 равно 0", parseCron("0 9 * * 7").weekday.has(0));

console.log("Отказы — по существу, а не «что-то пошло не так»:");
throws("четыре поля", () => parseCron("9 * * *"));
throws("минута 60", () => parseCron("60 9 * * *"));
throws("месяц 13", () => parseCron("0 9 * 13 *"));
throws("перевёрнутый диапазон", () => parseCron("0 17-9 * * *"));
throws("нулевой шаг", () => parseCron("*/0 * * * *"));
throws("мусор вместо числа", () => parseCron("абв 9 * * *"));
throws("неизвестная таймзона", () => nextRun("34 9 * * *", "Europe/Mosow", base));

console.log("Следующий запуск в московской зоне:");
// 09:34 МСК того же дня = 06:34 UTC: от 09:00 МСК до него 34 минуты.
const daily = nextRun("34 9 * * *", MSK, base);
check("09:34 МСК сегодня", daily.toISOString() === "2026-08-20T06:34:00.000Z", daily.toISOString());

// От 09:34 МСК следующий такой же — ровно через сутки, а не «сейчас».
const nextDaily = nextRun("34 9 * * *", MSK, daily);
check("следующий — через сутки", nextDaily.toISOString() === "2026-08-21T06:34:00.000Z", nextDaily.toISOString());

// Строго ПОСЛЕ: момент, совпадающий с расписанием, не возвращается сам собой —
// иначе тик, пересоздающий расписание, немедленно поймал бы сам себя и зациклился.
const exact = new Date("2026-08-20T06:34:00.000Z");
check("совпадающий момент не возвращается", nextRun("34 9 * * *", MSK, exact).toISOString() === "2026-08-21T06:34:00.000Z");

// Полночь по Москве — это 21:00 UTC предыдущих суток. Расчёт в UTC дал бы сутки мимо.
const midnight = nextRun("0 0 * * *", MSK, base);
check("полночь МСК = 21:00 UTC вчерашних", midnight.toISOString() === "2026-08-20T21:00:00.000Z", midnight.toISOString());

console.log("Разложение по зонам:");
const p = zonedParts(base, MSK);
check("06:00 UTC = 09:00 МСК", p.hour === 9 && p.minute === 0 && p.day === 20);
const utcParts = zonedParts(base, "UTC");
check("та же точка в UTC — 06:00", utcParts.hour === 6);
// Москва и UTC расходятся на 3 часа: если бы зону игнорировали, оба дали бы одно.
check("зона реально влияет", p.hour !== utcParts.hour);

console.log("Редкие и невозможные даты:");
const began = Date.now();
check("29 февраля — в ближайший високосный год", nextRun("0 0 29 2 *", MSK, base).toISOString() === "2028-02-28T21:00:00.000Z");
check("29 февраля через 2100-й, не високосный", nextRun("0 0 29 2 *", "UTC", new Date("2096-03-01T00:00:00Z")).toISOString() === "2104-02-29T00:00:00.000Z");
check("29 февраля в понедельник", nextRun("0 0 29 2 1", "UTC", base).toISOString() === "2044-02-29T00:00:00.000Z");
for (const bad of ["0 0 31 2 *", "0 0 30 2 *", "* * 31 4,6,9,11 *"]) throws(`«${bad}» — понятный отказ`, () => nextRun(bad, MSK, base));
// Было 26 секунд на одно выражение. Запас большой: раннер CI медленный.
check("и всё это быстро", Date.now() - began < 3000, `${Date.now() - began} мс`);

// Эталон — прежний простой перебор всех минут подряд. Моменты — около перевода часов и
// смены даты: сдвиг на час, на 30 минут (Lord Howe) и 2 часа (Troll), пояса от −11 до +14,
// пропущенный день Самоа (30.12.2011).
console.log("Совпадение с полным перебором:");
const reference = (expression, zone, after) => {
  const want = parseCron(expression);
  let at = Math.floor(after.getTime() / 60_000) * 60_000;
  for (let step = 0; step < 4 * 24 * 60; step++) {
    at += 60_000;
    const q = zonedParts(new Date(at), zone);
    if (want.minute.has(q.minute) && want.hour.has(q.hour) && want.day.has(q.day) && want.month.has(q.month) && want.weekday.has(q.weekday)) return at;
  }
  return null; // за четверо суток запуска нет
};
// Свой генератор: случай воспроизводится при каждом запуске.
let seed = 20261130;
const pick = (list) => { seed = (seed * 1103515245 + 12345) % 2147483648; return list[Math.floor((seed / 2147483648) * list.length)]; };
const moments = [
  ["Europe/Berlin", "2026-03-28T12:00:00Z"], ["Europe/Berlin", "2026-10-24T12:00:00Z"],
  ["America/New_York", "2026-03-07T20:00:00Z"], ["America/New_York", "2026-10-31T20:00:00Z"],
  ["Australia/Lord_Howe", "2026-04-04T02:00:00Z"], ["Australia/Lord_Howe", "2026-10-03T02:00:00Z"],
  ["Antarctica/Troll", "2026-03-28T12:00:00Z"], ["Antarctica/Troll", "2026-10-24T12:00:00Z"],
  ["Pacific/Apia", "2011-12-29T12:00:00Z"], ["Pacific/Kiritimati", "2026-12-30T09:30:00Z"],
  ["Pacific/Pago_Pago", "2026-12-31T10:30:00Z"], ["Asia/Kathmandu", "2028-02-28T17:00:00Z"], [MSK, "2026-12-31T20:59:00Z"],
];
let compared = 0;
let found = 0;
const wrong = [];
for (const [zone, start] of moments) {
  for (let n = 0; n < 25; n++) {
    const after = new Date(Date.parse(start) + pick([0, 1, 59, 61, 600, 1439]) * 60_000 + pick([0, 30_000]));
    const expression = [pick(["*", "0", "30", "59", "*/15", "1-5"]), pick(["*", "0", "1", "2", "3", "23", "0-3"]), pick(["*", "*", "1", "29-31"]), "*", pick(["*", "*", "0", "1-5"])].join(" ");
    const expected = reference(expression, zone, after);
    const actual = nextRun(expression, zone, after).getTime();
    compared++;
    if (expected !== null) found++;
    if (expected === null ? actual <= after.getTime() + 4 * 24 * 3_600_000 - 60_000 : actual !== expected) {
      wrong.push(`${expression} ${zone} после ${after.toISOString()}: ${new Date(actual).toISOString()}, а надо ${expected === null ? "позже" : new Date(expected).toISOString()}`);
    }
  }
}
check(`расхождений нет (${compared} случаев, запуск найден в ${found})`, wrong.length === 0 && found > compared / 2, wrong.slice(0, 5).join("; "));

console.log("");
if (failed > 0) {
  console.log(`ПРОВАЛЕНО: ${failed}, пройдено: ${passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
