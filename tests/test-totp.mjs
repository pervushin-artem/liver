// Одноразовые коды: эталонные векторы RFC 4226 (HOTP) и RFC 6238 (TOTP), а
// также то, ради чего проверка устроена именно так, — окно ±1 шаг и запрет
// повтора уже принятого кода.

import assert from "node:assert/strict";
import test from "node:test";

import { base32Decode, base32Encode, generateSecret, hotp, matchTotp, otpauthUri, totp } from "../console-core/totp.mjs";
import { sameSecret } from "../console-core/signature.mjs";

const SHA1_KEY = Buffer.from("12345678901234567890");
const SHA256_KEY = Buffer.from("12345678901234567890123456789012");
const SHA512_KEY = Buffer.from("1234567890123456789012345678901234567890123456789012345678901234");

test("HOTP: векторы RFC 4226, приложение D", () => {
  const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
  expected.forEach((code, counter) => assert.equal(hotp(SHA1_KEY, counter), code, `счётчик ${counter}`));
});

test("TOTP: векторы RFC 6238, приложение B (8 цифр, три алгоритма)", () => {
  const vectors = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"],
  ];
  for (const [time, sha1, sha256, sha512] of vectors) {
    assert.equal(totp(SHA1_KEY, time, { digits: 8 }), sha1, `SHA1 @${time}`);
    assert.equal(totp(SHA256_KEY, time, { digits: 8, algorithm: "SHA256" }), sha256, `SHA256 @${time}`);
    assert.equal(totp(SHA512_KEY, time, { digits: 8, algorithm: "SHA512" }), sha512, `SHA512 @${time}`);
  }
});

test("base32: туда и обратно, пробелы и регистр прощаются, мусор — нет", () => {
  // RFC 4648, §10.
  assert.equal(base32Encode(Buffer.from("foobar")), "MZXW6YTBOI");
  assert.equal(base32Decode("mzxw 6ytb-oi").toString(), "foobar");
  const secret = generateSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/, "20 байт — 32 знака");
  assert.equal(base32Encode(base32Decode(secret)), secret);
  assert.throws(() => base32Decode("абв"), /base32/);
  assert.throws(() => base32Decode(""), /base32/);
});

test("проверка кода: окно ±1 шаг, дальше — нет", () => {
  const key = base32Decode(generateSecret());
  const now = 1_800_000_000;
  for (const [offset, ok] of [[0, true], [-30, true], [30, true], [-60, false], [60, false]]) {
    const code = totp(key, now + offset);
    assert.equal(matchTotp(key, code, now) !== null, ok, `сдвиг ${offset} с`);
  }
  assert.equal(matchTotp(key, "12345", now), null, "не 6 цифр");
  assert.equal(matchTotp(key, "abcdef", now), null);
});

test("повтор: код с шагом не больше последнего принятого не проходит", () => {
  const key = base32Decode(generateSecret());
  const now = 1_800_000_000;
  const code = totp(key, now);
  const step = matchTotp(key, code, now);
  assert.notEqual(step, null);
  assert.equal(matchTotp(key, code, now, { afterStep: step }), null, "тот же код второй раз");
  assert.equal(matchTotp(key, totp(key, now - 30), now, { afterStep: step }), null, "предыдущий код после текущего");
  assert.notEqual(matchTotp(key, totp(key, now + 30), now, { afterStep: step }), null, "следующий код проходит");
});

test("ссылка otpauth: формат Key Uri, секрет и параметры приложения", () => {
  const uri = new URL(otpauthUri("JBSWY3DPEHPK3PXP", { issuer: "agent-console", account: "owner" }));
  assert.equal(uri.protocol, "otpauth:");
  assert.equal(uri.host, "totp");
  assert.equal(decodeURIComponent(uri.pathname), "/agent-console:owner");
  assert.equal(uri.searchParams.get("secret"), "JBSWY3DPEHPK3PXP");
  assert.equal(uri.searchParams.get("algorithm"), "SHA1");
  assert.equal(uri.searchParams.get("digits"), "6");
  assert.equal(uri.searchParams.get("period"), "30");
});

test("секреты равны только целиком; пустой и отсутствующий не равны ничему", () => {
  assert.equal(sameSecret("abc", "abc"), true);
  for (const [a, b] of [["abc", "abd"], ["abc", "ab"], ["", ""], [undefined, undefined], [null, "null"]]) assert.equal(sameSecret(a, b), false, `${a} ${b}`);
});
