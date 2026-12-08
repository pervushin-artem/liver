// Durable idempotency receipts for TelegramFileReply.
//
// The bridge must persist intent before the HTTP request starts. If the process
// disappears while a record is `sending`, a replacement process cannot know
// whether Telegram accepted the message, so startup permanently turns that
// record into `indeterminate` instead of risking a duplicate upload.
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const TELEGRAM_RECEIPT_STATES = Object.freeze({
  RESERVED: "reserved",
  SENDING: "sending",
  SENT: "sent",
  FAILED_BEFORE_SEND: "failed_before_send",
  INDETERMINATE: "indeterminate",
});

const STORE_VERSION = 1;
const STORE_BASENAME = "telegram-file-receipts.json";
const LOCK_VERSION = 1;
const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const DEFAULT_LOCK_POLL_MS = 10;
const STATES = new Set(Object.values(TELEGRAM_RECEIPT_STATES));
const fileQueues = new Map();

export class TelegramReceiptCollisionError extends Error {
  constructor(message) {
    super(message);
    this.name = "TelegramReceiptCollisionError";
    this.code = "TELEGRAM_RECEIPT_COLLISION";
  }
}

export class TelegramReceiptStateError extends Error {
  constructor(message) {
    super(message);
    this.name = "TelegramReceiptStateError";
    this.code = "TELEGRAM_RECEIPT_STATE";
  }
}

export class TelegramReceiptStoreCorruptError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "TelegramReceiptStoreCorruptError";
    this.code = "TELEGRAM_RECEIPT_STORE_CORRUPT";
  }
}

export class TelegramReceiptLockTimeoutError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "TelegramReceiptLockTimeoutError";
    this.code = "TELEGRAM_RECEIPT_LOCK_TIMEOUT";
  }
}

export class TelegramReceiptLockCorruptError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "TelegramReceiptLockCorruptError";
    this.code = "TELEGRAM_RECEIPT_LOCK_CORRUPT";
  }
}

/**
 * Stable SHA-256 for a caller-owned payload description. The integration should
 * include the canonical path, caption and a digest of the file bytes so an
 * overwritten path cannot masquerade as the payload that was already sent.
 */
export function fingerprintTelegramPayload(payload) {
  return createHash("sha256").update(stableJson(payload)).digest("hex");
}

/**
 * Fingerprint the operator-visible effect, deliberately excluding local path,
 * filename, extension and Telegram upload method. For duplicate safety the
 * same bytes with the same caption are one effect; chatId is scoped separately
 * by the store. An intentional repeat therefore needs a different caption.
 */
/** scope — граница, внутри которой одинаковое содержимое считается тем же
 *  действием (ход для финального вложения). Пустой scope — прежний отпечаток. */
export function fingerprintTelegramEffect({
  fileSha256,
  caption = "",
  scope = "",
} = {}) {
  const normalizedSha256 = requiredSha256(fileSha256, "fileSha256");
  const normalizedCaption = typeof caption === "string" ? caption : String(caption ?? "");
  return fingerprintTelegramPayload({
    caption: normalizedCaption,
    fileSha256: normalizedSha256,
    ...(scope ? { scope: String(scope) } : {}),
  });
}

export class TelegramFileReceiptStore {
  static async open(stateDir, options = {}) {
    const store = new TelegramFileReceiptStore(stateDir, options);
    await store.#initialize();
    return store;
  }

  constructor(stateDir, {
    now = () => new Date(),
    fileName = STORE_BASENAME,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    lockPollMs = DEFAULT_LOCK_POLL_MS,
    isProcessAlive = processIsAlive,
  } = {}) {
    if (typeof stateDir !== "string" || !stateDir.trim()) throw new TypeError("stateDir is required");
    if (typeof now !== "function") throw new TypeError("now must be a function");
    if (typeof fileName !== "string" || !fileName.trim()) throw new TypeError("fileName is required");
    if (!Number.isFinite(lockTimeoutMs) || lockTimeoutMs < 0) {
      throw new TypeError("lockTimeoutMs must be a non-negative finite number");
    }
    if (!Number.isFinite(lockPollMs) || lockPollMs <= 0) {
      throw new TypeError("lockPollMs must be a positive finite number");
    }
    if (typeof isProcessAlive !== "function") throw new TypeError("isProcessAlive must be a function");

    this.stateDir = resolve(stateDir);
    this.file = join(this.stateDir, fileName);
    this.now = now;
    this.isProcessAlive = isProcessAlive;
    this.lockOptions = Object.freeze({ lockTimeoutMs, lockPollMs, isProcessAlive });
  }

  async #initialize() {
    await this.#enqueue(async () => {
      await mkdir(this.stateDir, { recursive: true });
      const data = await readStore(this.file);
      const at = this.#timestamp();
      let changed = false;

      for (const receipt of Object.values(data.receipts)) {
        if (receipt.state === TELEGRAM_RECEIPT_STATES.SENDING) {
          if (await receiptOwnerIsAlive(receipt.sendingPid, this.isProcessAlive)) continue;
          receipt.state = TELEGRAM_RECEIPT_STATES.INDETERMINATE;
          receipt.updatedAt = at;
          receipt.indeterminateAt = at;
          receipt.reason = "bridge restarted while Telegram delivery was in progress";
          delete receipt.sendingPid;
          changed = true;
        } else if (receipt.state === TELEGRAM_RECEIPT_STATES.RESERVED) {
          if (await receiptOwnerIsAlive(receipt.reservedPid, this.isProcessAlive)) continue;
          // No HTTP request may start before markSending() has been committed,
          // therefore an abandoned reservation is provably safe to retry.
          receipt.state = TELEGRAM_RECEIPT_STATES.FAILED_BEFORE_SEND;
          receipt.updatedAt = at;
          receipt.failedAt = at;
          receipt.reason = "bridge restarted before Telegram delivery started";
          delete receipt.reservedPid;
          changed = true;
        }
      }

      if (changed) await writeStore(this.file, data);
    });
  }

  async reserve({ chatId, idempotencyKey, payloadFingerprint, effectFingerprint }) {
    const identity = normalizeIdentity({ chatId, idempotencyKey, payloadFingerprint, effectFingerprint });
    return this.#enqueue(async () => {
      const data = await readStore(this.file);
      const key = receiptKey(identity.chatId, identity.idempotencyKey);
      const recoveredDeadOwner = await recoverDeadMatchingReceipts(
        data.receipts,
        identity,
        key,
        this.isProcessAlive,
        () => this.#timestamp(),
      );
      const existing = data.receipts[key];

      if (existing) {
        assertPayloadMatches(existing, identity.payloadFingerprint);
        assertEffectMatches(existing, identity.effectFingerprint);
        const effectMigrated = existing.effectFingerprint === undefined;
        if (effectMigrated) existing.effectFingerprint = identity.effectFingerprint;
        if (existing.state !== TELEGRAM_RECEIPT_STATES.FAILED_BEFORE_SEND) {
          if (effectMigrated || recoveredDeadOwner) await writeStore(this.file, data);
          return reserveResult(false, existing, "idempotencyKey");
        }
      }

      const effectMatch = findEffectMatch(data.receipts, identity, key, Date.parse(this.#timestamp()));
      if (effectMatch) {
        const sourceReceipt = clone(effectMatch);
        if (
          effectMatch.state === TELEGRAM_RECEIPT_STATES.SENT
          || effectMatch.state === TELEGRAM_RECEIPT_STATES.INDETERMINATE
        ) {
          const at = this.#timestamp();
          const alias = terminalEffectAlias(identity, effectMatch, at, existing);
          data.receipts[key] = alias;
          await writeStore(this.file, data);
          return reserveResult(false, alias, "effectFingerprint", sourceReceipt);
        }
        if (recoveredDeadOwner) await writeStore(this.file, data);
        return reserveResult(false, effectMatch, "effectFingerprint", sourceReceipt);
      }

      const at = this.#timestamp();
      const receipt = existing ?? {
        chatId: identity.chatId,
        idempotencyKey: identity.idempotencyKey,
        payloadFingerprint: identity.payloadFingerprint,
        effectFingerprint: identity.effectFingerprint,
        createdAt: at,
        attempt: 0,
      };
      receipt.payloadFingerprint = identity.payloadFingerprint;
      receipt.effectFingerprint = identity.effectFingerprint;
      receipt.state = TELEGRAM_RECEIPT_STATES.RESERVED;
      receipt.reservationId = randomUUID();
      receipt.attempt = Number(receipt.attempt || 0) + 1;
      receipt.updatedAt = at;
      receipt.reservedAt = at;
      receipt.reservedPid = process.pid;
      delete receipt.sendingAt;
      delete receipt.sendingPid;
      delete receipt.sentAt;
      delete receipt.failedAt;
      delete receipt.indeterminateAt;
      delete receipt.telegramMessageId;
      delete receipt.reason;
      delete receipt.deduplicatedAt;
      delete receipt.deduplicatedFromIdempotencyKey;
      data.receipts[key] = receipt;
      await writeStore(this.file, data);
      return reserveResult(true, receipt, null);
    });
  }

  async markSending(reference) {
    return this.#transition(reference, {
      from: TELEGRAM_RECEIPT_STATES.RESERVED,
      to: TELEGRAM_RECEIPT_STATES.SENDING,
      atField: "sendingAt",
      apply(receipt) {
        receipt.sendingPid = process.pid;
        delete receipt.reservedPid;
      },
    });
  }

  async markSent(reference, { telegramMessageId } = {}) {
    if (!Number.isInteger(telegramMessageId) || telegramMessageId <= 0) {
      throw new TypeError("telegramMessageId must be a positive integer");
    }
    return this.#transition(reference, {
      from: TELEGRAM_RECEIPT_STATES.SENDING,
      to: TELEGRAM_RECEIPT_STATES.SENT,
      atField: "sentAt",
      apply(receipt) {
        if (receipt.telegramMessageId && receipt.telegramMessageId !== telegramMessageId) {
          throw new TelegramReceiptCollisionError("receipt already has a different Telegram message id");
        }
        receipt.telegramMessageId = telegramMessageId;
        delete receipt.reason;
        delete receipt.sendingPid;
      },
    });
  }

  async markFailedBeforeSend(reference, { reason } = {}) {
    return this.#transition(reference, {
      // `sending` is also allowed when Telegram returned a definitive rejection
      // (for example HTTP 400): despite the request having started, the caller
      // knows that no message was accepted and a later retry is safe. Ambiguous
      // transport failures must use markIndeterminate() instead.
      from: [TELEGRAM_RECEIPT_STATES.RESERVED, TELEGRAM_RECEIPT_STATES.SENDING],
      to: TELEGRAM_RECEIPT_STATES.FAILED_BEFORE_SEND,
      atField: "failedAt",
      apply: (receipt) => {
        receipt.reason = normalizeReason(reason, "Telegram delivery failed before the request started");
        delete receipt.reservedPid;
        delete receipt.sendingPid;
      },
    });
  }

  async markIndeterminate(reference, { reason } = {}) {
    return this.#transition(reference, {
      from: TELEGRAM_RECEIPT_STATES.SENDING,
      to: TELEGRAM_RECEIPT_STATES.INDETERMINATE,
      atField: "indeterminateAt",
      apply: (receipt) => {
        receipt.reason = normalizeReason(reason, "Telegram delivery result is indeterminate");
        delete receipt.sendingPid;
      },
    });
  }

  async get({ chatId, idempotencyKey }) {
    const normalizedChatId = requiredString(chatId, "chatId", 256);
    const normalizedIdempotencyKey = requiredString(idempotencyKey, "idempotencyKey", 200);
    return this.#enqueue(async () => {
      const data = await readStore(this.file);
      const receipt = data.receipts[receiptKey(normalizedChatId, normalizedIdempotencyKey)];
      return receipt ? clone(receipt) : null;
    });
  }

  async list() {
    return this.#enqueue(async () => {
      const data = await readStore(this.file);
      return Object.values(data.receipts).map(clone);
    });
  }

  async #transition(reference, { from, to, atField, apply = () => {} }) {
    const identity = normalizeReference(reference);
    return this.#enqueue(async () => {
      const data = await readStore(this.file);
      const key = receiptKey(identity.chatId, identity.idempotencyKey);
      const receipt = data.receipts[key];
      if (!receipt) throw new TelegramReceiptStateError("receipt does not exist");
      assertPayloadMatches(receipt, identity.payloadFingerprint);
      if (receipt.reservationId !== identity.reservationId) {
        throw new TelegramReceiptStateError("stale or foreign receipt reservation");
      }

      if (receipt.state === to) {
        apply(receipt);
        await writeStore(this.file, data);
        return clone(receipt);
      }
      const allowedFrom = Array.isArray(from) ? from : [from];
      if (!allowedFrom.includes(receipt.state)) {
        throw new TelegramReceiptStateError(`cannot transition receipt from ${receipt.state} to ${to}`);
      }

      const at = this.#timestamp();
      receipt.state = to;
      receipt.updatedAt = at;
      receipt[atField] = at;
      apply(receipt);
      await writeStore(this.file, data);
      return clone(receipt);
    });
  }

  #timestamp() {
    const value = this.now();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) throw new TypeError("now() returned an invalid date");
    return date.toISOString();
  }

  #enqueue(task) {
    return enqueueFile(this.file, task, this.lockOptions);
  }
}

function normalizeIdentity({ chatId, idempotencyKey, payloadFingerprint, effectFingerprint } = {}) {
  const normalizedPayloadFingerprint = requiredString(payloadFingerprint, "payloadFingerprint", 256);
  return {
    chatId: requiredString(chatId, "chatId", 256),
    idempotencyKey: requiredString(idempotencyKey, "idempotencyKey", 200),
    payloadFingerprint: normalizedPayloadFingerprint,
    // Backward compatibility for callers deployed before effect-level dedupe.
    // New callers must pass a path-independent effect fingerprint explicitly.
    effectFingerprint: effectFingerprint === undefined
      ? normalizedPayloadFingerprint
      : requiredString(effectFingerprint, "effectFingerprint", 256),
  };
}

function normalizeReference(reference = {}) {
  return {
    ...normalizeIdentity(reference),
    reservationId: requiredString(reference.reservationId, "reservationId", 256),
  };
}

function requiredString(value, field, maxLength) {
  if ((typeof value !== "string" && typeof value !== "number") || !String(value).trim()) {
    throw new TypeError(`${field} is required`);
  }
  const normalized = String(value).trim();
  if (normalized.length > maxLength) throw new TypeError(`${field} is longer than ${maxLength} characters`);
  return normalized;
}

function requiredSha256(value, field) {
  const normalized = requiredString(value, field, 64).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) throw new TypeError(`${field} must be a SHA-256 hex digest`);
  return normalized;
}

function normalizeReason(reason, fallback) {
  const normalized = typeof reason === "string" && reason.trim() ? reason.trim() : fallback;
  return normalized.slice(0, 2_000);
}

function receiptKey(chatId, idempotencyKey) {
  // JSON's array encoding is length-aware and collision-free for two strings.
  return JSON.stringify([chatId, idempotencyKey]);
}

function assertPayloadMatches(receipt, payloadFingerprint) {
  if (receipt.payloadFingerprint !== payloadFingerprint) {
    throw new TelegramReceiptCollisionError(
      "idempotency key is already reserved for a different Telegram payload",
    );
  }
}

function assertEffectMatches(receipt, effectFingerprint) {
  if (receipt.effectFingerprint !== undefined && receipt.effectFingerprint !== effectFingerprint) {
    throw new TelegramReceiptCollisionError(
      "idempotency key is already reserved for a different Telegram effect",
    );
  }
}

function reserveResult(acquired, receipt, matchedBy, sourceReceipt = null) {
  return {
    acquired,
    receipt: clone(receipt),
    matchedBy,
    sourceReceipt: sourceReceipt ? clone(sourceReceipt) : null,
  };
}

function receiptEffectFingerprint(receipt) {
  // Version-1 receipts created before this field existed can only participate
  // in exact-key dedupe. Treating their full payload fingerprint as an effect
  // preserves prior behaviour without guessing whether it contained a path.
  return receipt.effectFingerprint ?? receipt.payloadFingerprint;
}

// Дедупликация по самому содержимому (а не по ключу) защищает от повтора ПОСЛЕ
// сбоя — рестарт, обрыв, новый ключ на том же действии. Бессрочной она быть не
// должна: ревью 31.10.2026 показало исполнением, что файл, отправленный однажды,
// без окна не уходил больше никогда — оператор просит «пришли прайс ещё раз», а
// мост молча пропускает. Окно — сутки: повтор после сбоя укладывается в него с
// запасом, просьба через день — уже новая отправка. Незавершённые (SENDING,
// RESERVED) окна не имеют: их судьбу решает восстановление после смерти владельца.
export const EFFECT_DEDUPE_WINDOW_MS = 24 * 3600_000;

function findEffectMatch(receipts, identity, excludedKey, nowMs = Date.now()) {
  const rank = new Map([
    [TELEGRAM_RECEIPT_STATES.SENT, 4],
    [TELEGRAM_RECEIPT_STATES.INDETERMINATE, 3],
    [TELEGRAM_RECEIPT_STATES.SENDING, 2],
    [TELEGRAM_RECEIPT_STATES.RESERVED, 1],
  ]);
  let best = null;
  for (const [key, receipt] of Object.entries(receipts)) {
    if (
      key === excludedKey
      || receipt.chatId !== identity.chatId
      || receiptEffectFingerprint(receipt) !== identity.effectFingerprint
      || !rank.has(receipt.state)
    ) {
      continue;
    }
    const terminal = receipt.state === TELEGRAM_RECEIPT_STATES.SENT || receipt.state === TELEGRAM_RECEIPT_STATES.INDETERMINATE;
    // От самого действия (sentAt/indeterminateAt; у псевдонимов — то же время
    // исходной отправки), а не от последнего подавленного повтора.
    const at = Date.parse(receipt.sentAt || receipt.indeterminateAt || receipt.updatedAt || receipt.createdAt || "");
    if (terminal && Number.isFinite(at) && nowMs - at > EFFECT_DEDUPE_WINDOW_MS) continue;
    if (!best || rank.get(receipt.state) > rank.get(best.state)) best = receipt;
  }
  return best;
}

async function recoverDeadMatchingReceipts(
  receipts,
  identity,
  exactKey,
  isProcessAlive,
  timestamp,
) {
  let changed = false;
  let at = null;
  for (const [key, receipt] of Object.entries(receipts)) {
    if (
      receipt.chatId !== identity.chatId
      || (key !== exactKey && receiptEffectFingerprint(receipt) !== identity.effectFingerprint)
    ) {
      continue;
    }
    if (receipt.state === TELEGRAM_RECEIPT_STATES.RESERVED) {
      if (await receiptOwnerIsAlive(receipt.reservedPid, isProcessAlive)) continue;
      at ??= timestamp();
      receipt.state = TELEGRAM_RECEIPT_STATES.FAILED_BEFORE_SEND;
      receipt.updatedAt = at;
      receipt.failedAt = at;
      receipt.reason = "receipt owner exited before Telegram delivery started";
      delete receipt.reservedPid;
      changed = true;
    } else if (receipt.state === TELEGRAM_RECEIPT_STATES.SENDING) {
      if (await receiptOwnerIsAlive(receipt.sendingPid, isProcessAlive)) continue;
      at ??= timestamp();
      receipt.state = TELEGRAM_RECEIPT_STATES.INDETERMINATE;
      receipt.updatedAt = at;
      receipt.indeterminateAt = at;
      receipt.reason = "receipt owner exited while Telegram delivery was in progress";
      delete receipt.sendingPid;
      changed = true;
    }
  }
  return changed;
}

function terminalEffectAlias(identity, source, at, existing = null) {
  const alias = {
    chatId: identity.chatId,
    idempotencyKey: identity.idempotencyKey,
    payloadFingerprint: identity.payloadFingerprint,
    effectFingerprint: identity.effectFingerprint,
    state: source.state,
    reservationId: randomUUID(),
    attempt: Math.max(1, Number(existing?.attempt || 0)),
    createdAt: existing?.createdAt ?? at,
    updatedAt: at,
    deduplicatedAt: at,
    deduplicatedFromIdempotencyKey:
      source.deduplicatedFromIdempotencyKey ?? source.idempotencyKey,
  };
  if (source.state === TELEGRAM_RECEIPT_STATES.SENT) {
    alias.sentAt = source.sentAt ?? at;
    alias.telegramMessageId = source.telegramMessageId;
  } else {
    alias.indeterminateAt = source.indeterminateAt ?? at;
    alias.reason = normalizeReason(source.reason, "Telegram delivery result is indeterminate");
  }
  return alias;
}

function emptyStore() {
  return { version: STORE_VERSION, receipts: {} };
}

async function readStore(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return emptyStore();
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new TelegramReceiptStoreCorruptError("Telegram receipt store contains invalid JSON", { cause: error });
  }
  validateStore(parsed);
  return parsed;
}

function validateStore(data) {
  if (!data || data.version !== STORE_VERSION || !isPlainObject(data.receipts)) {
    throw new TelegramReceiptStoreCorruptError("Telegram receipt store has an unsupported shape");
  }
  for (const [key, receipt] of Object.entries(data.receipts)) {
    if (!isPlainObject(receipt)) throw new TelegramReceiptStoreCorruptError("Telegram receipt is not an object");
    if (!STATES.has(receipt.state)) throw new TelegramReceiptStoreCorruptError("Telegram receipt has an unknown state");
    if (
      typeof receipt.chatId !== "string"
      || typeof receipt.idempotencyKey !== "string"
      || typeof receipt.payloadFingerprint !== "string"
      || (receipt.effectFingerprint !== undefined && typeof receipt.effectFingerprint !== "string")
      || typeof receipt.reservationId !== "string"
      || !Number.isInteger(receipt.attempt)
      || receipt.attempt < 1
      || key !== receiptKey(receipt.chatId, receipt.idempotencyKey)
    ) {
      throw new TelegramReceiptStoreCorruptError("Telegram receipt identity is invalid");
    }
    if (
      receipt.state === TELEGRAM_RECEIPT_STATES.SENT
      && (!Number.isInteger(receipt.telegramMessageId) || receipt.telegramMessageId <= 0)
    ) {
      throw new TelegramReceiptStoreCorruptError("sent Telegram receipt has no valid message id");
    }
    if (
      (receipt.reservedPid !== undefined && (!Number.isInteger(receipt.reservedPid) || receipt.reservedPid <= 0))
      || (receipt.sendingPid !== undefined && (!Number.isInteger(receipt.sendingPid) || receipt.sendingPid <= 0))
      || (
        receipt.deduplicatedFromIdempotencyKey !== undefined
        && typeof receipt.deduplicatedFromIdempotencyKey !== "string"
      )
    ) {
      throw new TelegramReceiptStoreCorruptError("Telegram receipt ownership metadata is invalid");
    }
  }
}

async function writeStore(file, data) {
  validateStore(data);
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let handle = null;
  try {
    handle = await open(temporary, "wx");
    await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, file);
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

function enqueueFile(file, task, lockOptions) {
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

async function processIsAlive(pid) {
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

async function receiptOwnerIsAlive(pid, isProcessAlive) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    return (await isProcessAlive(pid)) !== false;
  } catch {
    return true;
  }
}

function stableJson(value) {
  return JSON.stringify(sortJsonValue(value));
}

function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, sortJsonValue(value[key])]),
    );
  }
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    throw new TypeError("payload contains a value that cannot be fingerprinted");
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError("payload contains a non-finite number");
  }
  return value;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  return structuredClone(value);
}
