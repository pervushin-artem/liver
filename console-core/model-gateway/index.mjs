// Шлюз моделей: HTTP на 127.0.0.1 между агентами (Codex app-server с провайдером через
// `-c model_providers…`, wire_api = "responses") и llama-server. Что он делает и почему —
// docs/АРХИТЕКТУРА.md, «Шлюз моделей»; перевод тел — transform.mjs, очередь — queue.mjs.
//
// Защита (llama-server отражает любой Origin в CORS и достижим из песочницы Codex):
// - только 127.0.0.1, Host — ровно 127.0.0.1:<порт> или localhost:<порт> (DNS rebinding);
//   запрос с Origin или Sec-Fetch-* — это браузер, отказ (CSRF); CORS-заголовков нет;
// - у каждого агента свой ключ (Authorization: Bearer), сверка за постоянное время по всем
//   ключам; у шлюза к llama-server — отдельный ключ, агентам неизвестный. Ключи приходят
//   только параметрами (их держит демон в памяти): в файле их прочитал бы любой агент;
// - наружу только POST /v1/responses; /props, /slots, /metrics и прочее llama-server
//   через шлюз недоступны; размер тела ограничен;
// - журнал (log) получает только служебные поля: агент, код, время, размеры. Текстов
//   сообщений, инструментов и ключей в журнале и в status() нет.
//
// Облачный поставщик (upstreamKind "chat", DeepSeek): тот же вход для Codex, но наружу —
// chat/completions по https с ключом поставщика (его держит только демон), перевод в обе
// стороны — chat-completions.mjs. Повторов нет совсем (каждый запрос стоит денег), ошибки
// поставщика — своими видами liver_cloud_<вид>, токены ответа — в onUsage (цена и предел
// расходов агента в день — у демона).
//
// Повторы: Codex с request_max_retries=0 сам не повторяет. Шлюз повторяет только пока
// модель просыпается (соединиться не удалось — порт ещё закрыт — или llama-server отвечает 503
// «Loading model»: запрос в модель не попал, повтор безопасен), не дольше warmupMaxMs. Соединение
// у каждого запроса своё: оставленное от прежнего запроса умерло бы вместе с llama-server, и
// первый запрос после его перезапуска упал бы вместо ожидания.

import http from "node:http";
import https from "node:https";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { GatewayRequestError, createSseRewriter, prepareRequest, transformEvent, transformResponse } from "./transform.mjs";
import { ChatTranslateError, chatToResponse, cloudError, cloudErrorOf, createChatStreamTranslator, estimateUsage, responsesToChat } from "./chat-completions.mjs";
import { QueueError, TURN_CLASSES, createQueue } from "./queue.mjs";

export const RESPONSES_PATH = "/v1/responses";
export const CHAT_PATH = "/chat/completions";
export const BALANCE_PATH = "/user/balance";
export const UPSTREAM_KINDS = Object.freeze(["responses", "chat"]);
export const TURN_CLASS_PATH = "/liver/v1/turn-class";
const THREAD_SEP = "\u0000";
/** Номер потока Codex (заголовок thread-id, поле thread класса хода) или null. */
const threadOf = (value) => (typeof value === "string" && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : null);
export const MIN_KEY_LENGTH = 32;

export const GATEWAY_DEFAULTS = Object.freeze({
  port: 0,
  concurrency: 1,
  maxWaiting: 16,
  queueTimeoutMs: 120_000,
  maxBodyBytes: 4 * 1024 * 1024,
  maxOutputTokens: 1024,
  idleTimeoutMs: 300_000,
  totalTimeoutMs: 900_000,
  warmupRetryMs: 1_000,
  warmupMaxMs: 120_000,
  vision: false,
  keepaliveMs: 10_000,
  turnClassTtlMs: 600_000,
});
const MAX_UPSTREAM_JSON = 16 * 1024 * 1024;
const MAX_ERROR_BODY = 64 * 1024;

/** Новый ключ агента или шлюза: 32 случайных байта. */
export const newGatewayKey = () => randomBytes(32).toString("base64url");

const digest = (value) => createHash("sha256").update(String(value)).digest();

/** Отпечаток ключа агента для хранения: sha256 в hex. */
export const gatewayKeyDigest = (key) => { checkKey(key, "key"); return digest(key).toString("hex"); };

function keyDigest(value, what) {
  if (value && typeof value === "object") {
    const hex = String(value.sha256 ?? "");
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError(`${what}: sha256 must be 64 hex digits`);
    return Buffer.from(hex, "hex");
  }
  checkKey(value, what);
  return digest(value);
}

function checkKey(key, what) {
  if (typeof key !== "string" || key.length < MIN_KEY_LENGTH || !/^[\x21-\x7e]+$/.test(key)) {
    throw new TypeError(`${what}: key must be at least ${MIN_KEY_LENGTH} printable characters`);
  }
}

function loopbackUpstream(upstream, kind = "responses") {
  const url = new URL(upstream);
  const loopback = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  // Облачный поставщик — только https (или loopback: поддельный сервер проверок).
  if (kind === "chat" ? !(loopback || url.protocol === "https:") : !loopback) {
    throw new TypeError(kind === "chat" ? "cloud upstream must be https" : "upstream must be http on the loopback interface");
  }
  return url;
}

/**
 * @param {object} options
 * @param {string} options.upstream      адрес llama-server, только loopback (http://127.0.0.1:<порт>)
 * @param {string} options.upstreamKey   ключ шлюза к llama-server (--api-key сервера)
 * @param {Record<string,string|{sha256:string}>|Map<string,string|{sha256:string}>} options.agents  id агента → его ключ или отпечаток ключа
 * @param {string} [options.model]       id модели: подставляется в запрос и в ответ (вместо пути к файлу)
 * @param {(event: object) => void} [options.log]  служебные события без содержимого
 */
export function createModelGateway(options) {
  const opts = { ...GATEWAY_DEFAULTS, upstreamKind: "responses", ...options };
  if (!UPSTREAM_KINDS.includes(opts.upstreamKind)) throw new TypeError("unknown upstreamKind");
  const chat = opts.upstreamKind === "chat";
  let upstream = loopbackUpstream(opts.upstream, opts.upstreamKind);
  // У облачного поставщика ключа может ещё не быть (владелец его не сохранил): тогда шлюз
  // отвечает «ключ не сохранён», а не падает.
  let upstreamKey = opts.upstreamKey ?? null;
  if (!chat || upstreamKey !== null) checkKey(upstreamKey, "upstreamKey");
  let upstreamDigest = digest(upstreamKey ?? randomBytes(32).toString("hex"));
  const queue = createQueue({ concurrency: opts.concurrency, maxWaiting: opts.maxWaiting, waitTimeoutMs: opts.queueTimeoutMs });
  const log = (event) => { try { opts.log?.({ at: Date.now(), ...event }); } catch {} };

  let agents = [];
  // Класс хода: ключ — агент (общий режим) или агент и поток (THREAD_SEP; «сессия на чат»: ходы
  // чатов агента идут разом, у каждого свой класс). Поток запроса — заголовок thread-id Codex.
  const turnClass = new Map();
  const classKey = (agentId, thread) => (thread ? `${agentId}${THREAD_SEP}${thread}` : agentId);
  const noteClass = (agentId, cls, thread) => {
    const now = Date.now();
    for (const [key, mark] of turnClass) if (mark.until <= now) turnClass.delete(key);
    turnClass.set(classKey(String(agentId), thread), { cls, until: now + opts.turnClassTtlMs });
  };
  function setAgents(map) {
    const entries = map instanceof Map ? [...map] : Object.entries(map ?? {});
    const seen = new Set();
    const next = entries.map(([id, key]) => {
      // Сервер моделей хранит на диске только отпечатки ключей ({sha256}): ключ из файла
      // прочёл бы любой агент, а по отпечатку войти нельзя.
      const d = keyDigest(key, `agent ${id}`);
      const hex = d.toString("hex");
      if (seen.has(hex)) throw new TypeError("two agents share one key");
      if (timingSafeEqual(d, upstreamDigest)) throw new TypeError("agent key equals the upstream key");
      seen.add(hex);
      return { id: String(id), digest: d };
    });
    agents = next;
    for (const key of [...turnClass.keys()]) if (!agents.some((a) => a.id === key.split(THREAD_SEP)[0])) turnClass.delete(key);
  }
  setAgents(opts.agents);

  // Разовые ключи проверки (вопрос панели «работает?», демон — control probe): от имени агента —
  // его согласие, предел и учёт расходов, — но ход всегда «other» (не впереди лички владельца),
  // а класс хода им не поставить. Живут только в памяти и снимаются сразу после ответа.
  const probes = new Set();

  /** Агент по ключу: сверка со всеми ключами, без раннего выхода. → { id, probe } или null. */
  function agentOf(header) {
    const match = /^Bearer[ ]+(\S+)$/i.exec(String(header ?? ""));
    const given = digest(match ? match[1] : "");
    let found = null;
    for (const agent of agents) if (timingSafeEqual(given, agent.digest) && match) found = { id: agent.id, probe: false };
    for (const entry of probes) if (timingSafeEqual(given, entry.digest) && match) found = { id: entry.id, probe: true };
    return found;
  }

  const stats = {
    requests: 0, completed: 0, failed: 0, rejected: 0,
    schemaStripped: 0, plainFinals: 0, jsonFinals: 0, warmupRetries: 0, timeouts: 0, droppedTools: 0, images: 0,
    inputTokens: 0, cachedTokens: 0, outputTokens: 0, estimatedUsage: 0,
  };
  let lastError = null;
  let upstreamReady = null;
  const noteError = (kind, status = null) => { lastError = { at: new Date().toISOString(), kind, status }; };

  let port = null;
  const inflight = new Set();

  function send(res, status, error, headers = {}) {
    if (res.headersSent) { res.end(); return; }
    const body = JSON.stringify({ error: { type: error.type, message: error.message } });
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), ...headers });
    res.end(body);
  }

  function reject(req, res, status, type, message, headers) {
    stats.rejected++;
    log({ event: "reject", status, reason: type });
    if (req.complete) { send(res, status, { type, message }, headers); return; }
    // Тело отвергнутого запроса никуда не идёт. Небольшое дочитываем впустую (иначе клиент
    // получил бы обрыв вместо ответа), сверх предела — рвём соединение.
    send(res, status, { type, message }, { ...headers, connection: "close" });
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > opts.maxBodyBytes) { res.once("finish", () => req.destroy()); return; }
    let drained = 0;
    req.on("data", (chunk) => { drained += chunk.length; if (drained > opts.maxBodyBytes) req.destroy(); });
    req.resume();
  }

  /** Браузер и чужое имя хоста — до всего остального, даже до 404. */
  function foreign(req) {
    const host = String(req.headers.host ?? "").toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return "host";
    if (req.headers.origin !== undefined || req.headers.referer !== undefined) return "origin";
    if (Object.keys(req.headers).some((name) => name.startsWith("sec-fetch-"))) return "origin";
    return null;
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers["content-length"]);
      if (Number.isFinite(declared) && declared > opts.maxBodyBytes) { reject(new Error("too large")); return; }
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > opts.maxBodyBytes) { req.removeAllListeners("data"); reject(new Error("too large")); return; }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  const sleep = (ms, signal) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });

  /** Один запрос к llama-server; повторы — только пока модель просыпается. */
  async function callUpstream(payload, accept, signal) {
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      let connected = false;
      const outcome = await new Promise((resolve) => {
        const up = http.request(new URL(RESPONSES_PATH, upstream), {
          method: "POST",
          agent: false,
          signal,
          headers: {
            host: upstream.host,
            "content-type": "application/json",
            "content-length": payload.length,
            accept: accept || "application/json",
            authorization: `Bearer ${upstreamKey}`,
          },
        }, (response) => resolve({ response }));
        up.on("socket", (socket) => socket.once("connect", () => { connected = true; }));
        up.on("error", (error) => resolve({ error }));
        up.end(payload);
      });
      if (signal.aborted) return { aborted: true };
      const warming = outcome.error && !connected ? "refused"
        : outcome.response?.statusCode === 503 ? await loadingModel(outcome.response) : null;
      if (!warming) { upstreamReady = !outcome.error; return outcome; }
      upstreamReady = false;
      if (Date.now() - started + opts.warmupRetryMs > opts.warmupMaxMs) return { warmupExhausted: warming };
      stats.warmupRetries++;
      await sleep(opts.warmupRetryMs, signal);
      if (signal.aborted) return { aborted: true };
    }
  }

  /** 503 «Loading model» — llama-server ещё грузит модель. Иначе — обычная ошибка. */
  async function loadingModel(response) {
    const text = await readLimited(response);
    response.bufferedBody = text;
    try {
      const error = JSON.parse(text)?.error;
      return error?.type === "unavailable_error" || /loading model/i.test(String(error?.message ?? "")) ? "loading" : null;
    } catch { return null; }
  }

  function readLimited(response) {
    if (response.bufferedBody !== undefined) return Promise.resolve(response.bufferedBody);
    return new Promise((resolve) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { if (text.length < MAX_ERROR_BODY) text += chunk; });
      response.on("end", () => resolve(text.slice(0, MAX_ERROR_BODY)));
      response.on("error", () => resolve(text));
    });
  }

  /** Один запрос к облачному поставщику, без повторов. */
  function callChat(path, payload, signal, method = "POST") {
    return new Promise((resolve) => {
      const url = new URL(path.replace(/^\//, ""), upstream.href.endsWith("/") ? upstream : new URL(`${upstream.href}/`));
      const lib = url.protocol === "https:" ? https : http;
      const up = lib.request(url, {
        method, signal,
        headers: {
          host: url.host, accept: method === "GET" ? "application/json" : "text/event-stream, application/json",
          authorization: `Bearer ${upstreamKey}`, "user-agent": "liver-model-gateway",
          ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
        },
      }, (response) => resolve({ response }));
      up.on("error", (error) => resolve({ error }));
      up.end(payload ?? undefined);
    });
  }

  /**
   * Ход через облачного поставщика: перевод, поток, токены. Ответ уже идёт в res.
   * account(итог, usage) — итог и токены для учёта. Поставщик шлёт usage только в последнем
   * куске потока: оборванный, отменённый, истёкший или сломанный ответ его не несёт, но
   * деньги уже стоил — тогда учитывается оценка (estimateUsage, помечена estimated).
   */
  async function serveChat({ res, body, ctx, abort, touch, isTimedOut, counters, account, onBillable = () => {} }) {
    let chatBody;
    try { chatBody = responsesToChat(body, { model: opts.model }); } catch (error) {
      account("error");
      return send(res, 400, { type: "invalid_request_error", message: error instanceof ChatTranslateError ? error.message : "request cannot be translated" });
    }
    const payload = Buffer.from(JSON.stringify(chatBody), "utf8");
    let outputChars = 0;
    const billed = (usage) => usage ?? estimateUsage({ requestBytes: payload.length, outputChars });
    const result = await callChat(CHAT_PATH, payload, abort.signal);
    // Запрос ушёл к провайдеру: если дальше упадёт сам шлюз, ход всё равно учесть оценкой.
    onBillable(() => billed(null));
    if (result.error || abort.signal.aborted) {
      // Запрос мог уже уйти и считаться: отмену и срок учитываем оценкой входа. Сеть
      // недоступна (соединения не было) — не учитываем.
      if (isTimedOut()) { noteError("cloud_timeout", 504); account("timeout", billed(null)); const e = cloudErrorOf("timeout"); return send(res, e.status, e); }
      if (abort.signal.aborted) return account("cancelled", billed(null));
      upstreamReady = false;
      noteError("cloud_unreachable", 502);
      account("error");
      const e = cloudErrorOf("unreachable");
      return send(res, e.status, e);
    }
    const up = result.response;
    const status = up.statusCode ?? 502;
    if (status < 200 || status >= 300) {
      const text = await readLimited(up);
      let message = "";
      try { message = String(JSON.parse(text)?.error?.message ?? ""); } catch {}
      const e = cloudError(status, message);
      noteError(`cloud_${e.kind}`, status);
      upstreamReady = e.kind !== "key" && e.kind !== "balance" ? upstreamReady : false;
      account("error");
      return send(res, e.status, e);
    }
    upstreamReady = true;
    const type = String(up.headers["content-type"] ?? "");
    if (type.includes("text/event-stream")) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "x-accel-buffering": "no" });
      const translator = createChatStreamTranslator({ model: opts.model });
      let lastSent = Date.now();
      const emit = (events) => {
        for (const event of events) {
          const out = transformEvent(event, ctx, counters);
          if (out === null) {
            if (Date.now() - lastSent < opts.keepaliveMs) continue;
            lastSent = Date.now();
            res.write(": keepalive\n\n");
            continue;
          }
          lastSent = Date.now();
          res.write(`event: ${out.type}\ndata: ${JSON.stringify(out)}\n\n`);
        }
      };
      let broken = false;
      up.setEncoding("utf8");
      await new Promise((resolve) => {
        up.on("data", (chunk) => {
          touch();
          if (broken) return;
          try { emit(translator.push(chunk)); } catch { broken = true; up.destroy(); }
          outputChars = translator.outputChars;
        });
        up.on("end", resolve);
        up.on("error", resolve);
        up.on("close", resolve);
      });
      outputChars = translator.outputChars;
      if (abort.signal.aborted && !isTimedOut()) { account("cancelled", billed(translator.usage)); return; }
      // Ошибка посреди потока: response.failed уже ушёл с видом liver_cloud_*.
      if (translator.failedKind) {
        noteError(`cloud_${translator.failedKind}`, null);
        account("error", billed(translator.usage));
        res.end();
        return;
      }
      const complete = up.complete && !isTimedOut() && !broken;
      if (complete) emit(translator.end(true));
      if (!complete) {
        noteError(isTimedOut() ? "cloud_timeout" : "stream_broken", null);
        const failed = { type: "response.failed", response: { status: "failed", error: { code: isTimedOut() ? "timeout" : "server_error", message: isTimedOut() ? "liver_cloud_timeout: the cloud provider did not answer in time" : "cloud stream was interrupted" } } };
        res.write(`event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`);
        account(isTimedOut() ? "timeout" : "error", billed(translator.usage));
      } else account(translator.finish === "length" ? "incomplete" : "ok", billed(translator.usage));
      res.end();
      return;
    }
    let text = "";
    up.setEncoding("utf8");
    try {
      for await (const chunk of up) {
        touch();
        text += chunk;
        if (text.length > MAX_UPSTREAM_JSON) { up.destroy(); noteError("upstream_too_large", 502); account("error", billed(null)); return send(res, 502, cloudErrorOf("server")); }
      }
    } catch {
      // Ответ без потока оборван (отмена, срок, сеть): ответ уже считался — оценка.
      if (isTimedOut()) { noteError("cloud_timeout", 504); account("timeout", billed(null)); const e = cloudErrorOf("timeout"); return send(res, e.status, e); }
      if (abort.signal.aborted) return account("cancelled", billed(null));
      noteError("stream_broken", 502);
      account("error", billed(null));
      return send(res, 502, cloudErrorOf("server"));
    }
    let response;
    try { response = chatToResponse(JSON.parse(text), { model: opts.model }); } catch { noteError("upstream_garbage", 502); account("error", billed(null)); return send(res, 502, cloudErrorOf("server")); }
    const usage = response.rawUsage;
    delete response.rawUsage;
    delete response.finish;
    const out = JSON.stringify(transformResponse(response, ctx, counters));
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(out) });
    res.end(out);
    account(response.status === "incomplete" ? "incomplete" : "ok", billed(usage));
  }

  async function handleResponses(req, res, agentId, { probe = false } = {}) {
    stats.requests++;
    const t0 = Date.now();
    let raw;
    try { raw = await readBody(req); } catch {
      return reject(req, res, 413, "request_too_large", "request body is too large");
    }
    let prepared;
    try { prepared = prepareRequest(JSON.parse(raw.toString("utf8")), opts); } catch (error) {
      return reject(req, res, 400, "invalid_request_error", error instanceof GatewayRequestError ? error.message : "request body is not valid JSON");
    }
    const { body, ctx } = prepared;
    // Облако: отказ до сети — ключа нет, согласия нет, предел дня исчерпан (с учётом ходов в пути).
    const cloudRefuse = (refusal) => {
      const e = cloudErrorOf(refusal);
      stats.rejected++;
      noteError(`cloud_${e.kind}`, e.status);
      log({ event: "reject", status: e.status, reason: e.type, agent: agentId });
      return send(res, e.status, e);
    };
    if (chat) {
      let refusal;
      try { refusal = !upstreamKey ? "no_key" : opts.cloud?.refuse?.(agentId, { model: opts.model }) ?? null; } catch { refusal = "cap"; }
      if (refusal) return cloudRefuse(refusal);
    }
    if (ctx.wrap) stats.schemaStripped++;
    stats.droppedTools += ctx.droppedTools;
    stats.images += ctx.images;
    const payload = Buffer.from(JSON.stringify(body), "utf8");

    const abort = new AbortController();
    const flight = { abort };
    inflight.add(flight);
    res.on("close", () => { if (!res.writableFinished) abort.abort(); });
    const thread = threadOf(req.headers["thread-id"]);
    const mark = probe ? null : (thread && turnClass.get(classKey(agentId, thread))) || turnClass.get(agentId);
    const cls = mark && mark.until > Date.now() ? mark.cls : "other";
    let release = null;
    let reservation = null;
    let outcome = "error";
    let bytesOut = 0;
    let queueMs = 0;
    try {
      try { release = await queue.acquire({ cls, signal: abort.signal }); } catch (error) {
        if (error instanceof QueueError && error.kind === "aborted") { outcome = "cancelled"; return; }
        noteError(error.kind === "timeout" ? "queue_timeout" : "queue_full", 503);
        outcome = "busy";
        stats.rejected++;
        return send(res, 503, { type: "model_busy", message: error.message }, { "retry-after": "10" });
      }
      queueMs = Date.now() - t0;
      if (chat) {
        // Пока ход ждал очереди, другие могли израсходовать предел: проверка ещё раз — и бронь
        // оценки этого хода (вход и весь возможный вывод), пока не придёт настоящий расход.
        const estimate = estimateUsage({ requestBytes: payload.length, outputChars: 3 * (body.max_output_tokens ?? opts.maxOutputTokens) });
        let hold;
        try { hold = opts.cloud?.reserve?.(agentId, estimate, { model: opts.model }) ?? null; } catch { hold = { refused: "cap" }; }
        if (hold?.refused) { outcome = "busy"; return cloudRefuse(hold.refused); }
        reservation = hold?.release ?? null;
      }

      // Время запроса: тишина дольше idleTimeoutMs или всё дольше totalTimeoutMs — обрыв.
      let timedOut = false;
      const fire = () => { timedOut = true; stats.timeouts++; abort.abort(); };
      const total = setTimeout(fire, opts.totalTimeoutMs);
      let idle = setTimeout(fire, opts.idleTimeoutMs);
      const touch = () => { clearTimeout(idle); idle = setTimeout(fire, opts.idleTimeoutMs); };
      if (chat) {
        const counters = { plain: 0, json: 0 };
        let accounted = false;
        let fallbackBill = null;
        const account = (result, usage = null) => {
              accounted = true;
              outcome = result === "incomplete" ? "error" : result;
              if (usage) {
                stats.inputTokens += usage.input_tokens ?? 0;
                stats.cachedTokens += usage.input_tokens_details?.cached_tokens ?? 0;
                stats.outputTokens += usage.output_tokens ?? 0;
                if (usage.estimated) stats.estimatedUsage++;
                // Цена — по модели, которой ходил этот шлюз (а не по настройке, которую могли сменить).
                try { opts.cloud?.onUsage?.(agentId, usage, { model: opts.model }); } catch { /* учёт не важнее ответа */ }
              }
        };
        try {
          await serveChat({
            res, body, ctx, abort, touch, isTimedOut: () => timedOut, counters, account,
            onBillable: (fn) => { fallbackBill = fn; },
          });
          stats.plainFinals += counters.plain;
          stats.jsonFinals += counters.json;
        } catch {
          // Сбой самого шлюза после ответа провайдера (перевод потока): деньги уже потрачены.
          if (!accounted && fallbackBill) { try { account("error", fallbackBill()); } catch { /* учёт не важнее ответа */ } }
          if (timedOut) { outcome = "timeout"; const e = cloudErrorOf("timeout"); send(res, e.status, e); }
          else if (abort.signal.aborted) outcome = "cancelled";
          else { outcome = "error"; noteError("gateway_error", 500); send(res, 500, { type: "gateway_error", message: "gateway failed" }); }
        } finally {
          clearTimeout(total);
          clearTimeout(idle);
        }
        return;
      }
      try {
        const result = await callUpstream(payload, body.stream ? "text/event-stream" : req.headers.accept, abort.signal);
        if (result.aborted || (result.error && abort.signal.aborted)) {
          if (timedOut) { noteError("timeout", 504); outcome = "timeout"; send(res, 504, { type: "timeout", message: "model did not answer in time" }); }
          else outcome = "cancelled";
          return;
        }
        if (result.warmupExhausted) {
          noteError(`warmup_${result.warmupExhausted}`, 503);
          outcome = "warming";
          return send(res, 503, { type: "model_unavailable", message: "model is starting, try again later" }, { "retry-after": "5" });
        }
        if (result.error) { noteError("upstream_unreachable", 502); log({ event: "upstream_error", agent: agentId, code: result.error.code ?? null }); return send(res, 502, { type: "upstream_error", message: "model server connection failed" }); }

        const up = result.response;
        const status = up.statusCode ?? 502;
        const type = String(up.headers["content-type"] ?? "");
        if (status < 200 || status >= 300) {
          const text = await readLimited(up);
          noteError("upstream_status", status);
          let error = null;
          try { error = JSON.parse(text)?.error; } catch {}
          return send(res, status, { type: String(error?.type ?? "upstream_error"), message: String(error?.message ?? `model server answered ${status}`).slice(0, 500) });
        }
        const counters = { plain: 0, json: 0 };
        if (type.includes("text/event-stream")) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "x-accel-buffering": "no" });
          const rewriter = createSseRewriter(ctx, counters, { keepaliveMs: opts.keepaliveMs });
          let broken = false;
          up.setEncoding("utf8");
          await new Promise((resolve) => {
            up.on("data", (chunk) => {
              touch();
              if (broken) return;
              let out;
              try { out = rewriter.push(chunk); } catch { broken = true; up.destroy(); return; }
              if (out) { bytesOut += Buffer.byteLength(out); res.write(out); }
            });
            up.on("end", resolve);
            up.on("error", resolve);
            up.on("close", resolve);
          });
          if (abort.signal.aborted && !timedOut) { outcome = "cancelled"; return; }
          const rest = up.complete && !timedOut ? rewriter.end() : "";
          if (rest) { bytesOut += Buffer.byteLength(rest); res.write(rest); }
          if (!up.complete || timedOut) {
            noteError(timedOut ? "timeout" : "stream_broken", null);
            outcome = timedOut ? "timeout" : "error";
            const failed = { type: "response.failed", response: { status: "failed", error: { code: timedOut ? "timeout" : "server_error", message: timedOut ? "model did not answer in time" : "model stream was interrupted" } } };
            res.write(`event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`);
          } else outcome = "ok";
          res.end();
        } else {
          let text = "";
          up.setEncoding("utf8");
          for await (const chunk of up) {
            touch();
            text += chunk;
            if (text.length > MAX_UPSTREAM_JSON) { up.destroy(); noteError("upstream_too_large", 502); return send(res, 502, { type: "upstream_error", message: "model server answer is too large" }); }
          }
          let json;
          try { json = JSON.parse(text); } catch { noteError("upstream_garbage", 502); return send(res, 502, { type: "upstream_error", message: "model server sent an unreadable answer" }); }
          const out = JSON.stringify(transformResponse(json, ctx, counters));
          bytesOut = Buffer.byteLength(out);
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": bytesOut });
          res.end(out);
          outcome = "ok";
        }
        stats.plainFinals += counters.plain;
        stats.jsonFinals += counters.json;
      } catch (error) {
        if (timedOut) { outcome = "timeout"; noteError("timeout", 504); send(res, 504, { type: "timeout", message: "model did not answer in time" }); }
        else if (abort.signal.aborted) outcome = "cancelled";
        else { noteError("gateway_error", 500); send(res, 500, { type: "gateway_error", message: "gateway failed" }); }
      } finally {
        clearTimeout(total);
        clearTimeout(idle);
      }
    } finally {
      try { reservation?.(); } catch { /* бронь снимет и следующий ход */ }
      release?.();
      inflight.delete(flight);
      if (outcome === "ok") stats.completed++; else if (outcome !== "busy") stats.failed++;
      log({ event: "request", agent: agentId, cls, outcome, status: res.statusCode, ms: Date.now() - t0, queueMs, bytesIn: raw.length, bytesOut });
    }
  }

  async function handleTurnClass(req, res, agentId) {
    let raw;
    try { raw = await readBody(req); } catch { return reject(req, res, 413, "request_too_large", "request body is too large"); }
    let cls = null;
    let thread;
    try { ({ class: cls, thread } = JSON.parse(raw.toString("utf8")) ?? {}); } catch {}
    if (!TURN_CLASSES.includes(cls)) return reject(req, res, 400, "invalid_request_error", `class must be one of: ${TURN_CLASSES.join(", ")}`);
    if (thread !== undefined && thread !== null && !threadOf(thread)) return reject(req, res, 400, "invalid_request_error", "thread must be a thread id");
    noteClass(agentId, cls, threadOf(thread));
    res.writeHead(204);
    res.end();
  }

  const server = http.createServer((req, res) => {
    const why = foreign(req);
    if (why) return reject(req, res, 403, "forbidden", why === "host" ? "unexpected Host" : "browser requests are not accepted");
    const path = String(req.url ?? "").split("?")[0];
    const route = req.method === "POST" && path === RESPONSES_PATH ? handleResponses
      : req.method === "POST" && path === TURN_CLASS_PATH ? handleTurnClass : null;
    if (!route) return reject(req, res, 404, "not_found", "not found");
    const who = agentOf(req.headers.authorization);
    if (!who) return reject(req, res, 401, "unauthorized", "missing or unknown key");
    if (who.probe && route === handleTurnClass) return reject(req, res, 403, "forbidden", "a probe key cannot set the turn class");
    route(req, res, who.id, { probe: who.probe }).catch(() => send(res, 500, { type: "gateway_error", message: "gateway failed" }));
  });
  server.requestTimeout = 60_000;

  return {
    /** Слушать 127.0.0.1 (порт 0 — случайный). */
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(opts.port, "127.0.0.1", () => {
          server.off("error", reject);
          port = server.address().port;
          resolve({ port, url: `http://127.0.0.1:${port}/v1` });
        });
      });
    },
    async close() {
      for (const flight of inflight) flight.abort.abort();
      const closed = new Promise((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
    get port() { return port; },
    get url() { return port === null ? null : `http://127.0.0.1:${port}/v1`; },
    setAgents,
    /** Разовый ключ проверки от имени агента (только в памяти). → снять ключ. */
    addProbeKey(agentId, key) {
      checkKey(key, "probe key");
      const entry = { id: String(agentId), digest: digest(key) };
      probes.add(entry);
      return () => { probes.delete(entry); };
    },
    /** Новый адрес llama-server (перезапуск на другом порту); запросы в пути доживают на старом. */
    setUpstream(next) { upstream = loopbackUpstream(next, opts.upstreamKind); upstreamReady = null; },
    /** Новый ключ поставщика (владелец сменил ключ DeepSeek); null — ключа нет. */
    setUpstreamKey(next) {
      if (!chat) throw new TypeError("only a cloud upstream key can change");
      if (next !== null) checkKey(next, "upstreamKey");
      upstreamKey = next;
      upstreamDigest = digest(next ?? randomBytes(32).toString("hex"));
      upstreamReady = null;
    },
    /**
     * Проверка ключа облачного поставщика дешёвым запросом (баланс, без токенов модели).
     * → { ok: true, available, balances: [{ currency, total }] } | { ok: false, kind }
     */
    async checkUpstream({ timeoutMs = 15_000 } = {}) {
      if (!chat) throw new TypeError("only a cloud upstream can be checked");
      if (!upstreamKey) return { ok: false, kind: "no_key" };
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), timeoutMs);
      try {
        const result = await callChat(BALANCE_PATH, null, abort.signal, "GET");
        if (result.error) return { ok: false, kind: abort.signal.aborted ? "timeout" : "unreachable" };
        const text = await readLimited(result.response);
        const status = result.response.statusCode ?? 502;
        if (status < 200 || status >= 300) { const e = cloudError(status); upstreamReady = false; noteError(`cloud_${e.kind}`, status); return { ok: false, kind: e.kind, status }; }
        let json = null;
        try { json = JSON.parse(text); } catch { return { ok: false, kind: "server" }; }
        upstreamReady = true;
        const balances = (Array.isArray(json?.balance_infos) ? json.balance_infos : []).slice(0, 4)
          .map((b) => ({ currency: String(b?.currency ?? "").slice(0, 8), total: String(b?.total_balance ?? "").slice(0, 32) }));
        return { ok: true, available: json?.is_available === true, balances };
      } finally { clearTimeout(timer); }
    },
    /** Чей ход сейчас у агента (thread — у его потока): "dm" — личка владельца (первым в очереди), "other". */
    setTurnClass(agentId, cls, thread = null) {
      if (!TURN_CLASSES.includes(cls)) throw new TypeError(`class must be one of: ${TURN_CLASSES.join(", ")}`);
      if (thread !== null && !threadOf(thread)) throw new TypeError("thread must be a thread id");
      noteClass(agentId, cls, threadOf(thread));
    },
    /** Здоровье для демона: без ключей и без текстов. */
    status() {
      return {
        model: opts.model ?? null,
        upstreamKind: opts.upstreamKind,
        listening: port !== null,
        port,
        upstreamReady,
        concurrency: queue.concurrency,
        running: queue.running,
        waiting: queue.waiting,
        waitingDm: queue.waitingDm,
        agents: agents.length,
        ...stats,
        lastError: lastError ? { ...lastError } : null,
      };
    },
  };
}
