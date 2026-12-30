// Флаги Node слушателя таймеров (console-core/timer-listener.mjs) в команде хука сессии Claude.
//
// Один источник — timer-listener.json рядом; его же читает лаунчер Windows
// (panel/agent-timer-hooks.ps1). Слушатель ждёт всю жизнь сессии и почти ничего не исполняет,
// поэтому оптимизирующий компилятор V8 ему не нужен: --lite-mode снимает его и экономит память
// процесса. Замер на CI трёх систем — tools/measure-overhead.mjs, числа — docs/ТАЙМЕРЫ.md.
//
// Флаг попадает в строку оболочки без кавычек, поэтому годится только вида --имя или
// --имя=значение из латиницы, цифр, точки и дефиса; иное — отказ при загрузке.

import { readFileSync } from "node:fs";

const raw = JSON.parse(readFileSync(new URL("./timer-listener.json", import.meta.url), "utf8").replace(/^\uFEFF/, ""));
const SAFE_FLAG = /^--[a-z0-9][a-z0-9-]*(=[a-z0-9.-]+)?$/i;

/** Проверка списка флагов: массив строк безопасного вида. */
export function checkNodeFlags(flags) {
  if (!Array.isArray(flags) || !flags.every((f) => typeof f === "string" && SAFE_FLAG.test(f))) {
    throw new Error(`timer-listener.json: nodeFlags — список флагов вида --имя[=значение]: ${JSON.stringify(flags)}`);
  }
  return Object.freeze([...flags]);
}

export const LISTENER_NODE_FLAGS = checkNodeFlags(raw.nodeFlags);
