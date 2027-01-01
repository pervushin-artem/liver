// Класс хода в шлюзе моделей: чей сейчас ход у агента — «dm» (личка владельца, первым в очереди)
// или «other». Отметка — у агента (общий режим) или у его потока Codex («сессия на чат»: ходы
// чатов агента идут разом, у каждого свой класс) и действует ttlMs.

const THREAD_SEP = "\u0000";

/** Номер потока Codex (заголовок thread-id, поле thread класса хода) или null. */
export const threadOf = (value) => (typeof value === "string" && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : null);

const keyOf = (agentId, thread) => (thread ? `${agentId}${THREAD_SEP}${thread}` : agentId);

export function createTurnClasses({ ttlMs }) {
  const marks = new Map(); // агент или агент+поток → { cls, until }
  return {
    note(agentId, cls, thread, now = Date.now()) {
      for (const [key, mark] of marks) if (mark.until <= now) marks.delete(key);
      marks.set(keyOf(String(agentId), thread), { cls, until: now + ttlMs });
    },
    /** Класс хода запроса: отметка потока, нет её — отметка агента. */
    of(agentId, thread, now = Date.now()) {
      const mark = (thread && marks.get(keyOf(agentId, thread))) || marks.get(agentId);
      return mark && mark.until > now ? mark.cls : "other";
    },
    /** Забыть отметки агентов, которых больше нет. */
    keepOnly(has) {
      for (const key of [...marks.keys()]) if (!has(key.split(THREAD_SEP)[0])) marks.delete(key);
    },
  };
}
