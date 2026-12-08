// Взаимная проверка open.mjs и сервера панели без передачи секрета.
//
// Раньше open.mjs слал секрет заголовком Bearer тому, кто слушает порт панели.
// Порт на 127.0.0.1 может занять ЛЮБОЙ процесс машины (другой пользователь
// Windows, агент чужого проекта): заняв его раньше панели, он получал секрет,
// а открытой «панелью» мог выманить у оператора токены ботов.
//
// Теперь секрет не покидает процесс ни в одну сторону — по проводу идут только
// подписи HMAC-SHA256 над одноразовым nonce:
// - сервер доказывает, что знает секрет: /api/health?nonce=… отвечает
//   подписью «health»; open.mjs без верной подписи порт за панель не считает;
// - open.mjs доказывает то же при запросе ссылки входа: подпись «launch-code»
//   над временем и nonce; nonce одноразовый, время — в окне ±30 секунд, так что
//   перехваченный заголовок повторить нельзя;
// - ответ со ссылкой подписан «launch-url»: подменённую ссылку open.mjs не откроет.
// Назначение входит в подпись, поэтому подпись одного вида не годится за другой.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const CLOCK_SKEW_MS = 30_000;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function newNonce() {
  return randomBytes(18).toString("base64url");
}

export function isNonce(value) {
  return NONCE_RE.test(String(value ?? ""));
}

export function sign(secret, purpose, ...parts) {
  return createHmac("sha256", String(secret)).update([purpose, ...parts.map(String)].join("\n")).digest("base64url");
}

export function signatureMatches(expected, actual) {
  const x = Buffer.from(String(expected ?? ""));
  const y = Buffer.from(String(actual ?? ""));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** Заголовок Authorization для запроса ссылки входа. */
export function launchAuthorization(secret, now = Date.now(), nonce = newNonce()) {
  return { header: `AC-HMAC ${now}.${nonce}.${sign(secret, "launch-code", now, nonce)}`, nonce };
}

/** Разбор заголовка на сервере: { ts, nonce, sig } или null. */
export function parseLaunchAuthorization(header) {
  const match = /^AC-HMAC (\d{1,16})\.([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{43})$/.exec(String(header ?? ""));
  return match ? { ts: Number(match[1]), nonce: match[2], sig: match[3] } : null;
}
