// Замок на файл для коротких правок «прочитал — изменил — записал» несколькими процессами.
//
// O_EXCL при создании файла-замка — проверка и захват одной операцией ОС. Замок держат
// миллисекунды; оставшийся от упавшего процесса снимается по смерти владельца или по
// возрасту — staleMs на порядки дольше любого настоящего удержания. Замок «из будущего» (часы
// перевели назад) возраста не имеет: он брошен, если владелец мёртв или неизвестен, а живого
// ждут — его замок снимет он сам.
// Ждём со сроком: не дождались — исключение busy(), а не правка без замка.
//
// Брошенный замок снимает ровно один ждущий, и только тот замок, который он счёл брошенным:
// под замком на этот самый замок (<замок>.break-<жетон>) файл перечитывается и удаляется, если
// жетон в нём прежний. Опоздавший увидит свежий замок и будет ждать. Чужой замок не
// переименовывается и не возвращается на место: пока его нет, внутрь вошёл бы третий. Замок на
// замок — такой же: брошенный снимается тем же порядком. Владелец снимает замок по своему
// жетону, а продержав его долго — тоже под замком на замок: его могут в этот миг снимать.
// Замок на замок, оставшийся от упавшего посреди снятия, убирает тот, кто первым в своём
// процессе взял основной (sweepBreakers): его жетон больше не встретится, и ждать его некому.
//
// Имя файла и «создал файл — держу замок» — договор с процессами прежней версии, которые
// работают, пока панель не перезапущена. Замок без жетона (пустой: прежняя версия или
// процесс, упавший между созданием и записью) узнаётся по времени изменения.

import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { isLockContention, isTransientFsError, retryTransient, stripBom } from "./fsutil.mjs";
import { ownBirth, pidAlive } from "./platform/processes.mjs";

export const LOCK_STALE_MS = 30_000;
/** Моложе — не снимать и после смерти владельца: файл мог только что смениться. */
const DEAD_AFTER_MS = 200;
/** Замок моложе нуля больше чем на столько — часы перевели назад; меньше — точность часов диска. */
const CLOCK_BACK_MS = 1000;
/** Ждущий читает замок коротко (придёт ещё раз), владелец — упорно: второго раза у него нет. */
const GLANCE = { attempts: 3, stepMs: 5 };
const INSIST = { attempts: 10, stepMs: 30 };

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function parseHolder(text) {
  try { return JSON.parse(stripBom(text)) ?? {}; } catch { return {}; } // пустой или недописанный — владельца не знаем
}

/**
 * Замок сейчас: { id, pid, at, born, age } или null — его нет. Не читается дольше повторов — исключение:
 * «не прочитал» — не «нет» и не «чужой». Сначала содержимое, потом возраст: сменился между
 * ними — возраст будет свежего, и замок не сочтут брошенным.
 */
function lockState(lock, patience = GLANCE) {
  try {
    return retryTransient(() => {
      const holder = parseHolder(readFileSync(lock, "utf8"));
      const { mtimeMs } = statSync(lock);
      return { id: holder.token ? String(holder.token) : `empty${Math.round(mtimeMs)}`, pid: holder.pid, at: holder.at, born: holder.born, age: Date.now() - mtimeMs };
    }, patience);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Брошен ли: владелец мёртв или неизвестен (пустой замок) — по смерти и возрасту, жив — только по
 * возрасту, а с ownerOnly — никогда: работа идёт часами или компьютер уснул посреди неё.
 */
function abandoned({ pid, at, born, age }, { staleMs, alive, ownerOnly = false }) {
  if (ownerOnly && pid) return (age > DEAD_AFTER_MS || age < -CLOCK_BACK_MS) && !alive(pid, { at, born });
  if (age > staleMs) return true;
  if (pid && alive(pid, { at, born })) return false;
  return age < -CLOCK_BACK_MS || (Boolean(pid) && age > DEAD_AFTER_MS);
}

const holds = (lock, token) => lockState(lock, INSIST)?.id === token;
const removeLock = (lock) => retryTransient(() => rmSync(lock, { force: true }), INSIST);

/** Снять замок с жетоном id; → снят ли или уже сменился (тогда пробовать взять снова). */
function breakLock(lock, id, rules) {
  const breaker = `${lock}.break-${id.replace(/[^\w-]/g, "").slice(0, 64)}`;
  let got = takeLock(breaker, rules);
  if (got.again) got = takeLock(breaker, rules); // остался от упавшего посреди снятия
  const { token } = got;
  if (!token) return false; // снимает другой
  try {
    if (lockState(lock)?.id === id) removeLock(lock);
    return true;
  } catch (error) {
    if (!isLockContention(error)) throw error;
    return false; // файл держат открытым: повторить после паузы
  } finally { dropLock(breaker, token, rules); }
}

const swept = new Set();
/** Брошенные замки на замок lock — прочь. Раз на процесс и после каждого снятого брошенного. */
function sweepBreakers(lock, rules) {
  if (swept.has(lock)) return;
  swept.add(lock);
  try {
    for (const name of readdirSync(dirname(lock))) {
      if (!name.startsWith(`${basename(lock)}.break-`)) continue;
      const breaker = join(dirname(lock), name);
      const seen = lockState(breaker);
      if (seen && abandoned(seen, rules)) breakLock(breaker, seen.id, rules);
    }
  } catch { /* уборка: замок уже взят, а остаток никому не мешает и дождётся следующего процесса */ }
}

/**
 * Одна попытка взять замок: { token } — взят; { again: true } — брошенный снят, пробовать
 * сразу; {} — занят. rules — { staleMs, alive }; alive(pid, { at, born }) — жив ли владелец
 * замка: at — когда взял, born — отметка его запуска (ownBirth; у замка прежней версии её нет).
 */
function takeLock(lock, rules) {
  const token = randomBytes(8).toString("hex");
  let fd;
  try { fd = openSync(lock, "wx"); } catch (error) {
    if (!isLockContention(error)) throw error;
    let seen = null;
    try { seen = lockState(lock); } catch (unread) { if (!isTransientFsError(unread)) throw unread; }
    // Исчез сам или миг не читается — через паузу попробовать снова: повтор в обход паузы и срока при постоянном
    // отказе был бы вечным циклом.
    if (!seen) return {};
    if (!abandoned(seen, rules) || !breakLock(lock, seen.id, rules)) return {};
    swept.delete(lock);
    return { again: true };
  }
  try {
    try { writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), born: ownBirth(), token })); } finally { closeSync(fd); }
  } catch (error) {
    removeLock(lock); // жетон не записался (нет места) — пустой замок не оставлять
    throw error;
  }
  return { token };
}

function dropLock(lock, token, rules) {
  try {
    const now = lockState(lock, INSIST);
    if (now?.id !== token) return;
    if (now.age > rules.staleMs / 2 || now.age < -CLOCK_BACK_MS) breakLock(lock, token, rules);
    else removeLock(lock);
  } catch (error) {
    // Файл держат открытым дольше повторов: работа под замком уже сделана, её итог не теряется,
    // а замок снимут по смерти этого процесса или по возрасту.
    if (!isTransientFsError(error)) throw error;
  }
}

/**
 * Замок для работы дольше миллисекунд (асинхронной): занят — null сразу, без ожидания; взят —
 * функция, которая его снимает; её held() — замок всё ещё наш (спросить перед записью, как у
 * withFileLock). staleMs — заведомо больше самой долгой работы под замком; ownerOnly — живого
 * владельца не снимать и по возрасту (alive тогда обязан узнавать чужой номер).
 */
export function tryFileLock(lock, { staleMs, alive = pidAlive, ownerOnly = false }) {
  mkdirSync(dirname(lock), { recursive: true });
  const rules = { staleMs, alive, ownerOnly };
  for (let attempt = 0; attempt < 3; attempt++) {
    const { token, again } = takeLock(lock, rules);
    if (token) {
      sweepBreakers(lock, rules);
      return Object.assign(() => dropLock(lock, token, rules), { held: () => holds(lock, token) });
    }
    if (!again) return null;
  }
  return null;
}

/**
 * fn(held) под замком lock. held() — замок всё ещё наш: fn, которая могла простоять дольше
 * staleMs (сон компьютера, медленный диск), спрашивает перед записью. alive(pid) — жив ли
 * владелец замка (подмена — для тестов); busy() — ошибка «не дождались» (по умолчанию простая
 * Error). Повторно войти под свой же замок нельзя: fn не зовёт того, что берёт его сам.
 */
export function withFileLock(lock, fn, { timeoutMs = 10_000, staleMs = LOCK_STALE_MS, alive = pidAlive, busy = () => new Error(`file lock busy: ${lock}`) } = {}) {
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
  sweepBreakers(lock, rules);
  try { return fn(() => holds(lock, token)); } finally { dropLock(lock, token, rules); }
}
