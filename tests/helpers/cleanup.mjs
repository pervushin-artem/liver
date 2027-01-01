// Уборка за тестом Node: папки и процессы (docs/РАЗРАБОТКА.md, «Уборка за тестом»).
//
// 1. removeTestDir — убрать папку целиком. На Windows только что вышедший процесс (Electron и
//    его помощники, сессия агента, PowerShell, антивирус) ещё миг держит свои файлы: удаление
//    отвечает EBUSY, EPERM, EACCES или ENOTEMPTY (файл внутри помечен к удалению, но открыт).
//    Это занятость, а не сбой: повтор с нарастающей паузой до срока. На Linux и macOS отказ в правах —
//    настоящая ошибка, и она видна сразу, а ENOTEMPTY повторяется и там: помощники движка страниц живут
//    дольше окна и дописывают файл в уже вычищенную папку. Не убралась и за срок —
//    ошибка с кодом и путём: живой потомок теста, которого тест не дождался, должен быть виден.
// 2. exited, killAndWait, stopAndWait, pidGone — дождаться настоящего выхода процесса, а не считать его
//    ушедшим сразу после kill(): на медленной машине CI убитый процесс жив ещё сотни миллисекунд.
//    Верхний предел щедрый: ждут события, а не время.
// 3. cleanAll — несколько шагов уборки подряд: сбой одного не отменяет остальные.

import { rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { isTransientFsRefusal } from "../../console-core/platform/files.mjs";

/** Предел одного шага уборки: убрать папку, дождаться выхода процесса. От него — и срок сторожа песочницы (sandbox.mjs). */
export const CLEANUP_LIMIT_MS = 30_000;

const BLOCK = new Int32Array(new SharedArrayBuffer(4));

// Проба «жив ли» — своя, а не pidAlive из console-core/platform/processes.mjs: тот модуль при
// загрузке правит PATH процесса (exec-search.mjs), а помощник уборки грузит каждый тест.
// Мёртв — только ESRCH, как у pidAlive.
function probe(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code !== "ESRCH"; }
}

/**
 * Занятость, которую стоит переждать: временный отказ Windows (EPERM, EBUSY, EACCES —
 * console-core/platform/files.mjs) и ENOTEMPTY везде — в папке ещё файл, помеченный к удалению, или в неё
 * дописал процесс, который как раз выходит.
 */
export function isBusyRemove(error, platform = process.platform) {
  return isTransientFsRefusal(error, platform) || error?.code === "ENOTEMPTY";
}

/**
 * Убрать папку (или файл) целиком; нет — не ошибка. Синхронно: годится и в finally, и в after().
 * Ждёт, блокируя поток, поэтому то, что держит файл в самом процессе теста (поток записи,
 * сервер), закрывается до уборки.
 */
export function removeTestDir(path, { timeoutMs = CLEANUP_LIMIT_MS, platform = process.platform, remove = rmSync } = {}) {
  if (!path) return;
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    try { remove(path, { recursive: true, force: true }); return; } catch (error) {
      if (!isBusyRemove(error, platform)) throw error;
      if (Date.now() >= deadline) {
        error.message = `${error.message} — папку теста держат и после ${Math.round(timeoutMs / 1000)} с повторов: процесс теста не завершён?`;
        throw error;
      }
      Atomics.wait(BLOCK, 0, 0, Math.min(50 * 2 ** attempt, 1000));
    }
  }
}

/**
 * Дождаться выхода дочернего процесса (ChildProcess): { code, signal }. Уже вышел — сразу.
 * Не вышел за timeoutMs — ошибка с именем what.
 */
export function exited(child, { timeoutMs = CLEANUP_LIMIT_MS, what = "процесс" } = {}) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.off("exit", done); reject(new Error(`${what} (pid ${child.pid}) не вышел за ${Math.round(timeoutMs / 1000)} с`)); }, timeoutMs);
    function done(code, signal) { clearTimeout(timer); resolve({ code, signal }); }
    child.once("exit", done);
  });
}

/** Снять дочерний процесс и дождаться его выхода. */
export function killAndWait(child, { signal = "SIGTERM", ...options } = {}) {
  const gone = exited(child, options);
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill(signal); } catch { /* уже вышел — exited ответит */ }
  }
  return gone;
}

/**
 * Остановить так, как останавливает сама программа: ask() просит её выйти, и выхода ждут. Не вышла
 * за срок — снимается, а ошибка идёт дальше: остановка, которая не сработала, — провал, а не мелочь
 * уборки. what — строка или функция (вывод процесса к концу ожидания).
 */
export async function stopAndWait(child, ask, { timeoutMs = CLEANUP_LIMIT_MS, what = "процесс" } = {}) {
  if (child.exitCode !== null || child.signalCode !== null) return exited(child);
  ask();
  try { return await exited(child, { timeoutMs }); } catch (error) {
    await killAndWait(child, { signal: "SIGKILL" });
    throw new Error(`${typeof what === "function" ? what() : what}: ${error.message}`, { cause: error });
  }
}

/**
 * Дождаться, пока процесса с номером pid не станет (не наш потомок: внук, чужой запуск).
 * true — ушёл, false — жив и через timeoutMs.
 */
export async function pidGone(pid, { timeoutMs = CLEANUP_LIMIT_MS, stepMs = 50, alive = probe } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
  return true;
}

/**
 * Шаги уборки по порядку, каждый — даже если прежний бросил: неостановленный мост не оставляет за
 * собой ещё и сервер с папкой. Сбой не теряется: один — как есть, несколько — AggregateError.
 */
export async function cleanAll(steps) {
  const errors = [];
  for (const step of steps) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map((error) => error.message).join("\n"));
}
