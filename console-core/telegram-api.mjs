// Клиент Bot API — один на всех отправителей Node: роутер чатов, мост Codex, секретарь,
// копии писем агентов, тревога 2FA владельцу, проверка токена в панели, проба спящего агента
// службы (service/sleep.mjs). Адрес api.telegram.org записан только здесь.
//
// Что общее у всех: адрес, токен не попадает в текст ошибки, вид ошибки (TelegramError),
// сроки запросов (у каждой попытки свой; длинный опрос getUpdates — дольше своего timeout),
// повтор при обрыве сети, загрузка файла и альбома, скачивание вложения.
// Что у отправителя своё, задаётся при создании клиента: повтор обрыва (только мост Codex),
// тип файла в multipart (мост Codex), запись отправленного в архив чата (onResult).
//
// Не здесь: правка Telegram-плагина Claude (console-core/plugin-reply-patch.mjs — текст
// вставки в чужой код, сеть у него своя, grammy) и супервизор Windows на PowerShell
// (panel/agent-sleep.ps1).

export const TELEGRAM_API = "https://api.telegram.org";

const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

/**
 * Адрес API из окружения: роутер чатов, служба, тревога 2FA, копия письма агента. Подменяется
 * ТОЛЬКО в тестах: нужно и AGENT_CONSOLE_TEST=1, и адрес на петле (127.0.0.1, ::1,
 * localhost). Иначе одна переменная окружения уводила бы токен бота на чужой сервер.
 */
export function apiBaseFromEnv(env = process.env) {
  const override = String(env.AGENT_CONSOLE_TELEGRAM_API ?? "").trim();
  if (!override) return TELEGRAM_API;
  if (env.AGENT_CONSOLE_TEST !== "1") throw new Error("AGENT_CONSOLE_TELEGRAM_API действует только в тестах (AGENT_CONSOLE_TEST=1)");
  let url;
  try { url = new URL(override); } catch { throw new Error("AGENT_CONSOLE_TELEGRAM_API — не адрес"); }
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname)) throw new Error("подменный Bot API допустим только на петле (http://127.0.0.1:…)");
  return override.replace(/\/$/, "");
}

/** Токен Bot API настоящего вида (цифры:ключ). Роутер и панель отказывают в другом до запроса. */
export const BOT_TOKEN_SHAPE = /^\d{1,20}:[A-Za-z0-9_-]{20,}$/;
export function assertBotToken(token) {
  if (!BOT_TOKEN_SHAPE.test(String(token ?? ""))) throw new Error("нет токена бота или он неверного вида");
}

/** Токен — из любого текста: его адрес бывает в ошибке fetch («Failed to parse URL from …»). */
export function hideToken(text, token) {
  const s = String(text ?? "");
  return token ? s.split(token).join("•••") : s;
}

/**
 * Telegram ответил отказом. status — HTTP, errorCode — error_code Bot API, retryAfter —
 * секунды из parameters.retry_after (429), description — текст Telegram. telegramHttpStatus и
 * telegramResponseReceived — те же сведения для решений моста Codex (telegram-file-reply.mjs):
 * ответ получен, значит, повтор не задвоит отправку.
 */
export class TelegramError extends Error {
  constructor(method, status, body) {
    super(`Telegram ${method} failed: ${body?.description ?? `HTTP ${status}`}`);
    this.name = "TelegramError";
    this.method = method;
    this.status = status;
    this.description = body?.description ?? "";
    this.errorCode = body?.error_code ?? status;
    this.retryAfter = Number(body?.parameters?.retry_after) || 0;
    this.telegramHttpStatus = status;
    this.telegramResponseReceived = true;
  }
}

/**
 * Сроки одной попытки по умолчанию — у всех отправителей: без срока зависшее соединение
 * держало мост Codex и секретаря навсегда. 0 — без срока (только тесты).
 */
export const DEFAULT_TIMEOUTS = Object.freeze({ call: 30_000, upload: 600_000, album: 600_000, download: 120_000 });
export const NO_TIMEOUTS = Object.freeze({ call: 0, upload: 0, album: 0, download: 0 });

/**
 * getUpdates — длинный опрос: Telegram держит ответ до payload.timeout секунд. Срок попытки —
 * не меньше этого и запаса на сеть, иначе пустой опрос обрывался бы как зависший.
 */
export const LONG_POLL_GRACE_MS = 15_000;
export function attemptTimeout(method, payload, timeoutMs, graceMs = LONG_POLL_GRACE_MS) {
  if (!(timeoutMs > 0) || method !== "getUpdates") return timeoutMs;
  const poll = Math.max(0, Number(payload?.timeout) || 0) * 1000;
  return Math.max(timeoutMs, poll + graceMs);
}

/** Обрыв до ответа Telegram («fetch failed»). Запрос мог уже уйти: не задвоит только isConnectFailure. */
export const isNetworkFailure = (error) => error instanceof TypeError && /fetch failed/i.test(error.message);

const CONNECT_CODES = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"];
/**
 * Соединение не состоялось: запрос Telegram точно не получил, и повтор сообщения не задвоит.
 * Обрыв уже открытого соединения (ECONNRESET, «other side closed») даёт тот же «fetch failed», но
 * сюда не входит. Несколько адресов сервера — отказать должны все (AggregateError).
 */
export function isConnectFailure(error) {
  if (!isNetworkFailure(error)) return false;
  const { cause } = error;
  const reasons = Array.isArray(cause?.errors) && cause.errors.length ? cause.errors : [cause];
  return reasons.every((e) => CONNECT_CODES.includes(e?.code) || (e?.code === "ETIMEDOUT" && e.syscall === "connect"));
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_DOWNLOAD = 20 * 1024 * 1024;

function assertSnapshot(snapshot) {
  if (!snapshot || !Buffer.isBuffer(snapshot.bytes) || typeof snapshot.fileName !== "string") {
    throw new Error("исходящий файл не подготовлен как неизменяемый снимок");
  }
}

/**
 * token — токен бота; base — адрес API (TELEGRAM_API или apiBaseFromEnv);
 * fetchImpl — по умолчанию globalThis.fetch в момент запроса (тесты подменяют его на ходу);
 * onResult(method, payload, result) — после успешного ответа; timeouts — сроки по видам
 * запросов (0 — без срока); longPollGraceMs — запас сверх timeout длинного опроса;
 * retryDelaysMs — паузы повторов при обрыве сети (JSON-методы и
 * скачивание; загрузку файла не повторяем: Telegram мог его уже принять); onRetry(error, ms) —
 * строка в журнал о повторе; mimeTypeFor(fileName) — тип части multipart ("" — без типа).
 */
export function createTelegramApi(token, {
  base = TELEGRAM_API, fetchImpl = (...args) => globalThis.fetch(...args), onResult = () => {},
  timeouts = DEFAULT_TIMEOUTS, longPollGraceMs = LONG_POLL_GRACE_MS, retryDelaysMs = [], onRetry = () => {}, mimeTypeFor = () => "",
} = {}) {
  const secret = String(token ?? "");
  // Пустой токен или с символами адреса увёл бы запрос на другой путь.
  if (!secret || /[\s/?#%]/.test(secret)) throw new Error("нет токена бота или он неверного вида");
  const apiBase = `${base}/bot${secret}`;
  const fileBase = `${base}/file/bot${secret}`;
  const limits = { ...DEFAULT_TIMEOUTS, ...timeouts };
  // Свой signal вызывающего (остановка) не отменяет срок попытки: действуют оба.
  const signalFor = (signal, ms) => {
    const timer = ms > 0 ? AbortSignal.timeout(ms) : undefined;
    return signal && timer ? AbortSignal.any([signal, timer]) : signal ?? timer;
  };

  /**
   * Запрос без разбора ответа: ошибка сети — без токена в тексте. Срок — на каждую попытку
   * свой; свой signal вызывающего — на все попытки. Повтор — только обрыв до ответа.
   */
  async function send(url, init, { retry = false, signal, timeoutMs = 0 } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fetchImpl(url, { ...init, signal: signalFor(signal, timeoutMs) });
      } catch (error) {
        scrub(error);
        if (!retry || !isNetworkFailure(error) || attempt >= retryDelaysMs.length || signal?.aborted) throw error;
        onRetry(error, retryDelaysMs[attempt]);
        await delay(retryDelaysMs[attempt]);
      }
    }
  }
  function scrub(error) {
    // Цепочка причин — на три звена (undici кладёт сетевую причину в cause).
    for (let e = error, depth = 0; e && depth < 4; e = e.cause, depth++) {
      if (!e || typeof e !== "object") continue;
      for (const key of ["message", "stack"]) {
        try { if (typeof e[key] === "string" && e[key].includes(secret)) e[key] = hideToken(e[key], secret); } catch { /* только для чтения (DOMException) — в нём адреса нет */ }
      }
    }
  }
  async function parse(method, response, payload) {
    const body = typeof response?.json === "function" ? await response.json().catch(() => ({})) : {};
    if (response?.ok === false || !body?.ok) throw new TelegramError(method, response?.status, body);
    onResult(method, payload, body.result);
    return body.result;
  }

  /**
   * Ответ Telegram как есть (Response), без разбора: тем, кому важен только HTTP-статус
   * (тревога владельцу, проверка токена, проба сна). payload нет — GET (query — строка
   * параметров адреса), есть — POST JSON.
   */
  function request(method, payload, { signal, timeoutMs = limits.call, query = "" } = {}) {
    const init = payload === undefined
      ? {}
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) };
    return send(`${apiBase}/${method}${query ? `?${query}` : ""}`, init, { retry: true, signal, timeoutMs: attemptTimeout(method, payload, timeoutMs, longPollGraceMs) });
  }

  /** JSON-метод Bot API → result; отказ — TelegramError. */
  async function call(method, payload = {}, { signal, timeoutMs = limits.call } = {}) {
    return parse(method, await request(method, payload, { signal, timeoutMs }), payload);
  }

  const blob = (bytes, fileName) => {
    const type = mimeTypeFor(fileName);
    return type ? new Blob([bytes], { type }) : new Blob([bytes]);
  };
  const field = (v) => (typeof v === "string" ? v : JSON.stringify(v));

  /**
   * Загрузка неизменяемого снимка файла (console-core/outbound-file-snapshot.mjs).
   * extra — поля сообщения (строки — как есть, прочее — JSON). attachments — дополнительные
   * файлы-параметры, например { thumbnail: { bytes, fileName } }: идут частью attach://, как
   * требует Bot API, после основного файла.
   */
  async function upload(method, fieldName, chatId, snapshot, extra = {}, attachments = {}) {
    assertSnapshot(snapshot);
    const form = new FormData();
    form.append("chat_id", String(chatId));
    for (const [k, v] of Object.entries(extra)) form.append(k, field(v));
    form.append(fieldName, blob(snapshot.bytes, snapshot.fileName), snapshot.fileName);
    for (const [k, file] of Object.entries(attachments)) {
      if (!file || !Buffer.isBuffer(file.bytes)) continue;
      form.append(k, `attach://${k}_file`);
      form.append(`${k}_file`, new Blob([file.bytes]), file.fileName ?? k);
    }
    const response = await send(`${apiBase}/${method}`, { method: "POST", body: form }, { timeoutMs: limits.upload });
    return parse(method, response, { chat_id: chatId });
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
    for (const [k, v] of Object.entries(rest)) form.append(k, field(v));
    const media = snapshots.map((snapshot, i) => {
      assertSnapshot(snapshot);
      form.append(`p${i}`, blob(snapshot.bytes, snapshot.fileName), snapshot.fileName);
      return { type: "photo", media: `attach://p${i}`, ...(i === 0 && caption ? { caption, ...(parseMode ? { parse_mode: parseMode } : {}) } : {}) };
    });
    form.append("media", JSON.stringify(media));
    const response = await send(`${apiBase}/sendMediaGroup`, { method: "POST", body: form }, { timeoutMs: limits.album });
    return parse("sendMediaGroup", response, { chat_id: chatId });
  }

  /** Байты вложения по file_path из getFile. Bot API отдаёт ботам не больше 20 МБ. */
  async function download(filePath, { maxBytes = MAX_DOWNLOAD } = {}) {
    const response = await send(`${fileBase}/${filePath}`, {}, { retry: true, timeoutMs: limits.download });
    if (!response.ok) throw new TelegramError("file download", response.status, {});
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error("файл больше 20 МБ");
    return bytes;
  }

  return { call, request, upload, uploadAlbum, download };
}
