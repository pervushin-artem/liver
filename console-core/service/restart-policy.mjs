// Когда поднимать упавшего агента: только решения, без процессов и диска. Политика — та же,
// что у сторожа секретарей (panel/secretary-watch.ps1, инцидент 01.11.2026):
// - выдержка от момента, когда падение замечено: 1, 5, 15 минут;
// - третий подъём за час — последний. Следующее падение в том же часе останавливает
//   подъёмы до команды человека: бесконечный цикл прятал бы поломку.
// Подъём засчитывается по попытке, а не по успеху: неудачные подъёмы тоже не бесконечны.
// Числа — console-core/supervisor-policy.json (restart).

import { SUPERVISOR_POLICY } from "../supervisor-policy.mjs";

const MINUTE = 60_000;
export const BACKOFF_MINUTES = SUPERVISOR_POLICY.restart.backoffMinutes;
export const MAX_RESTARTS = SUPERVISOR_POLICY.restart.maxRestarts;
export const WINDOW_MINUTES = SUPERVISOR_POLICY.restart.windowMinutes;

/** Память об агенте между тиками. */
export function newRestartState() {
  return { downSince: null, attempts: [], awaitingUp: false, gaveUp: false };
}

/** Когда поднимать упавшего (мс) — выдержка по числу попыток; падение не замечено или подъёмы кончились — null. */
export function restartDueAt(state) {
  if (state.downSince === null || state.gaveUp) return null;
  return state.downSince + BACKOFF_MINUTES[Math.min(state.attempts.length, BACKOFF_MINUTES.length - 1)] * MINUTE;
}

/**
 * Решение на этом тике; меняет state. alive — процесс жив; hold — сейчас поднимать нельзя
 * (доступ не одобрен, команда ещё выполняется): попытка не засчитывается.
 * @returns {"alive"|"hold"|"wait"|"restart"|"gave-up"}
 */
export function decideRestart(state, { alive, hold = false, now }) {
  if (alive) {
    Object.assign(state, { downSince: null, awaitingUp: false, gaveUp: false });
    return "alive";
  }
  if (hold) return "hold";
  // Подъём, после которого агент не ожил, — тоже падение: отсчёт заново.
  if (state.downSince === null || state.awaitingUp) Object.assign(state, { downSince: now, awaitingUp: false });
  state.attempts = state.attempts.filter((at) => now - at < WINDOW_MINUTES * MINUTE);
  // Сдались — ждём человека, а не пока попытки выйдут из часового окна.
  if (state.gaveUp || state.attempts.length >= MAX_RESTARTS) {
    state.gaveUp = true;
    return "gave-up";
  }
  return now < restartDueAt(state) ? "wait" : "restart";
}

export function noteRestartAttempt(state, now) {
  state.attempts.push(now);
  state.awaitingUp = true;
}
