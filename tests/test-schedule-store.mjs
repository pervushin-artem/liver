// Хранилище расписаний — исполнением, на настоящих файлах во временном каталоге.
//
// Главное здесь — дедупликация. Оба будильника (cron и разовый) будят ОДНУ задачу, и
// без атомарного замка работа сделается дважды: в случае Codex-агента это повторные
// production-загрузки картинок. Проверяем именно это, а не «функция вернула объект».
import { mkdtempSync, existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { withFs } from "./helpers/fs-fault.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ScheduleStore } from "../console-core/schedule-store.mjs";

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

const dir = mkdtempSync(join(tmpdir(), "codex-schedule-"));
const OWNER = "codex-agent";
const OTHER = "telegram-someone-else";

try {
  const store = new ScheduleStore(dir);

  console.log("Замок дедупликации:");
  const key = "missing-covers:2026-08-20:Europe/Moscow";
  check("первый захват удался", store.acquireLock(key) === true);
  check("второй захват того же ключа отбит", store.acquireLock(key) === false);
  check("другой день — свой замок", store.acquireLock("missing-covers:2026-08-21:Europe/Moscow") === true);

  // Протухший замок от упавшего процесса не должен держать задачу вечно.
  const stale = "stale-key";
  store.acquireLock(stale);
  writeFileSync(store.lockPath(stale),
    JSON.stringify({ key: stale, at: new Date(Date.now() - 24 * 3600_000).toISOString() }), "utf8");
  check("протухший замок перехватывается", store.acquireLock(stale, { ttlSeconds: 3600 }) === true);

  // Отметки прошлых дней не копятся: новый захват убирает те, что старше двух суток.
  const ago = (ms) => new Date(Date.now() - ms);
  utimesSync(store.lockPath(key), ago(3 * 86_400_000), ago(3 * 86_400_000));
  utimesSync(store.lockPath(stale), ago(86_400_000), ago(86_400_000));
  check("новый день — новая отметка", store.acquireLock("missing-covers:2026-08-25:Europe/Moscow") === true);
  check("старая отметка убрана, вчерашняя на месте", !existsSync(store.lockPath(key)) && existsSync(store.lockPath(stale)));

  console.log("Cron-задания:");
  const created = store.addCron({
    owner: OWNER, expression: "34 9 * * *", timezone: "Europe/Moscow", prompt: "проверь обложки",
    idempotencyKey: "covers-daily", nextRunAt: "2026-08-20T06:34:00.000Z", expiresAt: "2026-08-27T06:34:00.000Z",
  });
  check("задание создано с id", Boolean(created.job.jobId) && created.created === true);

  const again = store.addCron({
    owner: OWNER, expression: "34 9 * * *", timezone: "Europe/Moscow", prompt: "проверь обложки",
    idempotencyKey: "covers-daily", nextRunAt: "2026-08-20T06:34:00.000Z", expiresAt: "2026-08-27T06:34:00.000Z",
  });
  // Иначе оборванный ответ на создание оставил бы агента с двумя одинаковыми расписаниями.
  check("повтор по ключу не плодит близнеца", again.created === false && again.job.jobId === created.job.jobId);
  check("в списке ровно одно", store.listCrons(OWNER).length === 1);

  console.log("Изоляция по владельцу:");
  check("чужой не видит задание", store.listCrons(OTHER).length === 0);
  check("чужой не может удалить", store.removeCron({ owner: OTHER, jobId: created.job.jobId }) === false);
  check("задание на месте после чужой попытки", store.listCrons(OWNER).length === 1);

  console.log("Что пора запускать:");
  const due = store.due(new Date("2026-08-20T06:40:00.000Z"));
  check("просроченный тик виден", due.crons.length === 1);
  const notYet = store.due(new Date("2026-08-20T06:00:00.000Z"));
  check("будущий тик не трогаем", notYet.crons.length === 0);

  const marked = store.markCronRun({ jobId: created.job.jobId, nextRunAt: "2026-08-21T06:34:00.000Z" });
  check("после тика назначен следующий запуск", marked.nextRunAt === "2026-08-21T06:34:00.000Z" && Boolean(marked.lastRunAt));
  check("тот же момент больше не просрочен",
    store.due(new Date("2026-08-20T06:40:00.000Z")).crons.length === 0);

  console.log("Разовые пробуждения:");
  const wake = store.addWakeup({ owner: OWNER, prompt: "догони обложки", runAt: "2026-08-21T06:34:00.000Z", idempotencyKey: "covers-wakeup" });
  check("пробуждение создано", Boolean(wake.wakeup.wakeupId));
  check("повтор по ключу не плодит близнеца",
    store.addWakeup({ owner: OWNER, prompt: "догони обложки", runAt: "2026-08-21T06:34:00.000Z", idempotencyKey: "covers-wakeup" }).created === false);
  check("чужой не может отменить", store.removeWakeup({ owner: OTHER, wakeupId: wake.wakeup.wakeupId }) === false);
  check("свой отменяет", store.removeWakeup({ owner: OWNER, wakeupId: wake.wakeup.wakeupId }) === true);

  console.log("Переживает перезапуск:");
  const reopened = new ScheduleStore(dir);
  check("расписание читается новым процессом", reopened.listCrons(OWNER).length === 1);
  check("файл лежит на диске", existsSync(join(dir, "schedule.json")));

  console.log("Несколько процессов правят расписание разом:");
  // Мост, его инструмент расписаний и планировщик таймеров панели пишут один файл. Без замка
  // «прочитал — дописал — записал» одного затирал запись другого: пробуждение спящего моста
  // от таймера пропадало, а в панели стояло «передано».
  const raceDir = mkdtempSync(join(tmpdir(), "codex-schedule-race-"));
  try {
    const storeUrl = pathToFileURL(join(import.meta.dirname, "..", "console-core", "schedule-store.mjs")).href;
    const writer = (tag) => new Promise((resolve, reject) => {
      const code = `const { ScheduleStore } = await import(${JSON.stringify(storeUrl)}); const s = new ScheduleStore(process.argv[1]);`
        + ` for (let i = 0; i < 40; i++) s.addWakeup({ owner: "o", prompt: "p", runAt: "2026-08-21T06:34:00.000Z", idempotencyKey: "${tag}-" + i });`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", code, raceDir], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      child.stderr.on("data", (d) => { err += d; });
      child.on("error", reject);
      child.on("exit", (status) => (status === 0 ? resolve() : reject(new Error(err || `exit ${status}`))));
    });
    const runs = await Promise.allSettled([writer("a"), writer("b"), writer("c")]);
    const crashed = runs.filter((r) => r.status === "rejected").map((r) => String(r.reason?.message ?? r.reason).split("\n")[0]);
    check("ни один писатель не упал", crashed.length === 0, crashed.join(" | "));
    const wakeups = new ScheduleStore(raceDir).listWakeups("o");
    check("ни одно пробуждение не затёрто соседом", wakeups.length === 120, `осталось ${wakeups.length} из 120`);
    check("замок файла снят после правок", !existsSync(join(raceDir, "schedule.json.lock")));
  } finally {
    removeTestDir(raceDir);
  }

  console.log("Битый файл не роняет мост:");
  writeFileSync(join(dir, "schedule.json"), "{ это не json", "utf8");
  const afterCorruption = new ScheduleStore(dir);
  check("читается как пустое, без исключения", afterCorruption.listCrons(OWNER).length === 0);
  const aside = () => readdirSync(dir).filter((name) => name.startsWith("schedule.json.corrupt-"));
  check("испорченный файл отложен рядом целым", aside().length === 1 && readFileSync(join(dir, aside()[0]), "utf8") === "{ это не json");
  writeFileSync(join(dir, "schedule.json"), JSON.stringify({ crons: "не список" }), "utf8");
  afterCorruption.addWakeup({ owner: OWNER, prompt: "новое", runAt: "2026-08-21T06:34:00.000Z" });
  check("не того вида — тоже, а правка ложится на чистое", aside().length === 2 && afterCorruption.listWakeups(OWNER).length === 1);

  console.log("Занятый файл — не пустой:");
  const before = readFileSync(join(dir, "schedule.json"), "utf8");
  const busy = (original) => (path, ...rest) => {
    if (String(path).endsWith("schedule.json")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    return original(path, ...rest);
  };
  const refused = (action) => { try { withFs("readFileSync", busy, action); return false; } catch (error) { return error.code === "EBUSY"; } };
  check("чтение отказывает, а не отвечает «расписаний нет»", refused(() => afterCorruption.due(new Date())));
  check("правка отказывает и файл не трогает", refused(() => afterCorruption.addWakeup({ owner: OWNER, prompt: "x", runAt: "2026-08-21T06:34:00.000Z" }))
    && readFileSync(join(dir, "schedule.json"), "utf8") === before && aside().length === 2);
  let blinks = 2;
  const blink = (original) => (path, ...rest) => (String(path).endsWith("schedule.json") && blinks-- > 0 ? busy(original)(path) : original(path, ...rest));
  check("занят на миг — прочитан повтором", withFs("readFileSync", blink, () => afterCorruption.listWakeups(OWNER)).length === 1);
} finally {
  removeTestDir(dir);
}

console.log("");
if (failed > 0) {
  console.log(`ПРОВАЛЕНО: ${failed}, пройдено: ${passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
