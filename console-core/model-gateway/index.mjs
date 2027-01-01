// Шлюз моделей: HTTP на 127.0.0.1 между агентами (Codex app-server с провайдером через
// `-c model_providers…`, wire_api = "responses") и llama-server. Что он делает и почему —
// docs/АРХИТЕКТУРА.md, «Шлюз моделей» (там же — карта модулей). Этот файл — корень: собирает
// модули, принимает запросы и отвечает демону о здоровье.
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

import { createCloudAnswer } from "./answer-cloud.mjs";
import { createLocalAnswer } from "./answer-local.mjs";
import { foreignReason, readBody, refuseRequest, sendError } from "./http-io.mjs";
import { createAgentKeys } from "./keys.mjs";
import { TURN_CLASSES, createQueue } from "./queue.mjs";
import { createResponses } from "./responses.mjs";
import { createTurnClasses, threadOf } from "./turn-class.mjs";
import { RESPONSES_PATH, createUpstream } from "./upstream.mjs";

export { MIN_KEY_LENGTH, gatewayKeyDigest, newGatewayKey } from "./keys.mjs";
export { RESPONSES_PATH };
export const TURN_CLASS_PATH = "/liver/v1/turn-class";
const UPSTREAM_KINDS = ["responses", "chat"];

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

  const stats = {
    requests: 0, completed: 0, failed: 0, rejected: 0,
    schemaStripped: 0, plainFinals: 0, jsonFinals: 0, warmupRetries: 0, timeouts: 0, droppedTools: 0, images: 0,
    inputTokens: 0, cachedTokens: 0, outputTokens: 0, estimatedUsage: 0,
  };
  let lastError = null;
  const noteError = (kind, status = null) => { lastError = { at: new Date().toISOString(), kind, status }; };
  const log = (event) => { try { opts.log?.({ at: Date.now(), ...event }); } catch { /* журнал не важнее ответа */ } };
  let port = null;

  function reject(req, res, status, type, message) {
    stats.rejected++;
    log({ event: "reject", status, reason: type });
    refuseRequest(req, res, status, { type, message }, opts.maxBodyBytes);
  }

  // Объект шлюза — общее модулей: каждый берёт из него то, что ему нужно.
  const gateway = { opts, chat, stats, log, noteError, reject };
  const upstream = createUpstream(gateway);
  const queue = createQueue({ concurrency: opts.concurrency, maxWaiting: opts.maxWaiting, waitTimeoutMs: opts.queueTimeoutMs });
  const classes = createTurnClasses({ ttlMs: opts.turnClassTtlMs });
  const inflight = new Set(); // AbortController каждого запроса в пути
  let lastUsedAt = 0; // последнее обращение с ключом агента: запрос или класс начатого хода
  Object.assign(gateway, { upstream, queue, classes, inflight });
  gateway.backend = chat ? createCloudAnswer(gateway) : createLocalAnswer(gateway);
  const handleResponses = createResponses(gateway);

  const keys = createAgentKeys({ upstreamKey: () => upstream.key });
  function setAgents(map) {
    keys.setAgents(map);
    classes.keepOnly(keys.has);
  }
  setAgents(opts.agents);

  async function handleTurnClass(req, res, { id: agentId, probe }) {
    if (probe) return reject(req, res, 403, "forbidden", "a probe key cannot set the turn class");
    let raw;
    try { raw = await readBody(req, opts.maxBodyBytes); } catch { return reject(req, res, 413, "request_too_large", "request body is too large"); }
    let cls = null;
    let thread;
    try { ({ class: cls, thread } = JSON.parse(raw.toString("utf8")) ?? {}); } catch { /* не JSON — класса нет, отказ ниже */ }
    if (!TURN_CLASSES.includes(cls)) return reject(req, res, 400, "invalid_request_error", `class must be one of: ${TURN_CLASSES.join(", ")}`);
    if (thread !== undefined && thread !== null && !threadOf(thread)) return reject(req, res, 400, "invalid_request_error", "thread must be a thread id");
    classes.note(agentId, cls, threadOf(thread));
    res.writeHead(204);
    res.end();
  }

  const routes = new Map([[RESPONSES_PATH, handleResponses], [TURN_CLASS_PATH, handleTurnClass]]);
  const server = http.createServer((req, res) => {
    // Браузер и чужое имя хоста — до всего остального, даже до 404.
    const why = foreignReason(req.headers, port);
    if (why) return reject(req, res, 403, "forbidden", why === "host" ? "unexpected Host" : "browser requests are not accepted");
    const route = req.method === "POST" ? routes.get(String(req.url ?? "").split("?")[0]) : undefined;
    if (!route) return reject(req, res, 404, "not_found", "not found");
    const who = keys.agentOf(req.headers.authorization);
    if (!who) return reject(req, res, 401, "unauthorized", "missing or unknown key");
    lastUsedAt = Date.now();
    route(req, res, who).catch(() => sendError(res, 500, { type: "gateway_error", message: "gateway failed" }));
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
      for (const abort of inflight) abort.abort();
      const closed = new Promise((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
    get port() { return port; },
    get url() { return port === null ? null : `http://127.0.0.1:${port}/v1`; },
    setAgents,
    addProbeKey: keys.addProbeKey,
    setUpstream: upstream.setAddress,
    setUpstreamKey: upstream.setKey,
    checkUpstream: upstream.check,
    /** Чей ход сейчас у агента (thread — у его потока): "dm" — личка владельца (первым в очереди), "other". */
    setTurnClass(agentId, cls, thread = null) {
      if (!TURN_CLASSES.includes(cls)) throw new TypeError(`class must be one of: ${TURN_CLASSES.join(", ")}`);
      if (thread !== null && !threadOf(thread)) throw new TypeError("thread must be a thread id");
      classes.note(agentId, cls, threadOf(thread));
    },
    /** Здоровье для демона: без ключей и без текстов. */
    status() {
      return {
        model: opts.model ?? null,
        upstreamKind: opts.upstreamKind,
        listening: port !== null,
        port,
        upstreamReady: upstream.ready,
        concurrency: queue.concurrency,
        running: queue.running,
        waiting: queue.waiting,
        waitingDm: queue.waitingDm,
        agents: keys.count,
        lastUsedAt,
        ...stats,
        lastError: lastError ? { ...lastError } : null,
      };
    },
  };
}
