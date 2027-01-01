// Связь шлюза с моделью: адрес, ключ, готовность и сами запросы — к llama-server (повтор, пока
// модель просыпается) и к облачному поставщику (без повторов: каждый запрос стоит денег).
import http from "node:http";
import https from "node:https";

import { cloudError } from "./chat-completions.mjs";
import { readLimited } from "./http-io.mjs";
import { checkKey } from "./keys.mjs";

export const RESPONSES_PATH = "/v1/responses";
const CHAT_PATH = "/chat/completions";
const BALANCE_PATH = "/user/balance";

function checkedAddress(upstream, chat) {
  const url = new URL(upstream);
  const loopback = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  // Облачный поставщик — только https (или loopback: поддельный сервер проверок).
  if (chat ? !(loopback || url.protocol === "https:") : !loopback) {
    throw new TypeError(chat ? "cloud upstream must be https" : "upstream must be http on the loopback interface");
  }
  return url;
}

/** Тело 503 говорит «Loading model»: llama-server ещё грузит модель, запрос в неё не попал. */
export function saysLoading(text) {
  try {
    const error = JSON.parse(text)?.error;
    return error?.type === "unavailable_error" || /loading model/i.test(String(error?.message ?? ""));
  } catch { return false; }
}

const sleep = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** Зависимости — из объекта шлюза (index.mjs): настройки, счётчики, последняя ошибка. */
export function createUpstream({ opts, chat, stats, noteError }) {
  let address = checkedAddress(opts.upstream, chat);
  // У облачного поставщика ключа может ещё не быть (владелец его не сохранил): тогда шлюз
  // отвечает «ключ не сохранён», а не падает.
  let key = opts.upstreamKey ?? null;
  if (!chat || key !== null) checkKey(key, "upstreamKey");
  let ready = null; // последний ответ модели: true, false или null — ещё не спрашивали

  /** Один запрос к llama-server; повторы — только пока модель просыпается. */
  async function callModel(payload, accept, signal) {
    const started = Date.now();
    for (;;) {
      let connected = false;
      const outcome = await new Promise((resolve) => {
        const up = http.request(new URL(RESPONSES_PATH, address), {
          method: "POST",
          agent: false,
          signal,
          headers: {
            host: address.host,
            "content-type": "application/json",
            "content-length": payload.length,
            accept: accept || "application/json",
            authorization: `Bearer ${key}`,
          },
        }, (response) => resolve({ response }));
        up.on("socket", (socket) => socket.once("connect", () => { connected = true; }));
        up.on("error", (error) => resolve({ error }));
        up.end(payload);
      });
      if (signal.aborted) return { aborted: true };
      const warming = outcome.error && !connected ? "refused"
        : outcome.response?.statusCode === 503 ? await loadingModel(outcome.response) : null;
      if (!warming) { ready = !outcome.error; return outcome; }
      ready = false;
      if (Date.now() - started + opts.warmupRetryMs > opts.warmupMaxMs) return { warmupExhausted: warming };
      stats.warmupRetries++;
      await sleep(opts.warmupRetryMs, signal);
      if (signal.aborted) return { aborted: true };
    }
  }

  async function loadingModel(response) {
    response.bufferedBody = await readLimited(response);
    return saysLoading(response.bufferedBody) ? "loading" : null;
  }

  /** Один запрос к облачному поставщику, без повторов. */
  function callProvider(path, payload, signal, method) {
    return new Promise((resolve) => {
      const url = new URL(path.replace(/^\//, ""), address.href.endsWith("/") ? address : new URL(`${address.href}/`));
      const lib = url.protocol === "https:" ? https : http;
      const up = lib.request(url, {
        method, signal,
        headers: {
          host: url.host, accept: method === "GET" ? "application/json" : "text/event-stream, application/json",
          authorization: `Bearer ${key}`, "user-agent": "liver-model-gateway",
          ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
        },
      }, (response) => resolve({ response }));
      up.on("error", (error) => resolve({ error }));
      up.end(payload ?? undefined);
    });
  }

  return {
    callModel,
    callChat: (payload, signal) => callProvider(CHAT_PATH, payload, signal, "POST"),
    get key() { return key; },
    get ready() { return ready; },
    /** Ответ облачного поставщика показал, работает ли он. */
    noteReady(value) { ready = value; },
    /** Новый адрес llama-server (перезапуск на другом порту); запросы в пути доживают на старом. */
    setAddress(next) { address = checkedAddress(next, chat); ready = null; },
    /** Новый ключ поставщика (владелец сменил ключ DeepSeek); null — ключа нет. */
    setKey(next) {
      if (!chat) throw new TypeError("only a cloud upstream key can change");
      if (next !== null) checkKey(next, "upstreamKey");
      key = next;
      ready = null;
    },
    /**
     * Проверка ключа облачного поставщика дешёвым запросом (баланс, без токенов модели).
     * → { ok: true, available, balances: [{ currency, total }] } | { ok: false, kind }
     */
    async check({ timeoutMs = 15_000 } = {}) {
      if (!chat) throw new TypeError("only a cloud upstream can be checked");
      if (!key) return { ok: false, kind: "no_key" };
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), timeoutMs);
      try {
        const result = await callProvider(BALANCE_PATH, null, abort.signal, "GET");
        if (result.error) return { ok: false, kind: abort.signal.aborted ? "timeout" : "unreachable" };
        const text = await readLimited(result.response);
        const status = result.response.statusCode ?? 502;
        if (status < 200 || status >= 300) { const e = cloudError(status); ready = false; noteError(`cloud_${e.kind}`, status); return { ok: false, kind: e.kind, status }; }
        let json = null;
        try { json = JSON.parse(text); } catch { return { ok: false, kind: "server" }; }
        ready = true;
        const balances = (Array.isArray(json?.balance_infos) ? json.balance_infos : []).slice(0, 4)
          .map((b) => ({ currency: String(b?.currency ?? "").slice(0, 8), total: String(b?.total_balance ?? "").slice(0, 32) }));
        return { ok: true, available: json?.is_available === true, balances };
      } finally { clearTimeout(timer); }
    },
  };
}
