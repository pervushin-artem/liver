// Клиент Bot API для роутера чатов: JSON-методы, загрузка файла, скачивание вложения.
//
// Адрес API подменяется ТОЛЬКО в тестах: нужно и AGENT_CONSOLE_TEST=1, и адрес на
// петле (127.0.0.1, ::1, localhost). Иначе одна переменная окружения уводила бы токен
// бота на чужой сервер, а роутер — единственный процесс, которому токен вообще виден.

const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
export const TELEGRAM_API = "https://api.telegram.org";

export function apiBaseFromEnv(env = process.env) {
  const override = String(env.AGENT_CONSOLE_TELEGRAM_API ?? "").trim();
  if (!override) return TELEGRAM_API;
  if (env.AGENT_CONSOLE_TEST !== "1") throw new Error("AGENT_CONSOLE_TELEGRAM_API действует только в тестах (AGENT_CONSOLE_TEST=1)");
  let url;
  try { url = new URL(override); } catch { throw new Error("AGENT_CONSOLE_TELEGRAM_API — не адрес"); }
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname)) throw new Error("подменный Bot API допустим только на петле (http://127.0.0.1:…)");
  return override.replace(/\/$/, "");
}

export class TelegramError extends Error {
  constructor(method, status, body) {
    super(`Telegram ${method}: ${body?.description ?? `HTTP ${status}`}`);
    this.name = "TelegramError";
    this.status = status;
    this.errorCode = body?.error_code ?? status;
    this.retryAfter = Number(body?.parameters?.retry_after) || 0;
  }
}

export function createTelegramApi(token, { base = TELEGRAM_API, fetchImpl = globalThis.fetch, onResult = () => {} } = {}) {
  if (!/^\d{1,20}:[A-Za-z0-9_-]{20,}$/.test(String(token ?? ""))) throw new Error("нет токена бота или он неверного вида");
  const apiBase = `${base}/bot${token}`;
  const fileBase = `${base}/file/bot${token}`;

  async function call(method, payload = {}, { signal, timeoutMs = 30_000 } = {}) {
    const response = await fetchImpl(`${apiBase}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: signal ?? AbortSignal.timeout(timeoutMs),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.ok) throw new TelegramError(method, response.status, body);
    onResult(method, payload, body.result);
    return body.result;
  }

  /**
   * Загрузка неизменяемого снимка файла (codex-bridge/outbound-file-snapshot.mjs).
   * attachments — дополнительные файлы-параметры, например { thumbnail: { bytes, fileName } }:
   * идут частью attach://, как требует Bot API, после основного файла.
   */
  async function upload(method, field, chatId, snapshot, extra = {}, attachments = {}) {
    if (!snapshot || !Buffer.isBuffer(snapshot.bytes) || typeof snapshot.fileName !== "string") {
      throw new Error("исходящий файл не подготовлен как неизменяемый снимок");
    }
    const form = new FormData();
    form.append("chat_id", String(chatId));
    for (const [k, v] of Object.entries(extra)) form.append(k, typeof v === "string" ? v : JSON.stringify(v));
    form.append(field, new Blob([snapshot.bytes]), snapshot.fileName);
    for (const [k, file] of Object.entries(attachments)) {
      if (!file || !Buffer.isBuffer(file.bytes)) continue;
      form.append(k, `attach://${k}_file`);
      form.append(`${k}_file`, new Blob([file.bytes]), file.fileName ?? k);
    }
    const response = await fetchImpl(`${apiBase}/${method}`, { method: "POST", body: form, signal: AbortSignal.timeout(120_000) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.ok) throw new TelegramError(method, response.status, body);
    onResult(method, { chat_id: chatId }, body.result);
    return body.result;
  }

  /**
   * Альбом: до 10 картинок одним сообщением (sendMediaGroup). Каждый снимок — своя часть
   * multipart, на неё ссылается attach://pN. extra.caption — подпись первой картинки.
   */
  async function uploadAlbum(chatId, snapshots, extra = {}) {
    if (!Array.isArray(snapshots) || snapshots.length < 2 || snapshots.length > 10) {
      throw new Error("в альбоме от 2 до 10 картинок");
    }
    const { caption, parse_mode: parseMode, ...rest } = extra;
    const form = new FormData();
    form.append("chat_id", String(chatId));
    for (const [k, v] of Object.entries(rest)) form.append(k, typeof v === "string" ? v : JSON.stringify(v));
    const media = snapshots.map((snapshot, i) => {
      if (!snapshot || !Buffer.isBuffer(snapshot.bytes) || typeof snapshot.fileName !== "string") {
        throw new Error("исходящий файл не подготовлен как неизменяемый снимок");
      }
      form.append(`p${i}`, new Blob([snapshot.bytes]), snapshot.fileName);
      return { type: "photo", media: `attach://p${i}`, ...(i === 0 && caption ? { caption, ...(parseMode ? { parse_mode: parseMode } : {}) } : {}) };
    });
    form.append("media", JSON.stringify(media));
    const response = await fetchImpl(`${apiBase}/sendMediaGroup`, { method: "POST", body: form, signal: AbortSignal.timeout(180_000) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.ok) throw new TelegramError("sendMediaGroup", response.status, body);
    onResult("sendMediaGroup", { chat_id: chatId }, body.result);
    return body.result;
  }

  async function download(filePath, { maxBytes = 20 * 1024 * 1024 } = {}) {
    const response = await fetchImpl(`${fileBase}/${filePath}`, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`скачивание не удалось: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error("файл больше 20 МБ");
    return bytes;
  }

  return { call, upload, uploadAlbum, download };
}
