// Несколько потоков в одном `codex app-server` (этап 0 плана «Codex: группы и сессия на чат»,
// docs/CODEX.md, «Проверено исполнением: несколько потоков»). Настоящий Codex моста и поддельная
// модель на этом компьютере: ни сети, ни подписки, CODEX_HOME — временный. Каждый тест — одно
// допущение B1–B11, на котором стоят «слоты чатов» моста (codex-bridge/chat-slots.mjs).
// Без Codex моста (npm ci в codex-bridge) — пропуск с причиной.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { createHelperThreads } from "../codex-bridge/helper-threads.mjs";
import { startPanelTools } from "../codex-bridge/panel-tools.mjs";
import { createModelGateway, newGatewayKey } from "../console-core/model-gateway/index.mjs";
import { startFakeLlama } from "./fixtures/fake-llama.mjs";

const codex = bundledCodexPath();
const skip = existsSync(codex) ? false : "нет Codex моста (npm ci в codex-bridge)";
const QUIET = { error() {}, log() {}, warn() {} };
// Windows: без бэкенда песочницы команды модели отклоняются; elevated (UAC) не берём — как у
// агента на локальной модели (codex-bridge/local-model.mjs).
const SANDBOX_ARGS = process.platform === "win32" ? ["-c", 'windows.sandbox="unelevated"'] : [];

const message = (text, n) => ({ type: "message", role: "assistant", id: `m${n}`, content: [{ type: "output_text", text }] });
const userText = (text) => [{ type: "text", text, text_elements: [] }];
const lastUserText = (body) => JSON.stringify(body.input.filter((i) => i.role === "user").at(-1)?.content ?? "");
const toolNames = (body) => (body.tools ?? []).flatMap((t) => (t.type === "namespace" ? t.tools.map((x) => `${t.name}.${x.name}`) : [t.name ?? t.type]));

/**
 * Модель-заглушка Responses API. Поток запроса — по заголовку thread-id (его ставит Codex).
 * reply(request) → элемент ответа или Promise с ним; не вернул ничего — «ok». Обрыв клиента
 * (прерванный ход) отмечается в request.aborted.
 */
async function fakeModel(reply = () => null) {
  const requests = [];
  let active = 0;
  const state = { reply, maxActive: 0 };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", async () => {
      if (req.method !== "POST" || !req.url.endsWith("/responses")) { res.writeHead(404); res.end(); return; }
      const request = { n: requests.length + 1, thread: req.headers["thread-id"], meta: JSON.parse(req.headers["x-codex-turn-metadata"] ?? "{}"), body: JSON.parse(raw), aborted: false, done: false };
      requests.push(request);
      res.on("close", () => { if (!request.done) request.aborted = true; });
      active++;
      state.maxActive = Math.max(state.maxActive, active);
      let item;
      try { item = (await state.reply(request)) ?? message("ok", request.n); } finally { active--; }
      if (request.aborted) return;
      request.done = true;
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id: `r${request.n}` } },
        { type: "response.output_item.done", item },
        { type: "response.completed", response: { id: `r${request.n}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    requests, state, port: server.address().port,
    of: (thread) => requests.filter((r) => r.thread === thread),
    close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }),
  };
}

/** CODEX_HOME и рабочая папка. Не во временной папке: её песочница Codex разрешает на запись особо. */
function makeRoot(port) {
  const root = join(process.env.USERPROFILE || homedir(), `.liver-multithread-test-${randomBytes(4).toString("hex")}`);
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  if (port) {
    writeFileSync(join(home, "config.toml"), [
      'model = "gpt-test"', 'model_provider = "fake"', "check_for_update_on_startup = false", "[model_providers.fake]", 'name = "fake"',
      `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"', 'env_key = "FAKE_KEY"', "request_max_retries = 0", "stream_max_retries = 0", "",
    ].join("\n"));
  }
  // Windows отпускает файлы завершённого Codex (его базы sqlite) не сразу: ждём до минуты.
  const remove = async () => {
    try { removeTestDir(root, { timeoutMs: 60_000 }); } catch (error) { console.error(`не убрана временная папка теста: ${root} (${error.code})`); }
  };
  return { root, home, cwd, remove };
}

/** Настоящий app-server: запросы, все уведомления, ожидание конца хода по потоку. */
async function startCodex({ home, cwd, args = [], env = {} }) {
  const child = spawn(codex, ["app-server", "--disable", "shell_snapshot", ...SANDBOX_ARGS, ...args], {
    cwd, env: { ...process.env, CODEX_HOME: home, FAKE_KEY: "x", ...env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  const exited = new Promise((done) => child.once("exit", done));
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr = (stderr + text).slice(-3000); });
  const startedAt = Date.now();
  const pending = new Map();
  const notes = [];
  /** Чем app-server занят: не дождались — без этого не узнать, на чём он встал. */
  const doing = () => `${notes.slice(-15).map((m) => `${m.at} мс ${m.method} ${m.params?.threadId?.slice(-4) ?? ""} ${m.params?.item ? `${m.params.item.type} ${m.params.item.status ?? ""}` : ""}`.trimEnd()).join("\n")}\nstderr: ${stderr}`;
  const waiters = [];
  let next = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method && m.id === undefined) {
      notes.push(Object.assign(m, { at: Date.now() - startedAt }));
      for (const w of [...waiters]) if (w.match(m)) { waiters.splice(waiters.indexOf(w), 1); w.done(m); }
      return;
    }
    if (m.method && m.id !== undefined) { child.stdin.write(`${JSON.stringify({ id: m.id, error: { code: -32601, message: "нет" } })}\n`); return; }
    const entry = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) entry?.fail(new Error(`${entry.method}: ${JSON.stringify(m.error)}`)); else entry?.done(m.result);
  });
  const request = (method, params) => new Promise((done, fail) => { pending.set(++next, { done, fail, method }); child.stdin.write(`${JSON.stringify({ id: next, method, params })}\n`); });
  const waitFor = (match, ms = 60_000) => new Promise((done, fail) => {
    const found = notes.find(match);
    if (found) { done(found); return; }
    const timer = setTimeout(() => fail(new Error(`уведомление не пришло за ${ms} мс; последние:\n${doing()}`)), ms);
    timer.unref();
    waiters.push({ match, done: (m) => { clearTimeout(timer); done(m); } });
  });
  await request("initialize", { clientInfo: { name: "liver_test", version: "1" }, capabilities: { experimentalApi: true } });
  child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
  return {
    request, notes, waitFor,
    /** Начать ход; → Promise конца этого хода (turn/completed этого потока и этого хода). */
    async start(threadId, text, extra = {}) {
      const { turn } = await request("turn/start", { threadId, input: userText(text), ...extra });
      return { id: turn.id, completed: waitFor((m) => m.method === "turn/completed" && m.params.turn.id === turn.id).then((m) => m.params) };
    },
    async turn(threadId, text, extra = {}) { return (await (await this.start(threadId, text, extra)).completed).turn; },
    async stop() { child.stdin.end(); const timer = setTimeout(() => child.kill(), 5000); await exited; clearTimeout(timer); },
  };
}

const threadParams = (cwd, extra = {}) => ({ cwd, approvalPolicy: "never", sandbox: "workspace-write", ...extra });

/** Ждать условия, но не вечно. */
async function until(condition, ms = 30_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

test("B1: ходы двух потоков одного app-server идут одновременно, уведомления хода несут threadId", { skip, timeout: 180_000 }, async (t) => {
  // Модель держит каждый запрос, пока не придут оба: последовательный app-server здесь не дойдёт до второго.
  let release;
  const both = new Promise((done) => { release = done; });
  const model = await fakeModel(async (r) => { if (model.requests.length >= 2) release(); await Promise.race([both, new Promise((d) => setTimeout(d, 20_000).unref())]); return null; });
  const dir = makeRoot(model.port);
  const app = await startCodex(dir);
  t.after(async () => { await app.stop(); await model.close(); await dir.remove(); });

  const a = (await app.request("thread/start", threadParams(dir.cwd))).thread.id;
  const b = (await app.request("thread/start", threadParams(dir.cwd))).thread.id;
  const started = Date.now();
  const [ta, tb] = await Promise.all([app.start(a, "первый"), app.start(b, "второй")]);
  const [ca, cb] = await Promise.all([ta.completed, tb.completed]);
  t.diagnostic(`оба хода за ${Date.now() - started} мс, одновременно в модели: ${model.state.maxActive}`);
  assert.equal(model.state.maxActive, 2, "оба запроса были в модели одновременно");
  assert.deepEqual([ca.turn.status, cb.turn.status], ["completed", "completed"]);
  assert.deepEqual([ca.threadId, cb.threadId], [a, b], "turn/completed — со своим threadId");
  assert.deepEqual(new Set(model.requests.map((r) => r.thread)), new Set([a, b]), "у запроса модели — заголовок thread-id своего потока");

  // Что несёт threadId: всё, что относится к ходу; без него — служебное процесса и thread/started (там thread.id).
  const scoped = new Set();
  const unscoped = new Set();
  for (const m of app.notes) (m.params?.threadId ? scoped : unscoped).add(m.method);
  t.diagnostic(`с threadId: ${[...scoped].sort().join(", ")}`);
  t.diagnostic(`без threadId: ${[...unscoped].sort().join(", ")}`);
  for (const method of ["turn/started", "turn/completed", "item/started", "item/completed"]) {
    assert.ok(scoped.has(method) && !unscoped.has(method), `${method} — всегда с threadId`);
  }
  const startedNotes = app.notes.filter((m) => m.method === "thread/started");
  assert.ok(startedNotes.every((m) => !m.params.threadId && m.params.thread?.id), "thread/started — без threadId, поток в params.thread.id");
});

test("B2: config, инструкции и MCP-сервер panel задаются потоку при thread/start — у каждого свои", { skip, timeout: 180_000 }, async (t) => {
  const model = await fakeModel();
  const dir = makeRoot(model.port);
  const tool = (name) => [{ name, description: name, inputSchema: { type: "object", properties: {} } }];
  const panelA = await startPanelTools({ stateDir: join(dir.root, "state-a"), tools: tool("SendA"), call: async () => ({ success: true, text: "a" }), log: QUIET });
  const panelB = await startPanelTools({ stateDir: join(dir.root, "state-b"), tools: tool("SendB"), call: async () => ({ success: true, text: "b" }), log: QUIET });
  const app = await startCodex(dir);
  t.after(async () => { await app.stop(); await panelA.close(); await panelB.close(); await model.close(); await dir.remove(); });

  const a = (await app.request("thread/start", threadParams(dir.cwd, { developerInstructions: "РОЛЬ-А", config: panelA.config }))).thread.id;
  const b = (await app.request("thread/start", threadParams(dir.cwd, { developerInstructions: "РОЛЬ-Б", config: { ...panelB.config, "features.view_image": false } }))).thread.id;
  const plain = (await app.request("thread/start", threadParams(dir.cwd))).thread.id;
  await Promise.all([app.turn(a, "x"), app.turn(b, "x"), app.turn(plain, "x")]);
  const [ra, rb, rp] = [a, b, plain].map((id) => model.of(id).at(-1).body);
  assert.ok(toolNames(ra).includes("mcp__panel.SendA") && !toolNames(ra).includes("mcp__panel.SendB"), toolNames(ra).join());
  assert.ok(toolNames(rb).includes("mcp__panel.SendB") && !toolNames(rb).includes("mcp__panel.SendA"), toolNames(rb).join());
  assert.ok(!toolNames(rp).some((n) => n.startsWith("mcp__panel")), "поток без config — без чужого panel");
  assert.ok(toolNames(ra).includes("view_image") && !toolNames(rb).includes("view_image"), "features.* — по потоку");
  assert.match(JSON.stringify(ra.input), /РОЛЬ-А/);
  assert.doesNotMatch(JSON.stringify(ra.input), /РОЛЬ-Б/);
  assert.match(JSON.stringify(rb.input), /РОЛЬ-Б/);
});

test("B3: sandboxPolicy хода — у каждого потока своя, держится до смены, команды под ней", { skip, timeout: 240_000 }, async (t) => {
  // Первый запрос хода — команда «создать папку», второй — ответ. Папка — по слову из сообщения.
  const mkdir = (path) => (process.platform === "win32" ? `cmd /d /c mkdir "${path}"` : `mkdir -- '${path}'`);
  const model = await fakeModel((r) => {
    const said = lastUserText(r.body).match(/probe-[a-z0-9-]+/)?.[0];
    // Ответ на команду этого хода — элемент function_call_output после последнего сообщения
    // человека. Не поиск call_id в тексте: у сообщений Codex id вида msg_01a2bc2a-… (UUIDv7,
    // начало — время), и «c2» в нём то есть, то нет — тест падал по часам.
    const answered = r.body.input.slice(r.body.input.findLastIndex((x) => x.role === "user")).some((i) => i.type === "function_call_output");
    if (!said || answered) return null;
    return { type: "function_call", id: `fc${r.n}`, call_id: `c${r.n}`, name: "exec_command", arguments: JSON.stringify({ cmd: mkdir(join(dir.cwd, said)), yield_time_ms: 10_000 }) };
  });
  const dir = makeRoot(model.port);
  const app = await startCodex(dir);
  t.after(async () => { await app.stop(); await model.close(); await dir.remove(); });

  const readOnly = { type: "readOnly" };
  const write = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  const a = (await app.request("thread/start", threadParams(dir.cwd))).thread.id;
  const b = (await app.request("thread/start", threadParams(dir.cwd))).thread.id;
  await Promise.all([app.turn(a, "probe-a1", { sandboxPolicy: readOnly }), app.turn(b, "probe-b1", { sandboxPolicy: write })]);
  await Promise.all([app.turn(a, "probe-a2"), app.turn(b, "probe-b2")]);
  const modes = (id) => model.of(id).map((r) => r.meta.sandbox_mode);
  t.diagnostic(`режим в метаданных запросов: A ${modes(a).join(",")}; B ${modes(b).join(",")}`);
  assert.ok(modes(a).every((m) => m === "read-only"), "A — только чтение, и во втором ходу без sandboxPolicy");
  assert.ok(modes(b).every((m) => m === "workspace-write"), "B — запись в папку, соседний поток её не сбил");
  const made = (name) => existsSync(join(dir.cwd, name));
  t.diagnostic(`папки: a1 ${made("probe-a1")}, a2 ${made("probe-a2")}, b1 ${made("probe-b1")}, b2 ${made("probe-b2")}`);
  assert.ok(made("probe-b1") && made("probe-b2"), "негатив-контроль: под workspaceWrite команда пишет");
  assert.ok(!made("probe-a1") && !made("probe-a2"), "под readOnly — не пишет, и во втором ходу тоже");
});

test("B4: вызов инструмента MCP несёт _meta.threadId своего потока, и при одновременных ходах", { skip, timeout: 180_000 }, async (t) => {
  const call = (n) => ({ type: "function_call", id: `fc${n}`, call_id: `c${n}`, namespace: "mcp__panel", name: "Send", arguments: "{}" });
  let release;
  const both = new Promise((done) => { release = done; });
  const model = await fakeModel(async (r) => {
    const answered = r.body.input.some((i) => i.type === "function_call_output");
    if (answered) return null;
    if (model.requests.filter((x) => !x.body.input.some((i) => i.type === "function_call_output")).length >= 2) release();
    await Promise.race([both, new Promise((d) => setTimeout(d, 20_000).unref())]);
    return call(r.n);
  });
  const dir = makeRoot(model.port);
  const calls = [];
  const panel = await startPanelTools({
    stateDir: join(dir.root, "state"), log: QUIET,
    tools: [{ name: "Send", description: "send", inputSchema: { type: "object", properties: {} } }],
    call: async (tool, args, context) => { calls.push(context.threadId); await new Promise((d) => setTimeout(d, 300)); return { success: true, text: "ok" }; },
  });
  const app = await startCodex(dir);
  t.after(async () => { await app.stop(); await panel.close(); await model.close(); await dir.remove(); });
  // Один и тот же сервер panel у обоих потоков — как у моста.
  const a = (await app.request("thread/start", threadParams(dir.cwd, { config: panel.config }))).thread.id;
  const b = (await app.request("thread/start", threadParams(dir.cwd, { config: panel.config }))).thread.id;
  await Promise.all([app.turn(a, "a"), app.turn(b, "b")]);
  assert.deepEqual([...calls].sort(), [a, b].sort(), "каждый вызов — со своим потоком");
});

test("B5: поток выгружается из памяти (thread/unsubscribe) и продолжается потом с перепиской", { skip, timeout: 180_000 }, async (t) => {
  const model = await fakeModel();
  const dir = makeRoot(model.port);
  const app = await startCodex(dir);
  t.after(async () => { await app.stop(); await model.close(); await dir.remove(); });
  const a = (await app.request("thread/start", threadParams(dir.cwd))).thread.id;
  const b = (await app.request("thread/start", threadParams(dir.cwd))).thread.id;
  await app.turn(a, "слово-ананас");
  await app.turn(b, "слово-груша");
  const loaded = async () => (await app.request("thread/loaded/list", {})).data;
  assert.deepEqual(new Set(await loaded()), new Set([a, b]));
  const result = await app.request("thread/unsubscribe", { threadId: a });
  t.diagnostic(`thread/unsubscribe → ${JSON.stringify(result)}`);
  // Выгрузка — не сразу: app-server закрывает поток без подписчиков сам и шлёт thread/closed.
  const closedAt = Date.now();
  const closed = await app.waitFor((m) => m.method === "thread/closed" && m.params.threadId === a, 90_000).then(() => true, () => false);
  t.diagnostic(`thread/closed через ${Date.now() - closedAt} мс: ${closed}`);
  const gone = !(await loaded()).includes(a);
  assert.ok(gone, "A выгружен из памяти");
  assert.ok((await loaded()).includes(b), "B остался");
  await assert.rejects(app.request("turn/start", { threadId: a, input: userText("x") }), "выгруженному ходу без resume — отказ");
  const resumed = await app.request("thread/resume", { threadId: a, ...threadParams(dir.cwd) });
  assert.equal(resumed.thread.id, a);
  await app.turn(a, "дальше");
  assert.match(JSON.stringify(model.of(a).at(-1).body.input), /слово-ананас[^]*дальше/, "переписка на месте");
  assert.doesNotMatch(JSON.stringify(model.of(a).at(-1).body.input), /слово-груша/);
});

test("B6: после перезапуска app-server продолжаются все потоки; ветка (fork) — тоже", { skip, timeout: 240_000 }, async (t) => {
  const model = await fakeModel();
  const dir = makeRoot(model.port);
  let app = await startCodex(dir);
  t.after(async () => { await app?.stop(); await model.close(); await dir.remove(); });
  const words = ["слово-один", "слово-два", "слово-три"];
  const ids = [];
  const lastTurn = {};
  for (const word of words) {
    const id = (await app.request("thread/start", threadParams(dir.cwd))).thread.id;
    ids.push(id);
    lastTurn[id] = (await app.turn(id, word)).id;
  }
  await app.stop();
  app = await startCodex(dir);
  const resumed = await Promise.all(ids.map((threadId) => app.request("thread/resume", { threadId, ...threadParams(dir.cwd) })));
  assert.deepEqual(resumed.map((r) => r.thread.id), ids, "те же потоки");
  await Promise.all(ids.map((id) => app.turn(id, "дальше")));
  ids.forEach((id, i) => {
    const text = JSON.stringify(model.of(id).at(-1).body.input);
    assert.match(text, new RegExp(`${words[i]}[^]*дальше`), `поток ${i + 1}: своя переписка`);
    for (const other of words.filter((w) => w !== words[i])) assert.doesNotMatch(text, new RegExp(other));
  });
  const forked = await app.request("thread/fork", { threadId: ids[0], lastTurnId: lastTurn[ids[0]], ...threadParams(dir.cwd) });
  assert.notEqual(forked.thread.id, ids[0]);
  await app.turn(forked.thread.id, "ветка");
  const text = JSON.stringify(model.of(forked.thread.id).at(-1).body.input);
  assert.match(text, /слово-один[^]*ветка/, "ветка — с перепиской до своего хода");
  assert.doesNotMatch(text, /дальше/, "без хода после lastTurnId");
});

test("B7: прерывание хода A не трогает идущий ход B", { skip, timeout: 180_000 }, async (t) => {
  let releaseB;
  const holdB = new Promise((done) => { releaseB = done; });
  const model = await fakeModel(async (r) => {
    // Держит, пока ход не прервут (unref: таймер не держит процесс тестов).
    if (/долгий/.test(lastUserText(r.body))) { await new Promise((d) => setTimeout(d, 60_000).unref()); return null; }
    await holdB;
    return message("ответ-б", r.n);
  });
  const dir = makeRoot(model.port);
  const app = await startCodex(dir);
  t.after(async () => { releaseB(); await app.stop(); await model.close(); await dir.remove(); });
  const a = (await app.request("thread/start", threadParams(dir.cwd))).thread.id;
  const b = (await app.request("thread/start", threadParams(dir.cwd))).thread.id;
  const ta = await app.start(a, "долгий");
  const tb = await app.start(b, "короткий");
  assert.ok(await until(() => model.of(a).length && model.of(b).length), "оба хода дошли до модели");
  await app.request("turn/interrupt", { threadId: a, turnId: ta.id });
  const ca = await ta.completed;
  assert.equal(ca.turn.status, "interrupted");
  assert.ok(await until(() => model.of(a)[0].aborted, 5000), "запрос A к модели оборван");
  assert.ok(!model.of(b)[0].aborted, "запрос B жив");
  releaseB();
  const cb = await tb.completed;
  assert.equal(cb.turn.status, "completed", "B закончился как обычно");
  const answer = app.notes.find((m) => m.method === "item/completed" && m.params.threadId === b && m.params.item.type === "agentMessage");
  assert.match(JSON.stringify(answer?.params.item.content ?? answer?.params.item.text ?? ""), /ответ-б/);
  // Номер хода чужого потока: прерывание по threadId A ход B не трогает.
  const ta2 = await app.start(a, "долгий");
  const tb2 = await app.start(b, "долгий");
  assert.ok(await until(() => model.of(a).length >= 2 && model.of(b).length >= 2), "вторые ходы дошли до модели");
  const wrong = await app.request("turn/interrupt", { threadId: a, turnId: tb2.id }).then((r) => `принято ${JSON.stringify(r)}`, (e) => `отказ ${e.message}`);
  t.diagnostic(`turn/interrupt(поток A, ход B) → ${wrong}`);
  await new Promise((d) => setTimeout(d, 1000));
  assert.ok(!model.of(b)[1].aborted, "ход B после чужого прерывания жив");
  await app.request("turn/interrupt", { threadId: b, turnId: tb2.id });
  assert.equal((await tb2.completed).turn.status, "interrupted");
  const a2 = await Promise.race([ta2.completed.then((c) => c.turn.status), new Promise((d) => setTimeout(() => d("идёт"), 500))]);
  t.diagnostic(`ход A после turn/interrupt(поток A, ход B): ${a2}`);
  if (a2 === "идёт") await app.request("turn/interrupt", { threadId: a, turnId: ta2.id });
  await ta2.completed;
});

test("B8: команды и просмотр картинок выключаются потоку; правку файлов держит песочница хода", { skip, timeout: 240_000 }, async (t) => {
  const OFF = { "features.shell_tool": false, "features.unified_exec": false, "features.view_image": false, include_apply_patch_tool: false };
  // Модель упрямо зовёт команду и на потоке без команд, а потом правку файла: исполниться не должно ни то, ни другое.
  const mkdir = (path) => (process.platform === "win32" ? `cmd /d /c mkdir "${path}"` : `mkdir -- '${path}'`);
  const model = await fakeModel((r) => {
    const said = lastUserText(r.body).match(/probe-[a-z]+/)?.[0];
    const outputs = r.body.input.slice(r.body.input.findLastIndex((i) => i.role === "user")).filter((i) => /_call_output$/.test(i.type)).length;
    if (!said || outputs >= 2) return null;
    if (outputs === 0) return { type: "function_call", id: `fc${r.n}`, call_id: `c${r.n}`, name: "exec_command", arguments: JSON.stringify({ cmd: mkdir(join(dir.cwd, said)), yield_time_ms: 10_000 }) };
    return { type: "custom_tool_call", id: `ct${r.n}`, call_id: `p${r.n}`, name: "apply_patch", input: `*** Begin Patch\n*** Add File: ${said}.txt\n+x\n*** End Patch\n` };
  });
  const dir = makeRoot(model.port);
  const app = await startCodex(dir);
  t.after(async () => { await app.stop(); await model.close(); await dir.remove(); });
  // Модель известного семейства: у неё Codex объявляет и apply_patch.
  const guest = (await app.request("thread/start", threadParams(dir.cwd, { model: "gpt-5.5", config: OFF }))).thread.id;
  const owner = (await app.request("thread/start", threadParams(dir.cwd, { model: "gpt-5.5" }))).thread.id;
  const write = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  await Promise.all([app.turn(guest, "probe-guest", { sandboxPolicy: { type: "readOnly" } }), app.turn(owner, "probe-owner", { sandboxPolicy: write })]);
  const [g, o] = [guest, owner].map((id) => toolNames(model.of(id)[0].body));
  t.diagnostic(`инструменты гостя: ${g.join(", ")}`);
  t.diagnostic(`инструменты владельца: ${o.join(", ")}`);
  for (const name of ["exec_command", "write_stdin", "view_image"]) {
    assert.ok(o.includes(name), `у владельца есть ${name}`);
    assert.ok(!g.includes(name), `у гостя нет ${name}`);
  }
  // apply_patch объявлен по семейству модели, ключом config он не снимается: запись держит песочница.
  assert.ok(g.includes("apply_patch") && o.includes("apply_patch"), "apply_patch конфигом не выключается");
  assert.ok(existsSync(join(dir.cwd, "probe-owner")), "негатив-контроль: у владельца команда исполнена");
  assert.ok(existsSync(join(dir.cwd, "probe-owner.txt")), "негатив-контроль: у владельца правка файла применена");
  assert.ok(!existsSync(join(dir.cwd, "probe-guest")), "у гостя вызов команды не исполнен");
  assert.ok(!existsSync(join(dir.cwd, "probe-guest.txt")), "у гостя правка файла под readOnly не применена");
  const outputs = model.of(guest).at(-1).body.input.filter((i) => /_call_output$/.test(i.type)).map((i) => JSON.stringify(i.output).slice(0, 160));
  t.diagnostic(`ответы Codex гостю: ${outputs.join(" | ")}`);
});

test("B9: модель этой машины — два потока при concurrency 1 встают в очередь шлюза без 503", { skip, timeout: 240_000 }, async (t) => {
  let running = 0;
  let maxRunning = 0;
  const upstreamKey = newGatewayKey();
  const agentKey = newGatewayKey();
  const llama = await startFakeLlama({ apiKey: upstreamKey, script: async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((d) => setTimeout(d, 1500));
    running--;
    return { text: "ok" };
  } });
  const gw = createModelGateway({ upstream: llama.url, upstreamKey, agents: { helper: agentKey }, model: "qwen-test", keepaliveMs: 0, concurrency: 1 });
  const { url } = await gw.listen();
  const dir = makeRoot(null);
  const provider = [
    'model_provider="local"', 'model_providers.local.name="local"', `model_providers.local.base_url="${url}"`, 'model_providers.local.wire_api="responses"',
    'model_providers.local.env_key="LIVER_LOCAL_KEY"', "model_providers.local.request_max_retries=0", "model_providers.local.stream_max_retries=1",
    "model_context_window=32768", 'model_reasoning_summary="none"', 'web_search="disabled"', "check_for_update_on_startup=false",
  ].flatMap((value) => ["-c", value]);
  const app = await startCodex({ ...dir, args: provider, env: { LIVER_LOCAL_KEY: agentKey } });
  t.after(async () => { await app.stop(); await gw.close(); await llama.close(); await dir.remove(); });
  const ids = [];
  for (let i = 0; i < 2; i++) ids.push((await app.request("thread/start", threadParams(dir.cwd, { model: "qwen-test" }))).thread.id);
  const started = Date.now();
  const turns = await Promise.all(ids.map((id, i) => app.turn(id, `вопрос ${i}`)));
  t.diagnostic(`два хода за ${Date.now() - started} мс; статус шлюза: ${JSON.stringify(gw.status()).slice(0, 300)}`);
  assert.deepEqual(turns.map((x) => x.status), ["completed", "completed"], JSON.stringify(turns.map((x) => x.error ?? null)));
  assert.equal(maxRunning, 1, "в модели — по одному");
  assert.equal(llama.requests.length, 2, "без повторов");
  assert.ok(!JSON.stringify(gw.status()).includes("queue_full") && !JSON.stringify(gw.status()).includes("queue_timeout"), "очередь без отказов");
});

test("B10: поток гостя без команд и картинок и только на чтение — и после thread/resume, и после thread/fork", { skip, timeout: 300_000 }, async (t) => {
  // Как у моста (bridge.mjs, restrictedThreadConfig): свой канал panel профиля restricted и выключенные команды и картинки.
  const OFF = { "features.shell_tool": false, "features.unified_exec": false, "features.view_image": false };
  const SHELL = ["exec_command", "write_stdin", "shell", "view_image"];
  const model = await fakeModel();
  const dir = makeRoot(model.port);
  const send = [{ name: "Send", description: "send", inputSchema: { type: "object", properties: {} } }];
  const panel = await startPanelTools({ stateDir: join(dir.root, "state"), log: QUIET, tools: send, profiles: { full: ["Send"], restricted: ["Send"] }, call: async () => ({ success: true, text: "ok" }) });
  let app = await startCodex(dir);
  t.after(async () => { await app?.stop(); await panel.close(); await model.close(); await dir.remove(); });
  const guestParams = threadParams(dir.cwd, { sandbox: "read-only", config: { ...panel.configFor("restricted"), ...OFF } });
  const ownerParams = threadParams(dir.cwd, { config: panel.config });
  const RO = { sandboxPolicy: { type: "readOnly" } };
  const started = await app.request("thread/start", guestParams);
  // По ответу мост сверяет песочницу потока гостя (bridge.mjs, checkGuestThread).
  assert.equal(started.sandbox?.type, "readOnly", "thread/start: ответ называет песочницу потока");
  const guest = started.thread.id;
  const owner = (await app.request("thread/start", ownerParams)).thread.id;
  const lastGuestTurn = (await app.turn(guest, "гость-1", RO)).id;
  await app.turn(owner, "владелец-1");
  const check = (id, what) => {
    const request = model.of(id).at(-1);
    const names = toolNames(request.body);
    for (const name of SHELL) assert.ok(!names.includes(name), `${what}: у гостя нет ${name} (${names.join(", ")})`);
    assert.ok(names.includes("mcp__panel.Send"), `${what}: инструменты panel на месте (${names.join(", ")})`);
    assert.equal(request.meta.sandbox_mode, "read-only", `${what}: песочница только на чтение`);
  };
  check(guest, "thread/start");
  assert.ok(toolNames(model.of(owner).at(-1).body).includes("exec_command"), "негатив-контроль: у владельца команды есть");

  // Мост перезапущен: поток гостя продолжается теми же параметрами (initializeCodexThread, common).
  await app.stop();
  app = await startCodex(dir);
  const resumed = await app.request("thread/resume", { threadId: guest, ...guestParams });
  assert.equal(resumed.sandbox?.type, "readOnly", "thread/resume: ответ называет песочницу потока");
  await app.turn(guest, "гость-2", RO);
  check(guest, "thread/resume");
  // Обрыв посреди хода: ветка до последнего целого хода — с теми же параметрами.
  const forked = await app.request("thread/fork", { threadId: guest, lastTurnId: lastGuestTurn, ...guestParams });
  assert.equal(forked.sandbox?.type, "readOnly", "thread/fork: ответ называет песочницу потока");
  await app.turn(forked.thread.id, "гость-ветка", RO);
  check(forked.thread.id, "thread/fork");

  // Почему мост передаёт их при каждом resume и fork: выключенные команды и картинки поток сам
  // не помнит (config — не часть потока), помнит только песочницу.
  await app.stop();
  app = await startCodex(dir);
  await app.request("thread/resume", { threadId: guest, cwd: dir.cwd });
  await app.turn(guest, "гость-3");
  const bare = model.of(guest).at(-1);
  t.diagnostic(`resume без параметров: команды ${toolNames(bare.body).filter((n) => SHELL.includes(n)).join(",") || "нет"}; песочница ${bare.meta.sandbox_mode}`);
  assert.ok(toolNames(bare.body).includes("exec_command"), "без config поток гостя снова с командами — значит, config нужен на каждом resume и fork");
  assert.equal(bare.meta.sandbox_mode, "read-only", "песочницу поток помнит");
});

for (const [version, args, spawnArgs] of [
  ["v1", [], { message: "помощнику" }],
  ["v2", ["--enable", "multi_agent_v2"], { message: "помощнику", task_name: "helper" }],
]) {
  test(`B11: помощник агента (${version}) — свой поток; мост узнаёт его по записи вызова и видит, работает ли он`, { skip, timeout: 180_000 }, async (t) => {
    let release;
    const held = new Promise((done) => { release = done; });
    let main = null;
    // Модель агента зовёт помощника и заканчивает ход; запрос помощника ждёт, пока его не отпустят.
    const model = await fakeModel(async (r) => {
      if (r.thread !== main) { await held; return null; }
      if (r.body.input.some((i) => i.type === "function_call_output")) return null;
      const tools = r.body.tools ?? [];
      const namespace = tools.some((x) => x.name === "spawn_agent") ? undefined : tools.find((x) => x.type === "namespace" && x.tools.some((y) => y.name === "spawn_agent"))?.name ?? "multi_agent_v1";
      return { type: "function_call", id: `fc${r.n}`, call_id: `c${r.n}`, ...(namespace ? { namespace } : {}), name: "spawn_agent", arguments: JSON.stringify(spawnArgs) };
    });
    const dir = makeRoot(model.port);
    const app = await startCodex({ ...dir, args });
    t.after(async () => { release(); await app.stop(); await model.close(); await dir.remove(); });
    main = (await app.request("thread/start", threadParams(dir.cwd))).thread.id;
    const helpers = createHelperThreads({ isOwn: (id) => id === main, every: () => null, clear: () => {} });
    let seen = 0;
    const replay = () => { const foreign = []; for (; seen < app.notes.length; seen++) if (helpers.note(app.notes[seen]) && app.notes[seen].params.threadId === main) foreign.push(app.notes[seen].method); return foreign; };

    const turn = await app.turn(main, "раздай работу");
    assert.equal(turn.status, "completed", JSON.stringify(turn.error ?? null));
    const helperStarted = await app.waitFor((m) => m.method === "turn/started" && m.params.threadId !== main);
    const helper = helperStarted.params.threadId;
    t.diagnostic(app.notes.filter((m) => /^(thread\/started|turn\/|item\/(started|completed))/.test(m.method))
      .map((m) => `${m.params.threadId === helper ? "помощник" : "агент"} ${m.method} ${m.params.item?.type ?? ""} ${m.params.item?.tool ?? m.params.item?.kind ?? ""}`.trim()).join("; "));
    assert.deepEqual(replay(), [], "события агента — не помощника");
    assert.ok(!app.notes.some((m) => m.method === "thread/started" && m.params.thread.id === helper), "о рождении помощника app-server не сообщает");
    assert.equal(helpers.working(main), true, "ход агента кончился, помощник работает");

    release();
    await app.waitFor((m) => m.method === "turn/completed" && m.params.threadId === helper);
    replay();
    assert.equal(helpers.working(main), false, "ход помощника кончился");
  });
}
