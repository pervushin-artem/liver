// Тик планировщика: кого разбудить и в каком порядке.
//
// Вынесено из bridge.mjs по той же причине, по которой у панели вынесено решение
// «кого будить»: bridge.mjs при загрузке ПОДНИМАЕТ мост (нужны токен, сеть, Codex),
// и в тест его не подключить. Здесь только логика, без внешних эффектов: всё, что
// уходит наружу (пробуждение агента, сообщение оператору, печать), приходит
// параметрами. Тест подставляет свои и проверяет НАСТОЯЩИЙ код, а не пересказ.

/** Дата тика в таймзоне расписания — часть ключа дедупликации: «…:2026-08-20». */
export function scheduleDayKey(at, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

/**
 * Один проход планировщика.
 *
 * ПОРЯДОК ВАЖЕН и взят из ТЗ агента: сначала захват общего замка, потом работа. Cron и
 * разовое пробуждение будят ОДНУ задачу, и без замка работа сделается дважды — для
 * художника это повторные production-загрузки картинок. Замок берётся на ключ вида
 * `<dedupeKey>:<дата тика>:<таймзона>`: он общий для обоих будильников и меняется каждый
 * день, поэтому завтра задача снова выполнится.
 *
 * Расписание сдвигается ДО пробуждения, а не после: если ход упадёт, тик не должен
 * повторяться бесконечно — следующий запуск уже назначен, а о падении узнает оператор.
 */
export async function runScheduleTick({
  store,
  now = new Date(),
  timezone,
  nextRun,
  wake,
  notifyOperator,
  log = () => {},
  logError = () => {},
}) {
  let due;
  try {
    due = store.due(now);
  } catch (error) {
    logError(`не смог прочитать расписание: ${error?.message || error}`);
    return { woken: 0, skipped: 0 };
  }

  let woken = 0;
  let skipped = 0;

  // Просроченные по TTL задания снимаем молча: семь суток без продления означают, что
  // задача больше никому не нужна (агент продлевает их сам на каждом успешном тике).
  for (const job of due.expired) {
    if (store.removeCron({ owner: job.owner, jobId: job.jobId })) {
      log(`снял просроченный cron ${job.jobId} (${job.expression})`);
    }
  }

  for (const job of due.crons) {
    if (due.expired.some((e) => e.jobId === job.jobId)) continue;
    let following;
    try {
      following = nextRun(job.expression, job.timezone || timezone, now);
    } catch (error) {
      // Битое выражение не должно крутиться в каждом тике: снимаем задание, а не пытаемся снова.
      logError(`cron ${job.jobId} больше не разбирается (${error?.message || error}) — снимаю`);
      store.removeCron({ owner: job.owner, jobId: job.jobId });
      continue;
    }
    store.markCronRun({ jobId: job.jobId, nextRunAt: following.toISOString() });
    const result = await wakeForSchedule({
      kind: "cron", id: job.jobId, prompt: job.prompt, dedupeKey: job.dedupeKey,
      at: now, store, timezone, wake, notifyOperator, log, logError,
    });
    if (result) woken++;
    else skipped++;
  }

  for (const wakeup of due.wakeups) {
    // Разовое пробуждение снимаем ДО хода: оно одноразовое по определению, и повторный
    // тик не должен поднять его снова, чем бы ход ни кончился.
    store.removeWakeup({ owner: wakeup.owner, wakeupId: wakeup.wakeupId });
    const result = await wakeForSchedule({
      kind: "wakeup", id: wakeup.wakeupId, prompt: wakeup.prompt, dedupeKey: wakeup.dedupeKey,
      at: now, store, timezone, wake, notifyOperator, log, logError,
    });
    if (result) woken++;
    else skipped++;
  }

  return { woken, skipped };
}

async function wakeForSchedule({ kind, id, prompt, dedupeKey, at, store, timezone, wake, notifyOperator, log, logError }) {
  if (dedupeKey) {
    const key = `${dedupeKey}:${scheduleDayKey(at, timezone)}:${timezone}`;
    if (!store.acquireLock(key)) {
      log(`${kind} ${id}: задача «${key}» уже выполнена другим будильником — пропускаю`);
      return false;
    }
    log(`${kind} ${id}: захватил «${key}»`);
  }
  log(`${kind} ${id}: бужу агента`);
  try {
    await wake({ kind, id, prompt });
    return true;
  } catch (error) {
    // Молча проглоченный отказ выглядел бы как сработавший будильник — оператор узнаёт.
    logError(`${kind} ${id}: разбудить не удалось — ${error?.message || error}`);
    try {
      await notifyOperator(`Не удалось выполнить запланированное пробуждение: ${error?.message || error}`);
    } catch {
      // Канал до оператора тоже недоступен — в лог уже написано, мост ронять незачем.
    }
    return false;
  }
}
