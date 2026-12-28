// Замок на файл для коротких правок «прочитал — изменил — записал» несколькими процессами.
//
// O_EXCL при создании файла-замка — проверка и захват одной операцией ОС. Замок держат
// миллисекунды; оставшийся от упавшего процесса снимается по смерти владельца (если вызвавший
// дал проверку alive) или по возрасту — staleMs на порядки дольше любого настоящего удержания.
// Ждём со сроком: не дождались — исключение busy(), а не правка без замка.
//
// Протухший замок снимается переименованием: из двух ждущих его переименует ровно один, и
// второй не удалит свежий замок первого. Снимает замок только его владелец — по своему
// жетону в файле: замок, перехваченный как протухший, чужой finally не тронет.

import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { isLockContention, stripBom } from "./fsutil.mjs";

export const LOCK_STALE_MS = 30_000;

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function holderOf(lock) {
  try { return JSON.parse(stripBom(readFileSync(lock, "utf8"))); } catch { return {}; } // нечитаем или исчез — владельца не знаем
}

/**
 * fn() под замком lock. alive(pid) — жив ли владелец замка (без неё — только возраст);
 * busy() — ошибка «не дождались» (по умолчанию простая Error).
 */
export function withFileLock(lock, fn, { timeoutMs = 10_000, staleMs = LOCK_STALE_MS, alive = null, busy = () => new Error(`file lock busy: ${lock}`) } = {}) {
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = randomBytes(8).toString("hex");
  for (;;) {
    try {
      const fd = openSync(lock, "wx");
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token })); } finally { closeSync(fd); }
      break;
    } catch (error) {
      if (!isLockContention(error)) throw error;
      const holder = holderOf(lock);
      // Замок исчез сам — возраст 0: не снимать, а через паузу попробовать снова.
      // Повтор в обход паузы и срока при постоянном отказе был бы вечным циклом.
      let age = 0;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { /* исчез — возраст 0 */ }
      if ((alive && holder.pid && !alive(holder.pid) && age > 200) || age > staleMs) {
        const aside = `${lock}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
        try { renameSync(lock, aside); rmSync(aside, { force: true }); } catch { /* снял другой ждущий — пробуем взять */ }
        continue;
      }
      if (Date.now() > deadline) throw busy();
      sleepSync(25);
    }
  }
  try { return fn(); } finally { if (holderOf(lock).token === token) rmSync(lock, { force: true }); }
}
