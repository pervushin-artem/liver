// HTTP шлюза моделей: чужие запросы, тело запроса, ответ и чтение ответа модели. Без состояния
// шлюза — им пользуются оба пути ответа (answer-local.mjs, answer-cloud.mjs).

const MAX_UPSTREAM_JSON = 16 * 1024 * 1024;
const MAX_ERROR_BODY = 64 * 1024;

/** Запрос послал браузер: сам он этих заголовков не убирает. */
export const fromBrowser = (headers) => headers.origin !== undefined || headers.referer !== undefined || Object.keys(headers).some((name) => name.startsWith("sec-fetch-"));

/** Браузер или чужое имя хоста: "host" | "origin", свой запрос — null. */
export function foreignReason(headers, port) {
  const host = String(headers.host ?? "").toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return "host";
  return fromBrowser(headers) ? "origin" : null;
}

export function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) { reject(new Error("too large")); return; }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) { req.removeAllListeners("data"); reject(new Error("too large")); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Ответ-ошибка { type, message }; ответ уже начат — только закончить его. */
export function sendError(res, status, error, headers = {}) {
  if (res.headersSent) { res.end(); return; }
  const body = JSON.stringify({ error: { type: error.type, message: error.message } });
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), ...headers });
  res.end(body);
}

/** Ошибка на запрос, тело которого не нужно. */
export function refuseRequest(req, res, status, error, maxBytes) {
  if (req.complete) { sendError(res, status, error); return; }
  // Тело отвергнутого запроса никуда не идёт. Небольшое дочитываем впустую (иначе клиент
  // получил бы обрыв вместо ответа), сверх предела — рвём соединение.
  sendError(res, status, error, { connection: "close" });
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) { res.once("finish", () => req.destroy()); return; }
  let drained = 0;
  req.on("data", (chunk) => { drained += chunk.length; if (drained > maxBytes) req.destroy(); });
  req.resume();
}

/** Ответ целиком (JSON). → сколько байт ушло. */
export function sendJson(res, value) {
  const out = JSON.stringify(value);
  const bytes = Buffer.byteLength(out);
  res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": bytes });
  res.end(out);
  return bytes;
}

export function startStream(res) {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "x-accel-buffering": "no" });
}

export const sseEvent = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** Событие «ответ не состоялся» посреди потока: обрыв не должен выглядеть тихим концом. */
export const failedEvent = (code, message) => sseEvent({ type: "response.failed", response: { status: "failed", error: { code, message } } });

/** Тело ошибки модели: не больше MAX_ERROR_BODY знаков, читается один раз. */
export function readLimited(response) {
  if (response.bufferedBody !== undefined) return Promise.resolve(response.bufferedBody);
  return new Promise((resolve) => {
    let text = "";
    response.setEncoding("utf8");
    response.on("data", (chunk) => { if (text.length < MAX_ERROR_BODY) text += chunk; });
    response.on("end", () => resolve(text.slice(0, MAX_ERROR_BODY)));
    response.on("error", () => resolve(text));
  });
}

/** Ответ модели целиком; null — больше MAX_UPSTREAM_JSON (чтение оборвано). Обрыв — исключение. */
export async function readAnswer(response, touch) {
  let text = "";
  response.setEncoding("utf8");
  for await (const chunk of response) {
    touch();
    text += chunk;
    if (text.length > MAX_UPSTREAM_JSON) { response.destroy(); return null; }
  }
  return text;
}

/**
 * Поток модели до конца или обрыва: push(кусок) на каждый. push бросил — поток сломан: чтение
 * обрывается, остаток не разбирается. → { broken }
 */
export function pumpStream(response, touch, push) {
  let broken = false;
  response.setEncoding("utf8");
  return new Promise((resolve) => {
    const done = () => resolve({ broken });
    response.on("data", (chunk) => {
      touch();
      if (broken) return;
      try { push(chunk); } catch { broken = true; response.destroy(); }
    });
    response.on("end", done);
    response.on("error", done);
    response.on("close", done);
  });
}
