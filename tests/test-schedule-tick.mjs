// Тик планировщика — исполнением настоящего модуля моста.
//
// Главное, что проверяем, — дедупликация. Cron и разовое пробуждение будят ОДНУ задачу;
// если сработают оба, художник дважды зальёт картинки в production. Это и есть сценарий,
// ради которого агент просил атомарный lock.
//
// Внешние эффекты (пробуждение агента, сообщение оператору) подставляются параметрами —
// модуль для того и вынесен из bridge.mjs, чтобы это было возможно без живого моста.
import { mkdtempSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextRun } from "../console-core/cron-schedule.mjs";
import { ScheduleStore } from "../console-core/schedule-store.mjs";
import { runScheduleTick, scheduleDayKey } from "../codex-bridge/schedule-runner.mjs";

let failed = 0;
let passed = 0;
const check = (name, condition, details = "") => {
  if (condition) {
    passed++;
    console.log("  OK   " + name);
  } else {
    failed++;
    console.log("  ПРОВАЛ " + name + (details ? ": " + details : ""));
  }
};

const stateDir = mkdtempSync(join(tmpdir(), "codex-tick-"));
const OWNER = "agent-under-test";
const TZ = "Europe/Moscow";

const woken = [];
const sent = [];
const logs = [];
const store = new ScheduleStore(stateDir);

const tick = (overrides = {}) =>
  runScheduleTick({
    store,
    timezone: TZ,
    nextRun,
    wake: async ({ prompt, kind, id }) => {
      woken.push({ prompt, kind, id });
    },
    notifyOperator: async (text) => {
      sent.push(text);
    },
    log: (m) => logs.push(m),
    logError: (m) => logs.push("ERR " + m),
    ...overrides,
  });

try {
  const past = new Date(Date.now() - 60_000).toISOString();
  const week = new Date(Date.now() + 7 * 86400_000).toISOString();

  console.log("Дедупликация двух будильников:");
  store.addCron({
    owner: OWNER, expression: "*/5 * * * *", timezone: TZ, prompt: "проверь обложки",
    dedupeKey: "missing-covers", nextRunAt: past, expiresAt: week,
  });
  store.addWakeup({ owner: OWNER, prompt: "проверь обложки", runAt: past, dedupeKey: "missing-covers" });

  const first = await tick();
  // Оба будильника пришли на одну задачу — работа обязана выполниться ОДИН раз.
  check("сработал ровно один будильник из двух", woken.length === 1, "пробуждений: " + woken.length);
  check("второй посчитан пропущенным", first.woken === 1 && first.skipped === 1, JSON.stringify(first));
  check("причина пропуска названа", logs.some((l) => l.includes("уже выполнена другим будильником")));
  check("агент получил текст задачи", woken[0]?.prompt === "проверь обложки");

  console.log("Разовое пробуждение одноразово:");
  const before = woken.length;
  await tick();
  check("повторный тик не будит снова", woken.length === before, "стало: " + woken.length);
  check("разовое пробуждение снято", store.listWakeups(OWNER).length === 0);

  console.log("Cron живёт дальше и получает следующий запуск:");
  const cron = store.listCrons(OWNER)[0];
  check("cron остался в расписании", Boolean(cron));
  check("следующий запуск в будущем", new Date(cron.nextRunAt).getTime() > Date.now(), String(cron.nextRunAt));
  check("зафиксирован последний тик", Boolean(cron.lastRunAt));

  console.log("Новый день — новый замок:");
  // Ключ включает дату, поэтому завтра та же задача снова выполнится.
  check("ключ дня различает сутки",
    scheduleDayKey(new Date("2026-08-20T06:34:00Z"), TZ) !== scheduleDayKey(new Date("2026-08-21T06:34:00Z"), TZ));
  check("ключ дня считается в московской зоне",
    scheduleDayKey(new Date("2026-08-20T21:30:00Z"), TZ) === "2026-08-21", "21:30 UTC — уже завтра по Москве");

  console.log("Задача без общего ключа выполняется всегда:");
  woken.length = 0;
  store.addWakeup({ owner: OWNER, prompt: "разовое дело", runAt: past });
  await tick();
  check("без dedupeKey замок не нужен", woken.length === 1 && woken[0].prompt === "разовое дело");

  console.log("Просроченный по TTL cron снимается:");
  store.addCron({
    owner: OWNER, expression: "*/5 * * * *", timezone: TZ, prompt: "старое задание",
    nextRunAt: past, expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  woken.length = 0;
  await tick();
  check("истёкшее задание удалено", store.listCrons(OWNER).every((c) => c.prompt !== "старое задание"));
  check("истёкшее задание не будило", woken.every((w) => w.prompt !== "старое задание"));

  console.log("Сломанное выражение не крутится вечно:");
  store.addCron({
    owner: OWNER, expression: "не cron вовсе", timezone: TZ, prompt: "битое",
    nextRunAt: past, expiresAt: new Date(Date.now() + 86400_000).toISOString(),
  });
  await tick();
  check("битый cron снят, а не пытается снова", store.listCrons(OWNER).every((c) => c.prompt !== "битое"));
  check("отказ объяснён в логе", logs.some((l) => l.includes("больше не разбирается")));

  console.log("Падение хода не роняет мост:");
  store.addWakeup({ owner: OWNER, prompt: "упадёт", runAt: past });
  let threw = false;
  try {
    await tick({
      wake: async () => {
        throw new Error("Codex недоступен");
      },
    });
  } catch {
    threw = true;
  }
  check("исключение не выходит наружу", threw === false);
  // Молча проглоченный отказ выглядел бы как сработавший будильник.
  check("оператору сказали о сбое", sent.some((m) => m.includes("запланированное пробуждение")));

  console.log("Недоступный оператор тоже не роняет мост:");
  store.addWakeup({ owner: OWNER, prompt: "двойной отказ", runAt: past });
  let threwAgain = false;
  try {
    await tick({
      wake: async () => {
        throw new Error("Codex недоступен");
      },
      notifyOperator: async () => {
        throw new Error("Telegram недоступен");
      },
    });
  } catch {
    threwAgain = true;
  }
  check("отказ обоих каналов пережит", threwAgain === false);
} finally {
  removeTestDir(stateDir);
}

console.log("");
if (failed > 0) {
  console.log("ПРОВАЛЕНО: " + failed + ", пройдено: " + passed);
  process.exit(1);
}
console.log("Все проверки пройдены: " + passed);
