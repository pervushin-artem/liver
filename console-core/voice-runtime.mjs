// Распознавание голоса, которое панель ставит сама (решение владельца 26.12.2026): whisper.cpp
// закреплённой сборки и модель — в <Liver>/data/runtime/voice (paths.mjs runtimeDir), без Python
// и ffmpeg, на всех шести целях. Что и откуда — console-core/voice-parts.json: у каждой части
// адреса и sha256; не совпало — ничего не ставится.
//
// Установка панели — это установлено всё (владелец, 27.12.2026): установщик везёт архив движка и
// модель в <программа>/runtime/voice-seed (tools/build-package.mjs, prepareSeed), и при первом
// запуске панель ставит их оттуда, без сети. Обновление ставит части новой версии до перехода на
// неё (update.mjs). Запуск панели чинит пропавшее или испорченное (ensureVoice).
//
// Видеокарта (console-core/voice-gpu.mjs): после основной сборки ensureVoice ставит сборку для
// видеокарты этой машины (ensureVoiceGpu) — без неё всё работает на процессоре, поэтому её сбой
// (сеть, проба, нет видеокарты) не держит ни запуск, ни обновление: причина видна в Настройках.
//
// Порядок установки — ради Windows: свежий exe держит антивирус, поэтому папку движка не
// переименовываем, а распаковываем сразу на место; установка считается сделанной, только
// когда последним записан installed.json. Обрыв посередине — при следующей попытке
// недоделанное стирается (*.part и папка без installed.json).

import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { machine } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { diskFree, download, isNetworkFault, sha256File } from "./download.mjs";
import { detectHardware } from "./hardware.mjs";
import { readJsonRequired } from "./fsutil.mjs";
import { runtimeDir } from "./paths.mjs";
import {
  CUDA_CHOICE, GPU_FAILED, GPU_MARKER, LAST_RUN, chooseGpuDevice, clearGpuFailed, cudaWanted, gpuFailure, gpuKey, gpuStatus,
  parseGpuLog, pickVoiceGpu, writeGpuStatus,
} from "./voice-gpu.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { oneInstallerForAllArches } from "./platform/bundled.mjs";
import { hasPosixModes, quarantineClearCommand } from "./platform/files.mjs";
import { libraryPathEnv, systemTar } from "./platform/programs.mjs";

export const PARTS_FILE = join(dirname(fileURLToPath(import.meta.url)), "voice-parts.json");
export const MARKER = "installed.json";
/** Владелец сам убрал распознавание (кнопка «Удалить»): само обратно не ставится. */
export const OFF_MARKER = "removed.json";
/** Части из установщика (tools/build-package.mjs): архив движка и модель — ставятся без сети. */
export const SEED_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "runtime", "voice-seed");
const SPARE_BYTES = 200 * 1024 * 1024; // запас на диске сверх скачиваемого

export function readParts(file = PARTS_FILE) {
  return readJsonRequired(file);
}

/**
 * Цель сборки. На Windows ARM панель может работать на x64-Node (эмуляция) — процессор берём
 * у системы (os.machine), а не у Node: родная сборка быстрее эмулированной.
 */
export function voiceTarget(platform = process.platform, arch = process.arch, mach = safeMachine()) {
  const cpu = /^(arm64|aarch64)$/i.test(mach) ? "arm64" : arch;
  return `${platform}-${cpu === "arm64" ? "arm64" : cpu === "x64" ? "x64" : cpu}`;
}
function safeMachine() { try { return machine(); } catch { return ""; } }

const exe = (target) => (target.startsWith("win32") ? ".exe" : "");

/** Что установлено: {state: none|installed|broken, ...}. Не бросает. */
export function voiceStatus({ env = process.env, dir = runtimeDir("voice", env) } = {}) {
  const marker = join(dir, MARKER);
  if (!existsSync(marker)) return { state: "none", dir, removed: existsSync(join(dir, OFF_MARKER)) };
  let info;
  try { info = JSON.parse(readFileSync(marker, "utf8")); } catch { return { state: "broken", dir, reason: "marker" }; }
  const cli = resolve(dir, String(info.cli ?? ""));
  const model = resolve(dir, String(info.model ?? ""));
  for (const path of [cli, model]) {
    if (!isInside(dir, path) || !existsSync(path)) return { state: "broken", dir, reason: "missing", ...info };
  }
  return { state: "installed", dir, ...info, cliPath: cli, modelPath: model, libDir: dirname(cli) };
}

function isInside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  return rel && !rel.startsWith("..") && !rel.includes(`..${sep}`) && !/^[a-zA-Z]:/.test(rel);
}

export { sha256File };

/**
 * Стереть лишнее: недокачанное чужих файлов (*.part нужных файлов таблицы остаются — докачка
 * продолжится с места обрыва), папки движка и модели, на которые не ссылается installed.json
 * (прежние версии, недоделанная установка). Вызывается при запуске панели и перед установкой —
 * не сразу после неё: расшифровка могла уже взять прежний путь.
 */
export function cleanPartial({ env = process.env, dir = runtimeDir("voice", env), parts = safeParts(), target = voiceTarget() } = {}) {
  if (!existsSync(dir)) return [];
  const removed = [];
  const drop = (p, options = {}) => { try { rmSync(p, { force: true, ...options }); removed.push(p); } catch { /* занято — в следующий раз */ } };
  const keepParts = new Set();
  const engine = parts?.engine?.targets?.[target];
  if (engine) keepParts.add(join(dir, "downloads", `${engine[0]}.part`));
  for (const entry of Object.values(parts?.gpu?.targets?.[target] ?? {})) keepParts.add(join(dir, "downloads", `${entry[0]}.part`));
  if (parts?.model?.file) keepParts.add(join(dir, "models", `${parts.model.file}.part`));
  const walk = (d) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name);
      if (name.isDirectory()) walk(p);
      else if (name.name.endsWith(".part") && !keepParts.has(p)) drop(p);
    }
  };
  walk(dir);
  const status = voiceStatus({ dir });
  const engines = join(dir, "engine");
  const engineOf = (cli) => relative(engines, cli).split(/[\\/]/)[0];
  const inUse = status.state === "installed" ? { engine: engineOf(status.cliPath), model: status.modelPath } : null;
  // Сборка для видеокарты (gpu.json) — тоже в работе.
  const gpu = gpuStatus(dir);
  const gpuEngine = gpu.state === "installed" ? engineOf(gpu.cliPath) : null;
  if (existsSync(engines)) {
    for (const name of readdirSync(engines)) if (name !== inUse?.engine && name !== gpuEngine) drop(join(engines, name), { recursive: true });
  }
  const models = join(dir, "models");
  if (inUse && existsSync(models)) {
    for (const name of readdirSync(models)) {
      const p = join(models, name);
      if (p !== inUse.model && !keepParts.has(p) && name !== parts?.model?.file) drop(p);
    }
  }
  return removed;
}

function safeParts() { try { return readParts(); } catch { return null; } }

// Скачивание с докачкой и sha256 — общее с установщиком локальных моделей (download.mjs).
export { download };

const run = (program, args, options = {}) => new Promise((ok, fail) => {
  execFile(program, args, { windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
    if (error) { error.stderr = String(stderr ?? ""); fail(error); } else ok(String(stdout));
  });
});

async function extract(archive, into, platform) {
  mkdirSync(into, { recursive: true });
  // bsdtar Windows (System32) распаковывает и zip; на Linux zip не бывает — там tar.gz.
  const tar = systemTar({ platform: platform ?? null });
  await run(tar, ["-xf", archive, "-C", into]);
}

/** Окружение запуска whisper-cli: библиотеки рядом с программой. */
export function engineEnv(libDir, env = process.env, platform = process.platform) {
  return { ...env, ...libraryPathEnv(libDir, env, platform) };
}

/**
 * Поставить движок и модель. onProgress({step: engine|model|check, done, total}).
 * Возвращает voiceStatus. Бросает {key} для панели: voice.error.<...>.
 */
export async function installVoice({
  env = process.env, dir = runtimeDir("voice", env), parts = readParts(), target = voiceTarget(), platform = process.platform,
  fetchImpl, onProgress = () => {}, probe = defaultProbe, freeBytes = diskFree, seed = SEED_DIR,
} = {}) {
  const engine = parts.engine?.targets?.[target];
  if (!engine) throw voiceError("unsupported", { target });
  const [file, sha] = engine;
  const model = parts.model;
  mkdirSync(dir, { recursive: true });
  cleanPartial({ dir, parts, target });
  const modelPath = join(dir, "models", model.file);
  const modelReady = existsSync(modelPath) && (await sha256File(modelPath)) === model.sha256;
  const need = Number(engine[2] ?? 0) + (modelReady ? 0 : Number(model.size ?? 0)) + SPARE_BYTES;
  const free = freeBytes(dir);
  if (free !== null && free < need) throw voiceError("no_space", { need: mb(need, Math.ceil), free: mb(free, Math.floor) });

  const engineRoot = join(dir, "engine", `${parts.version}-${target}`);
  if (seed && existsSync(seed)) onProgress({ step: "seed", done: 0, total: 0 });
  const cli = await placeEngine({ dir, base: parts.engine.base, file, sha, root: engineRoot, target, platform, seed, fetchImpl, onProgress, step: "engine" });

  if (!modelReady && !(await fromSeed(seed, model.file, model.sha256, modelPath))) {
    await firstOk(model.urls.map((u) => () => download(u, modelPath, model.sha256, { fetchImpl, retries: 3, size: model.size, onProgress: (d, t) => onProgress({ step: "model", done: d, total: t }) })));
  }
  onProgress({ step: "check", done: 0, total: 1 });
  try { await probe({ cli, model: modelPath, libDir: dirname(cli), platform }); }
  catch (error) {
    rmSync(engineRoot, { recursive: true, force: true });
    throw voiceError("probe_failed", { error: firstLine(error?.stderr || error?.message) });
  }
  const info = {
    version: parts.version, target, installedAt: new Date().toISOString(),
    cli: relative(dir, cli).split(sep).join("/"), model: relative(dir, modelPath).split(sep).join("/"),
    cliSha256: await sha256File(cli), modelSha256: model.sha256, modelName: model.name,
  };
  writeFileSync(join(dir, MARKER), `${JSON.stringify(info, null, 2)}\n`);
  rmSync(join(dir, OFF_MARKER), { force: true });
  // Прежние версии движка и модели уберёт cleanPartial при следующем запуске: сейчас
  // расшифровка, уже прочитавшая прежнюю отметку, может их запускать.
  return voiceStatus({ dir });
}

/**
 * Архив сборки → папка root: из установщика (seed) или из сети по sha256, распаковка на место,
 * права. → путь whisper-cli. Бросает voice.error.download_failed | broken_archive.
 */
async function placeEngine({ dir, base, file, sha, root, target, platform, seed, fetchImpl, onProgress, step }) {
  const archive = join(dir, "downloads", file);
  const urls = Array.isArray(base) ? base : [base];
  if (!(await fromSeed(seed, file, sha, archive))) {
    await firstOk(urls.map((b) => () => download(b + file, archive, sha, { fetchImpl, retries: 3, onProgress: (d, t) => onProgress({ step, done: d, total: t }) })));
  }
  rmSync(root, { recursive: true, force: true });
  await extract(archive, root, platform);
  rmSync(archive, { force: true });
  const cli = findFile(root, `whisper-cli${exe(target)}`);
  if (!cli) { rmSync(root, { recursive: true, force: true }); throw voiceError("broken_archive"); }
  const unquarantine = quarantineClearCommand(root, { recursive: true, platform: platform ?? null });
  if (unquarantine) { try { await run(...unquarantine); } catch { /* метки нет — и не надо */ } }
  if (hasPosixModes(platform ?? null)) { try { await run("chmod", ["+x", cli]); } catch { /* права уже есть */ } }
  return cli;
}

/**
 * Взять часть из установщика: файл в seed с нужным sha256 переносится на место (на том же диске —
 * переименованием, иначе копией), чтобы 190 МБ модели не лежали дважды. Нет или не тот — false.
 */
async function fromSeed(seed, file, sha, dest) {
  if (!seed) return false;
  const source = join(seed, file);
  try {
    if (!existsSync(source) || (await sha256File(source)) !== sha) return false;
    mkdirSync(dirname(dest), { recursive: true });
    try { renameSync(source, dest); } catch { copyFileSync(source, dest); try { rmSync(source, { force: true }); } catch { /* уберёт ensureVoice */ } }
    return (await sha256File(dest)) === sha;
  } catch { return false; }
}

/** Стоит ли то, что записано в voice-parts.json: та же версия, цель и модель. */
export function voiceCurrent(status, parts = readParts(), target = voiceTarget()) {
  return status?.state === "installed" && status.version === parts.version && status.target === target && status.modelSha256 === parts.model?.sha256;
}

/**
 * Довести распознавание до voice-parts.json: при запуске панели и при обновлении. Уже стоит —
 * ничего; цель без сборки или владелец убрал сам — тоже ничего. Иначе installVoice (из seed,
 * если он есть, иначе из сети). Затем — сборка для видеокарты (ensureVoiceGpu, не бросает).
 * → {skipped: current|unsupported|removed|format} | {installed: status}; при current и установке — ещё gpu (итог видеокарты).
 */
export async function ensureVoice({ env = process.env, dir = runtimeDir("voice", env), parts = readParts(), target = voiceTarget(), seed = SEED_DIR, gpu = {}, ...rest } = {}) {
  // Таблица новее, чем понимает этот код (обновление ставит её ещё прежним кодом) — не трогаем.
  if (Number(parts?.format ?? 1) !== PARTS_FORMAT) return { skipped: "format" };
  if (!parts.engine?.targets?.[target]) return { skipped: "unsupported" };
  if (existsSync(join(dir, OFF_MARKER))) { dropSeed(seed); return { skipped: "removed" }; }
  const result = voiceCurrent(voiceStatus({ dir }), parts, target)
    ? { skipped: "current" }
    : { installed: await installVoice({ env, dir, parts, target, seed, ...rest }) };
  // Видеокарта — после основной сборки и до уборки seed (сборка Vulkan лежит там же). Не бросает:
  // без неё всё работает на процессоре.
  result.gpu = await ensureVoiceGpu({ env, dir, parts, target, seed, ...rest, ...gpu });
  dropSeed(seed);
  return result;
}

/**
 * Сборка для видеокарты этой машины (console-core/voice-gpu.mjs). Решение помнится в gpu.json по
 * ключу (таблица сборок, выбор CUDA): тот же ключ — ничего не делает, кроме перепроверки после
 * сбоя (прошла — отметка сбоя снимается); «видеокарты нет», «не увидела», «не запустилась» —
 * решаются заново раз в неделю (новый драйвер, новая видеокарта). Иначе узнаёт железо, ставит
 * нужную сборку (из seed или сети, по sha256) в новую папку, пробует её на секунде тишины и
 * записывает, какую видеокарту она взяла; прежнюю папку уберёт уборка при запуске (идущая сейчас
 * расшифровка её не теряет). CUDA не прошла пробу — ставится Vulkan, а причина записана.
 * Не бросает: → {state: installed|builtin|none|failed|skipped, backend?, reason?, error?}.
 * force — решить заново (кнопка «Поставить заново», включение и выключение CUDA); skip — не сейчас
 * (обновление: видеокарту решит запуск новой версии, обновление её не ждёт).
 */
export async function ensureVoiceGpu({
  env = process.env, dir = runtimeDir("voice", env), parts = readParts(), target = voiceTarget(), platform = process.platform,
  fetchImpl, onProgress = () => {}, seed = SEED_DIR, freeBytes = diskFree,
  hardware = () => detectHardware({ env }), gpuProbe = defaultGpuProbe, force = false, skip = false, now = () => new Date(),
} = {}) {
  if (skip) return { state: "skipped", reason: "later" };
  const status = voiceStatus({ dir });
  if (status.state !== "installed") return { state: "skipped", reason: "no_engine" };
  const wantCuda = cudaWanted(dir);
  const key = gpuKey(parts, target, wantCuda);
  const current = gpuStatus(dir);
  const probe = async (cli, args = []) => parseGpuLog(await gpuProbe({ cli, model: status.modelPath, libDir: dirname(cli), platform, args }));
  const devArgs = (index) => (Number(index) > 0 ? ["-dev", String(index)] : []);
  try {
    // Программа для видеокарты подменена или испорчена (sha не тот, что при установке) — ставим заново.
    const intact = current.state !== "installed" || (await sha256File(current.cliPath)) === current.cliSha256;
    const stale = current.state === "none" && RECHECK_REASONS.has(current.reason) && !(now() - Date.parse(current.at) < RECHECK_MS);
    if (!force && intact && !stale && current.key === key && ["installed", "builtin", "none"].includes(current.state)) {
      // Упала на этой машине — проверка при запуске: прошла (новый драйвер, видеокарта освободилась) — снова она.
      if (current.state !== "none" && gpuFailure(dir)) {
        const cli = current.state === "installed" ? current.cliPath : status.cliPath;
        // Не прошла — отметка сбоя остаётся, голосовые и дальше на процессоре.
        const seen = await probe(cli, devArgs(current.device?.index)).catch(() => ({ noGpu: true }));
        if (!seen.noGpu) { clearGpuFailed(dir); return { state: current.state, backend: current.backend, rechecked: true }; }
        return { state: current.state, backend: current.backend, reason: "failed" };
      }
      return { state: current.state, backend: current.backend ?? null, reason: current.reason ?? null };
    }
    const at = now().toISOString();
    // Железо узнаётся, только если есть из чего выбирать (до 20 с, на Windows — PowerShell).
    const choosing = Boolean(parts?.gpu?.targets?.[target]) && !parts.gpu.builtin?.[target];
    const hw = choosing ? await hardware() : null;
    let choice = pickVoiceGpu(hw, { parts, target, wantCuda });
    if (choice.builtin) {
      writeGpuStatus(dir, { state: "builtin", backend: choice.backend, key, at });
      clearGpuFailed(dir);
      return { state: "builtin", backend: choice.backend };
    }
    if (!choice.backend) {
      writeGpuStatus(dir, { state: "none", reason: choice.reason, key, cudaOffer: choice.cudaOffer, at });
      return { state: "none", reason: choice.reason };
    }
    // Поставить и проверить одну сборку → {cli, device} | {reason: failed|no_device, error}.
    const place = async (pick) => {
      const [file, sha, size] = pick.entry;
      const free = freeBytes(dir);
      const need = Number(size ?? 0) * 2 + SPARE_BYTES; // архив и распакованное
      if (free !== null && free < need) throw voiceError("no_space", { need: mb(need, Math.ceil), free: mb(free, Math.floor) });
      // Новая папка на каждую установку: идущая сейчас расшифровка держит прежнюю (Windows не даст
      // её стереть, Linux стёр бы из-под неё), а gpu.json переключается одной записью.
      const root = join(dir, "engine", `${parts.version}-${target}-${pick.backend}-${now().getTime().toString(36)}`);
      const cli = await placeEngine({ dir, base: parts.engine.base, file, sha, root, target, platform, seed, fetchImpl, onProgress, step: "gpu" });
      onProgress({ step: "gpu_check", done: 0, total: 1 });
      const fail = (reason, error = null) => { rmSync(root, { recursive: true, force: true }); return { reason, error }; };
      const tryProbe = (args) => probe(cli, args).catch((error) => ({ error: firstLine(error?.stderr || error?.message) }));
      const seen = await tryProbe([]);
      if (seen.error !== undefined) return fail("probe_failed", seen.error);
      const device = chooseGpuDevice(seen, pick.device);
      if (!device) return fail("no_device");
      // Нужная видеокарта не первая (встроенная стоит раньше) — проверить и с выбором устройства.
      if (device.index > 0) {
        const again = await tryProbe(devArgs(device.index));
        if (again.error !== undefined) return fail("probe_failed", again.error);
        if (again.noGpu) return fail("no_device");
      }
      return { cli, file, device };
    };
    let placed = await place(choice);
    let cudaFailed = null;
    if (!placed.cli && choice.backend === "cuda") {
      // CUDA не прошла пробу (старый драйвер, видеокарта не та) — Vulkan, как без выбора CUDA.
      cudaFailed = { reason: placed.reason, error: placed.error ?? null };
      choice = pickVoiceGpu(hw, { parts, target, wantCuda: false });
      if (choice.backend) placed = await place(choice);
    }
    if (!placed.cli) {
      writeGpuStatus(dir, { state: "none", reason: placed.reason, error: placed.error ?? null, key, cudaOffer: choice.cudaOffer, cudaFailed, at });
      return { state: "none", reason: placed.reason, error: placed.error ?? null };
    }
    writeGpuStatus(dir, {
      state: "installed", backend: choice.backend, version: parts.version, target, file: placed.file,
      cli: relative(dir, placed.cli).split(sep).join("/"), cliSha256: await sha256File(placed.cli),
      device: { index: placed.device.index, name: placed.device.name ?? choice.device.name, vendor: choice.device.vendor },
      key, cudaOffer: choice.cudaOffer, cudaFailed, installedAt: at,
    });
    clearGpuFailed(dir);
    return { state: "installed", backend: choice.backend, ...(cudaFailed ? { cudaFailed } : {}) };
  } catch (error) {
    // Стоящая прежняя сборка остаётся в работе. Не стояло — Настройки говорят причину, а запуск
    // повторит: ключа у записи нет.
    const reason = error?.key === "voice.error.download_failed" ? "download_failed" : "install_failed";
    const text = firstLine(error?.params?.error || error?.message);
    if (current.state !== "installed") {
      try { writeGpuStatus(dir, { state: "none", reason, error: text, key: null, at: now().toISOString() }); } catch { /* запись не вышла — повтор при запуске тот же */ }
    }
    return { state: "failed", reason, error: text };
  }
}

/** Что решено «видеокарты нет / не увидела / не запустилась» — решается заново раз в неделю. */
const RECHECK_REASONS = new Set(["no_gpu", "no_device", "probe_failed"]);
const RECHECK_MS = 7 * 24 * 3600 * 1000;

/** Формат voice-parts.json, который понимает этот код. Другой — ensureVoice ничего не делает. */
export const PARTS_FORMAT = 1;

/** Части установщика больше не нужны (стоит или убрано владельцем): 190 МБ не держим. */
function dropSeed(seed) {
  if (!seed) return;
  try { rmSync(seed, { recursive: true, force: true }); } catch { /* занято — в следующий раз */ }
}

/**
 * Для установщика (tools/build-package.mjs): скачать архив движка цели и модель в into с проверкой
 * sha256 — потом их возьмёт installVoice. → [файлы].
 */
export async function prepareSeed({ into = SEED_DIR, parts = readParts(), targets = seedTargets(), fetchImpl } = {}) {
  mkdirSync(into, { recursive: true });
  const urls = (base) => (Array.isArray(base) ? base : [base]);
  const files = [];
  for (const target of targets) {
    const engine = parts.engine?.targets?.[target];
    if (!engine) throw voiceError("unsupported", { target });
    const [file, sha] = engine;
    await firstOk(urls(parts.engine.base).map((b) => () => download(b + file, join(into, file), sha, { fetchImpl, retries: 3 })));
    files.push(join(into, file));
    // Сборка Vulkan для видеокарты — тоже внутри (десятки МБ): видеокарта работает с первого
    // запуска, без сети. CUDA (сотни МБ) — только по кнопке в Настройках.
    const vulkan = parts.gpu?.targets?.[target]?.vulkan;
    if (vulkan) {
      await firstOk(urls(parts.engine.base).map((b) => () => download(b + vulkan[0], join(into, vulkan[0]), vulkan[1], { fetchImpl, retries: 3 })));
      files.push(join(into, vulkan[0]));
    }
  }
  await firstOk(parts.model.urls.map((u) => () => download(u, join(into, parts.model.file), parts.model.sha256, { fetchImpl, retries: 3, size: parts.model.size })));
  return [...files, join(into, parts.model.file)];
}

/**
 * Какие сборки класть в установщик: своей цели; на Windows — обе (x64 и arm64): установщик один,
 * а на Windows ARM панель возьмёт родную сборку (voiceTarget по процессору системы).
 */
export function seedTargets(platform = process.platform, target = voiceTarget()) {
  return oneInstallerForAllArches(platform) ? ["win32-x64", "win32-arm64"] : [target];
}

async function firstOk(attempts) {
  let last;
  for (const attempt of attempts) {
    try { return await attempt(); } catch (error) { last = error; }
    if (["no_space", "disk"].includes(last.reason)) break; // дело в этом диске: другой адрес не поможет
  }
  const error = firstLine(last?.message);
  if (last?.reason === "no_space") throw voiceError("no_space", { need: mb(last.need, Math.ceil), free: mb(last.free ?? 0, Math.floor), error });
  // passing: дала бы сеть — скачалось бы. Не тот файл и «нет такого» — нет: обновление этим не держат.
  throw Object.assign(voiceError(last?.reason === "disk" ? "write_failed" : "download_failed", { error }), { passing: isNetworkFault(last) });
}

const mb = (bytes, round) => round(bytes / 1e6);

const firstLine = (text) => String(text ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 200) ?? "";

function findFile(root, name) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, entry.name);
    if (entry.isDirectory()) { const found = findFile(p, name); if (found) return found; }
    else if (entry.name === name) return p;
  }
  return null;
}

export function voiceError(code, params = {}) {
  const error = new Error(`voice.error.${code}`);
  error.key = `voice.error.${code}`;
  error.params = params;
  return error;
}

/** Убрать распознавание целиком (движок, модель, отметку). */
export function removeVoice({ env = process.env, dir = runtimeDir("voice", env) } = {}) {
  rmSync(join(dir, MARKER), { force: true });
  for (const mark of [GPU_MARKER, GPU_FAILED, LAST_RUN, CUDA_CHOICE]) rmSync(join(dir, mark), { force: true });
  for (const part of ["engine", "models", "downloads"]) rmSync(join(dir, part), { recursive: true, force: true });
  // Убрал сам — значит, не нужно: при запуске и обновлении обратно не ставим (кнопка «Установить» — снова).
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, OFF_MARKER), `${JSON.stringify({ removedAt: new Date().toISOString() })}\n`);
  return voiceStatus({ dir });
}

/**
 * Лицензии распознавания для окна «Лицензии» (console-core/notices.mjs): whisper.cpp и, если стоит
 * сборка CUDA, соглашение NVIDIA — они лежат в архивах сборок. → [{name, files: [путь]}]. Не бросает.
 */
export function voiceNotices({ env = process.env, dir = runtimeDir("voice", env) } = {}) {
  const out = [];
  const status = voiceStatus({ dir });
  if (status.state === "installed") out.push({ name: "whisper.cpp", files: [join(status.libDir, "LICENSE-whisper.cpp.txt")] });
  const gpu = gpuStatus(dir);
  if (gpu.state === "installed" && gpu.backend === "cuda") out.push({ name: "NVIDIA CUDA", files: [join(gpu.libDir, "LICENSE-CUDA.txt")] });
  return out;
}

/** Секунда тишины 16 кГц рядом с моделью (WAV пишем сами). → путь; удаляет вызывающий. */
function silenceWav(model) {
  const wav = join(dirname(model), "probe.wav");
  const n = 16000;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVEfmt ", 8); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  writeFileSync(wav, buf);
  return wav;
}

/** Проба: секунда тишины — программа запускается, модель грузится, код 0. */
async function defaultProbe({ cli, model, libDir, platform }) {
  const wav = silenceWav(model);
  try { await run(cli, ["-m", model, "-f", wav, "-t", "2", "-nt", "-np"], { cwd: libDir, env: engineEnv(libDir, process.env, platform) }); }
  finally { rmSync(wav, { force: true }); }
}

/**
 * Проба сборки для видеокарты: та же тишина, но с журналом (без -np) — в нём видно, какие
 * видеокарты сборка нашла и какую взяла (voice-gpu.mjs, parseGpuLog). → журнал; упала — бросает.
 */
async function defaultGpuProbe({ cli, model, libDir, platform, args = [] }) {
  const wav = silenceWav(model);
  try {
    return await new Promise((ok, fail) => {
      execFile(cli, ["-m", model, "-f", wav, "-t", "2", "-nt", ...args], { windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024, cwd: libDir, env: engineEnv(libDir, process.env, platform) }, (error, stdout, stderr) => {
        if (error) { error.stderr = String(stderr ?? ""); fail(error); } else ok(`${stderr}\n${stdout}`);
      });
    });
  } finally { rmSync(wav, { force: true }); }
}
