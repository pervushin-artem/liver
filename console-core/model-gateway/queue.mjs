// Очередь шлюза моделей: сколько запросов идёт в модель одновременно и кто следующий.
// Простая, как в первом выпуске (docs/АРХИТЕКТУРА.md, «Шлюз моделей»): запросы из личной
// переписки владельца — первыми, остальные — по порядку прихода. Аренды слота на ход и
// справедливости между агентами здесь нет (позже).

export const TURN_CLASSES = Object.freeze(["dm", "other"]);

export class QueueError extends Error {
  constructor(kind, message) { super(message); this.name = "QueueError"; this.kind = kind; }
}

/**
 * @param {{ concurrency?: number, maxWaiting?: number, waitTimeoutMs?: number }} options
 */
export function createQueue({ concurrency = 1, maxWaiting = 16, waitTimeoutMs = 120_000 } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new TypeError("concurrency must be a positive integer");
  const waiting = [];
  let running = 0;

  function next() {
    while (running < concurrency && waiting.length) {
      const dm = waiting.findIndex((entry) => entry.cls === "dm");
      const [entry] = waiting.splice(dm >= 0 ? dm : 0, 1);
      entry.start();
    }
  }

  /** Ждёт свободного места. Возвращает release() — вызвать ровно раз, когда запрос ушёл. */
  function acquire({ cls = "other", signal = null } = {}) {
    if (!TURN_CLASSES.includes(cls)) cls = "other";
    if (signal?.aborted) return Promise.reject(new QueueError("aborted", "request cancelled"));
    return new Promise((resolve, reject) => {
      let done = false;
      const release = () => { if (done) return; done = true; running--; next(); };
      const entry = {
        cls,
        start() {
          cleanup();
          running++;
          resolve(release);
        },
      };
      const timer = setTimeout(() => leave(new QueueError("timeout", "model is busy: queue wait timed out")), waitTimeoutMs);
      const onAbort = () => leave(new QueueError("aborted", "request cancelled"));
      signal?.addEventListener("abort", onAbort, { once: true });
      function cleanup() { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
      function leave(error) {
        const at = waiting.indexOf(entry);
        if (at < 0) return;
        waiting.splice(at, 1);
        cleanup();
        reject(error);
      }
      if (running < concurrency && !waiting.length) { entry.start(); return; }
      if (waiting.length >= maxWaiting) { cleanup(); reject(new QueueError("full", "model is busy: queue is full")); return; }
      waiting.push(entry);
    });
  }

  return {
    acquire,
    get running() { return running; },
    get waiting() { return waiting.length; },
    get waitingDm() { return waiting.filter((e) => e.cls === "dm").length; },
    concurrency,
  };
}
