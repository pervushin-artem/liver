// Одноразовые коды по времени: HOTP (RFC 4226) и TOTP (RFC 6238).
//
// Своя реализация, а не пакет: это ~80 строк над crypto.createHmac, а зависимость
// в цепочке «кто может дать агенту чужой Telegram id» — лишняя поверхность.
// Проверено эталонными векторами обоих RFC (tests/test-totp.mjs).
//
// Приложение-аутентификатор (Google Authenticator, Aegis, 1Password…) по
// умолчанию считает SHA-1, 6 цифр, шаг 30 секунд — их и берём для владельца.
// SHA-256/512 поддержаны ради векторов RFC 6238.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** Пробелы, дефисы и регистр прощаются: секрет люди переписывают руками. */
export function base32Decode(text) {
  const clean = String(text ?? "").toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  if (!clean || /[^A-Z2-7]/.test(clean)) throw new Error("секрет — не base32");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of clean) {
    value = (value << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

const ALGORITHMS = { SHA1: "sha1", SHA256: "sha256", SHA512: "sha512" };

/** RFC 4226 §5.3: HMAC над 8-байтовым счётчиком и динамическое усечение. */
export function hotp(key, counter, { digits = 6, algorithm = "SHA1" } = {}) {
  const hash = ALGORITHMS[algorithm];
  if (!hash) throw new Error(`неизвестный алгоритм ${algorithm}`);
  const message = Buffer.alloc(8);
  // BigInt: шаг для 20000000000 с (вектор RFC 6238) уже не влезает в 32 бита.
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac(hash, key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, "0");
}

export function timeStep(unixSeconds, period = 30) {
  return Math.floor(unixSeconds / period);
}

export function totp(key, unixSeconds, { period = 30, digits = 6, algorithm = "SHA1" } = {}) {
  return hotp(key, timeStep(unixSeconds, period), { digits, algorithm });
}

function sameCode(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Проверка кода. Допуск — один шаг в обе стороны (часы телефона и машины
 * расходятся). Возвращает номер шага, на котором код совпал, или null.
 *
 * Защита от повтора: код принимается, только если его шаг БОЛЬШЕ последнего
 * принятого (afterStep). Иначе подсмотренный код работал бы ещё до 90 секунд.
 */
export function matchTotp(key, code, unixSeconds, { period = 30, digits = 6, algorithm = "SHA1", window = 1, afterStep = -Infinity } = {}) {
  const value = String(code ?? "").replace(/\s/g, "");
  if (!new RegExp(`^\\d{${digits}}$`).test(value)) return null;
  const current = timeStep(unixSeconds, period);
  let found = null;
  // Перебираем ВСЕ шаги окна без раннего выхода: время ответа не выдаёт, на каком шаге совпало.
  for (let delta = -window; delta <= window; delta++) {
    const step = current + delta;
    if (step < 0) continue;
    if (sameCode(hotp(key, step, { digits, algorithm }), value) && step > afterStep && found === null) found = step;
  }
  return found;
}

export function generateSecret(bytes = 20) {
  return base32Encode(randomBytes(bytes));
}

/** Ссылка для приложения-аутентификатора (формат Key Uri, его понимают все). */
export function otpauthUri(secret, { issuer = "Liver", account = "owner", period = 30, digits = 6 } = {}) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({ secret, issuer, algorithm: "SHA1", digits: String(digits), period: String(period) });
  return `otpauth://totp/${label}?${params}`;
}
