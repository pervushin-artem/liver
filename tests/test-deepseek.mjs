// DeepSeek через шлюз моделей (docs/АРХИТЕКТУРА.md, «DeepSeek»): перевод Responses ⇄
// chat/completions (текст, вызовы инструментов туда и обратно, поток, ошибки), цена, ключ
// (хранение, нигде не утекает), согласие владельца, строка таблицы движков, демон со вторым
// шлюзом, API веб-панели и сквозной ход настоящего Codex → шлюз → поддельный DeepSeek. Сети
// нет: «DeepSeek» — tests/fixtures/fake-deepseek.mjs на 127.0.0.1.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { createModelGateway, newGatewayKey } from "../console-core/model-gateway/index.mjs";
import { prepareRequest, transformEvent } from "../console-core/model-gateway/transform.mjs";
import {
  chatToResponse, cloudError, cloudErrorKind, createChatStreamTranslator, responsesToChat, usageOf,
} from "../console-core/model-gateway/chat-completions.mjs";
import {
  costOf, deepseekAgentModel, deepseekKeyPath, deepseekSettings, enableDeepseek, forgetDeepseekAgent, hasDeepseekKey, isPeak,
  openDeepseekKey, readDeepseekCatalog, recordDeepseekConsent, removeDeepseekKey, writeDeepseekKey,
} from "../console-core/deepseek.mjs";
import { ENGINE_TABLE, engineOf } from "../console-core/engines.mjs";
import { modelIssue } from "../console-core/config.mjs";
import { configFile, controlRequest, issueAgentKey, modelServerStatus, modelServerWanted, readConfig, stopModelServer } from "../console-core/model-server/index.mjs";
import { runDaemon } from "../console-core/model-server/daemon.mjs";
import { gatewayAgentModel } from "../console-core/provision.mjs";
import { localAppServerArgs, readLocalGateway } from "../codex-bridge/local-model.mjs";
import { bundledCodexPath } from "../codex-bridge/codex-binary.mjs";
import { startPanelTools } from "../codex-bridge/panel-tools.mjs";
import { translator } from "../console-core/i18n.mjs";
import { startFakeDeepseek } from "./fixtures/fake-deepseek.mjs";

// Ключ собирается на ходу: литерал «sk-…» в репозитории ловит проверка личных данных.
const KEY = `sk-${"fakecanary"}${randomBytes(16).toString("hex")}`;
const SCHEMA = { type: "json_schema", name: "codex_output_schema", strict: true, schema: { type: "object", properties: { message: { type: "string" }, format: { type: "string" }, files: { type: "array", items: { type: "string" } } }, required: ["message", "format", "files"], additionalProperties: false } };
const PANEL = { type: "namespace", name: "mcp__panel", description: "panel tools", tools: [
  { type: "function", name: "PanelTimers", description: "Timers", strict: false, parameters: { type: "object", properties: { action: { type: "string" } }, required: ["action"] } },
] };
const EXEC = { type: "function", name: "exec_command", description: "Run", strict: false, parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } };
const userMsg = (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const codexRequest = (input, extra = {}) => ({
  model: "deepseek-flash", stream: true, input, instructions: "Base prompt.", tools: [EXEC, PANEL, { type: "web_search" }], tool_choice: "auto", parallel_tool_calls: true,
  reasoning: { effort: "low" }, store: false, include: ["reasoning.encrypted_content"], text: { format: SCHEMA }, ...extra,
});
const sse = (text) => text.split("\n\n").filter((b) => b.includes("data:")).map((b) => JSON.parse(b.split("\n").find((l) => l.startsWith("data:")).slice(5)));
const sseChunks = (chunks) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("");
const tr = { ru: translator("ru"), en: translator("en") };

function request(port, { method = "POST", path = "/v1/responses", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}), ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

// --- перевод запроса --------------------------------------------------------------------------

test("запрос: системные тексты, история с вызовом инструмента, инструменты chat, размышление выключено", () => {
  const input = codexRequest([
    { type: "message", role: "developer", content: [{ type: "input_text", text: "role" }] },
    userMsg("Покажи таймеры"),
    { type: "reasoning", summary: [], encrypted_content: "xxx" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "{\"message\":\"Смотрю\",\"format\":\"text\",\"files\":[]}" }] },
    { type: "function_call", namespace: "mcp__panel", name: "PanelTimers", call_id: "call_1", arguments: "{\"action\":\"list\"}" },
    { type: "function_call_output", call_id: "call_1", output: "[]" },
    { type: "function_call", name: "exec_command", call_id: "call_2", arguments: "{}" }, // прерван: ответа нет
  ]);
  const { body } = prepareRequest(input, { model: "deepseek-flash", maxOutputTokens: 8192 });
  const chat = responsesToChat(body, { model: "deepseek-flash" });
  assert.equal(chat.model, "deepseek-flash");
  assert.deepEqual(chat.thinking, { type: "disabled" }, "размышление выключено: reasoning_content не нужно возвращать");
  assert.deepEqual(chat.stream_options, { include_usage: true });
  assert.equal(chat.max_tokens, 8192);
  assert.equal(chat.messages[0].role, "system");
  assert.equal(chat.messages[0].content, "Base prompt.");
  assert.deepEqual(chat.messages[1], { role: "system", content: "role" });
  assert.deepEqual(chat.messages[2], { role: "user", content: "Покажи таймеры" });
  const assistant = chat.messages[3];
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.content, "Смотрю", "прошлый ответ — обычным текстом, без обёртки");
  assert.deepEqual(assistant.tool_calls, [{ id: "call_1", type: "function", function: { name: "mcp__panel__PanelTimers", arguments: "{\"action\":\"list\"}" } }]);
  assert.deepEqual(chat.messages[4], { role: "tool", tool_call_id: "call_1", content: "[]" });
  assert.equal(chat.messages[5].tool_calls[0].id, "call_2");
  assert.equal(chat.messages[6].role, "tool", "прерванный вызов получает ответ-заглушку — иначе 400");
  assert.match(chat.messages[6].content, /no result/);
  assert.equal(chat.messages.at(-1).role, "system", "заметка «финал — обычным текстом» в конце");
  assert.deepEqual(chat.tools.map((t) => t.function.name), ["exec_command", "mcp__panel__PanelTimers"], "встроенные инструменты OpenAI сняты, группы — плоскими");
  assert.ok(chat.tools.every((t) => t.type === "function" && t.function.parameters && !("strict" in t.function)));
  assert.equal(chat.tool_choice, "auto");
  for (const field of ["input", "include", "store", "reasoning", "text", "parallel_tool_calls", "response_format"]) assert.ok(!(field in chat), field);
  // Ответ инструмента без своего вызова — текстом пользователя, а не сообщением tool.
  const orphan = responsesToChat({ input: [userMsg("x"), { type: "function_call_output", call_id: "nope", output: "r" }] });
  assert.deepEqual(orphan.messages.at(-1), { role: "user", content: "[tool result]\nr" });
});

// --- перевод ответа ---------------------------------------------------------------------------

test("поток: текстовые дельты → события Responses, usage с кэшем, completed", () => {
  const raw = sseChunks([
    { choices: [{ index: 0, delta: { role: "assistant", content: "" } }], usage: null },
    { choices: [{ index: 0, delta: { content: "При" } }], usage: null },
    { choices: [{ index: 0, delta: { content: "вет" } }], usage: null },
    { choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_cache_hit_tokens: 64, prompt_cache_miss_tokens: 36 } },
  ]) + "data: [DONE]\n\n";
  // Куски режутся где угодно — посреди блока и посреди строки JSON.
  const tr2 = createChatStreamTranslator({ model: "deepseek-flash" });
  const ev2 = [];
  let rest = raw;
  while (rest.length) { ev2.push(...tr2.push(rest.slice(0, 9))); rest = rest.slice(9); }
  ev2.push(...tr2.end(true));
  const types = ev2.map((e) => e.type);
  assert.deepEqual(types, ["response.created", "response.in_progress", "response.output_item.added", "response.content_part.added",
    "response.output_text.delta", "response.output_text.delta", "response.output_text.done", "response.content_part.done", "response.output_item.done", "response.completed"]);
  const done = ev2.at(-1).response;
  assert.equal(done.output[0].content[0].text, "Привет");
  assert.deepEqual(done.usage, { input_tokens: 100, output_tokens: 5, total_tokens: 105, input_tokens_details: { cached_tokens: 64 } });
  assert.deepEqual(tr2.usage.cache, { hit: 64, miss: 36 });
});

test("поток: вызовы инструментов кусками по index (два параллельных) → function_call с целыми аргументами", () => {
  const t1 = createChatStreamTranslator({ model: "m" });
  const out = [...t1.push(sseChunks([
    { choices: [{ index: 0, delta: { role: "assistant", content: null } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "mcp__panel__PanelTimers", arguments: "" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "exec_command", arguments: "{\"cmd\"" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"action\":" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"list\"}" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: ":\"dir\"}" } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 9, total_tokens: 19 } },
  ]) + "data: [DONE]\n\n")];
  const items = out.filter((e) => e.type === "response.output_item.done").map((e) => e.item);
  assert.deepEqual(items.map((i) => [i.type, i.call_id, i.name, i.arguments]), [
    ["function_call", "call_a", "mcp__panel__PanelTimers", "{\"action\":\"list\"}"],
    ["function_call", "call_b", "exec_command", "{\"cmd\":\"dir\"}"],
  ]);
  // Дальше — тот же transformEvent, что у локальной модели: группа собирается обратно.
  const { ctx } = prepareRequest(codexRequest([userMsg("x")]));
  const restored = out.map((e) => transformEvent(structuredClone(e), ctx)).filter(Boolean).find((e) => e.type === "response.output_item.done");
  assert.deepEqual([restored.item.namespace, restored.item.name], ["mcp__panel", "PanelTimers"]);
  assert.equal(t1.usage.cache.miss, 10, "без полей кэша — всё промах");
});

test("поток: finish_reason insufficient_system_resource — response.failed; без потока — тот же ответ", () => {
  const t1 = createChatStreamTranslator();
  const out = [...t1.push(sseChunks([{ choices: [{ index: 0, delta: { content: "x" }, finish_reason: "insufficient_system_resource" }] }])), ...t1.end(true)];
  assert.equal(out.at(-1).type, "response.failed");
  const json = chatToResponse({ choices: [{ message: { content: null, tool_calls: [{ id: "c1", function: { name: "f", arguments: "{}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 3, completion_tokens: 1 } }, { model: "m" });
  assert.equal(json.status, "completed");
  assert.deepEqual(json.output.map((i) => [i.type, i.call_id, i.name]), [["function_call", "c1", "f"]]);
  assert.equal(json.usage.input_tokens, 3);
  assert.deepEqual(usageOf({ prompt_tokens: 5, prompt_tokens_details: { cached_tokens: 2 } }).cache, { hit: 2, miss: 3 });
});

test("ошибки поставщика: 401/402/429/5xx → свой вид, не 401 и не 429 для Codex; текст — на двух языках", () => {
  const cases = { 401: "key", 402: "balance", 429: "rate", 500: "server", 502: "server", 503: "busy", 504: "timeout", 400: "request", 422: "request" };
  for (const [status, kind] of Object.entries(cases)) {
    const e = cloudError(Number(status), "bad field x");
    assert.equal(e.type, `liver_cloud_${kind}`, status);
    assert.notEqual(e.status, 401, "401 Codex счёл бы отказом ключа шлюза");
    assert.notEqual(e.status, 429, "429 мост счёл бы лимитом подписки");
    assert.equal(cloudErrorKind(`unexpected status 502: {"error":{"type":"${e.type}"}}`), kind);
    for (const lang of ["ru", "en"]) assert.notEqual(tr[lang](`codex.cloud.error.${kind}`), `codex.cloud.error.${kind}`, `${lang}: ${kind}`);
  }
  assert.match(cloudError(400, "bad field x").message, /bad field x/, "400: подсказка поставщика сохраняется");
  assert.doesNotMatch(cloudError(401, "secret detail").message, /secret detail/, "401: текст поставщика не пересказываем");
  assert.equal(cloudErrorKind("какая-то другая ошибка"), null);
  for (const kind of ["cap", "no_key", "unreachable"]) for (const lang of ["ru", "en"]) assert.notEqual(tr[lang](`codex.cloud.error.${kind}`), `codex.cloud.error.${kind}`);
});

// --- цена ---------------------------------------------------------------------------------------

test("цена: каталог с датой и источником, час пик вдвое дороже, оценка по кэшу и выводу", () => {
  const catalog = readDeepseekCatalog();
  assert.match(catalog.checkedAt, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(catalog.sources.every((u) => u.startsWith("https://api-docs.deepseek.com/")));
  assert.ok(catalog.models.some((m) => m.id === catalog.defaultModel));
  for (const m of catalog.models) for (const k of ["inputCacheHit", "inputCacheMiss", "output"]) assert.equal(m.pricePer1M.peak[k], m.pricePer1M.offPeak[k] * 2, `${m.id}.${k}`);
  const peak = new Date("2026-12-28T07:00:00Z"); // понедельник, 07:00 UTC
  const night = new Date("2026-12-28T15:00:00Z");
  const weekend = new Date("2026-12-27T07:00:00Z"); // воскресенье
  assert.equal(isPeak(peak), true);
  assert.equal(isPeak(night), false);
  assert.equal(isPeak(weekend), false);
  const usage = { input_tokens: 1_200_000, output_tokens: 1_000_000, cache: { hit: 1_000_000, miss: 200_000 } };
  const flash = catalog.models.find((m) => m.id === "deepseek-flash").pricePer1M.offPeak;
  assert.ok(Math.abs(costOf(usage, "deepseek-flash", { at: night }) - (flash.inputCacheHit + 0.2 * flash.inputCacheMiss + flash.output)) < 1e-9);
  assert.ok(Math.abs(costOf(usage, "deepseek-flash", { at: peak }) - 2 * costOf(usage, "deepseek-flash", { at: night })) < 1e-9);
  assert.equal(costOf(usage, "no-such-model"), 0);
});

// --- строка таблицы движков ----------------------------------------------------------------------

test("движок deepseek: ведущий Codex, через сервер моделей, облачные модели из каталога, без входа и подписки", () => {
  const caps = engineOf("deepseek");
  assert.equal(caps.harness, "codex");
  assert.equal(caps.modelServer, true);
  assert.equal(caps.modelSource, "api");
  assert.equal(caps.needsLogin, false);
  assert.equal(caps.hasSubscriptionUsage, false);
  assert.equal(caps.toolProfile, "full", "модель сильная: полный набор инструментов и правил моста");
  assert.equal(caps.windowsSandbox, "unelevated", "свой CODEX_HOME: песочница Windows задаётся явно");
  assert.equal(caps.imageGen, false);
  assert.equal(caps.webSearch, false);
  assert.ok(caps.turnLimits && caps.turnLimits.toolCalls > ENGINE_TABLE.local.turnLimits.toolCalls, "пределы хода есть (деньги), но шире, чем у слабой модели");
  assert.equal(caps.channelsEnv, ENGINE_TABLE.codex.channelsEnv);
  assert.equal(modelIssue("deepseek", "deepseek-flash"), null);
  assert.equal(modelIssue("deepseek", "gpt-6.2-sol").key, "registry.model.unknown");
  const args = localAppServerArgs({ port: 4567, contextWindow: 131072, engine: "deepseek", profile: "full", platform: "win32" });
  const values = args.filter((_, i) => i % 2 === 1);
  assert.ok(values.includes('model_provider="liver_deepseek"'));
  assert.ok(values.includes('model_providers.liver_deepseek.env_key="LIVER_LOCAL_KEY"'), "ключ шлюза — переменной, не ключ DeepSeek");
  assert.ok(values.includes('windows.sandbox="unelevated"'));
  assert.ok(!values.some((v) => v.startsWith("model_instructions_file")), "полный промпт Codex");
  assert.ok(values.includes("features.image_generation=false"));
  assert.ok(!values.some((v) => v.includes(KEY)));
});

// --- ключ ------------------------------------------------------------------------------------------

function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), "ac-deepseek-"));
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(dir, "panel"), AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "claude"), USERPROFILE: dir, HOME: dir };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* Windows отпускает не сразу */ } });
  return { dir, env };
}

test("ключ: в каталоге консоли, зашифрован (Windows) или 0600 (posix), неверный вид — отказ без самого ключа в тексте", (t) => {
  const { env } = tempHome(t);
  assert.equal(hasDeepseekKey({ env }), false);
  assert.equal(openDeepseekKey({ env }), "");
  assert.throws(() => writeDeepseekKey("not-a-key-but-secret-text", { env }), (e) => e.key === "deepseek.key.bad_format" && !String(e.message).includes("secret-text"));
  writeDeepseekKey(KEY, { env });
  const path = deepseekKeyPath({ env });
  assert.ok(path.startsWith(join(env.AGENT_CONSOLE_HOME, "secrets")), "в каталоге консоли: агентам он закрыт");
  assert.equal(hasDeepseekKey({ env }), true);
  if (process.platform === "win32") assert.ok(!readFileSync(path, "utf8").includes(KEY), "на Windows — DPAPI, не открытым текстом");
  else assert.equal(statSync(path).mode & 0o077, 0, "0600");
  assert.equal(openDeepseekKey({ env }), KEY);
  removeDeepseekKey({ env });
  assert.equal(hasDeepseekKey({ env }), false);
});

// --- согласие -----------------------------------------------------------------------------------

test("согласие: без ключа и галочки DeepSeek не включается; агент — только с галочкой на него; уход с DeepSeek снимает её", (t) => {
  const { env } = tempHome(t);
  assert.equal(modelServerWanted(env), false);
  assert.throws(() => enableDeepseek({ env, consent: true, keySaved: false }), (e) => e.key === "deepseek.key.missing");
  assert.throws(() => enableDeepseek({ env, consent: false, keySaved: true }), (e) => e.key === "deepseek.consent.required");
  assert.throws(() => deepseekAgentModel(null, { env, consent: true }), (e) => e.key === "registry.provision.deepseek_disabled");
  assert.throws(() => gatewayAgentModel("deepseek", null, { env, consent: true }), (e) => e.key === "registry.provision.deepseek_disabled");
  enableDeepseek({ env, consent: true, keySaved: true });
  assert.equal(deepseekSettings(env).enabled, true);
  assert.ok(deepseekSettings(env).consentAt);
  assert.equal(modelServerWanted(env), true, "демон нужен и без локальных моделей");
  assert.equal(readConfig(env).enabled, false, "локальные модели этим не включаются");
  assert.throws(() => gatewayAgentModel("deepseek", null, { env }), (e) => e.key === "deepseek.consent.agent_required", "без галочки на агента — отказ");
  assert.equal(gatewayAgentModel("deepseek", null, { env, consent: true }), "deepseek-flash");
  assert.deepEqual(deepseekSettings(env).consents, {}, "проверка ничего не пишет");
  recordDeepseekConsent("helper", { env });
  assert.ok(deepseekSettings(env).consents.helper);
  assert.equal(forgetDeepseekAgent("helper", { env }), true);
  assert.deepEqual(deepseekSettings(env).consents, {});
  for (const lang of ["ru", "en"]) for (const key of ["deepseek.consent.text", "deepseek.consent.box", "deepseek.consent.agent_text", "deepseek.consent.agent_box", "deepseek.consent.agent_problem"]) {
    assert.notEqual(tr[lang](key), key, `${lang}: ${key}`);
  }
  assert.match(tr.ru("deepseek.consent.text"), /КНР/);
  assert.match(tr.en("deepseek.consent.text"), /PRC/);
});

// --- шлюз с облачным поставщиком ---------------------------------------------------------------

async function cloudSetup(t, { script, gateway = {} } = {}) {
  const fake = await startFakeDeepseek({ apiKey: KEY, script });
  const keys = { a: newGatewayKey(), b: newGatewayKey() };
  const events = [];
  const usage = [];
  const gw = createModelGateway({
    upstreamKind: "chat", upstream: fake.url, upstreamKey: KEY, agents: keys, model: "deepseek-flash", maxOutputTokens: 8192, concurrency: 4, keepaliveMs: 0,
    cloud: { onUsage: (agent, u) => usage.push({ agent, u }), ...(gateway.cloud ?? {}) }, log: (e) => events.push(e), ...gateway,
  });
  const { port } = await gw.listen();
  t.after(async () => { await gw.close(); await fake.close(); });
  const call = (body, { key = keys.a } = {}) => request(port, { body, headers: { authorization: `Bearer ${key}`, accept: "text/event-stream" } });
  return { fake, gw, port, keys, events, usage, call };
}

test("шлюз → DeepSeek: поток с вызовом и ответом; Codex получает группу и финал по схеме, DeepSeek — свой ключ и плоские имена", async (t) => {
  const { fake, gw, usage, call } = await cloudSetup(t, { script: (body, n) => (n === 1 ? { calls: [{ name: "mcp__panel__PanelTimers", arguments: "{\"action\":\"list\"}" }] } : { text: "Таймеров нет." }) });
  const first = sse((await call(codexRequest([userMsg("Покажи таймеры")]))).text);
  const callItem = first.find((e) => e.type === "response.output_item.done").item;
  assert.deepEqual([callItem.type, callItem.namespace, callItem.name, callItem.arguments], ["function_call", "mcp__panel", "PanelTimers", "{\"action\":\"list\"}"]);
  assert.equal(first.at(-1).type, "response.completed");
  const second = sse((await call(codexRequest([userMsg("Покажи таймеры"), { ...callItem }, { type: "function_call_output", call_id: callItem.call_id, output: "[]" }]))).text);
  const final = second.find((e) => e.type === "response.output_item.done").item;
  assert.deepEqual(JSON.parse(final.content[0].text), { message: "Таймеров нет.", format: "text", files: [] });
  assert.ok(!second.some((e) => e.type === "response.output_text.delta"), "дельты с обёрткой не пересылаются");
  assert.equal(fake.requests.length, 2, "без повторов");
  assert.deepEqual(fake.requests[1].messages.find((m) => m.role === "assistant").tool_calls[0].function.name, "mcp__panel__PanelTimers");
  assert.ok(fake.headers.every((h) => h.authorization === `Bearer ${KEY}`), "к DeepSeek — его ключ");
  assert.equal(usage.length, 2);
  assert.equal(usage[0].agent, "a");
  assert.deepEqual(usage[0].u.cache, { hit: 1000, miss: 200 });
  const st = gw.status();
  assert.equal(st.upstreamKind, "chat");
  assert.equal(st.inputTokens, 2400);
  assert.equal(st.completed, 2);
});

test("шлюз → DeepSeek: 401/402/429/503/500 доходят до Codex своим видом; ключа и текстов нет ни в журнале, ни в здоровье", async (t) => {
  const plan = [401, 402, 429, 503, 500];
  const { gw, events, call } = await cloudSetup(t, { script: (body, n) => ({ status: plan[n - 1], message: "upstream says no" }) });
  const seen = [];
  for (const status of plan) {
    const res = await call(codexRequest([userMsg("секретный-текст-владельца")]));
    seen.push([res.status, JSON.parse(res.text).error.type]);
  }
  assert.deepEqual(seen, [[502, "liver_cloud_key"], [502, "liver_cloud_balance"], [502, "liver_cloud_rate"], [502, "liver_cloud_busy"], [502, "liver_cloud_server"]]);
  const dump = JSON.stringify({ events, status: gw.status() });
  assert.ok(!dump.includes(KEY), "ключа нет");
  assert.ok(!dump.includes("секретный-текст-владельца"), "текстов нет");
  assert.equal(gw.status().lastError.kind, "cloud_server");
});

test("шлюз → DeepSeek: без ключа и сверх предела дня — отказ до сети; проверка ключа — баланс", async (t) => {
  let capped = false;
  const { fake, gw, call } = await cloudSetup(t, { gateway: { cloud: { refuse: (agent) => (capped && agent === "a" ? "cap" : null) } } });
  assert.deepEqual(await gw.checkUpstream(), { ok: true, available: true, balances: [{ currency: "USD", total: "4.20" }] });
  capped = true;
  const res = await call(codexRequest([userMsg("x")]));
  assert.equal(JSON.parse(res.text).error.type, "liver_cloud_cap");
  assert.equal((await call(codexRequest([userMsg("x")]), { key: newGatewayKey() })).status, 401, "чужой ключ — 401 шлюза");
  capped = false;
  gw.setUpstreamKey(null);
  assert.equal(JSON.parse((await call(codexRequest([userMsg("x")]))).text).error.type, "liver_cloud_no_key");
  assert.deepEqual(await gw.checkUpstream(), { ok: false, kind: "no_key" });
  gw.setUpstreamKey(`sk-${"wrong"}${"0".repeat(32)}`);
  assert.deepEqual(await gw.checkUpstream(), { ok: false, kind: "key", status: 401 });
  assert.equal(fake.requests.length, 0, "к модели ни одного запроса");
  assert.throws(() => createModelGateway({ upstreamKind: "chat", upstream: "http://example.com", upstreamKey: KEY, agents: {} }), /https/);
});

// --- демон: второй шлюз, согласие, расход ------------------------------------------------------------

test("демон: шлюз DeepSeek без локальной модели; ключ шлюза — только с согласием на агента; расход по агентам; ключа нигде на диске", async (t) => {
  const { dir, env } = tempHome(t);
  const fake = await startFakeDeepseek({ apiKey: KEY, script: () => ({ text: "Готово." }) });
  t.after(() => fake.close());
  mkdirSync(join(env.AGENT_CONSOLE_HOME, "model-server"), { recursive: true });
  writeFileSync(configFile(env), JSON.stringify({ deepseek: { enabled: true, consentAt: new Date().toISOString(), consentVersion: 1, baseUrl: fake.url, dailyCapUsd: 0.000001, consents: { helper: new Date().toISOString() } } }));
  const handle = await runDaemon({ env, onExitHook: false, deepseekKey: () => KEY });
  t.after(async () => { await handle.stop?.().catch(() => {}); await stopModelServer(env).catch(() => {}); });
  assert.ok(handle.deepseekPort > 0, "шлюз DeepSeek открыт");
  const status = modelServerStatus(env);
  assert.equal(status.enabled, false, "локальные модели выключены");
  assert.equal(status.deepseek.gatewayPort, handle.deepseekPort);
  const gate = readLocalGateway(env, "deepseek");
  assert.deepEqual([gate.ok, gate.port, gate.modelId, gate.backend], [true, handle.deepseekPort, "deepseek-flash", "cloud"]);
  assert.equal(readLocalGateway(env, "local").ok, false);

  await assert.rejects(issueAgentKey("stranger", env, "deepseek"), (e) => e.kind === "deepseek_consent");
  const key = await issueAgentKey("helper", env, "deepseek");
  const res = await request(handle.deepseekPort, { body: codexRequest([userMsg("Привет")]), headers: { authorization: `Bearer ${key}`, accept: "text/event-stream" } });
  assert.equal(res.status, 200);
  assert.equal(sse(res.text).at(-1).type, "response.completed");
  // Ключ этого агента к локальному шлюзу не подходит, и наоборот.
  assert.equal((await request(status.gatewayPort, { body: codexRequest([userMsg("x")]), headers: { authorization: `Bearer ${key}` } })).status, 401);
  const spent = JSON.parse(readFileSync(join(env.AGENT_CONSOLE_HOME, "model-server", "spend.json"), "utf8"));
  assert.equal(spent.agents.helper.requests, 1);
  assert.ok(spent.agents.helper.usd > 0);
  // Предел дня (почти ноль) уже исчерпан — следующий запрос отказ до сети.
  const capped = await request(handle.deepseekPort, { body: codexRequest([userMsg("ещё")]), headers: { authorization: `Bearer ${key}` } });
  assert.equal(JSON.parse(capped.text).error.type, "liver_cloud_cap");
  assert.equal(fake.requests.length, 1);
  const { check } = await controlRequest(env, "deepseek-check");
  assert.equal(check.ok, true);
  assert.equal(check.balances[0].currency, "USD");
  const daemonStatus = handle.status();
  assert.equal(daemonStatus.deepseek.spend.requests, 1);
  assert.equal(daemonStatus.state, "off");

  // Согласие сняли — после reload ключ этого агента больше не входит.
  const config = JSON.parse(readFileSync(configFile(env), "utf8"));
  writeFileSync(configFile(env), JSON.stringify({ ...config, deepseek: { ...config.deepseek, consents: {} } }));
  await controlRequest(env, "reload");
  assert.equal((await request(handle.deepseekPort, { body: codexRequest([userMsg("x")]), headers: { authorization: `Bearer ${key}` } })).status, 401);

  // Ключа DeepSeek нет ни в одном файле демона.
  const files = readdirSync(join(env.AGENT_CONSOLE_HOME, "model-server"));
  for (const name of files) assert.ok(!readFileSync(join(env.AGENT_CONSOLE_HOME, "model-server", name), "utf8").includes(KEY), name);
  assert.ok(!readFileSync(join(env.AGENT_CONSOLE_HOME, "model-server", "agents.json"), "utf8").includes(key), "ключ шлюза — только отпечатком");

  // Выключили DeepSeek — демону делать нечего, он уходит сам.
  writeFileSync(configFile(env), JSON.stringify({ deepseek: { ...config.deepseek, enabled: false } }));
  await controlRequest(env, "reload");
  assert.equal(await Promise.race([handle.stopped, new Promise((r) => setTimeout(() => r("timeout"), 10_000))]), "disabled");
  assert.ok(dir);
});

// --- веб-панель ---------------------------------------------------------------------------------

test("веб-панель: ключ — только запись (назад не отдаётся), включение — только с согласием, мастер видит DeepSeek после включения", async (t) => {
  const { startServer } = await import("../web-panel/server.mjs");
  const { launchAuthorization } = await import("../web-panel/auth.mjs");
  const { env } = tempHome(t);
  let stored = null;
  const calls = [];
  const deepseekRoutes = {
    hasKey: () => stored !== null, writeKey: (k) => { if (!/^sk-/.test(k)) { const e = new Error("bad"); e.key = "deepseek.key.bad_format"; throw e; } stored = k; },
    removeKey: () => { stored = null; }, alive: () => false, ensure: () => { calls.push("ensure"); return "started"; }, reload: async () => calls.push("reload"),
    stop: async () => calls.push("stop"), check: async () => calls.push("check"),
  };
  const secret = "deepseek-test-secret-123456789";
  const { server, port } = await startServer({ env, port: 0, secret, deepseekRoutes, localModels: { catalog: () => ({ models: [], engine: {} }), server: () => ({ enabled: false, running: false }) } });
  t.after(() => new Promise((r) => server.close(() => r())));
  const call = (method, path, { body, headers = {} } = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { Host: `127.0.0.1:${port}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: "manual",
  }).then(async (res) => ({ status: res.status, headers: res.headers, text: await res.text() }));
  assert.equal((await call("GET", "/api/deepseek")).status, 401, "без входа — нет");
  const issued = JSON.parse((await call("POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(secret).header } })).text);
  const url = new URL(issued.url);
  const res = await call("GET", url.pathname + url.search);
  const headers = { Cookie: res.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": /#k=([A-Za-z0-9_-]+)$/.exec(res.headers.get("location"))[1], Origin: `http://127.0.0.1:${port}` };

  const empty = JSON.parse((await call("GET", "/api/deepseek", { headers })).text);
  assert.deepEqual([empty.keySaved, empty.enabled], [false, false]);
  assert.ok(empty.catalog.models.length && empty.catalog.source.startsWith("https://"));
  assert.equal((await call("POST", "/api/deepseek/key", { headers, body: { key: "nope" } })).status, 400);
  const saved = await call("POST", "/api/deepseek/key", { headers, body: { key: KEY } });
  assert.equal(saved.status, 200);
  assert.equal(stored, KEY);
  assert.ok(!saved.text.includes(KEY), "ответ без ключа");
  assert.equal(JSON.parse(saved.text).keySaved, true);
  assert.equal((await call("POST", "/api/deepseek/enable", { headers, body: {} })).status, 400, "без согласия — нет");
  assert.equal(JSON.parse((await call("GET", "/api/state", { headers })).text).deepseek.enabled, false, "мастер ещё не видит");
  const on = JSON.parse((await call("POST", "/api/deepseek/enable", { headers, body: { consent: true } })).text);
  assert.equal(on.enabled, true);
  assert.ok(calls.includes("ensure"), "демон поднимается");
  const page = JSON.parse((await call("GET", "/api/state", { headers })).text);
  assert.equal(page.deepseek.enabled, true);
  assert.ok(page.deepseek.models.some((m) => m.id === "deepseek-flash"));
  assert.equal(page.engineCaps.deepseek.modelSource, "api");
  for (const path of ["/api/deepseek", "/api/state"]) assert.ok(!(await call("GET", path, { headers })).text.includes(KEY), `${path}: без ключа`);
  assert.equal((await call("PUT", "/api/deepseek/cap", { headers, body: { dailyCapUsd: -1 } })).status, 400);
  assert.equal(JSON.parse((await call("PUT", "/api/deepseek/cap", { headers, body: { dailyCapUsd: 0.5 } })).text).dailyCapUsd, 0.5);
  assert.equal((await call("POST", "/api/deepseek/check", { headers, body: {} })).status, 409, "демон не запущен — «запускается»");
  const off = JSON.parse((await call("POST", "/api/deepseek/remove", { headers, body: {} })).text);
  assert.deepEqual([off.keySaved, off.enabled], [false, false]);
});

// --- сквозной: настоящий Codex → шлюз → поддельный DeepSeek ------------------------------------------

const codex = bundledCodexPath();
const OUTPUT_SCHEMA = { type: "object", properties: { message: { type: "string" }, format: { type: "string", enum: ["text", "markdownv2"] }, files: { type: "array", items: { type: "string" }, maxItems: 10 } }, required: ["message", "format", "files"], additionalProperties: false };

async function codexTurn(t, { script, text }) {
  const root = mkdtempSync(join(tmpdir(), "deepseek-e2e-"));
  const home = join(root, "codex-home");
  const cwd = join(root, "work");
  mkdirSync(home);
  mkdirSync(cwd);
  const fake = await startFakeDeepseek({ apiKey: KEY, script });
  const agentKey = newGatewayKey();
  const gw = createModelGateway({ upstreamKind: "chat", upstream: fake.url, upstreamKey: KEY, agents: { helper: agentKey }, model: "deepseek-flash", maxOutputTokens: 8192, keepaliveMs: 0 });
  const { port } = await gw.listen();
  const calls = [];
  const panel = await startPanelTools({ stateDir: join(root, "state"), log: { error() {}, log() {}, warn() {} },
    tools: [{ name: "PanelTimers", description: "Timers of the panel.", inputSchema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] } }],
    call: async (tool, args) => { calls.push({ tool, args }); return { success: true, text: "[]" }; } });
  // Как у моста (local-model.mjs localAppServerArgs), только без песочницы Windows: ход ниже
  // команд не исполняет.
  const provider = localAppServerArgs({ port, contextWindow: 131072, engine: "deepseek", profile: "full", platform: "test" });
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
  const rpc = (method, params) => new Promise((done, fail) => { pending.set(++next, { done, fail }); child.stdin.write(`${JSON.stringify({ id: next, method, params })}\n`); });
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5000);
    await exited;
    clearTimeout(timer);
    await panel.close();
    await gw.close();
    await fake.close();
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* Windows отпускает файлы не сразу */ }
  });
  await rpc("initialize", { clientInfo: { name: "test", version: "1" }, capabilities: { experimentalApi: true } });
  child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
  const { thread } = await rpc("thread/start", { model: "deepseek-flash", cwd, approvalPolicy: "never", sandbox: "read-only", developerInstructions: "Ты помощник.", config: panel.config });
  const finished = new Promise((done) => { turnDone = done; });
  await rpc("turn/start", { threadId: thread.id, input: [{ type: "text", text, text_elements: [] }], outputSchema: OUTPUT_SCHEMA });
  return { turn: await finished, items, calls, fake, gw };
}

test("настоящий Codex: ход с инструментом панели через шлюз DeepSeek (chat/completions)", { skip: existsSync(codex) ? false : "нет Codex моста (npm ci в codex-bridge)", timeout: 120_000 }, async (t) => {
  const { turn, items, calls, fake, gw } = await codexTurn(t, {
    text: "Покажи таймеры",
    script: (body, n) => {
      if (n === 1) {
        assert.ok(body.tools.some((x) => x.function.name === "mcp__panel__PanelTimers"), "инструмент панели — плоской функцией chat");
        return { calls: [{ name: "mcp__panel__PanelTimers", arguments: "{\"action\":\"list\"}" }] };
      }
      return { text: "Таймеров нет." };
    },
  });
  assert.equal(turn.status, "completed", JSON.stringify(turn.error ?? null));
  assert.deepEqual(calls, [{ tool: "PanelTimers", args: { action: "list" } }], "вызов собран обратно и исполнен мостом");
  const answer = items.filter((i) => i.type === "agentMessage").at(-1);
  assert.deepEqual(JSON.parse(answer.text), { message: "Таймеров нет.", format: "text", files: [] });
  assert.equal(fake.requests.length, 2, "Codex не повторял запросы");
  for (const body of fake.requests) {
    assert.deepEqual(body.thinking, { type: "disabled" });
    assert.ok(!JSON.stringify(body).includes("json_schema"));
    assert.equal(body.stream, true);
  }
  const second = fake.requests[1].messages;
  const asked = second.find((m) => m.role === "assistant" && m.tool_calls);
  assert.equal(second[second.indexOf(asked) + 1].role, "tool", "ответ инструмента — сразу за вызовом");
  assert.ok(fake.headers.every((h) => h.authorization === `Bearer ${KEY}`));
  assert.equal(gw.status().completed, 2);
});

test("настоящий Codex: нет денег на счёте DeepSeek — ход падает с видом liver_cloud_balance, без повторов", { skip: existsSync(codex) ? false : "нет Codex моста (npm ci в codex-bridge)", timeout: 120_000 }, async (t) => {
  const { turn, fake } = await codexTurn(t, { text: "Привет", script: () => ({ status: 402, message: "Insufficient Balance" }) });
  assert.equal(turn.status, "failed");
  assert.equal(cloudErrorKind(turn.error?.message ?? JSON.stringify(turn.error)), "balance", JSON.stringify(turn.error));
  assert.equal(fake.requests.length, 1, "Codex не повторял");
});
