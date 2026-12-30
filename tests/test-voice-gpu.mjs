// Видеокарта для распознавания голоса — чистые решения (console-core/voice-gpu.mjs), занятость
// видеокарты (console-core/hardware.mjs, gpuLoad и gpuFree) и внесение собранных архивов в
// таблицу (tools/voice-parts-fill.mjs). Железо, nvidia-smi и sysfs — подставные: настоящей
// видеокарты тест не трогает.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { GPU_FREE_RULE, GiB, gpuFree, gpuLoad, parseNvidiaLoad } from "../console-core/hardware.mjs";
import {
  chooseGpuDevice, chooseRun, gpuFailure, gpuKey, markGpuFailed, parseGpuLog, pickVoiceGpu, voiceDeviceView, voiceRun, voiceThreads, writeGpuStatus,
} from "../console-core/voice-gpu.mjs";
import { fillVoiceParts } from "../tools/voice-parts-fill.mjs";

const SHA = "a".repeat(64);
const parts = {
  version: "1.9.6",
  engine: { targets: { "win32-x64": ["whisper-1.9.6-win32-x64.zip", SHA, 5e6], "linux-x64": ["whisper-1.9.6-linux-x64.tar.gz", SHA, 9e6] } },
  gpu: {
    builtin: { "darwin-arm64": "metal" },
    cuda: { version: "12.8.1", minCc: 6.1 },
    targets: { "win32-x64": { vulkan: ["v.zip", SHA, 2e7], cuda: ["c.zip", SHA, 4.5e8] } },
  },
};
const nvidia = (extra = {}) => ({ vendor: "nvidia", name: "NVIDIA GeForce RTX 5080", integrated: false, vramBytes: 16 * GiB, driver: "591.44", computeCap: "12.0", ...extra });
const hw = (...gpus) => ({ platform: "win32", gpus });

test("потоки процессора на голосовое: половина, не больше 4 — у 20 потоков не больше 20 %", () => {
  assert.deepEqual([1, 2, 4, 8, 20, 32, 128].map(voiceThreads), [1, 1, 2, 4, 4, 4, 4]);
  assert.equal(voiceThreads(0), 1);
});

test("что ставить: Metal внутри сборки Apple, нет сборки, только встроенная, AMD — Vulkan, NVIDIA — Vulkan и предложение CUDA", () => {
  assert.deepEqual(pickVoiceGpu(null, { parts, target: "darwin-arm64" }), { backend: "metal", builtin: true, cudaOffer: null });
  assert.equal(pickVoiceGpu(hw(nvidia()), { parts, target: "linux-arm64" }).reason, "no_build");
  assert.equal(pickVoiceGpu(hw({ vendor: "intel", name: "Intel UHD 770", integrated: true, vramBytes: 16 * GiB }), { parts, target: "win32-x64" }).reason, "no_gpu");
  assert.equal(pickVoiceGpu(hw(), { parts, target: "win32-x64" }).reason, "no_gpu");
  const amd = pickVoiceGpu(hw({ vendor: "amd", name: "AMD Radeon RX 7800 XT", integrated: false, vramBytes: 16 * GiB }), { parts, target: "win32-x64" });
  assert.deepEqual([amd.backend, amd.entry[0], amd.cudaOffer], ["vulkan", "v.zip", null]);
  const nv = pickVoiceGpu(hw(nvidia()), { parts, target: "win32-x64" });
  assert.deepEqual([nv.backend, nv.cudaOffer], ["vulkan", { bytes: 4.5e8 }], "CUDA сама не ставится — только предлагается");
  assert.equal(pickVoiceGpu(hw(nvidia()), { parts, target: "win32-x64", wantCuda: true }).backend, "cuda");
  // Не подходит CUDA (старый драйвер, старая видеокарта) — даже по выбору остаётся Vulkan.
  assert.deepEqual(pickVoiceGpu(hw(nvidia({ driver: "471.11" })), { parts, target: "win32-x64", wantCuda: true }).backend, "vulkan");
  assert.equal(pickVoiceGpu(hw(nvidia({ computeCap: "5.2" })), { parts, target: "win32-x64" }).cudaOffer, null, "Maxwell — ниже порога сборки");
  // Ключ решения меняется с таблицей и выбором CUDA.
  assert.notEqual(gpuKey(parts, "win32-x64", false), gpuKey(parts, "win32-x64", true));
  assert.notEqual(gpuKey(parts, "win32-x64", false), gpuKey({ ...parts, version: "1.9.7" }, "win32-x64", false));
});

test("журнал пробы: встроенная первой — берётся отдельная по имени; CUDA; «нет видеокарты»; журнал не разобрался — устройство по умолчанию", () => {
  const vk = parseGpuLog("ggml_vulkan: Found 2 Vulkan devices:\nggml_vulkan: 0 = Intel(R) UHD Graphics 770 (Intel Corporation) | uma: 1 | fp16: 1\nggml_vulkan: 1 = NVIDIA GeForce RTX 5080 (NVIDIA) | uma: 0 | fp16: 1\nwhisper_backend_init_gpu: using Vulkan0 backend\n");
  assert.deepEqual(vk.devices.map((d) => [d.index, d.integrated]), [[0, true], [1, false]]);
  assert.equal(vk.used, "Vulkan0");
  assert.deepEqual(chooseGpuDevice(vk, { name: "NVIDIA GeForce RTX 5080" }), { index: 1, name: "NVIDIA GeForce RTX 5080" });
  const two = parseGpuLog("ggml_vulkan: 0 = AMD Radeon RX 6600 (AMD) | uma: 0 |\nggml_vulkan: 1 = AMD Radeon RX 7900 XTX (AMD) | uma: 0 |\n");
  assert.equal(chooseGpuDevice(two, { name: "AMD Radeon RX 7900 XTX" }).index, 1, "из двух отдельных — та, что выбрана по памяти");
  const cuda = parseGpuLog("ggml_cuda_init: found 1 CUDA devices:\n  Device 0: NVIDIA GeForce RTX 5080, compute capability 12.0, VMM: yes\n");
  assert.deepEqual(chooseGpuDevice(cuda, { name: "GeForce RTX 5080" }), { index: 0, name: "NVIDIA GeForce RTX 5080" });
  assert.equal(chooseGpuDevice(parseGpuLog("ggml_vulkan: 0 = Intel(R) Arc(TM) 140V GPU (Intel) | uma: 1 |\n"), {}), null, "только встроенная — нет");
  assert.equal(chooseGpuDevice(parseGpuLog("whisper_backend_init_gpu: no GPU found\n"), {}), null);
  assert.equal(chooseGpuDevice(parseGpuLog("что-то другое"), { name: "X" }), null, "нет доказательства видеокарты — процессор");
  assert.deepEqual(chooseGpuDevice(parseGpuLog("whisper_backend_init_gpu: using CUDA0 backend\n"), { name: "X" }), { index: 0, name: "X" });
});

test("на чём расшифровать: каждая причина процессора, видеокарта с устройством и запасным запуском на процессоре", () => {
  const status = { cliPath: "/v/engine/cpu/whisper-cli", libDir: "/v/engine/cpu" };
  const gpu = { state: "installed", backend: "vulkan", cliPath: "/v/engine/vk/whisper-cli", libDir: "/v/engine/vk", device: { index: 1, name: "RX" } };
  const pick = (o) => { const r = chooseRun({ status, threads: 4, ...o }); return [r.kind, r.reason]; };
  assert.deepEqual(pick({ gpu: { state: "missing" } }), ["cpu", "pending"]);
  assert.deepEqual(pick({ gpu: { state: "broken" } }), ["cpu", "pending"]);
  assert.deepEqual(pick({ gpu: { state: "none", reason: "no_gpu" } }), ["cpu", "no_gpu"]);
  assert.deepEqual(pick({ gpu: { state: "none", reason: "download_failed" } }), ["cpu", "download_failed"]);
  assert.deepEqual(pick({ gpu, failed: { error: "x" } }), ["cpu", "failed"]);
  assert.deepEqual(pick({ gpu, free: { free: false, reason: "busy" } }), ["cpu", "busy"]);
  assert.deepEqual(pick({ gpu, free: { free: false, reason: "vram" } }), ["cpu", "vram"]);
  const run = chooseRun({ status, gpu, free: { free: true }, threads: 4 });
  assert.deepEqual([run.kind, run.cliPath, run.args, run.threads], ["gpu", gpu.cliPath, ["-dev", "1"], 4]);
  assert.deepEqual([run.fallback.kind, run.fallback.cliPath, run.fallback.args, run.fallback.threads, run.fallback.reason], ["cpu", status.cliPath, ["-ng"], 4, "failed"]);
  assert.deepEqual(chooseRun({ status, gpu: { ...gpu, device: { index: 0 } }, threads: 4 }).args, [], "первая видеокарта — без -dev");
  // Apple: Metal в основной сборке — та же программа, на процессоре — с -ng.
  const metal = chooseRun({ status, gpu: { state: "builtin", backend: "metal" }, threads: 4 });
  assert.deepEqual([metal.kind, metal.cliPath, metal.args, metal.fallback.args], ["gpu", status.cliPath, [], ["-ng"]]);
});

test("voiceRun: отметки читаются из папки, занятая видеокарта — процессор, подменённая программа — процессор, после сбоя загрузку не спрашивает", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-gpu-run-"));
  try {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(dir, "engine", "vk"), { recursive: true });
    writeFileSync(join(dir, "engine", "vk", "whisper-cli"), "x");
    const status = { dir, cliPath: join(dir, "cpu"), libDir: dir };
    assert.equal((await voiceRun(status, { load: async () => assert.fail("нечего спрашивать") })).reason, "pending");
    writeGpuStatus(dir, { state: "installed", backend: "vulkan", cli: "engine/vk/whisper-cli", cliSha256: SHA, device: { index: 0, name: "RX", vendor: "amd" } });
    const loads = [];
    const busy = await voiceRun(status, { load: async (d) => { loads.push(d.name); return { vramFreeBytes: 8 * GiB, utilization: 97 }; } });
    assert.deepEqual([busy.kind, busy.reason, loads], ["cpu", "busy", ["RX"]]);
    assert.equal((await voiceRun(status, { load: async () => ({ vramFreeBytes: 200e6, utilization: 0 }) })).reason, "vram");
    assert.equal((await voiceRun(status, { load: async () => null })).kind, "gpu", "загрузку не узнать — видеокарта свободна");
    assert.equal((await voiceRun(status, { load: async () => null, verify: async () => false })).reason, "pending", "подменённую программу не запускаем");
    // Писать в отметку пытается путь вне папки — не запускаем.
    writeGpuStatus(dir, { state: "installed", backend: "vulkan", cli: "../outside/whisper-cli" });
    assert.equal((await voiceRun(status, { load: async () => null })).kind, "cpu");
    writeGpuStatus(dir, { state: "installed", backend: "vulkan", cli: "engine/vk/whisper-cli", device: { index: 0 } });
    markGpuFailed(dir, { backend: "vulkan", error: "device lost" });
    assert.equal((await voiceRun(status, { load: async () => assert.fail("после сбоя загрузку не спрашиваем") })).reason, "failed");
    assert.equal(gpuFailure(dir).error, "device lost");
  } finally { removeTestDir(dir); }
});

test("занятость видеокарты: правило — свободная память и загрузка; nvidia-smi по имени; sysfs AMD; не узнать — свободна", async () => {
  assert.deepEqual(GPU_FREE_RULE, { needBytes: GiB, busyPercent: 50 });
  assert.deepEqual(gpuFree(null), { free: true, reason: null });
  assert.deepEqual(gpuFree({ vramFreeBytes: 512 * 1024 ** 2, utilization: 0 }), { free: false, reason: "vram" });
  assert.deepEqual(gpuFree({ vramFreeBytes: 8 * GiB, utilization: 50 }), { free: false, reason: "busy" });
  assert.deepEqual(gpuFree({ vramFreeBytes: 8 * GiB, utilization: 49 }), { free: true, reason: null });
  assert.deepEqual(gpuFree({ vramFreeBytes: null, utilization: null }), { free: true, reason: null });
  assert.deepEqual(parseNvidiaLoad("NVIDIA GeForce RTX 3060, 11000, 3\nNVIDIA GeForce RTX 5080, 1200, [N/A]\n").map((r) => [r.name, r.vramFreeBytes / 1024 ** 2, r.utilization]), [["NVIDIA GeForce RTX 3060", 11000, 3], ["NVIDIA GeForce RTX 5080", 1200, null]]);
  const runs = [];
  const run = async (file, args) => { runs.push([file, args]); return { code: 0, stdout: "NVIDIA GeForce RTX 3060, 11000, 3\nNVIDIA GeForce RTX 5080, 15000, 88\n", stderr: "" }; };
  const env = { SystemRoot: "C:\\Windows", PATH: "" };
  const exists = (p) => /System32[\\/]nvidia-smi\.exe$/i.test(p);
  const load = await gpuLoad({ vendor: "nvidia", name: "GeForce RTX 5080" }, { platform: "win32", env, run, exists });
  assert.deepEqual([load.utilization, load.vramFreeBytes / 1024 ** 2], [88, 15000], "своя видеокарта по имени, а не первая");
  assert.deepEqual(runs[0][1], ["--query-gpu=name,memory.free,utilization.gpu", "--format=csv,noheader,nounits"]);
  assert.equal(await gpuLoad({ vendor: "nvidia", name: "X" }, { platform: "win32", env, run, exists: () => false }), null, "нет nvidia-smi — не узнать");
  assert.equal(await gpuLoad({ vendor: "nvidia", name: "X" }, { platform: "win32", env, run: async () => { throw new Error("timeout"); }, exists }), null);
  // AMD на Linux: sysfs amdgpu; встроенная (без своей памяти) пропускается.
  const files = {
    "/sys/class/drm/card0/device/vendor": "0x1002\n", "/sys/class/drm/card1/device/vendor": "0x1002\n",
    "/sys/class/drm/card1/device/mem_info_vram_total": String(16 * GiB), "/sys/class/drm/card1/device/mem_info_vram_used": String(4 * GiB), "/sys/class/drm/card1/device/gpu_busy_percent": "12",
  };
  const readFile = async (p) => { if (p in files) return files[p]; throw new Error("ENOENT"); };
  const readdir = async () => ["card0", "card1", "renderD128"];
  assert.deepEqual(await gpuLoad({ vendor: "amd", name: "RX" }, { platform: "linux", env: {}, readFile, readdir, exists: () => false }), { vramFreeBytes: 12 * GiB, utilization: 12 });
  // Windows без NVIDIA: sysfs нет — не узнать.
  assert.equal(await gpuLoad({ vendor: "amd", name: "RX" }, { platform: "win32", env, readdir: async () => { throw new Error("ENOENT"); } }), null);
});

test("Настройки: что используется и почему, ошибка сбоя, предложение CUDA и включённая CUDA", () => {
  const installed = { state: "installed", backend: "vulkan", device: { index: 0, name: "RX 7800 XT" }, cudaOffer: null };
  assert.deepEqual(pickView(voiceDeviceView({ gpu: installed, threads: 4 })), ["gpu", "vulkan", "RX 7800 XT", null, null, null]);
  const failed = voiceDeviceView({ gpu: installed, failed: { error: "device lost" }, threads: 4 });
  assert.deepEqual(pickView(failed), ["cpu", "cpu", "RX 7800 XT", "failed", "device lost", null]);
  const none = voiceDeviceView({ gpu: { state: "none", reason: "no_device", cudaOffer: { bytes: 4e8 } }, threads: 2 });
  assert.deepEqual([none.uses, none.reason, none.threads, none.cuda], ["cpu", "no_device", 2, { offer: true, on: false, bytes: 4e8, failed: null }]);
  assert.deepEqual(voiceDeviceView({ gpu: { ...installed, backend: "cuda" }, cudaOn: true }).cuda, { offer: false, on: true, bytes: 0, failed: null });
  assert.equal(voiceDeviceView({ gpu: { ...installed, cudaFailed: { reason: "probe_failed", error: "driver too old" } }, cudaOn: true }).cuda.failed, "driver too old", "CUDA выбрана, но не прошла пробу — сказать почему");
  const last = voiceDeviceView({ gpu: installed, last: { kind: "cpu", backend: "cpu", reason: "busy", at: "t", fellBack: false } }).last;
  assert.deepEqual(last, { kind: "cpu", backend: "cpu", reason: "busy", at: "t", fellBack: false });
});
const pickView = (v) => [v.uses, v.backend, v.device, v.reason, v.error, v.cuda];
test("Настройки: какая сборка стоит — отдельно от того, на чём идёт сейчас", () => {
  assert.equal(voiceDeviceView({ gpu: { state: "installed", backend: "cuda" }, failed: { error: "x" } }).build, "cuda");
  assert.equal(voiceDeviceView({ gpu: { state: "builtin", backend: "metal" } }).build, "metal");
  assert.equal(voiceDeviceView({ gpu: { state: "none", reason: "no_gpu" } }).build, null);
});

test("таблица: собранные архивы вносятся с sha256 и размером; чужое имя, другая версия, видеокарта без основной сборки — отказ", () => {
  const base = { version: "1.9.6", engine: { targets: { "linux-x64": ["old", SHA, 1] } }, gpu: { builtin: { "darwin-arm64": "metal" }, targets: {} } };
  const next = fillVoiceParts(base, [
    { name: "whisper-1.9.6-linux-x64.tar.gz", sha256: "b".repeat(64), size: 9e6 },
    { name: "whisper-1.9.6-linux-x64-vulkan.tar.gz", sha256: "c".repeat(64), size: 2e7 },
    { name: "whisper-1.9.6-linux-x64-cuda.tar.gz", sha256: "d".repeat(64), size: 4e8 },
  ]);
  assert.deepEqual(next.engine.targets["linux-x64"], ["whisper-1.9.6-linux-x64.tar.gz", "b".repeat(64), 9e6]);
  assert.deepEqual(next.gpu.targets["linux-x64"], { vulkan: ["whisper-1.9.6-linux-x64-vulkan.tar.gz", "c".repeat(64), 2e7], cuda: ["whisper-1.9.6-linux-x64-cuda.tar.gz", "d".repeat(64), 4e8] });
  assert.deepEqual(next.gpu.builtin, base.gpu.builtin, "остальное в таблице не меняется");
  assert.equal(base.engine.targets["linux-x64"][0], "old", "исходная таблица не тронута");
  assert.throws(() => fillVoiceParts(base, [{ name: "whisper-1.9.7-linux-x64.tar.gz", sha256: SHA, size: 1 }]), /версия/);
  assert.throws(() => fillVoiceParts(base, [{ name: "whisper-1.9.6-win32-x64-cuda.zip", sha256: SHA, size: 1 }]), /нет основной/);
  assert.throws(() => fillVoiceParts(base, [{ name: "evil.zip", sha256: SHA, size: 1 }]), /не архив/);
  assert.throws(() => fillVoiceParts(base, [{ name: "whisper-1.9.6-linux-x64.tar.gz", sha256: "xyz", size: 1 }]), /sha256/);
});
