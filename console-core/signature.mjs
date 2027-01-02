// Подпись над одноразовым числом и сравнение секретов: вход в панель (web-panel/auth.mjs), канал
// держателя консоли (holder-protocol.mjs), кнопки Telegram, коды 2FA. Секрет по проводу не идёт;
// назначение входит в подпись, поэтому подпись одного вида не годится за другой.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const newNonce = () => randomBytes(18).toString("base64url");

export function sign(key, purpose, ...parts) {
  return createHmac("sha256", String(key)).update([purpose, ...parts.map(String)].join("\n")).digest("base64url");
}

/** Один и тот же секрет — за постоянное время. Пустой не равен ничему, и себе тоже. */
export function sameSecret(expected, actual) {
  const x = Buffer.from(String(expected ?? ""));
  const y = Buffer.from(String(actual ?? ""));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
