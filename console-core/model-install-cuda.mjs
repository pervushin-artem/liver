// Ускорение CUDA поверх установленной модели (model-install.mjs, шапка — порядок и откат на
// Vulkan): папки сборок CUDA любой версии, вид ускорения для панели, установка и снятие.

import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { download } from "./download.mjs";
import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { detectHardware } from "./hardware.mjs";
import { configFile, enginesRoot, readConfigForWrite, readEngineMarker, readModelServer } from "./model-server/index.mjs";
import {
  checkSpace, cleanPartialEngines, defaultFreeBytes, defaultServer, diskNeed, DOWNLOAD_RETRIES, engineDirName,
  InstallError, keepAwake, noAccelerationError, readCatalog, recommend,
} from "./model-install-base.mjs";
import { defaultProbe, installEngine } from "./model-install-engine.mjs";

// --- ускорение CUDA ---------------------------------------------------------------------------

export const cudaDirName = (catalog) => engineDirName(catalog.engine.build, "cuda");

function markerOr(dir) {
  try { return readEngineMarker(dir); } catch { return null; }
}

function engineBytes(marker) {
  let total = 0;
  for (const name of Object.keys(marker?.files ?? {})) { try { total += lstatSync(join(marker.dir, name)).size; } catch { /* нет */ } }
  return total;
}

/** Папки сборок CUDA любой версии llama.cpp (по отметке или по имени, если отметка битая). */
function cudaDirs(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== "downloads" && (/-cuda$/i.test(e.name) || markerOr(join(root, e.name))?.backend === "cuda"))
      .map((e) => e.name);
  } catch { return []; }
}

/** Ускорение в настройке: engine — папка сборки CUDA (любой сборки llama.cpp). → {dir, base, marker} | null */
export function accelerationOf(config, root) {
  const name = config && typeof config === "object" ? config.engine : null;
  if (typeof name !== "string" || !name || /[\\/]/.test(name) || name.includes("..")) return null;
  const marker = markerOr(join(root, name));
  if (marker?.backend !== "cuda" && !/-cuda$/i.test(name)) return null;
  return { dir: name, base: typeof config.fallbackEngine === "string" && config.fallbackEngine ? config.fallbackEngine : null, marker };
}

/** Сборка CUDA текущего каталога стоит и той линии CUDA, что нужна (иначе — качать заново). */
export function cudaReady(root, catalog, variant) {
  const marker = markerOr(join(root, cudaDirName(catalog)));
  return Boolean(marker) && marker.build === catalog.engine.build && (marker.variant ?? marker.backend) === variant;
}

/**
 * Стереть папки CUDA прежних сборок llama.cpp (после обновления), кроме keep — той, на которую
 * ссылается настройка. Сборка каталога остаётся и без ссылки («скачано, не в работе»). Занято — до следующего раза.
 */
export function removeStaleCuda(root, catalog, keep = null) {
  for (const name of cudaDirs(root)) {
    if (name === keep || name === cudaDirName(catalog)) continue;
    try { rmSync(join(root, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* exe ещё работает */ }
  }
}

/**
 * Для страницы: ускорение CUDA — null (не предлагается) или {cuda, state: none|idle|active|unavailable,
 * downloadBytes, diskBytes, installedBytes, reason}. Предлагается, только если железо подходит
 * (rec.acceleration) и модель уже стоит на Vulkan, то есть на видеокарте: на процессоре CUDA ничего не
 * даст. Стоит или включено в настройке (любая сборка llama.cpp) — видно всегда, чтобы его можно было
 * убрать. downloadBytes — сколько скачать при «Включить»: стоит не та сборка (прежняя llama.cpp,
 * другая линия CUDA) — новая целиком. unavailable — видеокарта NVIDIA, но CUDA не подходит: reason
 * (accelerationReason) страница называет словами.
 */
export function accelerationView({ env = process.env, catalog = readCatalog(), rec = null } = {}) {
  const root = enginesRoot(env);
  const config = readJsonOrDefault(configFile(env), null);
  const inUse = accelerationOf(config, root);
  const installed = inUse?.marker ?? markerOr(join(root, cudaDirName(catalog))) ?? cudaDirs(root).map((n) => markerOr(join(root, n))).find(Boolean) ?? null;
  const active = Boolean(inUse);
  const base = active ? inUse.base : config?.engine;
  const onGpu = typeof base === "string" && markerOr(join(root, base))?.backend === "vulkan";
  const offer = rec?.acceleration ?? null;
  if (!installed && !active) {
    if (offer && onGpu) {
      const download = Number(offer.downloadBytes ?? 0);
      return { cuda: offer.cuda, state: "none", downloadBytes: download, diskBytes: diskNeed(download * 2), installedBytes: 0, reason: null };
    }
    if (!offer && onGpu && rec?.accelerationReason) return { cuda: null, state: "unavailable", downloadBytes: 0, diskBytes: 0, installedBytes: 0, reason: rec.accelerationReason };
    return null;
  }
  const current = offer ? cudaReady(root, catalog, offer.variant) : true;
  const download = !current && offer ? Number(offer.downloadBytes ?? 0) : 0;
  return {
    cuda: installed ? String(installed.variant ?? "").replace(/^cuda-/, "") || null : offer?.cuda ?? null,
    state: active ? "active" : "idle",
    downloadBytes: download, diskBytes: diskNeed(download * 2),
    installedBytes: cudaDirs(root).reduce((sum, n) => sum + engineBytes(markerOr(join(root, n))), 0),
    reason: null,
  };
}

/**
 * Включить ускорение CUDA: сборка CUDA (два архива — llama.cpp и cudart) рядом с Vulkan, проба
 * должна увидеть устройство CUDA, затем настройка: engine — CUDA, fallbackEngine — прежний Vulkan.
 * Проба не прошла, обрыв, отмена — папка CUDA стирается, настройка не меняется (модель остаётся на
 * Vulkan). Встала — папки CUDA прежних сборок стираются. onProgress — как у installLocalModel, шаг acceleration.
 */
export async function installAcceleration({
  env = process.env, catalog = readCatalog(), hardware = null, detect = detectHardware, platform = process.platform, fetchImpl = fetch,
  onProgress = () => {}, signal = null, freeBytes = defaultFreeBytes, probe = defaultProbe, awake = keepAwake, server = defaultServer,
  retries = DOWNLOAD_RETRIES, retryDelayMs = 2_000,
} = {}) {
  const hw = hardware ?? await detect();
  const rec = recommend(hw, catalog);
  if (!rec.available) throw new InstallError(rec.reason, { target: rec.target });
  if (!rec.acceleration) throw noAccelerationError(rec.accelerationReason);
  const root = enginesRoot(env);
  const cudaDir = cudaDirName(catalog);
  const config = readJsonOrDefault(configFile(env), null);
  const inUse = accelerationOf(config, root);
  const base = inUse ? inUse.base : config?.engine;
  if (typeof base !== "string" || markerOr(join(root, base))?.backend !== "vulkan") throw new InstallError("acceleration_needs_gpu");
  const progress = (p) => { try { onProgress(p); } catch { /* показ хода не мешает установке */ } };
  cleanPartialEngines({ env });
  // Стоит сборка другой линии CUDA или прежней llama.cpp — качается новая: место под неё проверить.
  const ready = cudaReady(root, catalog, rec.acceleration.variant);
  checkSpace([{ dir: root, bytes: ready ? 0 : rec.acceleration.downloadBytes * 2 }], freeBytes);
  const stopAwake = awake();
  try {
    if (signal?.aborted) throw new InstallError("cancelled");
    const engine = await installEngine({
      env, catalog, target: rec.target, backend: "cuda", variant: rec.acceleration.variant, step: "acceleration",
      platform, fetchImpl, signal, progress, probe, retries, retryDelayMs,
    });
    progress({ step: "config", done: 0, total: 1 });
    const fresh = readConfigForWrite(env) ?? config;
    const next = { ...fresh, engine: cudaDir, fallbackEngine: base };
    if (fresh.engine !== cudaDir) delete next.device; // устройство Vulkan для CUDA не годится
    writeFileAtomic(configFile(env), `${JSON.stringify(next, null, 2)}\n`);
    let serverResult = null;
    if (next.enabled === true) {
      try { serverResult = server.alive(env) ? (await server.reload(env), "reloaded") : server.ensure(env); } catch (error) { serverResult = `failed: ${error?.kind ?? error?.code ?? "error"}`; }
    }
    removeStaleCuda(root, catalog, cudaDir);
    return { backend: "cuda", cuda: rec.acceleration.cuda, engine: cudaDir, fallbackEngine: base, reusedEngine: Boolean(engine.reused), server: serverResult };
  } catch (error) {
    if (signal?.aborted || error?.code === "ABORTED") throw new InstallError("cancelled");
    throw error;
  } finally { stopAwake(); }
}

/**
 * Убрать ускорение: настройка снова на Vulkan (fallbackEngine), живой сервер перечитывает её и
 * перезапускает движок — файлы CUDA отпущены (на Windows работающий exe не стереть), — потом папки
 * CUDA всех сборок и недокачанные архивы CUDA стираются.
 */
export async function removeAcceleration({ env, catalog, server }) {
  const root = enginesRoot(env);
  const file = configFile(env);
  const config = readConfigForWrite(env);
  const inUse = accelerationOf(config, root);
  if (config && (inUse || "fallbackEngine" in config)) {
    const next = { ...config };
    if (inUse) {
      next.engine = inUse.base ?? engineDirName(catalog.engine.build, "vulkan");
      delete next.device;
    }
    delete next.fallbackEngine;
    writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
    if (inUse && (server.alive ? server.alive(env) : readModelServer(env).alive)) {
      try { await server.reload(env); } catch { /* не ответил — ниже rm скажет, занято ли */ }
    }
  }
  for (const name of cudaDirs(root)) {
    try { rmSync(join(root, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { throw new InstallError("acceleration_busy"); }
  }
  for (const builds of Object.values(catalog.engine.targets ?? {})) {
    for (const [key, archives] of Object.entries(builds)) {
      if (!key.startsWith("cuda")) continue;
      for (const [name] of archives) for (const f of [name, `${name}.part`]) rmSync(join(root, "downloads", f), { force: true });
    }
  }
}

