// Путь одного запроса Codex через шлюз: тело → перевод → допуск → очередь → сроки → ответ
// модели (answer-local.mjs или answer-cloud.mjs) → исход в счётчики и журнал.
import { readBody, sendError } from "./http-io.mjs";
import { QueueError } from "./queue.mjs";
import { GatewayRequestError, prepareRequest } from "./transform.mjs";
import { threadOf } from "./turn-class.mjs";

/**
 * Сроки запроса: тишина дольше idleMs или всё дольше totalMs — обрыв (onTimeout, потом abort).
 * touch() — пришёл кусок ответа; cut — чем оборван запрос: "timeout", "cancelled" (Codex ушёл)
 * или null.
 */
export function createDeadline({ abort, idleMs, totalMs, onTimeout }) {
  let timedOut = false;
  const fire = () => { timedOut = true; onTimeout(); abort.abort(); };
  const total = setTimeout(fire, totalMs);
  let idle = setTimeout(fire, idleMs);
  return {
    touch() { clearTimeout(idle); idle = setTimeout(fire, idleMs); },
    get cut() { return timedOut ? "timeout" : abort.signal.aborted ? "cancelled" : null; },
    clear() { clearTimeout(total); clearTimeout(idle); },
  };
}

/** Зависимости — из объекта шлюза (index.mjs). → handle(req, res, { id, probe }) */
export function createResponses({ opts, stats, log, noteError, reject, queue, classes, inflight, backend }) {
  /** Место в очереди: → { release } или { outcome }, если его не дождались. */
  async function waitTurn(call, cls) {
    try { return { release: await queue.acquire({ cls, signal: call.abort.signal }) }; } catch (error) {
      if (error instanceof QueueError && error.kind === "aborted") return { outcome: "cancelled" };
      noteError(error.kind === "timeout" ? "queue_timeout" : "queue_full", 503);
      stats.rejected++;
      sendError(call.res, 503, { type: "model_busy", message: error.message }, { "retry-after": "10" });
      return { outcome: "busy" };
    }
  }

  async function answerInTime(call) {
    call.deadline = createDeadline({
      abort: call.abort, idleMs: opts.idleTimeoutMs, totalMs: opts.totalTimeoutMs, onTimeout: () => { stats.timeouts++; },
    });
    try { return await backend.answer(call); } finally { call.deadline.clear(); }
  }

  return async function handle(req, res, { id: agentId, probe }) {
    stats.requests++;
    const t0 = Date.now();
    let raw;
    try { raw = await readBody(req, opts.maxBodyBytes); } catch {
      return reject(req, res, 413, "request_too_large", "request body is too large");
    }
    let prepared;
    try { prepared = prepareRequest(JSON.parse(raw.toString("utf8")), opts); } catch (error) {
      return reject(req, res, 400, "invalid_request_error", error instanceof GatewayRequestError ? error.message : "request body is not valid JSON");
    }
    const { body, ctx } = prepared;
    const abort = new AbortController();
    const call = { res, agentId, body, ctx, abort, accept: req.headers.accept, payload: null, deadline: null, bytesOut: 0 };
    if (!backend.admit(call)) return;
    if (ctx.wrap) stats.schemaStripped++;
    stats.droppedTools += ctx.droppedTools;
    stats.images += ctx.images;
    call.payload = Buffer.from(JSON.stringify(body), "utf8");

    inflight.add(abort);
    res.on("close", () => { if (!res.writableFinished) abort.abort(); });
    const cls = probe ? "other" : classes.of(agentId, threadOf(req.headers["thread-id"]));
    let place = null;
    let hold = null;
    let outcome = "error";
    let queueMs = 0;
    try {
      place = await waitTurn(call, cls);
      if (place.outcome) { outcome = place.outcome; return; }
      queueMs = Date.now() - t0;
      hold = backend.reserve(call);
      if (!hold) { outcome = "busy"; return; }
      outcome = await answerInTime(call);
    } finally {
      try { hold?.release?.(); } catch { /* бронь снимет и следующий ход */ }
      place?.release?.();
      inflight.delete(abort);
      if (outcome === "ok") stats.completed++; else if (outcome !== "busy") stats.failed++;
      log({ event: "request", agent: agentId, cls, outcome, status: res.statusCode, ms: Date.now() - t0, queueMs, bytesIn: raw.length, bytesOut: call.bytesOut });
    }
  };
}
