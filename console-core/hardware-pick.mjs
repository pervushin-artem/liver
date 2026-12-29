// Решения по найденному железу (hardware.mjs): сколько памяти у модели, какое устройство и
// бэкенд (Vulkan, CUDA, Metal, CPU) на какой цели, есть ли устройство в списке llama-server.
// Чистые функции: железо — данными detectHardware.

import { GiB, num } from "./hardware-parse.mjs";
import { isIntelMac, libcMatters } from "./platform/system.mjs";

// --- решения по найденному (чистые) ---------------------------------------------------

/** Память, которой хватает на модель: общий объём с учётом предела контейнера. */
export function effectiveRam(hw) {
  const total = hw?.memory?.totalBytes ?? null;
  const limit = hw?.memory?.limitBytes ?? null;
  if (total == null) return limit;
  return limit == null ? total : Math.min(total, limit);
}

/**
 * Отдельная видеокарта с наибольшей видеопамятью; на Apple Silicon — сама Apple GPU (общая
 * память). Встроенные не выбираются: их «видеопамять» — та же оперативная.
 */
export function pickDevice(hw) {
  const gpus = hw?.gpus ?? [];
  const discrete = gpus.map((g, index) => ({ ...g, index })).filter((g) => !g.integrated && g.vramBytes > 0)
    .sort((a, b) => b.vramBytes - a.vramBytes || (a.vendor === "nvidia" ? -1 : 0) - (b.vendor === "nvidia" ? -1 : 0));
  if (discrete.length) return discrete[0];
  const apple = gpus.findIndex((g) => g.vendor === "apple" && g.unifiedMemory);
  return apple >= 0 ? { ...gpus[apple], index: apple } : null;
}

/**
 * Какие сборки llama.cpp есть под цель «система-процессор», в порядке предпочтения. Сверяется с
 * закреплённой сборкой на этапе установки (tools/package-parts.json): здесь — только что
 * выбирать, а не откуда качать.
 */
export const TARGET_BACKENDS = {
  "win32-x64": ["vulkan", "cuda", "cpu"],
  "win32-arm64": ["cpu"],
  "linux-x64": ["vulkan", "cuda", "cpu"],
  "linux-arm64": ["cpu"],
  "darwin-arm64": ["metal"],
  "darwin-x64": [],
};

/**
 * CUDA — только «ускорение» поверх Vulkan, отдельным шагом (сборка 0,65–0,85 ГБ против 30 МБ).
 * Первая подходящая строка: драйвер не ниже minDriver (по системе) и compute capability не ниже
 * minCc. cuda — линия сборки, она же ключ каталога `cuda-<линия>` (local-models.json): у b13368
 * это 13.5 на обеих системах, 12.4 на Windows и 12.8 на Linux. Внутри линии CUDA работает и на
 * драйвере младшей версии той же линии (совместимость младших версий NVIDIA) — поэтому порог —
 * по линии: 580 для 13, 550 для 12. Не пошло на этом драйвере — проба и откат на Vulkan.
 */
export const CUDA_RUNTIMES = [
  { cuda: "13", minDriver: { win32: 580, linux: 580 }, minCc: 7.5 },
  { cuda: "12", minDriver: { win32: 550, linux: 550 }, minCc: 5.0 },
];
/** Ключ сборки CUDA в каталоге: cuda-13, cuda-12. */
export const cudaVariant = (cuda) => `cuda-${cuda}`;
export const MIN_GLIBC = { base: "2.35", cuda: "2.39" };

function versionAtLeast(have, need) {
  const a = String(have ?? "").split(".").map(Number);
  const b = String(need).split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** Подходящая CUDA для видеокарты NVIDIA или null с причиной. */
export function cudaFor(device, platform, libc) {
  if (device?.vendor !== "nvidia") return { cuda: null, reason: "not_nvidia" };
  const driver = num(String(device.driver ?? "").match(/^\d+(\.\d+)?/)?.[0]);
  const cc = num(device.computeCap);
  if (driver == null) return { cuda: null, reason: "driver_unknown" };
  // ?? null: система из отчёта о железе; пустая — не «эта машина» (значение по умолчанию).
  if (libcMatters(platform ?? null) && libc?.family === "glibc" && libc.version && !versionAtLeast(libc.version, MIN_GLIBC.cuda)) return { cuda: null, reason: "glibc_too_old" };
  // Видеокарта старше всех сборок CUDA (compute capability ниже порога любой линии) — драйвер не поможет.
  if (cc != null && cc < Math.min(...CUDA_RUNTIMES.map((row) => row.minCc))) return { cuda: null, reason: "gpu_too_old" };
  for (const row of CUDA_RUNTIMES) {
    const min = row.minDriver[platform];
    if (min == null || driver < min) continue;
    if (cc != null && cc < row.minCc) continue;
    if (cc == null && row.minCc > 5.0) continue; // без compute_cap — только то, что подходит всем
    return { cuda: row.cuda, reason: null };
  }
  return { cuda: null, reason: "driver_too_old" };
}

/**
 * Чем считать модель:
 *  backend — vulkan (по умолчанию на Windows и Linux с отдельной видеокартой), metal (Apple
 *  Silicon), cpu (нет отдельной видеокарты или нет GPU-сборки), null — недоступно (reason);
 *  acceleration — {backend: "cuda", cuda} как необязательный второй шаг, или null;
 *  accelerationReason — почему CUDA не подходит, когда видеокарта NVIDIA (cudaFor: driver_unknown,
 *  driver_too_old, gpu_too_old, glibc_too_old), иначе null — страница называет причину словами;
 *  advice — коды советов: update_driver.
 */
export function pickBackend(hw) {
  const platform = hw?.platform;
  const arch = hw?.cpu?.arch ?? hw?.cpu?.nodeArch;
  const device = pickDevice(hw);
  const result = { backend: null, available: false, reason: null, acceleration: null, accelerationReason: null, advice: [], device };
  const target = `${platform}-${arch}`;
  const builds = TARGET_BACKENDS[target];
  if (isIntelMac(platform ?? null, arch)) return { ...result, reason: "intel_mac" };
  if (!builds?.length) return { ...result, reason: "unsupported_platform" };
  if (libcMatters(platform ?? null)) {
    if (hw.libc?.family === "musl") return { ...result, reason: "musl" };
    if (hw.libc?.family === "glibc" && hw.libc.version && !versionAtLeast(hw.libc.version, MIN_GLIBC.base)) return { ...result, reason: "glibc_too_old" };
  }
  result.available = true;
  if (builds.includes("metal")) return { ...result, backend: "metal" };
  const gpuUsable = device && !device.integrated && device.vramBytes > 0;
  result.backend = gpuUsable && builds.includes("vulkan") ? "vulkan" : "cpu";
  if (gpuUsable && device.vendor === "nvidia" && builds.includes("cuda")) {
    const c = cudaFor(device, platform, hw.libc);
    if (c.cuda) result.acceleration = { backend: "cuda", cuda: c.cuda };
    else {
      result.accelerationReason = c.reason;
      if (c.reason === "driver_too_old") result.advice.push("update_driver");
    }
  }
  return result;
}

/**
 * Бюджет памяти под модель с запасом (PLAN 1.3):
 *  GPU — VRAM×0.8 − 0.5 ГБ (вся модель в видеопамяти); Apple — RAM×0.5; CPU — min(RAM×0.5, RAM − 8 ГБ).
 * Встроенная видеокарта — бюджет процессора. freeBytes — с чем сверить перед загрузкой.
 */
export function memoryBudget(hw, choice = pickBackend(hw)) {
  const ram = effectiveRam(hw) ?? 0;
  const cpuBytes = Math.max(0, Math.min(ram * 0.5, ram - 8 * GiB));
  const device = choice?.device;
  if (choice?.backend === "metal") return { kind: "apple", bytes: Math.floor(ram * 0.5), cpuBytes, freeBytes: hw?.memory?.availableBytes ?? null };
  if ((choice?.backend === "vulkan" || choice?.backend === "cuda") && device?.vramBytes > 0 && !device.integrated) {
    return { kind: "gpu", bytes: Math.max(0, Math.floor(device.vramBytes * 0.8 - 0.5 * GiB)), cpuBytes, freeBytes: device.vramFreeBytes ?? null };
  }
  return { kind: "cpu", bytes: Math.floor(cpuBytes), cpuBytes, freeBytes: hw?.memory?.availableBytes ?? null };
}

/** Разбор `llama-server --list-devices`: [{id: "Vulkan0", name, memoryMiB}]. */
export function parseListDevices(text) {
  return String(text ?? "").split(/\r?\n/).flatMap((line) => {
    const m = /^\s*([A-Za-z]+\d+):\s*(.+?)\s*\((\d+)\s*MiB/.exec(line);
    return m ? [{ id: m[1], name: m[2].trim(), memoryMiB: Number(m[3]) }] : [];
  });
}

const norm = (s) => String(s ?? "").toLowerCase().replace(/\((r|tm)\)|®|™/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Какой --device передать движку: устройство из --list-devices с именем выбранной видеокарты.
 * По объёму памяти не выбираем никогда: встроенная видеокарта показывает общую память (на машине
 * спайка Intel UHD 770 — 16270 MiB, больше дискретной) и стоит не первой. Не нашли — null.
 */
export function listedDevice(listText, device, { prefix = "Vulkan" } = {}) {
  if (!device?.name) return null;
  const want = norm(device.name).replace(/^(nvidia|amd|intel) /, "");
  const listed = parseListDevices(listText).filter((d) => d.id.startsWith(prefix));
  return listed.find((d) => norm(d.name).includes(want))?.id ?? null;
}

/** Одна ли это видеокарта по имени (без «(R)», «NVIDIA» и регистра): «NVIDIA GeForce RTX 5080» = «GeForce RTX 5080». */
export function sameGpuName(a, b) {
  const x = norm(a).replace(/^(nvidia|amd|intel) /, "");
  const y = norm(b).replace(/^(nvidia|amd|intel) /, "");
  return Boolean(x && y) && (x.includes(y) || y.includes(x));
}

