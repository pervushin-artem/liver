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
