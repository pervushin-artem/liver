// Сторож сервера панели: его держат программа Liver (desktop/main.mjs, shell/answers.mjs), а на сервере без
// экрана — служба systemd (web-panel/serve.mjs). Окно показывает страницу, за которой стоит отдельный процесс сервера. Пропал сервер (перезапуск не удался, процесс
// убит, сбой) — страница остаётся на экране без сервера, и кнопки молча не работают (например,
// после «Включить новую версию»). Сторож раз в несколько секунд спрашивает
// /api/health; не ответил несколько раз подряд — программа поднимает сервер так же, как при
// запуске (open.mjs через panel-link.mjs), и входит заново.
// Не поднимает: пока идёт вход, когда адреса панели ещё нет и когда сервер остановлен нарочно
// («Остановить» — в окне или во вкладке браузера, переезд данных): об этом говорит метка
// console-core/panel-stop-mark.mjs, её ставят сервер и скрипты переезда.
// После попытки — пауза: сломанный запуск не перезагружает окно каждые несколько секунд.
// Пока окно не на экране (в трее, свёрнуто), сторож спрашивает реже (probeDelay): сервер
// по-прежнему поднимается, если пропал, но без запроса каждые 5 с; окно вернулось — сразу.
// Без Electron: проверяется обычными тестами (tests/test-desktop.mjs).

import { randomBytes } from "node:crypto";

/** Сколько раз подряд сервер может не ответить, прежде чем его поднимут. */
export const SERVER_MISSES = 3;
/** Как часто спрашивать сервер, пока окно на экране. */
export const SERVER_PROBE_MS = 5000;
/** Как часто — пока окна не видно: агентам сервер панели не нужен, нужен он окну, когда его откроют. */
export const SERVER_PROBE_HIDDEN_MS = 60_000;

/** Срок до следующей проверки: shown — окно на экране (видно и не свёрнуто). */
export function probeDelay(shown) {
  return shown ? SERVER_PROBE_MS : SERVER_PROBE_HIDDEN_MS;
}
/** Пауза после попытки поднять сервер. */
export const SERVER_REVIVE_COOLDOWN_MS = 60_000;

/** Отвечает ли сервер панели: любой ответ /api/health — да, ошибка соединения или срок — нет. */
export async function serverAnswers(origin, { fetchImpl = fetch, timeoutMs = 3000 } = {}) {
  try {
    const response = await fetchImpl(`${origin}/api/health?nonce=${randomBytes(18).toString("base64url")}`, { signal: AbortSignal.timeout(timeoutMs) });
    return response.status > 0;
  } catch { return false; }
}

/**
 * Сторож: tick() — одна проверка. origin() — адрес панели или null; idle() — false, пока идёт
 * вход; stopped() — сервер остановлен нарочно; revive() — поднять сервер и войти заново.
 */
export function createServerWatch({ origin, probe = serverAnswers, idle = () => true, stopped = () => false, revive, now = () => Date.now(),
  misses = SERVER_MISSES, cooldownMs = SERVER_REVIVE_COOLDOWN_MS, note = () => {} }) {
  let failed = 0;
  let lastRevive = -Infinity;
  return {
    async tick() {
      const base = origin();
      if (!base || !idle() || stopped()) { failed = 0; return "skip"; }
      if (await probe(base)) { failed = 0; return "ok"; }
      failed += 1;
      if (failed < misses || now() - lastRevive < cooldownMs) return "miss";
      failed = 0;
      lastRevive = now();
      note({ event: "server-gone" });
      await revive();
      return "revived";
    },
  };
}
