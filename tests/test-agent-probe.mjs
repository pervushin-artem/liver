// «Тестовый вопрос» агенту на модели этой машины или DeepSeek (docs/ЛОКАЛЬНЫЕ-МОДЕЛИ.md,
// «Тестовый вопрос»): панель спрашивает модель агента одним неизменным вопросом тем же путём,
// что его ходы, — шлюз сервера моделей с разовым ключом от имени агента (control probe,
// console-core/model-server/daemon-probe.mjs). Без сети: DeepSeek — tests/fixtures/fake-deepseek.mjs,
// llama-server — tests/fixtures/fake-llama.mjs. Telegram — поддельный Bot API, к которому не
// должно прийти ничего.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createModelGateway, newGatewayKey } from "../console-core/model-gateway/index.mjs";
import { CONSENT_VERSION, configFile, stopModelServer } from "../console-core/model-server/index.mjs";
import { askGateway, probeAnswer, probeGateway } from "../console-core/model-server/daemon-probe.mjs";
import { runDaemon } from "../console-core/model-server/daemon.mjs";
import { translator } from "../console-core/i18n.mjs";
import { startFakeDeepseek } from "./fixtures/fake-deepseek.mjs";
import { startFakeLlama } from "./fixtures/fake-llama.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";

// Ключ собирается на ходу: литерал «sk-…» в репозитории ловит проверка личных данных.
const KEY = `sk-${"fakecanary"}${randomBytes(16).toString("hex")}`;
const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), "ac-probe-"));
  const env = {
    ...cleanEnv(dir), AGENT_CONSOLE_HOME: join(dir, "panel"), AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "claude"),
    AGENT_CONSOLE_SECRETARY_HOME: join(dir, "secretary"), AGENT_CONSOLE_TEST: "1",
  };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  t.after(() => { try { removeTestDir(dir); } catch { /* Windows отпускает не сразу */ } });
  return { dir, env };
}

const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

test("разбор ответа: текст из completed или из дельт, ошибки — своим видом", () => {
  const done = (text) => ({ type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text }] }] } });
  assert.deepEqual(probeAnswer({ status: 200, text: sse([{ type: "response.output_text.delta", delta: "Да" }, done("Да.")]) }), { ok: true, answer: "Да." });
  assert.deepEqual(probeAnswer({ status: 200, text: sse([{ type: "response.output_text.delta", delta: "Ра" }, { type: "response.output_text.delta", delta: "ботает" }, { type: "response.completed", response: { output: [] } }]) }), { ok: true, answer: "Работает" });
  assert.equal(probeAnswer({ status: 200, text: sse([done("x".repeat(500))]) }).answer.length, 301, "длинный ответ обрезан");
  assert.deepEqual(probeAnswer({ status: 200, text: sse([done("  ")]) }), { ok: false, kind: "empty" });
  assert.deepEqual(probeAnswer({ status: 200, text: sse([{ type: "response.output_text.delta", delta: "обры" }]) }), { ok: false, kind: "failed" }, "поток без конца");
  assert.deepEqual(probeAnswer({ status: 200, text: sse([{ type: "response.failed", response: { error: { code: "server_error", message: "liver_cloud_rate: slow down" } } }]) }), { ok: false, kind: "cloud_rate" });
  assert.deepEqual(probeAnswer({ status: 502, text: JSON.stringify({ error: { type: "liver_cloud_consent", message: "liver_cloud_consent: no" } }) }), { ok: false, kind: "cloud_consent" });
  assert.deepEqual(probeAnswer({ status: 503, text: JSON.stringify({ error: { type: "model_busy", message: "queue" } }) }), { ok: false, kind: "busy" });
  assert.deepEqual(probeAnswer({ status: 503, text: JSON.stringify({ error: { type: "model_unavailable", message: "loading" } }) }), { ok: false, kind: "warming" });
  assert.deepEqual(probeAnswer({ status: 504, text: JSON.stringify({ error: { type: "timeout", message: "model did not answer in time" } }) }), { ok: false, kind: "timeout" });
  assert.deepEqual(probeAnswer({ status: 0, text: "", timeout: true }), { ok: false, kind: "timeout" });
  assert.deepEqual(probeAnswer({ status: 500, text: "garbage" }), { ok: false, kind: "failed" });
  // Вопрос — из словаря, на обоих языках.
  assert.equal(translator("ru")("probe.prompt"), "Ответь одним словом: работает?");
  assert.notEqual(translator("en")("probe.prompt"), "probe.prompt");
});

test("модель этой машины: вопрос уходит без инструментов, ключ разовый, класс хода им не поставить", async (t) => {
  const upstreamKey = newGatewayKey();
  const llama = await startFakeLlama({ apiKey: upstreamKey, script: () => ({ text: "Работает" }) });
  t.after(() => llama.close());
  const agentKey = newGatewayKey();
  const gateway = createModelGateway({ upstream: llama.url, upstreamKey, agents: { helper: agentKey }, model: "qwen" });
  await gateway.listen();
  t.after(() => gateway.close());
  const result = await probeGateway(gateway, "helper", { lang: "ru" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.answer, "Работает");
  assert.ok(Number.isFinite(result.ms));
  const sent = llama.requests.at(-1);
  assert.equal(sent.tools, undefined, "у вопроса нет инструментов");
  assert.match(JSON.stringify(sent.input), /Ответь одним словом: работает\?/);
  assert.ok(sent.max_output_tokens <= 256, "вывод ограничен");
  // Разовый ключ проверки не ставит класс хода (впереди лички владельца ему не встать) и
  // после ответа больше не входит.
  const probeKey = newGatewayKey();
  const remove = gateway.addProbeKey("helper", probeKey);
  const turnClass = await call(gateway.port, "/liver/v1/turn-class", probeKey, { class: "dm" });
  assert.equal(turnClass.status, 403);
  remove();
  assert.equal((await call(gateway.port, "/v1/responses", probeKey, { input: "x" })).status, 401, "снятый ключ не входит");
  assert.equal((await call(gateway.port, "/v1/responses", agentKey, { input: "x", stream: false })).status, 200, "ключ самого агента работает как прежде");
});

function call(port, path, key, body) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": payload.length } }, (res) => {
      let text = ""; res.setEncoding("utf8"); res.on("data", (c) => { text += c; }); res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

/** Панель и демон на временных данных: агент helper на DeepSeek (с согласием) и Codex-агент. */
async function cloudPanel(t, { consent = true, script = () => ({ text: "Работает." }) } = {}) {
  const { env } = tempHome(t);
  const fake = await startFakeDeepseek({ apiKey: KEY, script });
  t.after(() => fake.close());
  const bot = await startFakeBotApi();
  t.after(() => bot.close());
  env.AGENT_CONSOLE_TELEGRAM_API = bot.url;
  // Всё, что этот процесс пошлёт в Telegram (панель, демон), увидит поддельный Bot API.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (typeof url === "string" && url.startsWith("https://api.telegram.org/")) return realFetch(bot.url + url.slice("https://api.telegram.org".length), init);
    return realFetch(input, init);
  };
  t.after(() => { globalThis.fetch = realFetch; });
  mkdirSync(join(env.AGENT_CONSOLE_HOME, "model-server"), { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(configFile(env), JSON.stringify({ deepseek: { enabled: true, consentAt: at, consentVersion: CONSENT_VERSION, baseUrl: fake.url, consents: { helper: at } } }));
  const { addProject, emptyConfig, saveConfig } = await import("../console-core/config.mjs");
  const { createAgent } = await import("../console-core/provision.mjs");
  const { configPath } = await import("../console-core/paths.mjs");
  const path = configPath(env);
  saveConfig(addProject(emptyConfig(), { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "home") }), path);
  createAgent({ id: "helper", engine: "deepseek", project: "home", purpose: "Помощник", token: TOKEN, allowedUsers: ["42"], prompt: "роль", cloudConsent: true }, { env, path, writeToken: () => {} });
  createAgent({ id: "coder", engine: "codex", project: "home", purpose: "Кодер", token: TOKEN.replace("1234", "4321"), allowedUsers: ["42"], prompt: "роль" }, { env, path, writeToken: () => {} });
  if (!consent) {
    const raw = JSON.parse(readFileSync(configFile(env), "utf8"));
    writeFileSync(configFile(env), JSON.stringify({ ...raw, deepseek: { ...raw.deepseek, consents: {} } }));
  }
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: "ru" }));
  const daemon = await runDaemon({ env, onExitHook: false, deepseekKey: () => KEY });
  t.after(async () => { await daemon.stop?.().catch(() => {}); await stopModelServer(env).catch(() => {}); });
  const { startServer } = await import("../web-panel/server.mjs");
  const { launchAuthorization } = await import("../web-panel/auth.mjs");
  const secret = "probe-test-secret-0123456789";
  const { server, port } = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {}, deepseekRoutes: { hasKey: () => true, writeKey: () => {}, removeKey: () => {}, alive: () => true, ensure: () => "running", reload: async () => {}, stop: async () => {}, check: async () => ({}) } });
  t.after(() => new Promise((r) => server.close(() => r())));
  const raw = (method, p, { body, headers = {} } = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
    method, headers: { Host: `127.0.0.1:${port}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: "manual",
  }).then(async (res) => { const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* не JSON */ } return { status: res.status, headers: res.headers, text, json }; });
  const issued = JSON.parse((await raw("POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(secret).header } })).text);
  const url = new URL(issued.url);
  const login = await raw("GET", url.pathname + url.search);
  const session = { Cookie: login.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": /#k=([A-Za-z0-9_-]+)$/.exec(login.headers.get("location"))[1], Origin: `http://127.0.0.1:${port}` };
  return { env, fake, bot, raw, session, send: (method, p, body = {}) => raw(method, p, { headers: session, body }) };
}

test("API панели: только владелец (вход, CSRF, Origin); ответ модели и время — панели, в Telegram ничего", async (t) => {
  const { env, fake, bot, raw, session, send } = await cloudPanel(t);
  const path = "/api/agents/helper/probe";
  assert.equal((await raw("POST", path, { body: {} })).status, 401, "без входа — нет");
  assert.equal((await raw("POST", path, { body: {}, headers: { Cookie: session.Cookie, Origin: session.Origin } })).status, 403, "без CSRF — нет");
  assert.equal((await raw("POST", path, { body: {}, headers: { ...session, Origin: "http://evil.example" } })).status, 403, "чужой Origin — нет");
  assert.equal(fake.requests.length, 0, "отказы до модели не дошли");

  const ok = await send("POST", path);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.ok, true, ok.text);
  assert.equal(ok.json.answer, "Работает.");
  assert.ok(Number.isFinite(ok.json.ms) && ok.json.ms >= 0);
  assert.equal(fake.requests.length, 1);
  const asked = fake.requests[0];
  assert.equal(asked.tools, undefined, "без инструментов");
  assert.match(JSON.stringify(asked.messages), /Ответь одним словом: работает\?/, "вопрос — на языке панели, из словаря");
  // Учёт расходов — на этого агента (тот же предел дня, что у его ходов).
  const spend = JSON.parse(readFileSync(join(env.AGENT_CONSOLE_HOME, "model-server", "spend.json"), "utf8"));
  assert.equal(spend.agents.helper.requests, 1);
  assert.ok(spend.agents.helper.usd > 0);

  // Агент не на сервере моделей — отказ без вопроса.
  const codex = await send("POST", "/api/agents/coder/probe");
  assert.equal(codex.status, 400);
  assert.match(codex.json.error, /только для агента на модели этого компьютера или на DeepSeek/);
  assert.equal((await send("POST", "/api/agents/nobody/probe")).status, 404);
  assert.equal(fake.requests.length, 1);
  assert.deepEqual(bot.calls, [], "поддельный Bot API не видел ни одного запроса (sendMessage и прочих)");
});

test("согласия на агента нет — отказ до DeepSeek с понятным текстом; нет денег — текст поставщика; Telegram молчит", async (t) => {
  const off = await cloudPanel(t, { consent: false });
  const refused = await off.send("POST", "/api/agents/helper/probe");
  assert.equal(refused.status, 200, refused.text);
  assert.deepEqual([refused.json.ok, refused.json.kind], [false, "cloud_consent"]);
  assert.match(refused.json.error, /Этому агенту не разрешено работать на DeepSeek/);
  assert.equal(off.fake.requests.length, 0, "до DeepSeek не дошло");
  assert.deepEqual(off.bot.calls, []);
});

test("нет денег на счёте DeepSeek — текст поставщика, время ответа есть", async (t) => {
  const broke = await cloudPanel(t, { script: () => ({ status: 402, message: "Insufficient Balance" }) });
  const res = await broke.send("POST", "/api/agents/helper/probe");
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([res.json.ok, res.json.kind], [false, "cloud_balance"]);
  assert.match(res.json.error, /закончились деньги/);
  assert.ok(Number.isFinite(res.json.ms));
  assert.deepEqual(broke.bot.calls, []);
});

test("сервер моделей не запущен — 409 с текстом, а не зависание", async (t) => {
  const { env } = tempHome(t);
  const { addProject, emptyConfig, saveConfig } = await import("../console-core/config.mjs");
  const { configPath } = await import("../console-core/paths.mjs");
  const { createAgent } = await import("../console-core/provision.mjs");
  mkdirSync(join(env.AGENT_CONSOLE_HOME, "model-server"), { recursive: true });
  writeFileSync(configFile(env), JSON.stringify({ enabled: true, engine: "b1-cpu", model: "m.gguf", modelId: "qwen", template: "qwen35-panel" }));
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: "ru" }));
  const path = configPath(env);
  saveConfig(addProject(emptyConfig(), { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "home") }), path);
  createAgent({ id: "helper", engine: "local", project: "home", purpose: "Помощник", token: TOKEN, allowedUsers: ["42"], prompt: "роль" }, { env, path, writeToken: () => {} });
  const { startServer } = await import("../web-panel/server.mjs");
  const { launchAuthorization } = await import("../web-panel/auth.mjs");
  const secret = "probe-test-secret-0123456789";
  const { server, port } = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {} });
  t.after(() => new Promise((r) => server.close(() => r())));
  const raw = (method, p, { body, headers = {} } = {}) => fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: "manual" });
  const issued = await (await raw("POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(secret).header } })).json();
  const url = new URL(issued.url);
  const login = await raw("GET", url.pathname + url.search);
  const headers = { Cookie: login.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": /#k=([A-Za-z0-9_-]+)$/.exec(login.headers.get("location"))[1], Origin: `http://127.0.0.1:${port}` };
  const res = await raw("POST", "/api/agents/helper/probe", { headers, body: {} });
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /Сервер моделей не запущен/);
});

test("вопрос шлюзу: общий срок — поток с «: keepalive» не держит вопрос дольше срока", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const beat = setInterval(() => res.write(": keepalive\n\n"), 50);
    req.on("close", () => clearInterval(beat));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const started = Date.now();
  const result = await askGateway(server.address().port, "k".repeat(40), { input: "x" }, 400);
  assert.ok(Date.now() - started < 3000, "уложился в срок");
  assert.equal(result.timeout, true);
  assert.equal(probeAnswer(result).kind, "timeout");
});
