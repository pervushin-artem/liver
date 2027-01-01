// Установка локальной модели в один клик (PLAN 1.4, этап 6): движок llama.cpp закреплённой
// сборки и веса GGUF — из console-core/local-models.json, где у каждой части адрес на тег или
// коммит, размер и sha256. Не совпало — не ставится.
//
// Порядок — как у распознавания голоса (voice-runtime.mjs), ради Windows: архив движка
// скачивается во временный .part → sha256 → переименование, распаковывается сразу на место
// (свежий exe держит антивирус — папку не переименовываем), затем проба `llama-server
// --version` и `--list-devices`, и последней пишется отметка installed.json с sha256 каждого
// файла — её сверяет сервер моделей перед каждым запуском (model-server/index.mjs verifyEngine).
// Не вышла проба Vulkan (нет драйвера, нет устройства) — тот же путь с CPU-сборкой.
//
// Ускорение CUDA (installAcceleration) — отдельный шаг поверх установленной модели на Vulkan, только
// когда hardware.mjs pickBackend даёт acceleration (NVIDIA, драйвер и compute capability): два
// архива (сборка llama.cpp и cudart) тем же путём, проба должна увидеть устройство CUDA. В настройке
// сервера моделей engine становится CUDA-сборкой, fallbackEngine — прежней Vulkan: не запустилась
// CUDA у демона — он сам откатывается на fallbackEngine (daemon-cuda.mjs). Убрать ускорение
// (removeLocalModel what: "acceleration") — engine снова Vulkan, папки CUDA всех сборок стираются.
// Ускорение узнаётся по настройке (engine — папка сборки CUDA), а не по номеру сборки каталога:
// после обновления llama.cpp прежнее ускорение видно и убирается. Переустановка модели на новой
// сборке Vulkan ставит и CUDA той же сборки; не встала — ускорение снимается, в итоге установки
// accelerationDropped (почему), модель работает на Vulkan. Папки CUDA прежних сборок стираются.
// Недокачанное и недораспакованное при сбое и отмене стирается сразу; остаются только .part в
// downloads/ — с них докачка.
//
// Модель — тоже через .part с докачкой: обрыв связи посреди 6 ГБ продолжается с места обрыва,
// каждая попытка — по исходному адресу Hugging Face (свежая подписанная ссылка). .part между
// запусками панели остаётся: следующая установка продолжит.
//
// Настройку сервера моделей (model-server/config.json) установщик пишет сам. Включает он её
// только по просьбе (enable: true) — так решено, чтобы установка файлов (долгая, в фоне) и
// «агенты работают на этой модели» были разными шагами: мастер этапа 7 зовёт установку с
// enable: true, а «скачать заранее» — без него. Без enable включённая настройка не трогается
// (работающая модель не подменяется молча), выключенная — запоминает выбор.

import { existsSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { download } from "./download.mjs";
import { readJsonOrDefault } from "./fsutil.mjs";
import { quarantineClearCommand } from "./platform/files.mjs";
import { detectHardware } from "./hardware.mjs";
import { checkModel, configFile, ENGINE_MARKER, enginesRoot, modelCheckFile, modelsRoot } from "./model-server/index.mjs";
import {
  archiveBytes, checkSpace, cleanPartialEngines, defaultFreeBytes, defaultServer, disableModelServer, DOWNLOAD_RETRIES, engineDirName,
  InstallError, keepAwake, localModelsStatus, modelRemaining, noAccelerationError, readCatalog, recommend, writeServerConfig,
} from "./model-install-base.mjs";
import { defaultProbe, firstOk, installEngine, installEngineChain, lastLine, run, wrapDownload } from "./model-install-engine.mjs";
import { forgetExternalModel } from "./model-install-external.mjs";
import { accelerationOf, cudaDirName, cudaReady, removeAcceleration, removeStaleCuda } from "./model-install-cuda.mjs";

// Части установки — по темам (model-install-*.mjs); снаружи по-прежнему зовут model-install.mjs.
export {
  ACCELERATION_REASONS, CATALOG_FILE, cleanPartialEngines, diskNeed, DISK_RESERVE_BYTES, disableModelServer, DOWNLOAD_RETRIES, engineDirName,
  InstallError, installNeeds, keepAwake, keepAwakeCommand, localModelsStatus, memoryNeed, noAccelerationError, OVERHEAD_BYTES, readCatalog,
  recommend, targetOf, writeServerConfig,
} from "./model-install-base.mjs";
export { defaultProbe, probeAccepts } from "./model-install-engine.mjs";
export { hashWithProgress, MAX_OWN_CONTEXT, MIN_AGENT_CONTEXT, ownModelPlan, UNKNOWN_KV_BYTES, useExternalModel } from "./model-install-external.mjs";
export { accelerationView, installAcceleration } from "./model-install-cuda.mjs";

// --- установка ------------------------------------------------------------------------------

/**
 * Поставить модель каталога (и движок под неё). onProgress({step: engine|model|check|config,
 * backend, file, done, total, speed, eta}). Бросает InstallError (models.install.error.<code>).
 *
 * @param {string} o.model    id модели из каталога
 * @param {boolean} [o.enable]  включить сервер моделей на ней (см. начало файла)
 * @param {boolean} [o.anyway]  поставить не рекомендованную («всё равно маленькую»)
 * @param {string} [o.backend]  только этот бэкенд, без отката на CPU
 */
export async function installLocalModel({
  env = process.env, catalog = readCatalog(), model: modelId, enable = false, anyway = false, backend: wantBackend = null,
  hardware = null, detect = detectHardware, platform = process.platform, fetchImpl = fetch, onProgress = () => {}, signal = null,
  freeBytes = defaultFreeBytes, probe = defaultProbe, awake = keepAwake, server = defaultServer,
  retries = DOWNLOAD_RETRIES, retryDelayMs = 2_000,
} = {}) {
  const model = catalog.models.find((m) => m.id === modelId);
  if (!model) throw new InstallError("unknown_model", { model: String(modelId ?? "") });
  const hw = hardware ?? await detect();
  const rec = recommend(hw, catalog);
  if (!rec.available) throw new InstallError(rec.reason, { target: rec.target });
  const offer = rec.models.find((m) => m.id === model.id);
  if (!anyway && rec.recommended?.model !== model.id) throw new InstallError("not_recommended", { model: model.name });
  let backends;
  if (wantBackend) {
    if (!catalog.engine.targets?.[rec.target]?.[wantBackend]?.length) throw new InstallError("no_build", { target: `${rec.target} ${wantBackend}` });
    backends = [wantBackend];
  } else {
    // Бэкенд, на котором модель влезает; с видеокартой — откат на CPU, если проба не пошла.
    const chosen = rec.recommended?.model === model.id ? rec.recommended.backend : offer.backend;
    backends = chosen === "cpu" ? ["cpu"] : [chosen, ...rec.backends.filter((b) => b === "cpu")];
  }

  const progress = (p) => { try { onProgress(p); } catch { /* показ хода не мешает установке */ } };
  const root = enginesRoot(env);
  const config = readJsonOrDefault(configFile(env), null);
  const modelsDir = modelsRoot(env, config?.modelsDir && isAbsolute(config.modelsDir) ? config : null);
  const modelPath = join(modelsDir, model.file);
  cleanPartialEngines({ env });

  // Место: архивы недостающего движка + остаток модели (.part уже на диске) + сборка CUDA, если
  // ускорение было на прежней сборке и встанет заново под новую.
  const baseName = engineDirName(catalog.engine.build, backends[0]);
  const engineReady = existsSync(join(root, baseName, ENGINE_MARKER));
  const archives = catalog.engine.targets[rec.target][backends[0]] ?? [];
  const accel = accelerationOf(config, root);
  const cudaAgain = Boolean(accel?.base) && accel.base !== baseName && backends[0] === "vulkan" && Boolean(rec.acceleration);
  const cudaBytes = cudaAgain && !cudaReady(root, catalog, rec.acceleration.variant) ? rec.acceleration.downloadBytes : 0;
  const engineBytes = (engineReady ? 0 : archiveBytes(archives) * 2) + cudaBytes * 2; // архив + распакованное
  const modelBytes = modelRemaining(modelPath, model.size);
  checkSpace([{ dir: root, bytes: engineBytes }, { dir: modelsDir, bytes: modelBytes }], freeBytes);

  const stopAwake = awake();
  try {
    if (signal?.aborted) throw new InstallError("cancelled");
    const { engine, fallbackFrom } = await installEngineChain({ backends, env, catalog, target: rec.target, platform, fetchImpl, signal, progress, probe, retries, retryDelayMs });

    let present = false;
    if (existsSync(modelPath)) {
      progress({ step: "check", file: model.file, done: 0, total: 1 });
      try { await checkModel({ model: model.file, modelSha256: model.sha256, modelsDir }, env); present = true; } catch { present = false; }
    }
    if (!present) {
      rmSync(modelPath, { force: true });
      try {
        await firstOk(model.urls, (url) => download(url, modelPath, model.sha256, {
          fetchImpl, signal, size: model.size, retries, retryDelayMs,
          onProgress: (done, total, rate) => progress({ step: "model", file: model.file, done, total: total || model.size, ...rate }),
        }));
      } catch (error) { throw wrapDownload(error); }
      // Свежий sha уже посчитан при скачивании — запомнить его для сервера моделей.
      try { await checkModel({ model: model.file, modelSha256: model.sha256, modelsDir }, env, { hash: async () => model.sha256 }); } catch { /* сверит при запуске */ }
    }
    const unquarantine = quarantineClearCommand(modelPath, { platform });
    if (unquarantine) { try { await run(...unquarantine); } catch { /* метки нет */ } }

    const engineName = engineDirName(catalog.engine.build, engine.backend);
    // Ускорение было: тот же движок — остаётся; движок обновился (новая сборка llama.cpp) — CUDA
    // той же новой сборки; не встала или CUDA здесь больше не подходит — снимается с причиной.
    let acceleration = null;
    let dropped = null; // InstallError: почему ускорение снято (текст — ключом словаря)
    if (accel?.base) {
      if (accel.base === engineName && accel.marker) acceleration = accel.dir;
      else if (engine.backend !== "vulkan") dropped = new InstallError("acceleration_needs_gpu");
      else if (!rec.acceleration) dropped = noAccelerationError(rec.accelerationReason);
      else {
        try {
          await installEngine({ env, catalog, target: rec.target, backend: "cuda", variant: rec.acceleration.variant, step: "acceleration", platform, fetchImpl, signal, progress, probe, retries, retryDelayMs });
          acceleration = cudaDirName(catalog);
        } catch (error) {
          if (signal?.aborted || error?.code === "ABORTED" || error?.code === "cancelled") throw error;
          dropped = error instanceof InstallError ? error : new InstallError("download_failed", { error: lastLine(error?.message) });
        }
      }
    }
    progress({ step: "config", done: 0, total: 1 });
    const written = writeServerConfig(env, { engine: engineName, model, enable, acceleration });
    let serverResult = null;
    if (enable) {
      try { serverResult = server.alive(env) ? (await server.reload(env), "reloaded") : server.ensure(env); } catch (error) { serverResult = `failed: ${error?.kind ?? error?.code ?? "error"}`; }
    }
    // Настройка записана и сервер её перечитал — папки CUDA, на которые она больше не ссылается, не нужны.
    if (written) removeStaleCuda(root, catalog, acceleration);
    return {
      model: model.id, file: model.file, backend: engine.backend, engine: engineName, fallbackFrom, reusedEngine: Boolean(engine.reused),
      enabled: enable === true, configWritten: written, server: serverResult, acceleration,
      // Ускорение было, но на новой сборке не встало: {code, key, params} — страница говорит, почему.
      accelerationDropped: dropped ? { code: dropped.code, key: dropped.key, params: dropped.params } : null,
    };
  } catch (error) {
    if (signal?.aborted || error?.code === "ABORTED") throw new InstallError("cancelled");
    throw error;
  } finally { stopAwake(); }
}

// --- удаление -------------------------------------------------------------------------------

/**
 * Убрать движок (все сборки) или модель каталога. То, на чём включён сервер моделей, сначала
 * выключается в настройке, и сервер останавливается: на Windows файлы работающего движка не
 * стираются. Чужие файлы (Ollama, LM Studio) не трогаются никогда. what: "acceleration" — убрать
 * ускорение CUDA (модель снова на Vulkan); what: "external" — забыть уже скачанную модель
 * Ollama или LM Studio (её файл остаётся на месте).
 */
export async function removeLocalModel({ env = process.env, catalog = readCatalog(), what, model: modelId = null, server = defaultServer } = {}) {
  const config = readJsonOrDefault(configFile(env), null);
  const disable = () => disableModelServer({ env, server });
  if (what === "engine") {
    await disable();
    rmSync(enginesRoot(env), { recursive: true, force: true });
    return localModelsStatus({ env, catalog });
  }
  if (what === "acceleration") {
    await removeAcceleration({ env, catalog, server });
    return localModelsStatus({ env, catalog });
  }
  if (what === "external") {
    await forgetExternalModel({ env, catalog, server });
    return localModelsStatus({ env, catalog });
  }
  if (what === "model") {
    const model = catalog.models.find((m) => m.id === modelId);
    if (!model) throw new InstallError("unknown_model", { model: String(modelId ?? "") });
    if (config?.model === model.file && !config.modelPath) await disable();
    const dir = modelsRoot(env, config?.modelsDir && isAbsolute(config.modelsDir) ? config : null);
    const path = join(dir, model.file);
    // Папка моделей, заданная руками, может оказаться папкой LM Studio: внешний файл не стирается.
    if (!(typeof config?.modelPath === "string" && resolve(config.modelPath) === resolve(path))) rmSync(path, { force: true });
    rmSync(`${path}.part`, { force: true });
    if (readJsonOrDefault(modelCheckFile(env), null)?.path === path) rmSync(modelCheckFile(env), { force: true });
    return localModelsStatus({ env, catalog });
  }
  throw new InstallError("bad_request");
}

