// Новая версия подтверждает, что работает (console-core/update-trial.mjs): сервер панели отвечает, а служба
// агентов ведёт обход — и так подряд, пока не станет ясно, что ни тот, ни другая не падают сразу после запуска.
// Не подтвердила за срок — сторож обновления вернёт прежнюю версию. Испытания нет — здесь ничего не происходит.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readFleetStatus } from "../console-core/index.mjs";
import { consoleHome } from "../console-core/paths.mjs";
import { newNonce } from "../console-core/signature.mjs";
import { acceptTrial, readTrial } from "../console-core/update-trial.mjs";

const PROGRAM = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHECK_MS = 5_000;
/** Столько хороших проверок подряд — тридцать секунд работы без сбоя. */
const STEADY = 6;
/** Снимков службы, которые должны смениться за это время: один ещё не обход. */
const PASSES = 2;
/** Прежняя служба так и не вышла по команде: её застревание — не вина новой версии. */
const OLD_SERVICE_MS = 2 * 60_000;

const answers = async (port) => {
  try { return (await fetch(`http://127.0.0.1:${port}/api/health?nonce=${newNonce()}`, { signal: AbortSignal.timeout(CHECK_MS) })).ok; } catch { return false; }
};

/**
 * Счёт проверок: step({ server, service }) → пора ли подтверждать. service — { pid, writtenAt } работающей службы
 * или null; old — номер службы прежней версии. Любой сбой и другая служба начинают счёт заново.
 */
export function createSteadyCount({ old = null, now = () => Date.now() } = {}) {
  const started = now();
  let good = 0;
  let passes = 0;
  let last = null;
  return ({ server, service }) => {
    const fits = server && service && (service.pid !== old || now() - started >= OLD_SERVICE_MS);
    if (!fits || (last && last.pid !== service.pid)) { good = 0; passes = 0; }
    else if (last && last.writtenAt !== service.writtenAt) passes += 1;
    last = fits ? service : null;
    if (fits) good += 1;
    return good >= STEADY && passes >= PASSES;
  };
}

/** Подтвердить версию, как только видно, что она работает. Зовёт запустившийся сервер панели; цикл его не держит. */
export function confirmVersion({ port, env = process.env, root = PROGRAM, checkMs = CHECK_MS }) {
  let steady = null;
  /** Есть ли что подтверждать; запись не прочиталась — узнаем на следующей проверке. */
  const begin = () => {
    try {
      const trial = readTrial(root);
      if (trial) steady = createSteadyCount({ old: trial.service ?? null });
      return Boolean(trial);
    } catch (error) { console.error(`update trial: ${error.message}`); return true; }
  };
  if (!begin()) return;
  const check = async () => {
    if (!steady) { if (begin()) setTimeout(check, checkMs).unref(); return; }
    const status = readFleetStatus(env);
    const service = status.running ? { pid: status.supervisor.pid, writtenAt: status.writtenAt } : null;
    if (steady({ server: await answers(port), service })) {
      try { return acceptTrial(root, consoleHome(env)); } catch (error) { console.error(`update trial: ${error.message}`); } // не удалилось — попробуем снова
    }
    setTimeout(check, checkMs).unref();
  };
  setTimeout(check, checkMs).unref();
}
