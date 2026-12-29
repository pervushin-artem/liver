// Межпроцессный замок файла квитанций (telegram-receipt-store.mjs): очередь задач по файлу
// внутри процесса, файл .lock с владельцем (pid, token) между процессами, снятие замка
// умершего владельца через карантин, повторы при «удаление в процессе» на Windows.
import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  TelegramReceiptLockCorruptError, TelegramReceiptLockTimeoutError, TelegramReceiptStateError, isPlainObject,
} from "./telegram-receipt-common.mjs";

const LOCK_VERSION = 1;
export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
export const DEFAULT_LOCK_POLL_MS = 10;

const fileQueues = new Map();

export function enqueueFile(file, task, lockOptions) {
  const previous = fileQueues.get(file) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => withInterprocessMutex(file, task, lockOptions));
  fileQueues.set(file, current);
  return current.finally(() => {
    if (fileQueues.get(file) === current) fileQueues.delete(file);
  });
}

async function withInterprocessMutex(storeFile, task, options) {
  const release = await acquireInterprocessMutex(storeFile, options);
  try {
    return await task();
  } finally {
    await release();
  }
}

// A name another process has just deleted stays "delete pending" for a moment on
// Windows: touching it fails with one of these codes instead of EEXIST/ENOENT.
// That is contention, so wait within the normal deadline. Elsewhere the same codes
// are real permission errors. (The same rule for console-core: isLockContention in
// fsutil.mjs; the bridge may be copied out of the repository, so no import.)
function isWindowsTransient(error) {
  return process.platform === "win32" && ["EPERM", "EBUSY", "EACCES"].includes(error?.code);
}

async function acquireInterprocessMutex(storeFile, {
  lockTimeoutMs,
  lockPollMs,
  isProcessAlive,
}) {
  const lockFile = `${storeFile}.lock`;
  const startedAt = Date.now();
  const token = randomUUID();
  const owner = {
    version: LOCK_VERSION,
    pid: process.pid,
    token,
    createdAt: new Date().toISOString(),
  };
  await mkdir(dirname(storeFile), { recursive: true });
  let lastTransient;

  for (;;) {
    const candidate = `${lockFile}.candidate.${process.pid}.${randomUUID()}`;
    let handle = null;
    try {
      handle = await open(candidate, "wx");
      await handle.writeFile(`${JSON.stringify(owner)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      await link(candidate, lockFile);
      // The hard link at the fixed name is the lock. Failure to remove this
      // unique candidate is harmless and must not strand the acquired lock.
      await unlinkWithWindowsRetries(candidate, lockPollMs).catch(() => {});
      return () => releaseInterprocessMutex(lockFile, token, lockPollMs);
    } catch (error) {
      await handle?.close().catch(() => {});
      await unlink(candidate).catch(() => {});
      if (isWindowsTransient(error)) lastTransient = error;
      else if (error?.code !== "EEXIST") throw error;
      else lastTransient = undefined;
    }

    // After a transient failure nothing is known about the lock: just wait.
    if (!lastTransient && await reapDeadMutex(lockFile, { isProcessAlive })) continue;
    if (Date.now() - startedAt >= lockTimeoutMs) {
      throw new TelegramReceiptLockTimeoutError(
        `timed out waiting for Telegram receipt store lock: ${lockFile}`,
        lastTransient ? { cause: lastTransient } : undefined,
      );
    }
    await delay(Math.min(lockPollMs, Math.max(1, lockTimeoutMs - (Date.now() - startedAt))));
  }
}

async function releaseInterprocessMutex(lockFile, token, retryDelayMs) {
  // Giving up here would leave the lock held by a live process forever.
  const owner = await readMutexOwnerWithWindowsRetries(lockFile, retryDelayMs);
  if (owner.token !== token) {
    throw new TelegramReceiptStateError("Telegram receipt store lock ownership changed unexpectedly");
  }
  await unlinkWithWindowsRetries(lockFile, retryDelayMs);
}

async function reapDeadMutex(lockFile, { isProcessAlive }) {
  const reaperDirectory = `${lockFile}.reaper`;
  try {
    await mkdir(reaperDirectory);
  } catch (error) {
    if (error?.code === "EEXIST" || isWindowsTransient(error)) return false;
    throw error;
  }

  try {
    let owner;
    try {
      owner = await readMutexOwner(lockFile);
    } catch (error) {
      if (error?.code === "ENOENT") return true;
      if (isWindowsTransient(error)) return false;
      throw error;
    }
    if (await receiptOwnerIsAlive(owner.pid, isProcessAlive)) return false;

    // Only one reaper can enter this section. Moving the dead inode out of the
    // fixed name prevents deleting a newly-acquired lock (the classic ABA
    // race); contenders may safely create a new fixed lock after this rename.
    const quarantine = `${lockFile}.stale.${owner.pid}.${owner.token}.${randomUUID()}`;
    try {
      await rename(lockFile, quarantine);
    } catch (error) {
      if (error?.code === "ENOENT") return true;
      if (isWindowsTransient(error)) return false;
      throw error;
    }
    await unlinkWithWindowsRetries(quarantine, DEFAULT_LOCK_POLL_MS);
    return true;
  } finally {
    await rmdirWithWindowsRetries(reaperDirectory, DEFAULT_LOCK_POLL_MS);
  }
}

async function readMutexOwner(lockFile) {
  let text;
  try {
    text = await readFile(lockFile, "utf8");
  } catch (error) {
    throw error;
  }
  let owner;
  try {
    owner = JSON.parse(text);
  } catch (error) {
    throw new TelegramReceiptLockCorruptError("Telegram receipt store lock contains invalid JSON", {
      cause: error,
    });
  }
  if (
    !isPlainObject(owner)
    || owner.version !== LOCK_VERSION
    || !Number.isInteger(owner.pid)
    || owner.pid <= 0
    || typeof owner.token !== "string"
    || !owner.token
    || typeof owner.createdAt !== "string"
    || !Number.isFinite(Date.parse(owner.createdAt))
  ) {
    throw new TelegramReceiptLockCorruptError("Telegram receipt store lock has an unsupported shape");
  }
  return owner;
}

async function readMutexOwnerWithWindowsRetries(lockFile, retryDelayMs) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await readMutexOwner(lockFile);
    } catch (error) {
      if (!isWindowsTransient(error) || attempt === 6) throw error;
      await delay(Math.max(1, retryDelayMs));
    }
  }
}

async function unlinkWithWindowsRetries(file, retryDelayMs) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await unlink(file);
      return;
    } catch (error) {
      if (error?.code === "ENOENT") return;
      if (!new Set(["EPERM", "EBUSY", "EACCES"]).has(error?.code)) throw error;
      lastError = error;
      await delay(Math.max(1, retryDelayMs));
    }
  }
  throw lastError;
}

async function rmdirWithWindowsRetries(directory, retryDelayMs) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await rmdir(directory);
      return;
    } catch (error) {
      if (error?.code === "ENOENT") return;
      if (!new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]).has(error?.code)) throw error;
      lastError = error;
      await delay(Math.max(1, retryDelayMs));
    }
  }
  throw lastError;
}

export async function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    // EPERM means the process exists but cannot be signalled. Unknown probe
    // failures are also fail-closed: a possibly-live owner is never reaped.
    return true;
  }
}

export async function receiptOwnerIsAlive(pid, isProcessAlive) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    return (await isProcessAlive(pid)) !== false;
  } catch {
    return true;
  }
}
