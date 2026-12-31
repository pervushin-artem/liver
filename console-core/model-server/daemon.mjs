// Демон сервера моделей: node console-core/model-server/daemon.mjs. Один на машину (на каталог
// консоли): место — daemon.json под замком, живость — пульс (файл переписывается каждые
// BEAT_MS), как у демона таймеров. Поднимают его оба супервизора через ensureModelServer
// (cli.mjs ensure) и только если локальные модели включены; мост — никогда.
//
// Внутри: llama-server под сторожем (engine.mjs, guard.mjs), шлюз моделей перед ним
// (model-gateway), канал управления (status, reload, issue-key, revoke-key, stop, probe) и здоровье
// для панели в daemon.json — без ключей и текстов. Ключи: свой ключ шлюза к llama-server
// (переменной LLAMA_API_KEY, не в командной строке), ключи агентов — отпечатками в agents.json.
//
// DeepSeek (раздел deepseek настройки, console-core/deepseek.mjs): второй шлюз в том же демоне,
// на своём порту, перед облаком. Ключ DeepSeek читает только демон (openDeepseekKeyAsync) и держит
// в памяти; агент на DeepSeek получает свой ключ шлюза, как агент на локальной модели, и только
// с согласием владельца на этого агента. Ускорение CUDA: в настройке engine — сборка CUDA и
// fallbackEngine — Vulkan. Откат на fallbackEngine (в здоровье fallback: откуда, почему, когда) —
// только по причинам самой CUDA (CUDA_FALLBACK_KINDS): файлы сборки не сошлись, движок не видит
// устройство CUDA, вышел или не ответил при загрузке, нехватка видеопамяти; или CUDA падает уже
// после «готов» CUDA_CRASH_LIMIT раз за CUDA_CRASH_WINDOW_MS. Занятый порт и ошибки файла модели —
// не откат (на Vulkan было бы то же). Откат записан в cuda-fallback.json: CUDA зависла при загрузке —
// следующий запуск демона ждёт её не LOAD_TIMEOUT_MS, а CUDA_RETRY_LOAD_TIMEOUT_MS; смена настройки
// (reload) и удачный запуск CUDA запись снимают. Расход — в spend.json (токены и оценка в долларах за
// сутки, по агентам), предел расходов агента в день — отказ шлюза до запроса в облако. Демон
// работает, если включено хоть одно: локальные модели или DeepSeek.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, truncateSync } from "node:fs";
import http from "node:http";
import { basename, join, resolve as resolvePath } from "node:path";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { costOf, deepseekKeyPath, isPlausibleDeepseekKey, openDeepseekKeyAsync, readDeepseekCatalog } from "../deepseek.mjs";
import { isTransientFsError, readJsonOptional, readJsonOrDefault, readJsonState, stripBom, writeFileAtomic } from "../fsutil.mjs";
import { detectHardware, effectiveRam, listedDevice, pickDevice } from "../hardware.mjs";
import { isValidId } from "../ids.mjs";
import { RESPONSES_PATH, createModelGateway, gatewayKeyDigest, newGatewayKey } from "../model-gateway/index.mjs";
import { cloudErrorKind } from "../model-gateway/chat-completions.mjs";
import { translator } from "../i18n.mjs";
import { pidAlive, processIdentity } from "../platform/processes.mjs";
import { securePrivateRoots } from "../private-dirs.mjs";
import { touchBeat } from "../timers.mjs";
import { createEngine } from "./engine.mjs";
import {
  BEAT_MS, CONTROL_COMMANDS, CONTROL_PIPE_HOST, GATEWAY_ENGINES, ModelServerError, agentsFile, configFile, cudaFallbackFile, spendFile, cacheRamFor, checkModel, claimModelServer, engineArgs, engineFile,
  appendDaemonLog, enginesRoot, logFile, modelServerDir, readConfig, sleepSecondsFor, stateFile, templatePath, threadsFor,
  newControlPipe, tokenFile, verifyEngine, PROBE_TIMEOUT_MS, engineLibraryEnv,
} from "./index.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке
import { usesNamedPipes } from "../platform/paths.mjs";
import { isMain } from "../platform/is-main.mjs";

const run = promisify(execFile);
const LOG_MAX_BYTES = 1024 * 1024;
const MAX_CONTROL_BODY = 64 * 1024;
// Что в настройке меняет командную строку движка — после reload движок перезапускается.
const ENGINE_FIELDS = ["engine", "fallbackEngine", "model", "modelSha256", "modelsDir", "modelPath", "modelSize", "modelMtimeMs", "template", "contextSize", "parallel", "threads", "device", "sleepIdleSeconds", "cacheRamMiB"];
// Откат CUDA → Vulkan: какие сбои — от самой CUDA. Нет здесь port_busy, model_* и bad_arguments:
// с Vulkan было бы то же, а откат спрятал бы настоящую причину.
export const CUDA_FALLBACK_KINDS = Object.freeze([
  "engine_exited", "engine_spawn_failed", "load_timeout", "unhealthy", "cuda_failed", "cuda_device_missing", "out_of_memory",
  "engine_missing", "engine_marker", "engine_file_missing", "engine_sha_mismatch",
]);
// Зависла при загрузке — в следующий раз ждать её недолго. Нехватка видеопамяти бывает временной
// (её заняла игра) — следующий запуск демона пробует CUDA как обычно.
export const CUDA_HANG_KINDS = Object.freeze(["load_timeout", "unhealthy"]);
export const CUDA_RETRY_LOAD_TIMEOUT_MS = 2 * 60_000;
export const CUDA_CRASH_LIMIT = 3;
export const CUDA_CRASH_WINDOW_MS = 10 * 60_000;
export const CUDA_FALLBACK_KEEP_MS = 7 * 24 * 3600_000; // старше — не верим: драйвер могли обновить
/** Отпечаток настройки запуска: сменилась — запись об откате CUDA не про неё. */
// Поля уже скачанной модели входят в отпечаток, только когда заданы: у прежних настроек он тот же,
// и запись об откате CUDA после обновления панели не теряется.
const OPTIONAL_KEY_FIELDS = new Set(["modelPath", "modelSize", "modelMtimeMs"]);
export const engineConfigKey = (c) => createHash("sha256").update(JSON.stringify(ENGINE_FIELDS.filter((f) => !OPTIONAL_KEY_FIELDS.has(f) || c?.[f] != null).map((f) => c?.[f] ?? null))).digest("hex").slice(0, 16);

const digest = (value) => createHash("sha256").update(String(value)).digest();

function createLog(env) {
  const file = logFile(env);
  let written = 0;
  return (event) => {
    try {
      if (++written % 200 === 0 && statSync(file).size > LOG_MAX_BYTES) { copyFileSync(file, `${file}.1`); truncateSync(file, 0); }
    } catch { /* файла ещё нет */ }
    appendDaemonLog(env, event);
  };
}

/** Окружение движка: без унаследованных LLAMA_* (ими меняют флаги) и с ключом шлюза. */
export function engineEnv(base, upstreamKey) {
  const env = Object.fromEntries(Object.entries(base).filter(([name]) => !/^LLAMA_/i.test(name) && !/^LIVER_LOCAL_KEY$/i.test(name)));
  return { ...env, LLAMA_API_KEY: upstreamKey };
}

// --- вопрос панели «работает?» (control probe) ------------------------------------------------
// Панель спрашивает модель агента одним неизменным вопросом (ключ словаря probe.prompt) тем же
// путём, что и ходы агента: его шлюз, его согласие и предел расходов, учёт — на него. Ни
// инструментов, ни переписки, ни Telegram: ответ возвращается только панели.
export const PROBE_MAX_OUTPUT = 256;
const PROBE_ANSWER_CHARS = 300;

/** Запрос к своему шлюзу потоком, как у Codex. → { status, text, timeout? } */
export function askGateway(port, key, body, timeoutMs) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    // Общий срок: timeout у http.request — только тишина сокета, а шлюз шлёт «: keepalive»
    // каждые 10 с — без общего срока вопрос держал бы «занято» до пределов шлюза (15 мин).
    let expired = false;
    let done = false;
    const finish = (value) => { if (done) return; done = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { expired = true; req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })); }, timeoutMs);
    const req = http.request({
      host: "127.0.0.1", port, method: "POST", path: RESPONSES_PATH, timeout: timeoutMs,
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${key}`, accept: "text/event-stream", "content-type": "application/json", "content-length": payload.length },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { if (text.length < 1_000_000) text += c; });
      res.on("end", () => finish({ status: res.statusCode, text, timeout: expired }));
      res.on("error", () => finish({ status: 0, text, timeout: expired }));
      res.on("aborted", () => finish({ status: 0, text, timeout: expired }));
    });
    req.on("timeout", () => { expired = true; req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })); });
    req.on("error", (error) => finish({ status: 0, text: "", timeout: expired || error?.code === "ETIMEDOUT" }));
    req.end(payload);
  });
}

/**
 * Ответ шлюза на вопрос панели → { ok: true, answer } | { ok: false, kind }. kind — облачный
 * вид (cloud_<вид>, тексты codex.cloud.error.<вид>) или свой: busy, warming, timeout, empty, failed.
 */
export function probeAnswer({ status, text = "", timeout = false }) {
  if (timeout) return { ok: false, kind: "timeout" };
  const kindOf = (type, message = "") => {
    const cloud = cloudErrorKind(`${type} ${message}`);
    if (cloud) return `cloud_${cloud}`;
    if (type === "model_busy") return "busy";
    if (type === "model_unavailable") return "warming";
    if (type === "timeout" || /did not answer in time/.test(message)) return "timeout";
    return "failed";
  };
  if (status !== 200) {
    let error = null;
    try { error = JSON.parse(text)?.error ?? null; } catch { error = null; }
    return { ok: false, kind: kindOf(String(error?.type ?? ""), String(error?.message ?? "")) };
  }
  const events = [];
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
    if (!data || data === "[DONE]") continue;
    try { events.push(JSON.parse(data)); } catch { /* не событие */ }
  }
  const failed = events.find((e) => e?.type === "response.failed" || e?.type === "error");
  if (failed) {
    const error = failed.response?.error ?? failed.error ?? failed;
    return { ok: false, kind: kindOf(String(error?.code ?? error?.type ?? ""), String(error?.message ?? "")) };
  }
  const done = events.find((e) => e?.type === "response.completed");
  const fromOutput = (done?.response?.output ?? [])
    .filter((item) => item?.type === "message")
    .flatMap((item) => item.content ?? []).filter((c) => c?.type === "output_text").map((c) => String(c.text ?? "")).join("");
  const fromDeltas = events.filter((e) => e?.type === "response.output_text.delta").map((e) => String(e.delta ?? "")).join("");
  const answer = (fromOutput || fromDeltas).replace(/\s+/g, " ").trim();
  if (!done) return { ok: false, kind: "failed" };
  if (!answer) return { ok: false, kind: "empty" };
  return { ok: true, answer: answer.length > PROBE_ANSWER_CHARS ? `${answer.slice(0, PROBE_ANSWER_CHARS)}…` : answer };
}

/**
 * Вопрос панели модели агента через шлюз (createModelGateway): разовый ключ от имени агента,
 * ответ потоком, ключ снят. → { ok, answer? , kind?, ms }
 */
export async function probeGateway(gateway, agentId, { lang = "en", timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const key = newGatewayKey();
  const remove = gateway.addProbeKey(agentId, key);
  const started = Date.now();
  try {
    const prompt = translator(lang)("probe.prompt");
    const reply = await askGateway(gateway.port, key, { input: prompt, stream: true, max_output_tokens: PROBE_MAX_OUTPUT }, timeoutMs);
    return { ...probeAnswer(reply), ms: Date.now() - started };
  } finally { remove(); }
}

/** Снять движок, оставшийся от прошлого демона (того сняли жёстко, а сторожа — отдельно). */
function reapLeftovers(env, log) {
  const left = readJsonOrDefault(engineFile(env), null);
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
  engineOptions = {}, onExitHook = true, deepseekKey = () => openDeepseekKeyAsync({ env }),
  cudaRetryLoadTimeoutMs = CUDA_RETRY_LOAD_TIMEOUT_MS, cudaCrashLimit = CUDA_CRASH_LIMIT, cudaCrashWindowMs = CUDA_CRASH_WINDOW_MS,
  // Канал управления: на Windows — именованная труба (index.mjs, «канал управления»).
  controlPipe = usesNamedPipes(),
} = {}) {
  securePrivateRoots(env);
  mkdirSync(modelServerDir(env), { recursive: true });
  const previous = readJsonOrDefault(stateFile(env), null);
  if (!claimModelServer(env)) return { already: true };
  const log = createLog(env);
  let config = readConfig(env);
  const wanted = (c) => c?.enabled === true || c?.deepseek?.enabled === true;
  if (!wanted(config)) {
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

  // Отпечатки ключей агентов: id → { sha256, engine } (прежний вид — строка, это local).
  let agentDigests = {};
  // agents.json пишется поверх (выдача и отзыв ключа): испорченный откладывается рядом, строка
  // в журнал, начало с чистого; не читается — в памяти остаётся прежний список, файл не тронут,
  // а выдача и отзыв ключа отказывают (agents_unreadable), пока файл снова не прочитается.
  let agentsLoaded = false;
  const loadAgents = () => {
    let data;
    try {
      data = readJsonState(agentsFile(env), { onCorrupt: ({ aside, error }) => log({ event: "agents_corrupt", aside: basename(aside), error: String(error?.message ?? error) }) });
    } catch (error) {
      if (agentsLoaded) log({ event: "read_failed", file: "agents", code: error?.code ?? "" });
      agentsLoaded = false;
      return;
    }
    agentsLoaded = true;
    const raw = data?.agents && typeof data.agents === "object" ? data.agents : {};
    agentDigests = Object.fromEntries(Object.entries(raw)
      .map(([id, v]) => [id, typeof v === "string" ? { sha256: v, engine: "local" } : { sha256: String(v?.sha256 ?? ""), engine: String(v?.engine ?? "local") }])
      .filter(([id, v]) => isValidId(id) && /^[0-9a-f]{64}$/.test(v.sha256) && GATEWAY_ENGINES.includes(v.engine)));
  };
  const saveAgents = () => writeFileAtomic(agentsFile(env), JSON.stringify({ agents: agentDigests }));
  /** Перед правкой списка: не прочитан — прочитать; не читается — отказ, а не пустое поверх. */
  const agentsForEdit = () => {
    if (!agentsLoaded) loadAgents();
    if (!agentsLoaded) throw new ModelServerError("agents_unreadable");
  };
  // Раздел deepseek настройки — как он сейчас на диске (перечитывается, когда файл сменился).
  // Согласия, предел дня и «включён» действуют сразу, без reload: панель, снявшая согласие или
  // опустившая предел, не должна ждать, пока до демона дойдёт команда. config.deepseek — то,
  // с чем открыт шлюз (модель, адрес); его меняет только reload.
  let freshStamp = null;
  let freshDeepseek = null;
  const currentDeepseek = () => {
    let stamp = "none";
    try { const st = statSync(configFile(env)); stamp = `${st.mtimeMs}:${st.size}:${st.ino}`; } catch { /* файла нет */ }
    if (stamp !== freshStamp || !freshDeepseek) {
      freshStamp = stamp;
      try { freshDeepseek = readConfig(env)?.deepseek ?? null; } catch { freshDeepseek = null; }
    }
    return freshDeepseek;
  };
  // Агент на DeepSeek без согласия владельца на него (снято, правлено руками) ключом не входит.
  const gatewayAgents = (engineId = "local") => {
    const consents = engineId === "deepseek" ? currentDeepseek()?.consents ?? {} : null;
    return Object.fromEntries(Object.entries(agentDigests)
      .filter(([id, v]) => v.engine === engineId && (engineId !== "deepseek" || Object.hasOwn(consents, id)))
      .map(([id, v]) => [id, { sha256: v.sha256 }]));
  };
  loadAgents();

  // --- железо и движок ---------------------------------------------------------------------
  let hw = hardware;
  // Папка и установка движка → --device. Только найденные: «не нашёл» (драйвер ещё грузился, проба
  // не успела) повторяется следующим запуском, а не держится до конца демона.
  const devices = new Map();
  let modelInfo = null;
  let engineInfo = null;
  let launchInfo = null;
  // Откат CUDA → Vulkan этого демона: {from, kind, at} или null. Снимается reload с новой настройкой.
  let fallback = null;
  let trying = null; // папка движка, с которой идёт текущий запуск
  let cudaCrashes = []; // когда CUDA падала после «готов» (мс)
  // Прошлый откат (cuda-fallback.json): та же настройка, недавно и CUDA зависла — срок загрузки короче.
  const fallbackNote = () => {
    const note = readJsonOrDefault(cudaFallbackFile(env), null);
    if (!note || typeof note !== "object") return null;
    const fresh = Date.now() - Date.parse(note.at) < CUDA_FALLBACK_KEEP_MS;
    if (note.config !== engineConfigKey(config) || !fresh) { rmSync(cudaFallbackFile(env), { force: true }); return null; }
    return note;
  };
  const forgetFallback = () => { try { rmSync(cudaFallbackFile(env), { force: true }); } catch { /* нет — и хорошо */ } };
  let hungBefore = CUDA_HANG_KINDS.includes(fallbackNote()?.kind);
  const needsHardware = (c) => c.threads == null || c.sleepIdleSeconds == null || c.cacheRamMiB == null || c.device == null;
  const runner = engineRunner === "node" ? "node" : null;
  const command = (serverPath) => (runner ? { file: process.execPath, pre: [serverPath] } : { file: serverPath, pre: [] });

  async function deviceFor(engine) {
    if (!["vulkan", "cuda"].includes(engine.backend)) return null;
    const key = `${engine.dir}|${engine.build ?? ""}|${engine.installedAt ?? ""}`;
    if (devices.has(key)) return devices.get(key);
    let id = null;
    try {
      const { file, pre } = command(engine.serverPath);
      const { stdout, stderr } = await run(file, [...pre, "--list-devices"], { cwd: engine.dir, env: engineLibraryEnv(engineEnv(env, upstreamKey), { backend: engine.backend, serverPath: engine.serverPath }), windowsHide: true, timeout: 60_000 });
      id = listedDevice(`${stdout}\n${stderr}`, pickDevice(hw), { prefix: engine.backend === "cuda" ? "CUDA" : "Vulkan" });
    } catch (error) { log({ event: "list_devices_failed", code: error.code ?? null }); }
    if (!id) log({ event: "device_not_found" });
    else devices.set(key, id);
    return id;
  }

  async function prepare(port) {
    const c = config;
    const name = fallback && c.fallbackEngine ? c.fallbackEngine : c.engine;
    trying = name;
    const engine = await verifyEngine(join(enginesRoot(env), name));
    const model = await checkModel(c, env);
    const template = templatePath(c.template);
    if (!hw && needsHardware(c)) { try { hw = await detect({ env }); } catch { hw = null; } }
    const ram = effectiveRam(hw);
    // Устройство владельца — только своего вида: «Vulkan0» сборке CUDA не годится, и наоборот.
    const own = c.device && (c.device === "none" || c.device.startsWith(engine.backend === "cuda" ? "CUDA" : "Vulkan") || !["vulkan", "cuda"].includes(engine.backend)) ? c.device : null;
    const device = own ?? await deviceFor(engine);
    // Проба CUDA: движок не нашёл свою видеокарту среди устройств CUDA — не запускать вслепую.
    if (engine.backend === "cuda" && !device) throw new ModelServerError("cuda_device_missing");
    const launch = {
      backend: engine.backend, build: engine.build ?? null,
      threads: c.threads ?? threadsFor(hw),
      sleepIdleSeconds: c.sleepIdleSeconds ?? sleepSecondsFor(ram),
      cacheRamMiB: c.cacheRamMiB ?? (ram == null ? null : cacheRamFor(ram)),
      device,
      contextSize: c.contextSize, parallel: c.parallel,
    };
    engineInfo = engine;
    modelInfo = model;
    launchInfo = launch;
    const args = engineArgs({ ...launch, modelPath: model.path, port, template });
    // CUDA этой настройки уже зависала при загрузке — ждать её недолго, потом Vulkan.
    const loadTimeoutMs = engine.backend === "cuda" && hungBefore && c.fallbackEngine ? cudaRetryLoadTimeoutMs : undefined;
    const { file, pre } = command(engine.serverPath);
    writeFileAtomic(engineFile(env), JSON.stringify({ server: engine.serverPath, guard: null, engine: null }));
    log({ event: "prepared", backend: launch.backend, device: launch.device, threads: launch.threads, verified: model.verified });
    return { command: file, args: [...pre, ...args], cwd: engine.dir, env: engineLibraryEnv(engineEnv(env, upstreamKey), { backend: engine.backend, serverPath: engine.serverPath }), match: engine.serverPath, loadTimeoutMs };
  }

  const onCuda = () => !fallback && Boolean(config.fallbackEngine) && trying === config.engine && config.fallbackEngine !== config.engine;
  function fallBack(kind, extra = {}) {
    fallback = { from: "cuda", kind, at: new Date().toISOString(), ...extra };
    cudaCrashes = [];
    log({ event: "cuda_fallback", kind, ...extra });
    try { writeFileAtomic(cudaFallbackFile(env), JSON.stringify({ engine: config.engine, fallbackEngine: config.fallbackEngine, kind, at: fallback.at, config: engineConfigKey(config), ...extra })); }
    catch (error) { log({ event: "write_failed", file: "cuda_fallback", code: error?.code ?? "" }); }
    return true;
  }
  /** Движок не дошёл до «готов»: с CUDA и запасным Vulkan — откат, если причина в CUDA (один раз до новой настройки). */
  function onStartFailed(kind) {
    if (!onCuda() || !CUDA_FALLBACK_KINDS.includes(kind)) return false;
    return fallBack(kind);
  }
  /** CUDA упала после «готов»: cudaCrashLimit раз за cudaCrashWindowMs — откат, иначе обычная выдержка. */
  function onCrashed(kind) {
    if (!onCuda()) return false;
    const at = Date.now();
    cudaCrashes = [...cudaCrashes.filter((t) => at - t < cudaCrashWindowMs), at];
    log({ event: "cuda_crash", kind, count: cudaCrashes.length });
    if (cudaCrashes.length < cudaCrashLimit) return false;
    return fallBack(kind, { crashes: cudaCrashes.length });
  }

  // --- расход DeepSeek ----------------------------------------------------------------------
  // Сутки — по часам этой машины. Только числа: ни текстов, ни ключей. Каждое сохранение пишет
  // и копию spend.json.bak. Файл за сегодня есть, но не читается (битый, чужой вид) и копия тоже —
  // учёт потерян: до конца суток отказ «предел» всем (лучше не пустить, чем тратить вслепую).
  const today = () => new Date().toLocaleDateString("sv");
  const SPEND_FIELDS = ["requests", "inputTokens", "cachedTokens", "outputTokens", "estimated"];
  const parseSpend = (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof raw.date !== "string") return null;
    if (!raw.agents || typeof raw.agents !== "object" || Array.isArray(raw.agents)) return null;
    const agents = {};
    for (const [id, a] of Object.entries(raw.agents)) {
      if (!isValidId(id) || !a || typeof a !== "object" || Array.isArray(a)) return null;
      if (typeof a.usd !== "number" || !Number.isFinite(a.usd) || a.usd < 0) return null;
      const entry = { usd: a.usd };
      for (const f of SPEND_FIELDS) {
        if (a[f] === undefined) { entry[f] = 0; continue; }
        if (typeof a[f] !== "number" || !Number.isFinite(a[f]) || a[f] < 0) return null;
        entry[f] = a[f];
      }
      agents[id] = entry;
    }
    return { date: raw.date, agents };
  };
  const readSpendFile = (path) => {
    let text;
    try { text = readFileSync(path, "utf8"); } catch (error) { return error?.code === "ENOENT" ? { missing: true } : { bad: true }; }
    try { const parsed = parseSpend(JSON.parse(stripBom(text))); return parsed ? { spend: parsed } : { bad: true }; } catch { return { bad: true }; }
  };
  let spendLost = null; // дата суток, за которые учёт не прочитан
  const loadSpend = () => {
    const main = readSpendFile(spendFile(env));
    if (main.spend) return main.spend.date === today() ? main.spend : { date: today(), agents: {} };
    const bak = readSpendFile(`${spendFile(env)}.bak`);
    // Копия пишется вместе с файлом: её дата — дата и испорченного файла.
    if (bak.spend) {
      if (main.bad) log({ event: "spend_restored" });
      return bak.spend.date === today() ? bak.spend : { date: today(), agents: {} };
    }
    if (main.missing && bak.missing) return { date: today(), agents: {} };
    // За какие сутки был файл — не узнать: считаем, что за сегодня.
    spendLost = today();
    log({ event: "spend_unreadable" });
    return { date: today(), agents: {} };
  };
  let spend = loadSpend();
  let spendDirty = false;
  const rollSpend = () => { if (spend.date !== today()) { spend = { date: today(), agents: {} }; spendLost = null; spendDirty = true; } };
  const saveSpend = () => {
    if (!spendDirty || spendLost) return;
    spendDirty = false;
    const text = JSON.stringify(spend);
    try { writeFileAtomic(spendFile(env), text); writeFileAtomic(`${spendFile(env)}.bak`, text); } catch (error) { log({ event: "write_failed", file: "spend", code: error?.code ?? "" }); }
  };
  // Брони ходов в пути: оценка (вход и весь возможный вывод) до настоящего расхода. Без них
  // N ходов, вставших в очередь при почти исчерпанном пределе, прошли бы все разом.
  const reserved = new Map(); // агент → Set броней в долларах
  const reservedUsd = (agentId) => [...(reserved.get(agentId) ?? [])].reduce((n, r) => n + r.usd, 0);
  /** Отказ до сети: DeepSeek выключен, согласия нет, учёт потерян, предел дня исчерпан. */
  const refusal = (agentId) => {
    rollSpend();
    const ds = currentDeepseek();
    if (!ds?.enabled || !Object.hasOwn(ds.consents ?? {}, agentId)) return "consent";
    if (spendLost) return "cap";
    const cap = ds.dailyCapUsd;
    return cap && (spend.agents[agentId]?.usd ?? 0) + reservedUsd(agentId) >= cap ? "cap" : null;
  };
  const cloudHooks = {
    refuse: (agentId) => refusal(agentId),
    reserve: (agentId, estimate, { model } = {}) => {
      const why = refusal(agentId);
      if (why) return { refused: why };
      const hold = { usd: costOf(estimate, model) };
      if (!reserved.has(agentId)) reserved.set(agentId, new Set());
      reserved.get(agentId).add(hold);
      return { release: () => { const set = reserved.get(agentId); set?.delete(hold); if (set && !set.size) reserved.delete(agentId); } };
    },
    onUsage: (agentId, usage, { model } = {}) => {
      rollSpend();
      const usd = costOf(usage, model);
      const a = spend.agents[agentId] ?? { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, estimated: 0, usd: 0 };
      a.requests++;
      a.inputTokens += usage.input_tokens ?? 0;
      a.cachedTokens += usage.input_tokens_details?.cached_tokens ?? 0;
      a.outputTokens += usage.output_tokens ?? 0;
      if (usage.estimated) a.estimated = (a.estimated ?? 0) + 1;
      a.usd = Math.round((a.usd + usd) * 1e6) / 1e6;
      spend.agents[agentId] = a;
      spendDirty = true;
      saveSpend();
    },
  };
  const spendSummary = () => {
    rollSpend();
    const list = Object.values(spend.agents);
    const sum = (f) => list.reduce((n, a) => n + (Number(a[f]) || 0), 0);
    return {
      date: spend.date, usd: Math.round(sum("usd") * 1e6) / 1e6, requests: sum("requests"), estimated: sum("estimated"), unreadable: spendLost !== null,
      inputTokens: sum("inputTokens"), cachedTokens: sum("cachedTokens"), outputTokens: sum("outputTokens"),
      agents: Object.fromEntries(Object.entries(spend.agents).map(([id, a]) => [id, { usd: a.usd, requests: a.requests }])),
    };
  };

  // --- шлюз DeepSeek ------------------------------------------------------------------------
  let cloud = null;
  let cloudPort = null;
  let cloudCheck = null;
  // Ключ читается при открытии шлюза, при проверке и когда файл ключа сменился (владелец
  // сохранил новый) — не на каждый reload: на Windows это PowerShell с DPAPI, до минуты.
  // Чтение асинхронное: шлюзы в это время работают.
  let keyStamp = null;
  const keyFileStamp = () => { try { const st = statSync(deepseekKeyPath({ env })); return `${st.mtimeMs}:${st.size}:${st.ino}`; } catch { return "none"; } };
  const readKey = async () => {
    // Отметка файла — только после удачного чтения: сбой DPAPI (занятый Windows, срок)
    // иначе оставил бы DeepSeek без ключа до ручной проверки — следующий reload повторит.
    const stamp = keyFileStamp();
    let key = null;
    try { const k = await deepseekKey(); key = isPlausibleDeepseekKey(k) ? String(k).trim() : null; } catch { key = null; }
    keyStamp = key || stamp === "none" ? stamp : null;
    return key;
  };
  async function openCloud(preferPort) {
    const catalog = readDeepseekCatalog();
    const key = await readKey();
    const make = (port) => createModelGateway({
      port, upstreamKind: "chat", upstream: config.deepseek.baseUrl ?? catalog.baseUrl, upstreamKey: key, agents: gatewayAgents("deepseek"),
      model: config.deepseek.model, concurrency: catalog.concurrency, maxOutputTokens: catalog.maxOutputTokens, maxWaiting: 32,
      cloud: cloudHooks,
      log: (event) => { if (event.event !== "request" || event.outcome !== "ok") log({ ...event, at: undefined, source: "deepseek" }); },
    });
    for (const port of [preferPort, 0]) {
      if (port == null) continue;
      const g = make(port);
      try { await g.listen(); cloud = g; cloudPort = g.port; log({ event: "deepseek_open", key: key !== null }); return; } catch (error) { if (port === 0) throw error; }
    }
  }
  async function closeCloud() {
    if (!cloud) return;
    const old = cloud;
    cloud = null;
    cloudPort = null;
    await old.close().catch(() => {});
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
    prepare, onStartFailed, onCrashed, panelEnv: env,
    log: (event) => {
      // CUDA дошла до «готов» — прошлый откат больше не про эту машину: следующий запуск ждёт её как обычно.
      if (event.event === "ready" && !fallback && launchInfo?.backend === "cuda") { hungBefore = false; forgetFallback(); }
      log({ ...event, source: "engine" });
    },
    onPort: (port) => { gateway?.setUpstream(`http://127.0.0.1:${port}`); },
    onPids: (pids) => {
      // engine.json — только номера процессов этого демона и путь его движка: всё это есть в
      // памяти, файл пишется целиком без чтения. Прочитать старый было бы лишним (сторонних полей
      // в нём нет), а испорченный или занятый — повод потерять номера, а не сохранить их.
      // Сбой записи (антивирус, диск полон) не должен ронять демона вместе с моделью.
      try { writeFileAtomic(engineFile(env), JSON.stringify({ server: engineInfo?.serverPath ?? null, guard: pids.guard ?? null, engine: pids.engine ?? null })); }
      catch (error) { log({ event: "write_failed", file: "engine", code: error?.code ?? "" }); }
    },
    ...engineOptions,
  });
  // Прежний порт шлюза — если свободен: мосты помнят адрес, и перезапуск демона их не рвёт.
  await openGateway(Number.isInteger(previous?.gatewayPort) ? previous.gatewayPort : 0);
  if (config.deepseek?.enabled) await openCloud(Number.isInteger(previous?.deepseekPort) ? previous.deepseekPort : 0);

  // --- здоровье ----------------------------------------------------------------------------
  const startedAt = new Date().toISOString();
  function status() {
    const g = gateway?.status() ?? {};
    const e = engine.status();
    const errors = [e.lastError, g.lastError ? { kind: g.lastError.kind, at: g.lastError.at } : null].filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const c = cloud?.status() ?? null;
    return {
      local: config.enabled === true,
      state: config.enabled === true ? e.state : "off",
      model: { id: config.modelId, file: config.model, source: config.modelSource ?? null, sizeBytes: modelInfo?.size ?? null, verified: modelInfo?.verified ?? null },
      engine: launchInfo ? { build: launchInfo.build, backend: launchInfo.backend, device: launchInfo.device, threads: launchInfo.threads,
        contextSize: launchInfo.contextSize, parallel: launchInfo.parallel, sleepIdleSeconds: launchInfo.sleepIdleSeconds } : null,
      fallback: fallback ? { ...fallback } : null,
      memory: e.memory,
      queue: { concurrency: g.concurrency ?? null, running: g.running ?? 0, waiting: g.waiting ?? 0, waitingDm: g.waitingDm ?? 0 },
      agents: Object.keys(agentDigests).length,
      counters: { requests: g.requests ?? 0, completed: g.completed ?? 0, failed: g.failed ?? 0, rejected: g.rejected ?? 0, warmupRetries: g.warmupRetries ?? 0, timeouts: g.timeouts ?? 0 },
      lastError: errors[0] ? { kind: errors[0].kind, at: errors[0].at } : null,
      restarts: e.restarts, startedAt, engineStartedAt: e.startedAt, readyAt: e.readyAt, loadMs: e.loadMs,
      deepseek: c ? {
        model: c.model, ready: c.upstreamReady, agents: c.agents, running: c.running, waiting: c.waiting,
        counters: { requests: c.requests, completed: c.completed, failed: c.failed, rejected: c.rejected },
        tokens: { input: c.inputTokens, cached: c.cachedTokens, output: c.outputTokens },
        lastError: c.lastError ? { kind: c.lastError.kind, at: c.lastError.at, status: c.lastError.status } : null,
        check: cloudCheck, spend: spendSummary(), dailyCapUsd: currentDeepseek()?.dailyCapUsd ?? null, estimatedUsage: c.estimatedUsage,
      } : null,
      updatedAt: new Date().toISOString(),
    };
  }

  // --- канал управления ---------------------------------------------------------------------
  let controlPort = null;
  const pipeName = controlPipe ? newControlPipe() : null;
  const expectedHost = () => (pipeName ? CONTROL_PIPE_HOST : `127.0.0.1:${controlPort}`);
  let finishing = null;
  let probing = false;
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
    if (!wanted(next)) { shutdown("disabled"); return { stopping: true }; }
    const changed = (fields) => fields.some((f) => JSON.stringify(next[f]) !== JSON.stringify(config[f]));
    const localWas = config.enabled === true;
    const engineChanged = changed(ENGINE_FIELDS) || localWas !== (next.enabled === true);
    const gatewayChanged = changed(["parallel", "modelId"]);
    // Модель и адрес — в самом шлюзе; предел расходов и согласия читаются на ходу.
    const cloudChanged = next.deepseek?.model !== config.deepseek?.model || next.deepseek?.baseUrl !== config.deepseek?.baseUrl;
    config = next;
    // Новая настройка — CUDA пробуется снова, со всем сроком загрузки; устройства — заново.
    if (engineChanged) { fallback = null; cudaCrashes = []; hungBefore = false; devices.clear(); forgetFallback(); }
    gateway.setAgents(gatewayAgents());
    if (gatewayChanged) { const old = gateway; const port = gatewayPort; await old.close(); await openGateway(port); }
    if (next.enabled !== true) { if (localWas) await engine.stop().catch(() => {}); }
    else if (engineChanged || engine.status().state === "failed") await engine.start();
    // DeepSeek: выключен — шлюз закрыт; иначе ключ перечитан, если файл ключа сменился.
    if (!next.deepseek?.enabled) { await closeCloud(); cloudCheck = null; }
    else if (!cloud || cloudChanged) { const port = cloudPort; await closeCloud(); await openCloud(port); }
    else {
      if (keyFileStamp() !== keyStamp) cloud?.setUpstreamKey(await readKey());
      cloud?.setAgents(gatewayAgents("deepseek"));
    }
    log({ event: "reloaded", engine: engineChanged, gateway: gatewayChanged, deepseek: Boolean(next.deepseek?.enabled) });
    return { reloaded: true, restarted: engineChanged && next.enabled === true };
  }
  const handlers = {
    status: async () => ({ status: status() }),
    reload,
    "issue-key": async (body) => {
      if (!isValidId(body?.agent)) throw new ModelServerError("bad_agent");
      const engineId = body?.engine === undefined ? "local" : String(body.engine);
      if (!GATEWAY_ENGINES.includes(engineId)) throw new ModelServerError("bad_engine");
      if (engineId === "deepseek") {
        // Настройка — с диска (согласие могли дать только что, а reload ещё не пришёл), но в
        // своей переменной: config.deepseek описывает открытый шлюз (модель, адрес), и цену
        // считает он же — подмена здесь развела бы их.
        const fresh = currentDeepseek();
        if (!fresh?.enabled || !cloud) throw new ModelServerError("deepseek_disabled");
        if (!Object.hasOwn(fresh.consents ?? {}, body.agent)) throw new ModelServerError("deepseek_consent");
      }
      agentsForEdit();
      const key = newGatewayKey();
      agentDigests[body.agent] = { sha256: gatewayKeyDigest(key), engine: engineId };
      saveAgents();
      gateway.setAgents(gatewayAgents());
      cloud?.setAgents(gatewayAgents("deepseek"));
      log({ event: "key_issued", agent: body.agent, engine: engineId });
      return { key };
    },
    // Проверка ключа DeepSeek запросом баланса (без токенов модели). Ключ перечитывается.
    "deepseek-check": async () => {
      if (!cloud) throw new ModelServerError("deepseek_disabled");
      const key = await readKey();
      if (!cloud) throw new ModelServerError("deepseek_disabled");
      cloud.setUpstreamKey(key);
      const result = await cloud.checkUpstream();
      cloudCheck = { at: new Date().toISOString(), ...result };
      log({ event: "deepseek_check", ok: result.ok, kind: result.kind ?? null });
      return { check: cloudCheck };
    },
    "revoke-key": async (body) => {
      if (!isValidId(body?.agent)) throw new ModelServerError("bad_agent");
      agentsForEdit();
      const had = Object.hasOwn(agentDigests, body.agent);
      delete agentDigests[body.agent];
      saveAgents();
      gateway.setAgents(gatewayAgents());
      cloud?.setAgents(gatewayAgents("deepseek"));
      log({ event: "key_revoked", agent: body.agent });
      return { revoked: had };
    },
    stop: async () => { setImmediate(() => shutdown("stop")); return { stopping: true }; },
    // Вопрос панели «работает?» модели агента (см. probeAnswer). Вопрос — только свой, из
    // словаря: канал управления не передаёт модели чужой текст. Один вопрос за раз.
    probe: async (body) => {
      if (!isValidId(body?.agent)) throw new ModelServerError("bad_agent");
      const engineId = String(body?.engine ?? "local");
      if (!GATEWAY_ENGINES.includes(engineId)) throw new ModelServerError("bad_engine");
      const target = engineId === "deepseek" ? cloud : config.enabled === true ? gateway : null;
      if (!target) throw new ModelServerError(engineId === "deepseek" ? "deepseek_disabled" : "local_disabled");
      if (probing) throw new ModelServerError("probe_busy");
      probing = true;
      try {
        const result = await probeGateway(target, body.agent, { lang: typeof body?.lang === "string" ? body.lang : "en" });
        log({ event: "probe", agent: body.agent, engine: engineId, ok: result.ok, kind: result.kind ?? null, ms: result.ms });
        return result;
      } finally { probing = false; }
    },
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
    let current;
    // Занятый на миг файл (антивирус) — не «место занял другой»: пропустить этот пульс.
    try { current = readJsonOptional(stateFile(env)); } catch (error) {
      if (isTransientFsError(error)) { log({ event: "read_failed", file: "state", code: error.code }); return true; }
      current = null;
    }
    if (!current || current.pid !== process.pid) return false;   // место занял другой
    try { writeFileAtomic(stateFile(env), JSON.stringify({ pid: process.pid, startedAt, beatMs: BEAT_MS, ...(pipeName ? { controlPipe: pipeName } : { controlPort }), gatewayPort, deepseekPort: cloudPort, status: status() })); }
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
    try { still = wanted(readConfig(env)); } catch { still = true; }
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
      await closeCloud();
      saveSpend();
      await new Promise((r) => { control.close(() => r()); control.closeAllConnections?.(); });
      const current = readJsonOrDefault(stateFile(env), null);
      if (current?.pid === process.pid) { rmSync(stateFile(env), { force: true }); rmSync(tokenFile(env), { force: true }); }
      rmSync(engineFile(env), { force: true });
      if (onExitHook) process.off("exit", exitHook);
      resolveStopped(reason);
    })();
    return finishing;
  }

  if (config.enabled === true) engine.start().catch((error) => log({ event: "start_failed", kind: error?.kind ?? "unknown" }));
  return { stopped, stop: (reason = "stop") => shutdown(reason), status, get gatewayPort() { return gatewayPort; }, get controlPort() { return controlPort; }, get controlPipe() { return pipeName; }, get deepseekPort() { return cloudPort; }, engine };
}

// Запуск как программы: node console-core/model-server/daemon.mjs
if (isMain(import.meta.url)) {
  const handle = await runDaemon();
  if (handle.stopped) {
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"]) {
      try { process.on(signal, () => handle.stop(signal)); } catch { /* сигнала нет на этой системе */ }
    }
    await handle.stopped;
  }
  process.exit(0);
}
