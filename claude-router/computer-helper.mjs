// Управление компьютером: процесс-помощник, который живёт, только пока нужен. Один порядок для
// помощника Windows (computer-process.mjs → computer-win.ps1) и плашки Electron на macOS и Linux
// (computer-ui.mjs → computer-overlay.mjs): поднять при первом обращении, закрыть после
// HELPER_REST_MS без обращений, поднять снова при следующем.
//
// Почему обращение не теряется и не исполняется дважды:
// - закрывает только эта сторона, сам помощник от простоя не выходит: решение «закрыть» и
//   отметка «процесса больше нет» — один шаг без ожиданий, вклиниться между ними нечему;
// - перед закрытием — вопрос mayRest; пришло обращение, пока ждали ответа, — не закрывать;
// - обращение, пришедшее, когда прежний процесс уже выходит, ждёт в очереди и уходит новому. Новый
//   поднимается только после выхода прежнего: двух помощников разом нет, и уходящий не
//   вернёт обычный курсор поверх курсора агента и не держит сочетание Ctrl+Esc.

import { HELPER_REST_MS } from "./computer-defs.mjs";

/**
 * start() → ChildProcess; leave(child) — попросить выйти (не вышел за killAfterMs — убить);
 * lost(child, { error, planned, clean }) — процесса нет: planned — закрыли мы, clean — вышел сам с
 * кодом 0, error — не запустился (child — null: и процесса не вышло, обращения из очереди не ушли).
 * Вернул true — прежний не доделал уборку, поднять ещё один: даже после close(), и тогда он
 * сделает, что start ему послал, и сразу выйдет;
 * mayRest(child) → можно ли закрыть (true — да; другое, отказ или исключение — нет).
 */
export function helperProcess({ start, leave, lost, mayRest, restMs = HELPER_REST_MS, killAfterMs = 3000, timers = { set: setTimeout, clear: clearTimeout } }) {
  let child = null;
  let leaving = null; // выходит; новый — только после него
  let killTimer = null;
  let wanted = false; // поднять, как только выйдет прежний
  let queue = []; // обращения, которым процесса ещё нет
  let uses = 0;
  let restTimer = null;
  let inUse = () => false;
  let closed = false;

  const later = (fn, ms) => { const timer = timers.set(fn, ms); timer?.unref?.(); return timer; };
  const disarm = () => { if (restTimer) { timers.clear(restTimer); restTimer = null; } };
  const arm = () => { disarm(); restTimer = later(tryRest, restMs); };
  // Не узнать, занят ли компьютер, — считать занятым.
  const held = () => { try { return inUse() === true; } catch { return true; } };

  function launch() {
    wanted = false;
    const me = start();
    child = me;
    // error бывает и у живого процесса (не убился, сообщение не ушло): ушёл — только без номера.
    me.on("error", (error) => { if (me.pid === undefined) gone(me, { error }); });
    me.on("exit", (code) => gone(me, { clean: code === 0 }));
    const todo = queue;
    queue = [];
    for (const send of todo) send(me);
    arm();
  }

  /** Обращение без команды: поднять, а работающему начать отсчёт простоя заново. */
  function raise() {
    if (closed) throw new Error("помощник закрыт");
    uses++;
    if (child) arm();
    else if (leaving) wanted = true;
    else launch();
  }

  function gone(me, { error = null, clean = false } = {}) {
    const planned = me === leaving;
    if (!planned && me !== child) return;
    if (planned) {
      leaving = null;
      if (killTimer) { timers.clear(killTimer); killTimer = null; }
    } else {
      child = null;
      disarm();
    }
    const again = lost(me, { error, planned, clean }) === true;
    if (child || !(again || wanted)) return;
    // Не поднялся здесь — исключению некуда: о потере узнают ждавшие в очереди (child — null).
    try { launch(); } catch (failure) { queue = []; lost(null, { error: failure, planned: false, clean: false }); return; }
    if (closed) retire();
  }

  function retire() {
    const me = child;
    child = null;
    leaving = me;
    disarm();
    killTimer = later(() => { try { me.kill("SIGKILL"); } catch { /* уже вышел */ } }, killAfterMs);
    try { leave(me); } catch { /* канал уже закрыт: выйдет сам или его убьёт таймер */ }
  }

  async function tryRest() {
    restTimer = null;
    const me = child;
    const seen = uses;
    if (!me) return;
    let free = false;
    try { free = !held() && (await mayRest(me)) === true; } catch { /* не ответил — не закрывать */ }
    // Пока ждали ответа: процесса уже нет, или к нему обратились — отсчёт начат заново.
    if (me !== child || uses !== seen) return;
    if (free && !held()) retire(); else arm();
  }

  return {
    raise,
    /**
     * Обратиться к помощнику: send(child) — сразу, а если его нет — когда поднимется.
     * → cancel(): снять обращение, которое ещё не ушло.
     */
    use(send) {
      raise();
      if (child) send(child); else queue.push(send);
      return () => { queue = queue.filter((other) => other !== send); };
    },
    /** Работающий процесс или null (не поднят, выходит). */
    current: () => child,
    /** Поднят или поднимется, как только выйдет прежний. */
    up: () => Boolean(child) || wanted,
    /** Не закрывать, пока fn() — true (компьютер занят этим агентом). */
    keepWhile(fn) { inUse = fn; },
    closed: () => closed,
    /** Навсегда: дальше raise и use — ошибка. */
    close() { closed = true; queue = []; wanted = false; if (child) retire(); },
  };
}
