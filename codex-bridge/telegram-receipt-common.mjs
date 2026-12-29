// Общее хранилища квитанций Telegram (telegram-receipt-store.mjs): ошибки хранилища и замка,
// JSON с ключами по алфавиту для отпечатков, проверка «простой объект», копия записи.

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


export function stableJson(value) {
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

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function clone(value) {
  return structuredClone(value);
}
