// Повторяющаяся неполадка — в журнал один раз на тему и вид сбоя, а не на каждом проходе
// (как Write-SupervisorProblem супервизора Windows). Текст ошибки не сравнивается: в нём
// бывают имена временных файлов. Тема снимается clear, когда снова работает: следующий сбой
// будет записан заново.

/** write(text) — запись в журнал. report возвращает true, если строка записана. */
export function createProblemLog(write) {
  const topics = new Map();
  return {
    report(topic, kind, text) {
      if (topics.get(topic) === kind) return false;
      topics.set(topic, kind);
      write(text);
      return true;
    },
    clear: (topic) => { topics.delete(topic); },
    has: (topic) => topics.has(topic),
    retain(keep) { for (const topic of [...topics.keys()]) if (!keep(topic)) topics.delete(topic); },
  };
}
