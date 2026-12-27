// Перевод OpenAI Responses ⇄ chat/completions для облачного поставщика за шлюзом моделей
// (DeepSeek: у него только chat/completions, docs/АРХИТЕКТУРА.md, «Шлюз моделей»). Чистые
// функции, без сети: их проверяет tests/test-deepseek.mjs.
//
// Codex говорит с шлюзом на Responses (wire_api = "responses"), как с локальной моделью. Тело
// сначала проходит prepareRequest (transform.mjs: схема снята, группы инструментов развёрнуты,
// встроенные инструменты OpenAI убраны), потом здесь превращается в запрос chat/completions.
// Ответ — обратно: поток chat.completion.chunk → события Responses (те же, что шлёт
// llama-server), дальше transformEvent собирает имена групп и заворачивает финал.
//
// Режим «размышления» DeepSeek выключен (thinking: disabled): с ним reasoning_content пришлось
// бы возвращать в каждом следующем запросе хода (иначе 400), а Codex его не хранит; к тому же
// он втрое дороже по токенам вывода.

export class ChatTranslateError extends Error {
  constructor(message) { super(message); this.name = "ChatTranslateError"; }
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : part?.type === "input_image" ? "[image]" : "")).filter(Boolean).join("\n");
};
const NO_RESULT = "[no result: the call was interrupted]";

/**
 * Подготовленное тело Responses (prepareRequest) → тело chat/completions.
 * @param {object} body
 * @param {{ model?: string|null }} [options]
 */
export function responsesToChat(body, { model = null } = {}) {
  if (!isObject(body)) throw new ChatTranslateError("request body must be an object");
  const messages = [];
  if (typeof body.instructions === "string" && body.instructions.trim()) messages.push({ role: "system", content: body.instructions });
  let assistant = null; // открытое сообщение ассистента: к нему пристают вызовы инструментов
  const flush = () => { if (assistant) { messages.push(assistant); assistant = null; } };
  const openAssistant = () => (assistant ??= { role: "assistant", content: null });

  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (!isObject(item)) continue;
    const type = item.type ?? (item.role ? "message" : null);
    if (type === "message") {
      const role = item.role === "developer" || item.role === "system" ? "system" : item.role === "assistant" ? "assistant" : "user";
      const text = textOf(item.content);
      if (role === "assistant") {
        // Текст после вызовов того же ответа — уже новое сообщение ассистента.
        if (assistant?.tool_calls) flush();
        const open = openAssistant();
        open.content = open.content ? `${open.content}\n${text}` : text;
        continue;
      }
      flush();
      messages.push({ role, content: text });
    } else if (type === "function_call") {
      const open = openAssistant();
      (open.tool_calls ??= []).push({
        id: String(item.call_id ?? item.id ?? ""), type: "function",
        function: { name: String(item.name ?? ""), arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}) },
      });
    } else if (type === "function_call_output") {
      flush();
      const output = typeof item.output === "string" ? item.output : textOf(item.output?.content ?? item.output) || JSON.stringify(item.output ?? "");
      messages.push({ role: "tool", tool_call_id: String(item.call_id ?? ""), content: output });
    }
    // Прочие виды (рассуждения, вызовы встроенных инструментов) поставщику не нужны.
  }
  flush();

  // У chat/completions каждый вызов обязан получить ответ инструмента сразу после своего
  // сообщения, а ответ — иметь свой вызов (иначе 400). Ход, прерванный посреди вызова, и
  // ответы вызовов, снятых шлюзом, приводим к этому виду.
  const fixed = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "tool") {
      const owner = [...fixed].reverse().find((x) => x.role !== "tool");
      if (!owner?.tool_calls?.some((c) => c.id === m.tool_call_id)) fixed.push({ role: "user", content: `[tool result]\n${m.content}` });
      else fixed.push(m);
      continue;
    }
    fixed.push(m);
    if (m.role === "assistant" && m.tool_calls?.length) {
      const answered = new Set();
      while (messages[i + 1]?.role === "tool" && m.tool_calls.some((c) => c.id === messages[i + 1].tool_call_id)) {
        answered.add(messages[i + 1].tool_call_id);
        fixed.push(messages[++i]);
      }
      for (const call of m.tool_calls) if (!answered.has(call.id)) fixed.push({ role: "tool", tool_call_id: call.id, content: NO_RESULT });
    }
  }
  if (!fixed.some((m) => m.role === "user" || m.role === "tool")) fixed.push({ role: "user", content: "" });

  const out = { model: model ?? body.model, messages: fixed, thinking: { type: "disabled" } };
  const tools = (Array.isArray(body.tools) ? body.tools : []).filter((t) => t?.type === "function" && typeof t.name === "string");
  if (tools.length) {
    out.tools = tools.map((t) => ({
      type: "function",
      function: { name: t.name, ...(t.description ? { description: String(t.description) } : {}), parameters: isObject(t.parameters) ? t.parameters : { type: "object", properties: {} } },
    }));
    const choice = body.tool_choice;
    if (choice === "auto" || choice === "none" || choice === "required") out.tool_choice = choice;
    else if (isObject(choice) && typeof choice.name === "string") out.tool_choice = { type: "function", function: { name: choice.name } };
  }
  if (Number.isFinite(body.max_output_tokens)) out.max_tokens = Math.max(1, Math.floor(body.max_output_tokens));
  for (const field of ["temperature", "top_p"]) if (Number.isFinite(body[field])) out[field] = body[field];
  if (body.stream === true) { out.stream = true; out.stream_options = { include_usage: true }; }
  return out;
}

/** Токены chat/completions → поля usage Responses (их читает Codex) и сырые для цены. */
export function usageOf(usage) {
  if (!isObject(usage)) return null;
  const input = Number(usage.prompt_tokens) || 0;
  const output = Number(usage.completion_tokens) || 0;
  const hit = Number(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens) || 0;
  const miss = Number.isFinite(Number(usage.prompt_cache_miss_tokens)) && usage.prompt_cache_miss_tokens !== undefined ? Number(usage.prompt_cache_miss_tokens) : Math.max(0, input - hit);
  return { input_tokens: input, output_tokens: output, total_tokens: Number(usage.total_tokens) || input + output, input_tokens_details: { cached_tokens: hit }, cache: { hit, miss } };
}

/**
 * Оценка токенов, когда поставщик их не прислал (поток оборван, отменён, истёк срок — usage
 * приходит только в последнем куске): вход — байты запроса / 3, все промахом кэша, вывод —
 * знаки ответа / 3. Помечена estimated: в расходе видно, что это оценка, а не счёт.
 */
export function estimateUsage({ requestBytes = 0, outputChars = 0 } = {}) {
  const input = Math.ceil(Math.max(0, Number(requestBytes) || 0) / 3);
  const output = Math.ceil(Math.max(0, Number(outputChars) || 0) / 3);
  return { input_tokens: input, output_tokens: output, total_tokens: input + output, input_tokens_details: { cached_tokens: 0 }, cache: { hit: 0, miss: input }, estimated: true };
}

const publicUsage = (u) => (u ? { input_tokens: u.input_tokens, output_tokens: u.output_tokens, total_tokens: u.total_tokens, input_tokens_details: u.input_tokens_details } : undefined);
let seq = 0;
const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${(++seq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// finish_reason "length" — ответ обрезан пределом max_tokens: недописанный текст или вызов с
// оборванными аргументами. Codex получает response.incomplete (как от OpenAI при
// max_output_tokens) и завершает ход ошибкой «Incomplete response returned, reason: …», а не
// исполняет обрезанный вызов и не принимает обрывок за финал.
const INCOMPLETE_REASON = "max_output_tokens";

/** Причина конца ответа, при которой ход считается неудачным (а не обрезанным). */
const FAILED_FINISH = { insufficient_system_resource: "server_error", content_filter: "content_filter", aborted: "server_error" };

/** Ответ chat/completions без потока → ответ Responses. */
export function chatToResponse(json, { model = null } = {}) {
  if (!isObject(json) || !Array.isArray(json.choices)) throw new ChatTranslateError("upstream answer has no choices");
  const message = json.choices[0]?.message ?? {};
  const output = [];
  if (typeof message.content === "string" && message.content) {
    output.push({ type: "message", id: newId("msg"), status: "completed", role: "assistant", content: [{ type: "output_text", annotations: [], logprobs: [], text: message.content }] });
  }
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    output.push({ type: "function_call", id: newId("fc"), status: "completed", call_id: String(call.id ?? newId("call")), name: String(call.function?.name ?? ""), arguments: String(call.function?.arguments ?? "") });
  }
  const finish = json.choices[0]?.finish_reason ?? null;
  const usage = usageOf(json.usage);
  const status = FAILED_FINISH[finish] ? "failed" : finish === "length" ? "incomplete" : "completed";
  return {
    id: newId("resp"), object: "response", created_at: Math.floor(Date.now() / 1000), status,
    ...(FAILED_FINISH[finish] ? { error: { code: FAILED_FINISH[finish], message: `model stopped: ${finish}` } } : {}),
    ...(status === "incomplete" ? { incomplete_details: { reason: INCOMPLETE_REASON } } : {}),
    model: model ?? json.model ?? null, output, usage: publicUsage(usage), finish, rawUsage: usage,
  };
}

/**
 * Поток chat.completion.chunk (SSE) → события Responses. push(текст) и end() возвращают массив
 * событий; usage и finish — после конца. Порядок событий — как у llama-server и OpenAI:
 * created, in_progress, на каждую часть ответа output_item.added … output_item.done, completed.
 */
export function createChatStreamTranslator({ model = null, maxBlockBytes = 4 * 1024 * 1024 } = {}) {
  const responseId = newId("resp");
  let buffer = "";
  let started = false;
  let finished = false;
  let usage = null;
  let finish = null;
  const items = [];        // по порядку появления: { kind, index, item, text|args }
  let message = null;      // открытая часть текста
  const calls = new Map(); // индекс вызова chat → часть ответа
  let outputChars = 0;     // знаков ответа (текст и аргументы вызовов) — для оценки без usage
  let failedKind = null;   // ошибка посреди потока (data: {"error": …}) — вид liver_cloud_*

  const head = () => {
    if (started) return [];
    started = true;
    return [
      { type: "response.created", response: { id: responseId, object: "response", status: "in_progress", model } },
      { type: "response.in_progress", response: { id: responseId, object: "response", status: "in_progress", model } },
    ];
  };

  function onChunk(chunk) {
    // Поставщик сообщил ошибку уже после 200 (перегрузка, лимит посреди ответа): ход неудачен,
    // своим видом — его мост объяснит человеку, как ошибку до начала ответа.
    if (isObject(chunk.error)) return fail(streamErrorKind(chunk.error));
    const events = head();
    if (isObject(chunk.usage)) usage = usageOf(chunk.usage);
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    const delta = choice?.delta ?? {};
    if (typeof delta.content === "string" && delta.content) {
      if (!message) {
        const id = newId("msg");
        message = { kind: "message", index: items.length, id, text: "" };
        items.push(message);
        events.push({ type: "response.output_item.added", output_index: message.index, item: { id, type: "message", role: "assistant", status: "in_progress", content: [] } });
        events.push({ type: "response.content_part.added", item_id: id, output_index: message.index, content_index: 0, part: { type: "output_text", annotations: [], text: "" } });
      }
      message.text += delta.content;
      outputChars += delta.content.length;
      events.push({ type: "response.output_text.delta", item_id: message.id, output_index: message.index, content_index: 0, delta: delta.content });
    }
    for (const part of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const key = Number.isInteger(part?.index) ? part.index : calls.size;
      let call = calls.get(key);
      if (!call) {
        call = { kind: "call", index: items.length, id: newId("fc"), callId: String(part.id ?? newId("call")), name: String(part.function?.name ?? ""), args: "" };
        calls.set(key, call);
        items.push(call);
        events.push({ type: "response.output_item.added", output_index: call.index, item: { id: call.id, type: "function_call", status: "in_progress", call_id: call.callId, name: call.name, arguments: "" } });
      } else if (part.function?.name && !call.name) call.name = String(part.function.name);
      const piece = part.function?.arguments;
      if (typeof piece === "string" && piece) {
        call.args += piece;
        outputChars += piece.length;
        events.push({ type: "response.function_call_arguments.delta", item_id: call.id, output_index: call.index, delta: piece });
      }
    }
    if (choice?.finish_reason) finish = choice.finish_reason;
    return events;
  }

  const doneItem = (entry) => (entry.kind === "message"
    ? { id: entry.id, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", annotations: [], logprobs: [], text: entry.text }] }
    : { id: entry.id, type: "function_call", status: "completed", call_id: entry.callId, name: entry.name, arguments: entry.args });

  function close() {
    if (finished) return [];
    finished = true;
    const events = head();
    const output = [];
    for (const entry of items) {
      const item = doneItem(entry);
      if (entry.kind === "message") {
        events.push({ type: "response.output_text.done", item_id: entry.id, output_index: entry.index, content_index: 0, text: entry.text });
        events.push({ type: "response.content_part.done", item_id: entry.id, output_index: entry.index, content_index: 0, part: item.content[0] });
      } else events.push({ type: "response.function_call_arguments.done", item_id: entry.id, output_index: entry.index, arguments: entry.args });
      events.push({ type: "response.output_item.done", output_index: entry.index, item });
      output.push(item);
    }
    const failed = FAILED_FINISH[finish];
    const status = failed ? "failed" : finish === "length" ? "incomplete" : "completed";
    const response = {
      id: responseId, object: "response", created_at: Math.floor(Date.now() / 1000), status, model, output, usage: publicUsage(usage),
      ...(failed ? { error: { code: failed, message: `model stopped: ${finish}` } } : {}),
      ...(status === "incomplete" ? { incomplete_details: { reason: INCOMPLETE_REASON } } : {}),
    };
    events.push({ type: `response.${status}`, response });
    return events;
  }

  /** Ошибка посреди потока: части ответа не закрываются (их не исполнять), ход — failed. */
  function fail(kind) {
    if (finished) return [];
    finished = true;
    failedKind = kind;
    const e = cloudErrorOf(kind);
    return [...head(), { type: "response.failed", response: { id: responseId, object: "response", status: "failed", model, output: [], usage: publicUsage(usage), error: { code: "server_error", message: e.message } } }];
  }

  function block(raw) {
    const data = raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
    if (!data) return [];
    if (data.trim() === "[DONE]") return close();
    let chunk;
    try { chunk = JSON.parse(data); } catch { return []; }
    return isObject(chunk) ? onChunk(chunk) : [];
  }

  return {
    push(text) {
      buffer = (buffer + text).replace(/\r\n/g, "\n");
      const parts = buffer.split("\n\n");
      buffer = parts.pop();
      if (buffer.length > maxBlockBytes) throw new ChatTranslateError("upstream stream block is too large");
      return parts.flatMap((p) => (finished ? [] : block(p)));
    },
    /** Поток закончился. complete — пришёл весь (иначе события конца не нужны: шлюз пошлёт failed). */
    end(complete = true) {
      const rest = buffer.trim() && !finished ? block(buffer) : [];
      buffer = "";
      return complete ? [...rest, ...close()] : rest;
    },
    get usage() { return usage; },
    get finish() { return finish; },
    get finished() { return finished; },
    get outputChars() { return outputChars; },
    /** Вид ошибки, пришедшей посреди потока, или null. */
    get failedKind() { return failedKind; },
  };
}

// --- ошибки поставщика -----------------------------------------------------------------------
//
// Ответ поставщика с ошибкой не уходит в Codex своим кодом: 401 Codex счёл бы отказом ключа
// шлюза (мост тогда берёт новый ключ шлюза), 429 — лимитом подписки. Шлюз отвечает своим видом
// ошибки liver_cloud_<вид>; мост узнаёт его в тексте ошибки хода и говорит человеку на языке
// панели (codex.cloud.error.<вид>). Текст поставщика — только первые 200 знаков и только для
// 400/422 (там он объясняет, что не так с запросом).

export const CLOUD_ERROR_KINDS = Object.freeze(["key", "balance", "rate", "busy", "server", "request", "unreachable", "cap", "timeout", "no_key", "consent"]);

/** Код поставщика → { status, type, message } для Codex. */
export function cloudError(status, upstreamMessage = "") {
  const kind = status === 401 || status === 403 ? "key"
    : status === 402 ? "balance"
      : status === 429 ? "rate"
        : status === 503 ? "busy"
          : status === 400 || status === 422 ? "request"
            : status === 408 || status === 504 ? "timeout" : "server";
  return cloudErrorOf(kind, kind === "request" ? String(upstreamMessage ?? "").slice(0, 200) : "", status);
}

const CLOUD_MESSAGES = {
  key: "the cloud provider rejected the API key",
  balance: "the cloud provider account has no balance left",
  rate: "the cloud provider asks to slow down (rate limit)",
  busy: "the cloud provider is overloaded",
  server: "the cloud provider failed",
  request: "the cloud provider rejected the request",
  unreachable: "the cloud provider is unreachable",
  cap: "the daily spending limit of this agent is reached",
  timeout: "the cloud provider did not answer in time",
  no_key: "no API key is saved for the cloud provider",
  consent: "the owner has not allowed this agent to use the cloud provider",
};

/**
 * Ошибка в самом потоке ({ message, type, code }) → вид. Код — HTTP-статусом, если он есть;
 * иначе по типу и тексту. Перегрузку проверяем раньше денег: insufficient_system_resource —
 * это занятые серверы, а не пустой счёт.
 */
export function streamErrorKind(error) {
  const status = Number(error?.status ?? error?.code);
  if (Number.isInteger(status) && status >= 400 && status < 600) return cloudError(status).kind;
  const text = `${error?.type ?? ""} ${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  if (/system_resource|overload|server is busy|unavailable/.test(text)) return "busy";
  if (/auth|api key|api_key/.test(text)) return "key";
  if (/balance|insufficient|quota|payment/.test(text)) return "balance";
  if (/rate|too many/.test(text)) return "rate";
  if (/timeout|timed out/.test(text)) return "timeout";
  return "server";
}

/** Ошибка по виду: тип liver_cloud_<вид> — по нему мост выбирает текст для человека. */
export function cloudErrorOf(kind, detail = "", upstreamStatus = null) {
  const k = CLOUD_ERROR_KINDS.includes(kind) ? kind : "server";
  return {
    status: k === "request" ? 400 : 502,
    type: `liver_cloud_${k}`,
    message: `liver_cloud_${k}: ${CLOUD_MESSAGES[k]}${upstreamStatus ? ` (${upstreamStatus})` : ""}${detail ? `: ${detail}` : ""}`,
    kind: k,
  };
}

/** Вид облачной ошибки в тексте ошибки хода (его покажет мост) или null. */
export function cloudErrorKind(text) {
  const m = /liver_cloud_([a-z_]+)/.exec(String(text ?? ""));
  return m && CLOUD_ERROR_KINDS.includes(m[1]) ? m[1] : null;
}
