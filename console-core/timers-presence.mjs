// Кто жив для таймеров: пульс файлов, слушатель в сессии агента, спящие по сообщению
// панели, место демона таймеров. Часть таймеров панели (console-core/timers.mjs — корень,
// docs/ТАЙМЕРЫ.md).

import { rmSync } from "node:fs";

import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { isValidId } from "./ids.mjs";
import { pidAlive } from "./platform/processes.mjs";
import { beatFresh } from "./timers-base.mjs";
import { daemonFile, panelStateFile, withStoreLock } from "./timers-store.mjs";

// --- процессы -----------------------------------------------------------------

// Пульс файлов и место слушателя — в лёгкой основе (timers-base.mjs): их держит и сам слушатель.
export const DAEMON_TICK_MS = 15_000;
export { LISTENER_BEAT_MS, beatFresh, touchBeat, readListener } from "./timers-base.mjs";

export function readPanelState(env, now) {
  const state = readJsonOrDefault(panelStateFile(env), null);
  if (!state?.updatedAt) return { fresh: false, sleeping: [] };
  const fresh = now.getTime() - Date.parse(state.updatedAt) < 5 * 60_000;
  return { fresh, sleeping: fresh && Array.isArray(state.sleeping) ? state.sleeping.map(String) : [] };
}

/** Панель сообщает, кто сейчас спит (выключен режимом сна, а не закрыт оператором). */
export function writePanelState({ sleeping = [] }, { env = process.env, now = new Date() } = {}) {
  writeFileAtomic(panelStateFile(env), JSON.stringify({ updatedAt: now.toISOString(), sleeping: sleeping.filter(isValidId) }));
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

/** Захват места демона. false — уже работает другой. */
export function claimDaemon(env = process.env, now = new Date(), { tickMs = DAEMON_TICK_MS } = {}) {
  return withStoreLock(env, () => {
    const current = readDaemon(env);
    if (current.alive && current.pid !== process.pid) return false;
    writeFileAtomic(daemonFile(env), JSON.stringify({ pid: process.pid, startedAt: now.toISOString(), lastTickAt: null, tickMs }));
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

export function heartbeat(env = process.env, now = new Date(), extra = {}) {
  const current = readJsonOrDefault(daemonFile(env), null);
  if (!current || current.pid !== process.pid) return false;   // место занял другой
  writeFileAtomic(daemonFile(env), JSON.stringify({ ...current, lastTickAt: now.toISOString(), ...extra }));
  return true;
}
