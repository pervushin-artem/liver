// Журнал моста в файл: console.error/console.warn дополнительно дописываются в
// launch.log агента с меткой времени. Консоль вкладки остаётся как была — в ней
// оператор смотрит ход работы, а в файле остаётся причина, когда вкладка уже
// закрылась. Запись синхронная: последнее сообщение перед падением процесса
// (ошибка на старте) иначе не успело бы попасть в файл.

import { appendFileSync } from "node:fs";
import { format } from "node:util";

export function attachLogFile(file, target = console) {
  for (const level of ["error", "warn"]) {
    const original = target[level].bind(target);
    target[level] = (...args) => {
      original(...args);
      try {
        appendFileSync(file, `[${new Date().toISOString()}] ${level}: ${format(...args)}\n`, "utf8");
      } catch {
        // Журнал — вспомогательный: недоступный файл не должен ронять мост.
      }
    };
  }
}

/**
 * Журнал с уровнем: log(m) — ход работы («сессия поднята», «засыпает»), log.warn(m) —
 * необычное, но не сбой, log.error(m) — сбой. В файл — «[время] info: …», «warn: …»,
 * «error: …»: обычное событие не выглядит ошибкой (роутер писал всё как error).
 * В stderr строка уходит как раньше — её видит launch.log агента.
 */
export function createLevelLog(file, prefix, { stream = process.stderr } = {}) {
  const write = (level) => (message) => {
    const line = `${prefix} ${message}`;
    try { stream.write(`${line}\n`); } catch { /* закрытый stderr не роняет работу */ }
    try { appendFileSync(file, `[${new Date().toISOString()}] ${level}: ${line}\n`, "utf8"); } catch { /* журнал вспомогательный */ }
  };
  const log = write("info");
  log.warn = write("warn");
  log.error = write("error");
  return log;
}
