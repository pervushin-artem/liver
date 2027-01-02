// Железо для локальных моделей (console-core/hardware.mjs): записанные выводы трёх систем
// (nvidia-smi, реестр, system_profiler, sysctl, /proc, /sys, cgroup, ldd) кормятся модулю
// через подстановки; зависшая и упавшая пробы; решения — бюджет, бэкенд, CUDA по драйверу и
// compute capability, выбор устройства. Плюс живой прогон на этой машине: только форма и время.
// Серийные номера и UUID в записях выдуманы или убраны.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { cudaFor, detectHardware, effectiveRam, GiB, listedDevice, memoryBudget, pickBackend, pickDevice } from "../console-core/hardware.mjs";
import {
  gpuFromRegistry, nvidiaDriverFromWindows, parseCpuinfo, parseLibc, parseNvidiaSmi, parseRegValues,
} from "../console-core/hardware-parse.mjs";

const MiB = 1024 ** 2;
const CLASS = "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}";
const SYS32 = "C:\\Windows\\System32";

/**
 * Подставная система. programs: «полный путь + аргументы» (или только путь) → ответ:
 * {code, stdout, stderr} | "hang" | Error. files: путь → текст. dirs: путь → имена.
 */
function fake({ platform, programs = {}, files = {}, dirs = {}, os = {}, env = {}, report = () => ({ header: {} }), statfs, timeoutMs = 300, totalTimeoutMs } = {}) {
  const calls = [];
  const known = (p) => Object.keys(programs).some((k) => k === p || k.startsWith(`${p} `));
  return {
    calls,
    options: {
      platform, env, report, timeoutMs, totalTimeoutMs,
      os: { totalmem: () => 16 * GiB, freemem: () => 8 * GiB, cpus: () => Array(8).fill({ model: "Test CPU" }), machine: () => "x86_64", release: () => "1.0", arch: () => "x64", ...os },
      exists: known,
      run: async (file, args) => {
        const key = `${file} ${args.join(" ")}`;
        calls.push(key);
        const answer = programs[key] ?? programs[file];
        if (answer === undefined) throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" });
        if (answer === "hang") return new Promise(() => {});
        if (answer instanceof Error) throw answer;
        return { code: 0, stdout: "", stderr: "", ...answer };
      },
      readFile: async (p) => {
        if (files[p] === "hang") return new Promise(() => {});
        if (files[p] == null) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
        return files[p];
      },
      readdir: async (p) => {
        if (!dirs[p]) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
        return dirs[p];
      },
      statfs: statfs ?? (async () => ({ bavail: 1000, bsize: 4096 * 1024, blocks: 4000 })),
      diskPath: "/data",
    },
  };
}

// --- записанные выводы Windows ----------------------------------------------------------

const SMI_QUERY = "--query-gpu=name,memory.total,memory.free,driver_version,compute_cap --format=csv,noheader,nounits";
const SMI_QUERY_OLD = "--query-gpu=name,memory.total,memory.free,driver_version --format=csv,noheader,nounits";

const regList = (...subkeys) => [
  CLASS, "    Class    REG_SZ    Display", "    ClassDesc    REG_SZ    @c_display.inf,%ClassDesc%;Display adapters", "",
  ...subkeys.map((s) => `${CLASS}\\${s}`), `${CLASS}\\Configuration`, `${CLASS}\\Properties`, "",
].join("\r\n");
const regKey = (sub, lines) => [`${CLASS}\\${sub}`, ...lines.map((l) => `    ${l}`), ""].join("\r\n");

const REG_INTEL_UHD = regKey("0000", [
  "HardwareInformation.MemorySize    REG_BINARY    00F0FF7F",
  "DriverDesc    REG_SZ    Intel(R) UHD Graphics 770",
  "ProviderName    REG_SZ    Intel Corporation",
  "DriverVersion    REG_SZ    32.0.101.7085",
  "MatchingDeviceId    REG_SZ    PCI\\VEN_8086&DEV_4680&SUBSYS_00000000",
]);
const REG_NVIDIA = regKey("0001", [
  "HardwareInformation.MemorySize    REG_DWORD    0xfff00000",
  "HardwareInformation.qwMemorySize    REG_QWORD    0x3faf00000",
  "ProviderName    REG_SZ    NVIDIA",
  "DriverVersion    REG_SZ    32.0.16.1714",
  "MatchingDeviceId    REG_SZ    pci\\ven_10de&dev_2c02",
  "DriverDesc    REG_SZ    NVIDIA GeForce RTX 5080",
]);
const REG_BASIC = regKey("0002", [
  "DriverDesc    REG_SZ    Microsoft Basic Display Adapter",
  "ProviderName    REG_SZ    Microsoft",
  "MatchingDeviceId    REG_SZ    ROOT\\BasicDisplay",
]);
const ps = (o) => ({ stdout: JSON.stringify(o) });
const PS_FILE = `${SYS32}\\WindowsPowerShell\\v1.0\\powershell.exe`;

test("Windows + NVIDIA: nvidia-smi главнее реестра, встроенная Intel помечена, CUDA 13 — ускорение поверх Vulkan", async () => {
  const sys = fake({
    platform: "win32",
    env: { SystemRoot: "C:\\Windows", PROCESSOR_ARCHITECTURE: "AMD64", PATH: ".;relative\\bin;C:\\Tools" },
    os: { totalmem: () => 32 * GiB, machine: () => "x86_64", cpus: () => Array(20).fill({ model: "Test Core i7 " }) },
    programs: {
      [`${SYS32}\\nvidia-smi.exe ${SMI_QUERY}`]: { stdout: "NVIDIA GeForce RTX 5080, 16303, 14210, 617.14, 12.0\r\n" },
      [`${SYS32}\\reg.exe query HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}`]: { stdout: regList("0000", "0001", "0002") },
      [`${SYS32}\\reg.exe query ${CLASS}\\0000`]: { stdout: REG_INTEL_UHD },
      [`${SYS32}\\reg.exe query ${CLASS}\\0001`]: { stdout: REG_NVIDIA },
      [`${SYS32}\\reg.exe query ${CLASS}\\0002`]: { stdout: REG_BASIC },
      [PS_FILE]: ps({ cores: 12, logical: 20, battery: [], avx2: true, avx512: false, neon: false }),
    },
  });
  const hw = await detectHardware(sys.options);
  assert.deepEqual(hw.notes, []);
  assert.equal(hw.cpu.arch, "x64");
  assert.equal(hw.cpu.translated, false);
  assert.equal(hw.cpu.model, "Test Core i7");
  assert.deepEqual([hw.cpu.physicalCores, hw.cpu.logicalCores, hw.cpu.avx2, hw.cpu.avx512], [12, 20, true, false]);
  assert.deepEqual(hw.power, { onBattery: false, batteryPercent: null });
  assert.deepEqual(hw.gpus.map((g) => [g.vendor, g.name, g.integrated, g.source]), [
    ["nvidia", "NVIDIA GeForce RTX 5080", false, "nvidia-smi"],
    ["intel", "Intel(R) UHD Graphics 770", true, "registry"],
  ], "NVIDIA из реестра заменена записью nvidia-smi; базовый адаптер Microsoft пропущен");
  assert.equal(hw.gpus[0].vramBytes, 16303 * MiB);
  assert.equal(hw.gpus[0].computeCap, "12.0");
  assert.ok(!sys.calls.some((c) => c.startsWith("relative") || c.startsWith(".")), "из относительных каталогов PATH не запускаем");
  assert.ok(sys.calls.every((c) => /^[A-Z]:\\/.test(c)), "все программы — полным путём");
  assert.deepEqual(hw.disk, { freeBytes: 1000 * 4096 * 1024, totalBytes: 4000 * 4096 * 1024 });

  const choice = pickBackend(hw);
  assert.equal(choice.backend, "vulkan");
  assert.deepEqual(choice.acceleration, { backend: "cuda", cuda: "13" });
  assert.equal(choice.device.name, "NVIDIA GeForce RTX 5080");
  const budget = memoryBudget(hw);
  assert.equal(budget.kind, "gpu");
  assert.equal(budget.bytes, Math.floor(16303 * MiB * 0.8 - 0.5 * GiB));
  assert.equal(budget.freeBytes, 14210 * MiB);
});

test("Windows: nvidia-smi из папки NVSMI; старый драйвер без compute_cap — повтор без поля и заметка", async () => {
  const smi = "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe";
  const sys = fake({
    platform: "win32",
    env: { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" },
    programs: {
      [`${smi} ${SMI_QUERY}`]: { code: 2, stdout: 'Field "compute_cap" is not a valid field to query.\r\n' },
      [`${smi} ${SMI_QUERY_OLD}`]: { stdout: "NVIDIA GeForce GTX 1080, 8192, 7000, 472.12\r\n" },
      [PS_FILE]: ps({ cores: 4, battery: [] }),
    },
  });
  const hw = await detectHardware(sys.options);
  assert.equal(hw.gpus[0].computeCap, null);
  assert.equal(hw.gpus[0].driver, "472.12");
  assert.ok(hw.notes.some((n) => n.probe === "nvidia-smi" && /compute_cap/.test(n.message)));
  assert.ok(hw.notes.some((n) => n.probe === "registry"), "реестр не ответил — заметка, не исключение");
  const choice = pickBackend(hw);
  assert.equal(choice.backend, "vulkan");
  assert.equal(choice.acceleration, null);
  assert.deepEqual(choice.advice, ["update_driver"]);
});

test("Windows только со встроенной видеокартой (реестр): бюджет процессора, батарея", async () => {
  const sys = fake({
    platform: "win32",
    env: { SystemRoot: "C:\\Windows", PROCESSOR_ARCHITECTURE: "AMD64" },
    os: { totalmem: () => 16 * GiB },
    programs: {
      [`${SYS32}\\reg.exe query HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}`]: { stdout: regList("0000") },
      [`${SYS32}\\reg.exe query ${CLASS}\\0000`]: { stdout: regKey("0000", [
        "HardwareInformation.MemorySize    REG_BINARY    00000080",
        "DriverDesc    REG_SZ    Intel(R) Iris(R) Xe Graphics",
        "ProviderName    REG_SZ    Intel Corporation",
        "DriverVersion    REG_SZ    31.0.101.5592",
        "MatchingDeviceId    REG_SZ    PCI\\VEN_8086&DEV_9A49",
      ]) },
      [PS_FILE]: ps({ cores: 4, logical: 8, battery: [{ percent: 64, status: 1 }], avx2: true, avx512: false, neon: false }),
    },
  });
  const hw = await detectHardware(sys.options);
  assert.equal(hw.gpus.length, 1);
  assert.equal(hw.gpus[0].vramBytes, 0x80000000, "MemorySize REG_BINARY — little-endian");
  assert.equal(hw.gpus[0].integrated, true);
  assert.deepEqual(hw.power, { onBattery: true, batteryPercent: 64 });
  assert.ok(!hw.notes.some((n) => n.probe === "nvidia-smi"), "нет nvidia-smi — не ошибка");
  assert.equal(pickDevice(hw), null, "встроенная не выбирается");
  const choice = pickBackend(hw);
  assert.equal(choice.backend, "cpu");
  assert.equal(memoryBudget(hw).kind, "cpu");
  assert.equal(memoryBudget(hw).bytes, 8 * GiB, "min(16×0.5, 16−8)");
});

test("Windows на ARM с x64-Node: настоящая архитектура arm64, эмуляция видна, Adreno встроенная", async () => {
  const sys = fake({
    platform: "win32",
    env: { SystemRoot: "C:\\Windows", PROCESSOR_ARCHITECTURE: "AMD64", PROCESSOR_IDENTIFIER: "ARMv8 (64-bit) Family 8 Model 1 Revision 201, Qualcomm Technologies Inc" },
    os: { arch: () => "x64", machine: () => "x86_64", cpus: () => Array(12).fill({ model: "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU" }), totalmem: () => 32 * GiB },
    programs: {
      [`${SYS32}\\reg.exe query HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}`]: { stdout: regList("0000") },
      [`${SYS32}\\reg.exe query ${CLASS}\\0000`]: { stdout: regKey("0000", [
        "DriverDesc    REG_SZ    Qualcomm(R) Adreno(TM) X1-85 GPU",
        "ProviderName    REG_SZ    Qualcomm Technologies, Inc.",
        "DriverVersion    REG_SZ    31.0.1960.0",
        "MatchingDeviceId    REG_SZ    ACPI\\VEN_QCOM&DEV_0C36",
      ]) },
      [PS_FILE]: ps({ cores: 12, logical: 12, battery: [{ percent: 90, status: 2 }], avx2: false, avx512: false, neon: true }),
    },
  });
  const hw = await detectHardware(sys.options);
  assert.equal(hw.cpu.arch, "arm64");
  assert.equal(hw.cpu.nodeArch, "x64");
  assert.equal(hw.cpu.translated, true);
  assert.equal(hw.cpu.neon, true);
  assert.deepEqual(hw.gpus.map((g) => [g.vendor, g.integrated]), [["qualcomm", true]]);
  assert.deepEqual(hw.power, { onBattery: false, batteryPercent: 90 });
  const choice = pickBackend(hw);
  assert.equal(choice.backend, "cpu", "под win32-arm64 — сборка для процессора");
  assert.equal(choice.available, true);
});

// --- записанные выводы macOS ---------------------------------------------------------------

function mac({ nodeArch, sysctl, profiler, vmStat = VM_STAT, pmset = PMSET_AC }) {
  const programs = {
    "/usr/bin/sw_vers -productVersion": { stdout: "15.2\n" },
    "/usr/bin/vm_stat": { stdout: vmStat },
    "/usr/sbin/system_profiler SPDisplaysDataType -json": { stdout: JSON.stringify(profiler) },
    "/usr/bin/pmset -g batt": { stdout: pmset },
  };
  for (const [k, v] of Object.entries(sysctl)) programs[`/usr/sbin/sysctl -n ${k}`] = v == null ? { code: 1, stderr: `sysctl: unknown oid '${k}'` } : { stdout: `${v}\n` };
  return fake({ platform: "darwin", os: { arch: () => nodeArch, machine: () => (nodeArch === "arm64" ? "arm64" : "x86_64"), totalmem: () => 1 }, programs });
}
const VM_STAT = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               100000.\nPages active:                             500000.\nPages inactive:                           200000.\nPages speculative:                         50000.\n";
const PMSET_AC = "Now drawing from 'AC Power'\n";
const PMSET_BATT = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234567)\t77%; discharging; 4:12 remaining present: true\n";
const APPLE_PROFILER = { SPDisplaysDataType: [{ _name: "kHW_AppleM2ProItem", sppci_model: "Apple M2 Pro", sppci_cores: "19", spdisplays_vendor: "sppci_vendor_Apple", sppci_device_type: "spdisplays_gpu", spdisplays_mtlgpufamilysupport: "spdisplays_metal3" }] };
const APPLE_SYSCTL = { "hw.physicalcpu": 12, "hw.logicalcpu": 12, "hw.memsize": 32 * GiB, "machdep.cpu.brand_string": "Apple M2 Pro", "sysctl.proc_translated": 0, "hw.optional.arm64": 1, "hw.optional.avx2_0": null, "hw.optional.avx512f": null, "hw.optional.neon": 1 };

test("macOS Apple Silicon: общая память, Metal, бюджет RAM×0.5, батарея из pmset", async () => {
  const sys = mac({ nodeArch: "arm64", sysctl: APPLE_SYSCTL, profiler: APPLE_PROFILER, pmset: PMSET_BATT });
  const hw = await detectHardware(sys.options);
  assert.deepEqual(hw.notes, []);
  assert.deepEqual([hw.cpu.arch, hw.cpu.translated, hw.cpu.neon, hw.cpu.physicalCores], ["arm64", false, true, 12]);
  assert.equal(hw.osVersion, "15.2");
  assert.equal(hw.memory.totalBytes, 32 * GiB);
  assert.equal(hw.memory.availableBytes, (100000 + 200000 + 50000) * 16384);
  assert.deepEqual(hw.gpus.map((g) => [g.vendor, g.name, g.unifiedMemory, g.integrated, g.vramBytes]), [["apple", "Apple M2 Pro", true, true, null]]);
  assert.deepEqual(hw.power, { onBattery: true, batteryPercent: 77 });
  assert.ok(!JSON.stringify(hw).includes("1234567"), "id батареи не попадает в вывод");
  const choice = pickBackend(hw);
  assert.equal(choice.backend, "metal");
  assert.equal(choice.device.vendor, "apple");
  assert.deepEqual([memoryBudget(hw).kind, memoryBudget(hw).bytes], ["apple", 16 * GiB]);
});

test("macOS под Rosetta: Node x64, но машина arm64 — Metal", async () => {
  const sys = mac({ nodeArch: "x64", sysctl: { ...APPLE_SYSCTL, "sysctl.proc_translated": 1 }, profiler: APPLE_PROFILER });
  const hw = await detectHardware(sys.options);
  assert.deepEqual([hw.cpu.arch, hw.cpu.nodeArch, hw.cpu.translated], ["arm64", "x64", true]);
  assert.equal(pickBackend(hw).backend, "metal");
});

test("Intel Mac: локальная модель недоступна с причиной; видеопамять AMD и общая у Intel", async () => {
  const sys = mac({
    nodeArch: "x64",
    sysctl: { "hw.physicalcpu": 6, "hw.logicalcpu": 12, "hw.memsize": 16 * GiB, "machdep.cpu.brand_string": "Intel(R) Core(TM) i7-9750H CPU @ 2.60GHz", "sysctl.proc_translated": null, "hw.optional.arm64": null, "hw.optional.avx2_0": 1, "hw.optional.avx512f": 0, "hw.optional.neon": null },
    profiler: { SPDisplaysDataType: [
      { _name: "Intel UHD Graphics 630", sppci_model: "Intel UHD Graphics 630", spdisplays_vendor: "Intel", spdisplays_vram_shared: "1536 MB" },
      { _name: "AMD Radeon Pro 5500M", sppci_model: "AMD Radeon Pro 5500M", spdisplays_vendor: "sppci_vendor_amd", spdisplays_vram: "8 GB" },
    ] },
  });
  const hw = await detectHardware(sys.options);
  assert.deepEqual([hw.cpu.arch, hw.cpu.translated, hw.cpu.avx2, hw.cpu.avx512], ["x64", false, true, false]);
  assert.deepEqual(hw.gpus.map((g) => [g.vendor, g.integrated, g.vramBytes]), [["intel", true, 1536 * MiB], ["amd", false, 8 * GiB]]);
  const choice = pickBackend(hw);
  assert.deepEqual([choice.backend, choice.available, choice.reason], [null, false, "intel_mac"]);
});

// --- записанные выводы Linux ----------------------------------------------------------------

const CPUINFO_X86 = [0, 1, 2, 3].map((i) => `processor\t: ${i}\nvendor_id\t: GenuineIntel\nmodel name\t: Test Xeon\nphysical id\t: 0\ncore id\t\t: ${i % 2}\nflags\t\t: fpu sse2 avx avx2 fma\n`).join("\n");
const MEMINFO = (totalKb, availKb) => `MemTotal:       ${totalKb} kB\nMemFree:         1000 kB\nMemAvailable:   ${availKb} kB\n`;

function linux({ files = {}, dirs = {}, programs = {}, report, env = { PATH: "/usr/local/bin:/usr/bin:/bin" }, machine = "x86_64", release = "6.8.0-generic" } = {}) {
  return fake({
    platform: "linux", env, report, os: { machine: () => machine, release: () => release, arch: () => (machine === "aarch64" ? "arm64" : "x64"), totalmem: () => 1 },
    files: { "/proc/cpuinfo": CPUINFO_X86, "/proc/meminfo": MEMINFO(64 * 1024 * 1024, 48 * 1024 * 1024), "/proc/self/cgroup": "0::/user.slice/user-1000.slice/session-2.scope\n", ...files },
    dirs, programs,
  });
}
const glibc = (v) => () => ({ header: { glibcVersionRuntime: v } });

test("Linux NVIDIA: nvidia-smi из PATH, glibc из отчёта Node, без предела cgroup, физические ядра по core id", async () => {
  const sys = linux({
    report: glibc("2.39"),
    dirs: { "/sys/class/drm": ["card0", "card0-DP-1", "renderD128", "version"] },
    files: { "/sys/class/drm/card0/device/vendor": "0x10de\n", "/sys/class/drm/card0/device/device": "0x2684\n", "/sys/class/drm/card0/device/uevent": "DRIVER=nvidia\n", "/sys/fs/cgroup/memory.max": "max\n" },
    programs: { [`/usr/bin/nvidia-smi ${SMI_QUERY}`]: { stdout: "NVIDIA GeForce RTX 4090, 24564, 23000, 580.95.05, 8.9\n" } },
  });
  const hw = await detectHardware(sys.options);
  assert.deepEqual(hw.notes, []);
  assert.deepEqual([hw.cpu.model, hw.cpu.physicalCores, hw.cpu.avx2, hw.cpu.avx512], ["Test Xeon", 2, true, false]);
  assert.deepEqual([hw.memory.totalBytes, hw.memory.availableBytes, hw.memory.limitBytes], [64 * GiB, 48 * GiB, null]);
  assert.deepEqual(hw.libc, { family: "glibc", version: "2.39" });
  assert.deepEqual(hw.gpus.map((g) => [g.vendor, g.name, g.driver, g.computeCap]), [["nvidia", "NVIDIA GeForce RTX 4090", "580.95.05", "8.9"]]);
  const choice = pickBackend(hw);
  assert.deepEqual([choice.backend, choice.acceleration], ["vulkan", { backend: "cuda", cuda: "13" }]);
  // Та же машина со старой glibc: CUDA-сборке нужна 2.39, Vulkan остаётся.
  const old = pickBackend({ ...hw, libc: { family: "glibc", version: "2.36" } });
  assert.deepEqual([old.backend, old.acceleration, old.advice], ["vulkan", null, []]);
  assert.deepEqual(pickBackend({ ...hw, libc: { family: "glibc", version: "2.31" } }).reason, "glibc_too_old");
});

test("Linux AMD (sysfs): видеопамять из mem_info_vram_total, имя от rocm-smi, встроенная Intel — мимо, Vulkan без CUDA", async () => {
  const sys = linux({
    report: glibc("2.39"),
    dirs: { "/sys/class/drm": ["card1", "card0"] },
    files: {
      "/sys/class/drm/card0/device/vendor": "0x8086\n", "/sys/class/drm/card0/device/device": "0x4680\n", "/sys/class/drm/card0/device/uevent": "DRIVER=i915\n",
      "/sys/class/drm/card1/device/vendor": "0x1002\n", "/sys/class/drm/card1/device/device": "0x744c\n", "/sys/class/drm/card1/device/uevent": "DRIVER=amdgpu\nPCI_ID=1002:744C\n",
      "/sys/class/drm/card1/device/mem_info_vram_total": `${20 * GiB}\n`, "/sys/class/drm/card1/device/mem_info_vram_used": `${1 * GiB}\n`,
    },
    programs: { "/opt/rocm/bin/rocm-smi --showproductname --showmeminfo vram --json": { stdout: JSON.stringify({ card1: { "Card Series": "Radeon RX 7900 XT", "VRAM Total Memory (B)": String(20 * GiB) } }) } },
  });
  const hw = await detectHardware(sys.options);
  assert.deepEqual(hw.gpus.map((g) => [g.vendor, g.name, g.integrated, g.vramBytes, g.vramFreeBytes, g.driver]), [
    ["intel", "INTEL [4680]", true, null, null, "i915"],
    ["amd", "Radeon RX 7900 XT", false, 20 * GiB, 19 * GiB, "amdgpu"],
  ]);
  assert.ok(!sys.calls.some((c) => c.includes("nvidia-smi")), "без карты NVIDIA nvidia-smi не ищем");
  const choice = pickBackend(hw);
  assert.deepEqual([choice.backend, choice.acceleration, choice.device.vendor], ["vulkan", null, "amd"]);
  assert.equal(memoryBudget(hw).bytes, Math.floor(20 * GiB * 0.8 - 0.5 * GiB));
  // APU: малая «видеопамять» — встроенная, бюджет процессора.
  const apu = linux({ report: glibc("2.39"), dirs: { "/sys/class/drm": ["card0"] }, files: { "/sys/class/drm/card0/device/vendor": "0x1002", "/sys/class/drm/card0/device/mem_info_vram_total": String(512 * MiB) } });
  const apuHw = await detectHardware(apu.options);
  assert.equal(apuHw.gpus[0].integrated, true);
  assert.equal(pickBackend(apuHw).backend, "cpu");
});

test("Linux в контейнере: предел cgroup v2 (и v1) задаёт память и бюджет, cpu.max — долю процессора", async () => {
  const v2 = linux({
    report: glibc("2.39"),
    files: { "/proc/self/cgroup": "0::/\n", "/sys/fs/cgroup/memory.max": `${12 * GiB}\n`, "/sys/fs/cgroup/memory.current": `${2 * GiB}\n`, "/sys/fs/cgroup/cpu.max": "200000 100000\n" },
  });
  const hw = await detectHardware(v2.options);
  assert.deepEqual([hw.memory.totalBytes, hw.memory.limitBytes, hw.memory.availableBytes], [64 * GiB, 12 * GiB, 10 * GiB]);
  assert.equal(hw.cpu.cpuLimit, 2);
  assert.equal(effectiveRam(hw), 12 * GiB);
  assert.deepEqual([memoryBudget(hw).kind, memoryBudget(hw).bytes], ["cpu", 4 * GiB], "min(12×0.5, 12−8)");
  assert.equal(hw.memory.limitUsedBytes, undefined, "служебное поле не выходит наружу");

  // Вложенная группа: действует наименьший предел по пути к корню.
  const nested = linux({ report: glibc("2.39"), files: { "/proc/self/cgroup": "0::/a/b\n", "/sys/fs/cgroup/a/b/memory.max": "max\n", "/sys/fs/cgroup/a/memory.max": `${6 * GiB}\n`, "/sys/fs/cgroup/memory.max": `${30 * GiB}\n` } });
  assert.equal((await detectHardware(nested.options)).memory.limitBytes, 6 * GiB);

  const v1 = linux({
    report: glibc("2.35"),
    files: { "/proc/self/cgroup": "12:cpu,cpuacct:/docker/abc\n4:memory:/docker/abc\n", "/sys/fs/cgroup/memory/memory.limit_in_bytes": `${8 * GiB}\n`, "/sys/fs/cgroup/memory/memory.usage_in_bytes": `${7 * GiB}\n` },
  });
  const hw1 = await detectHardware(v1.options);
  assert.deepEqual([hw1.memory.limitBytes, hw1.memory.availableBytes], [8 * GiB, 1 * GiB]);
  assert.equal(memoryBudget(hw1).bytes, 0, "8 ГБ: min(4, 0) — на процессоре модели нет места");

  const unlimited = linux({ report: glibc("2.39"), files: { "/proc/self/cgroup": "4:memory:/\n", "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n" } });
  assert.equal((await detectHardware(unlimited.options)).memory.limitBytes, null, "v1 «без предела» — огромное число");
});

test("Linux musl: libc по ldd (вывод в stderr, код 1) — локальная модель недоступна", async () => {
  const sys = linux({
    report: () => ({ header: {} }),
    programs: { "/usr/bin/ldd --version": { code: 1, stderr: "musl libc (x86_64)\nVersion 1.2.5\nDynamic Program Loader\n" } },
  });
  const hw = await detectHardware(sys.options);
  assert.deepEqual(hw.libc, { family: "musl", version: "1.2.5" });
  assert.deepEqual([pickBackend(hw).backend, pickBackend(hw).reason], [null, "musl"]);
  // Без ldd — по загрузчику в /lib.
  const bare = linux({ report: () => ({ header: {} }), dirs: { "/lib": ["ld-musl-aarch64.so.1", "libc.musl-aarch64.so.1"] }, machine: "aarch64" });
  const hw2 = await detectHardware(bare.options);
  assert.deepEqual(hw2.libc, { family: "musl", version: null });
  assert.deepEqual([hw2.cpu.arch, hw2.cpu.neon], ["arm64", true]);
});

test("Linux WSL: nvidia-smi из /usr/lib/wsl/lib без /sys/class/drm", async () => {
  const sys = linux({
    report: glibc("2.39"), release: "5.15.167.4-microsoft-standard-WSL2", env: { PATH: "/usr/bin" },
    programs: { [`/usr/lib/wsl/lib/nvidia-smi ${SMI_QUERY}`]: { stdout: "NVIDIA GeForce RTX 3060, 12288, 11000, 566.36, 8.6\n" } },
  });
  const hw = await detectHardware(sys.options);
  assert.equal(hw.wsl, true);
  assert.equal(hw.gpus[0].name, "NVIDIA GeForce RTX 3060");
  assert.deepEqual(pickBackend(hw).acceleration, { backend: "cuda", cuda: "12" }, "566 < 580 — линия CUDA 12");
});

// --- зависшие и упавшие пробы --------------------------------------------------------------

test("зависшая проба: предел времени соблюдён, поле null, заметка; остальное найдено", async () => {
  const sys = fake({
    platform: "win32", timeoutMs: 200,
    env: { SystemRoot: "C:\\Windows" },
    programs: {
      [`${SYS32}\\nvidia-smi.exe ${SMI_QUERY}`]: "hang",
      [`${SYS32}\\reg.exe query HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}`]: { stdout: regList("0001") },
      [`${SYS32}\\reg.exe query ${CLASS}\\0001`]: { stdout: REG_NVIDIA },
      [PS_FILE]: "hang",
    },
  });
  const started = Date.now();
  const hw = await detectHardware(sys.options);
  assert.ok(Date.now() - started < 1500, `${Date.now() - started} ms`);
  assert.ok(hw.notes.some((n) => n.probe === "nvidia-smi" && /timeout/.test(n.message)));
  assert.ok(hw.notes.some((n) => n.probe === "powershell" && /timeout/.test(n.message)));
  assert.equal(hw.cpu.physicalCores, null);
  assert.deepEqual(hw.gpus.map((g) => [g.name, g.driver, g.vramBytes, g.source]), [["NVIDIA GeForce RTX 5080", "617.14", 0x3faf00000, "registry"]], "NVIDIA из реестра, драйвер переведён в номер NVIDIA");
  assert.deepEqual(pickBackend(hw).acceleration, { backend: "cuda", cuda: "12" }, "без compute_cap — только CUDA, что подходит всем картам, не 13");
});

test("общий предел: даже если все пробы висят дольше, ответ приходит вовремя и не меняется потом", async () => {
  const sys = linux({ files: { "/proc/cpuinfo": "hang", "/proc/meminfo": "hang", "/proc/self/cgroup": "hang" } });
  Object.assign(sys.options, { timeoutMs: 5000, totalTimeoutMs: 250, statfs: () => new Promise(() => {}), report: () => { throw new Error("no report"); } });
  const started = Date.now();
  const hw = await detectHardware(sys.options);
  assert.ok(Date.now() - started < 1500, `${Date.now() - started} ms`);
  assert.ok(hw.notes.some((n) => n.probe === "detect"));
  assert.equal(hw.disk, null);
});

test("упавшая проба: null и заметка, detectHardware не бросает", async () => {
  const sys = fake({ platform: "win32", env: { SystemRoot: "C:\\Windows" }, programs: { [PS_FILE]: new Error("spawn EACCES") }, statfs: async () => { throw new Error("EPERM"); } });
  const hw = await detectHardware(sys.options);
  assert.equal(hw.cpu.physicalCores, null);
  assert.equal(hw.disk, null);
  assert.ok(hw.notes.some((n) => n.probe === "powershell" && /EACCES/.test(n.message)));
  assert.ok(hw.notes.some((n) => n.probe === "disk"));
  // Неразборчивый вывод — тоже заметка, а не исключение.
  const garbled = fake({ platform: "win32", env: { SystemRoot: "C:\\Windows" }, programs: { [PS_FILE]: { stdout: "not json" } } });
  assert.ok((await detectHardware(garbled.options)).notes.some((n) => n.probe === "powershell"));
  const bsd = await detectHardware({ ...fake({ platform: "freebsd" }).options });
  assert.ok(bsd.notes.some((n) => n.probe === "platform"));
  assert.equal(pickBackend(bsd).reason, "unsupported_platform");
});

// --- решения ---------------------------------------------------------------------------------

const nv = (driver, computeCap, vramMiB = 8192) => ({ vendor: "nvidia", name: "NVIDIA Test", driver, computeCap, vramBytes: vramMiB * MiB, integrated: false });

test("CUDA по драйверу и compute capability: ≥580 и cc≥7.5 → 13; ≥550 → 12 (сборки 12.4 и 12.8); иначе — совет обновить драйвер", () => {
  const cases = [
    [["617.14", "12.0", "win32"], "13"],
    [["580.00", "7.5", "win32"], "13"],
    [["580.95.05", "7.0", "linux"], "12"],
    [["590.10", "6.1", "win32"], "12"],
    [["579.99", "8.6", "win32"], "12"],
    [["550.54", "8.6", "linux"], "12"],
    [["549.99", "8.6", "win32"], null],
    [["472.12", null, "win32"], null],
    [["600.10", null, "win32"], "12"],
    [["550.10", "3.5", "win32"], null],
  ];
  for (const [[driver, cc, platform], want] of cases) {
    assert.equal(cudaFor(nv(driver, cc), platform, { family: "glibc", version: "2.39" }).cuda, want, `${driver} cc ${cc} ${platform}`);
  }
  assert.equal(cudaFor(nv(null, "8.6"), "win32").reason, "driver_unknown");
  assert.equal(cudaFor({ vendor: "amd" }, "linux").reason, "not_nvidia");
  const hw = (driver, cc) => ({ platform: "win32", cpu: { arch: "x64" }, memory: { totalBytes: 32 * GiB }, gpus: [nv(driver, cc)] });
  assert.deepEqual(pickBackend(hw("545.84", "8.6")).advice, ["update_driver"]);
  assert.deepEqual(pickBackend(hw("617.14", "12.0")).advice, []);
  // Почему CUDA не подходит — причиной, которую страница называет словами; старой видеокарте драйвер не поможет.
  assert.equal(cudaFor(nv("580.10", "3.5"), "win32").reason, "gpu_too_old");
  assert.deepEqual([pickBackend(hw("550.10", "3.5")).accelerationReason, pickBackend(hw("550.10", "3.5")).advice], ["gpu_too_old", []]);
  assert.equal(pickBackend(hw("545.84", "8.6")).accelerationReason, "driver_too_old");
  assert.equal(pickBackend(hw(null, "8.6")).accelerationReason, "driver_unknown");
  assert.equal(pickBackend(hw("617.14", "12.0")).accelerationReason, null);
  const linux = { ...hw("580.95", "8.9"), platform: "linux", libc: { family: "glibc", version: "2.36" } };
  assert.equal(pickBackend(linux).accelerationReason, "glibc_too_old");
});

test("выбор устройства: отдельная с наибольшей видеопамятью; встроенная с «большой» общей памятью — никогда", () => {
  const hw = { platform: "win32", cpu: { arch: "x64" }, memory: { totalBytes: 32 * GiB }, gpus: [
    { vendor: "intel", name: "Intel(R) UHD Graphics 770", vramBytes: 16270 * MiB, integrated: true },
    { vendor: "nvidia", name: "NVIDIA GeForce RTX 3060", vramBytes: 12 * GiB, integrated: false },
    { vendor: "amd", name: "AMD Radeon RX 7900 XTX", vramBytes: 24 * GiB, integrated: false },
  ] };
  assert.equal(pickDevice(hw).name, "AMD Radeon RX 7900 XTX");
  assert.equal(pickDevice(hw).index, 2);
  assert.equal(pickBackend(hw).acceleration, null, "CUDA только когда выбрана NVIDIA");
  assert.equal(pickDevice({ gpus: [] }), null);
  // Бюджет: VRAM×0.8 − 0.5 ГБ; маленькая карта — не меньше нуля.
  assert.equal(memoryBudget({ ...hw, gpus: [{ vendor: "nvidia", name: "x", vramBytes: 512 * MiB, integrated: false }] }).bytes, 0);
});

test("--device: по имени выбранной карты из --list-devices, а не по объёму (iGPU = Vulkan1 на машине спайка)", () => {
  const spike = "Available devices:\n  Vulkan0: NVIDIA GeForce RTX 5080 (16303 MiB, 15022 MiB free)\n  Vulkan1: Intel(R) UHD Graphics 770 (16270 MiB, 16270 MiB free)\n";
  const dGpu = { vendor: "nvidia", name: "NVIDIA GeForce RTX 5080" };
  assert.equal(listedDevice(spike, dGpu), "Vulkan0");
  const igpuFirst = "Available devices:\n  Vulkan0: Intel(R) UHD Graphics 770 (16270 MiB, 16270 MiB free)\n  Vulkan1: NVIDIA GeForce RTX 5080 (16303 MiB, 15022 MiB free)\n";
  assert.equal(listedDevice(igpuFirst, dGpu), "Vulkan1");
  assert.equal(listedDevice(igpuFirst, { vendor: "amd", name: "AMD Radeon RX 7900 XT" }), null, "не нашли — не угадываем");
  assert.equal(listedDevice("  CUDA0: NVIDIA GeForce RTX 5080 (16303 MiB, 15022 MiB free)\n", dGpu, { prefix: "CUDA" }), "CUDA0");
});

test("разборщики: реестр, nvidia-smi с [N/A], cpuinfo ARM, ldd glibc", () => {
  assert.equal(nvidiaDriverFromWindows("32.0.16.1714"), "617.14");
  assert.equal(nvidiaDriverFromWindows("31.0.15.5244"), "552.44");
  assert.equal(nvidiaDriverFromWindows("x"), null);
  const values = parseRegValues("    HardwareInformation.qwMemorySize    REG_QWORD    0x200000000\r\n    DriverDesc    REG_SZ    NVIDIA RTX A2000\r\n    MatchingDeviceId    REG_SZ    PCI\\VEN_10DE&DEV_2531\r\n    Empty    REG_SZ\r\n");
  assert.equal(values["HardwareInformation.qwMemorySize"], 8 * GiB);
  assert.equal(gpuFromRegistry(values).vramBytes, 8 * GiB);
  assert.equal(gpuFromRegistry({ MatchingDeviceId: "ROOT\\DisplayLink", DriverDesc: "Virtual" }), null);
  assert.deepEqual(parseNvidiaSmi("Tesla T4, [N/A], [N/A], 535.104.05, 7.5\n").map((g) => [g.vramBytes, g.driver]), [[null, "535.104.05"]]);
  const arm = parseCpuinfo("processor\t: 0\nBogoMIPS\t: 50.00\nFeatures\t: fp asimd evtstrm aes\n\nprocessor\t: 1\nFeatures\t: fp asimd\n");
  assert.deepEqual([arm.neon, arm.avx2, arm.physicalCores], [true, false, null]);
  assert.deepEqual(parseLibc("ldd (Ubuntu GLIBC 2.39-0ubuntu8.4) 2.39\nCopyright (C) 2024 Free Software Foundation, Inc.\n"), { family: "glibc", version: "2.39" });
  assert.deepEqual(parseLibc("glibc 2.36\n"), { family: "glibc", version: "2.36" });
  assert.equal(parseLibc("something else"), null);
});

// --- живой прогон ------------------------------------------------------------------------------

test("живой прогон на этой машине: форма и время (CI без видеокарты на трёх системах)", { timeout: 60_000 }, async () => {
  const started = Date.now();
  const hw = await detectHardware();
  assert.ok(Date.now() - started < 25_000, `${Date.now() - started} ms`);
  assert.equal(hw.platform, process.platform);
  assert.ok(["x64", "arm64"].includes(hw.cpu.arch), hw.cpu.arch);
  assert.ok(hw.cpu.logicalCores > 0);
  assert.ok(hw.memory.totalBytes > GiB);
  assert.ok(Array.isArray(hw.gpus) && Array.isArray(hw.notes));
  for (const g of hw.gpus) assert.equal(typeof g.integrated, "boolean");
  assert.ok(hw.disk === null || hw.disk.freeBytes >= 0);
  if (process.platform === "linux") assert.ok(hw.libc?.family, "libc на Linux определяется");
  const choice = pickBackend(hw);
  assert.ok(["vulkan", "metal", "cpu", null].includes(choice.backend));
  assert.ok(memoryBudget(hw, choice).bytes >= 0);

  // CLI для поддержки: JSON без домашнего каталога и имени пользователя.
  const out = execFileSync(process.execPath, [fileURLToPath(new URL("../console-core/hardware.mjs", import.meta.url)), "--json"], { windowsHide: true, encoding: "utf8", timeout: 50_000 });
  const parsed = JSON.parse(out);
  assert.deepEqual(Object.keys(parsed), ["hardware", "backend", "budget"]);
  assert.ok(!out.toLowerCase().includes(homedir().toLowerCase().replace(/\\/g, "\\\\")) && !out.toLowerCase().includes(homedir().toLowerCase()), "нет домашнего каталога");
  assert.doesNotMatch(out, /uuid|serial|GPU-[0-9a-f]{8}-/i);
});
