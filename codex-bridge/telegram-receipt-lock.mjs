// Межпроцессный замок файла квитанций (telegram-receipt-store.mjs): очередь задач по файлу внутри
// процесса и общий файловый замок панели (console-core/file-lock.mjs) между процессами. Здесь —
// только ожидание: работа под замком асинхронная, и мост в это время не стоит.
import { setTimeout as delay } from "node:timers/promises";

import { tryFileLock } from "../console-core/file-lock.mjs";
import { TelegramReceiptLockTimeoutError } from "./telegram-receipt-common.mjs";

export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
export const DEFAULT_LOCK_POLL_MS = 10;
/** Под замком — одно чтение и одна запись файла. Старше — брошен, чей бы номер в нём ни стоял;
 *  меньше срока ожидания: ждущий дождётся снятия, а не сдастся раньше. */
export const LOCK_STALE_MS = 20_000;

const fileQueues = new Map();

/**
 * task(held) — по очереди и под замком. held() — замок всё ещё наш: запись, простоявшая дольше
 * LOCK_STALE_MS (сон компьютера), спрашивает, прежде чем лечь поверх чужой.
 */
export function enqueueFile(file, task, lockOptions) {
  const previous = fileQueues.get(file) ?? Promise.resolve();
  const current = previous.catch(() => { /* о своём сбое сказала та задача, очередь идёт дальше */ }).then(async () => {
    const release = await takeLock(`${file}.lock`, lockOptions);
    try { return await task(release.held); } finally { release(); }
  });
  fileQueues.set(file, current);
  return current.finally(() => {
    if (fileQueues.get(file) === current) fileQueues.delete(file);
  });
}

async function takeLock(lock, { lockTimeoutMs, lockPollMs, isProcessAlive }) {
  const deadline = Date.now() + lockTimeoutMs;
  const alive = (pid) => receiptOwnerIsAlive(pid, isProcessAlive);
  for (;;) {
    const release = tryFileLock(lock, { staleMs: LOCK_STALE_MS, alive });
    if (release) return release;
    const left = deadline - Date.now();
    if (left <= 0) throw new TelegramReceiptLockTimeoutError(`timed out waiting for Telegram receipt store lock: ${lock}`);
    await delay(Math.min(lockPollMs, left));
  }
}

/** Жив ли владелец; не узнать — жив: его квитанцию или замок трогать нельзя. */
export function receiptOwnerIsAlive(pid, isProcessAlive) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { return isProcessAlive(pid) !== false; } catch { return true; }
}
