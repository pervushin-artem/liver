// Ответ llama-server на один запрос Codex: ошибка модели — кодом, поток и JSON — с правкой
// transform.mjs. Запрос ведёт responses.mjs; answer(call) возвращает исход для журнала и счётчиков.
import { failedEvent, pumpStream, readAnswer, readLimited, sendError, sendJson, startStream } from "./http-io.mjs";
import { createSseRewriter, transformResponse } from "./transform.mjs";

const TIMEOUT = { type: "timeout", message: "model did not answer in time" };
const upstreamError = (message) => ({ type: "upstream_error", message });

/** Зависимости — из объекта шлюза (index.mjs). */
export function createLocalAnswer({ opts, stats, noteError, log, upstream }) {
  async function answerError(call, up, status) {
    const text = await readLimited(up);
    noteError("upstream_status", status);
    let error = null;
    try { error = JSON.parse(text)?.error; } catch { /* не JSON — ответит код */ }
    sendError(call.res, status, { type: String(error?.type ?? "upstream_error"), message: String(error?.message ?? `model server answered ${status}`).slice(0, 500) });
    return "error";
  }

  async function answerStream(call, up, counters) {
    const { res, ctx, deadline } = call;
    startStream(res);
    const rewriter = createSseRewriter(ctx, counters, { keepaliveMs: opts.keepaliveMs });
    const write = (out) => { if (out) { call.bytesOut += Buffer.byteLength(out); res.write(out); } };
    const { broken } = await pumpStream(up, deadline.touch, (chunk) => write(rewriter.push(chunk)));
    const cut = deadline.cut;
    if (cut === "cancelled") return cut;
    const complete = up.complete && !cut && !broken;
    if (complete) write(rewriter.end());
    else {
      noteError(cut ?? "stream_broken", null);
      res.write(cut ? failedEvent("timeout", TIMEOUT.message) : failedEvent("server_error", "model stream was interrupted"));
    }
    res.end();
    return complete ? "ok" : cut ?? "error";
  }

  async function answerJson(call, up, counters) {
    const refuse = (kind, message) => { noteError(kind, 502); sendError(call.res, 502, upstreamError(message)); return "error"; };
    const text = await readAnswer(up, call.deadline.touch);
    if (text === null) return refuse("upstream_too_large", "model server answer is too large");
    let json;
    try { json = JSON.parse(text); } catch { return refuse("upstream_garbage", "model server sent an unreadable answer"); }
    call.bytesOut = sendJson(call.res, transformResponse(json, call.ctx, counters));
    return "ok";
  }

  async function serve(call) {
    const { res, abort, deadline } = call;
    const result = await upstream.callModel(call.payload, call.body.stream ? "text/event-stream" : call.accept, abort.signal);
    if (result.aborted || (result.error && abort.signal.aborted)) {
      if (deadline.cut === "timeout") { noteError("timeout", 504); sendError(res, 504, TIMEOUT); }
      return deadline.cut;
    }
    if (result.warmupExhausted) {
      noteError(`warmup_${result.warmupExhausted}`, 503);
      sendError(res, 503, { type: "model_unavailable", message: "model is starting, try again later" }, { "retry-after": "5" });
      return "warming";
    }
    if (result.error) {
      noteError("upstream_unreachable", 502);
      log({ event: "upstream_error", agent: call.agentId, code: result.error.code ?? null });
      sendError(res, 502, upstreamError("model server connection failed"));
      return "error";
    }
    const up = result.response;
    const status = up.statusCode ?? 502;
    if (status < 200 || status >= 300) return answerError(call, up, status);
    const counters = { plain: 0, json: 0 };
    const stream = String(up.headers["content-type"] ?? "").includes("text/event-stream");
    const outcome = await (stream ? answerStream : answerJson)(call, up, counters);
    if (outcome !== "cancelled") { stats.plainFinals += counters.plain; stats.jsonFinals += counters.json; }
    return outcome;
  }

  return {
    // Своя модель денег не стоит: ни согласия, ни предела расходов.
    admit: () => true,
    reserve: () => ({ release: null }),
    async answer(call) {
      try { return await serve(call); } catch {
        const cut = call.deadline.cut;
        if (cut === "timeout") { noteError("timeout", 504); sendError(call.res, 504, TIMEOUT); }
        if (cut) return cut;
        noteError("gateway_error", 500);
        sendError(call.res, 500, { type: "gateway_error", message: "gateway failed" });
        return "error";
      }
    },
  };
}
