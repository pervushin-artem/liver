// Расчёт «каким заданиям пора сработать» для панели.
//
// Существует ради одного: НЕ писать второй разбор cron-выражений. Рабочий разбор
// уже есть в codex-bridge/cron-schedule.mjs, он покрыт тестами и используется
// мостом Codex. Вторая реализация на PowerShell неминуемо разошлась бы с первой,
// причём молча — расхождение проявилось бы через сутки не сработавшим заданием.
//
// Панель вызывает этот файл раз в минуту и передаёт весь набор заданий разом:
// запуск процесса стоит десятки миллисекунд, и делать его на каждое задание было
// бы расточительно при сотне агентов.
//
// Вход  (stdin, JSON): { now?, timeZone?, jobs: [{ id, cron, after }] }
//   after — от какого момента искать следующий запуск: это время последнего
//   срабатывания, а при его отсутствии — время создания задания.
// Выход (stdout, JSON): { ok, results: [{ id, nextRun, due, error }] }
//
// Ошибка в ОДНОМ задании не должна ронять весь расчёт: кривое выражение у одного
// агента иначе остановило бы расписание всему флоту. Поэтому ошибки возвращаются
// по каждому заданию отдельно.

import { readFileSync } from "node:fs";

import { nextRun } from "../codex-bridge/cron-schedule.mjs";

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

async function main() {
  // Путь к файлу вместо потока — не украшение. Панель работает в Windows
  // PowerShell 5.1, где текст, отданный в конвейер, проходит через кодировку
  // консоли и кириллица в задании превращается в мусор. Чтение файла как UTF-8
  // снимает этот класс целиком.
  const raw = process.argv[2] ? readFileSync(process.argv[2], "utf8") : await readStdin();
  let input;
  try {
    input = JSON.parse(raw || "{}");
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: `вход не разобран: ${error.message}` }));
    return;
  }

  // Задания Claude заводятся в местном времени пользователя — «0 9 * * *»
  // означает девять утра здесь, без перевода часовых поясов.
  const timeZone = input.timeZone || localTimeZone();
  const now = input.now ? new Date(input.now) : new Date();
  if (Number.isNaN(now.getTime())) {
    process.stdout.write(JSON.stringify({ ok: false, error: "неразбираемое «сейчас»" }));
    return;
  }

  const results = [];
  for (const job of Array.isArray(input.jobs) ? input.jobs : []) {
    const id = String(job?.id ?? "");
    const after = job?.after ? new Date(job.after) : null;
    if (!after || Number.isNaN(after.getTime())) {
      results.push({ id, due: false, error: "не задан момент отсчёта" });
      continue;
    }
    try {
      const next = nextRun(String(job.cron ?? ""), timeZone, after);
      results.push({ id, nextRun: next.toISOString(), due: next.getTime() <= now.getTime() });
    } catch (error) {
      results.push({ id, due: false, error: String(error?.message ?? error) });
    }
  }

  process.stdout.write(JSON.stringify({ ok: true, timeZone, results }));
}

main().catch((error) => {
  process.stdout.write(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
  process.exitCode = 1;
});
