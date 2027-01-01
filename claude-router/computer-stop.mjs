// Управление компьютером: владелец забрал управление — агент остановлен до его нового сообщения
// (computer.mjs — сессия управления).

/**
 * Снимает ли остановку сообщение владельца, пришедшее в after (мс). Пришло раньше остановки — нет:
 * владелец остановил агента уже после него. Время не известно (null: роутер перезапущен, сообщения
 * ещё не было) — нет. stoppedAt — когда остановлен, null — не остановлен.
 */
export const resumeAllowed = (after, stoppedAt) => Number.isFinite(after) && (stoppedAt === null || after > stoppedAt);

/**
 * onTaken() — сразу, при каждой остановке (закончить резерв, забыть окно); onStopped() — обёртка
 * запоминает остановку, один раз; retryMs — как часто повторять передачу аренды владельцу.
 */
export function createStop({ lease, retryMs, warn, onTaken, onStopped }) {
  // Остановка переживает перезапуск процесса (роутера, сессии, моста): метка stopped-<агент>
  // в каталоге аренды остаётся, пока агента снова не пустят, — с неё и начинаем.
  const marked = (() => { try { return lease?.stoppedSince?.() ?? null; } catch { return null; } })();
  let stoppedAt = Number.isFinite(marked) ? marked : null;
  let retryTimer = null;
  let closed = false;
  const cancelRetry = () => { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } };
  function giveToOwner() {
    cancelRetry();
    if (!lease || closed) return;
    // Замок ждём недолго: это в обработчике события, повтор — по таймеру.
    try { lease.ownerTook({ timeoutMs: 250 }); } catch {
      retryTimer = setTimeout(giveToOwner, retryMs);
      retryTimer.unref?.();
    }
  }

  return {
    get active() { return stoppedAt !== null; },
    /**
     * Владелец забрал управление (событие помощника, STOPPED в ответе, «закончил» после
     * остановки). Порядок — сначала то, что останавливает скрипты агента: метка без замка (команда
     * для скриптов сразу отвечает «пауза»), потом аренда владельцу — повторять, пока не выйдет
     * (замок занят, диск занят), — потом обёртка (onStopped) помнит остановку до нового сообщения.
     */
    async take() {
      const first = stoppedAt === null;
      if (first) stoppedAt = Date.now();
      onTaken();
      // Метка и память обёртки — то, что держит остановку после перезапуска: их сбой не молчит.
      try { lease?.markStopped(); } catch (error) { warn(`метка «владелец забрал управление» не записана: ${error.message}`); }
      giveToOwner();
      if (first) { try { await onStopped(); } catch (error) { warn(`остановка не сохранена обёрткой: ${error?.message ?? error}`); } }
    },
    /** Новое сообщение владельца → снята ли остановка. */
    lift(after) {
      if (!resumeAllowed(after, stoppedAt)) return false;
      stoppedAt = null;
      cancelRetry(); // владелец снова пустил — аренду ему больше не отдавать
      return true;
    },
    close() {
      // Аренда ещё не отдана владельцу (замок был занят) — последняя попытка перед выходом.
      if (retryTimer) giveToOwner();
      closed = true;
      cancelRetry();
    },
  };
}
