// Демон сервера моделей: node console-core/model-server/daemon.mjs. Один на машину (на каталог
// консоли): место — daemon.json под замком, живость — пульс (файл переписывается каждые
// BEAT_MS), как у демона таймеров. Поднимают его оба супервизора через ensureModelServer
// (ensure.mjs) и только если локальные модели включены; мост — никогда. Поднят на замену демону
// с прежним кодом (REPLACE_ARG) — сначала просит его уйти, если тот свободен; отказал — выходит сам.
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
//
// Этот файл — корень: занимает место, собирает модули daemon-*.mjs (объект daemon — их общее:
// окружение, журнал, нынешняя настройка), применяет новую настройку, ведёт пульс и остановку.
// Карта модулей — docs/АРХИТЕКТУРА.md, «Сервер моделей».

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";

import { codeOf } from "../code-stamp.mjs";
import { openDeepseekKeyAsync } from "../deepseek.mjs";
import { isTransientFsError, readJsonOptional, readJsonOrDefault, writeFileAtomic } from "../fsutil.mjs";
import { detectHardware } from "../hardware.mjs";
import { newGatewayKey } from "../model-gateway/index.mjs";
import { pidAlive, processIdentity } from "../platform/processes.mjs";
import { usesNamedPipes } from "../platform/paths.mjs";
import { securePrivateRoots } from "../private-dirs.mjs";
import { touchBeat } from "../timers-base.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке
import { isMain } from "../platform/is-main.mjs";
import { createAgentList } from "./daemon-agents.mjs";
import { createCommands } from "./daemon-commands.mjs";
import { createControl } from "./daemon-control.mjs";
import { createCudaFallback } from "./daemon-cuda.mjs";
import { createGateways } from "./daemon-gateways.mjs";
import { daemonHealth } from "./daemon-health.mjs";
import { createLaunch } from "./daemon-launch.mjs";
import { configChanges, createDeepseekSettings } from "./daemon-settings.mjs";
import { createSpend } from "./daemon-spend.mjs";
import { createEngine } from "./engine.mjs";
import {
  BEAT_MS, LOCAL_ENGINE, TEMPLATES_DIR, appendDaemonLog, claimModelServer, engineFile, modelServerDir, REPLACE_ARG, readConfig, retireModelServer, serverWanted, stateFile, tokenFile,
} from "./index.mjs";

/** Код этого демона: всё, что он загружает, и шаблоны разговора, которые читает движок. */
const daemonCode = () => codeOf(["daemon.mjs", ...readdirSync(TEMPLATES_DIR).map((name) => `templates/${name}`)].map((name) => `console-core/model-server/${name}`));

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
 * @param {object} [o.previous]   состояние прежнего демона: его порты берутся, если свободны
 * @param {boolean} [o.successor]  прежний ушёл по просьбе этого: остановка тем временем отменяет и его
 * @param {object} [o.engineOptions]  выдержки и сроки engine.mjs — для проверок
 * @returns {Promise<{already?:true, disabled?:true, stopped?:Promise<string>, stop?:(reason?:string)=>Promise<void>}>}
 */
export async function runDaemon({
  env = process.env, hardware = null, detect = detectHardware, engineRunner = env.AGENT_CONSOLE_MODEL_ENGINE_RUNNER,
  engineOptions = {}, onExitHook = true, deepseekKey = () => openDeepseekKeyAsync({ env }),
  previous = readJsonOrDefault(stateFile(env), null),
  successor = false,
  cudaRetryLoadTimeoutMs, cudaCrashLimit, cudaCrashWindowMs, // не заданы — пределы daemon-cuda.mjs
  // Канал управления: на Windows — именованная труба (index.mjs, «канал управления»).
  controlPipe = usesNamedPipes(),
} = {}) {
  securePrivateRoots(env);
  mkdirSync(modelServerDir(env), { recursive: true });
  const code = daemonCode();
  if (!claimModelServer(env, { code }, { successor })) return { already: true };
  const log = (event) => appendDaemonLog(env, event);
  const config = readConfig(env);
  if (!serverWanted(config)) {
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

  // Объект демона — общее модулей. config меняет только reload, cloudCheck — проверка ключа
  // DeepSeek (daemon-commands.mjs).
  const daemon = { env, log, config, upstreamKey: newGatewayKey(), deepseek: createDeepseekSettings(env), cloudCheck: null };
  const agents = daemon.agents = createAgentList(daemon);
  const cuda = daemon.cuda = createCudaFallback(daemon, { retryLoadTimeoutMs: cudaRetryLoadTimeoutMs, crashLimit: cudaCrashLimit, crashWindowMs: cudaCrashWindowMs });
  const launch = createLaunch(daemon, { hardware, detect, nodeEngine: engineRunner === "node" });
  const spend = daemon.spend = createSpend(daemon);
  const gateways = daemon.gateways = createGateways(daemon, { enginePort: () => engine.port, deepseekKey });

  const engine = createEngine({
    prepare: launch.prepare, onStartFailed: cuda.onStartFailed, onCrashed: cuda.onCrashed, panelEnv: env,
    log: (event) => {
      if (event.event === "ready") cuda.onReady(launch.prepared.launch?.backend);
      log({ ...event, source: "engine" });
    },
    onPort: (port) => { gateways.local?.setUpstream(`http://127.0.0.1:${port}`); },
    onPids: (pids) => {
      // engine.json — только номера процессов этого демона и путь его движка: всё это есть в
      // памяти, файл пишется целиком без чтения. Прочитать старый было бы лишним (сторонних полей
      // в нём нет), а испорченный или занятый — повод потерять номера, а не сохранить их.
      // Сбой записи (антивирус, диск полон) не должен ронять демона вместе с моделью.
      try { writeFileAtomic(engineFile(env), JSON.stringify({ server: launch.prepared.engine?.serverPath ?? null, guard: pids.guard ?? null, engine: pids.engine ?? null })); }
      catch (error) { log({ event: "write_failed", file: "engine", code: error?.code ?? "" }); }
    },
    ...engineOptions,
  });
  // Прежний порт шлюза — если свободен: мосты помнят адрес, и перезапуск демона их не рвёт.
  await gateways.openLocal(Number.isInteger(previous?.gatewayPort) ? previous.gatewayPort : 0);
  if (config.deepseek?.enabled) await gateways.openCloud(Number.isInteger(previous?.deepseekPort) ? previous.deepseekPort : 0);

  const startedAt = new Date().toISOString();
  const status = () => {
    const cloud = gateways.cloud?.status() ?? null;
    return daemonHealth({
      config: daemon.config, engine: engine.status(), gateway: gateways.local?.status(), cloud, prepared: launch.prepared,
      fallback: cuda.state, agents: agents.count, startedAt,
      deepseek: cloud && { check: daemon.cloudCheck, spend: spend.summary(), dailyCapUsd: daemon.deepseek()?.dailyCapUsd ?? null },
    });
  };

  // --- новая настройка и канал управления ---------------------------------------------------
  // По очереди: настройка применяется долго (ключ DeepSeek на Windows — до минуты), и два разом
  // открыли бы два шлюза, а закрыть смогли бы один. «Выключено» очереди не ждёт.
  let applying = Promise.resolve();
  function reload() {
    if (!serverWanted(readConfig(env))) { shutdown("disabled"); return { stopping: true }; }
    const applied = applying.then(applyConfig);
    applying = applied.catch(() => { /* о сбое узнает тот, кто просил */ });
    return applied;
  }
  async function applyConfig() {
    if (finishing) return { stopping: true };
    const next = readConfig(env);
    agents.load();
    if (!serverWanted(next)) { shutdown("disabled"); return { stopping: true }; }
    const wasLocal = daemon.config.enabled === true;
    const changed = configChanges(daemon.config, next);
    daemon.config = next;
    if (changed.engine) { cuda.reset(); launch.forgetDevices(); }
    gateways.local.setAgents(agents.forGateway(LOCAL_ENGINE));
    if (changed.gateway) await gateways.reopenLocal();
    if (finishing) return { stopping: true }; // остановка пришла, пока шлюз открывался заново
    if (next.enabled !== true) { if (wasLocal) await engine.stop().catch(() => { /* уже остановлен */ }); }
    else if (changed.engine || engine.status().state === "failed") await engine.start();
    await gateways.refreshCloud(changed.cloud);
    if (!next.deepseek?.enabled) daemon.cloudCheck = null;
    log({ event: "reloaded", engine: changed.engine, gateway: changed.gateway, deepseek: Boolean(next.deepseek?.enabled) });
    return { reloaded: true, restarted: changed.engine && next.enabled === true };
  }
  const control = createControl({
    token: controlToken, pipe: controlPipe,
    handlers: {
      ...createCommands(daemon),
      status: async () => ({ status: status() }),
      reload,
      // pid — просьба к демону с этим номером, quietMs — просьба преемника: только если столько времени к модели не
      // обращались и демона уже не останавливают (место тогда занимать незачем).
      stop: async (body) => {
        if ((body?.pid ?? process.pid) !== process.pid || (Number.isFinite(body?.quietMs) && (finishing || gateways.usedWithin(body.quietMs)))) return { stopping: false };
        setImmediate(() => shutdown("stop"));
        return { stopping: true };
      },
    },
  });
  await control.listen();

  // --- пульс и выход -----------------------------------------------------------------------
  const ports = () => ({ gatewayPort: gateways.local?.port ?? null, deepseekPort: gateways.cloud?.port ?? null });
  const writeState = () => {
    let current;
    // Занятый на миг файл (антивирус) — не «место занял другой»: пропустить этот пульс.
    try { current = readJsonOptional(stateFile(env)); } catch (error) {
      if (isTransientFsError(error)) { log({ event: "read_failed", file: "state", code: error.code }); return true; }
      current = null;
    }
    if (!current || current.pid !== process.pid) return false;   // место занял другой
    try { writeFileAtomic(stateFile(env), JSON.stringify({ pid: process.pid, startedAt, beatMs: BEAT_MS, code, ...(control.pipeName ? { controlPipe: control.pipeName } : { controlPort: control.port }), ...ports(), status: status() })); }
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
    try { still = serverWanted(readConfig(env)); } catch { still = true; }
    if (!still) { log({ event: "disabled" }); shutdown("disabled"); }
  }, BEAT_MS);
  const exitHook = () => engine.stopNow();
  if (onExitHook) process.on("exit", exitHook);

  let finishing = null;
  function shutdown(reason) {
    if (finishing) return finishing;
    finishing = (async () => {
      clearInterval(beat);
      log({ event: "daemon_stop", reason });
      await engine.stop().catch(() => {}); // уже остановлен
      await gateways.close();
      spend.save();
      await control.close();
      const current = readJsonOrDefault(stateFile(env), null);
      if (current?.pid === process.pid) { rmSync(stateFile(env), { force: true }); rmSync(tokenFile(env), { force: true }); }
      rmSync(engineFile(env), { force: true });
      if (onExitHook) process.off("exit", exitHook);
      resolveStopped(reason);
    })();
    return finishing;
  }

  if (daemon.config.enabled === true) engine.start().catch((error) => log({ event: "start_failed", kind: error?.kind ?? "unknown" }));
  return {
    stopped, stop: (reason = "stop") => shutdown(reason), status, engine,
    get gatewayPort() { return ports().gatewayPort; },
    get deepseekPort() { return ports().deepseekPort; },
    get controlPort() { return control.port; },
    get controlPipe() { return control.pipeName; },
  };
}

// Запуск как программы: node console-core/model-server/daemon.mjs [--replace <номер>]
if (isMain(import.meta.url)) {
  const at = process.argv.indexOf(REPLACE_ARG);
  const successor = at > 0;
  // Состояние прежнего — до просьбы: уходя, он убирает свой файл.
  const previous = readJsonOrDefault(stateFile(), null);
  if (successor) {
    const gone = await retireModelServer(process.env, Number(process.argv[at + 1])).catch((error) => {
      appendDaemonLog(process.env, { event: "replace_failed", kind: error?.kind ?? error?.code ?? "" });
      return false;
    });
    if (!gone) process.exit(0);   // работает прежний; следующий обход супервизора попробует снова
  }
  const handle = await runDaemon({ previous, successor });
  if (handle.stopped) {
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"]) {
      try { process.on(signal, () => handle.stop(signal)); } catch { /* сигнала нет на этой системе */ }
    }
    await handle.stopped;
  }
  process.exit(0);
}
