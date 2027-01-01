// Шлюз моделей (console-core/model-gateway/, docs/АРХИТЕКТУРА.md, «Шлюз моделей»): перевод
// запросов Codex для llama-server и обратно, защита, очередь, сроки, повторы на прогреве.
// Модель — поддельный llama-server (tests/fixtures/fake-llama.mjs): без видеокарты и весов,
// на любой системе. Запросы — node:http, а не fetch: fetch сам ставит Sec-Fetch-Mode, как
// браузер, и шлюз его справедливо отвергает.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { createModelGateway, newGatewayKey, RESPONSES_PATH, TURN_CLASS_PATH } from "../console-core/model-gateway/index.mjs";
import { IMAGE_NOTE, PLAIN_FINAL_NOTE, createSseRewriter, prepareRequest, transformEvent, unwrapFinal, wrapFinal } from "../console-core/model-gateway/transform.mjs";
import { createQueue } from "../console-core/model-gateway/queue.mjs";
import { createLocalAnswer } from "../console-core/model-gateway/answer-local.mjs";
import { foreignReason } from "../console-core/model-gateway/http-io.mjs";
import { createDeadline } from "../console-core/model-gateway/responses.mjs";
import { createTurnClasses } from "../console-core/model-gateway/turn-class.mjs";
import { saysLoading } from "../console-core/model-gateway/upstream.mjs";
import { MODEL_PATH, startFakeLlama } from "./fixtures/fake-llama.mjs";
import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { startPanelTools } from "../codex-bridge/panel-tools.mjs";

const SCHEMA = { type: "json_schema", name: "codex_output_schema", strict: true, schema: { type: "object", properties: { message: { type: "string" }, format: { type: "string" }, files: { type: "array", items: { type: "string" } } }, required: ["message", "format", "files"], additionalProperties: false } };
const PANEL = { type: "namespace", name: "mcp__panel", description: "panel tools", tools: [
  { type: "function", name: "PanelTimers", description: "Timers", strict: false, parameters: { type: "object", properties: { action: { type: "string" } }, required: ["action"] } },
  { type: "function", name: "AgentMessage", description: "Mail", strict: false, parameters: { type: "object", properties: { to: { type: "string" } } } },
] };
const EXEC = { type: "function", name: "exec_command", description: "Run", strict: false, parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } };
const userMsg = (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });

/** Запрос, каким его шлёт Codex 0.179 при ходе моста (поля — из журнала спайка 2). */
const codexRequest = (input, extra = {}) => ({
  model: "local-model", stream: true, input, tools: [EXEC, PANEL, { type: "web_search", external_web_access: false }],
  tool_choice: "auto", parallel_tool_calls: true, reasoning: { effort: "low", summary: "detailed" }, store: false,
  include: ["reasoning.encrypted_content"], prompt_cache_key: "thread-1", text: { format: SCHEMA }, client_metadata: { turn_id: "t1" }, ...extra,
});

function request(port, { method = "POST", path = RESPONSES_PATH, headers = {}, body, raw } = {}) {
  return new Promise((resolve, reject) => {
    const payload = raw ?? (body === undefined ? null : Buffer.from(JSON.stringify(body)));
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}), ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

/** Ждать условия, но не вечно: сломанный шлюз должен давать красный тест, а не зависание. */
async function until(condition, ms = 5000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("условие не наступило за отведённое время");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const sse = (text) => text.split("\n\n").filter((b) => b.includes("data:")).map((b) => JSON.parse(b.split("\n").find((l) => l.startsWith("data:")).slice(5)));

async function setup(t, { gateway = {}, fake = {}, agents = null } = {}) {
  const upstreamKey = newGatewayKey();
  const keys = agents ?? { a: newGatewayKey(), b: newGatewayKey() };
  const llama = await startFakeLlama({ apiKey: upstreamKey, ...fake });
  const events = [];
  const gw = createModelGateway({ upstream: llama.url, upstreamKey, agents: keys, model: "qwen-test", log: (e) => events.push(e), ...gateway });
  const { port } = await gw.listen();
  t.after(async () => { await gw.close(); await llama.close(); });
  const call = (body, { key = keys.a, headers = {}, ...rest } = {}) => request(port, { body, headers: { authorization: `Bearer ${key}`, accept: "text/event-stream", ...headers }, ...rest });
  return { gw, llama, port, keys, upstreamKey, events, call };
}

// --- перевод запроса -----------------------------------------------------------------------

test("запрос: схема снята, инструменты развёрнуты, лишнее убрано, вывод ограничен", () => {
  const input = codexRequest([
    { type: "message", role: "developer", content: [{ type: "input_text", text: "role" }] },
    userMsg("Привет"),
    { type: "reasoning", encrypted_content: "opaque", summary: [] },
    { type: "function_call", namespace: "mcp__panel", name: "PanelTimers", arguments: "{\"action\":\"list\"}", call_id: "c1" },
    { type: "function_call_output", call_id: "c1", output: "[]" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "{\"message\":\"Готово\",\"format\":\"text\",\"files\":[]}" }] },
  ], { max_output_tokens: 4096 });
  const frozen = structuredClone(input);
  const { body, ctx } = prepareRequest(input, { maxOutputTokens: 1024, model: "qwen-test" });
  assert.deepEqual(input, frozen, "вход не меняется");
  assert.equal(body.text, undefined, "json_schema снят");
  assert.equal(ctx.wrap, true);
  for (const field of ["store", "include", "reasoning", "client_metadata"]) assert.ok(!(field in body), field);
  assert.equal(body.model, "qwen-test");
  assert.deepEqual(body.tools.map((t) => [t.type, t.name]), [["function", "exec_command"], ["function", "mcp__panel__PanelTimers"], ["function", "mcp__panel__AgentMessage"]]);
  assert.equal(ctx.droppedTools, 1, "web_search убран");
  assert.deepEqual(ctx.names.get("mcp__panel__PanelTimers"), { namespace: "mcp__panel", name: "PanelTimers" });
  assert.ok(!body.input.some((i) => i.type === "reasoning"), "зашифрованные рассуждения убраны");
  const call = body.input.find((i) => i.type === "function_call");
  assert.equal(call.name, "mcp__panel__PanelTimers");
  assert.ok(!("namespace" in call));
  assert.equal(body.input.find((i) => i.role === "assistant").content[0].text, "Готово", "прошлый ответ — модели текстом, не JSON");
  assert.deepEqual(body.input.at(-1), { type: "message", role: "developer", content: [{ type: "input_text", text: PLAIN_FINAL_NOTE }] });
  assert.ok(!JSON.stringify(body).includes("json_schema"));
  assert.equal(body.max_output_tokens, 1024);
  assert.equal(prepareRequest({ input: "x" }).body.max_output_tokens, 1024, "без своего предела — предел шлюза");
  assert.equal(prepareRequest({ input: "x", max_output_tokens: 50 }).body.max_output_tokens, 50, "меньший предел запроса остаётся");
  assert.deepEqual(prepareRequest({ input: "x" }).body.input, [userMsg("x")], "строка input — сообщением");
});

test("запрос: схема без инструментов тоже снимается; без схемы — ни заметки, ни обёртки", () => {
  const withSchema = prepareRequest({ input: [userMsg("x")], text: { format: SCHEMA, verbosity: "low" } });
  assert.equal(withSchema.ctx.wrap, true);
  assert.deepEqual(withSchema.body.text, { verbosity: "low" });
  const plain = prepareRequest({ input: [userMsg("x")], tools: [EXEC] });
  assert.equal(plain.ctx.wrap, false);
  assert.equal(plain.body.input.length, 1);
  const onlyBuiltIn = prepareRequest({ input: [userMsg("x")], tools: [{ type: "web_search" }], tool_choice: "auto" });
  assert.ok(!("tools" in onlyBuiltIn.body) && !("tool_choice" in onlyBuiltIn.body), "пустой список инструментов не шлётся");
  const choice = prepareRequest({ input: "x", tools: [PANEL], tool_choice: { type: "function", namespace: "mcp__panel", name: "PanelTimers" } });
  assert.deepEqual(choice.body.tool_choice, { type: "function", name: "mcp__panel__PanelTimers" });
});

test("запрос: до llama-server доходят только поля из белого списка", () => {
  const { body } = prepareRequest({ input: "x", max_output_tokens: 10, n_predict: 100000, max_tokens: 100000, id_slot: 0, lora: [{ id: 0, scale: 1 }], grammar: "root ::= x", samplers: ["top_k"], cache_prompt: false, json_schema: {}, temperature: 0.2, text: { verbosity: "low", format: { type: "text" } } });
  assert.deepEqual(Object.keys(body).sort(), ["input", "max_output_tokens", "temperature", "text"]);
  assert.deepEqual(body.text, { verbosity: "low" });
  assert.equal(body.max_output_tokens, 10);
});

test("запрос: картинка — пометкой для модели без зрения, как есть — со зрением", () => {
  const input = { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "что тут?" }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }] }] };
  const blind = prepareRequest(input);
  assert.deepEqual(blind.body.input[0].content[1], { type: "input_text", text: IMAGE_NOTE });
  assert.equal(blind.ctx.images, 1);
  assert.equal(prepareRequest(input, { vision: true }).body.input[0].content[1].type, "input_image");
});

test("запрос: развёрнутое имя совпало с обычной функцией — отказ, а не путаница", () => {
  const clash = { type: "function", name: "mcp__panel__PanelTimers", parameters: { type: "object" } };
  assert.throws(() => prepareRequest({ input: "x", tools: [PANEL, clash] }), /collision/);
  const ns = (name, inner) => ({ type: "namespace", name, tools: [{ type: "function", name: inner, parameters: { type: "object" } }] });
  assert.throws(() => prepareRequest({ input: "x", tools: [ns("a__b", "c"), ns("a", "b__c")] }), /collision/, "две группы — в одно имя");
  assert.throws(() => prepareRequest([]), /JSON object/);
  assert.throws(() => prepareRequest({ input: 5 }), /input/);
});

// --- перевод ответа ------------------------------------------------------------------------

test("финал: обычный текст заворачивается в {message, format, files}; JSON модели — нормализуется", () => {
  const plain = wrapFinal("  Привет, «мир»\n\"кавычки\" и \\ ");
  assert.equal(plain.plain, true);
  assert.deepEqual(JSON.parse(plain.text), { message: "Привет, «мир»\n\"кавычки\" и \\", format: "text", files: [] });
  assert.deepEqual(JSON.parse(wrapFinal("```json\n{\"message\":\"ok\",\"format\":\"markdownv2\",\"files\":[\"/a.txt\",3]}\n```").text), { message: "ok", format: "markdownv2", files: [] }, "пути файлов от модели не проходят: файл — только инструментом");
  assert.equal(wrapFinal("{\"message\":\"ok\",\"format\":\"text\",\"files\":[]}").plain, false);
  // Чужой JSON — это текст ответа, а не обёртка.
  assert.deepEqual(JSON.parse(wrapFinal("{\"a\":1}").text), { message: "{\"a\":1}", format: "text", files: [] });
  assert.deepEqual(JSON.parse(wrapFinal("{\"message\":\"x\",\"evil\":1}").text).message, "{\"message\":\"x\",\"evil\":1}");
  assert.equal(unwrapFinal(wrapFinal("туда и обратно").text), "туда и обратно");
  assert.equal(unwrapFinal("просто текст"), "просто текст");
  assert.equal(unwrapFinal("{\"message\":\"файл\",\"format\":\"text\",\"files\":[\"/x.pdf\"]}"), "файл");
});

test("поток: дельты текста не идут, финал обёрнут, имена инструментов собраны обратно, блоки — через любые границы", () => {
  const { ctx } = prepareRequest(codexRequest([userMsg("x")]), { model: "qwen-test" });
  const msg = { type: "message", role: "assistant", id: "m1", status: "completed", content: [{ type: "output_text", text: "Привет" }] };
  const call = { type: "function_call", id: "f1", call_id: "c1", name: "mcp__panel__PanelTimers", arguments: "{}" };
  const events = [
    { type: "response.created", response: { id: "r", model: MODEL_PATH } },
    { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
    { type: "response.output_item.done", output_index: 0, item: call },
    { type: "response.output_item.added", output_index: 1, item: { ...msg, content: [] } },
    { type: "response.output_text.delta", item_id: "m1", delta: "При" },
    { type: "response.output_text.delta", item_id: "m1", delta: "вет" },
    { type: "response.output_text.done", item_id: "m1", text: "Привет" },
    { type: "response.content_part.done", item_id: "m1", part: { type: "output_text", text: "Привет" } },
    { type: "response.output_item.done", output_index: 1, item: msg },
    { type: "response.completed", response: { id: "r", model: MODEL_PATH, output: [call, msg] } },
  ];
  const stream = events.map((e) => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join("") + "data: [DONE]\n\n";
  const counters = { plain: 0, json: 0 };
  const rewriter = createSseRewriter(ctx, counters);
  let out = "";
  for (const ch of stream) out += rewriter.push(ch); // по одному знаку
  out += rewriter.end();
  assert.ok(out.endsWith("data: [DONE]\n\n"), "не-JSON блок проходит как есть");
  const got = sse(out.replace("data: [DONE]\n\n", ""));
  assert.deepEqual(got.map((e) => e.type), events.map((e) => e.type).filter((type) => type !== "response.output_text.delta"));
  const wrapped = JSON.stringify({ message: "Привет", format: "text", files: [] });
  assert.equal(got.find((e) => e.type === "response.output_item.done" && e.item.type === "message").item.content[0].text, wrapped);
  assert.equal(got.find((e) => e.type === "response.output_text.done").text, wrapped);
  assert.equal(got.find((e) => e.type === "response.content_part.done").part.text, wrapped);
  const done = got.find((e) => e.type === "response.completed").response;
  assert.equal(done.output[1].content[0].text, wrapped, "в итоговом ответе — тот же текст, обёрнут один раз");
  assert.deepEqual([done.output[0].namespace, done.output[0].name], ["mcp__panel", "PanelTimers"]);
  for (const e of got.filter((x) => x.item?.type === "function_call")) assert.deepEqual([e.item.namespace, e.item.name], ["mcp__panel", "PanelTimers"]);
  assert.equal(got[0].response.model, "qwen-test", "путь к файлу модели наружу не идёт");
  assert.ok(!out.includes(MODEL_PATH));
  assert.deepEqual(counters, { plain: 1, json: 0 }, "финал посчитан один раз");
  assert.match(out, /^event: response\.created\ndata: /, "строка event: сохраняется");
});

test("поток: пока дельты снимаются, Codex получает комментарий SSE не чаще срока", () => {
  const { ctx } = prepareRequest(codexRequest([userMsg("x")]));
  const delta = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "a" })}\n\n`;
  const often = createSseRewriter(ctx, null, { keepaliveMs: 0 });
  assert.equal(often.push(delta + delta), ": keepalive\n\n: keepalive\n\n");
  const rare = createSseRewriter(ctx, null, { keepaliveMs: 60_000 });
  assert.equal(rare.push(delta.repeat(5)), "", "не чаще keepaliveMs");
  assert.throws(() => createSseRewriter(ctx, null, { maxBlockBytes: 10 }).push("data: ".padEnd(50, "x")), /too large/);
});

test("поток без схемы: текст и дельты идут как есть", () => {
  const { ctx } = prepareRequest({ input: "x", tools: [EXEC] });
  const delta = { type: "response.output_text.delta", delta: "hi" };
  assert.deepEqual(transformEvent(structuredClone(delta), ctx), delta);
  const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] };
  assert.equal(transformEvent({ type: "response.output_item.done", item }, ctx).item.content[0].text, "hi");
});

// --- через сеть: настоящий HTTP, поддельный llama-server ------------------------------------

test("негатив-контроль: llama-server без шлюза отвечает 400 на схему вместе с инструментами", async (t) => {
  const key = newGatewayKey();
  const llama = await startFakeLlama({ apiKey: key });
  t.after(() => llama.close());
  const direct = await request(llama.port, { body: codexRequest([userMsg("x")]), headers: { authorization: `Bearer ${key}` } });
  assert.equal(direct.status, 400);
  assert.match(direct.text, /Cannot use response_format or json_schema with tools/);
  const cors = await request(llama.port, { method: "OPTIONS", headers: { origin: "http://evil.example" } });
  assert.equal(cors.headers["access-control-allow-origin"], "http://evil.example", "CORS отражает чужой Origin — поэтому Origin сверяет шлюз");
});

test("ход моста: 200 вместо 400, текст модели доходит обёрнутым, модель видит плоские функции и заметку", async (t) => {
  const { call, llama, gw } = await setup(t, { fake: { script: () => ({ text: "Привет! Заказов сегодня 3 🌷" }) } });
  const res = await call(codexRequest([userMsg("Сколько заказов?")]));
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers["content-type"], /text\/event-stream/);
  assert.equal(res.headers["access-control-allow-origin"], undefined, "CORS-заголовков нет");
  const events = sse(res.text);
  assert.ok(!events.some((e) => e.type === "response.output_text.delta"));
  const final = events.find((e) => e.type === "response.output_item.done").item.content[0].text;
  assert.deepEqual(JSON.parse(final), { message: "Привет! Заказов сегодня 3 🌷", format: "text", files: [] });
  assert.equal(events.at(-1).type, "response.completed");
  assert.equal(events.at(-1).response.model, "qwen-test");
  const seen = llama.requests[0];
  assert.equal(seen.text, undefined);
  assert.equal(seen.max_output_tokens, 1024);
  assert.deepEqual(seen.tools.map((x) => x.name), ["exec_command", "mcp__panel__PanelTimers", "mcp__panel__AgentMessage"]);
  assert.equal(llama.state.namespaceSkipped, 0, "до модели доходят все инструменты");
  assert.equal(seen.input.at(-1).content[0].text, PLAIN_FINAL_NOTE);
  const status = gw.status();
  assert.equal(status.schemaStripped, 1);
  assert.equal(status.plainFinals, 1);
  assert.equal(status.completed, 1);
});

test("вызов инструмента туда и обратно: Codex получает namespace+name, модель — плоское имя в истории", async (t) => {
  const { call, llama } = await setup(t, { fake: { script: (body, n) => n === 1 ? { call: { name: "mcp__panel__PanelTimers", arguments: "{\"action\":\"list\"}" } } : { text: "Таймеров нет." } } });
  const first = sse((await call(codexRequest([userMsg("Покажи таймеры")]))).text);
  const done = first.find((e) => e.type === "response.output_item.done").item;
  assert.deepEqual([done.type, done.namespace, done.name, done.arguments], ["function_call", "mcp__panel", "PanelTimers", "{\"action\":\"list\"}"]);
  assert.equal(first.find((e) => e.type === "response.output_item.added").item.namespace, "mcp__panel");
  assert.equal(first.find((e) => e.type === "response.completed").response.output[0].name, "PanelTimers");
  assert.ok(first.some((e) => e.type === "response.function_call_arguments.delta"), "дельты аргументов идут");
  // Следующий запрос Codex несёт вызов в истории так, как получил: с namespace.
  const history = [userMsg("Покажи таймеры"), { type: "function_call", namespace: done.namespace, name: done.name, arguments: done.arguments, call_id: done.call_id }, { type: "function_call_output", call_id: done.call_id, output: "[]" }];
  const second = sse((await call(codexRequest(history))).text);
  const sent = llama.requests[1].input.find((i) => i.type === "function_call");
  assert.equal(sent.name, "mcp__panel__PanelTimers");
  assert.ok(!("namespace" in sent));
  assert.equal(JSON.parse(second.find((e) => e.type === "response.output_item.done").item.content[0].text).message, "Таймеров нет.");
});

test("ответ без потока: JSON переводится так же", async (t) => {
  const { call } = await setup(t, { fake: { script: () => ({ text: "ок" }) } });
  const res = await call(codexRequest([userMsg("x")], { stream: false }), { headers: { accept: "application/json" } });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.text);
  assert.equal(body.model, "qwen-test");
  assert.deepEqual(JSON.parse(body.output[0].content[0].text), { message: "ок", format: "text", files: [] });
});

test("ошибка модели доходит до Codex кодом; в здоровье — только вид и код, без текста", async (t) => {
  const { call, gw } = await setup(t, { fake: { script: () => ({ status: 400, error: { code: 400, message: "the request exceeds the available context size", type: "exceed_context_size_error" } }) } });
  const res = await call(codexRequest([userMsg("секретный-текст-владельца")]));
  assert.equal(res.status, 400);
  assert.equal(JSON.parse(res.text).error.type, "exceed_context_size_error");
  const { lastError } = gw.status();
  assert.deepEqual(Object.keys(lastError).sort(), ["at", "kind", "status"]);
  assert.deepEqual([lastError.kind, lastError.status], ["upstream_status", 400]);
});

// --- защита --------------------------------------------------------------------------------

test("Host, Origin и браузер: отказ до модели и без CORS", async (t) => {
  const { port, keys, llama, call } = await setup(t);
  const auth = { authorization: `Bearer ${keys.a}` };
  const body = codexRequest([userMsg("x")]);
  for (const headers of [
    { host: `evil.example:${port}` }, { host: `127.0.0.1.evil.example:${port}` }, { host: "127.0.0.1" }, { host: `127.0.0.1:${port + 1}` },
    { origin: "http://evil.example" }, { origin: `http://127.0.0.1:${port}` }, { origin: "null" }, { referer: "http://evil.example/" },
    { "sec-fetch-site": "cross-site" }, { "sec-fetch-mode": "cors" },
  ]) {
    const res = await request(port, { body, headers: { ...auth, ...headers } });
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.equal(res.headers["access-control-allow-origin"], undefined);
  }
  const preflight = await request(port, { method: "OPTIONS", headers: { origin: "http://evil.example", "access-control-request-method": "POST" } });
  assert.equal(preflight.status, 403);
  assert.equal(preflight.headers["access-control-allow-origin"], undefined);
  assert.equal((await request(port, { body, headers: { ...auth, host: `localhost:${port}` } })).status, 200, "localhost:<порт> — свой");
  assert.equal(llama.state.hits, 1, "отвергнутые до модели не дошли");
  assert.equal((await call(body)).status, 200);
});

test("ключи: без ключа, чужой, ключ движка — 401; ключ одного агента не говорит за другого", async (t) => {
  const { port, keys, upstreamKey, llama, call, events, gw } = await setup(t);
  const body = codexRequest([userMsg("x")]);
  for (const authorization of [undefined, "", "Bearer", `Bearer ${newGatewayKey()}`, `Bearer ${upstreamKey}`, `Basic ${keys.a}`, `Bearer ${keys.a}x`, `Bearer ${keys.a.slice(0, -1)}`, keys.a]) {
    const res = await request(port, { body, headers: authorization === undefined ? {} : { authorization } });
    assert.equal(res.status, 401, String(authorization).slice(0, 12));
  }
  assert.equal(llama.state.hits, 0);
  assert.equal((await call(body, { key: keys.b })).status, 200);
  assert.equal(events.find((e) => e.event === "request").agent, "b", "запрос записан на владельца ключа");
  // Модели шлюз предъявляет свой ключ, ключ агента дальше не идёт.
  assert.equal(llama.state.seenHeaders[0].authorization, `Bearer ${upstreamKey}`);
  assert.ok(!JSON.stringify(llama.state.seenHeaders).includes(keys.b));
  // Класс хода ставит только сам агент своим ключом.
  assert.equal((await request(port, { path: TURN_CLASS_PATH, body: { class: "dm" }, headers: { authorization: `Bearer ${keys.b}` } })).status, 204);
  assert.equal((await request(port, { path: TURN_CLASS_PATH, body: { class: "dm" } })).status, 401);
  assert.equal((await request(port, { path: TURN_CLASS_PATH, body: { class: "vip" }, headers: { authorization: `Bearer ${keys.a}` } })).status, 400);
  // Смена ключей на ходу: старый ключ больше не пускает.
  const fresh = newGatewayKey();
  gw.setAgents({ a: fresh });
  assert.equal((await call(body, { key: keys.a })).status, 401);
  assert.equal((await call(body, { key: fresh })).status, 200);
});

test("через шлюз нет ничего, кроме POST /v1/responses", async (t) => {
  const { port, keys, llama } = await setup(t);
  const auth = { authorization: `Bearer ${keys.a}` };
  for (const [method, path] of [["GET", "/props"], ["GET", "/slots"], ["GET", "/metrics"], ["GET", "/health"], ["GET", "/v1/models"], ["POST", "/v1/chat/completions"], ["POST", "/completion"], ["GET", RESPONSES_PATH], ["POST", "/v1/responses/../props"]]) {
    assert.equal((await request(port, { method, path, headers: auth, body: method === "POST" ? {} : undefined })).status, 404, `${method} ${path}`);
  }
  assert.equal(llama.state.hits, 0);
});

test("ключи проверяются при создании; адрес модели — только loopback", () => {
  const upstreamKey = newGatewayKey();
  const base = { upstream: "http://127.0.0.1:1", upstreamKey, agents: { a: newGatewayKey() } };
  assert.ok(createModelGateway(base));
  assert.throws(() => createModelGateway({ ...base, upstreamKey: "short" }), /upstreamKey/);
  assert.throws(() => createModelGateway({ ...base, agents: { a: "short" } }), /agent a/);
  assert.throws(() => createModelGateway({ ...base, agents: { a: `${"x".repeat(31)} y` } }), /agent a/);
  const same = newGatewayKey();
  assert.throws(() => createModelGateway({ ...base, agents: { a: same, b: same } }), /share/);
  assert.throws(() => createModelGateway({ ...base, agents: { a: upstreamKey } }), /upstream key/);
  for (const upstream of ["http://192.168.1.5:8080", "https://127.0.0.1:1", "http://example.com"]) assert.throws(() => createModelGateway({ ...base, upstream }), /loopback/);
  assert.match(newGatewayKey(), /^[A-Za-z0-9_-]{43}$/);
});

test("размер тела: больше предела — 413 до модели, и по Content-Length, и потоком", async (t) => {
  const { port, keys, llama, call } = await setup(t, { gateway: { maxBodyBytes: 2048 } });
  const big = codexRequest([userMsg("я".repeat(3000))]);
  const declared = await call(big);
  assert.equal(declared.status, 413);
  const chunked = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: RESPONSES_PATH, headers: { authorization: `Bearer ${keys.a}`, "content-type": "application/json", "transfer-encoding": "chunked" } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", (e) => (e.code === "ECONNRESET" || e.code === "EPIPE" ? resolve("reset") : reject(e)));
    for (let i = 0; i < 10; i++) req.write("x".repeat(500));
    req.end();
  });
  assert.ok(chunked === 413 || chunked === "reset", String(chunked));
  assert.equal(llama.state.hits, 0);
  assert.equal((await call(codexRequest([userMsg("мало")]))).status, 200);
  assert.equal((await call(undefined, { raw: Buffer.from("{не json") })).status, 400);
});

// --- очередь -------------------------------------------------------------------------------

test("очередь: личка владельца — первой, остальные по порядку; места не больше concurrency", async () => {
  const q = createQueue({ concurrency: 1, maxWaiting: 8, waitTimeoutMs: 5000 });
  const order = [];
  const first = await q.acquire();
  // Каждый, получив место, записывается и сразу отпускает его следующему.
  const waits = [["other-1", "other"], ["other-2", "other"], ["dm-1", "dm"], ["other-3", "other"], ["dm-2", "dm"]]
    .map(([name, cls]) => q.acquire({ cls }).then((release) => { order.push(name); assert.equal(q.running, 1); release(); }));
  assert.deepEqual([q.running, q.waiting, q.waitingDm], [1, 5, 2]);
  first();
  await Promise.all(waits);
  assert.deepEqual(order, ["dm-1", "dm-2", "other-1", "other-2", "other-3"]);
});

test("очередь: полная — отказ сразу; ожидание дольше срока — отказ; отменённый уходит из очереди", async () => {
  const q = createQueue({ concurrency: 1, maxWaiting: 1, waitTimeoutMs: 100 });
  const hold = await q.acquire();
  const waiting = q.acquire();
  await assert.rejects(q.acquire(), (e) => e.kind === "full");
  await assert.rejects(waiting, (e) => e.kind === "timeout");
  const abort = new AbortController();
  const cancelled = q.acquire({ signal: abort.signal });
  abort.abort();
  await assert.rejects(cancelled, (e) => e.kind === "aborted");
  assert.equal(q.waiting, 0);
  hold();
  const two = createQueue({ concurrency: 2 });
  const [x, y] = await Promise.all([two.acquire(), two.acquire()]);
  assert.equal(two.running, 2, "два места — два запроса сразу");
  x(); y();
  assert.equal(two.running, 0);
  assert.throws(() => createQueue({ concurrency: 0 }), /concurrency/);
});

test("очередь через шлюз: пока модель занята, личка обгоняет пришедших раньше", async (t) => {
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  const { call, keys, llama, gw, port } = await setup(t, { agents: { a: newGatewayKey(), b: newGatewayKey(), c: newGatewayKey() }, fake: { script: async (body, n) => { if (n === 1) await gate; return { text: body.input[0].content[0].text }; } } });
  assert.equal((await request(port, { path: TURN_CLASS_PATH, body: { class: "dm" }, headers: { authorization: `Bearer ${keys.c}` } })).status, 204);
  const busy = call(codexRequest([userMsg("first")]), { key: keys.a });
  await until(() => llama.state.hits >= 1);
  const later = call(codexRequest([userMsg("other")]), { key: keys.b });
  await until(() => gw.status().waiting >= 1);
  const dm = call(codexRequest([userMsg("dm")]), { key: keys.c });
  await until(() => gw.status().waiting >= 2);
  assert.deepEqual([gw.status().running, gw.status().waiting, gw.status().waitingDm], [1, 2, 1]);
  releaseFirst();
  await Promise.all([busy, later, dm]);
  assert.deepEqual(llama.requests.map((r) => r.input[0].content[0].text), ["first", "dm", "other"]);
});

test("очередь через шлюз: класс хода — у потока (заголовок thread-id): ходы чатов одного агента идут разом, личка — первой", async (t) => {
  // «Сессия на чат» у моста Codex: у агента a два потока, личка владельца — поток T-DM.
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  const { call, keys, llama, gw, port, events } = await setup(t, { fake: { script: async (body, n) => { if (n === 1) await gate; return { text: body.input[0].content[0].text }; } } });
  const mark = (body) => request(port, { path: TURN_CLASS_PATH, body, headers: { authorization: `Bearer ${keys.a}` } });
  assert.equal((await mark({ class: "dm", thread: "T-DM" })).status, 204);
  assert.equal((await mark({ class: "other", thread: "T-GUEST" })).status, 204);
  assert.equal((await mark({ class: "dm", thread: "../x" })).status, 400, "поток — только номер");
  const busy = call(codexRequest([userMsg("first")]), { key: keys.b });
  await until(() => llama.state.hits >= 1);
  const guest = call(codexRequest([userMsg("guest")]), { headers: { "thread-id": "T-GUEST" } });
  await until(() => gw.status().waiting >= 1);
  const dm = call(codexRequest([userMsg("dm")]), { headers: { "thread-id": "T-DM" } });
  await until(() => gw.status().waiting >= 2);
  assert.equal(gw.status().waitingDm, 1, "отметка гостя не сняла отметку лички того же агента");
  releaseFirst();
  await Promise.all([busy, guest, dm]);
  assert.deepEqual(llama.requests.map((r) => r.input[0].content[0].text), ["first", "dm", "guest"]);
  const byThread = events.filter((e) => e.event === "request" && e.agent === "a").map((e) => e.cls).sort();
  assert.deepEqual(byThread, ["dm", "other"]);
  // Поток без своей отметки — по отметке агента (общий режим, прежние мосты).
  gw.setTurnClass("a", "dm");
  gw.setTurnClass("a", "other", "T-OTHER");
  await call(codexRequest([userMsg("plain")]), { headers: { "thread-id": "T-NEW" } });
  await call(codexRequest([userMsg("own")]), { headers: { "thread-id": "T-OTHER" } });
  assert.deepEqual(events.filter((e) => e.event === "request" && e.agent === "a").slice(-2).map((e) => e.cls), ["dm", "other"]);
  assert.throws(() => gw.setTurnClass("a", "dm", "a b"), /thread/);
});

test("очередь через шлюз: отметка лички истекает", async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { call, keys, llama, gw } = await setup(t, { gateway: { turnClassTtlMs: 50 }, fake: { script: async (body, n) => { if (n === 1) await gate; return { text: "ok" }; } } });
  gw.setTurnClass("b", "dm");
  await new Promise((r) => setTimeout(r, 100));
  const busy = call(codexRequest([userMsg("x")]));
  await until(() => llama.state.hits >= 1);
  const later = call(codexRequest([userMsg("y")]), { key: keys.b });
  await until(() => gw.status().waiting >= 1);
  assert.equal(gw.status().waitingDm, 0, "истёкшая отметка — снова по порядку");
  release();
  await Promise.all([busy, later]);
  assert.throws(() => gw.setTurnClass("b", "vip"), /class/);
});

test("очередь через шлюз: переполнена — 503 с Retry-After, модель не трогается", async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { call, llama } = await setup(t, { gateway: { maxWaiting: 0 }, fake: { script: async () => { await gate; return { text: "ok" }; } } });
  const busy = call(codexRequest([userMsg("x")]));
  await until(() => llama.state.hits >= 1);
  const rejected = await call(codexRequest([userMsg("y")]));
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers["retry-after"], "10");
  assert.equal(JSON.parse(rejected.text).error.type, "model_busy");
  release();
  assert.equal((await busy).status, 200);
  assert.equal(llama.state.hits, 1);
});

// --- сроки ---------------------------------------------------------------------------------

test("сроки: модель молчит — 504; поток замер — response.failed; место в очереди освобождается", async (t) => {
  const { call, gw, llama } = await setup(t, { gateway: { idleTimeoutMs: 200 }, fake: { script: (body) => {
    const text = body.input[0].content[0].text;
    return text === "hang" ? { hang: true } : text === "stall" ? { stallAfter: 3 } : text === "break" ? { breakAfter: 5 } : { text: "ok" };
  } } });
  const hang = await call(codexRequest([userMsg("hang")]));
  assert.equal(hang.status, 504);
  assert.equal(JSON.parse(hang.text).error.type, "timeout");
  const stall = await call(codexRequest([userMsg("stall")]));
  assert.equal(stall.status, 200);
  const last = sse(stall.text).at(-1);
  assert.equal(last.type, "response.failed");
  assert.equal(last.response.error.code, "timeout");
  const broken = sse((await call(codexRequest([userMsg("break")]))).text).at(-1);
  assert.equal(broken.type, "response.failed", "обрыв потока — явная ошибка, а не тихий конец");
  assert.equal(broken.response.error.code, "server_error");
  assert.equal((await call(codexRequest([userMsg("fine")]))).status, 200, "после сбоев шлюз работает");
  const status = gw.status();
  assert.equal(status.timeouts, 2);
  assert.deepEqual([status.running, status.waiting], [0, 0]);
  assert.equal(llama.state.hits, 4, "повторов сбойных запросов нет");
});

test("сроки: общий предел запроса режет и говорливую модель", async (t) => {
  const { call } = await setup(t, { gateway: { totalTimeoutMs: 150, idleTimeoutMs: 5000 }, fake: { script: () => ({ hang: true }) } });
  assert.equal((await call(codexRequest([userMsg("x")]))).status, 504);
});

test("Codex ушёл (ход прерван) — запрос к модели обрывается, место свободно", async (t) => {
  const { port, keys, llama, gw } = await setup(t, { fake: { script: () => ({ hang: true }) } });
  const req = http.request({ host: "127.0.0.1", port, method: "POST", path: RESPONSES_PATH, headers: { authorization: `Bearer ${keys.a}`, "content-type": "application/json" } });
  req.on("error", () => {});
  req.end(JSON.stringify(codexRequest([userMsg("x")])));
  await until(() => llama.state.hits >= 1);
  assert.equal(gw.status().running, 1);
  req.destroy();
  await until(() => gw.status().running === 0);
});

// --- прогрев -------------------------------------------------------------------------------

// Закрытый порт модели берётся, когда шлюз уже слушает: иначе система могла бы отдать шлюзу
// только что освобождённый порт, и он звал бы сам себя (ответ 401 вместо отказа соединения).
const NO_MODEL = "http://127.0.0.1:9";
async function freePort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test("прогрев: порт модели ещё закрыт — шлюз ждёт и доводит запрос; повторы считаются", async (t) => {
  const upstreamKey = newGatewayKey();
  const key = newGatewayKey();
  const gw = createModelGateway({ upstream: NO_MODEL, upstreamKey, agents: { a: key }, warmupRetryMs: 50, warmupMaxMs: 5000 });
  const { port } = await gw.listen();
  const llamaPort = await freePort();
  gw.setUpstream(`http://127.0.0.1:${llamaPort}`);
  let llama = null;
  t.after(async () => { await gw.close(); await llama?.close(); });
  const pending = request(port, { body: codexRequest([userMsg("x")]), headers: { authorization: `Bearer ${key}` } });
  await new Promise((r) => setTimeout(r, 300));
  llama = await startFakeLlama({ apiKey: upstreamKey, port: llamaPort, script: () => ({ text: "проснулась" }) });
  const res = await pending;
  assert.equal(res.status, 200, res.text);
  assert.ok(gw.status().warmupRetries >= 2);
  assert.equal(gw.status().upstreamReady, true);
});

test("прогрев: 503 «Loading model» — повтор; другие ошибки — без повтора", async (t) => {
  const { call, llama, gw } = await setup(t, { gateway: { warmupRetryMs: 20 }, fake: { loadingRequests: 2, script: () => ({ text: "ok" }) } });
  assert.equal((await call(codexRequest([userMsg("x")]))).status, 200);
  assert.equal(llama.state.hits, 3);
  assert.equal(gw.status().warmupRetries, 2);
  llama.setScript(() => ({ status: 503, error: { code: 503, message: "server busy", type: "server_error" } }));
  assert.equal((await call(codexRequest([userMsg("x")]))).status, 503);
  llama.setScript(() => ({ status: 500, error: { code: 500, message: "boom", type: "server_error" } }));
  assert.equal((await call(codexRequest([userMsg("x")]))).status, 500);
  assert.equal(llama.state.hits, 5, "ошибка после прогрева не повторяется");
});

test("прогрев: предел ожидания — 503 с Retry-After, без бесконечных повторов", async (t) => {
  const key = newGatewayKey();
  const gw = createModelGateway({ upstream: NO_MODEL, upstreamKey: newGatewayKey(), agents: { a: key }, warmupRetryMs: 50, warmupMaxMs: 300 });
  const { port } = await gw.listen();
  gw.setUpstream(`http://127.0.0.1:${await freePort()}`);
  t.after(() => gw.close());
  const started = Date.now();
  const res = await request(port, { body: codexRequest([userMsg("x")]), headers: { authorization: `Bearer ${key}` } });
  assert.equal(res.status, 503);
  assert.equal(res.headers["retry-after"], "5");
  assert.equal(JSON.parse(res.text).error.type, "model_unavailable");
  assert.ok(Date.now() - started < 2000);
  const status = gw.status();
  assert.ok(status.warmupRetries >= 3 && status.warmupRetries <= 6, String(status.warmupRetries));
  assert.equal(status.lastError.kind, "warmup_refused");
  assert.equal(status.upstreamReady, false);
});

test("прогрев: модель перезапустили между запросами — соединение прежней не берётся; не соединиться — ждём, чем бы отказ ни был", async (t) => {
  // Отвечает на первый запрос соединения, на следующий в нём же — обрыв, как от умершей модели.
  let connections = 0;
  const reply = JSON.stringify({ id: "r", object: "response", status: "completed", output: [] });
  const model = net.createServer((socket) => {
    connections++;
    let served = false;
    let seen = "";
    socket.on("error", () => {});
    socket.on("data", (data) => {
      if (served) { socket.resetAndDestroy(); return; }
      seen += data;
      const [head, body] = seen.split("\r\n\r\n");
      if (body === undefined || Buffer.byteLength(body) < Number(/content-length: (\d+)/i.exec(head)[1])) return;
      served = true;
      socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(reply)}\r\n\r\n${reply}`);
    });
  });
  await new Promise((r) => model.listen(0, "127.0.0.1", r));
  const target = model.address().port;
  const key = newGatewayKey();
  const gw = createModelGateway({ upstream: `http://127.0.0.1:${target}`, upstreamKey: newGatewayKey(), agents: { a: key }, warmupRetryMs: 20, warmupMaxMs: 5000 });
  const { port } = await gw.listen();
  const connect = net.Socket.prototype.connect;
  t.after(async () => { net.Socket.prototype.connect = connect; await gw.close(); await new Promise((r) => model.close(r)); });
  const ask = async () => (await request(port, { body: codexRequest([userMsg("x")]), headers: { authorization: `Bearer ${key}` } })).status;
  assert.deepEqual([await ask(), await ask(), connections, gw.status().warmupRetries], [200, 200, 2, 0]);

  // Порт закрывается: Windows отвечает не только ECONNREFUSED.
  let refusals = 2;
  net.Socket.prototype.connect = function (...args) {
    const to = [args].flat(2).find((arg) => arg && typeof arg === "object" && "port" in arg);
    if (Number(to?.port) !== target || refusals-- <= 0) return connect.apply(this, args);
    setImmediate(() => this.destroy(Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET", syscall: "connect" })));
    return this;
  };
  assert.deepEqual([await ask(), gw.status().warmupRetries], [200, 2]);
});

// --- журнал без содержимого ----------------------------------------------------------------

// --- решения модулей без сети ---------------------------------------------------------------

test("свой запрос или чужой: Host ровно этого порта, без заголовков браузера", () => {
  for (const host of ["127.0.0.1:8123", "localhost:8123", "LOCALHOST:8123"]) assert.equal(foreignReason({ host }, 8123), null, host);
  for (const host of [undefined, "", "127.0.0.1", "127.0.0.1:8124", "evil.example:8123"]) assert.equal(foreignReason({ host }, 8123), "host", String(host));
  for (const name of ["origin", "referer", "sec-fetch-mode", "sec-fetch-site"]) assert.equal(foreignReason({ host: "127.0.0.1:8123", [name]: "" }, 8123), "origin", name);
});

test("класс хода: отметка потока важнее отметки агента, истекает, чужих агентов забывают", () => {
  const classes = createTurnClasses({ ttlMs: 100 });
  classes.note("a", "dm", null, 0);
  classes.note("a", "other", "t1", 0);
  assert.equal(classes.of("a", "t1", 50), "other", "у потока — своя");
  assert.equal(classes.of("a", "t2", 50), "dm", "нет отметки потока — отметка агента");
  assert.equal(classes.of("b", null, 50), "other");
  assert.equal(classes.of("a", null, 100), "other", "истекла");
  classes.note("b", "dm", "t1", 50);
  classes.keepOnly((id) => id === "b");
  assert.equal(classes.of("a", null, 60), "other", "агента больше нет");
  assert.equal(classes.of("b", "t1", 60), "dm");
});

test("прогрев: «Loading model» узнаётся по виду ошибки или словам, остальное — обычная ошибка", () => {
  assert.equal(saysLoading('{"error":{"type":"unavailable_error","message":"x"}}'), true);
  assert.equal(saysLoading('{"error":{"message":"Loading model"}}'), true);
  for (const text of ['{"error":{"message":"busy"}}', "{}", "null", "<html>"]) assert.equal(saysLoading(text), false, text);
});

test("срок запроса: чем оборван — Codex ушёл или время вышло; после clear срок не срабатывает", async () => {
  const left = new AbortController();
  const calm = createDeadline({ abort: left, idleMs: 60_000, totalMs: 60_000, onTimeout: () => assert.fail("срок снят") });
  assert.equal(calm.cut, null);
  left.abort();
  assert.equal(calm.cut, "cancelled");
  calm.clear();
  const abort = new AbortController();
  let timeouts = 0;
  const late = createDeadline({ abort, idleMs: 1, totalMs: 60_000, onTimeout: () => { timeouts++; } });
  await new Promise((resolve) => abort.signal.addEventListener("abort", resolve, { once: true }));
  assert.equal(late.cut, "timeout", "обрыв по сроку — не уход Codex");
  assert.equal(timeouts, 1);
  late.clear();
});

test("поток модели не разобрать — response.failed, даже если ответ пришёл целиком", async () => {
  const up = Object.assign(new PassThrough(), { statusCode: 200, headers: { "content-type": "text/event-stream" }, complete: true });
  const errors = [];
  const local = createLocalAnswer({
    opts: { keepaliveMs: 10_000 }, stats: { plainFinals: 0, jsonFinals: 0 }, noteError: (kind) => errors.push(kind), log: () => {},
    upstream: { callModel: async () => ({ response: up }) },
  });
  let text = "";
  const res = { writeHead() {}, write(chunk) { text += chunk; }, end() {} };
  const answered = local.answer({ res, agentId: "a", body: { stream: true }, ctx: {}, payload: Buffer.alloc(0), abort: new AbortController(), deadline: { touch() {}, cut: null }, bytesOut: 0 });
  up.end("x".repeat(5 * 1024 * 1024)); // блок без конца, больше предела разбора
  assert.equal(await answered, "error");
  assert.deepEqual(errors, ["stream_broken"]);
  assert.deepEqual(sse(text).map((e) => e.type), ["response.failed"]);
  assert.ok(text.length < 1000, "сломанный блок Codex не уходит");
});

test("журнал и здоровье: ни текста, ни инструментов, ни ключей", async (t) => {
  const CANARY = "КАНАРЕЙКА-7f3a";
  const output = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  const methods = ["log", "info", "warn", "error", "debug"];
  const saved = methods.map((m) => console[m]);
  t.after(() => { process.stdout.write = write; process.stderr.write = writeErr; methods.forEach((m, i) => { console[m] = saved[i]; }); });
  const { call, events, gw, keys, upstreamKey, llama } = await setup(t, { fake: { script: (body, n) => n === 1 ? { text: `${CANARY} ответ` } : n === 2 ? { call: { name: "mcp__panel__AgentMessage", arguments: `{"to":"${CANARY}"}` } } : { status: 400, error: { code: 400, message: `bad ${CANARY}`, type: "invalid_request_error" } } } });
  process.stdout.write = (chunk, ...rest) => { output.push(String(chunk)); return write(chunk, ...rest); };
  process.stderr.write = (chunk, ...rest) => { output.push(String(chunk)); return writeErr(chunk, ...rest); };
  for (const m of methods) console[m] = (...args) => { output.push(args.join(" ")); };
  const tools = [{ ...EXEC, description: CANARY }, PANEL];
  for (let i = 0; i < 3; i++) await call(codexRequest([userMsg(`${CANARY} вопрос`)], { tools }));
  await call(codexRequest([userMsg(CANARY)]), { key: "wrong-key-canary-7f3a-0000000000000000" });
  const logged = JSON.stringify(events) + output.join("") + JSON.stringify(gw.status());
  assert.ok(events.length >= 4, "события есть");
  for (const secret of [CANARY, "canary-7f3a", keys.a, keys.b, upstreamKey, MODEL_PATH]) assert.ok(!logged.includes(secret), "в журнале нет содержимого и ключей");
  assert.equal(llama.requests.length, 3);
});

// --- сквозной: настоящий Codex моста → шлюз → поддельный llama-server -----------------------
// Провайдер задаётся ключами -c, как его задаст мост (этап 4), CODEX_HOME — временный, сети и
// входа нет. Инструмент панели — настоящий MCP моста (panel-tools.mjs). Без шлюза этот ход
// получил бы 400 (схема вместе с инструментами), а вызов PanelTimers не дошёл бы до моста.

const codex = bundledCodexPath();
const OUTPUT_SCHEMA = { type: "object", properties: { message: { type: "string" }, format: { type: "string", enum: ["text", "markdownv2"] }, files: { type: "array", items: { type: "string" }, maxItems: 10 } }, required: ["message", "format", "files"], additionalProperties: false };

test("настоящий Codex: ход с outputSchema и инструментом панели проходит через шлюз", { skip: existsSync(codex) ? false : "нет Codex моста (npm ci в codex-bridge)", timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "model-gateway-e2e-"));
  const home = join(root, "codex-home");
  const cwd = join(root, "work");
  mkdirSync(home);
  mkdirSync(cwd);
  const upstreamKey = newGatewayKey();
  const agentKey = newGatewayKey();
  const llama = await startFakeLlama({ apiKey: upstreamKey, script: (body, n) => {
    if (n === 1) {
      assert.ok(body.tools.some((x) => x.name === "mcp__panel__PanelTimers"), "инструмент панели — плоской функцией");
      return { call: { name: "mcp__panel__PanelTimers", arguments: "{\"action\":\"list\"}" } };
    }
    return { text: "Таймеров нет." };
  } });
  const gw = createModelGateway({ upstream: llama.url, upstreamKey, agents: { helper: agentKey }, model: "qwen-test", keepaliveMs: 0 });
  const { url } = await gw.listen();
  const calls = [];
  const panel = await startPanelTools({ stateDir: join(root, "state"), log: { error() {}, log() {}, warn() {} },
    tools: [{ name: "PanelTimers", description: "Timers of the panel.", inputSchema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] } }],
    call: async (tool, args) => { calls.push({ tool, args }); return { success: true, text: "[]" }; } });
  const provider = [
    'model_provider="local"', 'model_providers.local.name="local"', `model_providers.local.base_url="${url}"`, 'model_providers.local.wire_api="responses"',
    'model_providers.local.env_key="LIVER_LOCAL_KEY"', "model_providers.local.request_max_retries=0", "model_providers.local.stream_max_retries=1",
    "model_context_window=32768", 'model_reasoning_summary="none"', 'web_search="disabled"', "check_for_update_on_startup=false",
  ].flatMap((value) => ["-c", value]);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/TOKEN|SECRET|KEY|^CODEX|^OPENAI/i.test(name))), CODEX_HOME: home, LIVER_LOCAL_KEY: agentKey };
  const child = spawn(codex, ["app-server", ...provider], { cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const exited = new Promise((done) => child.once("exit", done));
  const pending = new Map();
  const items = [];
  let turnDone = null;
  let next = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method === "item/completed") items.push(m.params.item);
    if (m.method === "turn/completed") turnDone?.(m.params.turn);
    if (m.id === undefined || m.method) return;
    const entry = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) entry?.fail(new Error(JSON.stringify(m.error))); else entry?.done(m.result);
  });
  const request = (method, params) => new Promise((done, fail) => { pending.set(++next, { done, fail }); child.stdin.write(`${JSON.stringify({ id: next, method, params })}\n`); });
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5000);
    await exited;
    clearTimeout(timer);
    await panel.close();
    await gw.close();
    await llama.close();
    try { removeTestDir(root); } catch { /* Windows отпускает файлы не сразу */ }
  });

  await request("initialize", { clientInfo: { name: "test", version: "1" }, capabilities: { experimentalApi: true } });
  child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
  const { thread } = await request("thread/start", { model: "qwen-test", cwd, approvalPolicy: "never", sandbox: "read-only", developerInstructions: "Ты помощник.", config: panel.config });
  const finished = new Promise((done) => { turnDone = done; });
  await request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "Покажи таймеры", text_elements: [] }], outputSchema: OUTPUT_SCHEMA });
  const turn = await finished;
  assert.equal(turn.status, "completed", JSON.stringify(turn.error ?? null));
  assert.deepEqual(calls, [{ tool: "PanelTimers", args: { action: "list" } }], "вызов собран обратно и исполнен мостом");
  const answer = items.filter((i) => i.type === "agentMessage").at(-1);
  assert.deepEqual(JSON.parse(answer.text), { message: "Таймеров нет.", format: "text", files: [] }, "ответ — по схеме моста");
  assert.equal(llama.requests.length, 2, "Codex не повторял запросы");
  for (const body of llama.requests) {
    assert.ok(!JSON.stringify(body).includes("json_schema"), "схема до модели не дошла");
    assert.ok(body.max_output_tokens <= 1024);
  }
  assert.ok(llama.requests[1].input.some((i) => i.type === "function_call" && i.name === "mcp__panel__PanelTimers" && !i.namespace), "в истории — плоское имя");
  assert.ok(llama.state.seenHeaders.every((h) => h.authorization === `Bearer ${upstreamKey}`));
  assert.equal(gw.status().schemaStripped, 2);
});
