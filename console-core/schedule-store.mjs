// Хранилище расписаний агента: cron-задания, разовые пробуждения, замки дедупликации.
//
// ФАЙЛ, А НЕ БАЗА. В ТЗ агента написано «хранить в БД», но базы у панели нет и заводить
// её ради десятка строк — лишний движок в обвязке, которая обязана просто работать.
// Нужны ровно две гарантии, и обе даёт файловая система:
//   * пережить перезапуск моста — обычный JSON на диске;
//   * атомарный захват замка — O_EXCL при создании файла, атомарный на уровне ОС.
// Запись идёт через временный файл + rename: оборванная на середине запись не оставит
// половину расписания (rename атомарен, частично записанный tmp просто останется мусором).
//
// Правки «прочитал — изменил — записал» идут под замком файла (file-lock.mjs): расписание
// правят несколько процессов — мост, его инструмент расписаний и планировщик таймеров
// панели (пробуждение спящего моста). Без замка запись одного в ту же миллисекунду затирала
// пробуждение другого, и агент не просыпался, хотя в панели стояло «передано».
//
// Изоляция по владельцу сделана сразу, хотя Codex-агент пока один: у каждой записи есть
// `owner` (каталог состояния агента), и удаление чужого невозможно. Добавлять это потом,
// когда агентов станет двое, значит переписывать хранилище на живых данных.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { withFileLock } from "./file-lock.mjs";
import { readJsonRequired, writeFileAtomic } from "./fsutil.mjs";

const EMPTY = { version: 1, crons: [], wakeups: [], locks: {} };

export class ScheduleStore {
  /** @param {string} dir каталог состояния агента (там же state.json моста) */
  constructor(dir) {
    this.dir = dir;
    this.file = join(dir, "schedule.json");
    this.locksDir = join(dir, "schedule-locks");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    if (!existsSync(this.locksDir)) mkdirSync(this.locksDir, { recursive: true });
  }

  read({ strict = false } = {}) {
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      return {
        version: 1,
        crons: Array.isArray(parsed.crons) ? parsed.crons : [],
        wakeups: Array.isArray(parsed.wakeups) ? parsed.wakeups : [],
        locks: parsed.locks && typeof parsed.locks === "object" ? parsed.locks : {},
      };
    } catch (error) {
      // Правка (strict) не начинается с пустого, если файл просто не прочитался (занят
      // антивирусом): запись поверх стёрла бы всё расписание.
      if (strict && error?.code && error.code !== "ENOENT") throw error;
      // Нет файла — первый запуск. Битый файл — тоже начинаем с чистого, но ГРОМКО:
      // молча потерянное расписание выглядит как «агент больше не просыпается».
      if (error?.code !== "ENOENT") console.error(`[schedule] файл расписаний повреждён, начинаю заново: ${error}`);
      return structuredClone(EMPTY);
    }
  }

  /** Правка под замком: fn(data) меняет данные и возвращает { result, changed }. */
  mutate(fn) {
    return this.locked(() => {
      const data = this.read({ strict: true });
      const { result, changed } = fn(data);
      if (changed) this.write(data);
      return result;
    });
  }

  /** Держат миллисекунды: замок зависшего процесса снимается через 5 с, раньше, чем ждущий
   *  (10 с) сдастся, — иначе мост после сбоя минуту не мог бы записать расписание. */
  locked(fn) {
    return withFileLock(`${this.file}.lock`, fn, { staleMs: 5000, busy: () => new Error(`schedule store busy: ${this.file}`) });
  }

  write(data) {
    writeFileAtomic(this.file, JSON.stringify(data, null, 2));
  }

  /** Имя файла-замка из произвольного ключа.
   *
   *  Ключи дедупликации выглядят как `missing-covers:2026-08-20:Europe/Moscow`, а
   *  Windows не принимает в имени файла `:` (разделитель NTFS-потока) и `/`. Поймано
   *  прогоном теста: захват падал ENOENT ещё до того, как замок кому-то помешал.
   *  Чистим запрещённое и дописываем короткий хеш ИСХОДНОГО ключа — иначе два разных
   *  ключа, схлопнувшись в одинаковое имя, молча делили бы один замок. */
  lockPath(key) {
    const raw = String(key);
    const readable = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120);
    const digest = createHash("sha256").update(raw).digest("hex").slice(0, 12);
    return join(this.locksDir, `${readable}.${digest}.lock`);
  }

  /** Атомарный захват на сутки-ключ. true — захватил я, false — уже держит кто-то. */
  acquireLock(key, { ttlSeconds = 6 * 60 * 60 } = {}) {
    const path = this.lockPath(key);
    const create = () => {
      try {
        // 'wx' = O_CREAT|O_EXCL: если файл уже есть, ОС откажет. Именно это делает
        // проверку и захват ОДНОЙ операцией — «проверил, потом создал» пропустил бы
        // второй будильник в щель между двумя действиями.
        writeFileSync(path, JSON.stringify({ key, at: new Date().toISOString() }), { encoding: "utf8", flag: "wx" });
        return true;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        return false;
      }
    };
    // Нечитаемая отметка — занято: лучше пропустить тик, чем сделать работу дважды.
    const expired = () => {
      try { return Date.now() - Date.parse(readJsonRequired(path).at) > ttlSeconds * 1000; } catch { return false; }
    };
    if (create()) return true;
    if (!expired()) return false;
    // Протухшая отметка упавшего процесса не держит задачу вечно. Снимают её по одному, под
    // замком хранилища, и перечитав: опоздавший иначе стёр бы уже новую, и работу сделали бы двое.
    return this.locked(() => {
      if (!expired()) return false;
      unlinkSync(path);
      return create();
    });
  }

  releaseLock(key) {
    try {
      unlinkSync(this.lockPath(key));
      return true;
    } catch {
      return false;
    }
  }

  addCron({ owner, expression, timezone, prompt, idempotencyKey, dedupeKey, nextRunAt, expiresAt }) {
    return this.mutate((data) => {
      // Идемпотентность: повтор того же запроса возвращает уже созданное задание, а не
      // плодит близнеца. Иначе агент, не получивший ответа из-за обрыва, задвоил бы расписание.
      if (idempotencyKey) {
        const existing = data.crons.find((c) => c.owner === owner && c.idempotencyKey === idempotencyKey);
        if (existing) return { result: { job: existing, created: false }, changed: false };
      }
      const job = {
        jobId: randomUUID(),
        owner,
        expression,
        timezone,
        prompt,
        idempotencyKey: idempotencyKey || null,
        dedupeKey: dedupeKey || null,
        createdAt: new Date().toISOString(),
        nextRunAt,
        expiresAt,
        lastRunAt: null,
      };
      data.crons.push(job);
      return { result: { job, created: true }, changed: true };
    });
  }

  removeCron({ owner, jobId }) {
    return this.mutate((data) => {
      const index = data.crons.findIndex((c) => c.jobId === jobId && c.owner === owner);
      if (index < 0) return { result: false, changed: false };
      data.crons.splice(index, 1);
      return { result: true, changed: true };
    });
  }

  listCrons(owner) {
    return this.read().crons.filter((c) => c.owner === owner);
  }

  addWakeup({ owner, prompt, runAt, idempotencyKey, dedupeKey }) {
    return this.mutate((data) => {
      if (idempotencyKey) {
        const existing = data.wakeups.find((w) => w.owner === owner && w.idempotencyKey === idempotencyKey);
        if (existing) return { result: { wakeup: existing, created: false }, changed: false };
      }
      const wakeup = {
        wakeupId: randomUUID(),
        owner,
        prompt,
        runAt,
        idempotencyKey: idempotencyKey || null,
        dedupeKey: dedupeKey || null,
        createdAt: new Date().toISOString(),
      };
      data.wakeups.push(wakeup);
      return { result: { wakeup, created: true }, changed: true };
    });
  }

  removeWakeup({ owner, wakeupId }) {
    return this.mutate((data) => {
      const index = data.wakeups.findIndex((w) => w.wakeupId === wakeupId && w.owner === owner);
      if (index < 0) return { result: false, changed: false };
      data.wakeups.splice(index, 1);
      return { result: true, changed: true };
    });
  }

  listWakeups(owner) {
    return this.read().wakeups.filter((w) => w.owner === owner);
  }

  /** Что пора запускать на момент `now`: просроченные cron-тики и разовые пробуждения. */
  due(now = new Date()) {
    const data = this.read();
    const moment = now.getTime();
    return {
      crons: data.crons.filter((c) => new Date(c.nextRunAt).getTime() <= moment),
      wakeups: data.wakeups.filter((w) => new Date(w.runAt).getTime() <= moment),
      expired: data.crons.filter((c) => c.expiresAt && new Date(c.expiresAt).getTime() <= moment),
    };
  }

  /** Отметить состоявшийся тик и назначить следующий (или снять задание по TTL). */
  markCronRun({ jobId, nextRunAt, lastRunAt = new Date().toISOString() }) {
    return this.mutate((data) => {
      const job = data.crons.find((c) => c.jobId === jobId);
      if (!job) return { result: null, changed: false };
      job.lastRunAt = lastRunAt;
      job.nextRunAt = nextRunAt;
      return { result: job, changed: true };
    });
  }
}
