// Разговор Codex переживает обновления: настоящий app-server моста и поддельная модель на
// этом же компьютере (ни сети, ни подписки, CODEX_HOME — временный). Проверяется то, на чём
// стоит мост: инструменты MCP у давнего потока — нынешние, новые указания дописываются в тот
// же разговор, после сжатия действуют последние, вызов доходит до моста с номером потока.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { startPanelTools } from "../codex-bridge/panel-tools.mjs";

const codex = bundledCodexPath();
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const REPLY = { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] };

/** Модель-заглушка: запоминает запросы, отвечает «ok» или тем, что велено (script). */
async function fakeModel() {
  const requests = [];
  const script = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      if (req.method !== "POST" || !req.url.endsWith("/responses")) { res.writeHead(404); res.end(); return; }
      requests.push(JSON.parse(body));
      const id = `r${requests.length}`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", item: script.shift() ?? { ...REPLY, id: `m${requests.length}` } },
        { type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { requests, script, port: server.address().port, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) };
}

async function startCodex(home) {
  const child = spawn(codex, ["app-server"], { env: { ...process.env, CODEX_HOME: home, FAKE_KEY: "x" }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const exited = new Promise((done) => child.once("exit", done));
  const pending = new Map();
  let turnDone = null;
  let next = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.method === "turn/completed") turnDone?.(m.params.turn);
    if (m.id === undefined || m.method) return;
    const { done, fail } = pending.get(m.id);
    if (m.error) fail(new Error(JSON.stringify(m.error))); else done(m.result);
  });
  const request = (method, params) => new Promise((done, fail) => { pending.set(++next, { done, fail }); child.stdin.write(`${JSON.stringify({ id: next, method, params })}\n`); });
  await request("initialize", { clientInfo: { name: "test", version: "1" }, capabilities: { experimentalApi: true } });
  child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
  const wait = () => new Promise((done) => { turnDone = done; });
  return {
    request,
    async turn(threadId, text) {
      const finished = wait();
      await request("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] });
      assert.equal((await finished).error ?? null, null);
    },
    async compact(threadId) { const finished = wait(); await request("thread/compact/start", { threadId }); await finished; },
    async stop() { child.stdin.end(); const timer = setTimeout(() => child.kill(), 5000); await exited; clearTimeout(timer); },
  };
}

const toolsOf = (request) => request.tools.find((t) => t.name === "mcp__panel")?.tools.map((t) => [t.name, Object.keys(t.parameters?.properties ?? {})]);
const textOf = (request) => JSON.stringify(request.input);

test("обновили инструменты и роль — разговор тот же, действует новое", { skip: existsSync(codex) ? false : "нет Codex моста (npm ci в codex-bridge)", timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ac-codex-live-"));
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(home);
  mkdirSync(cwd);
  const model = await fakeModel();
  writeFileSync(join(home, "config.toml"), [
    'model = "gpt-test"', 'model_provider = "fake"', "[model_providers.fake]", 'name = "fake"', `base_url = "http://127.0.0.1:${model.port}/v1"`, 'wire_api = "responses"', 'env_key = "FAKE_KEY"', "",
  ].join("\n"));
  const calls = [];
  const version = async (name) => {
    const panel = await startPanelTools({
      stateDir: join(root, "state"),
      tools: [{ name: "Send", description: name, inputSchema: { type: "object", properties: { [name]: { type: "string" } } } }],
      call: async (tool, args, context) => { calls.push({ tool, args, context }); return { success: true, text: `сделано ${name}`, image: { data: PIXEL, mimeType: "image/png" } }; },
    });
    const app = await startCodex(home);
    return { panel, app, params: { cwd, approvalPolicy: "never", sandbox: "read-only", developerInstructions: `РОЛЬ ${name}`, config: panel.config }, stop: async () => { await app.stop(); await panel.close(); } };
  };
  let now = null;
  try {
    now = await version("old");
    // Поток, созданный прежним мостом: со своими dynamicTools.
    const { thread } = await now.app.request("thread/start", { ...now.params, dynamicTools: [{ type: "function", name: "Legacy", description: "x", inputSchema: { type: "object", properties: {} } }] });
    await now.app.turn(thread.id, "запомни слово ананас");
    assert.deepEqual(toolsOf(model.requests.at(-1)), [["Send", ["old"]]]);
    await now.stop();

    now = await version("new");
    const resumed = await now.app.request("thread/resume", { threadId: thread.id, ...now.params });
    assert.equal(resumed.thread.id, thread.id);
    await now.app.request("thread/inject_items", { threadId: thread.id, items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: "ДОПИСАНО: РОЛЬ new" }] }] });
    model.script.push({ type: "function_call", call_id: "c1", namespace: "mcp__panel", name: "Send", arguments: '{"new":"1"}' });
    await now.app.turn(thread.id, "отправь");
    const last = model.requests.at(-1);
    assert.deepEqual(toolsOf(last), [["Send", ["new"]]], "описание инструмента — нынешнее");
    assert.match(textOf(last), /ананас[^]*ДОПИСАНО: РОЛЬ new[^]*отправь[^]*сделано new/, "разговор целый, роль дописана после него, вызов исполнен");
    assert.match(textOf(last), /"input_image"/, "картинку инструмента (снимок экрана) модель видит");
    // Мост узнаёт и поток вызова, и профиль канала (panel-tools.mjs: без profiles — один профиль full).
    assert.deepEqual(calls, [{ tool: "Send", args: { new: "1" }, context: { threadId: thread.id, profile: "full" } }]);

    await now.app.compact(thread.id);
    await now.app.turn(thread.id, "дальше");
    assert.match(textOf(model.requests.at(-1)), /"РОЛЬ new"/, "после сжатия — последняя роль");
    assert.doesNotMatch(textOf(model.requests.at(-1)), /РОЛЬ old/);
    await now.stop();
    const secret = now.panel.config["mcp_servers.panel"].env.AGENT_PANEL_SECRET;
    now = null;
    for (const name of readdirSync(home, { recursive: true })) {
      let bytes;
      try { bytes = readFileSync(join(home, name)); } catch { continue; }
      assert.ok(!bytes.includes(secret), `секрет моста записан в ${name}`);
    }
  } finally {
    await now?.stop().catch(() => {});
    await model.close();
    // Windows отпускает файлы завершённого Codex не сразу: остаток во временной папке не страшен.
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* система уберёт */ }
  }
});

test("без секрета моста инструменты не отвечают", async () => {
  const root = mkdtempSync(join(tmpdir(), "ac-codex-tools-"));
  const panel = await startPanelTools({ stateDir: root, tools: [], call: async () => assert.fail("вызов без секрета") });
  try {
    const { command, args, env } = panel.config["mcp_servers.panel"];
    const child = spawn(command, args, { env: { ...process.env, ...env, AGENT_PANEL_SECRET: "чужой" }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stdin.on("error", () => {});
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    await new Promise((done) => child.on("exit", done));
    assert.equal(out, "");
  } finally {
    await panel.close();
    rmSync(root, { recursive: true, force: true });
  }
});
