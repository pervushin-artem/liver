// Ответ облачного поставщика (DeepSeek) на один запрос Codex: допуск (ключ, согласие, предел
// дня), перевод тел (chat-completions.mjs), поток и учёт расхода. Запрос ведёт responses.mjs;
// answer(call) возвращает исход для журнала и счётчиков.
import { ChatTranslateError, chatToResponse, cloudError, cloudErrorOf, createChatStreamTranslator, estimateUsage, responsesToChat } from "./chat-completions.mjs";
import { failedEvent, pumpStream, readAnswer, readLimited, sendError, sendJson, sseEvent, startStream } from "./http-io.mjs";
import { transformEvent, transformResponse } from "./transform.mjs";

/**
 * Счёт одного хода. Поставщик шлёт usage только в последнем куске потока: оборванный,
 * отменённый, истёкший или сломанный ответ его не несёт, но деньги уже стоил — тогда
 * учитывается оценка (estimateUsage, помечена estimated). record(usage) — записать расход.
 */
export function openBill(record) {
  let requestBytes = null; // ушло поставщику; null — запроса не было
  let closed = false;
  return {
    outputChars: 0,
    sent(bytes) { requestBytes = bytes; },
    /** Записать расход хода: usage поставщика, нет его — оценка. */
    charge(usage = null) {
      closed = true;
      record(usage ?? estimateUsage({ requestBytes, outputChars: this.outputChars }));
    },
    /** Ход денег не стоил. */
    free() { closed = true; },
    /** Сбой самого шлюза: запрос ушёл, а расход не записан — записать оценку. */
    settle() { if (requestBytes !== null && !closed) this.charge(); },
  };
}

/** Зависимости — из объекта шлюза (index.mjs). */
export function createCloudAnswer({ opts, stats, noteError, log, upstream }) {
  const { model } = opts;

  function recordUsage(agentId, usage) {
    stats.inputTokens += usage.input_tokens ?? 0;
    stats.cachedTokens += usage.input_tokens_details?.cached_tokens ?? 0;
    stats.outputTokens += usage.output_tokens ?? 0;
    if (usage.estimated) stats.estimatedUsage++;
    // Цена — по модели, которой ходил этот шлюз (а не по настройке, которую могли сменить).
    try { opts.cloud?.onUsage?.(agentId, usage, { model }); } catch { /* учёт не важнее ответа */ }
  }

  function refuse(call, kind) {
    const e = cloudErrorOf(kind);
    stats.rejected++;
    noteError(`cloud_${e.kind}`, e.status);
    log({ event: "reject", status: e.status, reason: e.type, agent: call.agentId });
    sendError(call.res, e.status, e);
  }

  /** Отказ до сети: ключа нет, согласия нет, предел дня исчерпан (с учётом ходов в пути). */
  function admit(call) {
    let refusal;
    try { refusal = !upstream.key ? "no_key" : opts.cloud?.refuse?.(call.agentId, { model }) ?? null; } catch { refusal = "cap"; }
    if (refusal) refuse(call, refusal);
    return !refusal;
  }

  /**
   * Пока ход ждал очереди, другие могли израсходовать предел: проверка ещё раз — и бронь оценки
   * этого хода (вход и весь возможный вывод), пока не придёт настоящий расход. Отказ — null.
   */
  function reserve(call) {
    const estimate = estimateUsage({ requestBytes: call.payload.length, outputChars: 3 * (call.body.max_output_tokens ?? opts.maxOutputTokens) });
    let hold;
    try { hold = opts.cloud?.reserve?.(call.agentId, estimate, { model }) ?? null; } catch { hold = { refused: "cap" }; }
    if (hold?.refused) { refuse(call, hold.refused); return null; }
    return { release: hold?.release ?? null };
  }

  const sendCloudError = (res, kind) => { const e = cloudErrorOf(kind); sendError(res, e.status, e); };

  async function answerError(call, bill, up, status) {
    const text = await readLimited(up);
    let message = "";
    try { message = String(JSON.parse(text)?.error?.message ?? ""); } catch { /* не JSON — ответит код */ }
    const e = cloudError(status, message);
    noteError(`cloud_${e.kind}`, status);
    if (e.kind === "key" || e.kind === "balance") upstream.noteReady(false);
    bill.free();
    sendError(call.res, e.status, e);
    return "error";
  }

  async function answerStream(call, bill, up, counters) {
    const { res, ctx, deadline } = call;
    startStream(res);
    const translator = createChatStreamTranslator({ model });
    let lastSent = Date.now();
    const emit = (events) => {
      for (const event of events) {
        const out = transformEvent(event, ctx, counters);
        if (out === null && Date.now() - lastSent < opts.keepaliveMs) continue;
        lastSent = Date.now();
        res.write(out === null ? ": keepalive\n\n" : sseEvent(out));
      }
    };
    const { broken } = await pumpStream(up, deadline.touch, (chunk) => emit(translator.push(chunk)));
    bill.outputChars = translator.outputChars;
    const cut = deadline.cut;
    if (cut === "cancelled") { bill.charge(translator.usage); return cut; }
    // Ошибка посреди потока: response.failed уже ушёл с видом liver_cloud_*.
    if (translator.failedKind) {
      noteError(`cloud_${translator.failedKind}`, null);
      bill.charge(translator.usage);
      res.end();
      return "error";
    }
    const complete = up.complete && !cut && !broken;
    if (complete) emit(translator.end(true));
    else {
      noteError(cut ? "cloud_timeout" : "stream_broken", null);
      res.write(cut ? failedEvent("timeout", "liver_cloud_timeout: the cloud provider did not answer in time") : failedEvent("server_error", "cloud stream was interrupted"));
    }
    bill.charge(translator.usage);
    res.end();
    if (!complete) return cut ?? "error";
    return translator.finish === "length" ? "error" : "ok"; // обрезан пределом вывода — не ответ
  }

  async function answerJson(call, bill, up, counters) {
    const fail = (kind) => { noteError(kind, 502); bill.charge(); sendError(call.res, 502, cloudErrorOf("server")); return "error"; };
    let text;
    try { text = await readAnswer(up, call.deadline.touch); } catch {
      // Ответ без потока оборван (отмена, срок, сеть): ответ уже считался — оценка.
      return call.deadline.cut ? answerCut(call, bill) : fail("stream_broken");
    }
    if (text === null) return fail("upstream_too_large");
    let response;
    try { response = chatToResponse(JSON.parse(text), { model }); } catch { return fail("upstream_garbage"); }
    const { rawUsage, ...answer } = response;
    delete answer.finish;
    sendJson(call.res, transformResponse(answer, call.ctx, counters));
    bill.charge(rawUsage);
    return answer.status === "incomplete" ? "error" : "ok";
  }

  /** Ход отменён или истёк до ответа: запрос мог уже уйти и считаться — оценка. */
  function answerCut(call, bill) {
    const cut = call.deadline.cut;
    if (cut === "timeout") noteError("cloud_timeout", 504);
    bill.charge();
    if (cut === "timeout") sendCloudError(call.res, "timeout");
    return cut;
  }

  async function serve(call, bill, counters) {
    const { res, abort, deadline } = call;
    let chatBody;
    try { chatBody = responsesToChat(call.body, { model }); } catch (error) {
      sendError(res, 400, { type: "invalid_request_error", message: error instanceof ChatTranslateError ? error.message : "request cannot be translated" });
      return "error";
    }
    const payload = Buffer.from(JSON.stringify(chatBody), "utf8");
    const result = await upstream.callChat(payload, abort.signal);
    bill.sent(payload.length);
    if (deadline.cut) return answerCut(call, bill);
    if (result.error) {
      // Сеть недоступна (соединения не было) — расхода нет.
      upstream.noteReady(false);
      noteError("cloud_unreachable", 502);
      bill.free();
      sendCloudError(res, "unreachable");
      return "error";
    }
    const up = result.response;
    const status = up.statusCode ?? 502;
    if (status < 200 || status >= 300) return answerError(call, bill, up, status);
    upstream.noteReady(true);
    const stream = String(up.headers["content-type"] ?? "").includes("text/event-stream");
    return (stream ? answerStream : answerJson)(call, bill, up, counters);
  }

  return {
    admit,
    reserve,
    async answer(call) {
      const bill = openBill((usage) => recordUsage(call.agentId, usage));
      const counters = { plain: 0, json: 0 };
      try {
        const outcome = await serve(call, bill, counters);
        stats.plainFinals += counters.plain;
        stats.jsonFinals += counters.json;
        return outcome;
      } catch {
        // Сбой самого шлюза после ответа поставщика (перевод потока): деньги уже потрачены.
        bill.settle();
        const cut = call.deadline.cut;
        if (cut === "timeout") sendCloudError(call.res, "timeout");
        if (cut) return cut;
        noteError("gateway_error", 500);
        sendError(call.res, 500, { type: "gateway_error", message: "gateway failed" });
        return "error";
      }
    },
  };
}
