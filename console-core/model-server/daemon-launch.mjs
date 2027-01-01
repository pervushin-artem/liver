// Чем и как запустить llama-server: движок, модель, устройство и параметры по железу (daemon.mjs —
// корень демона). Сам запуск и присмотр — engine.mjs: он зовёт prepare перед каждым запуском.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

import { writeFileAtomic } from "../fsutil.mjs";
import { effectiveRam, listedDevice, pickDevice } from "../hardware.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке
import {
  ModelServerError, cacheRamFor, checkModel, engineArgs, engineFile, engineLibraryEnv, enginesRoot, sleepSecondsFor, templatePath, threadsFor, verifyEngine,
} from "./index.mjs";

const run = promisify(execFile);
// Сборки, которым устройство называют по имени; приставка — как в llama-server --list-devices.
const DEVICE_PREFIX = { vulkan: "Vulkan", cuda: "CUDA" };

/** Окружение движка: без унаследованных LLAMA_* (ими меняют флаги) и с ключом шлюза. */
export function engineEnv(base, upstreamKey) {
  const env = Object.fromEntries(Object.entries(base).filter(([name]) => !/^LLAMA_/i.test(name) && !/^LIVER_LOCAL_KEY$/i.test(name)));
  return { ...env, LLAMA_API_KEY: upstreamKey };
}

/** Устройство из настройки — только своего вида: «Vulkan0» сборке CUDA не годится, и наоборот. */
export function ownDevice(device, backend) {
  if (!device) return null;
  const prefix = DEVICE_PREFIX[backend];
  return !prefix || device === "none" || device.startsWith(prefix) ? device : null;
}

const needsHardware = (c) => c.threads == null || c.sleepIdleSeconds == null || c.cacheRamMiB == null || c.device == null;

/** Параметры запуска: заданное в настройке — как есть, остальное — по железу (hw — null: не узнали). */
export function launchSettings(c, { engine, device, hw }) {
  const ram = effectiveRam(hw);
  return {
    backend: engine.backend, build: engine.build ?? null,
    threads: c.threads ?? threadsFor(hw),
    sleepIdleSeconds: c.sleepIdleSeconds ?? sleepSecondsFor(ram),
    cacheRamMiB: c.cacheRamMiB ?? (ram == null ? null : cacheRamFor(ram)),
    device,
    contextSize: c.contextSize, parallel: c.parallel,
  };
}

/**
 * daemon — объект демона (daemon.mjs): env, log, config, upstreamKey, cuda.
 * nodeEngine — движок проверок: скрипт Node вместо программы.
 */
export function createLaunch(daemon, { hardware, detect, nodeEngine }) {
  const { env, log, upstreamKey, cuda } = daemon;
  let hw = hardware;
  // Папка и установка движка → --device. Только найденные: «не нашёл» (драйвер ещё грузился, проба
  // не успела) повторяется следующим запуском, а не держится до конца демона.
  const devices = new Map();
  const prepared = { engine: null, model: null, launch: null }; // последний подготовленный запуск

  /** Программа, начало аргументов и окружение движка. */
  function commandOf(engine) {
    return {
      file: nodeEngine ? process.execPath : engine.serverPath,
      pre: nodeEngine ? [engine.serverPath] : [],
      env: engineLibraryEnv(engineEnv(env, upstreamKey), { backend: engine.backend, serverPath: engine.serverPath }),
    };
  }

  async function findDevice(engine) {
    const prefix = DEVICE_PREFIX[engine.backend];
    if (!prefix) return null;
    const key = `${engine.dir}|${engine.build ?? ""}|${engine.installedAt ?? ""}`;
    if (devices.has(key)) return devices.get(key);
    let id = null;
    try {
      const command = commandOf(engine);
      const { stdout, stderr } = await run(command.file, [...command.pre, "--list-devices"], { cwd: engine.dir, env: command.env, windowsHide: true, timeout: 60_000 });
      id = listedDevice(`${stdout}\n${stderr}`, pickDevice(hw), { prefix });
    } catch (error) { log({ event: "list_devices_failed", code: error.code ?? null }); }
    if (!id) log({ event: "device_not_found" });
    else devices.set(key, id);
    return id;
  }

  return {
    prepared,
    /** Устройства искать заново (новая настройка). */
    forgetDevices: () => devices.clear(),
    async prepare(port) {
      const c = daemon.config;
      const engine = await verifyEngine(join(enginesRoot(env), cuda.pickEngine()));
      const model = await checkModel(c, env);
      const template = templatePath(c.template);
      if (!hw && needsHardware(c)) { try { hw = await detect({ env }); } catch { hw = null; } }
      const device = ownDevice(c.device, engine.backend) ?? await findDevice(engine);
      // Проба CUDA: движок не нашёл свою видеокарту среди устройств CUDA — не запускать вслепую.
      if (engine.backend === "cuda" && !device) throw new ModelServerError("cuda_device_missing");
      const launch = launchSettings(c, { engine, device, hw });
      Object.assign(prepared, { engine, model, launch });
      const command = commandOf(engine);
      writeFileAtomic(engineFile(env), JSON.stringify({ server: engine.serverPath, guard: null, engine: null }));
      log({ event: "prepared", backend: launch.backend, device: launch.device, threads: launch.threads, verified: model.verified });
      return {
        command: command.file, args: [...command.pre, ...engineArgs({ ...launch, modelPath: model.path, port, template })],
        cwd: engine.dir, env: command.env, match: engine.serverPath, loadTimeoutMs: cuda.loadTimeoutMs(engine.backend),
      };
    },
  };
}
