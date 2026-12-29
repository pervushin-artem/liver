// Ошибки обработчиков веб-панели: отказ с кодом ответа (HttpError) и разбор прочих ошибок —
// отказ на ввод, сбой системы или ошибка кода (handlerFailure).

// Ошибки самого кода: человеку — общими словами, в журнал — стек.
const CODE_ERRORS = [TypeError, ReferenceError, RangeError, SyntaxError, EvalError, URIError, AggregateError];

/**
 * Чем была ошибка обработчика: "refusal" — отказ нашего кода на ввод (Error или его наследник
 * с причиной словами: TextError, CronError, TelegramError…) — 400; "system" — сбой системы
 * (у ошибки есть syscall, errno или код E…, обрыв по сроку) — 500 с причиной; "bug" — всё прочее:
 * ошибка кода, внутренняя ошибка Node (code ERR_…, в том числе нарушенный assert), брошено
 * не Error или Error без текста — 500 общими словами. Неизвестное — сбой, а не «плохой ввод».
 */
export function handlerFailure(error) {
  if (!(error instanceof Error) || !String(error.message ?? "").trim()) return "bug";
  // Код системы (ECONNRESET, ECONNREFUSED у AggregateError соединения…) — сбой системы, даже без syscall.
  if (typeof error.syscall === "string" || typeof error.errno === "number" || /^E[A-Z0-9]+$/.test(String(error.code ?? "")) || ["AbortError", "TimeoutError"].includes(error.name)) return "system";
  if (CODE_ERRORS.some((type) => error instanceof type) || /^ERR_/.test(String(error.code ?? ""))) return "bug";
  return "refusal";
}

export class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}
