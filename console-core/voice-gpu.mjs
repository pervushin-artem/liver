// Видеокарта для распознавания голоса (владелец, 28.12.2026): процессоры слабые, видеокарты
// сильные — тяжёлое идёт на видеокарту, но только когда она свободна. Здесь — решения: какую
// сборку для видеокарты ставить этой машине, на чём расшифровать очередное голосовое, что
// сказать в Настройках. Ставит и проверяет сборку console-core/voice-runtime.mjs (ensureVoiceGpu).
//
// Сборки (console-core/voice-parts.json, gpu): Windows x64 и Linux x64 — Vulkan (любая отдельная
// видеокарта: NVIDIA, AMD, Intel; ставится сама вместе с панелью, около 20 МБ) и CUDA (NVIDIA;
// сотни МБ — только по кнопке в Настройках, как ускорение у локальных моделей). Apple Silicon —
// Metal внутри основной сборки (gpu.builtin), отдельной части нет. Остальные — процессор.
//
// Каждое голосовое: сборка для видеокарты стоит, не помечена упавшей и видеокарта свободна
// (hardware.mjs, gpuFree) — видеокарта; иначе процессор, не больше voiceThreads() потоков.
// Сборка для видеокарты упала — голосовое тут же повторяется на процессоре, а сбой записан
// (gpu-failed.json): следующие идут сразу на процессор. Снимает отметку только проверка при
// запуске панели (ensureVoiceGpu): прошла — снова видеокарта (например, после нового драйвера).
//
// Файлы в папке распознавания (paths.mjs runtimeDir("voice")): gpu.json — что решено и стоит
// (пишется последним), gpu-failed.json — сбой на этой машине, cuda.json — владелец включил CUDA,
// last-run.json — на чём шло последнее голосовое и почему (для Настроек).

import { existsSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import { writeFileAtomic } from "./fsutil.mjs";
import { cudaFor, gpuFree, gpuLoad, pickDevice, sameGpuName } from "./hardware.mjs";
import { runtimeDir } from "./paths.mjs";

export const GPU_MARKER = "gpu.json";
export const GPU_FAILED = "gpu-failed.json";
export const CUDA_CHOICE = "cuda.json";
export const LAST_RUN = "last-run.json";

/** Сборки для видеокарты, которые бывают отдельной частью. */
export const GPU_BACKENDS = Object.freeze(["vulkan", "cuda"]);

/**
 * Потоков процессора на одно голосовое: половина ядер, не больше 4. Одно голосовое не
 * забирает процессор целиком (у 20 потоков — не больше 20 %), а речь идёт быстрее реального времени.
 */
export function voiceThreads(cores = cpuCount()) {
  return Math.min(4, Math.max(1, Math.floor(Number(cores) / 2) || 1));
}
function cpuCount() { try { return availableParallelism(); } catch { return cpus().length || 1; } }

// --- что ставить этой машине (чистое) ---------------------------------------------------

/**
 * Какую сборку для видеокарты ставить: по железу hw (hardware.mjs detectHardware) и таблице parts.
 * → {backend: "metal", builtin: true} — видеокарта уже в основной сборке (Apple Silicon);
 *   {backend: "vulkan"|"cuda", entry: [файл, sha256, размер], device: {vendor, name}, cudaOffer};
 *   {backend: null, reason: no_build|no_gpu, cudaOffer}.
 * cudaOffer — {bytes}, если CUDA подходит этой видеокарте (NVIDIA, драйвер, compute capability) и
 * сборка есть, иначе null. CUDA ставится, только если её включил владелец (wantCuda).
 */
export function pickVoiceGpu(hw, { parts, target, wantCuda = false } = {}) {
  if (parts?.gpu?.builtin?.[target]) return { backend: parts.gpu.builtin[target], builtin: true, cudaOffer: null };
  const builds = parts?.gpu?.targets?.[target] ?? {};
  if (!GPU_BACKENDS.some((b) => builds[b])) return { backend: null, reason: "no_build", cudaOffer: null };
  const device = pickDevice(hw);
  // Встроенная видеокарта делит память и силу с процессором: на неё не уходим.
  if (!device || device.integrated) return { backend: null, reason: "no_gpu", cudaOffer: null };
  const cudaOffer = builds.cuda && cudaFits(device, hw?.platform, parts.gpu.cuda) ? { bytes: Number(builds.cuda[2] ?? 0) } : null;
  const brief = { vendor: device.vendor, name: device.name ?? null };
  if (wantCuda && cudaOffer) return { backend: "cuda", entry: builds.cuda, device: brief, cudaOffer };
  if (builds.vulkan) return { backend: "vulkan", entry: builds.vulkan, device: brief, cudaOffer };
  return { backend: null, reason: "no_build", cudaOffer };
}

/** Подходит ли CUDA видеокарте: тот же порог драйвера, что у локальных моделей, и compute capability сборки. */
function cudaFits(device, platform, rule = {}) {
  if (!cudaFor(device, platform, null).cuda) return false;
  const cc = Number(device.computeCap);
  return !(Number.isFinite(cc) && rule?.minCc && cc < rule.minCc);
}

/** Ключ решения: сменилась таблица сборок или выбор CUDA — решаем и ставим заново. */
export function gpuKey(parts, target, wantCuda) {
  return JSON.stringify([parts?.version ?? null, parts?.gpu?.builtin?.[target] ?? null, parts?.gpu?.targets?.[target] ?? null, Boolean(wantCuda)]);
}

// --- журнал пробы: какую видеокарту увидела сборка (чистое) -----------------------------

/**
 * Разбор журнала whisper-cli (без -np): список устройств Vulkan и CUDA, какое взято, «нет видеокарты».
 * → {devices: [{index, name, integrated}], used: "Vulkan0"|"CUDA0"|null, noGpu}
 */
export function parseGpuLog(text) {
  const log = String(text ?? "");
  const devices = [];
  for (const m of log.matchAll(/ggml_vulkan: (\d+) = (.+?) \(([^)]*)\) \| uma: (\d)/g)) devices.push({ index: Number(m[1]), name: m[2].trim(), integrated: m[4] === "1" });
  for (const m of log.matchAll(/^\s*Device (\d+): (.+?), compute capability/gm)) devices.push({ index: Number(m[1]), name: m[2].trim(), integrated: false });
  return { devices, used: /using ([A-Za-z]+\d+) backend/.exec(log)?.[1] ?? null, noGpu: /no GPU found/i.test(log) };
}

/**
 * Какое устройство дать сборке (whisper-cli -dev N): отдельная видеокарта с именем выбранной
 * (pickDevice), иначе первая отдельная. Список не разобрался, но сборка видеокарту не отвергла —
 * устройство по умолчанию. Только встроенные или «нет видеокарты» — null.
 */
export function chooseGpuDevice(parsed, want) {
  if (parsed.noGpu) return null;
  // Ни списка устройств, ни «using … backend» — нет доказательства, что сборка взяла видеокарту:
  // без -ng она тихо ушла бы на процессор, а Настройки говорили бы «видеокарта».
  if (!parsed.devices.length) return parsed.used ? { index: 0, name: want?.name ?? null } : null;
  const discrete = parsed.devices.filter((d) => !d.integrated);
  const found = discrete.find((d) => sameGpuName(d.name, want?.name)) ?? discrete[0];
  return found ? { index: found.index, name: found.name } : null;
}

// --- отметки в папке распознавания --------------------------------------------------------

/** JSON-отметка: значение, null — файла нет, «broken» — испорчен. */
function readMark(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")); } catch { return "broken"; }
}
const writeMark = (path, value) => writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);

function isInside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  return Boolean(rel) && !rel.startsWith("..") && !rel.includes(`..${sep}`) && !/^[a-zA-Z]:/.test(rel);
}

/**
 * Что решено о видеокарте (gpu.json): {state: installed|builtin|none|missing|broken, ...}.
 * installed — с путями cliPath и libDir (только внутри папки и существующими). Не бросает.
 */
export function gpuStatus(dir) {
  const mark = readMark(join(dir, GPU_MARKER));
  if (mark === null) return { state: "missing" };
  if (mark === "broken" || typeof mark !== "object") return { state: "broken" };
  if (mark.state !== "installed") return mark;
  const cliPath = resolve(dir, String(mark.cli ?? ""));
  if (!isInside(dir, cliPath) || !existsSync(cliPath)) return { ...mark, state: "broken" };
  return { ...mark, cliPath, libDir: resolve(cliPath, "..") };
}
export const writeGpuStatus = (dir, value) => writeMark(join(dir, GPU_MARKER), value);

/** Включил ли владелец CUDA (кнопка в Настройках). */
export const cudaWanted = (dir) => readMark(join(dir, CUDA_CHOICE))?.on === true;
export function setCudaWanted(dir, on, now = new Date()) {
  if (on) writeMark(join(dir, CUDA_CHOICE), { on: true, at: now.toISOString() });
  else rmSync(join(dir, CUDA_CHOICE), { force: true });
}

/** Сбой сборки для видеокарты на этой машине: {at, backend, error} или null. */
export function gpuFailure(dir) {
  const mark = readMark(join(dir, GPU_FAILED));
  return mark && typeof mark === "object" ? mark : mark === "broken" ? { at: null, backend: null, error: "" } : null;
}
export function markGpuFailed(dir, { backend, error }, now = new Date()) {
  writeMark(join(dir, GPU_FAILED), { at: now.toISOString(), backend, error: String(error ?? "").slice(0, 300) });
}
export const clearGpuFailed = (dir) => rmSync(join(dir, GPU_FAILED), { force: true });

/** Последнее голосовое: на чём шло и почему (для Настроек). Не бросает: запись — не повод сорвать расшифровку. */
export function noteLastRun(dir, run, now = new Date()) {
  try { writeMark(join(dir, LAST_RUN), { at: now.toISOString(), kind: run.kind, backend: run.backend, reason: run.reason ?? null, fellBack: Boolean(run.fellBack) }); }
  catch { /* папка только для чтения — Настройки просто не покажут последнее */ }
}
export function lastRun(dir) {
  const mark = readMark(join(dir, LAST_RUN));
  return mark && typeof mark === "object" ? mark : null;
}

// --- на чём расшифровать голосовое -------------------------------------------------------

/**
 * Чистое решение для одного голосового. status — основная сборка (voiceStatus: cliPath, libDir),
 * gpu — gpuStatus, failed — gpuFailure, free — gpuFree по загрузке сейчас (или null: не спрашивали).
 * → {kind: gpu|cpu, backend, cliPath, libDir, args, threads, reason, device, fallback}
 * reason у процессора: no_build, no_gpu, no_device, pending, failed, download_failed, busy, vram.
 * fallback (у видеокарты) — тот же запуск на процессоре: им повторяют голосовое, если видеокарта упала.
 */
export function chooseRun({ status, gpu, failed = null, free = null, threads = voiceThreads() }) {
  const cpu = (reason) => ({ kind: "cpu", backend: "cpu", cliPath: status.cliPath, libDir: status.libDir, args: ["-ng"], threads, reason, device: null });
  if (!gpu || gpu.state === "missing" || gpu.state === "broken") return cpu("pending");
  if (gpu.state === "none") return cpu(gpu.reason ?? "no_gpu");
  if (failed) return cpu("failed");
  if (free && !free.free) return cpu(free.reason ?? "busy");
  const fallback = cpu("failed");
  if (gpu.state === "builtin") return { kind: "gpu", backend: gpu.backend, cliPath: status.cliPath, libDir: status.libDir, args: [], threads, reason: null, device: null, fallback };
  const index = Number(gpu.device?.index ?? 0);
  return { kind: "gpu", backend: gpu.backend, cliPath: gpu.cliPath, libDir: gpu.libDir, args: index > 0 ? ["-dev", String(index)] : [], threads, reason: null, device: gpu.device?.name ?? null, fallback };
}

/**
 * То же с чтением отметок и загрузки видеокарты. Подменённую программу для видеокарты (sha не тот,
 * что при установке) не запускаем — процессор. load и verify подставляют проверки.
 */
export async function voiceRun(status, { load = gpuLoad, verify = async () => true, threads = voiceThreads() } = {}) {
  const gpu = gpuStatus(status.dir);
  const failed = gpuFailure(status.dir);
  let free = null;
  if (gpu.state === "installed" && !failed) {
    if (!(await verify(gpu.cliPath, gpu.cliSha256))) return chooseRun({ status, gpu: { state: "broken" }, threads });
    free = gpuFree(await load(gpu.device ?? null));
  }
  return chooseRun({ status, gpu, failed, free, threads });
}

// --- что сказать в Настройках (чистое) ----------------------------------------------------

/**
 * Вид для карточки «Распознавание голоса»: что используется и почему, последнее голосовое, CUDA.
 * → {uses: gpu|cpu, backend, build, device, threads, reason, error, last, cuda: {offer, on, bytes} | null}
 * build — какая сборка для видеокарты стоит (vulkan, cuda, metal) или null.
 */
export function voiceDeviceView({ gpu, failed, last, cudaOn = false, threads = voiceThreads() }) {
  const plan = chooseRun({ status: {}, gpu, failed, threads });
  const offer = gpu?.cudaOffer ?? null;
  return {
    uses: plan.kind, backend: plan.backend, build: ["installed", "builtin"].includes(gpu?.state) ? gpu.backend : null,
    device: gpu?.device?.name ?? null, threads, reason: plan.reason,
    error: plan.reason === "failed" ? failed?.error ?? "" : gpu?.state === "none" ? gpu.error ?? null : null,
    last: last ? { kind: last.kind, backend: last.backend, reason: last.reason, at: last.at, fellBack: last.fellBack === true } : null,
    cuda: offer || cudaOn ? { offer: Boolean(offer), on: cudaOn, bytes: offer?.bytes ?? 0, failed: cudaOn && gpu?.cudaFailed ? gpu.cudaFailed.error || gpu.cudaFailed.reason : null } : null,
  };
}

/** voiceDeviceView по отметкам в папке распознавания (для GET /api/voice). Не бросает. */
export function voiceDevice({ env = process.env, dir = runtimeDir("voice", env) } = {}) {
  return voiceDeviceView({ gpu: gpuStatus(dir), failed: gpuFailure(dir), last: lastRun(dir), cudaOn: cudaWanted(dir) });
}
