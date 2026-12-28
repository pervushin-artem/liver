// Клиент Bot API моста Codex — общий клиент ядра (console-core/telegram-api.mjs) с правилами
// моста. Адрес зашит: подмена переменной окружения дала бы способ увести токен на чужой сервер
// (тесты подменяют fetch, telegram-redirect.mjs). Сроки попытки — общие (DEFAULT_TIMEOUTS):
// зависшее соединение обрывается, а длинный опрос getUpdates клиент ждёт дольше его timeout.
// Обрыв сети до ответа — повтор (06.11.2026: «Ошибка моста: fetch failed» в чате, а сообщение
// человека пропадало). Загрузку файла не повторяем: Telegram мог её уже принять.
import { extname } from "node:path";

import { createTelegramApi } from "../console-core/telegram-api.mjs";

export const RETRY_DELAYS_MS = Object.freeze([1000, 3000, 8000]);

/** Тип части multipart по расширению файла. */
export function mimeTypeFor(filePath) {
  return {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".json": "application/json",
    ".csv": "text/csv",
    ".zip": "application/zip",
  }[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/** onResult(method, payload, result) — запись отправленного в архив чата. base — только тесты. */
export function createBridgeTelegramApi(token, { onResult = () => {}, base } = {}) {
  return createTelegramApi(token, {
    ...(base ? { base } : {}),
    retryDelaysMs: [...RETRY_DELAYS_MS],
    onRetry: (error, ms) => console.warn(`[сеть] ${error.message}${error.cause?.code ? ` (${error.cause.code})` : ""} — повтор через ${ms / 1000} с`),
    onResult,
    mimeTypeFor,
  });
}
