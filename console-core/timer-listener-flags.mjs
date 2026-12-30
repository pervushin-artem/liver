// Флаги Node слушателя таймеров (console-core/timer-listener.mjs) в команде хука сессии Claude.
//
// Один источник — timer-listener.json рядом; его же читает лаунчер Windows
// (panel/agent-timer-hooks.ps1). Слушатель ждёт всю жизнь сессии и почти ничего не исполняет,
// поэтому JIT-компиляция V8 ему не нужна: --lite-mode оставляет только интерпретатор и бережливую
// к памяти настройку кучи (WebAssembly с ним недоступен — слушателю он не нужен). --no-expose-wasm
// перед ним обязателен: без него V8 пишет в stderr «disabling flag --expose_wasm», а Claude Code
// при выходе хука с кодом 2 показывает модели stderr вместо задания (stdout) — задание терялось.
// Поэтому слушатель с этими флагами не должен писать в stderr ничего (tests/test-agent-session.mjs). Замер на CI трёх
// систем — tools/measure-overhead.mjs (шаг «Measure overhead» в checks.yml).
//
// Флаг попадает в строку оболочки без кавычек, поэтому годится только вида --имя или
// --имя=значение из латиницы, цифр, точки и дефиса; иное — отказ при загрузке.

import { fileURLToPath } from "node:url";

import { readJsonRequired } from "./fsutil.mjs";

const raw = readJsonRequired(fileURLToPath(new URL("./timer-listener.json", import.meta.url)));
const SAFE_FLAG = /^--[a-z0-9][a-z0-9-]*(=[a-z0-9.-]+)?$/i;

/** Проверка списка флагов: массив строк безопасного вида. */
export function checkNodeFlags(flags) {
  if (!Array.isArray(flags) || !flags.every((f) => typeof f === "string" && SAFE_FLAG.test(f))) {
    throw new Error(`timer-listener.json: nodeFlags — список флагов вида --имя[=значение]: ${JSON.stringify(flags)}`);
  }
  return Object.freeze([...flags]);
}

export const LISTENER_NODE_FLAGS = checkNodeFlags(raw.nodeFlags);
