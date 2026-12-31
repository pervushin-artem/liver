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
import { closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { isLockContention, readJsonOrDefault } from "./fsutil.mjs";

export const LOCK_STALE_MS = 30_000;

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function holderOf(lock) {
  return readJsonOrDefault(lock, {}); // нечитаем или исчез — владельца не знаем
}

/**
 * Одна попытка взять замок: { token } — взят; { again: true } — снят протухший, пробовать сразу;
 * {} — занят. alive(pid) — жив ли владелец замка (без неё — только возраст).
 */
function takeLock(lock, { staleMs, alive }) {
  const token = randomBytes(8).toString("hex");
  try {
    const fd = openSync(lock, "wx");
    try { writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token })); } finally { closeSync(fd); }
    return { token };
  } catch (error) {
    if (!isLockContention(error)) throw error;
    const holder = holderOf(lock);
    // Замок исчез сам — возраст 0: не снимать, а через паузу попробовать снова.
    // Повтор в обход паузы и срока при постоянном отказе был бы вечным циклом.
    let age = 0;
    try { age = Date.now() - statSync(lock).mtimeMs; } catch { /* исчез — возраст 0 */ }
    if (!((alive && holder.pid && !alive(holder.pid) && age > 200) || age > staleMs)) return {};
    const aside = `${lock}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
    try { renameSync(lock, aside); rmSync(aside, { force: true }); } catch { /* снял другой ждущий — пробуем взять */ }
    return { again: true };
  }
}
const dropLock = (lock, token) => { if (holderOf(lock).token === token) rmSync(lock, { force: true }); };

/**
 * Замок для работы дольше миллисекунд (асинхронной): занят — null сразу, без ожидания; взят —
 * функция, которая его снимает. staleMs — заведомо больше самой долгой работы под замком.
 */
export function tryFileLock(lock, { staleMs, alive = null }) {
  mkdirSync(dirname(lock), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    const { token, again } = takeLock(lock, { staleMs, alive });
    if (token) return () => dropLock(lock, token);
    if (!again) return null;
  }
  return null;
}

/**
 * fn() под замком lock. alive(pid) — жив ли владелец замка (без неё — только возраст);
 * busy() — ошибка «не дождались» (по умолчанию простая Error).
 */
export function withFileLock(lock, fn, { timeoutMs = 10_000, staleMs = LOCK_STALE_MS, alive = null, busy = () => new Error(`file lock busy: ${lock}`) } = {}) {
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let token;
  for (;;) {
    const got = takeLock(lock, { staleMs, alive });
    token = got.token;
    if (token) break;
    if (got.again) continue;
    if (Date.now() > deadline) throw busy();
    sleepSync(25);
  }
  try { return fn(); } finally { dropLock(lock, token); }
}
