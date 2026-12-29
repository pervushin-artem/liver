// Модели этой машины в веб-панели (console-core/model-install.mjs): каталог и совет по железу,
// установка в фоне с ходом и отменой, уже скачанные модели Ollama и LM Studio, ускорение
// CUDA, включение и выключение сервера моделей, удаление.

import { effectiveRam } from "../console-core/hardware.mjs";
import { accelerationView } from "../console-core/model-install.mjs";
import { externalId } from "../console-core/model-import.mjs";
import { externalLabel, externalState, readConfig as readModelServerConfig } from "../console-core/model-server/index.mjs";
import { engineOf, isEngine } from "../console-core/engines.mjs";
import { HttpError } from "./server-errors.mjs";

/** localModels — подмена createPanel (каталог, установка, поиск чужих моделей, железо…). */
export function createLocalModels({ env, clock, tr, platform, loadOrEmpty }, { localModels }) {
  // Локальные модели (console-core/model-install.mjs): каталог, совет по железу, что стоит,
  // установка в фоне с ходом (байты, скорость, время до конца), отмена, удаление. Одна
  // установка за раз; во время неё удалять нельзя (409). Железо узнаётся до 20 с — помним
  // 10 минут; чужие модели (Ollama, LM Studio) — тоже, это обход папок.
  let localJob = null;
  let localAbort = null;
  let localHw = null;
  // Уже скачанные модели: обход папок асинхронный, помнится 10 минут; страница ждёт его не
  // дольше EXTERNAL_WAIT_MS — дальше прежний список (или пустой), а поиск доходит в фоне.
  let localExternal = null;      // {at, list}
  let externalPending = null;    // идущий поиск
  const EXTERNAL_WAIT_MS = 5_000;
  function scanExternal() {
    if (!externalPending) {
      externalPending = Promise.resolve().then(() => localModels.external({ env, catalog: localModels.catalog() })).catch(() => [])
        .then((list) => { localExternal = { at: clock(), list: Array.isArray(list) ? list : [] }; return localExternal.list; })
        .finally(() => { externalPending = null; });
    }
    return externalPending;
  }
  async function externalList(refresh) {
    if (!refresh && localExternal && clock() - localExternal.at <= 10 * 60_000) return localExternal.list;
    const scan = scanExternal();
    let timer;
    const waited = new Promise((ok) => { timer = setTimeout(() => ok(null), EXTERNAL_WAIT_MS); timer.unref?.(); });
    const list = await Promise.race([scan, waited]);
    clearTimeout(timer);
    return list ?? localExternal?.list ?? [];
  }
  function localHardware(refresh) {
    if (refresh || !localHw || clock() - localHw.at > 10 * 60_000) {
      const pending = Promise.resolve().then(() => localModels.detect()).catch((error) => { if (localHw?.pending === pending) localHw = null; throw error; });
      localHw = { at: clock(), pending };
    }
    return localHw.pending;
  }
  const localError = (error) => (error?.key ? tr(error.key, error.params) : String(error?.message ?? error));
  async function localModelsView(refresh = false) {
    const catalog = localModels.catalog();
    const hw = await localHardware(refresh);
    const externalFound = await externalList(refresh);
    const recommendation = localModels.recommend(hw, catalog);
    let needs = null;
    try { needs = localModels.needs({ env, catalog, rec: recommendation }); } catch { needs = null; }
    const need = (id) => needs?.models?.find((m) => m.id === id) ?? null;
    const gpu = recommendation.device;
    return {
      // Система панели: на Windows страница предупреждает, что агент на этой модели читает всё (docs/БЕЗОПАСНОСТЬ.md).
      platform,
      // Железо — коротко, для строки «Видеокарта …, 16 ГБ — подойдёт …»; полный отчёт — node console-core/hardware.mjs.
      hardware: {
        ramBytes: effectiveRam(hw) ?? null, cpu: hw?.cpu?.model ?? null,
        gpu: gpu ? { name: gpu.name ?? null, vendor: gpu.vendor ?? null, vramBytes: gpu.vramBytes ?? null, unifiedMemory: gpu.unifiedMemory === true } : null,
      },
      disk: { freeBytes: needs?.freeBytes ?? null },
      engine: { name: catalog.engine.name, build: catalog.engine.build, license: catalog.engine.license },
      models: catalog.models.map(({ id, name, role, quant, file, size, license, repo }) => ({
        id, name, role, quant, file, size, license, repo, downloadBytes: need(id)?.downloadBytes ?? null, diskBytes: need(id)?.diskBytes ?? null,
      })),
      recommendation,
      // Ускорение CUDA: null — не предлагается; иначе {cuda, state: none|idle|active, downloadBytes, diskBytes, installedBytes}.
      acceleration: (() => { try { return (localModels.acceleration ?? accelerationView)({ env, catalog, rec: recommendation }); } catch { return null; } })(),
      installed: localModels.status({ env, catalog }),
      // Уже скачанные модели Ollama и LM Studio — без путей: выбирают по id (POST /api/local-models/use).
      external: (() => {
        let inUse = null;
        try { inUse = readModelServerConfig(env)?.modelPath ?? null; } catch { inUse = null; }
        return externalFound.map(({ id, source, name, size, catalogId, verified, verifiedBy, info, path }) => ({
          id, source, name, size, catalogId, verified, verifiedBy: verifiedBy ?? null, inUse: Boolean(inUse && path && inUse === path),
          info: info ? { architecture: info.architecture ?? null, title: info.title ?? null, sizeLabel: info.sizeLabel ?? null, quant: info.quant ?? null } : null,
        }));
      })(),
      server: localModels.server(env),
      // Сколько агентов работает на модели этой машины: выключение и удаление их остановят.
      agents: (() => { try { return loadOrEmpty().agents.filter((a) => isEngine(a.engine) && engineOf(a.engine).modelServer === true).length; } catch { return 0; } })(),
      job: localJob,
    };
  }

  // Замок одного хода с локальными моделями — localJob.running. Ставится синхронно, до первого
  // await (железо узнаётся до 20 с): второй запрос в это окно получает 409, а не второй ход.
  function claimLocal(job) {
    if (localJob?.running) throw new HttpError(409, tr("models.install.error.running"));
    localJob = { running: true, model: null, done: 0, total: 0, speed: 0, eta: null, error: null, result: null, ...job };
  }
  /** Короткий ход под тем же замком (убрать, выключить): пока он идёт, установка не начнётся. */
  async function holdLocal(step, fn) {
    claimLocal({ kind: "remove", step });
    try { return await fn(); } finally { localJob = null; }
  }

  async function startLocalInstall(body) {
    if (localJob?.running) throw new HttpError(409, tr("models.install.error.running"));
    const model = String(body?.model ?? "");
    if (!localModels.catalog().models.some((m) => m.id === model)) throw new HttpError(400, tr("models.install.error.unknown_model", { model }));
    const backend = body?.backend == null ? null : String(body.backend);
    if (backend !== null && !/^[a-z]{3,10}$/.test(backend)) throw new HttpError(400, tr("models.install.error.bad_request"));
    claimLocal({ model, step: "engine" });
    const abort = new AbortController();
    localAbort = abort;
    let hardware;
    try { hardware = await localHardware(false); } catch (error) { localJob = null; localAbort = null; throw error; }
    localModels.install({
      env, hardware, model, enable: body?.enable === true, anyway: body?.anyway === true, backend, signal: abort.signal,
      onProgress: (p) => { if (localAbort === abort) localJob = { ...localJob, speed: 0, eta: null, ...p, running: true }; },
    })
      .then((result) => {
        // Ускорение снято при переустановке (новая сборка llama.cpp, CUDA не встала) — причина словами.
        const dropped = result?.accelerationDropped ? { ...result.accelerationDropped, text: tr(result.accelerationDropped.key, result.accelerationDropped.params) } : null;
        localJob = { running: false, model, step: "done", done: 1, total: 1, speed: 0, eta: null, error: null, result: dropped ? { ...result, accelerationDropped: dropped } : result };
      })
      .catch((error) => { localJob = { running: false, model, step: error?.code === "cancelled" ? "cancelled" : "failed", done: 0, total: 0, speed: 0, eta: null, error: localError(error), errorCode: error?.code ?? null, result: null }; })
      .finally(() => { if (localAbort === abort) localAbort = null; });
    return localModelsView();
  }

  // Уже скачанная модель (Ollama, LM Studio): та же фоновая работа (движок, если его нет, сверка,
  // настройка), файл модели не копируется. Находку ищем заново по id — путь страница не видит.
  async function findExternal(match) {
    const cached = localExternal?.list?.find(match);
    if (cached) return cached;
    return (await scanExternal()).find(match) ?? null;
  }
  async function startExternalUse(found) {
    const base = { kind: "external", model: null, name: found.name, source: found.source };
    claimLocal({ ...base, step: "check" });
    const abort = new AbortController();
    localAbort = abort;
    let hardware;
    try { hardware = await localHardware(false); } catch (error) { localJob = null; localAbort = null; throw error; }
    localModels.useExternal({
      env, hardware, found, enable: true, signal: abort.signal,
      onProgress: (p) => { if (localAbort === abort) localJob = { ...localJob, speed: 0, eta: null, ...p, running: true }; },
    })
      .then((result) => { localJob = { running: false, ...base, step: "done", done: 1, total: 1, speed: 0, eta: null, error: null, result }; })
      .catch((error) => { localJob = { running: false, ...base, step: error?.code === "cancelled" ? "cancelled" : "failed", done: 0, total: 0, speed: 0, eta: null, error: localError(error), errorCode: error?.code ?? null, result: null }; })
      .finally(() => { if (localAbort === abort) localAbort = null; });
    return localModelsView();
  }

  // Ускорение CUDA — та же фоновая работа, что установка (один ход за раз, отмена, ход в job).
  async function startAcceleration() {
    const base = { kind: "acceleration", model: null };
    claimLocal({ ...base, step: "acceleration" });
    const abort = new AbortController();
    localAbort = abort;
    let hardware;
    try { hardware = await localHardware(false); } catch (error) { localJob = null; localAbort = null; throw error; }
    localModels.accelerate({
      env, hardware, signal: abort.signal,
      onProgress: (p) => { if (localAbort === abort) localJob = { ...localJob, speed: 0, eta: null, ...p, running: true }; },
    })
      .then((result) => { localJob = { running: false, ...base, step: "done", done: 1, total: 1, speed: 0, eta: null, error: null, result }; })
      .catch((error) => { localJob = { running: false, ...base, step: error?.code === "cancelled" ? "cancelled" : "failed", done: 0, total: 0, speed: 0, eta: null, error: localError(error), errorCode: error?.code ?? null, result: null }; })
      .finally(() => { if (localAbort === abort) localAbort = null; });
    return localModelsView();
  }

  const routes = [
    ["GET", /^\/api\/local-models$/, () => localModelsView(false)],
    ["POST", /^\/api\/local-models\/refresh$/, () => localModelsView(true)],
    ["POST", /^\/api\/local-models\/install$/, (body) => startLocalInstall(body)],
    // {id} — уже скачанную модель Ollama или LM Studio (id из external) использовать на месте.
    ["POST", /^\/api\/local-models\/use$/, async (body) => {
      if (localJob?.running) throw new HttpError(409, tr("models.install.error.running"));
      const id = String(body?.id ?? "");
      if (!/^[0-9a-f]{16}$/.test(id)) throw new HttpError(400, tr("models.install.error.bad_request"));
      const found = await findExternal((m) => m.id === id);
      if (!found) throw new HttpError(404, tr("models.install.error.external_not_found"));
      return startExternalUse(found);
    }],
    // Ускорение CUDA: {enabled: true} — скачать и включить в фоне; {enabled: false} — убрать (снова Vulkan, файлы CUDA стёрты).
    ["POST", /^\/api\/local-models\/acceleration$/, async (body) => {
      if (body?.enabled === true) return startAcceleration();
      await holdLocal("remove", async () => {
        try { await localModels.remove({ env, what: "acceleration" }); } catch (error) { throw new HttpError(400, localError(error)); }
      });
      return localModelsView();
    }],
    ["POST", /^\/api\/local-models\/cancel$/, () => {
      if (!localJob?.running || !localAbort) throw new HttpError(409, tr("models.install.error.not_running"));
      localAbort.abort();
      return { cancelling: true };
    }],
    // Включить — та же установка с enable (файлы на месте — ничего не качается, только сверка);
    // выключить — настройка enabled: false и остановка сервера моделей.
    ["POST", /^\/api\/local-models\/server$/, async (body) => {
      if (localJob?.running) throw new HttpError(409, tr("models.install.error.running"));
      if (body?.enabled === true) {
        // Уже скачанная модель: тот же выбор заново (файл пропал — понятный отказ с выходом).
        // Находку собираем из настройки, а не новым поиском: OLLAMA_MODELS или папка LM Studio
        // могли смениться, а файл — на месте. Пропал или подменён — 409 с причиной.
        const external = readModelServerConfig(env);
        if (external?.modelPath) {
          const now = externalState(external);
          if (now.state !== "present") throw new HttpError(409, tr(`models.server.error.external_${now.state}`, externalLabel(external)));
          return startExternalUse({
            id: externalId(external.modelSource, external.modelPath), source: external.modelSource, name: external.modelName ?? "",
            path: external.modelPath, size: now.size, mtimeMs: now.mtimeMs, sha256: external.modelSource === "ollama" ? external.modelSha256 : null,
          });
        }
        const id = external?.modelId ?? null;
        const installed = id && localModels.status({ env, catalog: localModels.catalog() }).models.find((m) => m.id === id && m.state === "installed");
        if (!installed) throw new HttpError(409, tr("models.install.error.nothing_installed"));
        return startLocalInstall({ model: id, enable: true, anyway: true });
      }
      await holdLocal("remove", () => localModels.disable({ env }));
      return localModelsView();
    }],
    ["POST", /^\/api\/local-models\/remove$/, async (body) => {
      if (localJob?.running) throw new HttpError(409, tr("models.install.error.running"));
      const what = String(body?.what ?? "");
      // external — забыть уже скачанную модель Ollama или LM Studio: её файл не стирается никогда.
      if (!["engine", "model", "external"].includes(what)) throw new HttpError(400, tr("models.install.error.bad_request"));
      await holdLocal("remove", async () => {
        try { await localModels.remove({ env, what, model: body?.model == null ? null : String(body.model) }); } catch (error) { throw new HttpError(400, localError(error)); }
      });
      return localModelsView();
    }],
  ];

  return { routes };
}
