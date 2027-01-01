// Замок на файл для коротких правок «прочитал — изменил — записал» несколькими процессами.
//
// O_EXCL при создании файла-замка — проверка и захват одной операцией ОС. Замок держат
// миллисекунды; оставшийся от упавшего процесса снимается по смерти владельца (если вызвавший
// дал проверку alive) или по возрасту — staleMs на порядки дольше любого настоящего удержания.
// Ждём со сроком: не дождались — исключение busy(), а не правка без замка.
//
// Брошенный замок снимает ровно один ждущий, и только тот замок, который он счёл брошенным:
// под замком на этот самый замок (<замок>.break-<жетон>) файл перечитывается и удаляется, если
// жетон в нём прежний. Опоздавший увидит свежий замок и будет ждать. Чужой замок не
// переименовывается и не возвращается на место: пока его нет, внутрь вошёл бы третий. Замок на
// замок — такой же: брошенный снимается тем же порядком. Владелец снимает замок по своему
// жетону, а продержав его долго — тоже под замком на замок: его могут в этот миг снимать.
//
// Имя файла и «создал файл — держу замок» — договор с процессами прежней версии, которые
// работают, пока панель не перезапущена. Замок без жетона (пустой: прежняя версия или
// процесс, упавший между созданием и записью) узнаётся по времени изменения.

import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { isLockContention, isTransientFsError, retryTransient, stripBom } from "./fsutil.mjs";

export const LOCK_STALE_MS = 30_000;
/** Моложе — не снимать и после смерти владельца: файл мог только что смениться. */
const DEAD_AFTER_MS = 200;

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function parseHolder(text) {
  try { return JSON.parse(stripBom(text)) ?? {}; } catch { return {}; } // пустой или недописанный — владельца не знаем
}

/**
 * Замок сейчас: { id, pid, age } или null — его нет (или миг не читается). Сначала содержимое,
 * потом возраст: сменился между ними — возраст будет свежего, и замок не сочтут брошенным.
 */
function lockState(lock) {
  try {
    const holder = parseHolder(retryTransient(() => readFileSync(lock, "utf8"), { attempts: 3, stepMs: 5 }));
    const { mtimeMs } = statSync(lock);
    return { id: holder.token ? String(holder.token) : `empty${Math.round(mtimeMs)}`, pid: holder.pid, age: Date.now() - mtimeMs };
  } catch (error) {
    if (error?.code === "ENOENT" || isTransientFsError(error)) return null;
    throw error;
  }
}

const removeLock = (lock) => retryTransient(() => rmSync(lock, { force: true }), { attempts: 5, stepMs: 10 });

/** Снять замок с жетоном id; → снят ли или уже сменился (тогда пробовать взять снова). */
function breakLock(lock, id, rules) {
  const breaker = `${lock}.break-${id.replace(/[^\w-]/g, "").slice(0, 64)}`;
  const { token } = takeLock(breaker, rules);
  if (!token) return false; // снимает другой
  try {
    if (lockState(lock)?.id === id) removeLock(lock);
    return true;
  } catch (error) {
    if (!isLockContention(error)) throw error;
    return false; // файл держат открытым: повторить после паузы
  } finally { dropLock(breaker, token, rules); }
}

/**
 * Одна попытка взять замок: { token } — взят; { again: true } — брошенный снят, пробовать
 * сразу; {} — занят. rules — { staleMs, alive }; alive(pid) — жив ли владелец замка (без неё —
 * только возраст).
 */
function takeLock(lock, rules) {
  const token = randomBytes(8).toString("hex");
  let fd;
  try { fd = openSync(lock, "wx"); } catch (error) {
    if (!isLockContention(error)) throw error;
    const seen = lockState(lock);
    // Исчез сам — через паузу попробовать снова: повтор в обход паузы и срока при постоянном
    // отказе был бы вечным циклом.
    if (!seen) return {};
    const dead = rules.alive && seen.pid && !rules.alive(seen.pid) && seen.age > DEAD_AFTER_MS;
    if (!dead && seen.age <= rules.staleMs) return {};
    return breakLock(lock, seen.id, rules) ? { again: true } : {};
  }
  try {
    try { writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token })); } finally { closeSync(fd); }
  } catch (error) {
    removeLock(lock); // жетон не записался (нет места) — пустой замок не оставлять
    throw error;
  }
  return { token };
}

function dropLock(lock, token, rules) {
  try {
    const now = lockState(lock);
    if (now?.id !== token) return;
    if (now.age > rules.staleMs / 2) breakLock(lock, token, rules);
    else removeLock(lock);
  } catch (error) {
    // Файл держат открытым дольше повторов: работа под замком уже сделана, её итог не теряется,
    // а замок снимут по возрасту.
    if (!isLockContention(error)) throw error;
  }
}

/**
 * Замок для работы дольше миллисекунд (асинхронной): занят — null сразу, без ожидания; взят —
 * функция, которая его снимает. staleMs — заведомо больше самой долгой работы под замком.
 */
export function tryFileLock(lock, { staleMs, alive = null }) {
  mkdirSync(dirname(lock), { recursive: true });
  const rules = { staleMs, alive };
  for (let attempt = 0; attempt < 3; attempt++) {
    const { token, again } = takeLock(lock, rules);
    if (token) return () => dropLock(lock, token, rules);
    if (!again) return null;
  }
  return null;
}

/**
 * fn() под замком lock. alive(pid) — жив ли владелец замка (без неё — только возраст);
 * busy() — ошибка «не дождались» (по умолчанию простая Error). Повторно войти под свой же
 * замок нельзя: fn не зовёт того, что берёт его сам.
 */
export function withFileLock(lock, fn, { timeoutMs = 10_000, staleMs = LOCK_STALE_MS, alive = null, busy = () => new Error(`file lock busy: ${lock}`) } = {}) {
  mkdirSync(dirname(lock), { recursive: true });
  const rules = { staleMs, alive };
  const deadline = Date.now() + timeoutMs;
  let token;
  for (;;) {
    const got = takeLock(lock, rules);
    token = got.token;
    if (token) break;
    if (got.again) continue;
    if (Date.now() > deadline) throw busy();
    sleepSync(25);
  }
  try { return fn(); } finally { dropLock(lock, token, rules); }
}
