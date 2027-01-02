// Кто жив для таймеров: пульс файлов, слушатель в сессии агента, спящие по сообщению
// панели, место демона таймеров. Часть таймеров панели (console-core/timers.mjs — корень,
// docs/ТАЙМЕРЫ.md).

import { rmSync } from "node:fs";

import { readJsonOptional, readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { isValidId } from "./ids.mjs";
import { pidAlive } from "./platform/processes.mjs";
import { beatFresh, touchBeat } from "./timers-base.mjs";
import { daemonFile, panelStateFile, withStoreLock } from "./timers-store.mjs";

// --- процессы -----------------------------------------------------------------

// Пульс файлов и место слушателя — в лёгкой основе (timers-base.mjs): их держит и сам слушатель.
const DAEMON_TICK_MS = 15_000;
export { LISTENER_BEAT_MS, beatFresh, touchBeat, readListener } from "./timers-base.mjs";

function readPanelState(env, now) {
  const state = readJsonOrDefault(panelStateFile(env), null);
  if (!state?.updatedAt) return { fresh: false, sleeping: [] };
  const fresh = now.getTime() - Date.parse(state.updatedAt) < 5 * 60_000;
  return { fresh, sleeping: fresh && Array.isArray(state.sleeping) ? state.sleeping.map(String) : [] };
}

/** Список спящих на один проход по многим агентам: файл читается один раз, при первом вопросе. */
export function sleepersOnce(env, now) {
  let ids;
  return () => (ids ??= readPanelState(env, now).sleeping);
}

/** Тот же список повторяется раз в минуту: верят ему пять минут (readPanelState). */
const PANEL_STATE_BEAT_MS = 60_000;

/** Панель сообщает, кто сейчас спит (выключен режимом сна, а не закрыт оператором). */
export function writePanelState({ sleeping = [] }, { env = process.env, now = new Date() } = {}) {
  const ids = sleeping.filter(isValidId);
  const last = readJsonOrDefault(panelStateFile(env), null);
  const age = now.getTime() - Date.parse(last?.updatedAt);
  if (age >= 0 && age < PANEL_STATE_BEAT_MS && JSON.stringify(last.sleeping) === JSON.stringify(ids)) return;
  writeFileAtomic(panelStateFile(env), JSON.stringify({ updatedAt: now.toISOString(), sleeping: ids }));
}

// --- демон ------------------------------------------------------------------------------------------

/** alive — процесс жив и отметился не дольше трёх тиков назад (пульс — сам файл). */
export function readDaemon(env = process.env) {
  const file = daemonFile(env);
  const info = readJsonOrDefault(file, null);
  if (!info) return { alive: false };
  const tickMs = Number(info.tickMs) > 0 ? Number(info.tickMs) : DAEMON_TICK_MS;
  // Тик может затянуться (сотни таймеров, медленный диск): меньше 30 с не ждём.
  const fresh = beatFresh(file, Math.max(tickMs, 10_000));
  return { ...info, fresh, alive: fresh && pidAlive(info.pid) };
}

/** Захват места демона. false — уже работает другой. code — отпечаток кода, с которым он поднят (retireDaemon). */
export function claimDaemon(env = process.env, now = new Date(), { tickMs = DAEMON_TICK_MS, code = null } = {}) {
  return withStoreLock(env, () => {
    const current = readDaemon(env);
    if (current.alive && current.pid !== process.pid) return false;
    writeFileAtomic(daemonFile(env), JSON.stringify({ pid: process.pid, startedAt: now.toISOString(), tickMs, code }));
    return true;
  });
}

/**
 * Остановить демона («Остановить → Всё»): сигнал — только живому по пульсу, файл убирается
 * в любом случае, чтобы номер из него не достался никому как «демон».
 */
export function stopDaemon(env = process.env, { kill = (pid) => process.kill(pid) } = {}) {
  const daemon = readDaemon(env);
  let stopped = false;
  if (daemon.alive && daemon.pid) { try { kill(daemon.pid); stopped = true; } catch { /* уже вышел */ } }
  rmSync(daemonFile(env), { force: true });
  return stopped;
}

/**
 * Снять живого демона, поднятого с другим кодом (code — отпечаток нынешнего). true — место свободно, нужен
 * новый. Под замком хранилища: обход идёт под ним же, и посреди доставки демона не снимут. Просроченное за
 * время замены сработает у нового демона один раз: срок сдвигает хранилище, а не процесс. Сигнал не прошёл
 * (у демона другие права) — место всё равно свободно, и прежний уйдёт сам на ближайшем пульсе.
 */
export function retireDaemon(env, code, { kill } = {}) {
  const outdated = () => { const daemon = readDaemon(env); return daemon.alive && daemon.code !== code; };
  if (!outdated()) return false;
  return withStoreLock(env, () => {
    if (!outdated()) return false; // пока ждали замок, его сменил другой
    stopDaemon(env, kill ? { kill } : {});
    return true;
  });
}

/** Пульс демона — время файла, без записи. false — место занял другой: демону пора выйти. */
export function heartbeat(env = process.env) {
  const file = daemonFile(env);
  let current;
  // Файл на миг занят — не «место занял другой»: пульс поставит следующий обход.
  try { current = readJsonOptional(file); } catch { return true; }
  if (current?.pid !== process.pid) return false;
  touchBeat(file);
  return true;
}
