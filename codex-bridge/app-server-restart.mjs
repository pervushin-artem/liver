// Подъём `codex app-server` после того, как он завершился сам (docs/CODEX.md, «app-server
// завершился сам»), и предел ожидания ответа на запрос к нему. Чистая логика: когда пробовать
// снова, когда сдаться и сказать владельцу; таймеры и процессы — у моста.
//
// Попытки ограничены: после каждой неудачи пауза из RESTART_DELAYS_MS, после последней — одна
// весть владельцу и больше никаких попыток сами по себе. Неудача — не поднялся или снова вышел,
// не проработав STABLE_UPTIME_MS. Проработал дольше — сбой новый, счёт с начала. Новое сообщение
// человека после отказа даёт ещё один такой же ограниченный круг (rearm), но весть владельцу
// за один и тот же сбой второй раз не уходит.

export const RESTART_DELAYS_MS = Object.freeze([1000, 5000, 30000]);
export const STABLE_UPTIME_MS = 60_000;
// Самый долгий законный запрос — thread/resume большого потока или проверка изоляции
// (command/exec) — укладывается в секунды; ход идёт уведомлениями, turn/start отвечает сразу.
export const REQUEST_TIMEOUT_MS = 120_000;

const MAX_DELAY_MS = 10 * 60_000;
const MAX_STEPS = 10;

/** Паузы перед попытками из строки «1000,5000,30000» (переменная окружения); испорчена — умолчание. */
export function parseRestartDelays(text) {
  if (!String(text ?? "").trim()) return [...RESTART_DELAYS_MS];
  const parts = String(text).split(",").map((part) => part.trim());
  const ok = parts.length <= MAX_STEPS && parts.every((part) => /^\d{1,7}$/.test(part) && Number(part) <= MAX_DELAY_MS);
  return ok ? parts.map(Number) : [...RESTART_DELAYS_MS];
}

/** Предел ответа на запрос, мс (переменная окружения); не число или вне 100 мс…1 ч — умолчание. */
export function parseRequestTimeout(text) {
  const ms = Number(String(text ?? "").trim());
  return Number.isInteger(ms) && ms >= 100 && ms <= 3_600_000 ? ms : REQUEST_TIMEOUT_MS;
}

/**
 * План подъёма. Каждый метод отвечает, что делать дальше:
 * { delay } — попробовать через delay мс; { giveUp: true, notify } — попытки кончились, notify —
 * сказать ли владельцу (один раз за сбой).
 */
export function createRestartPlan({ delays = RESTART_DELAYS_MS, stableMs = STABLE_UPTIME_MS } = {}) {
  let failures = 0;
  let noticed = false;
  const next = () => {
    if (failures < delays.length) return { delay: delays[failures++] };
    const notify = !noticed;
    noticed = true;
    return { giveUp: true, notify };
  };
  return {
    /** app-server завершился сам, проработав uptimeMs. */
    exited(uptimeMs) {
      if (uptimeMs >= stableMs) { failures = 0; noticed = false; }
      return next();
    },
    /** Попытка не удалась: не поднялся. */
    failed: next,
    /** Человек написал после отказа: ещё один такой же ограниченный круг. */
    rearm() {
      failures = 0;
      return next();
    },
  };
}
