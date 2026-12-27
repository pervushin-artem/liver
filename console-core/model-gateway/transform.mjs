// Перевод запросов Codex для llama-server и ответов llama-server для Codex (OpenAI Responses
// с обеих сторон). Чистые функции, без сети: их проверяет tests/test-model-gateway.mjs.
//
// Что и почему (спайк 2, docs/АРХИТЕКТУРА.md, «Шлюз моделей»):
// - outputSchema моста приходит как text.format = json_schema. Вместе с инструментами
//   llama-server отвечает 400, а JSON «по просьбе» слабая модель ломает в каждом четвёртом
//   ответе. Поэтому схему снимаем, модель отвечает обычным текстом, а шлюз сам заворачивает
//   его в {message, format, files} — ровно то, что мост ждёт по своей схеме. Дельты текста
//   при этом не пересылаются: иначе они разошлись бы с итогом.
// - Инструменты MCP Codex шлёт группами (type: "namespace", например mcp__panel), а
//   llama-server такие пропускает молча. Разворачиваем их в плоские функции
//   <группа>__<имя> и в ответе собираем обратно в {namespace, name}.
// - Встроенные инструменты OpenAI (web_search, image_generation, freeform) и зашифрованные
//   рассуждения llama-server не понимает — убираем. Картинки модели без зрения заменяются
//   текстовой пометкой.
// - Вывод одного запроса ограничен (max_output_tokens), путь к файлу модели в поле model
//   ответа заменяется на id модели.

export const NAMESPACE_SEPARATOR = "__";

/** Заметка модели в конце запроса, у которого снята схема: ответ — обычным текстом. */
export const PLAIN_FINAL_NOTE = "Final answer (when you do not call a tool): plain text for the user. Do not wrap it in JSON or code fences; the panel delivers it as is.";
/** Чем заменяется картинка для модели без зрения. */
export const IMAGE_NOTE = "[image: this model cannot see images]";

// До llama-server доходят только эти поля: остальное (store, include, reasoning, client_metadata
// Codex, а также поля самого llama-server — n_predict, max_tokens, id_slot, lora, grammar,
// samplers…) отбрасывается. Иначе предел вывода обходился бы n_predict, а id_slot выбивал бы
// кэш чужого агента.
const ALLOWED_FIELDS = new Set(["model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls", "stream", "max_output_tokens", "temperature", "top_p", "text"]);
const ALLOWED_TEXT_FIELDS = new Set(["verbosity"]);
const DROPPED_INPUT_TYPES = new Set(["reasoning", "web_search_call", "image_generation_call"]);

export class GatewayRequestError extends Error {
  constructor(message) { super(message); this.name = "GatewayRequestError"; }
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Функции Codex, которые модели панели не нужны: ресурсы MCP (у сервера panel их нет) и вопрос
 * владельцу формой (мост его отклоняет: в Telegram её не показать). Это ≈ 650 токенов промпта
 * на каждом запросе слабой модели (спайк 2), поэтому шлюз их убирает.
 */
export const DROPPED_FUNCTIONS = Object.freeze(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", "message_user__request_user_input"]);

/**
 * Готовит тело запроса Codex для llama-server. Вход не меняется.
 * @returns {{ body: object, ctx: { names: Map<string,{namespace:string,name:string}>, wrap: boolean, model: string|null, droppedTools: number, images: number } }}
 */
export function prepareRequest(input, { maxOutputTokens = 1024, model = null, vision = false, finalNote = PLAIN_FINAL_NOTE } = {}) {
  if (!isObject(input)) throw new GatewayRequestError("request body must be a JSON object");
  const body = structuredClone(input);
  const ctx = { names: new Map(), wrap: false, model, droppedTools: 0, images: 0 };
  for (const field of Object.keys(body)) if (!ALLOWED_FIELDS.has(field)) delete body[field];
  if (model) body.model = model;

  // Инструменты: группы — в плоские функции, всё, что не функция, — прочь.
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw new GatewayRequestError("tools must be an array");
    const flat = [];
    const plain = new Set();
    for (const tool of body.tools) {
      if (tool?.type === "namespace" && typeof tool.name === "string") {
        for (const inner of tool.tools ?? []) {
          if (inner?.type !== "function" || typeof inner.name !== "string") { ctx.droppedTools++; continue; }
          const name = `${tool.name}${NAMESPACE_SEPARATOR}${inner.name}`;
          if (ctx.names.has(name)) throw new GatewayRequestError("tool name collision after flattening namespaces");
          ctx.names.set(name, { namespace: tool.name, name: inner.name });
          flat.push({ ...inner, name });
        }
      } else if (tool?.type === "function" && typeof tool.name === "string") {
        plain.add(tool.name);
        flat.push(tool);
      } else ctx.droppedTools++;
    }
    // Плоское имя совпало с обычной функцией — ответ нельзя было бы разобрать однозначно.
    for (const name of ctx.names.keys()) if (plain.has(name)) throw new GatewayRequestError("tool name collision after flattening namespaces");
    const kept = flat.filter((tool) => !DROPPED_FUNCTIONS.includes(tool.name));
    ctx.droppedTools += flat.length - kept.length;
    flat.length = 0;
    flat.push(...kept);
    if (flat.length) body.tools = flat; else { delete body.tools; delete body.tool_choice; delete body.parallel_tool_calls; }
  }
  if (isObject(body.tool_choice) && typeof body.tool_choice.namespace === "string") {
    const { namespace, ...rest } = body.tool_choice;
    body.tool_choice = { ...rest, name: `${namespace}${NAMESPACE_SEPARATOR}${rest.name}` };
  }

  // Схема ответа: снимаем всегда — модель JSON не пишет, его собирает шлюз.
  if (isObject(body.text) && isObject(body.text.format) && body.text.format.type === "json_schema") {
    delete body.text.format;
    if (!Object.keys(body.text).length) delete body.text;
    ctx.wrap = true;
  }
  if (isObject(body.text)) {
    for (const field of Object.keys(body.text)) if (!ALLOWED_TEXT_FIELDS.has(field)) delete body.text[field];
    if (!Object.keys(body.text).length) delete body.text;
  } else delete body.text;

  // Вход: история вызовов — плоскими именами, свои обёртки — обратно в текст.
  if (typeof body.input === "string") body.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: body.input }] }];
  if (body.input !== undefined && !Array.isArray(body.input)) throw new GatewayRequestError("input must be a string or an array");
  const items = [];
  for (const item of body.input ?? []) {
    if (!isObject(item)) throw new GatewayRequestError("input items must be objects");
    if (DROPPED_INPUT_TYPES.has(item.type)) continue;
    if ((item.type === "function_call") && typeof item.namespace === "string") {
      const { namespace, ...rest } = item;
      items.push({ ...rest, name: `${namespace}${NAMESPACE_SEPARATOR}${rest.name}` });
      continue;
    }
    if (item.type === "message" || (item.role && item.type === undefined)) {
      if (Array.isArray(item.content)) {
        item.content = item.content.map((part) => {
          if (item.role === "assistant" && part?.type === "output_text" && typeof part.text === "string") return { ...part, text: unwrapFinal(part.text) };
          if (part?.type === "input_image" && !vision) { ctx.images++; return { type: "input_text", text: IMAGE_NOTE }; }
          return part;
        });
      }
    }
    items.push(item);
  }
  if (ctx.wrap && finalNote) items.push({ type: "message", role: "developer", content: [{ type: "input_text", text: finalNote }] });
  if (body.input !== undefined || items.length) body.input = items;

  const cap = Math.max(1, Math.floor(maxOutputTokens));
  const asked = Number(body.max_output_tokens);
  body.max_output_tokens = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), cap) : cap;
  return { body, ctx };
}

/** Текст, который мост получит как ответ по своей схеме. JSON с message, если модель
 *  всё же ответила им, проходит (нормализованным), остальное — как обычный текст.
 *  files всегда пуст: файл в Telegram уходит только инструментом TelegramFileReply, со
 *  своими проверками, а не списком путей, который слабую модель легко заставить написать. */
export function wrapFinal(text) {
  const raw = String(text ?? "");
  const parsed = parseWrapper(raw);
  if (parsed) return { text: JSON.stringify({ ...parsed, files: [] }), plain: false };
  return { text: JSON.stringify({ message: raw.trim(), format: "text", files: [] }), plain: true };
}

function parseWrapper(raw) {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  if (!trimmed.startsWith("{")) return null;
  let value;
  try { value = JSON.parse(trimmed); } catch { return null; }
  if (!isObject(value) || typeof value.message !== "string") return null;
  if (Object.keys(value).some((key) => !["message", "format", "files"].includes(key))) return null;
  return {
    message: value.message,
    format: value.format === "markdownv2" ? "markdownv2" : "text",
    files: Array.isArray(value.files) ? value.files.filter((f) => typeof f === "string").slice(0, 10) : [],
  };
}

/** Прошлые ответы в истории — модели обычным текстом: она не должна учиться писать JSON. */
export function unwrapFinal(text) {
  const parsed = parseWrapper(String(text));
  if (!parsed) return text;
  return parsed.message;
}

/** Обратная сборка имён и обёртка текста — по месту, во всём дереве события/ответа. */
function restore(node, ctx, counters) {
  if (Array.isArray(node)) { for (const v of node) restore(v, ctx, counters); return; }
  if (!isObject(node)) return;
  if (node.type === "function_call" && typeof node.name === "string" && ctx.names.has(node.name)) {
    const { namespace, name } = ctx.names.get(node.name);
    node.namespace = namespace;
    node.name = name;
  }
  if (ctx.wrap && node.type === "message" && node.role === "assistant" && Array.isArray(node.content)) {
    for (const part of node.content) if (part?.type === "output_text") wrapPart(part, counters);
    return;
  }
  for (const value of Object.values(node)) if (value && typeof value === "object") restore(value, ctx, counters);
}

function wrapPart(part, counters) {
  const { text, plain } = wrapFinal(part.text);
  part.text = text;
  if (counters) counters[plain ? "plain" : "json"]++;
}

/**
 * Одно событие потока llama-server → для Codex. null — событие не пересылать.
 * counters (необязательно) — сколько финалов обёрнуто из текста / пришло JSON.
 */
export function transformEvent(event, ctx, counters = null) {
  if (!isObject(event)) return event;
  if (ctx.wrap && event.type === "response.output_text.delta") return null;
  if (ctx.wrap && event.type === "response.output_text.done" && typeof event.text === "string") event.text = wrapFinal(event.text).text;
  if (ctx.wrap && event.type === "response.content_part.done" && event.part?.type === "output_text") wrapPart(event.part, null);
  // Финал считаем один раз — по output_item.done; в response.completed тот же текст ещё раз.
  restore(event, ctx, event.type === "response.output_item.done" ? counters : null);
  if (ctx.model && isObject(event.response) && "model" in event.response) event.response.model = ctx.model;
  return event;
}

/** Ответ без потока (stream: false). */
export function transformResponse(response, ctx, counters = null) {
  if (!isObject(response)) return response;
  restore(response, ctx, counters);
  if (ctx.model && "model" in response) response.model = ctx.model;
  return response;
}

/**
 * Разбор потока SSE по блокам. push(текст) → готовые блоки для Codex; end() — остаток.
 * Блок с одним data-JSON переводится; прочее (комментарии, [DONE]) идёт как есть.
 */
export function createSseRewriter(ctx, counters = null, { keepaliveMs = 10_000, maxBlockBytes = 4 * 1024 * 1024 } = {}) {
  let buffer = "";
  let lastSent = Date.now();
  const block = (raw) => {
    const lines = raw.split("\n");
    const data = lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
    if (!data.length) return raw + "\n\n";
    let event;
    try { event = JSON.parse(data.join("\n")); } catch { return raw + "\n\n"; }
    const out = transformEvent(event, ctx, counters);
    if (out === null) {
      // Снятые дельты — это тишина для Codex на всё время генерации ответа (на CPU — минуты):
      // комментарий SSE держит его срок ожидания потока, в события он не попадает.
      if (Date.now() - lastSent < keepaliveMs) return "";
      lastSent = Date.now();
      return ": keepalive\n\n";
    }
    lastSent = Date.now();
    return [...lines.filter((l) => !l.startsWith("data:")), `data: ${JSON.stringify(out)}`].join("\n") + "\n\n";
  };
  return {
    push(chunk) {
      // \r и \n могут прийти разными кусками: склеиваем, потом нормализуем.
      buffer = (buffer + chunk).replace(/\r\n/g, "\n");
      const parts = buffer.split("\n\n");
      buffer = parts.pop();
      if (buffer.length > maxBlockBytes) throw new GatewayRequestError("model stream block is too large");
      return parts.filter((p) => p.length).map(block).join("");
    },
    end() {
      const rest = buffer.trim() ? block(buffer.replace(/\n+$/, "")) : "";
      buffer = "";
      return rest;
    },
  };
}
