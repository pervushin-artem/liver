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
// CUDA у демона — он сам откатывается на fallbackEngine (daemon.mjs). Убрать ускорение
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

import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, statfsSync } from "node:fs";
import { dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { abortError, download, sha256File } from "./download.mjs";
import { stripBom, writeFileAtomic } from "./fsutil.mjs";
import { cudaVariant, detectHardware, findProgram, GiB, memoryBudget, parseListDevices, pickBackend } from "./hardware.mjs";
import { TextError } from "./i18n.mjs";
import {
  BUILTIN_TEMPLATE, checkModel, configFile, controlRequest, ENGINE_MARKER, engineLibraryEnv, enginesRoot, ensureModelServer, EXTERNAL_FIELDS, externalState, fileStamp, modelCheckFile, modelServerStatus,
  modelsRoot, readEngineMarker, readModelServer, stopModelServer, verifyEngine,
} from "./model-server/index.mjs";
import { ownModelId, readGgufInfo, safeModelFile, SOURCE_NAMES } from "./model-import.mjs";
import { windowsProgram } from "./platform/exec-search.mjs"; // и не искать программы в текущей папке
import { windowsPowerShellEnv } from "./winps.mjs";

export const CATALOG_FILE = join(dirname(fileURLToPath(import.meta.url)), "local-models.json");
export const DISK_RESERVE_BYTES = 10 * GiB; // место = файл + 10 % + 10 ГБ (PLAN 1.4)
export const OVERHEAD_BYTES = 1 * GiB;      // память = файл + KV + 1 ГБ (разведка 01)
export const DOWNLOAD_RETRIES = 8;

export class InstallError extends TextError {
  /** key — свой текст при том же коде (no_acceleration с причиной от железа). */
  constructor(code, params = {}, key = `models.install.error.${code}`) { super(key, params); this.code = code; }
}

/** Почему CUDA не подходит этой машине — причина от hardware.mjs (accelerationReason) словами. */
export const ACCELERATION_REASONS = Object.freeze(["driver_unknown", "driver_too_old", "gpu_too_old", "glibc_too_old"]);
export const noAccelerationError = (reason) => new InstallError("no_acceleration", {},
  ACCELERATION_REASONS.includes(reason) ? `models.install.error.no_acceleration_${reason}` : "models.install.error.no_acceleration");

export function readCatalog(file = CATALOG_FILE) {
  return JSON.parse(stripBom(readFileSync(file, "utf8")));
}

const gb = (bytes) => Math.round((bytes / 1e9) * 10) / 10;

// --- подбор по железу ---------------------------------------------------------------------

/** Цель сборки по найденному железу: настоящая архитектура (Rosetta, x64-Node на ARM). */
export const targetOf = (hw) => `${hw?.platform}-${hw?.cpu?.arch ?? hw?.cpu?.nodeArch}`;

/** Сколько памяти нужно модели: файл + KV на всё окно + 1 ГБ на прочее. */
export function memoryNeed(model) {
  return Number(model.size) + Number(model.kvBytesPerToken ?? 0) * Number(model.contextSize ?? 0) + OVERHEAD_BYTES;
}

/** Сколько места нужно под bytes: сами байты + 10 % + 10 ГБ свободными после. */
export const diskNeed = (bytes) => (bytes > 0 ? Math.ceil(bytes + bytes / 10) + DISK_RESERVE_BYTES : 0);

/**
 * Что советовать этой машине. По умолчанию — модель с role "default" (9B, PLAN 5.9) на
 * бэкенде pickBackend, не влезла в видеопамять — на процессоре, если хватает памяти. Модель с
 * role "use_anyway" (4B: выполнила внедрённую команду в 5 из 5 прогонов спайка) не советуется
 * никогда — только «всё равно маленькую» с предупреждением, и ставится лишь с anyway: true.
 *
 * {available, reason, target, backends, device, recommended: {model, backend} | null,
 *  models: [{id, role, backend, fits, memoryBytes, budgetBytes}], advice,
 *  acceleration: {backend: "cuda", cuda, variant, downloadBytes} | null — сборка CUDA есть в каталоге,
 *  accelerationReason — почему CUDA не подходит видеокарте NVIDIA (pickBackend) или null}
 */
export function recommend(hw, catalog = readCatalog()) {
  const choice = pickBackend(hw);
  const target = targetOf(hw);
  const base = { available: false, reason: null, target, backends: [], device: choice.device ?? null, recommended: null, models: [], advice: choice.advice ?? [], acceleration: null, accelerationReason: choice.accelerationReason ?? null };
  if (!choice.available) return { ...base, reason: choice.reason };
  const builds = catalog.engine?.targets?.[target] ?? {};
  const backends = [...new Set([choice.backend, "cpu"])].filter((b) => builds[b]?.length);
  if (!backends.length) return { ...base, reason: "no_build" };
  const budgets = Object.fromEntries(backends.map((b) => [b, memoryBudget(hw, { ...choice, backend: b }).bytes]));
  const models = catalog.models.map((model) => {
    const need = memoryNeed(model);
    const backend = backends.find((b) => budgets[b] >= need) ?? backends[0];
    return { id: model.id, role: model.role, backend, fits: budgets[backend] >= need, memoryBytes: need, budgetBytes: budgets[backend] };
  });
  const best = models.find((m) => m.role === "default" && m.fits);
  const variant = choice.acceleration ? cudaVariant(choice.acceleration.cuda) : null;
  const acceleration = variant && builds[variant]?.length
    ? { backend: "cuda", cuda: choice.acceleration.cuda, variant, downloadBytes: archiveBytes(builds[variant]) } : null;
  return { ...base, available: true, backends, models, recommended: best ? { model: best.id, backend: best.backend } : null, acceleration };
}

// --- что стоит ----------------------------------------------------------------------------

export const engineDirName = (build, backend) => `${build}-${backend}`;

function isInside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  return Boolean(rel) && !rel.startsWith("..") && !rel.split(sep).includes("..") && !isAbsolute(rel);
}

function readJson(path, fallback = null) {
  try { return JSON.parse(stripBom(readFileSync(path, "utf8"))); } catch { return fallback; }
}

/** Установленные движки (папки с целой отметкой) и состояние каждой модели каталога. Не бросает. */
export function localModelsStatus({ env = process.env, catalog = readCatalog() } = {}) {
  const root = enginesRoot(env);
  const engines = [];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "downloads") continue;
      try {
        const m = readEngineMarker(join(root, entry.name));
        engines.push({ dir: entry.name, build: m.build ?? null, backend: m.backend, target: m.target ?? null, installedAt: m.installedAt ?? null, current: m.build === catalog.engine.build });
      } catch { engines.push({ dir: entry.name, broken: true }); }
    }
  } catch { /* папки ещё нет */ }
  const config = readJson(configFile(env), null);
  const dir = modelsRoot(env, config?.modelsDir && isAbsolute(config.modelsDir) ? config : null);
  const models = catalog.models.map((model) => {
    const path = join(dir, model.file);
    let state = "none";
    let bytes = 0;
    try { bytes = statSync(path).size; state = bytes === model.size ? "installed" : "wrong_size"; } catch {
      try { bytes = statSync(`${path}.part`).size; state = "partial"; } catch { /* нет */ }
    }
    return { id: model.id, file: model.file, state, bytes, size: model.size, active: config?.enabled === true && !config.modelPath && config.model === model.file };
  });
  return {
    engines, models,
    config: config ? { enabled: config.enabled === true, engine: config.engine ?? null, fallbackEngine: config.fallbackEngine ?? null, model: config.model ?? null, external: externalView(config, catalog) } : null,
  };
}

/**
 * Внешняя модель в настройке (Ollama, LM Studio) для страницы — без пути: откуда, имя, размер,
 * модель каталога (по sha) и что с файлом сейчас (present / missing / changed). Нет — null.
 */
function externalView(config, catalog) {
  if (typeof config?.modelPath !== "string" || !isAbsolute(config.modelPath)) return null;
  const same = config.modelSha256 ? catalog.models.find((m) => m.sha256 === config.modelSha256) ?? null : null;
  const now = externalState({ modelPath: config.modelPath, modelSize: config.modelSize ?? null, modelMtimeMs: config.modelMtimeMs ?? null, modelSha256: config.modelSha256 ?? null });
  return {
    source: config.modelSource ?? null, name: config.modelName ?? null, size: Number.isFinite(config.modelSize) ? config.modelSize : null,
    catalogId: same?.id ?? null, state: now.state,
  };
}

/** Стереть папки движков без отметки (обрыв посередине прошлой установки). .part — оставить. */
export function cleanPartialEngines({ env = process.env } = {}) {
  const root = enginesRoot(env);
  const removed = [];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "downloads") continue;
      const dir = join(root, entry.name);
      if (!existsSync(join(dir, ENGINE_MARKER))) { rmSync(dir, { recursive: true, force: true }); removed.push(dir); }
    }
  } catch { /* папки нет */ }
  return removed;
}

// --- не спать во время загрузки -------------------------------------------------------------
//
// Лучшее, что можно без прав администратора и нативных модулей; не вышло — качаем и так.
// Windows: SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) из скрытого Windows
// PowerShell, который сам выходит, когда пропал процесс панели. macOS: caffeinate -i -w <pid>.
// Linux: systemd-inhibit, если есть, держит tail --pid <pid> (тоже уходит вместе с панелью).

export function keepAwakeCommand({ platform = process.platform, pid = process.pid, env = process.env, find = findProgram } = {}) {
  if (platform === "win32") {
    const script = [
      "$k = Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);' -Name Awake -Namespace Liver -PassThru",
      "[void]$k::SetThreadExecutionState([uint32]2147483649)",
      `while (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 15 }`,
    ].join("; ");
    return { file: windowsProgram("powershell.exe", { platform, env }), args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], env: windowsPowerShellEnv(env) };
  }
  if (platform === "darwin") return { file: "/usr/bin/caffeinate", args: ["-i", "-w", String(pid)] };
  if (platform === "linux") {
    const inhibit = find("systemd-inhibit", { platform, env, extra: ["/usr/bin", "/bin"] });
    const tail = find("tail", { platform, env, extra: ["/usr/bin", "/bin"] });
    if (!inhibit || !tail) return null;
    return { file: inhibit, args: ["--what=sleep:idle", "--who=Liver", "--why=Downloading a local model", "--mode=block", tail, `--pid=${pid}`, "-f", "/dev/null"] };
  }
  return null;
}

/** Не давать системе спать, пока не позовут stop(). Не бросает. */
export function keepAwake(options = {}) {
  let child = null;
  try {
    const cmd = keepAwakeCommand(options);
    if (cmd && (isAbsolute(cmd.file) ? existsSync(cmd.file) : true)) {
      child = spawn(cmd.file, cmd.args, { stdio: "ignore", windowsHide: true, ...(cmd.env ? { env: cmd.env } : {}) });
      child.on("error", () => {});
      child.unref();
    }
  } catch { child = null; }
  return () => { try { child?.kill(); } catch { /* уже вышел */ } };
}

// --- движок ---------------------------------------------------------------------------------

const exeName = (target) => (target.startsWith("win32") ? "llama-server.exe" : "llama-server");

const run = (program, args, options = {}) => new Promise((ok, fail) => {
  execFile(program, args, { windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
    if (error) { error.stderr = String(stderr ?? ""); fail(error); } else ok(`${stdout}\n${stderr}`);
  });
});

/**
 * Распаковать архив в папку движка. options (четвёртый элемент записи каталога): into — подпапка,
 * strip — сколько верхних папок архива срезать. Так cudart Linux (своя верхняя папка) ложится
 * рядом с llama-server: библиотеки движок ищет в своей папке.
 */
async function extract(archive, into, platform, { into: sub = null, strip = 0 } = {}) {
  if (sub != null && (typeof sub !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(sub) || sub.includes(".."))) throw new InstallError("broken_archive");
  const dest = sub ? join(into, sub) : into;
  mkdirSync(dest, { recursive: true });
  // bsdtar Windows (System32) распаковывает и zip; на Linux и macOS сборки — tar.gz.
  const tar = platform === "win32" ? windowsProgram("tar.exe", { platform }) : "tar";
  const n = Number.isInteger(strip) && strip > 0 && strip < 4 ? strip : 0;
  await run(tar, ["-xf", archive, "-C", dest, ...(n ? [`--strip-components=${n}`] : [])]);
}

function findFile(root, name) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, entry.name);
    if (entry.isDirectory()) { const found = findFile(p, name); if (found) return found; } else if (entry.name === name) return p;
  }
  return null;
}

/** Все файлы движка (и ссылки внутри папки) → sha256; ссылка наружу — отказ. */
async function engineFiles(dir) {
  const files = {};
  const real = realpathSync(dir);
  const go = async (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      const rel = relative(dir, p).split(sep).join(posix.sep);
      if (rel === ENGINE_MARKER) continue;
      const st = lstatSync(p);
      if (st.isDirectory()) { await go(p); continue; }
      if (st.isSymbolicLink()) {
        let target;
        try { target = realpathSync(p); } catch { throw new InstallError("broken_archive"); }
        if (!isInside(real, target)) throw new InstallError("broken_archive");
      } else if (!st.isFile()) continue;
      files[rel] = await sha256File(p);
    }
  };
  await go(dir);
  return files;
}

/** Проба по умолчанию: программа запускается в своей папке, называет сборку и устройства. */
export async function defaultProbe({ server, dir, env = process.env, backend = null, platform = process.platform }) {
  const clean = engineLibraryEnv(Object.fromEntries(Object.entries(env).filter(([name]) => !/^LLAMA_/i.test(name) && !/^LIVER_LOCAL_KEY$/i.test(name))), { platform, backend, serverPath: server });
  const version = await run(server, ["--version"], { cwd: dir, env: clean, timeout: 60_000 });
  let devices = "";
  try { devices = await run(server, ["--list-devices"], { cwd: dir, env: clean, timeout: 60_000 }); } catch (error) { devices = String(error?.stderr ?? ""); }
  return { version, devices };
}

/** Годится ли бэкенд по пробе: Vulkan и CUDA — только если движок видит хоть одно своё устройство. */
export function probeAccepts(backend, devicesText) {
  const prefix = { vulkan: "Vulkan", cuda: "CUDA" }[backend];
  return !prefix || parseListDevices(devicesText).some((d) => d.id.startsWith(prefix));
}

const versionLine = (text) => String(text ?? "").split(/\r?\n/).map((l) => l.trim()).find((l) => /^version:/i.test(l)) ?? null;
const lastLine = (text) => String(text ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 200) ?? "";

function wrapDownload(error) {
  if (error?.code === "ABORTED") return new InstallError("cancelled");
  if (error instanceof InstallError) return error;
  if (/sha256 mismatch|size mismatch/.test(String(error?.message))) return new InstallError("bad_file", { file: String(error.message).split(" ").pop() });
  return new InstallError("download_failed", { error: lastLine(error?.cause?.message ?? error?.message) });
}

async function firstOk(urls, fn) {
  let last;
  for (const url of urls) {
    try { return await fn(url); } catch (error) { if (error?.code === "ABORTED") throw error; last = error; }
  }
  throw last ?? new Error("no url");
}

/**
 * Поставить движок под бэкенд: скачать архивы, распаковать на место, пробу, отметку последней.
 * Стоит целый (отметка и sha всех файлов сходятся) — ничего не качает. variant — ключ каталога,
 * если он не равен бэкенду (cuda-13, cuda-12: папка одна — b13368-cuda, в отметке variant).
 */
async function installEngine({ env, catalog, target, backend, variant = backend, step = "engine", platform, fetchImpl, signal, progress, probe, retries, retryDelayMs }) {
  const build = catalog.engine.build;
  const dir = join(enginesRoot(env), engineDirName(build, backend));
  if (existsSync(join(dir, ENGINE_MARKER))) {
    try {
      const have = await verifyEngine(dir);
      if ((have.variant ?? have.backend) === variant) return { ...have, reused: true };
    } catch { /* битый — ставим заново */ }
  }
  const archives = catalog.engine.targets?.[target]?.[variant];
  if (!archives?.length) throw new InstallError("no_build", { target });
  rmSync(dir, { recursive: true, force: true });
  const downloads = join(enginesRoot(env), "downloads");
  try {
    return await placeEngine({ dir, downloads, archives, catalog, build, target, backend, variant, step, platform, fetchImpl, signal, progress, probe, retries, retryDelayMs, env });
  } catch (error) {
    // Обрыв, отмена, проба не прошла — недораспакованная папка (до гигабайта у CUDA) не остаётся.
    // Докачка — с .part в downloads/; целые архивы без папки ни к чему: их скачают в .part заново.
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* занято — сотрёт cleanPartialEngines */ }
    for (const [file] of archives) rmSync(join(downloads, file), { force: true });
    throw error;
  }
}

/**
 * Движок по очереди бэкендов: первый, что встал. Откат на следующий (CPU) — только когда сам
 * движок не пошёл здесь (проба), а не при обрыве сети. → {engine, fallbackFrom}
 */
async function installEngineChain({ backends, env, catalog, ...rest }) {
  for (const [i, backend] of backends.entries()) {
    try {
      return { engine: await installEngine({ env, catalog, backend, ...rest }), fallbackFrom: i ? backends[i - 1] : null };
    } catch (error) {
      const last = i === backends.length - 1;
      if (last || !(error instanceof InstallError) || !["probe_failed", "no_device"].includes(error.code)) throw error;
      rmSync(join(enginesRoot(env), engineDirName(catalog.engine.build, backend)), { recursive: true, force: true });
    }
  }
  throw new InstallError("no_build", { target: rest.target });
}

async function placeEngine({ dir, downloads, archives, catalog, build, target, backend, variant, step, platform, fetchImpl, signal, progress, probe, retries, retryDelayMs, env }) {
  const total = archives.reduce((sum, a) => sum + Number(a[2] ?? 0), 0);
  let before = 0;
  for (const [file, sha, size, options] of archives) {
    const archive = join(downloads, file);
    try {
      await firstOk(catalog.engine.base.map((b) => b + file), (url) => download(url, archive, sha, {
        fetchImpl, signal, size, retries, retryDelayMs,
        onProgress: (done, _t, rate) => progress({ step, backend, file, done: before + done, total, ...rate }),
      }));
    } catch (error) { throw wrapDownload(error); }
    await extract(archive, dir, platform, options ?? {});
    rmSync(archive, { force: true });
    before += Number(size ?? 0);
  }
  const server = findFile(dir, exeName(target));
  if (!server) throw new InstallError("broken_archive");
  if (platform === "darwin") { try { await run("xattr", ["-dr", "com.apple.quarantine", dir]); } catch { /* метки нет — и не надо */ } }
  if (platform !== "win32") { try { await run("chmod", ["+x", server]); } catch { /* права уже есть */ } }
  progress({ step: "check", backend, done: 0, total: 1 });
  let probed;
  try { probed = await probe({ server, dir, backend, platform, env }); } catch (error) {
    // Файла нет после распаковки и пробы — его забрал антивирус: так и сказать.
    if (!existsSync(server)) throw new InstallError("engine_blocked", { file: relative(dir, server) });
    throw new InstallError("probe_failed", { error: lastLine(error?.stderr || error?.message) });
  }
  // Сборка та, что в каталоге: «version: 1.2.0-dev (build 13368, commit …)».
  const built = /\bbuild (\d+)/.exec(String(probed?.version ?? ""))?.[1];
  if (built && `b${built}` !== build) throw new InstallError("probe_failed", { error: versionLine(probed.version) });
  if (!probeAccepts(backend, probed?.devices)) throw new InstallError("no_device", { backend });
  if (signal?.aborted) throw new InstallError("cancelled");
  const files = await engineFiles(dir);
  // Отметки размера и времени: перезапуск сверяет по ним, полный sha — только если файл сменился.
  const stats = Object.fromEntries(Object.keys(files).map((name) => [name, fileStamp(join(dir, name))]));
  const marker = {
    version: 1, build, backend, ...(variant !== backend ? { variant } : {}), target, installedAt: new Date().toISOString(),
    server: relative(dir, server).split(sep).join(posix.sep), files, stats,
    probe: { version: versionLine(probed?.version), devices: parseListDevices(probed?.devices).map(({ id, name, memoryMiB }) => ({ id, name, memoryMiB })) },
  };
  writeFileAtomic(join(dir, ENGINE_MARKER), `${JSON.stringify(marker, null, 2)}\n`);
  return readEngineMarker(dir);
}

// --- место на диске -------------------------------------------------------------------------

function defaultFreeBytes(dir) {
  try { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

function nearestExisting(dir) {
  let d = resolve(dir);
  while (!existsSync(d) && dirname(d) !== d) d = dirname(d);
  return d;
}

const archiveBytes = (archives) => archives.reduce((sum, a) => sum + Number(a[2] ?? 0), 0);

/** Сколько байт модели ещё скачать: 0 — файл целый по размеру, иначе остаток сверх .part. */
function modelRemaining(path, size) {
  try { if (statSync(path).size === size) return 0; } catch { /* нет файла */ }
  try { return Math.max(0, size - statSync(`${path}.part`).size); } catch { return size; }
}

/**
 * Для страницы: сколько скачать под каждую модель каталога (недостающий движок её бэкенда и
 * остаток модели) и сколько места нужно с запасом (как проверяет установка), и сколько
 * свободно там, куда ляжет модель. rec — ответ recommend() для этой машины.
 */
export function installNeeds({ env = process.env, catalog = readCatalog(), rec = null, freeBytes = defaultFreeBytes } = {}) {
  const root = enginesRoot(env);
  const config = readJson(configFile(env), null);
  const modelsDir = modelsRoot(env, config?.modelsDir && isAbsolute(config.modelsDir) ? config : null);
  let free = null;
  try { free = freeBytes(nearestExisting(modelsDir)); } catch { free = null; }
  const models = catalog.models.map((model) => {
    const offer = rec?.models?.find((m) => m.id === model.id);
    const backend = rec?.recommended?.model === model.id ? rec.recommended.backend : offer?.backend ?? null;
    const archives = backend ? catalog.engine.targets?.[rec.target]?.[backend] ?? [] : [];
    const engineReady = backend ? existsSync(join(root, engineDirName(catalog.engine.build, backend), ENGINE_MARKER)) : false;
    const engineBytes = engineReady ? 0 : archiveBytes(archives);
    const modelBytes = modelRemaining(join(modelsDir, model.file), model.size);
    return { id: model.id, backend, downloadBytes: engineBytes + modelBytes, diskBytes: diskNeed(engineBytes * 2 + modelBytes) };
  });
  return { freeBytes: Number.isFinite(free) ? free : null, models };
}

/**
 * Выключить сервер моделей: настройка — enabled: false (выбор модели остаётся), сам сервер
 * останавливается. Включают его снова установкой с enable: true (файлы уже на месте — ничего
 * не качается). Возвращает true, если настройка была включена.
 */
export async function disableModelServer({ env = process.env, server = defaultServer } = {}) {
  const file = configFile(env);
  const config = readJson(file, null);
  const was = config?.enabled === true;
  if (was) writeFileAtomic(file, `${JSON.stringify({ ...config, enabled: false }, null, 2)}\n`);
  // DeepSeek живёт в том же демоне: при нём демон только выгружает движок (reload), а не уходит.
  if (config?.deepseek?.enabled === true && (server.alive ? server.alive(env) : readModelServer(env).alive)) {
    try { await server.reload(env); } catch { /* ответит при следующей проверке */ }
    return was;
  }
  try { await server.stop(env); } catch { /* не работал */ }
  return was;
}

/** Хватит ли места: по каждому диску — всё, что на него ляжет, + 10 % + 10 ГБ. */
function checkSpace(needs, freeBytes) {
  const volumes = new Map();
  for (const { dir, bytes } of needs) {
    if (!bytes) continue;
    const at = nearestExisting(dir);
    // Один диск — один счёт: на Windows по букве, иначе по общей родительской папке.
    const key = process.platform === "win32" ? parse(at).root.toLowerCase() : at;
    const prev = volumes.get(key) ?? { at, bytes: 0 };
    volumes.set(key, { at: prev.at, bytes: prev.bytes + bytes });
  }
  for (const { at, bytes } of volumes.values()) {
    const need = diskNeed(bytes);
    const free = freeBytes(at);
    if (free !== null && free < need) throw new InstallError("no_space", { need: gb(need), free: gb(free) });
  }
}

// --- настройка сервера моделей --------------------------------------------------------------

/**
 * Записать выбор в model-server/config.json. enable: true — включить (и потом reload/ensure);
 * без него включённую настройку не трогаем (возвращает false), выключенную — обновляем.
 * Свои поля владельца (modelsDir, threads, parallel…) сохраняются; device — только у того же движка.
 */
export function writeServerConfig(env, { engine, model, enable, acceleration = null }) {
  const file = configFile(env);
  const raw = readJson(file, null);
  const current = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  if (!enable && current.enabled === true) return false;
  const next = {
    ...current, enabled: enable === true, engine, model: model.file, modelId: model.id, modelSha256: model.sha256, template: model.template,
    contextSize: Number.isInteger(current.contextSize) && !current.modelPath ? current.contextSize : model.contextSize,
  };
  // Модель каталога в своей папке — внешняя (Ollama, LM Studio) забывается: окно — снова каталога.
  for (const field of EXTERNAL_FIELDS) delete next[field];
  // Ускорение CUDA (папка сборки CUDA) поверх этого движка: повторная установка и «Включить» его не снимают.
  if (typeof acceleration === "string" && acceleration) { next.engine = acceleration; next.fallbackEngine = engine; }
  else delete next.fallbackEngine;
  if (current.engine !== next.engine) delete next.device;
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}

const defaultServer = {
  status: modelServerStatus,
  alive: (env) => readModelServer(env).alive,
  reload: (env) => controlRequest(env, "reload"),
  ensure: (env) => ensureModelServer(env),
  stop: (env) => stopModelServer(env),
};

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
  const config = readJson(configFile(env), null);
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
    if (platform === "darwin") { try { await run("xattr", ["-d", "com.apple.quarantine", modelPath]); } catch { /* метки нет */ } }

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
  const before = readJson(configFile(env), null);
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
    const config = readJson(configFile(env), null);
    const current = config && typeof config === "object" && !Array.isArray(config) ? config : {};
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
async function forgetExternalModel({ env, catalog, server }) {
  const config = readJson(configFile(env), null);
  if (!config?.modelPath) return;
  if (config.enabled === true) await disableModelServer({ env, server });
  const fresh = readJson(configFile(env), null) ?? config;
  const next = { ...fresh, enabled: false };
  for (const field of [...EXTERNAL_FIELDS, "model", "modelId", "modelSha256", "template", "contextSize"]) delete next[field];
  writeFileAtomic(configFile(env), `${JSON.stringify(next, null, 2)}\n`);
  if (readJson(modelCheckFile(env), null)?.path === resolve(config.modelPath)) rmSync(modelCheckFile(env), { force: true });
  const installed = localModelsStatus({ env, catalog }).models.find((m) => m.state === "installed");
  const model = installed ? catalog.models.find((m) => m.id === installed.id) : null;
  const engine = typeof next.fallbackEngine === "string" && next.fallbackEngine ? next.fallbackEngine : next.engine;
  if (model && typeof engine === "string" && engine) writeServerConfig(env, { engine, model, enable: false, acceleration: next.fallbackEngine ? next.engine : null });
}

// --- ускорение CUDA ---------------------------------------------------------------------------

const cudaDirName = (catalog) => engineDirName(catalog.engine.build, "cuda");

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
function accelerationOf(config, root) {
  const name = config && typeof config === "object" ? config.engine : null;
  if (typeof name !== "string" || !name || /[\\/]/.test(name) || name.includes("..")) return null;
  const marker = markerOr(join(root, name));
  if (marker?.backend !== "cuda" && !/-cuda$/i.test(name)) return null;
  return { dir: name, base: typeof config.fallbackEngine === "string" && config.fallbackEngine ? config.fallbackEngine : null, marker };
}

/** Сборка CUDA текущего каталога стоит и той линии CUDA, что нужна (иначе — качать заново). */
function cudaReady(root, catalog, variant) {
  const marker = markerOr(join(root, cudaDirName(catalog)));
  return Boolean(marker) && marker.build === catalog.engine.build && (marker.variant ?? marker.backend) === variant;
}

/**
 * Стереть папки CUDA прежних сборок llama.cpp (после обновления), кроме keep — той, на которую
 * ссылается настройка. Сборка каталога остаётся и без ссылки («скачано, не в работе»). Занято — до следующего раза.
 */
function removeStaleCuda(root, catalog, keep = null) {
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
  const config = readJson(configFile(env), null);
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
  const config = readJson(configFile(env), null);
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
    const fresh = readJson(configFile(env), null) ?? config;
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
async function removeAcceleration({ env, catalog, server }) {
  const root = enginesRoot(env);
  const file = configFile(env);
  const config = readJson(file, null);
  const inUse = accelerationOf(config, root);
  if (config && typeof config === "object" && (inUse || "fallbackEngine" in config)) {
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

// --- удаление -------------------------------------------------------------------------------

/**
 * Убрать движок (все сборки) или модель каталога. То, на чём включён сервер моделей, сначала
 * выключается в настройке, и сервер останавливается: на Windows файлы работающего движка не
 * стираются. Чужие файлы (Ollama, LM Studio) не трогаются никогда. what: "acceleration" — убрать
 * ускорение CUDA (модель снова на Vulkan); what: "external" — забыть уже скачанную модель
 * Ollama или LM Studio (её файл остаётся на месте).
 */
export async function removeLocalModel({ env = process.env, catalog = readCatalog(), what, model: modelId = null, server = defaultServer } = {}) {
  const config = readJson(configFile(env), null);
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
    if (readJson(modelCheckFile(env), null)?.path === path) rmSync(modelCheckFile(env), { force: true });
    return localModelsStatus({ env, catalog });
  }
  throw new InstallError("bad_request");
}

