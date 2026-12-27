// Демон сервера моделей: node console-core/model-server/daemon.mjs. Один на машину (на каталог
// консоли): место — daemon.json под замком, живость — пульс (файл переписывается каждые
// BEAT_MS), как у демона таймеров. Поднимают его оба супервизора через ensureModelServer
// (cli.mjs ensure) и только если локальные модели включены; мост — никогда.
//
// Внутри: llama-server под сторожем (engine.mjs, guard.mjs), шлюз моделей перед ним
// (model-gateway), канал управления (status, reload, issue-key, revoke-key, stop) и здоровье
// для панели в daemon.json — без ключей и текстов. Ключи: свой ключ шлюза к llama-server
// (переменной LLAMA_API_KEY, не в командной строке), ключи агентов — отпечатками в agents.json.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, rmSync, statSync, truncateSync } from "node:fs";
import http from "node:http";
import { join, resolve as resolvePath } from "node:path";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { stripBom, writeFileAtomic } from "../fsutil.mjs";
import { detectHardware, effectiveRam, listedDevice, pickDevice } from "../hardware.mjs";
import { isValidId } from "../ids.mjs";
import { createModelGateway, gatewayKeyDigest, newGatewayKey } from "../model-gateway/index.mjs";
import { processIdentity } from "../platform/processes.mjs";
import { securePrivateRoots } from "../private-dirs.mjs";
import { pidAlive, touchBeat } from "../timers.mjs";
import { createEngine } from "./engine.mjs";
import {
  BEAT_MS, CONTROL_COMMANDS, CONTROL_PIPE_HOST, ModelServerError, agentsFile, cacheRamFor, checkModel, claimModelServer, engineArgs, engineFile,
  enginesRoot, logFile, modelServerDir, readConfig, sleepSecondsFor, stateFile, templatePath, threadsFor,
  newControlPipe, tokenFile, verifyEngine,
} from "./index.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке

const run = promisify(execFile);
const LOG_MAX_BYTES = 1024 * 1024;
const MAX_CONTROL_BODY = 64 * 1024;
// Что в настройке меняет командную строку движка — после reload движок перезапускается.
const ENGINE_FIELDS = ["engine", "model", "modelSha256", "modelsDir", "template", "contextSize", "parallel", "threads", "device", "sleepIdleSeconds", "cacheRamMiB"];

const readJson = (path, fallback) => { try { return JSON.parse(stripBom(readFileSync(path, "utf8"))); } catch { return fallback; } };
const digest = (value) => createHash("sha256").update(String(value)).digest();

function createLog(env) {
  const file = logFile(env);
  let written = 0;
  return (event) => {
    try {
      if (++written % 200 === 0 && statSync(file).size > LOG_MAX_BYTES) { copyFileSync(file, `${file}.1`); truncateSync(file, 0); }
    } catch { /* файла ещё нет */ }
    try { appendFileSync(file, `${new Date().toISOString()} ${JSON.stringify(event)}\n`, { mode: 0o600 }); } catch { /* журнал не важнее работы */ }
  };
}

/** Окружение движка: без унаследованных LLAMA_* (ими меняют флаги) и с ключом шлюза. */
export function engineEnv(base, upstreamKey) {
  const env = Object.fromEntries(Object.entries(base).filter(([name]) => !/^LLAMA_/i.test(name) && !/^LIVER_LOCAL_KEY$/i.test(name)));
  return { ...env, LLAMA_API_KEY: upstreamKey };
}

/** Снять движок, оставшийся от прошлого демона (того сняли жёстко, а сторожа — отдельно). */
function reapLeftovers(env, log) {
  const left = readJson(engineFile(env), null);
  if (!left) return;
  for (const [role, pid] of [["guard", left.guard], ["engine", left.engine]]) {
    if (!Number.isInteger(pid) || !pidAlive(pid)) continue;
    let line = "";
    try { line = processIdentity(pid)?.commandLine ?? ""; } catch { /* не узнали — не трогаем */ }
    const ours = role === "guard" ? /model-server[\\/]guard\.mjs/.test(line) : Boolean(left.server) && line.toLowerCase().includes(String(left.server).toLowerCase());
    if (!ours) continue;
    try { process.kill(pid, "SIGKILL"); log({ event: "reaped", role }); } catch { /* уже вышел */ }
  }
  rmSync(engineFile(env), { force: true });
}

/**
 * @param {object} o
 * @param {object} [o.hardware]   железо (detectHardware) — подставляют проверки
 * @param {string} [o.engineRunner]  "node": движок — скрипт Node (поддельный llama-server проверок)
 * @param {object} [o.engineOptions]  выдержки и сроки engine.mjs — для проверок
 * @returns {Promise<{already?:true, disabled?:true, stopped?:Promise<string>, stop?:(reason?:string)=>Promise<void>}>}
 */
export async function runDaemon({
  env = process.env, hardware = null, detect = detectHardware, engineRunner = env.AGENT_CONSOLE_MODEL_ENGINE_RUNNER,
  engineOptions = {}, onExitHook = true,
  // Канал управления: на Windows — именованная труба (index.mjs, «канал управления»).
  controlPipe = process.platform === "win32",
} = {}) {
  securePrivateRoots(env);
  mkdirSync(modelServerDir(env), { recursive: true });
  const previous = readJson(stateFile(env), null);
  if (!claimModelServer(env)) return { already: true };
  const log = createLog(env);
  let config = readConfig(env);
  if (!config?.enabled) {
    rmSync(stateFile(env), { force: true });
    log({ event: "disabled" });
    return { disabled: true };
  }
  log({ event: "daemon_start", pid: process.pid });
  // Пульс — сразу после захвата: проверка оставшихся процессов (на Windows — CIM, до десятков
  // секунд после перезагрузки) и открытие шлюза не должны сделать место «мёртвым», иначе
  // супервизор поднимет второго демона и две модели загрузятся разом.
  const earlyBeat = setInterval(() => touchBeat(stateFile(env)), Math.max(1000, Math.floor(BEAT_MS / 2)));
  earlyBeat.unref?.();
  reapLeftovers(env, log);

  const controlToken = randomBytes(32).toString("base64url");
  writeFileAtomic(tokenFile(env), controlToken);
  const tokenDigest = digest(controlToken);
  const upstreamKey = newGatewayKey();

  let agentDigests = {};
  const loadAgents = () => {
    const raw = readJson(agentsFile(env), {})?.agents ?? {};
    agentDigests = Object.fromEntries(Object.entries(raw).filter(([id, sha]) => isValidId(id) && /^[0-9a-f]{64}$/.test(String(sha))));
  };
  const saveAgents = () => writeFileAtomic(agentsFile(env), JSON.stringify({ agents: agentDigests }));
  const gatewayAgents = () => Object.fromEntries(Object.entries(agentDigests).map(([id, sha]) => [id, { sha256: sha }]));
  loadAgents();

  // --- железо и движок ---------------------------------------------------------------------
  let hw = hardware;
  let devices = new Map(); // папка движка → --device
  let modelInfo = null;
  let engineInfo = null;
  let launchInfo = null;
  const needsHardware = (c) => c.threads == null || c.sleepIdleSeconds == null || c.cacheRamMiB == null || c.device == null;
  const runner = engineRunner === "node" ? "node" : null;
  const command = (serverPath) => (runner ? { file: process.execPath, pre: [serverPath] } : { file: serverPath, pre: [] });

  async function deviceFor(engine) {
    if (!["vulkan", "cuda"].includes(engine.backend)) return null;
    if (devices.has(engine.dir)) return devices.get(engine.dir);
    let id = null;
    try {
      const { file, pre } = command(engine.serverPath);
      const { stdout, stderr } = await run(file, [...pre, "--list-devices"], { cwd: engine.dir, env: engineEnv(env, upstreamKey), windowsHide: true, timeout: 60_000 });
      id = listedDevice(`${stdout}\n${stderr}`, pickDevice(hw), { prefix: engine.backend === "cuda" ? "CUDA" : "Vulkan" });
    } catch (error) { log({ event: "list_devices_failed", code: error.code ?? null }); }
    if (!id) log({ event: "device_not_found" });
    devices.set(engine.dir, id);
    return id;
  }

  async function prepare(port) {
    const c = config;
    const engine = await verifyEngine(join(enginesRoot(env), c.engine));
    const model = await checkModel(c, env);
    const template = templatePath(c.template);
    if (!hw && needsHardware(c)) { try { hw = await detect({ env }); } catch { hw = null; } }
    const ram = effectiveRam(hw);
    const launch = {
      backend: engine.backend, build: engine.build ?? null,
      threads: c.threads ?? threadsFor(hw),
      sleepIdleSeconds: c.sleepIdleSeconds ?? sleepSecondsFor(ram),
      cacheRamMiB: c.cacheRamMiB ?? (ram == null ? null : cacheRamFor(ram)),
      device: c.device ?? await deviceFor(engine),
      contextSize: c.contextSize, parallel: c.parallel,
    };
    engineInfo = engine;
    modelInfo = model;
    launchInfo = launch;
    const args = engineArgs({ ...launch, modelPath: model.path, port, template });
    const { file, pre } = command(engine.serverPath);
    writeFileAtomic(engineFile(env), JSON.stringify({ server: engine.serverPath, guard: null, engine: null }));
    log({ event: "prepared", backend: launch.backend, device: launch.device, threads: launch.threads, verified: model.verified });
    return { command: file, args: [...pre, ...args], cwd: engine.dir, env: engineEnv(env, upstreamKey), match: engine.serverPath };
  }

  // --- шлюз --------------------------------------------------------------------------------
  let gateway = null;
  let gatewayPort = null;
  async function openGateway(preferPort) {
    const make = (port) => createModelGateway({
      port, upstream: `http://127.0.0.1:${engine?.port ?? 9}`, upstreamKey, agents: gatewayAgents(),
      model: config.modelId, concurrency: config.parallel,
      log: (event) => { if (event.event !== "request" || event.outcome !== "ok") log({ ...event, at: undefined, source: "gateway" }); },
    });
    for (const port of [preferPort, 0]) {
      if (port == null) continue;
      const g = make(port);
      try { await g.listen(); gateway = g; gatewayPort = g.port; return; } catch (error) { if (port === 0) throw error; }
    }
  }

  const engine = createEngine({
    prepare, log: (event) => log({ ...event, source: "engine" }),
    onPort: (port) => { gateway?.setUpstream(`http://127.0.0.1:${port}`); },
    onPids: (pids) => {
      // Сбой записи (антивирус, диск полон) не должен ронять демона вместе с моделью.
      try {
        const current = readJson(engineFile(env), {});
        writeFileAtomic(engineFile(env), JSON.stringify({ ...current, ...pids }));
      } catch (error) { log({ event: "write_failed", file: "engine", code: error?.code ?? "" }); }
    },
    ...engineOptions,
  });
  // Прежний порт шлюза — если свободен: мосты помнят адрес, и перезапуск демона их не рвёт.
  await openGateway(Number.isInteger(previous?.gatewayPort) ? previous.gatewayPort : 0);

  // --- здоровье ----------------------------------------------------------------------------
  const startedAt = new Date().toISOString();
  function status() {
    const g = gateway?.status() ?? {};
    const e = engine.status();
    const errors = [e.lastError, g.lastError ? { kind: g.lastError.kind, at: g.lastError.at } : null].filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return {
      state: e.state,
      model: { id: config.modelId, file: config.model, sizeBytes: modelInfo?.size ?? null, verified: modelInfo?.verified ?? null },
      engine: launchInfo ? { build: launchInfo.build, backend: launchInfo.backend, device: launchInfo.device, threads: launchInfo.threads,
        contextSize: launchInfo.contextSize, parallel: launchInfo.parallel, sleepIdleSeconds: launchInfo.sleepIdleSeconds } : null,
      memory: e.memory,
      queue: { concurrency: g.concurrency ?? null, running: g.running ?? 0, waiting: g.waiting ?? 0, waitingDm: g.waitingDm ?? 0 },
      agents: Object.keys(agentDigests).length,
      counters: { requests: g.requests ?? 0, completed: g.completed ?? 0, failed: g.failed ?? 0, rejected: g.rejected ?? 0, warmupRetries: g.warmupRetries ?? 0, timeouts: g.timeouts ?? 0 },
      lastError: errors[0] ? { kind: errors[0].kind, at: errors[0].at } : null,
      restarts: e.restarts, startedAt, engineStartedAt: e.startedAt, readyAt: e.readyAt, loadMs: e.loadMs,
      updatedAt: new Date().toISOString(),
    };
  }

  // --- канал управления ---------------------------------------------------------------------
  let controlPort = null;
  const pipeName = controlPipe ? newControlPipe() : null;
  const expectedHost = () => (pipeName ? CONTROL_PIPE_HOST : `127.0.0.1:${controlPort}`);
  let finishing = null;
  const answer = (res, code, body) => {
    const text = JSON.stringify(body);
    res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), "cache-control": "no-store" });
    res.end(text);
  };
  const fail = (res, code, kind) => answer(res, code, { error: { kind } });
  function authorized(req) {
    const m = /^Bearer[ ]+(\S+)$/i.exec(String(req.headers.authorization ?? ""));
    return timingSafeEqual(digest(m ? m[1] : ""), tokenDigest) && Boolean(m);
  }
  async function reload() {
    const next = readConfig(env);
    loadAgents();
    gateway.setAgents(gatewayAgents());
    if (!next?.enabled) { shutdown("disabled"); return { stopping: true }; }
    const changed = (fields) => fields.some((f) => JSON.stringify(next[f]) !== JSON.stringify(config[f]));
    const engineChanged = changed(ENGINE_FIELDS);
    const gatewayChanged = changed(["parallel", "modelId"]);
    config = next;
    if (gatewayChanged) { const old = gateway; const port = gatewayPort; await old.close(); await openGateway(port); }
    if (engineChanged || engine.status().state === "failed") await engine.start();
    log({ event: "reloaded", engine: engineChanged, gateway: gatewayChanged });
    return { reloaded: true, restarted: engineChanged };
  }
  const handlers = {
    status: async () => ({ status: status() }),
    reload,
    "issue-key": async (body) => {
      if (!isValidId(body?.agent)) throw new ModelServerError("bad_agent");
      const key = newGatewayKey();
      agentDigests[body.agent] = gatewayKeyDigest(key);
      saveAgents();
      gateway.setAgents(gatewayAgents());
      log({ event: "key_issued", agent: body.agent });
      return { key };
    },
    "revoke-key": async (body) => {
      if (!isValidId(body?.agent)) throw new ModelServerError("bad_agent");
      const had = delete agentDigests[body.agent];
      saveAgents();
      gateway.setAgents(gatewayAgents());
      log({ event: "key_revoked", agent: body.agent });
      return { revoked: had };
    },
    stop: async () => { setImmediate(() => shutdown("stop")); return { stopping: true }; },
  };
  const control = http.createServer((req, res) => {
    if (String(req.headers.host ?? "").toLowerCase() !== expectedHost()) return fail(res, 403, "forbidden");
    if (req.headers.origin !== undefined || req.headers.referer !== undefined || Object.keys(req.headers).some((h) => h.startsWith("sec-fetch-"))) return fail(res, 403, "forbidden");
    const m = /^\/control\/([a-z-]+)$/.exec(String(req.url ?? "").split("?")[0]);
    if (req.method !== "POST" || !m || !CONTROL_COMMANDS.includes(m[1])) return fail(res, 404, "not_found");
    if (!authorized(req)) return fail(res, 401, "unauthorized");
    let size = 0;
    const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_CONTROL_BODY) req.destroy(); else chunks.push(c); });
    req.on("end", async () => {
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; } catch { return fail(res, 400, "bad_request"); }
      try { answer(res, 200, await handlers[m[1]](body)); } catch (error) { fail(res, error instanceof ModelServerError ? 400 : 500, error?.kind ?? "control_failed"); }
    });
  });
  control.requestTimeout = 30_000;
  await new Promise((ok, no) => {
    control.once("error", no);
    if (pipeName) control.listen(pipeName, ok);
    else control.listen(0, "127.0.0.1", () => { controlPort = control.address().port; ok(); });
  });

  // --- пульс и выход -----------------------------------------------------------------------
  const writeState = () => {
    const current = readJson(stateFile(env), null);
    if (!current || current.pid !== process.pid) return false;   // место занял другой
    try { writeFileAtomic(stateFile(env), JSON.stringify({ pid: process.pid, startedAt, beatMs: BEAT_MS, ...(pipeName ? { controlPipe: pipeName } : { controlPort }), gatewayPort, status: status() })); }
    catch (error) { log({ event: "write_failed", file: "state", code: error?.code ?? "" }); touchBeat(stateFile(env)); }
    return true;
  };
  writeState();
  clearInterval(earlyBeat);
  let resolveStopped;
  const stopped = new Promise((r) => { resolveStopped = r; });
  const beat = setInterval(() => {
    if (!writeState()) { log({ event: "place_taken" }); shutdown("taken"); return; }
    // Выключили в настройке (или файл убрали) — демон уходит сам и освобождает память.
    let still = true;
    try { still = readConfig(env)?.enabled === true; } catch { still = true; }
    if (!still) { log({ event: "disabled" }); shutdown("disabled"); }
  }, BEAT_MS);
  const exitHook = () => engine.stopNow();
  if (onExitHook) process.on("exit", exitHook);

  function shutdown(reason) {
    if (finishing) return finishing;
    finishing = (async () => {
      clearInterval(beat);
      log({ event: "daemon_stop", reason });
      await engine.stop().catch(() => {});
      await gateway?.close().catch(() => {});
      await new Promise((r) => { control.close(() => r()); control.closeAllConnections?.(); });
      const current = readJson(stateFile(env), null);
      if (current?.pid === process.pid) { rmSync(stateFile(env), { force: true }); rmSync(tokenFile(env), { force: true }); }
      rmSync(engineFile(env), { force: true });
      if (onExitHook) process.off("exit", exitHook);
      resolveStopped(reason);
    })();
    return finishing;
  }

  engine.start().catch((error) => log({ event: "start_failed", kind: error?.kind ?? "unknown" }));
  return { stopped, stop: (reason = "stop") => shutdown(reason), status, get gatewayPort() { return gatewayPort; }, get controlPort() { return controlPort; }, get controlPipe() { return pipeName; }, engine };
}

// Запуск как программы: node console-core/model-server/daemon.mjs
if (process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href) {
  const handle = await runDaemon();
  if (handle.stopped) {
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"]) {
      try { process.on(signal, () => handle.stop(signal)); } catch { /* сигнала нет на этой системе */ }
    }
    await handle.stopped;
  }
  process.exit(0);
}
