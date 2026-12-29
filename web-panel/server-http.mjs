// Мелочи HTTP веб-панели без состояния: ответ JSON или текстом, тело запроса, заголовки
// защиты, случайные токены, типы файлов.

import { randomBytes } from "node:crypto";

import { HttpError } from "./server-errors.mjs";

export const MAX_BODY = 256 * 1024;

// Шрифты (Onest, JetBrains Mono; лицензия OFL — web-panel/fonts-license) лежат рядом:
// внешний шрифтовый сервис узнавал бы о каждом открытии панели и не работал бы без сети.
export const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".woff2": "font/woff2",
};

export function token(bytes = 24) {
  return randomBytes(bytes).toString("base64url");
}

export function send(res, status, payload, headers = {}) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": typeof payload === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...headers,
  });
  res.end(body);
}

/** Тело запроса JSON, не больше MAX_BODY; tr — отказы на языке панели. */
export function readBody(req, tr) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        // Не destroy(): так клиент получал обрыв соединения вместо ответа.
        // Остаток тела не копим, соединение закрывается после ответа.
        if (!tooBig) { tooBig = true; chunks.length = 0; reject(new HttpError(413, tr("server.too_large"))); }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooBig) return;
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new HttpError(400, tr("server.not_json"))); }
    });
    req.on("error", reject);
  });
}

export const securityHeaders = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Frame-Options": "DENY",
};
