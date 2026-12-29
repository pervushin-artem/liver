// Второй фактор владельца (guard.mjs): включение TOTP по QR с подтверждением кодом, проверка
// кода с защитой от повтора и блокировкой после промахов, отказ включать поверх следов
// прежней 2FA. Файлы и блокировка — guard-store.mjs.

import { existsSync, rmSync } from "node:fs";

import { readJsonOptional, writeFileAtomic } from "./fsutil.mjs";
import { TextError } from "./i18n.mjs";
import { securityDir } from "./paths.mjs";
import { base32Decode, generateSecret, matchTotp, otpauthUri } from "./totp.mjs";
import { ensureKey, ensureSecurityDir, file, logEvent, renderText, ru, text, withLock } from "./guard-store.mjs";

export const MAX_FAILURES = 5;
export const LOCKOUT_MS = 15 * 60_000;
export const ENROLL_TTL_MS = 10 * 60_000;

// --- TOTP ---------------------------------------------------------------------

export function readTotpConfig(env = process.env) {
  const config = readJsonOptional(file(env, "totp"));
  if (!config?.secret) return null;
  return config;
}

/** Остались следы 2FA (одобрения, секрет или ключ) — значит, её включали. */
export function guardRemnants(env = process.env) {
  return ["approved", "totp", "key"].some((name) => existsSync(file(env, name)));
}

/** 2FA включена: есть и секрет, и ключ подписи. */
export function isEnrolled(env = process.env) {
  return Boolean(readTotpConfig(env)) && existsSync(file(env, "key"));
}

function readState(env) {
  return readJsonOptional(file(env, "state")) ?? { lastStep: -1, failures: 0, lockedUntil: 0 };
}

/**
 * Проверка кода владельца. Исходы различимы — вызывающий обязан понимать,
 * почему отказ: not-enrolled / locked / wrong / replay. Успех запоминает шаг,
 * поэтому тот же код второй раз не пройдёт. Пять промахов подряд — блокировка
 * на 15 минут, в том числе для правильного кода: подбор миллиона вариантов
 * по пять за четверть часа занял бы годы.
 */
export function verifyCode(env, code, now = Date.now()) {
  return withLock(env, () => {
    const config = readTotpConfig(env);
    if (!config || !existsSync(file(env, "key"))) return { ok: false, reason: "not-enrolled" };
    const state = readState(env);
    if (state.lockedUntil > now) return { ok: false, reason: "locked", until: state.lockedUntil };
    const key = base32Decode(config.secret);
    const step = matchTotp(key, code, now / 1000, { afterStep: state.lastStep ?? -1 });
    if (step === null) {
      const replay = matchTotp(key, code, now / 1000) !== null;
      const failures = (state.failures ?? 0) + 1;
      const locked = failures >= MAX_FAILURES;
      writeFileAtomic(file(env, "state"), `${JSON.stringify({
        lastStep: state.lastStep ?? -1, failures: locked ? 0 : failures, lockedUntil: locked ? now + LOCKOUT_MS : 0,
      })}\n`);
      logEvent(env, { type: "code-rejected", reason: replay ? "replay" : "wrong", locked });
      return { ok: false, reason: replay ? "replay" : "wrong", locked, until: locked ? now + LOCKOUT_MS : 0, left: locked ? 0 : MAX_FAILURES - failures };
    }
    writeFileAtomic(file(env, "state"), `${JSON.stringify({ lastStep: step, failures: 0, lockedUntil: 0 })}\n`);
    return { ok: true, step };
  });
}

function codeProblemText(result) {
  switch (result.reason) {
    case "not-enrolled": return text("guard.code.not_enrolled");
    case "locked": return text("guard.code.locked", { time: new Date(result.until).toLocaleTimeString("ru-RU") });
    case "replay": return text("guard.code.replay");
    default: return result.locked ? text("guard.code.wrong_locked") : text("guard.code.wrong", { left: result.left });
  }
}

/** Почему код не принят — на языке t (по умолчанию русский: консоль). */
export function codeProblem(result, t = ru()) {
  return renderText(codeProblemText(result), t);
}

export function codeError(result) {
  const { key, params } = codeProblemText(result);
  return new TextError(key, params);
}

/** Код владельца обязателен: не принят — исключение с причиной (как у reach и grant). */
export function requireOwnerCode(env, code, now = Date.now()) {
  const check = verifyCode(env, String(code ?? ""), now);
  if (!check.ok) throw codeError(check);
}

/**
 * Первое включение поверх следов прежней 2FA — отказ. Если удалён только секрет или только
 * ключ, прежние одобрения (их подписывает guard.key) остались бы в силе, а новый секрет
 * получил бы тот, кто включил заново, — например, любой с сессией панели. Лаунчер
 * (panel/agent-config.ps1, Test-AgentAccessGuardEnrolled) по тем же следам считает 2FA
 * включённой и агентов не поднимает. Выход — удалить папку security целиком: одобрений не
 * останется, и каждого агента владелец одобрит заново (docs/БЕЗОПАСНОСТЬ.md).
 */
function refuseOverRemnants(env) {
  if (guardRemnants(env)) throw new TextError("guard.enroll.remnants", { dir: securityDir(env) });
}

/**
 * Первый шаг включения: новый секрет. Действует только после подтверждения
 * кодом (confirmEnrollment) — иначе опечатка при переписывании секрета
 * заперла бы владельца. Замена уже включённой 2FA — только с текущим кодом.
 */
export function beginEnrollment(env, { ownerUserId = "", account = "owner", currentCode = "", now = Date.now() } = {}) {
  if (isEnrolled(env)) {
    if (!currentCode) throw new TextError("guard.enroll.already");
    const check = verifyCode(env, currentCode, now);
    if (!check.ok) throw codeError(check);
  } else refuseOverRemnants(env);
  const owner = String(ownerUserId ?? "").trim();
  if (owner && !/^\d{1,20}$/.test(owner)) throw new TextError("guard.enroll.owner_invalid");
  ensureSecurityDir(env);
  const secret = generateSecret();
  writeFileAtomic(file(env, "enroll"), `${JSON.stringify({ secret, ownerUserId: owner, account, createdAt: now, attempts: 0 })}\n`);
  return { secret, uri: otpauthUri(secret, { account }) };
}

export function confirmEnrollment(env, code, now = Date.now()) {
  return withLock(env, () => {
    const pending = readJsonOptional(file(env, "enroll"));
    if (!pending?.secret) throw new TextError("guard.enroll.not_started");
    if (!isEnrolled(env)) refuseOverRemnants(env);
    if (now - pending.createdAt > ENROLL_TTL_MS) {
      rmSync(file(env, "enroll"), { force: true });
      throw new TextError("guard.enroll.expired");
    }
    const step = matchTotp(base32Decode(pending.secret), code, now / 1000);
    if (step === null) {
      const attempts = (pending.attempts ?? 0) + 1;
      if (attempts >= MAX_FAILURES) { rmSync(file(env, "enroll"), { force: true }); throw new TextError("guard.enroll.too_many"); }
      writeFileAtomic(file(env, "enroll"), `${JSON.stringify({ ...pending, attempts })}\n`);
      throw new TextError("guard.enroll.wrong_code");
    }
    // Ключ подписи переживает замену секрета: иначе все одобрения стали бы «подделанными».
    ensureKey(env);
    writeFileAtomic(file(env, "totp"), `${JSON.stringify({
      version: 1, secret: pending.secret, ownerUserId: pending.ownerUserId, account: pending.account, enrolledAt: new Date(now).toISOString(),
    }, null, 2)}\n`);
    writeFileAtomic(file(env, "state"), `${JSON.stringify({ lastStep: step, failures: 0, lockedUntil: 0 })}\n`);
    rmSync(file(env, "enroll"), { force: true });
    logEvent(env, { type: "enrolled" });
    return { ok: true };
  });
}
