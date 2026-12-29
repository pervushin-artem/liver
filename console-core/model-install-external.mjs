// Уже скачанная модель (Ollama, LM Studio, свой файл GGUF) для сервера моделей
// (model-install.mjs): sha256 с ходом и отменой, план контекста по памяти, подключение с
// движком и забывание. Сам файл остаётся на месте.

import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { abortError } from "./download.mjs";
import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { detectHardware, memoryBudget, pickBackend } from "./hardware.mjs";
import { BUILTIN_TEMPLATE, checkModel, configFile, ENGINE_MARKER, enginesRoot, EXTERNAL_FIELDS, modelCheckFile, readConfigForWrite } from "./model-server/index.mjs";
import { ownModelId, readGgufInfo, safeModelFile, SOURCE_NAMES } from "./model-import.mjs";
import {
  archiveBytes, checkSpace, cleanPartialEngines, defaultFreeBytes, defaultServer, disableModelServer, DOWNLOAD_RETRIES, engineDirName, gb,
  InstallError, keepAwake, localModelsStatus, OVERHEAD_BYTES, readCatalog, recommend, writeServerConfig,
} from "./model-install-base.mjs";
import { defaultProbe, installEngineChain } from "./model-install-engine.mjs";
import { accelerationOf } from "./model-install-cuda.mjs";

// --- уже скачанная модель (Ollama, LM Studio) --------------------------------------------------
//
// Файл используется на месте: ни копии, ни жёсткой ссылки (через диски её не бывает, а копия —
// ещё гигабайты). В настройку пишутся путь, размер, время и sha, если он известен; сервер моделей
// сверяет их перед каждым запуском (checkModel): пропал или подменён — понятная ошибка с выходом
// «выберите снова или скачайте из каталога». Удалить такую модель в Liver — только забыть её.

/** sha256 файла с ходом (onProgress(done, total)) и отменой (signal → ABORTED). */
export function hashWithProgress(path, { signal = null, onProgress = () => {} } = {}) {
  return new Promise((ok, fail) => {
    if (signal?.aborted) { fail(abortError()); return; }
    let total = 0;
    try { total = statSync(path).size; } catch { /* скажет поток */ }
    const digest = createHash("sha256");
    const stream = createReadStream(path, { highWaterMark: 1 << 20 });
    let done = 0;
    let last = 0;
    const stop = () => stream.destroy(abortError());
    signal?.addEventListener("abort", stop, { once: true });
    stream.on("data", (chunk) => {
      digest.update(chunk);
      done += chunk.length;
      if (done - last >= 64 << 20 || done === total) { last = done; try { onProgress(done, total); } catch { /* показ хода не мешает */ } }
    });
    stream.on("error", (error) => { signal?.removeEventListener("abort", stop); fail(error); });
    stream.on("end", () => { signal?.removeEventListener("abort", stop); ok(digest.digest("hex")); });
  });
}

/** Окно меньше этого агенту не годится: памятка, роль и инструменты Codex — около 10 тысяч токенов. */
export const MIN_AGENT_CONTEXT = 16_384;
export const MAX_OWN_CONTEXT = 32_768;
/** Байт кэша на токен, когда заголовок их не называет: как у обычной 8B (32 слоя × 8 голов × 128 × 2 × f16). */
export const UNKNOWN_KV_BYTES = 131_072;

/**
 * Своя модель: на чём пойдёт и какое окно. Окно — из заголовка (не больше 32 768), уменьшается
 * вдвое до 16 384, пока файл + кэш окна + 1 ГБ не влезут в память бэкенда (hardware.mjs
 * memoryBudget, как у каталога). Видеокарта — первой, иначе процессор.
 * → {backend, contextSize, fits, memoryBytes, budgetBytes, kvBytesPerToken, kvEstimated, tooSmall}
 */
export function ownModelPlan(hw, rec, { size, info }) {
  const choice = pickBackend(hw);
  const kv = Number.isFinite(info?.kvBytesPerToken) && info.kvBytesPerToken > 0 ? info.kvBytesPerToken : UNKNOWN_KV_BYTES;
  const declared = Number.isInteger(info?.contextLength) && info.contextLength > 0 ? info.contextLength : MAX_OWN_CONTEXT;
  const base = { kvBytesPerToken: kv, kvEstimated: kv === UNKNOWN_KV_BYTES && !(info?.kvBytesPerToken > 0), tooSmall: declared < MIN_AGENT_CONTEXT };
  const need = (ctx) => Number(size) + kv * ctx + OVERHEAD_BYTES;
  const backends = rec?.backends ?? [];
  let fallback = null;
  for (const backend of backends) {
    const budget = memoryBudget(hw, { ...choice, backend }).bytes;
    for (let ctx = Math.min(declared, MAX_OWN_CONTEXT); ctx >= MIN_AGENT_CONTEXT; ctx = Math.floor(ctx / 2)) {
      if (need(ctx) <= budget) return { ...base, backend, contextSize: ctx, fits: true, memoryBytes: need(ctx), budgetBytes: budget };
    }
    fallback ??= { ...base, backend, contextSize: MIN_AGENT_CONTEXT, fits: false, memoryBytes: need(MIN_AGENT_CONTEXT), budgetBytes: budget };
  }
  return fallback ?? { ...base, backend: null, contextSize: MIN_AGENT_CONTEXT, fits: false, memoryBytes: need(MIN_AGENT_CONTEXT), budgetBytes: 0 };
}

/**
 * Использовать уже скачанную модель (найдена findExternalModels, model-import.mjs). Совпала с
 * каталогом по sha256 (у Ollama — из имени блоба; у LM Studio sha считается здесь, только если
 * размер как у модели каталога) — настройки каталога: шаблон, окно. Иначе своя: шаблон из самого
 * файла, окно и бэкенд — ownModelPlan. Движок ставится, если его нет (как installLocalModel), файл
 * модели не копируется. enable — включить сервер моделей (страница зовёт с ним). Тот же файл
 * («Включить» снова) с теми же размером и временем — записанный sha, без пересчёта.
 * hash(path, {signal, onProgress(done, total)}) — с ходом и отменой.
 */
export async function useExternalModel({
  env = process.env, catalog = readCatalog(), found, enable = false,
  hardware = null, detect = detectHardware, platform = process.platform, fetchImpl = fetch, onProgress = () => {}, signal = null,
  freeBytes = defaultFreeBytes, probe = defaultProbe, awake = keepAwake, server = defaultServer, hash = hashWithProgress,
  retries = DOWNLOAD_RETRIES, retryDelayMs = 2_000,
} = {}) {
  const label = { name: String(found?.name ?? ""), source: SOURCE_NAMES[found?.source] ?? "?" };
  if (!found?.path || !isAbsolute(found.path) || !SOURCE_NAMES[found.source]) throw new InstallError("external_missing", label);
  let st;
  try { st = statSync(found.path); } catch { throw new InstallError("external_missing", label); }
  if (!st.isFile()) throw new InstallError("external_missing", label);
  const info = readGgufInfo(found.path);
  if (!info) throw new InstallError("external_not_gguf", label);
  const progress = (p) => { try { onProgress(p); } catch { /* показ хода не мешает */ } };

  const hw = hardware ?? await detect();
  const rec = recommend(hw, catalog);
  if (!rec.available) throw new InstallError(rec.reason, { target: rec.target });

  // Модель каталога? Ollama — sha из имени блоба (бесплатно, Ollama сверил его при скачивании);
  // тот же файл, что уже в настройке, с теми же размером и временем — записанный sha; LM Studio —
  // считаем, только если размер как у модели каталога, иначе это своя модель и считать нечего
  // (подмену своей модели сверка перед запуском узнаёт по размеру и времени).
  const path = resolve(found.path);
  const before = readJsonOrDefault(configFile(env), null);
  const kept = before?.modelPath === path && before.modelSize === st.size && before.modelMtimeMs === st.mtimeMs
    && /^[0-9a-f]{64}$/.test(String(before.modelSha256 ?? "")) ? before.modelSha256 : null;
  let sha = /^[0-9a-f]{64}$/.test(String(found.sha256 ?? "")) ? found.sha256 : kept;
  if (!sha && catalog.models.some((m) => m.size === st.size)) {
    progress({ step: "check", file: label.name, done: 0, total: st.size });
    try {
      sha = await hash(path, { signal, onProgress: (done, total) => progress({ step: "check", file: label.name, done, total: total || st.size }) });
    } catch (error) {
      if (signal?.aborted || error?.code === "ABORTED") throw new InstallError("cancelled");
      throw new InstallError("external_missing", label);
    }
    if (signal?.aborted) throw new InstallError("cancelled");
  }
  const model = sha ? catalog.models.find((m) => m.sha256 === sha) ?? null : null;

  let plan;
  if (model) {
    const offer = rec.models.find((m) => m.id === model.id);
    plan = { backend: offer.backend, contextSize: model.contextSize, fits: offer.fits, memoryBytes: offer.memoryBytes, budgetBytes: offer.budgetBytes };
  } else {
    plan = ownModelPlan(hw, rec, { size: st.size, info });
    if (plan.tooSmall) throw new InstallError("external_small_context", { ...label, tokens: info.contextLength });
  }
  if (!plan.fits || !plan.backend) throw new InstallError("external_no_fit", { ...label, need: gb(plan.memoryBytes), have: gb(plan.budgetBytes) });
  const backends = plan.backend === "cpu" ? ["cpu"] : [plan.backend, ...rec.backends.filter((b) => b === "cpu")];

  const root = enginesRoot(env);
  const engineReady = existsSync(join(root, engineDirName(catalog.engine.build, backends[0]), ENGINE_MARKER));
  checkSpace([{ dir: root, bytes: engineReady ? 0 : archiveBytes(catalog.engine.targets[rec.target][backends[0]] ?? []) * 2 }], freeBytes);
  cleanPartialEngines({ env });

  const stopAwake = awake();
  try {
    if (signal?.aborted) throw new InstallError("cancelled");
    const { engine, fallbackFrom } = await installEngineChain({ backends, env, catalog, target: rec.target, platform, fetchImpl, signal, progress, probe, retries, retryDelayMs });
    const engineName = engineDirName(catalog.engine.build, engine.backend);

    progress({ step: "config", done: 0, total: 1 });
    const fields = {
      model: safeModelFile(found.path), modelId: model?.id ?? ownModelId(found), template: model?.template ?? BUILTIN_TEMPLATE, contextSize: plan.contextSize,
      modelPath: path, modelSource: found.source, modelName: label.name.slice(0, 300), modelSize: st.size, modelMtimeMs: st.mtimeMs,
    };
    // Sha известен (Ollama, посчитан выше) — записать сверку сразу: первый запуск не считает гигабайты заново.
    if (sha) {
      try { await checkModel({ ...fields, modelSha256: sha }, env, { hash: async () => sha }); } catch { /* сверит при запуске */ }
    }
    const current = readConfigForWrite(env) ?? {};
    // Без enable включённую настройку не трогаем: работающая модель молча не подменяется.
    if (!enable && current.enabled === true) return { external: true, source: found.source, name: label.name, catalogId: model?.id ?? null, configWritten: false };
    const next = { ...current, enabled: enable === true, engine: engineName, ...fields };
    if (sha) next.modelSha256 = sha; else delete next.modelSha256;
    // Ускорение CUDA поверх того же движка остаётся (как при переустановке).
    const accel = accelerationOf(current, root);
    if (accel?.base === engineName && accel.marker) { next.engine = accel.dir; next.fallbackEngine = engineName; } else delete next.fallbackEngine;
    if (current.engine !== next.engine) delete next.device;
    mkdirSync(dirname(configFile(env)), { recursive: true });
    writeFileAtomic(configFile(env), `${JSON.stringify(next, null, 2)}\n`);

    let serverResult = null;
    if (enable) {
      try { serverResult = server.alive(env) ? (await server.reload(env), "reloaded") : server.ensure(env); } catch (error) { serverResult = `failed: ${error?.kind ?? error?.code ?? "error"}`; }
    }
    return {
      external: true, source: found.source, name: label.name, catalogId: model?.id ?? null, verified: Boolean(model),
      backend: engine.backend, engine: engineName, fallbackFrom, contextSize: plan.contextSize, kvEstimated: plan.kvEstimated ?? false,
      enabled: enable === true, server: serverResult,
    };
  } catch (error) {
    if (signal?.aborted || error?.code === "ABORTED") throw new InstallError("cancelled");
    throw error;
  } finally { stopAwake(); }
}

/**
 * Забыть внешнюю модель: сервер на ней выключается, из настройки уходят путь и всё о ней. Сам
 * файл — Ollama или LM Studio — не трогается никогда. Стоит модель каталога — настройка снова
 * на ней (выключенной): «Включить» её поднимет.
 */
export async function forgetExternalModel({ env, catalog, server }) {
  const config = readJsonOrDefault(configFile(env), null);
  if (!config?.modelPath) return;
  if (config.enabled === true) await disableModelServer({ env, server });
  const fresh = readConfigForWrite(env) ?? config;
  const next = { ...fresh, enabled: false };
  for (const field of [...EXTERNAL_FIELDS, "model", "modelId", "modelSha256", "template", "contextSize"]) delete next[field];
  writeFileAtomic(configFile(env), `${JSON.stringify(next, null, 2)}\n`);
  if (readJsonOrDefault(modelCheckFile(env), null)?.path === resolve(config.modelPath)) rmSync(modelCheckFile(env), { force: true });
  const installed = localModelsStatus({ env, catalog }).models.find((m) => m.state === "installed");
  const model = installed ? catalog.models.find((m) => m.id === installed.id) : null;
  const engine = typeof next.fallbackEngine === "string" && next.fallbackEngine ? next.fallbackEngine : next.engine;
  if (model && typeof engine === "string" && engine) writeServerConfig(env, { engine, model, enable: false, acceleration: next.fallbackEngine ? next.engine : null });
}

