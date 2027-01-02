// Сервер моделей (console-core/model-server/): настройка и «выключено по умолчанию», проверка
// движка по sha256, командная строка llama-server без ключа, демон с поддельным движком
// (tests/fixtures/fake-llama.mjs — скрипт Node вместо llama-server, без модели и видеокарты),
// перезапуск с выдержкой, сон, канал управления и его защита, ключи агентов отпечатками, один
// демон на машину, никаких сирот после жёсткого снятия демона, связка с обоими супервизорами.
import "./fixtures/clean-agent-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CODEX_PROVIDER_LIMITS, CONTROL_PIPE_HOST, DAEMON_SCRIPT, controlEndpoint, ModelServerError, agentsFile, cacheRamFor, configFile, controlRequest, engineArgs, engineFile,
  issueAgentKey, logFile, modelServerStatus, modelServerWanted, readConfig, readModelServer, sleepSecondsFor,
  stateFile, stopModelServer, threadsFor, tokenFile, verifyEngine,
} from "../console-core/model-server/index.mjs";
import { ensureModelServer } from "../console-core/model-server/ensure.mjs";
import { kindOfLine } from "../console-core/model-server/engine.mjs";
import { runDaemon } from "../console-core/model-server/daemon.mjs";
import { parseAgents } from "../console-core/model-server/daemon-agents.mjs";
import { noteFits, recentCrashes } from "../console-core/model-server/daemon-cuda.mjs";
import { latestError } from "../console-core/model-server/daemon-health.mjs";
import { engineEnv, launchSettings, ownDevice } from "../console-core/model-server/daemon-launch.mjs";
import { configChanges, engineConfigKey } from "../console-core/model-server/daemon-settings.mjs";
import { parseSpend, summarizeSpend } from "../console-core/model-server/daemon-spend.mjs";
import { GATEWAY_DEFAULTS, createModelGateway, gatewayKeyDigest, newGatewayKey } from "../console-core/model-gateway/index.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { messageOf, translator } from "../console-core/i18n.mjs";
import { supervisorSource } from "./helpers/supervisor-source.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FAKE = join(ROOT, "tests", "fixtures", "fake-llama.mjs");
const GiB = 1024 ** 3;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Что было у демона, когда ожидание не сбылось: состояние и хвост его журнала (без секретов — их там нет).
let diagnose = null;
async function until(fn, { timeoutMs = 20_000, stepMs = 50, what = "условие" } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`не дождались: ${what}${diagnose ? `\n${diagnose()}` : ""}`);
    await sleep(stepMs);
  }
}
const HW = {
  platform: process.platform,
  cpu: { physicalCores: 12, logicalCores: 20 },
  memory: { totalBytes: 32 * GiB, availableBytes: 20 * GiB },
  gpus: [
    { name: "Intel(R) UHD Graphics 770", vendor: "intel", integrated: true, vramBytes: 16 * GiB },
    { name: "NVIDIA GeForce RTX 5080", vendor: "nvidia", integrated: false, vramBytes: 16 * GiB },
  ],
};

/** Каталог консоли, движок (копия поддельного), модель и настройка — во временной папке. */
function setup(t, { config = {}, backend = "vulkan", extraEnv = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "model-server-"));
  const data = join(dir, "data");
  const env = {
    ...process.env,
    AGENT_CONSOLE_HOME: join(data, "panel"),
    AGENT_CONSOLE_CLAUDE_CHANNELS: join(data, "agents", "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(data, "agents", "codex"),
    AGENT_CONSOLE_SECRETARY_HOME: join(data, "secretary"),
    AGENT_CONSOLE_MODEL_ENGINE_RUNNER: "node",
    FAKE_LLAMA_RECORD: join(dir, "record.jsonl"),
    ...extraEnv,
  };
  for (const name of Object.keys(env)) if (/^FAKE_LLAMA_/.test(name) && !(name in extraEnv) && name !== "FAKE_LLAMA_RECORD") delete env[name];
  const engineDir = join(data, "runtime", "llama", `b1-${backend}`);
  mkdirSync(engineDir, { recursive: true });
  copyFileSync(FAKE, join(engineDir, "llama-server.mjs"));
  writeFileSync(join(engineDir, "ggml.dll"), "library");
  const marker = (files) => writeFileSync(join(engineDir, "installed.json"), JSON.stringify({ version: 1, build: "b1", backend, target: "test", server: "llama-server.mjs", files }));
  marker({ "llama-server.mjs": sha(readFileSync(FAKE)), "ggml.dll": sha("library") });
  mkdirSync(join(data, "runtime", "models"), { recursive: true });
  writeFileSync(join(data, "runtime", "models", "tiny-Q4.gguf"), "GGUF fake weights");
  const writeConfig = (extra = {}) => {
    mkdirSync(join(data, "panel", "model-server"), { recursive: true });
    writeFileSync(configFile(env), JSON.stringify({ enabled: true, engine: `b1-${backend}`, model: "tiny-Q4.gguf", template: "qwen35-panel", ...config, ...extra }));
  };
  const record = () => (existsSync(env.FAKE_LLAMA_RECORD) ? readFileSync(env.FAKE_LLAMA_RECORD, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const handles = [];
  const children = [];
  t.after(async () => {
    for (const h of handles) await h.stop?.().catch(() => {});
    await stopModelServer(env).catch(() => {});
    for (const c of children) { try { process.kill(c.pid, "SIGKILL"); } catch { /* вышел */ } }
    for (const r of record()) { try { process.kill(r.pid, "SIGKILL"); } catch { /* вышел */ } }
    removeTestDir(dir);
  });
  return { dir, data, env, engineDir, marker, writeConfig, record, handles, children };
}

/** Демон в этом же процессе: подставное железо, короткие выдержки. */
async function daemon(s, options = {}) {
  const handle = await runDaemon({ env: s.env, hardware: HW, onExitHook: false, engineOptions: { backoffMs: [100], pollMs: 50, healthMs: 200, memoryMs: 60_000, ...options.engineOptions } });
  s.handles.push(handle);
  diagnose = () => {
    let tail = "";
    try { tail = readFileSync(join(s.env.AGENT_CONSOLE_HOME, "model-server", "daemon.log"), "utf8").split("\n").slice(-6).join("\n"); } catch (e) { tail = `журнала нет: ${e.code}`; }
    // Сводка portable-tests показывает только строки с «error:» — каждой строке своя метка.
    const runs = s.record().length;
    const probe = spawnSync(process.execPath, [FAKE, "--port", "0"], { windowsHide: true, env: { ...s.env, LLAMA_API_KEY: "k".repeat(40) }, timeout: 3000, encoding: "utf8" });
    const lines = [`status=${JSON.stringify(handle.status?.())}`, `fake runs recorded=${runs}`,
      `fake direct: code=${probe.status} signal=${probe.signal} err=${String(probe.error?.code ?? "")} stderr=${JSON.stringify(String(probe.stderr ?? "").slice(0, 600))}`,
      ...tail.split("\n")];
    return lines.map((line) => `diag error: ${line}`).join("\n");
  };
  return handle;
}

/** POST на порт 127.0.0.1 или в трубу ({ socketPath }) — канал управления на Windows. */
function post(port, path, { headers = {}, body = "{}" } = {}) {
  return new Promise((ok, fail) => {
    const where = typeof port === "object" ? (port.socketPath ? { socketPath: port.socketPath } : { host: "127.0.0.1", port: port.port }) : { host: "127.0.0.1", port };
    const req = http.request({ ...where, path, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { text += c; });
      res.on("end", () => ok({ status: res.statusCode, text }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

// --- чистые решения ---------------------------------------------------------------------------

test("командная строка llama-server: флаги спайка, ключа нет, устройство и бэкенд", () => {
  const base = { modelPath: "/m/x.gguf", port: 4242, template: "/t/q.jinja", contextSize: 32768, parallel: 1, threads: 10, sleepIdleSeconds: 900, cacheRamMiB: 4096 };
  const vulkan = engineArgs({ ...base, backend: "vulkan", device: "Vulkan0" });
  const joined = vulkan.join(" ");
  for (const part of ["--host 127.0.0.1", "--port 4242", "--no-webui", "--no-slots", "--jinja", "--chat-template-file /t/q.jinja", "--reasoning off",
    "-c 32768", "-np 1", "--kv-unified", "-t 10", "--sleep-idle-seconds 900", "--cache-ram 4096", "-ngl 99", "--device Vulkan0"]) {
    assert.ok(joined.includes(part), part);
  }
  assert.ok(!vulkan.includes("--api-key") && !vulkan.includes("--api-key-file"), "ключ — только переменной LLAMA_API_KEY");
  assert.deepEqual(engineArgs({ ...base, backend: "cpu", device: "Vulkan0" }).slice(-4), ["-ngl", "0", "--device", "none"]);
  assert.ok(!engineArgs({ ...base, backend: "metal", device: "Metal0" }).includes("--device"), "Metal — одно устройство");
  assert.ok(!engineArgs({ ...base, backend: "vulkan", device: null }).includes("--device"), "устройство не нашлось — без --device (запись в журнале)");
});

test("потоки, выгрузка и кэш по железу (PLAN 5.2)", () => {
  assert.equal(threadsFor({ cpu: { physicalCores: 12 } }), 10);
  assert.equal(threadsFor({ cpu: { physicalCores: 2 } }), 1);
  assert.equal(threadsFor(null), 2);
  assert.equal(sleepSecondsFor(16 * GiB), 300);
  assert.equal(sleepSecondsFor(8 * GiB), 300);
  assert.equal(sleepSecondsFor(32 * GiB), 900);
  assert.equal(cacheRamFor(16 * GiB), 1024);
  assert.equal(cacheRamFor(64 * GiB), 4096);
});

test("ключи провайдера local у Codex (PLAN 5.10, вопрос 3): без повторов, тишина дольше шлюза", () => {
  assert.equal(CODEX_PROVIDER_LIMITS.request_max_retries, 0);
  assert.equal(CODEX_PROVIDER_LIMITS.stream_max_retries, 0);
  assert.ok(CODEX_PROVIDER_LIMITS.stream_idle_timeout_ms > GATEWAY_DEFAULTS.idleTimeoutMs);
});

test("вид ошибки движка по строке журнала; окружение движка без чужих LLAMA_* и ключа агента", () => {
  assert.equal(kindOfLine("ggml_vulkan: vk::Device::allocateMemory: ErrorOutOfDeviceMemory"), "out_of_memory");
  assert.equal(kindOfLine("main: couldn't bind HTTP server socket, hostname: 127.0.0.1, port: 80"), "port_busy");
  assert.equal(kindOfLine("llama_model_load: error loading model: tensor data is not within file bounds"), "model_load_failed");
  assert.equal(kindOfLine("srv  update_slots: all slots are idle"), null);
  const env = engineEnv({ PATH: "p", LLAMA_ARG_THREADS: "64", llama_api_key: "old", LIVER_LOCAL_KEY: "agent" }, "k".repeat(43));
  assert.deepEqual(env, { PATH: "p", LLAMA_API_KEY: "k".repeat(43) });
});

test("шлюз принимает отпечатки ключей и новый адрес движка", async (t) => {
  const key = newGatewayKey();
  const gateway = createModelGateway({ upstream: "http://127.0.0.1:9", upstreamKey: newGatewayKey(), agents: { a: { sha256: gatewayKeyDigest(key) } } });
  const { port } = await gateway.listen();
  t.after(() => gateway.close());
  const call = (k) => post(port, "/liver/v1/turn-class", { headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${k}` }, body: JSON.stringify({ class: "dm" }) });
  assert.equal((await call(key)).status, 204, "ключ по отпечатку принят");
  assert.equal((await call(newGatewayKey())).status, 401);
  assert.throws(() => gateway.setAgents({ a: { sha256: "xyz" } }), /sha256/);
  assert.throws(() => gateway.setUpstream("http://example.com:80"), /loopback/);
  gateway.setUpstream("http://127.0.0.1:10");
  assert.equal(gateway.status().upstreamReady, null);
});

// --- настройка: выключено по умолчанию --------------------------------------------------------

test("нет настройки — локальные модели выключены, ensure никого не запускает", (t) => {
  const s = setup(t);
  let spawned = 0;
  const spawnImpl = () => { spawned++; return { once() {}, unref() {} }; };
  assert.equal(readConfig(s.env), null);
  assert.equal(modelServerWanted(s.env), false);
  assert.equal(ensureModelServer(s.env, { spawnImpl }), "disabled");
  s.writeConfig({ enabled: false });
  assert.equal(ensureModelServer(s.env, { spawnImpl }), "disabled");
  writeFileSync(configFile(s.env), "{ broken");
  assert.deepEqual([readConfig(s.env).enabled, readConfig(s.env).error], [false, "config"]);
  assert.equal(ensureModelServer(s.env, { spawnImpl }), "disabled");
  for (const bad of [{ engine: "../escape" }, { model: "..\\x.gguf" }, { template: "../../etc" }, { engine: null }]) {
    s.writeConfig(bad);
    assert.equal(modelServerWanted(s.env), false, JSON.stringify(bad));
  }
  assert.equal(spawned, 0);
  s.writeConfig();
  let call = null;
  assert.equal(ensureModelServer(s.env, { spawnImpl: (...args) => { call = args; return { once() {}, unref() {} }; } }), "started");
  assert.deepEqual([call[1], call[2].detached], [[DAEMON_SCRIPT], true], "демон — отдельный процесс, не ребёнок вызвавшего");
  const config = readConfig(s.env);
  assert.deepEqual([config.modelId, config.contextSize, config.parallel], ["tiny-q4", 32768, 1]);
});

test("проверка движка: sha каждого файла, подмена и пропажа — отказ ключом, не запуск", async (t) => {
  const s = setup(t);
  const engine = await verifyEngine(s.engineDir);
  assert.equal(engine.backend, "vulkan");
  writeFileSync(join(s.engineDir, "ggml.dll"), "planted");
  const mismatch = await verifyEngine(s.engineDir).catch((e) => e);
  assert.ok(mismatch instanceof ModelServerError);
  assert.equal(mismatch.kind, "engine_sha_mismatch");
  assert.equal(mismatch.key, "models.server.error.engine_sha_mismatch");
  assert.match(messageOf(mismatch, translator("en")), /ggml\.dll changed after installation/);
  rmSync(join(s.engineDir, "ggml.dll"));
  assert.equal((await verifyEngine(s.engineDir).catch((e) => e)).kind, "engine_file_missing");
  s.marker({ "llama-server.mjs": sha(readFileSync(FAKE)), "../outside.dll": sha("x") });
  assert.equal((await verifyEngine(s.engineDir).catch((e) => e)).kind, "engine_marker");
  s.marker({ "other.exe": sha("x") });
  assert.equal((await verifyEngine(s.engineDir).catch((e) => e)).kind, "engine_marker", "server обязан быть среди проверяемых файлов");
  rmSync(join(s.engineDir, "installed.json"));
  assert.equal((await verifyEngine(s.engineDir).catch((e) => e)).kind, "engine_missing");
});

// --- демон с поддельным движком ---------------------------------------------------------------

test("демон: движок готов, ключ шлюза — переменной, ключ агента работает через шлюз, канал закрыт", { timeout: 60_000 }, async (t) => {
  const s = setup(t);
  s.writeConfig({ threads: 3, cacheRamMiB: 256 });
  const d = await daemon(s);
  await until(() => d.status().state === "ready", { what: "движок готов" });

  const [run] = s.record();
  assert.ok(run.keyInEnv, "ключ к движку пришёл переменной LLAMA_API_KEY");
  assert.equal(run.keyInArgv, false, "и не командной строкой");
  assert.equal(realpathSync(run.cwd).toLowerCase(), realpathSync(s.engineDir).toLowerCase(), "рабочая папка — папка движка");
  const argv = run.argv.join(" ");
  assert.match(argv, /--device Vulkan0/, "устройство — дискретная по имени из --list-devices, не встроенная");
  assert.match(argv, /-t 3 /);
  assert.match(argv, /--sleep-idle-seconds 900/, "32 ГБ — выгрузка через 15 минут");
  assert.match(argv, /--chat-template-file \S*qwen35-panel\.jinja/);

  const state = readModelServer(s.env);
  const control = controlEndpoint(state);
  assert.ok(state.alive && control && state.gatewayPort);
  // Windows: канал управления — труба, TCP-порта у него нет (песочница без elevated достаёт TCP).
  if (process.platform === "win32") assert.deepEqual([Boolean(control.socketPath), state.controlPort, control.host], [true, undefined, CONTROL_PIPE_HOST]);
  else assert.ok(control.port > 0 && !state.controlPipe);
  // Без ключа канала, с чужим ключом, из браузера, с чужим Host — отказ.
  const token = readFileSync(tokenFile(s.env), "utf8").trim();
  const ctl = (path, headers) => post(control, path, { headers: { host: control.host, ...headers } });
  assert.equal((await ctl("/control/status", {})).status, 401);
  assert.equal((await ctl("/control/status", { authorization: `Bearer ${newGatewayKey()}` })).status, 401);
  assert.equal((await ctl("/control/status", { authorization: `Bearer ${token}`, origin: "http://evil.example" })).status, 403);
  assert.equal((await ctl("/control/status", { authorization: `Bearer ${token}`, host: "evil.example" })).status, 403);
  assert.equal((await ctl("/control/../status", { authorization: `Bearer ${token}` })).status, 404);
  assert.equal((await ctl("/control/status", { authorization: `Bearer ${token}` })).status, 200);
  await assert.rejects(issueAgentKey("../x", s.env), (e) => e.kind === "bad_agent");

  // Ключ агента: выдаёт демон, на диске — только отпечаток; через шлюз ход доходит до движка.
  const key = await issueAgentKey("helper", s.env);
  assert.ok(key.length >= 32);
  const stored = readFileSync(agentsFile(s.env), "utf8");
  assert.ok(!stored.includes(key) && stored.includes(gatewayKeyDigest(key)));
  const ask = (k) => post(state.gatewayPort, "/v1/responses", { headers: { host: `127.0.0.1:${state.gatewayPort}`, authorization: `Bearer ${k}` },
    body: JSON.stringify({ model: "x", input: [{ role: "user", content: [{ type: "input_text", text: "привет" }] }] }) });
  const answered = await ask(key);
  assert.equal(answered.status, 200, answered.text);
  assert.equal(JSON.parse(answered.text).model, "tiny-q4");
  assert.equal((await ask(newGatewayKey())).status, 401);

  const status = (await controlRequest(s.env, "status")).status;
  assert.equal(status.state, "ready");
  assert.deepEqual([status.model.id, status.model.verified, status.engine.backend, status.engine.device, status.agents], ["tiny-q4", false, "vulkan", "Vulkan0", 1]);
  assert.equal(status.queue.concurrency, 1);
  assert.ok(status.counters.completed >= 1);
  const publicStatus = modelServerStatus(s.env);
  assert.deepEqual([publicStatus.enabled, publicStatus.running], [true, true]);

  // Отозванный ключ больше не входит; новый ключ отменяет прежний.
  const second = await issueAgentKey("helper", s.env);
  assert.equal((await ask(key)).status, 401, "прежний ключ агента отменён");
  assert.equal((await ask(second)).status, 200);
  await controlRequest(s.env, "revoke-key", { agent: "helper" });
  assert.equal((await ask(second)).status, 401);

  // Ни ключей, ни текстов — в журнале и в файле состояния.
  await sleep(50);
  for (const file of [logFile(s.env), stateFile(s.env)]) {
    const text = readFileSync(file, "utf8");
    for (const secret of [key, second, token]) assert.ok(!text.includes(secret), `${file}: ключ`);
    assert.ok(!text.includes("привет"), `${file}: текст`);
  }

  // Остановка: движок снят, файлы демона убраны.
  const enginePid = d.engine.pids.engine;
  assert.ok(pidAlive(enginePid));
  await d.stop();
  await until(() => !pidAlive(enginePid), { what: "движок снят" });
  assert.ok(!existsSync(stateFile(s.env)) && !existsSync(tokenFile(s.env)) && !existsSync(engineFile(s.env)));
});

test("подменённый движок не запускается; после переустановки и reload — запускается", { timeout: 60_000 }, async (t) => {
  const s = setup(t);
  s.writeConfig({ device: "Vulkan0" });
  writeFileSync(join(s.engineDir, "ggml.dll"), "planted");
  const d = await daemon(s);
  await until(() => d.status().state === "failed", { what: "отказ" });
  assert.equal(d.status().lastError.kind, "engine_sha_mismatch");
  await sleep(300);
  assert.deepEqual(s.record(), [], "движок ни разу не запускался");
  writeFileSync(join(s.engineDir, "ggml.dll"), "library");
  await controlRequest(s.env, "reload");
  await until(() => d.status().state === "ready", { what: "готов после reload" });
  // Модель с sha: не совпало — отказ; полный sha не пересчитывается, пока файл тот же.
  s.writeConfig({ device: "Vulkan0", modelSha256: sha("other") });
  await controlRequest(s.env, "reload");
  await until(() => d.status().state === "failed", { what: "отказ по модели" });
  assert.equal(d.status().lastError.kind, "model_sha_mismatch");
  s.writeConfig({ device: "Vulkan0", modelSha256: sha("GGUF fake weights") });
  await controlRequest(s.env, "reload");
  await until(() => d.status().state === "ready", { what: "модель сверена" });
  assert.equal(d.status().model.verified, true);
  // Выключили — reload останавливает демона.
  s.writeConfig({ enabled: false });
  const answer = await controlRequest(s.env, "reload");
  assert.equal(answer.stopping, true);
  assert.equal(await d.stopped, "disabled");
});

test("падение движка — перезапуск с растущей выдержкой; нехватка памяти видна видом ошибки", { timeout: 60_000 }, async (t) => {
  const s = setup(t, { extraEnv: { FAKE_LLAMA_CRASH_MS: "300" } });
  s.writeConfig({ device: "Vulkan0" });
  const d = await daemon(s, { engineOptions: { backoffMs: [100, 2000, 3000] } });
  await until(() => s.record().length >= 3, { timeoutMs: 30_000, what: "три запуска" });
  const starts = s.record().map((r) => r.at);
  const gaps = starts.slice(1).map((at, i) => at - starts[i]);
  assert.ok(gaps[1] - gaps[0] >= 1000, `выдержка растёт: ${gaps.join(", ")}`);
  assert.ok(d.status().restarts >= 2);
  assert.equal(d.status().lastError.kind, "engine_exited");
  await d.stop();

  const oom = setup(t, { extraEnv: { FAKE_LLAMA_OOM: "1" } });
  oom.writeConfig({ device: "Vulkan0" });
  const d2 = await daemon(oom, { engineOptions: { backoffMs: [5_000] } });
  await until(() => d2.status().lastError, { what: "ошибка" });
  assert.equal(d2.status().lastError.kind, "out_of_memory");
  assert.equal(d2.status().state, "backoff");
});

/** Вторая папка движка рядом (b1-<backend>) — копия поддельного движка с отметкой. */
function addEngine(s, backend) {
  const dir = join(s.data, "runtime", "llama", `b1-${backend}`);
  mkdirSync(dir, { recursive: true });
  copyFileSync(FAKE, join(dir, "llama-server.mjs"));
  writeFileSync(join(dir, "installed.json"), JSON.stringify({ version: 1, build: "b1", backend, target: "test", server: "llama-server.mjs", files: { "llama-server.mjs": sha(readFileSync(FAKE)) } }));
  return dir;
}

test("ускорение CUDA: работает — CUDA0; не видит устройство, падает при запуске или файлы пропали — сам откат на Vulkan; reload пробует CUDA снова", { timeout: 90_000 }, async (t) => {
  const argvOf = (s) => s.record().at(-1)?.argv.join(" ") ?? "";
  // CUDA видит NVIDIA — запуск на CUDA0, отката нет.
  const ok = setup(t, { extraEnv: { FAKE_LLAMA_CUDA: "1" } });
  const okCuda = addEngine(ok, "cuda");
  ok.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan", device: "Vulkan0" });
  const d1 = await daemon(ok);
  await until(() => d1.status().state === "ready", { what: "CUDA готова" });
  assert.match(argvOf(ok), /--device CUDA0/, "устройство Vulkan из настройки сборке CUDA не передаётся — своё, по имени");
  assert.deepEqual([d1.status().engine.backend, d1.status().fallback], ["cuda", null]);
  assert.ok(realpathSync(ok.record().at(-1).cwd).toLowerCase() === realpathSync(okCuda).toLowerCase());
  await d1.stop();

  // Сборка CUDA не нашла видеокарту среди устройств CUDA — без запуска вслепую, сразу Vulkan.
  const blind = setup(t);
  addEngine(blind, "cuda");
  blind.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan" });
  const d2 = await daemon(blind);
  await until(() => d2.status().state === "ready", { what: "откат на Vulkan готов" });
  assert.deepEqual([d2.status().engine.backend, d2.status().fallback?.from, d2.status().fallback?.kind], ["vulkan", "cuda", "cuda_device_missing"]);
  assert.match(argvOf(blind), /--device Vulkan0/);
  assert.equal(blind.record().length, 1, "CUDA не запускалась вовсе");
  await d2.stop();

  // CUDA падает при запуске (драйвер старше runtime) — откат сразу, без выдержки; reload — снова CUDA.
  const crash = setup(t, { extraEnv: { FAKE_LLAMA_CUDA: "1", FAKE_LLAMA_CUDA_CRASH: "1" } });
  const crashCuda = addEngine(crash, "cuda");
  crash.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan" });
  const d3 = await daemon(crash, { engineOptions: { backoffMs: [60_000] } });
  await until(() => d3.status().state === "ready", { what: "Vulkan после падения CUDA" });
  const runs = crash.record();
  assert.deepEqual(runs.map((r) => /CUDA0/.test(r.argv.join(" ")) ? "cuda" : "vulkan"), ["cuda", "vulkan"], "одна попытка CUDA, затем Vulkan без минутной выдержки");
  assert.deepEqual([d3.status().fallback.from, d3.status().engine.backend, d3.status().restarts], ["cuda", "vulkan", 0]);
  // Файлы CUDA пропали (антивирус) и настройка сменилась — reload пробует CUDA снова, проверка
  // не проходит — снова Vulkan.
  rmSync(join(crashCuda, "llama-server.mjs"));
  crash.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan", threads: 2 });
  await controlRequest(crash.env, "reload");
  await until(() => d3.status().state === "ready" && d3.status().fallback?.kind === "engine_file_missing", { what: "снова откат" });
  assert.equal(d3.status().engine.threads, 2);
  await d3.stop();

  // Без запасного движка CUDA ведёт себя как любой движок: ошибка и выдержка, не подмена.
  const alone = setup(t, { extraEnv: { FAKE_LLAMA_CUDA: "1", FAKE_LLAMA_CUDA_CRASH: "1" } });
  addEngine(alone, "cuda");
  alone.writeConfig({ engine: "b1-cuda" });
  const d4 = await daemon(alone, { engineOptions: { backoffMs: [60_000] } });
  await until(() => d4.status().state === "backoff", { what: "выдержка" });
  assert.equal(d4.status().fallback, null);
});

test("ускорение CUDA: откат только по причинам CUDA — падения после «готов», нехватка видеопамяти; не занятый порт и не файл модели", { timeout: 120_000 }, async (t) => {
  const cudaRuns = (s) => s.record().map((r) => (/CUDA0/.test(r.argv.join(" ")) ? "cuda" : "vulkan"));
  // Падает уже после «готов» — три раза за окно, и дальше Vulkan с тем же предупреждением.
  const flaky = setup(t, { extraEnv: { FAKE_LLAMA_CUDA: "1", FAKE_LLAMA_CUDA_CRASH_MS: "300" } });
  addEngine(flaky, "cuda");
  flaky.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan" });
  const d1 = await daemon(flaky);
  await until(() => d1.status().fallback && d1.status().state === "ready", { timeoutMs: 30_000, what: "Vulkan после трёх падений CUDA" });
  assert.deepEqual(cudaRuns(flaky), ["cuda", "cuda", "cuda", "vulkan"]);
  assert.deepEqual([d1.status().fallback.kind, d1.status().fallback.crashes, d1.status().engine.backend], ["cuda_failed", 3, "vulkan"]);
  await d1.stop();

  // Занятый порт — не CUDA: повтор на CUDA с новым портом, отката нет.
  const busy = setup(t, { extraEnv: { FAKE_LLAMA_CUDA: "1", FAKE_LLAMA_CUDA_FAIL: "port_busy" } });
  addEngine(busy, "cuda");
  busy.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan" });
  const d2 = await daemon(busy);
  await until(() => busy.record().length >= 2, { what: "два запуска" });
  assert.deepEqual([d2.status().fallback, d2.status().lastError.kind, [...new Set(cudaRuns(busy))]], [null, "port_busy", ["cuda"]]);
  await d2.stop();

  // Файла модели нет — та же ошибка была бы и на Vulkan: не откат, а «сбой» с причиной.
  const nomodel = setup(t, { extraEnv: { FAKE_LLAMA_CUDA: "1" } });
  addEngine(nomodel, "cuda");
  nomodel.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan", model: "missing-Q4.gguf" });
  const d3 = await daemon(nomodel);
  await until(() => d3.status().state === "failed", { what: "сбой" });
  assert.deepEqual([d3.status().fallback, d3.status().lastError.kind], [null, "model_missing"]);
  await d3.stop();

  // Нехватка видеопамяти — откат, но временный: следующий запуск демона снова пробует CUDA.
  const oom = setup(t, { extraEnv: { FAKE_LLAMA_CUDA: "1", FAKE_LLAMA_CUDA_FAIL: "oom" } });
  addEngine(oom, "cuda");
  oom.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan" });
  const d4 = await daemon(oom);
  await until(() => d4.status().state === "ready", { what: "Vulkan после нехватки памяти" });
  assert.equal(d4.status().fallback.kind, "out_of_memory");
  await d4.stop();
  const d5 = await daemon(oom);
  await until(() => d5.status().state === "ready", { what: "снова Vulkan" });
  assert.deepEqual(cudaRuns(oom), ["cuda", "vulkan", "cuda", "vulkan"], "CUDA пробуется на каждом запуске демона");
  await d5.stop();
});

test("ускорение CUDA: зависла при загрузке — откат записан, следующий запуск демона ждёт CUDA недолго; смена настройки снимает запись", { timeout: 120_000 }, async (t) => {
  const s = setup(t, { extraEnv: { FAKE_LLAMA_CUDA: "1", FAKE_LLAMA_CUDA_FAIL: "hang" } });
  addEngine(s, "cuda");
  s.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan" });
  const note = join(s.env.AGENT_CONSOLE_HOME, "model-server", "cuda-fallback.json");
  const d1 = await daemon(s, { engineOptions: { loadTimeoutMs: 1_500 } });
  await until(() => d1.status().state === "ready", { what: "Vulkan после зависшей CUDA" });
  assert.equal(d1.status().fallback.kind, "load_timeout");
  const saved = JSON.parse(readFileSync(note, "utf8"));
  assert.deepEqual([saved.kind, saved.engine, saved.fallbackEngine, typeof saved.at], ["load_timeout", "b1-cuda", "b1-vulkan", "string"]);
  await d1.stop();
  // Новый демон: общий срок загрузки — 2 минуты, но CUDA этой настройки уже висла — ждём её секунду.
  const started = Date.now();
  const d2 = await runDaemon({ env: s.env, hardware: HW, onExitHook: false, cudaRetryLoadTimeoutMs: 1_000,
    engineOptions: { backoffMs: [100], pollMs: 50, healthMs: 200, memoryMs: 60_000, loadTimeoutMs: 120_000 } });
  s.handles.push(d2);
  await until(() => d2.status().state === "ready", { timeoutMs: 30_000, what: "Vulkan без двухминутного ожидания" });
  assert.ok(Date.now() - started < 30_000);
  assert.equal(d2.status().fallback.kind, "load_timeout");
  // Владелец сменил настройку — CUDA пробуется снова, со всем сроком, запись снята.
  s.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan", threads: 2 });
  await controlRequest(s.env, "reload");
  assert.equal(existsSync(note), false, "смена настройки снимает запись об откате");
  assert.equal(d2.status().fallback, null);
  await d2.stop();
});

test("ускорение CUDA: «устройство не найдено» не запоминается — после reload CUDA пробуется с новой пробой устройств", { timeout: 60_000 }, async (t) => {
  const s = setup(t);
  addEngine(s, "cuda");
  s.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan" });
  const d = await daemon(s);
  await until(() => d.status().state === "ready", { what: "Vulkan" });
  assert.equal(d.status().fallback.kind, "cuda_device_missing");
  // Драйвер догрузился: сборка CUDA теперь видит видеокарту.
  s.env.FAKE_LLAMA_CUDA = "1";
  s.writeConfig({ engine: "b1-cuda", fallbackEngine: "b1-vulkan", threads: 2 });
  await controlRequest(s.env, "reload");
  await until(() => d.status().state === "ready" && d.status().engine?.backend === "cuda", { what: "CUDA после reload" });
  assert.equal(d.status().fallback, null);
  assert.match(s.record().at(-1).argv.join(" "), /--device CUDA0/);
});

test("проверка движка: полный sha — при установке и когда сменились размер или время файла, иначе по отметкам", async (t) => {
  const s = setup(t);
  let hashes = 0;
  const counting = async (path) => { hashes++; return sha(readFileSync(path)); };
  const first = await verifyEngine(s.engineDir, { hash: counting });
  assert.deepEqual([first.hashed, hashes], [true, 2], "отметки ещё нет — хеш каждого файла");
  assert.ok(JSON.parse(readFileSync(join(s.engineDir, "installed.json"), "utf8")).stats["ggml.dll"], "отметки записаны");
  hashes = 0;
  assert.equal((await verifyEngine(s.engineDir, { hash: counting })).hashed, false);
  assert.equal(hashes, 0, "перезапуск: файлы те же по размеру и времени — без хеша");
  // Файл переписан (тот же размер, другое время) — хеш, подмена видна.
  await sleep(20);
  writeFileSync(join(s.engineDir, "ggml.dll"), "planted");
  assert.equal((await verifyEngine(s.engineDir, { hash: counting }).catch((e) => e)).kind, "engine_sha_mismatch");
  assert.equal(hashes, 1, "хешируется только изменившийся файл");
});

test("сон и пробуждение модели видны в здоровье", { timeout: 60_000 }, async (t) => {
  const s = setup(t, { extraEnv: { FAKE_LLAMA_SLEEP_MS: "600", FAKE_LLAMA_WAKE_MS: "1800" } });
  s.writeConfig({ device: "Vulkan0", sleepIdleSeconds: 60 });
  const d = await daemon(s);
  await until(() => d.status().state === "sleeping", { what: "уснул" });
  assert.match(s.record()[0].argv.join(" "), /--sleep-idle-seconds 60/);
  await until(() => d.status().state === "ready", { what: "проснулся" });
});

test("выключили в настройке без reload — демон уходит сам и гасит модель", { timeout: 60_000 }, async (t) => {
  const s = setup(t);
  s.writeConfig({ device: "Vulkan0" });
  const d = await daemon(s);
  await until(() => d.status().state === "ready", { what: "готов" });
  s.writeConfig({ enabled: false });
  assert.equal(await d.stopped, "disabled");
});

test("сбой записи состояния не роняет демона; пульс — сразу после захвата", () => {
  const src = readFileSync(new URL("../console-core/model-server/daemon.mjs", import.meta.url), "utf8");
  assert.ok(src.indexOf("const earlyBeat") < src.indexOf("reapLeftovers(env, log);"), "пульс до проверки оставшихся процессов");
  assert.match(src, /catch \(error\) \{ log\(\{ event: "write_failed", file: "state"/);
  assert.match(src, /catch \(error\) \{ log\(\{ event: "write_failed", file: "engine"/);
  const ps = readFileSync(new URL("../panel/agent-model-server.ps1", import.meta.url), "utf8");
  assert.match(ps, /\.enabled -eq \$true/, "enabled: false — node не зовётся");
});

// --- настоящие процессы: один демон, без сирот ------------------------------------------------

test("следующий демон добивает движок прошлого, а чужой процесс с записанным номером не трогает", { timeout: 90_000 }, async (t) => {
  const s = setup(t);
  s.writeConfig({ device: "Vulkan0" });
  const server = join(s.engineDir, "llama-server.mjs");
  const hold = (extra) => spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)", ...extra], { stdio: "ignore", windowsHide: true });
  const leftover = hold([server]);
  const stranger = hold([]);
  s.children.push(leftover, stranger);
  await until(() => leftover.pid && stranger.pid, { what: "процессы" });
  await sleep(300);
  mkdirSync(join(s.data, "panel", "model-server"), { recursive: true });
  writeFileSync(engineFile(s.env), JSON.stringify({ server, guard: stranger.pid, engine: leftover.pid }));
  const d = await daemon(s);
  await until(() => !pidAlive(leftover.pid), { timeoutMs: 60_000, what: "остаток снят" });
  assert.ok(pidAlive(stranger.pid), "чужой процесс жив: в его командной строке нет guard.mjs");
  await until(() => d.status().state === "ready", { what: "готов" });
});

function spawnDaemon(s) {
  const child = spawn(process.execPath, [DAEMON_SCRIPT], { env: s.env, stdio: "ignore", windowsHide: true });
  s.children.push(child);
  return child;
}

test("один демон на машину; жёстко снятый демон не оставляет движок сиротой", { timeout: 90_000 }, async (t) => {
  const s = setup(t);
  s.writeConfig({ device: "Vulkan0", threads: 2, sleepIdleSeconds: 300, cacheRamMiB: 256 });
  const first = spawnDaemon(s);
  const second = spawnDaemon(s);
  const exits = [first, second].map((c) => new Promise((r) => c.once("exit", (code) => r({ pid: c.pid, code }))));
  const loser = await Promise.race(exits);
  assert.equal(loser.code, 0, "второй демон видит первого и выходит молча");
  await until(() => readModelServer(s.env).alive && readModelServer(s.env).status?.state === "ready", { timeoutMs: 30_000, stepMs: 200, what: "демон готов" });
  const state = readModelServer(s.env);
  assert.notEqual(state.pid, loser.pid);
  assert.equal(ensureModelServer(s.env), "running", "ensure не поднимает второго");
  assert.equal(s.record().length, 1, "движок один");

  const { guard, engine } = JSON.parse(readFileSync(engineFile(s.env), "utf8"));
  assert.ok(pidAlive(guard) && pidAlive(engine));
  process.kill(state.pid, "SIGKILL");
  await until(() => !pidAlive(engine) && !pidAlive(guard), { timeoutMs: 15_000, stepMs: 100, what: "движок снят сторожем" });
});

test("ensure поднимает демона, stop гасит его вместе с движком", { timeout: 90_000 }, async (t) => {
  const s = setup(t);
  s.writeConfig({ device: "Vulkan0", threads: 2, sleepIdleSeconds: 300, cacheRamMiB: 256 });
  assert.equal(ensureModelServer(s.env), "started");
  await until(() => readModelServer(s.env).status?.state === "ready", { timeoutMs: 30_000, stepMs: 200, what: "демон готов" });
  const { pid } = readModelServer(s.env);
  const { engine } = JSON.parse(readFileSync(engineFile(s.env), "utf8"));
  assert.equal(await stopModelServer(s.env), true);
  await until(() => !pidAlive(pid) && !pidAlive(engine), { timeoutMs: 15_000, what: "всё снято" });
  assert.equal(readModelServer(s.env).alive, false);
  assert.equal(await stopModelServer(s.env), false, "второй раз останавливать нечего");
});

test("CLI: агенту недоступен, ключ — только в поток вывода", async (t) => {
  const s = setup(t);
  const { runCli } = await import("../console-core/model-server/cli.mjs");
  const lines = [];
  const io = { out: (x) => lines.push(x), err: (x) => lines.push(x) };
  assert.equal(await runCli(["ensure"], { ...s.env, AGENT_CONSOLE_AGENT_ID: "helper" }, io), 1);
  assert.match(lines.join(""), /не для агента/);
  lines.length = 0;
  const out = join(s.dir, "out.json");
  assert.equal(await runCli(["ensure", "--json-out", out], s.env, io), 0);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), { result: "disabled" });
  assert.equal(await runCli(["issue-key", "--agent", "helper", "--json-out", out], s.env, io), 1);
  assert.match(lines.join(""), /не пишет ключ в файл/);
});

// --- решения демона: чистые функции его модулей ------------------------------------------------

test("новая настройка: что открыть заново — движок, шлюз, DeepSeek", () => {
  const was = { enabled: true, engine: "a", parallel: 1, modelId: "m", deepseek: { enabled: true, model: "x", dailyCapUsd: 1 } };
  const changes = (edit) => configChanges(was, { ...was, ...edit });
  assert.deepEqual(changes({}), { engine: false, gateway: false, cloud: false });
  assert.deepEqual(changes({ parallel: 2 }), { engine: true, gateway: true, cloud: false });
  assert.deepEqual(changes({ modelId: "n" }), { engine: false, gateway: true, cloud: false });
  assert.deepEqual(changes({ enabled: false }), { engine: true, gateway: false, cloud: false });
  assert.deepEqual(changes({ deepseek: { ...was.deepseek, dailyCapUsd: 2 } }), { engine: false, gateway: false, cloud: false }, "предел читается на ходу");
  assert.deepEqual(changes({ deepseek: { ...was.deepseek, model: "y" } }), { engine: false, gateway: false, cloud: true });
});

test("запуск движка: устройство — только своего вида; заданное — как есть, остальное — по железу", () => {
  assert.equal(ownDevice("Vulkan0", "vulkan"), "Vulkan0");
  assert.equal(ownDevice("Vulkan0", "cuda"), null);
  assert.equal(ownDevice("CUDA0", "vulkan"), null);
  assert.equal(ownDevice("none", "cuda"), "none");
  assert.equal(ownDevice("любое", "metal"), "любое");
  assert.equal(ownDevice(null, "vulkan"), null);
  const c = { threads: 3, sleepIdleSeconds: null, cacheRamMiB: 7, contextSize: 4096, parallel: 2 };
  const launch = launchSettings(c, { engine: { backend: "vulkan" }, device: "Vulkan0", hw: null });
  assert.deepEqual(launch, { backend: "vulkan", build: null, threads: 3, sleepIdleSeconds: sleepSecondsFor(null), cacheRamMiB: 7, device: "Vulkan0", contextSize: 4096, parallel: 2 });
  assert.equal(launchSettings({ ...c, cacheRamMiB: null }, { engine: { backend: "cpu" }, device: null, hw: null }).cacheRamMiB, null, "память не узнали — без предела кэша");
});

test("откат CUDA: запись — про эту настройку и не старше недели; падения считаются за окно", () => {
  const config = { engine: "cuda", fallbackEngine: "vulkan" };
  const now = Date.now();
  const note = { config: engineConfigKey(config), at: new Date(now - 1000).toISOString() };
  assert.equal(noteFits(note, config, now), true);
  assert.equal(noteFits(note, { ...config, parallel: 2 }, now), false);
  assert.equal(noteFits({ ...note, at: new Date(now - 8 * 24 * 3600_000).toISOString() }, config, now), false);
  assert.equal(noteFits({ ...note, at: "когда-то" }, config, now), false);
  assert.deepEqual(recentCrashes([0, 50, 90], 100, 60), [50, 90, 100]);
});

test("файлы демона: ключи агентов и расход — чужое и битое отброшено; последняя ошибка — самая новая", () => {
  const hash = sha("x");
  assert.deepEqual(parseAgents({ agents: { old: hash, cloud: { sha256: hash, engine: "deepseek" }, short: "ab", alien: { sha256: hash, engine: "нет" }, "../x": hash } }),
    { old: { sha256: hash, engine: "local" }, cloud: { sha256: hash, engine: "deepseek" } });
  for (const empty of [null, {}, { agents: 5 }]) assert.deepEqual(parseAgents(empty), {});

  const spend = parseSpend({ date: "2026-01-02", agents: { a: { usd: 1.5, requests: 2 }, b: { usd: 0.25, inputTokens: 3 } } });
  assert.deepEqual(spend.agents.a, { usd: 1.5, requests: 2, inputTokens: 0, cachedTokens: 0, outputTokens: 0, estimated: 0 });
  for (const bad of [null, [], { agents: {} }, { date: "d", agents: null }, { date: "d", agents: { a: { usd: "1" } } }, { date: "d", agents: { a: { usd: 1, requests: -1 } } }, { date: "d", agents: { a: { usd: 1, requests: null } } }]) assert.equal(parseSpend(bad), null, JSON.stringify(bad));
  const total = summarizeSpend(spend, false);
  assert.deepEqual([total.usd, total.requests, total.inputTokens, total.unreadable], [1.75, 2, 3, false]);
  assert.deepEqual(total.agents, { a: { usd: 1.5, requests: 2 }, b: { usd: 0.25, requests: 0 } });

  assert.equal(latestError(null, undefined), null);
  assert.deepEqual(latestError({ kind: "old", at: "2026-01-01" }, { kind: "new", at: "2026-01-02", status: 502 }), { kind: "new", at: "2026-01-02" });
});

// --- связка с супервизорами -------------------------------------------------------------------

test("оба супервизора зовут ensure; Windows без файла настройки не зовёт node", async () => {
  const launchAll = supervisorSource(ROOT);
  assert.match(launchAll, /^\. \(Join-Path \$PSScriptRoot 'agent-model-server\.ps1'\)/m);
  assert.match(launchAll, /\$null = Invoke-ModelServerEnsure/);
  const ps = readFileSync(join(ROOT, "panel", "agent-model-server.ps1"), "utf8");
  const body = ps.slice(ps.indexOf("function Invoke-ModelServerEnsure"));
  const [checked, asked] = [body.indexOf("Test-Path -LiteralPath $configPath"), body.indexOf("Invoke-NodeJson")];
  assert.ok(checked > 0 && checked < asked, "проверка файла — до node");

  const { createService } = await import("../console-core/service/service.mjs");
  let calls = 0;
  let time = 1_000_000;
  const service = createService({
    env: { AGENT_CONSOLE_HOME: join(tmpdir(), "model-server-none") }, fleet: () => [], now: () => time, log: () => {},
    timers: { ensureDaemon() {}, requests: () => [], waiting: () => false, clear() {}, fail() {}, reportSleeping() {}, stale: () => [] },
    models: { ensure: () => { calls++; } },
  });
  service.syncTimers();
  service.syncTimers();
  assert.equal(calls, 1, "не чаще раза в 30 с");
  time += 30_000;
  service.syncTimers();
  assert.equal(calls, 2);
});
