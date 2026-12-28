// Подъём `codex app-server` после того, как он завершился сам (docs/CODEX.md, «app-server
// завершился сам»), и предел ожидания ответа на запрос к нему. Чистая логика: когда пробовать
// снова, когда сдаться и сказать владельцу, когда считать процесс зависшим; таймеры и
// процессы — у моста.
//
// Попытки ограничены: после каждой неудачи пауза из RESTART_DELAYS_MS, после последней — одна
// весть владельцу и больше никаких попыток сами по себе. Неудача — не поднялся, снят как
// зависший или снова вышел, не проработав STABLE_UPTIME_MS. Проработал дольше — счёт пауз с
// начала. Кроме счёта — окно: RESTART_WINDOW_MAX выходов за RESTART_WINDOW_MS — тоже отказ (иначе
// процесс, падающий раз в минуту с небольшим, поднимался бы вечно). Новое сообщение человека
// после отказа даёт ещё один такой же ограниченный круг (rearm), но весть владельцу за тот же
// сбой второй раз не уходит: снова писать можно, только когда процесс проработал без сбоя целое
// окно.

export const RESTART_DELAYS_MS = Object.freeze([1000, 5000, 30000]);
export const STABLE_UPTIME_MS = 60_000;
export const RESTART_WINDOW_MS = 10 * 60_000;
export const RESTART_WINDOW_MAX = 5;
// Самый долгий законный запрос — thread/resume большого потока или проверка изоляции
// (command/exec) — укладывается в секунды; ход идёт уведомлениями, turn/start отвечает сразу.
export const REQUEST_TIMEOUT_MS = 120_000;
// Запросы, на которые Codex вправе отвечать долго: turn/interrupt он может подтвердить только
// после того, как ход действительно прервётся. Их предел — отказ самого запроса, но не признак
// зависшего процесса.
export const SLOW_ANSWER_METHODS = Object.freeze(["turn/interrupt"]);
// Столько запросов подряд без ответа (ни одного ответа между ними) — процесс завис, даже если
// ходы идут.
export const STUCK_AFTER_TIMEOUTS = 2;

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

/** Codex вправе отвечать на этот запрос долго (SLOW_ANSWER_METHODS): его предел — не зависание. */
export const isSlowAnswer = (method) => SLOW_ANSWER_METHODS.includes(method);

/**
 * Запрос не дождался ответа: "reject" — отклонить только его, "kill" — процесс завис, снять и
 * поднять заново. Завис — если ходов нет (ответить мешать нечему) или подряд уже
 * STUCK_AFTER_TIMEOUTS запросов без единого ответа. timeoutsInRow — вместе с этим.
 * Медленные по праву запросы (SLOW_ANSWER_METHODS) процесс не снимают и в счёт не идут.
 */
export function timeoutVerdict({ method, timeoutsInRow, liveTurns }) {
  if (isSlowAnswer(method)) return "reject";
  return liveTurns === 0 || timeoutsInRow >= STUCK_AFTER_TIMEOUTS ? "kill" : "reject";
}

/**
 * План подъёма. Каждый метод отвечает, что делать дальше:
 * { delay } — попробовать через delay мс; { giveUp: true, notify } — попытки кончились, notify —
 * сказать ли владельцу (один раз за сбой).
 */
export function createRestartPlan({
  delays = RESTART_DELAYS_MS, stableMs = STABLE_UPTIME_MS,
  windowMs = RESTART_WINDOW_MS, windowMax = RESTART_WINDOW_MAX,
} = {}) {
  let failures = 0;
  let noticed = false;
  // Время выходов в окне windowMs: не больше windowMax записей.
  let exits = [];
  const giveUp = () => {
    const notify = !noticed;
    noticed = true;
    return { giveUp: true, notify };
  };
  const next = () => (failures < delays.length ? { delay: delays[failures++] } : giveUp());
  return {
    /**
     * app-server завершился сам, проработав uptimeMs; hung — его сняли как зависшего (это
     * неудача, сколько бы он ни проработал). now — часы моста.
     */
    exited(uptimeMs, { hung = false, now = Date.now() } = {}) {
      exits = [...exits.filter((at) => now - at < windowMs), now].slice(-windowMax);
      if (!hung && uptimeMs >= stableMs) failures = 0;
      // Весть — снова, только если проработал без сбоя целое окно: сбой новый.
      if (!hung && uptimeMs >= windowMs) noticed = false;
      if (exits.length >= windowMax) { failures = delays.length; return giveUp(); }
      return next();
    },
    /** Попытка не удалась: не поднялся. */
    failed: next,
    /** Человек написал после отказа: ещё один такой же ограниченный круг. */
    rearm() {
      failures = 0;
      exits = [];
      return next();
    },
  };
}
