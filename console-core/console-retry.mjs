// Повтор доставки в консоль после неудачи — захвата событий, ввода, отметки «доставлено»:
// пауза 10 с, 20 с, 40 с… до 10 мин. Консоль, которая ввод не принимает совсем, не стоит
// попытки на каждом проходе. Числа — одна правда для обеих служб: console-retry.json рядом
// с этим модулем читает и супервизор Windows (panel/console-input.ps1, Set-ConsoleInputRetry);
// равенство держит tests/test-console-retry.mjs.

import { readFileSync } from "node:fs";

import { stripBom } from "./fsutil.mjs";

const table = JSON.parse(stripBom(readFileSync(new URL("./console-retry.json", import.meta.url), "utf8")));
export const CONSOLE_RETRY_FIRST_MS = table.firstSeconds * 1000;
export const CONSOLE_RETRY_MAX_MS = table.maxSeconds * 1000;

/** Пауза после failures-й неудачи подряд (с 1). Степень ограничена, как у Windows. */
export function consoleRetryDelayMs(failures) {
  const step = Math.min(10, Math.max(0, failures - 1));
  return Math.min(CONSOLE_RETRY_MAX_MS, CONSOLE_RETRY_FIRST_MS * 2 ** step);
}

/**
 * Повторы по ключу: ready — пора ли пробовать; fail — неудача (следующая попытка позже,
 * возвращает число неудач подряд); ok — удалось, счёт снят; retain — оставить только ключи,
 * которые ещё нужны (остальные — забыть: память не растёт).
 */
export function createRetryGate() {
  const entries = new Map();
  return {
    ready: (key, now) => (entries.get(key)?.retryAt ?? -Infinity) <= now,
    fail(key, now) {
      const entry = entries.get(key) ?? { failures: 0, retryAt: -Infinity };
      entry.failures++;
      entry.retryAt = now + consoleRetryDelayMs(entry.failures);
      entries.set(key, entry);
      return entry.failures;
    },
    ok: (key) => { entries.delete(key); },
    retain(keep) { for (const key of [...entries.keys()]) if (!keep(key)) entries.delete(key); },
    get size() { return entries.size; },
  };
}
