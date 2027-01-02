// Когда поднимать упавшего агента: только решения, без процессов и диска. Политика — та же,
// что у супервизора Windows (panel/restart-policy.ps1):
// - выдержка от момента, когда падение замечено: 1, 5, 15 минут;
// - третий подъём за час — последний частый. Следующее падение в том же часе — «сдались»: агент «ПАДАЕТ»,
//   человеку сказано один раз. Дальше — редкие одиночные попытки, через 1, 2, 4 и по 6 часов: сбой сети
//   ночью не оставит агента лежать до утра, а поломку частый круг не прячет;
// - сдавшемуся верят, когда он проработал steadyMinutes: тогда счёт сброшен и сказано, что он поднят.
//   Упал раньше — он по-прежнему «ПАДАЕТ», и отсчёт попыток продолжается;
// - новое сообщение сдавшемуся редкой попытки не ждёт: с прошлого падения должна пройти только самая
//   долгая обычная выдержка.
// Подъём засчитывается по попытке, а не по успеху: неудачные подъёмы тоже не бесконечны.
// Числа — console-core/supervisor-policy.json (restart).

import { SUPERVISOR_POLICY } from "../supervisor-policy.mjs";

const MINUTE = 60_000;
export const BACKOFF_MINUTES = SUPERVISOR_POLICY.restart.backoffMinutes;
export const MAX_RESTARTS = SUPERVISOR_POLICY.restart.maxRestarts;
export const WINDOW_MINUTES = SUPERVISOR_POLICY.restart.windowMinutes;
const RETRY_HOURS = SUPERVISOR_POLICY.restart.retryHours;
const STEADY_MINUTES = SUPERVISOR_POLICY.restart.steadyMinutes;

/**
 * Память об агенте между тиками. downSince — замеченное падение, upSince — с какого момента снова жив,
 * gaveUpAt — когда сдались (null — нет), retries — попыток с тех пор, message — поднимало и новое дело
 * (сообщение, срок задания; отмечает супервизор Windows, windows-decide.mjs).
 */
export function newRestartState() {
  return { downSince: null, attempts: [], awaitingUp: false, upSince: null, gaveUpAt: null, retries: 0, message: false };
}

const stepOf = (steps, done) => steps[Math.min(done, steps.length - 1)];
/** Поднятый проработал столько, что его остановка — уже не падение после подъёма. */
export const isSteady = (state, now) => state.upSince !== null && now - state.upSince >= STEADY_MINUTES * MINUTE;

/** Когда поднимать упавшего (мс); падение не замечено — null. message — его ждёт новое сообщение. */
export function restartDueAt(state, { message = false } = {}) {
  if (state.downSince === null) return null;
  if (state.gaveUpAt === null) return state.downSince + stepOf(BACKOFF_MINUTES, state.attempts.length) * MINUTE;
  return state.downSince + (message ? BACKOFF_MINUTES.at(-1) : stepOf(RETRY_HOURS, state.retries) * 60) * MINUTE;
}

/** Живого увидели на этом тике: когда он упал, если только теперь ясно, что подъём удался; иначе null. Спрашивать до decideRestart. */
export function recoveredFrom(state, now) {
  if (state.gaveUpAt !== null) return isSteady(state, now) ? state.gaveUpAt : null;
  return state.awaitingUp ? state.downSince : null;
}

/**
 * Решение на этом тике; меняет state. alive — процесс жив; hold — сейчас поднимать нельзя
 * (доступ не одобрен, команда ещё выполняется): попытка не засчитывается. message — как у restartDueAt.
 * "gave-up" — сдались, и редкой попытке ещё не время; сдавшийся ли он вообще — state.gaveUpAt.
 * @returns {"alive"|"hold"|"wait"|"restart"|"gave-up"}
 */
export function decideRestart(state, { alive, hold = false, now, message = false }) {
  if (alive) {
    state.upSince ??= now;
    if (isSteady(state, now)) Object.assign(state, { gaveUpAt: null, retries: 0 });
    Object.assign(state, { downSince: null, awaitingUp: false });
    return "alive";
  }
  state.upSince = null;
  if (hold) return "hold";
  // Подъём, после которого агент не ожил, — тоже падение: отсчёт заново.
  if (state.downSince === null || state.awaitingUp) Object.assign(state, { downSince: now, awaitingUp: false });
  state.attempts = state.attempts.filter((at) => now - at < WINDOW_MINUTES * MINUTE);
  if (state.gaveUpAt === null && state.attempts.length >= MAX_RESTARTS) Object.assign(state, { gaveUpAt: now, retries: 0 });
  if (now >= restartDueAt(state, { message })) return "restart";
  return state.gaveUpAt === null ? "wait" : "gave-up";
}

export function noteRestartAttempt(state, now) {
  state.attempts.push(now);
  state.awaitingUp = true;
  if (state.gaveUpAt !== null) state.retries++;
}
