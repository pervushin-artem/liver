// Присмотр за llama-server внутри демона: запуск через сторожа (guard.mjs), проба здоровья,
// перезапуск с выдержкой после падения, учёт сна по журналу движка, память, остановка без сирот.
//
// Проверено на llama-server b13368 (CPU, 27.12.2026): /health отвечает 503 «Loading model», пока
// модель грузится, и 200 потом; частые запросы /health простой не сбрасывают (сервер уснул через
// --sleep-idle-seconds при пробе раз в секунду) и спящий сервер не будят. Сон и пробуждение
// видны только в журнале: «server is entering sleeping state» / «server is exiting sleeping
// state». Ключ — переменной LLAMA_API_KEY (без неё /v1/* отвечает 401).
//
// Из журнала движка не хранится ни строки: только вид последней ошибки (out_of_memory,
// port_busy, model_load_failed …). Тексты запросов в журнал не попадают и так, но и путь к
// модели, и имя пользователя в путях держать незачем.

import { execFile } from "node:child_process";
import net from "node:net";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { processIdentity, processInfoFromPs, processMemoryMb } from "../platform/processes.mjs";
import { killTree, prepareTree, spawnTree } from "../platform/process-tree.mjs";
import { nodeChildEnv } from "../platform/programs.mjs";
import { windowsProgram } from "../platform/exec-search.mjs";

const GUARD = fileURLToPath(new URL("./guard.mjs", import.meta.url));
const run = promisify(execFile);

export const DEFAULT_BACKOFF_MS = Object.freeze([1_000, 2_000, 5_000, 15_000, 30_000, 60_000]);
export const STABLE_MS = 5 * 60_000;          // проработал столько — выдержка снова с начала
export const LOAD_TIMEOUT_MS = 10 * 60_000;    // большая модель с медленного диска
export const HEALTH_MS = 30_000;
export const HEALTH_FAILURES = 3;

/** Что случилось с движком — по строке его журнала. Порядок важен: первое совпадение. */
const LOG_KINDS = [
  [/out of memory|failed to allocate|ErrorOutOfDeviceMemory|cudaMalloc failed|not enough memory/i, "out_of_memory"],
  [/ggml_cuda_init: failed|CUDA driver version is insufficient|no CUDA-capable device|CUDA error/i, "cuda_failed"],
  [/couldn't bind|failed to bind|address already in use|bind failed/i, "port_busy"],
  [/failed to load model|error loading model|unable to load model/i, "model_load_failed"],
  [/invalid argument|unknown argument|error while handling argument/i, "bad_arguments"],
  [/failed to (load|parse) (the )?chat template|chat template/i, "template_failed"],
];
export function kindOfLine(line) {
  for (const [re, kind] of LOG_KINDS) if (re.test(line)) return kind;
  return null;
}
// Сбой CUDA держится до выхода: за ним движок пишет и «failed to load model» — причина всё равно
// CUDA. Перебивают его только нехватка памяти и занятый порт: у них свой путь (daemon-cuda.mjs).
const nextKind = (was, kind) => (was === "cuda_failed" && !["out_of_memory", "port_busy"].includes(kind) ? was : kind);

/** Свободный порт на 127.0.0.1 (занять и отпустить). */
export function freePort() {
  return new Promise((ok, fail) => {
    const server = net.createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => ok(port)); });
  });
}

function probeHealth(port, timeoutMs = 3_000) {
  return new Promise((ok) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: timeoutMs }, (res) => { res.resume(); ok(res.statusCode); });
    req.on("timeout", () => req.destroy());
    req.on("error", () => ok(0));
  });
}

/** Память процесса, МБ: Linux/macOS — ps; Windows — tasklist (CSV, число в КБ). */
export async function processRssMb(pid, { platform = process.platform } = {}) {
  if (!pid) return null;
  if (processInfoFromPs(platform)) return processMemoryMb([pid]).get(pid) ?? null;
  try {
    const { stdout } = await run(windowsProgram("tasklist.exe"), ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { windowsHide: true, timeout: 10_000 });
    const fields = stdout.trim().split(/","/);
    const kb = Number(String(fields.at(-1) ?? "").replace(/\D/g, ""));
    return fields.length >= 5 && kb > 0 ? Math.round(kb / 1024) : null;
  } catch { return null; }
}

/**
 * @param {object} o
 * @param {(port:number) => Promise<{command:string,args:string[],cwd:string,env:object,match?:string}>} o.prepare
 *   проверка движка и модели и командная строка; бросает ModelServerError — тогда не запускаем
 *   и не повторяем до reload (проверка не пройдёт и через минуту)
 * @param {(port:number) => void} [o.onPort]   движок переехал на другой порт (прежний заняли)
 * @param {(event:object) => void} [o.log]
 * @param {(pids:{guard:number|null, engine:number|null}) => void} [o.onPids]
 * @param {(kind:string) => boolean} [o.onStartFailed]  движок не дошёл до «готов» (проверка перед
 *   запуском упала или процесс вышел, не ответив 200 на /health). true — тот, кто зовёт, сменил
 *   настройку запуска (откат CUDA → Vulkan): следующая попытка сразу, без выдержки и без счёта
 * @param {(kind:string) => boolean} [o.onCrashed]  движок упал или перестал отвечать ПОСЛЕ «готов»
 *   (не по нашей просьбе). true — как у onStartFailed: настройку сменили, попытка сразу
 *   prepare может вернуть loadTimeoutMs — свой срок загрузки этой попытки (короче общего)
 * @param {object} [o.panelEnv]  окружение панели (spawnTree); движку идёт env из prepare
 */
export function createEngine({
  prepare, onPort = () => {}, log = () => {}, onPids = () => {}, onStartFailed = () => false, onCrashed = () => false,
  backoffMs = DEFAULT_BACKOFF_MS, stableMs = STABLE_MS, loadTimeoutMs = LOAD_TIMEOUT_MS,
  healthMs = HEALTH_MS, healthFailures = HEALTH_FAILURES, pollMs = 500, memoryMs = 30_000,
  now = Date.now, rss = processRssMb, panelEnv = process.env,
} = {}) {
  let port = null;
  let child = null;
  let enginePid = null;
  let state = "stopped";
  let wanted = false;
  let sleeping = false;
  let waking = false;
  let attempt = 0;
  let restarts = 0;
  let timer = null;
  let healthTimer = null;
  let memoryTimer = null;
  let startedAt = null;
  let readyAt = null;
  let loadMs = null;
  let lastError = null;
  let exitKind = null;
  let memory = null;
  let generation = 0;
  let exited = Promise.resolve();

  const noteError = (kind, extra = {}) => { lastError = { kind, at: new Date(now()).toISOString(), ...extra }; log({ event: "error", kind, ...extra }); };
  const retryNow = (kind) => { try { return onStartFailed(kind) === true; } catch { return false; } };
  const crashedNow = (kind) => { try { return onCrashed(kind) === true; } catch { return false; } };
  const clearTimers = () => { for (const t of [timer, healthTimer, memoryTimer]) if (t) clearTimeout(t); timer = healthTimer = memoryTimer = null; };

  function onLine(line) {
    if (/entering sleeping state/i.test(line)) { sleeping = true; waking = false; memory = null; log({ event: "sleeping" }); return; }
    if (/requesting to stop sleeping|waiting until no sleep/i.test(line)) { if (sleeping) waking = true; return; }
    if (/exiting sleeping state/i.test(line)) { sleeping = false; waking = false; log({ event: "awake" }); return; }
    const kind = kindOfLine(line);
    if (kind) exitKind = nextKind(exitKind, kind);
  }

  function watchOutput(stream) {
    let rest = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      const lines = (rest + chunk).split(/\r?\n/);
      rest = lines.pop() ?? "";
      if (rest.length > 64 * 1024) rest = "";
      for (const line of lines) onLine(line);
    });
  }

  async function start() {
    const my = ++generation;
    clearTimers();
    sleeping = waking = false;
    exitKind = null;
    state = "verifying";
    let launch;
    try {
      if (port === null) { port = await freePort(); onPort(port); }
      launch = await prepare(port);
    } catch (error) {
      if (my !== generation) return;
      const kind = error?.kind ?? "prepare_failed";
      noteError(kind);
      if (wanted && retryNow(kind)) { state = "backoff"; timer = setTimeout(() => { if (wanted && my === generation) start(); }, 0); return; }
      state = "failed";
      return;
    }
    await prepareTree({ panelEnv, log: (text) => log({ event: "process_job", text }) });
    if (my !== generation || !wanted) return;
    state = "loading";
    startedAt = now();
    readyAt = null;
    // bound: движок не живёт дольше сторожа и демона, как бы они ни вышли.
    const proc = spawnTree(process.execPath, [GUARD, launch.command, ...launch.args], {
      cwd: launch.cwd, env: nodeChildEnv(launch.env), windowsHide: true,
      stdio: ["ignore", "pipe", "pipe", "ipc"], bound: true, panelEnv,
    });
    child = proc;
    proc.match = launch.match ?? null;
    enginePid = null;
    onPids({ guard: proc.pid ?? null, engine: null });
    watchOutput(proc.stdout);
    watchOutput(proc.stderr);
    proc.on("message", (message) => {
      if (Number.isInteger(message?.pid)) { enginePid = message.pid; onPids({ guard: proc.pid, engine: enginePid }); }
      if (message?.error) exitKind = "engine_spawn_failed";
    });
    exited = new Promise((done) => {
      let over = false;
      const finish = (code, signal) => { if (over) return; over = true; done(); onExit(proc, my, code, signal); };
      proc.once("exit", finish);
      // Сторож не запустился вовсе (нет node по прежнему пути) — «exit» не придёт.
      proc.once("error", () => { exitKind = "engine_spawn_failed"; if (!proc.pid) finish(null, null); });
    });
    log({ event: "start", attempt, pid: proc.pid });
    waitReady(proc, my, Number.isFinite(launch.loadTimeoutMs) && launch.loadTimeoutMs > 0 ? launch.loadTimeoutMs : loadTimeoutMs);
  }

  async function waitReady(proc, my, timeoutMs) {
    const deadline = now() + timeoutMs;
    while (child === proc && my === generation) {
      const status = await probeHealth(port);
      if (child !== proc || my !== generation) return;
      if (status === 200) {
        state = "ready";
        readyAt = now();
        loadMs = readyAt - startedAt;
        log({ event: "ready", ms: loadMs });
        scheduleHealth(proc, my, 0);
        scheduleMemory(proc, my);
        return;
      }
      if (now() > deadline) { exitKind = "load_timeout"; kill(proc); return; }
      await new Promise((r) => { timer = setTimeout(r, pollMs); });
    }
  }

  function scheduleHealth(proc, my, failures) {
    healthTimer = setTimeout(async () => {
      if (child !== proc || my !== generation) return;
      const ok = (await probeHealth(port)) === 200;
      if (child !== proc || my !== generation) return;
      if (!ok && failures + 1 >= healthFailures) { exitKind = "unhealthy"; kill(proc); return; }
      scheduleHealth(proc, my, ok ? 0 : failures + 1);
    }, healthMs);
  }

  function scheduleMemory(proc, my) {
    const measure = async () => {
      if (child !== proc || my !== generation) return;
      const mb = sleeping ? null : await rss(enginePid);
      if (child !== proc || my !== generation) return;
      memory = mb == null ? memory : { rssMb: mb, at: new Date(now()).toISOString() };
      memoryTimer = setTimeout(measure, memoryMs);
    };
    measure();
  }

  // Сторож вместе с движком (platform/process-tree.mjs).
  function kill(proc) { killTree(proc); }

  /**
   * Сторож вышел, а движок мог остаться (сторожа сняли отдельно). Номер освободившегося
   * процесса система выдаёт заново — снимаем, только если это всё ещё наш движок.
   */
  function reapEngine(pid, match) {
    if (!pid || !match) return;
    setImmediate(() => {
      try {
        process.kill(pid, 0);
        const line = String(processIdentity(pid)?.commandLine ?? "").toLowerCase();
        if (line.includes(match.toLowerCase())) { process.kill(pid, "SIGKILL"); log({ event: "reaped" }); }
      } catch { /* вышел вместе со сторожем */ }
    });
  }

  function onExit(proc, my, code, signal) {
    if (child === proc) child = null;
    const pid = enginePid;
    enginePid = null;
    onPids({ guard: null, engine: null });
    reapEngine(pid, proc.match);
    if (my !== generation) return;
    clearTimers();
    sleeping = waking = false;
    memory = null;
    if (!wanted) { state = "stopped"; log({ event: "stopped" }); return; }
    const ranMs = startedAt == null ? 0 : now() - startedAt;
    if (readyAt != null && ranMs >= stableMs) attempt = 0;
    const kind = exitKind ?? "engine_exited";
    noteError(kind, { code: code ?? null, signal: signal ?? null });
    if (kind === "port_busy") { port = null; }
    if (readyAt == null ? retryNow(kind) : crashedNow(kind)) {
      state = "backoff";
      timer = setTimeout(() => { if (wanted && my === generation) start(); }, 0);
      return;
    }
    const delay = backoffMs[Math.min(attempt, backoffMs.length - 1)];
    attempt++;
    restarts++;
    state = "backoff";
    timer = setTimeout(() => { if (wanted && my === generation) start(); }, delay);
  }

  return {
    /** Запустить (или перезапустить с новой настройкой: reload). */
    async start() {
      wanted = true;
      attempt = 0;
      if (child) { const proc = child; generation++; kill(proc); await exited; }
      await start();
    },
    async stop() {
      wanted = false;
      generation++;
      clearTimers();
      if (child) { kill(child); await exited; }
      state = "stopped";
    },
    /** Остановить синхронно (выход процесса): ждать нельзя. */
    stopNow() { wanted = false; generation++; clearTimers(); if (child) kill(child); },
    get port() { return port; },
    get pids() { return { guard: child?.pid ?? null, engine: enginePid }; },
    status() {
      const shown = state === "ready" && sleeping ? (waking ? "waking" : "sleeping") : state;
      return {
        state: shown, restarts, attempt,
        startedAt: startedAt == null ? null : new Date(startedAt).toISOString(),
        readyAt: readyAt == null ? null : new Date(readyAt).toISOString(),
        loadMs, memory, lastError: lastError ? { ...lastError } : null,
      };
    },
  };
}
