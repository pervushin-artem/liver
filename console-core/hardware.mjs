// Железо машины для локальных моделей (docs/АРХИТЕКТУРА.md, «Железо для локальных моделей»):
// процессор и его настоящая архитектура, память (с пределом контейнера), видеокарты и их
// память, libc на Linux, место на диске, батарея. Без нативных модулей, на трёх системах.
//
// Каждый доступ к системе подставляется (run, readFile, readdir, exists, statfs, os, report,
// env), поэтому тест кормит модуль записанными выводами любой системы на любой машине
// (tests/test-hardware.mjs). Каждая проба ограничена временем; упавшая или зависшая проба
// оставляет поле null и строку в notes[] — detectHardware не бросает и заканчивается за
// ограниченное время.
//
// Чистые решения по найденному — memoryBudget, pickBackend, pickDevice, listedDevice. Подбор
// модели (ярусы) — не здесь: ему нужно только то, что отдают эти функции.
//
// Для поддержки: `node console-core/hardware.mjs --json` печатает найденное и решения. В выводе
// нет серийных номеров, UUID видеокарт, имён пользователя и путей.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile as fsReadFile, readdir as fsReaddir, statfs as fsStatfs } from "node:fs/promises";
import * as nodeOs from "node:os";
import { posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { windowsProgram } from "./platform/exec-search.mjs"; // и не искать программы в текущей папке
import { windowsPowerShellEnv } from "./winps.mjs";

import { isMain } from "./platform/is-main.mjs";
export const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
export const PROBE_TIMEOUT_MS = 5000;
export const TOTAL_TIMEOUT_MS = 20000;
const MAX_OUTPUT = 4 * MiB;

// --- запуск программ ---------------------------------------------------------------

/**
 * Запуск программы по полному пути: {code, stdout, stderr}. Бросает, если программы нет.
 * По истечении времени ребёнок снимается, а ответ приходит сразу, не дожидаясь закрытия
 * потоков (их может держать внук).
 */
export function defaultRun(file, args = [], { timeoutMs = PROBE_TIMEOUT_MS, env } = {}) {
  return new Promise((ok, fail) => {
    let child;
    try {
      child = spawn(file, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) { fail(e); return; }
    const out = [];
    const err = [];
    let size = 0;
    let done = false;
    const finish = (fn) => { if (!done) { done = true; clearTimeout(timer); fn(); } };
    const collect = (into) => (chunk) => { size += chunk.length; if (size <= MAX_OUTPUT) into.push(chunk); };
    child.stdout.on("data", collect(out));
    child.stderr.on("data", collect(err));
    child.on("error", (e) => finish(() => fail(e)));
    child.on("close", (code) => finish(() => ok({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") })));
    const timer = setTimeout(() => finish(() => {
      try { child.kill("SIGKILL"); } catch { /* уже вышел */ }
      fail(Object.assign(new Error(`timeout after ${timeoutMs} ms`), { code: "ETIMEDOUT" }));
    }), timeoutMs);
  });
}

/** Промис с пределом времени: не успел — ошибка ETIMEDOUT. */
function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, fail) => { timer = setTimeout(() => fail(Object.assign(new Error(`${what}: timeout after ${ms} ms`), { code: "ETIMEDOUT" })), ms); }),
  ]);
}

/**
 * Где лежит программа: первый существующий из известных мест, затем каталоги PATH. Только
 * абсолютные каталоги PATH: «.» и относительные — та же подмена, что закрывает exec-search.
 */
export function findProgram(name, { platform = process.platform, env = process.env, exists = existsSync, extra = [] } = {}) {
  const path = platform === "win32" ? win32 : posix;
  const file = platform === "win32" && !/\.exe$/i.test(name) ? `${name}.exe` : name;
  const pathVar = platform === "win32" ? Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] : env.PATH;
  const dirs = [...extra, ...String(pathVar ?? "").split(platform === "win32" ? ";" : ":")]
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => d && path.isAbsolute(d));
  for (const dir of dirs) {
    const candidate = path.join(dir, file);
    try { if (exists(candidate)) return candidate; } catch { /* недоступно */ }
  }
  return null;
}

// --- разбор выводов (чистые функции, их проверяют записанные выводы) -------------------

const num = (v) => {
  const t = String(v ?? "").trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
const VENDOR_IDS = { "10de": "nvidia", "1002": "amd", "1022": "amd", "8086": "intel", "106b": "apple", "5143": "qualcomm", "qcom": "qualcomm", "1414": "microsoft" };

export function vendorOf(text) {
  const s = String(text ?? "").toLowerCase();
  const id = /(?:ven_|0x)([0-9a-z]{4})/.exec(s)?.[1];
  if (id && VENDOR_IDS[id]) return VENDOR_IDS[id];
  if (/nvidia|geforce|quadro|tesla/.test(s)) return "nvidia";
  if (/\bamd\b|radeon|\bati\b|advanced micro/.test(s)) return "amd";
  if (/intel/.test(s)) return "intel";
  if (/apple/.test(s)) return "apple";
  if (/qualcomm|adreno|snapdragon/.test(s)) return "qualcomm";
  if (/microsoft/.test(s)) return "microsoft";
  return "other";
}

/**
 * Встроенная ли видеокарта. Встроенная делит обычную память: для подбора она = процессор
 * (её «видеопамять» в Vulkan — это доля общей памяти, на машине спайка 16 ГБ у Intel UHD 770).
 */
export function isIntegrated({ vendor, name = "", vramBytes = null }) {
  if (vendor === "nvidia") return false;
  if (vendor === "apple" || vendor === "qualcomm" || vendor === "microsoft") return true;
  if (vendor === "intel") return !/\bArc\b.*\b[AB]\d{3}\b/i.test(name); // Arc A770, B580 — отдельные; Arc 140V — встроенная
  if (vendor === "amd") {
    if (/\bRX\b|Radeon Pro|FirePro|Instinct|Radeon VII|\bW\d{4}\b/i.test(name)) return false;
    if (/Radeon(\(TM\))? Graphics|Vega \d+|\b\d{3}M\b|\b8\d0S\b/i.test(name)) return true;
  }
  return !(vramBytes >= 2 * GiB);
}

function gpu(fields) {
  const g = {
    vendor: fields.vendor ?? "other",
    name: fields.name ?? null,
    vramBytes: fields.vramBytes ?? null,
    vramFreeBytes: fields.vramFreeBytes ?? null,
    driver: fields.driver ?? null,
    computeCap: fields.computeCap ?? null,
    integrated: false,
    unifiedMemory: Boolean(fields.unifiedMemory),
    source: fields.source,
  };
  g.integrated = fields.integrated ?? isIntegrated(g);
  return g;
}

/** nvidia-smi --query-gpu=name,memory.total,memory.free,driver_version[,compute_cap] --format=csv,noheader,nounits */
export function parseNvidiaSmi(text, { withCc = true } = {}) {
  const na = (v) => (v == null || /^\[?(N\/A|Not Supported|Unknown Error)\]?$/i.test(v.trim()) ? null : v.trim());
  return String(text ?? "").split(/\r?\n/).filter((l) => l.trim()).flatMap((line) => {
    const cols = line.split(",").map((c) => c.trim());
    if (cols.length < 4) return [];
    const [name, total, free, driver, cc] = cols.map(na);
    return [gpu({
      vendor: "nvidia", name, source: "nvidia-smi",
      vramBytes: num(total) != null ? num(total) * MiB : null,
      vramFreeBytes: num(free) != null ? num(free) * MiB : null,
      driver, computeCap: withCc ? cc : null,
    })];
  });
}

/** reg.exe query <ключ видеоадаптера>: значения одного подключа. */
export function parseRegValues(text) {
  const values = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = /^\s{2,}(\S.*?)\s{2,}(REG_\w+)\s{2,}(.*)$/.exec(line) ?? /^\s{2,}(\S.*?)\s{2,}(REG_\w+)\s*$/.exec(line);
    if (!m) continue;
    const [, name, type, raw = ""] = m;
    let value = raw.trim();
    if (type === "REG_DWORD" || type === "REG_QWORD") { try { value = Number(BigInt(value)); } catch { value = null; } }
    else if (type === "REG_BINARY") {
      // Little-endian число (HardwareInformation.MemorySize) или строка UTF-16 (AdapterString).
      const bytes = Buffer.from(value.replace(/[^0-9a-f]/gi, ""), "hex");
      value = { bytes };
    }
    values[name] = value;
  }
  return values;
}

/** Номер драйвера NVIDIA из версии Windows: 32.0.16.1714 → 617.14. */
export function nvidiaDriverFromWindows(version) {
  const m = /^\d+\.\d+\.(\d+)\.(\d+)$/.exec(String(version ?? "").trim());
  if (!m) return null;
  const digits = (m[1] + m[2].padStart(4, "0")).slice(-5);
  return `${Number(digits.slice(0, 3))}.${digits.slice(3)}`;
}

/** Видеоадаптер из значений реестра (класс Display). Виртуальные (ROOT\…) пропускаются. */
export function gpuFromRegistry(values) {
  const id = String(values.MatchingDeviceId ?? "");
  if (!/^(pci|acpi)\\/i.test(id)) return null;
  const name = typeof values.DriverDesc === "string" ? values.DriverDesc : null;
  const vendor = vendorOf(id) !== "other" ? vendorOf(id) : vendorOf(`${values.ProviderName ?? ""} ${name ?? ""}`);
  if (vendor === "microsoft") return null; // «Базовый видеоадаптер» — не устройство
  let vram = typeof values["HardwareInformation.qwMemorySize"] === "number" ? values["HardwareInformation.qwMemorySize"] : null;
  if (vram == null) {
    const small = values["HardwareInformation.MemorySize"];
    if (typeof small === "number") vram = small;
    else if (small?.bytes?.length >= 4) vram = small.bytes.readUInt32LE(0);
  }
  const winDriver = typeof values.DriverVersion === "string" ? values.DriverVersion : null;
  return gpu({
    vendor, name, source: "registry",
    vramBytes: vram || null,
    driver: vendor === "nvidia" ? (nvidiaDriverFromWindows(winDriver) ?? winDriver) : winDriver,
  });
}

/** Подключи 0000, 0001… из `reg.exe query <класс Display>`. */
export function registrySubkeys(text, classKey) {
  const short = (k) => k.replace(/^HKEY_LOCAL_MACHINE\\/i, "HKLM\\").toLowerCase();
  return String(text ?? "").split(/\r?\n/).map((l) => l.trim())
    .filter((l) => short(l).startsWith(`${short(classKey)}\\`) && /\\\d{4}$/.test(l));
}

/** system_profiler SPDisplaysDataType -json */
export function parseSystemProfiler(text) {
  const items = JSON.parse(text)?.SPDisplaysDataType ?? [];
  return items.map((item) => {
    const name = item.sppci_model ?? item._name ?? null;
    const vendor = vendorOf(`${item.spdisplays_vendor ?? ""} ${item.sppci_vendor ?? ""} ${name ?? ""}`);
    const size = (s) => {
      const m = /([\d.]+)\s*(GB|MB)/i.exec(String(s ?? ""));
      return m ? Number(m[1]) * (m[2].toUpperCase() === "GB" ? GiB : MiB) : null;
    };
    const dedicated = size(item.spdisplays_vram ?? item.sppci_vram);
    const shared = size(item.spdisplays_vram_shared);
    const apple = vendor === "apple";
    return gpu({
      vendor, name, source: "system_profiler",
      vramBytes: apple ? null : (dedicated ?? shared),
      unifiedMemory: apple,
      integrated: apple || (dedicated == null && shared != null) ? true : undefined,
      driver: item.spdisplays_mtlgpufamilysupport ? String(item.spdisplays_mtlgpufamilysupport).replace(/^spdisplays_/, "") : null,
    });
  });
}

/** /proc/meminfo → {totalBytes, availableBytes} */
export function parseMeminfo(text) {
  const kb = (key) => {
    const m = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, "m").exec(String(text ?? ""));
    return m ? Number(m[1]) * 1024 : null;
  };
  return { totalBytes: kb("MemTotal"), availableBytes: kb("MemAvailable") ?? kb("MemFree") };
}

/** /proc/cpuinfo → модель, физические ядра, флаги. */
export function parseCpuinfo(text) {
  const blocks = String(text ?? "").split(/\r?\n\s*\r?\n/).filter((b) => b.trim());
  const field = (block, key) => new RegExp(`^${key}\\s*:\\s*(.*)$`, "mi").exec(block)?.[1]?.trim();
  const cores = new Set();
  let model = null;
  let flags = "";
  for (const b of blocks) {
    model ??= field(b, "model name") ?? field(b, "Hardware") ?? null;
    flags ||= field(b, "flags") ?? field(b, "Features") ?? "";
    const phys = field(b, "physical id");
    const core = field(b, "core id");
    if (phys != null && core != null) cores.add(`${phys}:${core}`);
  }
  const set = new Set(flags.split(/\s+/));
  return {
    model,
    physicalCores: cores.size || null,
    avx2: flags ? set.has("avx2") : null,
    avx512: flags ? set.has("avx512f") : null,
    neon: flags ? set.has("asimd") || set.has("neon") : null,
    hasFlags: Boolean(flags),
  };
}

/** Версия libc из вывода ldd --version / getconf GNU_LIBC_VERSION. */
export function parseLibc(text) {
  const s = String(text ?? "");
  if (/musl/i.test(s)) return { family: "musl", version: /Version\s+([\d.]+)/i.exec(s)?.[1] ?? null };
  const m = /(?:GLIBC|GNU libc|glibc)[^\n]*?(\d+\.\d+)/i.exec(s) ?? /^ldd .*?(\d+\.\d+)\s*$/m.exec(s);
  return m ? { family: "glibc", version: m[1] } : null;
}

/** pmset -g batt */
export function parsePmset(text) {
  const s = String(text ?? "");
  if (!/Now drawing from/i.test(s)) return null;
  const percent = num(/(\d+)%/.exec(s)?.[1]);
  return { onBattery: /Battery Power/i.test(s), batteryPercent: /InternalBattery/i.test(s) ? percent : null };
}

/** vm_stat → доступная память (свободные + неактивные + спекулятивные страницы). */
export function parseVmStat(text) {
  const s = String(text ?? "");
  const page = num(/page size of (\d+) bytes/.exec(s)?.[1]);
  const pages = (key) => num(new RegExp(`^Pages ${key}:\\s+(\\d+)`, "m").exec(s)?.[1]) ?? 0;
  if (!page) return null;
  return (pages("free") + pages("inactive") + pages("speculative")) * page;
}

/** rocm-smi --showproductname --showmeminfo vram --json → [{card, name, vramBytes}] */
export function parseRocmSmi(text) {
  const data = JSON.parse(text);
  return Object.entries(data).filter(([k]) => /^card\d+$/i.test(k)).map(([card, v]) => {
    const name = Object.entries(v).find(([k]) => /card series|card model|marketing name/i.test(k))?.[1] ?? null;
    const vram = num(Object.entries(v).find(([k]) => /VRAM Total Memory \(B\)/i.test(k))?.[1]);
    return { card: card.toLowerCase(), name, vramBytes: vram };
  });
}

// --- пробы по системам ---------------------------------------------------------------

const CLASS_DISPLAY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}";

// Один вызов Windows PowerShell: физические ядра, батарея и флаги процессора. Флаги —
// IsProcessorFeaturePresent через Add-Type, в своём try: в ограниченном режиме языка или без
// компилятора они просто null.
const WINDOWS_PS = `$ErrorActionPreference='Stop'
$r=[ordered]@{}
try { $p=@(Get-CimInstance Win32_Processor); $r.cores=($p|Measure-Object NumberOfCores -Sum).Sum; $r.logical=($p|Measure-Object NumberOfLogicalProcessors -Sum).Sum } catch { $r.coresError=$_.Exception.Message }
try { $r.battery=@(Get-CimInstance Win32_Battery | ForEach-Object { @{ percent=$_.EstimatedChargeRemaining; status=$_.BatteryStatus } }) } catch { $r.batteryError=$_.Exception.Message }
try { Add-Type -Namespace LiverHw -Name Cpu -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool IsProcessorFeaturePresent(uint f);'; $r.avx2=[LiverHw.Cpu]::IsProcessorFeaturePresent(40); $r.avx512=[LiverHw.Cpu]::IsProcessorFeaturePresent(41); $r.neon=[LiverHw.Cpu]::IsProcessorFeaturePresent(19) } catch { $r.flagsError=$_.Exception.Message }
[Console]::Out.Write(($r | ConvertTo-Json -Compress -Depth 4))`;

export const WINDOWS_PS_SCRIPT = WINDOWS_PS;

function realArch({ platform, nodeArch, machine, env, cpuModel, darwin }) {
  const isArm = (s) => /^(arm64|aarch64|armv8)/i.test(String(s ?? ""));
  if (platform === "darwin") {
    if (darwin?.translated === true || darwin?.arm64 === true || nodeArch === "arm64") return "arm64";
    return nodeArch === "x64" ? "x64" : nodeArch;
  }
  if (platform === "win32") {
    const arm = isArm(machine) || isArm(env.PROCESSOR_ARCHITEW6432) || isArm(env.PROCESSOR_ARCHITECTURE)
      || /^ARMv8|ARM64/i.test(String(env.PROCESSOR_IDENTIFIER ?? "")) || /snapdragon|qualcomm/i.test(String(cpuModel ?? ""));
    if (arm) return "arm64";
    if (/^(amd64|x86_64|x64)$/i.test(String(machine ?? "")) || /AMD64/i.test(String(env.PROCESSOR_ARCHITEW6432 ?? env.PROCESSOR_ARCHITECTURE ?? ""))) return "x64";
    return nodeArch;
  }
  if (isArm(machine)) return "arm64";
  if (/^(x86_64|amd64)$/i.test(String(machine ?? ""))) return "x64";
  return nodeArch;
}

/** Отчёт Node (в нём версия glibc) без сетевой части: она бывает медленной в сервере с сокетами. */
function nodeReport() {
  const r = process.report;
  if (!r?.getReport) return null;
  const before = r.excludeNetwork;
  try { r.excludeNetwork = true; return r.getReport(); } finally { r.excludeNetwork = before; }
}

/**
 * Найти железо. Всё обращение к системе подставляется:
 *   platform, env, os {totalmem, freemem, cpus, machine, release, arch}, run(file, args, {timeoutMs, env}),
 *   readFile(path) → текст, readdir(path) → имена, exists(path), statfs(path), report() (Node process.report).
 * diskPath — где мерить свободное место (в вывод путь не попадает).
 */
export async function detectHardware({
  platform = process.platform,
  env = process.env,
  os = nodeOs,
  run = defaultRun,
  readFile = (p) => fsReadFile(p, "utf8"),
  readdir = (p) => fsReaddir(p),
  exists = existsSync,
  statfs = (p) => fsStatfs(p),
  report = nodeReport,
  diskPath = nodeOs.homedir(),
  timeoutMs = PROBE_TIMEOUT_MS,
  totalTimeoutMs = TOTAL_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const started = now();
  const notes = [];
  const note = (probe, message) => notes.push({ probe, message: String(message?.message ?? message).slice(0, 300) });
  /** Проба: результат или null + запись в notes. Время — не больше timeoutMs. */
  const probe = async (name, fn, ms = timeoutMs) => {
    try { return await withTimeout((async () => fn())(), ms, name); } catch (e) { note(name, e); return null; }
  };
  const exec = (file, args, extra = {}) => run(file, args, { timeoutMs, ...extra });
  const safe = (fn, fallback = null) => { try { return fn(); } catch { return fallback; } };

  const nodeArch = safe(() => os.arch?.() ?? process.arch, process.arch);
  const machine = safe(() => os.machine?.() ?? "", "");
  const cpus = safe(() => os.cpus?.() ?? [], []);
  const hw = {
    schema: 1,
    platform,
    osRelease: safe(() => os.release?.() ?? null),
    osVersion: null,
    wsl: platform === "linux" ? /microsoft/i.test(safe(() => os.release?.() ?? "", "")) : false,
    cpu: {
      arch: null, nodeArch, translated: false,
      model: cpus[0]?.model?.trim() || null,
      physicalCores: null,
      logicalCores: cpus.length || null,
      cpuLimit: null,
      avx2: null, avx512: null, neon: null,
    },
    memory: { totalBytes: safe(() => os.totalmem?.() ?? null), freeBytes: safe(() => os.freemem?.() ?? null), limitBytes: null, availableBytes: null },
    gpus: [],
    libc: null,
    disk: null,
    power: null,
    notes,
    elapsedMs: null,
  };

  const work = async () => {
    const tasks = [];
    tasks.push(probe("disk", async () => {
      const s = await statfs(diskPath);
      hw.disk = { freeBytes: Number(s.bavail) * Number(s.bsize), totalBytes: Number(s.blocks) * Number(s.bsize) };
    }));

    if (platform === "win32") await windowsProbes();
    else if (platform === "darwin") await darwinProbes();
    else if (platform === "linux") await linuxProbes();
    else note("platform", `unsupported platform ${platform}`);
    await Promise.all(tasks);

    async function nvidiaSmi(extraDirs) {
      const smi = findProgram("nvidia-smi", { platform, env, exists, extra: extraDirs });
      if (!smi) return null;
      const query = (fields) => exec(smi, [`--query-gpu=${fields}`, "--format=csv,noheader,nounits"]);
      let r = await query("name,memory.total,memory.free,driver_version,compute_cap");
      if (r.code === 0) return parseNvidiaSmi(r.stdout);
      // Старый драйвер не знает поля compute_cap — спрашиваем без него.
      r = await query("name,memory.total,memory.free,driver_version");
      if (r.code === 0) { note("nvidia-smi", "compute_cap not supported by this driver"); return parseNvidiaSmi(r.stdout, { withCc: false }); }
      throw new Error(`nvidia-smi exit ${r.code}: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0] ?? ""}`);
    }

    async function windowsProbes() {
      hw.cpu.arch = realArch({ platform, nodeArch, machine, env, cpuModel: hw.cpu.model });
      hw.cpu.translated = hw.cpu.arch !== nodeArch;
      hw.memory.availableBytes = hw.memory.freeBytes;
      const programFiles = env.ProgramW6432 || env.ProgramFiles || "C:\\Program Files";
      const system32 = win32.dirname(windowsProgram("cmd.exe", { platform, env }));
      const [smi, registry] = await Promise.all([
        probe("nvidia-smi", () => nvidiaSmi([system32, win32.join(programFiles, "NVIDIA Corporation", "NVSMI")])),
        probe("registry", async () => {
          const reg = windowsProgram("reg.exe", { platform, env });
          const list = await exec(reg, ["query", CLASS_DISPLAY]);
          if (list.code !== 0) throw new Error(`reg query exit ${list.code}`);
          const keys = registrySubkeys(list.stdout, CLASS_DISPLAY);
          const found = await Promise.all(keys.map(async (key) => {
            const r = await exec(reg, ["query", key]);
            return r.code === 0 ? gpuFromRegistry(parseRegValues(r.stdout)) : null;
          }));
          return found.filter(Boolean);
        }),
        probe("powershell", async () => {
          const ps = windowsProgram("powershell.exe", { platform, env });
          const r = await exec(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(WINDOWS_PS, "utf16le").toString("base64")], { env: windowsPowerShellEnv(env) });
          const json = JSON.parse(String(r.stdout).trim().replace(/^\uFEFF/, ""));
          if (num(json.cores)) hw.cpu.physicalCores = num(json.cores);
          for (const k of ["avx2", "avx512", "neon"]) if (typeof json[k] === "boolean") hw.cpu[k] = json[k];
          for (const k of ["coresError", "flagsError", "batteryError"]) if (json[k]) note(`powershell.${k.replace(/Error$/, "")}`, json[k]);
          const batteries = Array.isArray(json.battery) ? json.battery : json.battery ? [json.battery] : [];
          if (Array.isArray(json.battery)) {
            // BatteryStatus: 1 — разряжается (от батареи), 2 и выше — от сети или заряжается.
            hw.power = batteries.length
              ? { onBattery: batteries.some((b) => Number(b.status) === 1), batteryPercent: num(batteries[0].percent) }
              : { onBattery: false, batteryPercent: null };
          }
        }),
      ]);
      // nvidia-smi знает о NVIDIA больше реестра (свободная память, compute_cap) — его записи главнее.
      const others = (registry ?? []).filter((g) => !(smi?.length && g.vendor === "nvidia"));
      hw.gpus = [...(smi ?? []), ...others];
      if (hw.cpu.arch === "arm64" && hw.cpu.neon == null) hw.cpu.neon = true;
    }

    async function darwinProbes() {
      const sysctlBin = "/usr/sbin/sysctl";
      const sysctl = async (name) => {
        const r = await exec(sysctlBin, ["-n", name]);
        return r.code === 0 ? String(r.stdout).trim() : null;
      };
      const keys = ["hw.physicalcpu", "hw.logicalcpu", "hw.memsize", "machdep.cpu.brand_string", "sysctl.proc_translated", "hw.optional.arm64", "hw.optional.avx2_0", "hw.optional.avx512f", "hw.optional.neon"];
      const values = {};
      await probe("sysctl", async () => {
        const got = await Promise.all(keys.map((k) => withTimeout(sysctl(k), timeoutMs, k).catch(() => null)));
        keys.forEach((k, i) => { values[k] = got[i]; });
        if (got.every((v) => v == null)) throw new Error("sysctl gave nothing");
      });
      const flag = (k) => (values[k] == null ? null : values[k] === "1");
      const darwin = { translated: flag("sysctl.proc_translated") === true, arm64: flag("hw.optional.arm64") === true };
      hw.cpu.arch = realArch({ platform, nodeArch, machine, env, darwin });
      hw.cpu.translated = darwin.translated || hw.cpu.arch !== nodeArch;
      hw.cpu.physicalCores = num(values["hw.physicalcpu"]) ?? null;
      hw.cpu.logicalCores = num(values["hw.logicalcpu"]) ?? hw.cpu.logicalCores;
      if (values["machdep.cpu.brand_string"]) hw.cpu.model = values["machdep.cpu.brand_string"];
      if (num(values["hw.memsize"])) hw.memory.totalBytes = num(values["hw.memsize"]);
      if (hw.cpu.arch === "arm64") { hw.cpu.neon = true; hw.cpu.avx2 = false; hw.cpu.avx512 = false; }
      else { hw.cpu.avx2 = flag("hw.optional.avx2_0"); hw.cpu.avx512 = flag("hw.optional.avx512f"); hw.cpu.neon = false; }

      await Promise.all([
        probe("sw_vers", async () => {
          const r = await exec("/usr/bin/sw_vers", ["-productVersion"]);
          if (r.code === 0) hw.osVersion = String(r.stdout).trim() || null;
        }),
        probe("vm_stat", async () => {
          const r = await exec("/usr/bin/vm_stat", []);
          const avail = parseVmStat(r.stdout);
          hw.memory.availableBytes = avail ?? hw.memory.freeBytes;
        }),
        probe("system_profiler", async () => {
          const r = await exec("/usr/sbin/system_profiler", ["SPDisplaysDataType", "-json"], { timeoutMs: Math.max(timeoutMs, 1) });
          hw.gpus = parseSystemProfiler(r.stdout);
          // Apple Silicon: видеопамять — общая с процессором; объём — память машины.
          for (const g of hw.gpus) if (g.unifiedMemory) g.vramBytes = null;
        }),
        probe("pmset", async () => {
          const r = await exec("/usr/bin/pmset", ["-g", "batt"]);
          hw.power = parsePmset(r.stdout);
        }),
      ]);
      if (hw.memory.availableBytes == null) hw.memory.availableBytes = hw.memory.freeBytes;
    }

    async function linuxProbes() {
      hw.cpu.arch = realArch({ platform, nodeArch, machine, env });
      hw.cpu.translated = hw.cpu.arch !== nodeArch;
      await Promise.all([
        probe("cpuinfo", async () => {
          const info = parseCpuinfo(await readFile("/proc/cpuinfo"));
          if (info.model) hw.cpu.model = info.model;
          hw.cpu.physicalCores = info.physicalCores ?? hw.cpu.logicalCores;
          if (info.hasFlags) { hw.cpu.avx2 = info.avx2; hw.cpu.avx512 = info.avx512; hw.cpu.neon = info.neon; }
          if (hw.cpu.arch === "arm64") hw.cpu.neon = true;
        }),
        probe("meminfo", async () => {
          const m = parseMeminfo(await readFile("/proc/meminfo"));
          if (m.totalBytes) hw.memory.totalBytes = m.totalBytes;
          if (m.availableBytes != null) hw.memory.freeBytes = m.availableBytes;
        }),
        probe("cgroup", () => cgroup()),
        probe("libc", () => libc()),
        probe("gpu", () => linuxGpus(), timeoutMs * 2 + 500),
        probe("power", () => linuxPower()),
      ]);
      const limitFree = hw.memory.limitBytes != null && hw.memory.limitUsedBytes != null ? Math.max(0, hw.memory.limitBytes - hw.memory.limitUsedBytes) : null;
      delete hw.memory.limitUsedBytes;
      hw.memory.availableBytes = [hw.memory.freeBytes, limitFree].filter((v) => v != null).reduce((a, b) => Math.min(a, b), Infinity);
      if (hw.memory.availableBytes === Infinity) hw.memory.availableBytes = null;
    }

    async function readNumber(path) {
      try { return num(await readFile(path)); } catch { return null; }
    }

    async function cgroup() {
      let lines = [];
      try { lines = String(await readFile("/proc/self/cgroup")).split(/\r?\n/).filter(Boolean); } catch { /* без cgroup */ }
      const v2 = lines.find((l) => l.startsWith("0::"));
      let limit = null;
      let used = null;
      if (v2) {
        // От своей группы к корню: действует наименьший предел.
        const own = v2.slice(3) || "/";
        const parts = own.split("/").filter(Boolean);
        const dirs = [];
        for (let i = parts.length; i >= 0; i--) dirs.push(posix.join("/sys/fs/cgroup", ...parts.slice(0, i)));
        for (const dir of dirs) {
          const raw = await readFile(`${dir}/memory.max`).then(String, () => null);
          if (raw == null) continue;
          const n = raw.trim() === "max" ? null : num(raw);
          if (n != null && (limit == null || n < limit)) {
            limit = n;
            used = await readNumber(`${dir}/memory.current`);
          }
        }
        const cpuMax = await readFile(posix.join("/sys/fs/cgroup", ...parts, "cpu.max")).then(String, () => null)
          ?? await readFile("/sys/fs/cgroup/cpu.max").then(String, () => null);
        const [quota, period] = String(cpuMax ?? "").trim().split(/\s+/);
        if (quota && quota !== "max" && num(quota) && num(period)) hw.cpu.cpuLimit = Math.round((num(quota) / num(period)) * 100) / 100;
      } else {
        const mem = lines.find((l) => /^\d+:([^:]*,)?memory(,[^:]*)?:/.test(l));
        const own = mem ? mem.split(":").slice(2).join(":") : "/";
        for (const dir of [posix.join("/sys/fs/cgroup/memory", own), "/sys/fs/cgroup/memory"]) {
          const n = await readNumber(`${dir}/memory.limit_in_bytes`);
          if (n == null) continue;
          if (n < 2 ** 60) { limit = n; used = await readNumber(`${dir}/memory.usage_in_bytes`); }
          break;
        }
        const quota = await readNumber("/sys/fs/cgroup/cpu/cpu.cfs_quota_us");
        const period = await readNumber("/sys/fs/cgroup/cpu/cpu.cfs_period_us");
        if (quota > 0 && period > 0) hw.cpu.cpuLimit = Math.round((quota / period) * 100) / 100;
      }
      // Предел больше памяти машины — не предел.
      if (limit != null && hw.memory.totalBytes != null && limit >= hw.memory.totalBytes) { limit = null; used = null; }
      hw.memory.limitBytes = limit;
      hw.memory.limitUsedBytes = used;
    }

    async function libc() {
      const version = safe(() => report()?.header?.glibcVersionRuntime ?? null);
      if (version) { hw.libc = { family: "glibc", version }; return; }
      const ldd = findProgram("ldd", { platform, env, exists, extra: ["/usr/bin", "/bin"] });
      if (ldd) {
        const r = await exec(ldd, ["--version"]);
        const found = parseLibc(`${r.stdout}\n${r.stderr}`);
        if (found) { hw.libc = found; return; }
      }
      const getconf = findProgram("getconf", { platform, env, exists, extra: ["/usr/bin", "/bin"] });
      if (getconf) {
        const r = await exec(getconf, ["GNU_LIBC_VERSION"]);
        const found = r.code === 0 ? parseLibc(r.stdout) : null;
        if (found) { hw.libc = found; return; }
      }
      // Загрузчик musl лежит в /lib под предсказуемым именем.
      const lib = await Promise.resolve(readdir("/lib")).catch(() => []);
      if (lib.some((n) => /^ld-musl-.*\.so/.test(n))) { hw.libc = { family: "musl", version: null }; return; }
      throw new Error("libc not recognized");
    }

    async function linuxGpus() {
      const cards = [];
      const names = await Promise.resolve(readdir("/sys/class/drm")).catch(() => []);
      for (const card of names.filter((n) => /^card\d+$/.test(n)).sort()) {
        const base = `/sys/class/drm/${card}/device`;
        const vendorId = String(await readFile(`${base}/vendor`).catch(() => "")).trim().replace(/^0x/i, "").toLowerCase();
        if (!vendorId) continue;
        const deviceId = String(await readFile(`${base}/device`).catch(() => "")).trim().replace(/^0x/i, "").toLowerCase();
        const uevent = String(await readFile(`${base}/uevent`).catch(() => ""));
        const vram = await readNumber(`${base}/mem_info_vram_total`);
        const vramUsed = await readNumber(`${base}/mem_info_vram_used`);
        const vendor = VENDOR_IDS[vendorId] ?? "other";
        cards.push({ card, vendor, deviceId, driverName: /^DRIVER=(.*)$/m.exec(uevent)?.[1] ?? null, vram, vramUsed });
      }
      const [smi, rocm] = await Promise.all([
        cards.some((c) => c.vendor === "nvidia") || hw.wsl || !cards.length
          ? probe("nvidia-smi", () => nvidiaSmi(["/usr/bin", "/usr/local/bin", "/usr/lib/wsl/lib", "/usr/local/nvidia/bin"]))
          : null,
        cards.some((c) => c.vendor === "amd")
          ? probe("rocm-smi", async () => {
            const bin = findProgram("rocm-smi", { platform, env, exists, extra: ["/opt/rocm/bin"] });
            if (!bin) return null;
            const r = await exec(bin, ["--showproductname", "--showmeminfo", "vram", "--json"]);
            return r.code === 0 ? parseRocmSmi(r.stdout) : null;
          })
          : null,
      ]);
      const out = [...(smi ?? [])];
      for (const c of cards) {
        if (c.vendor === "nvidia" && smi?.length) continue;
        if (c.vendor === "nvidia" && !smi) note("gpu", "NVIDIA card without nvidia-smi: VRAM unknown");
        const named = rocm?.find((r) => r.card === c.card);
        out.push(gpu({
          vendor: c.vendor,
          name: named?.name ?? `${c.vendor === "other" ? "GPU" : c.vendor.toUpperCase()} [${c.deviceId || "?"}]`,
          vramBytes: c.vram ?? named?.vramBytes ?? null,
          vramFreeBytes: c.vram != null && c.vramUsed != null ? Math.max(0, c.vram - c.vramUsed) : null,
          driver: c.driverName, source: "sysfs",
        }));
      }
      hw.gpus = out;
    }

    async function linuxPower() {
      const names = await Promise.resolve(readdir("/sys/class/power_supply")).catch(() => []);
      let onAc = null;
      let battery = null;
      let discharging = false;
      for (const n of names) {
        const base = `/sys/class/power_supply/${n}`;
        const type = String(await readFile(`${base}/type`).catch(() => "")).trim();
        if (type === "Mains") onAc = (await readNumber(`${base}/online`)) === 1 || onAc === true;
        if (type === "Battery") {
          battery ??= await readNumber(`${base}/capacity`);
          if (String(await readFile(`${base}/status`).catch(() => "")).trim() === "Discharging") discharging = true;
        }
      }
      if (battery == null && onAc == null) return;
      hw.power = { onBattery: battery != null && (discharging || onAc === false), batteryPercent: battery };
    }
  };

  let timer;
  try {
    await Promise.race([
      work().catch((e) => note("detect", e)),
      new Promise((ok) => { timer = setTimeout(() => { note("detect", `stopped after ${totalTimeoutMs} ms`); ok(); }, totalTimeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
  hw.elapsedMs = Math.max(0, now() - started);
  // Снимок: пробы, не успевшие к общему пределу, не меняют уже отданный ответ.
  return structuredClone(hw);
}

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
  if (platform === "linux" && libc?.family === "glibc" && libc.version && !versionAtLeast(libc.version, MIN_GLIBC.cuda)) return { cuda: null, reason: "glibc_too_old" };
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
  if (platform === "darwin" && arch === "x64") return { ...result, reason: "intel_mac" };
  if (!builds?.length) return { ...result, reason: "unsupported_platform" };
  if (platform === "linux") {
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

// --- занята ли видеокарта сейчас (перед короткой работой: расшифровка голосового) -------
//
// Правило то же, что у сервера моделей перед загрузкой (memoryBudget, freeBytes): свободная
// видеопамять — из того же источника (nvidia-smi, sysfs). Сверх него — загрузка в процентах:
// видеокарта, занятая игрой или моделью, отвечающей прямо сейчас, — не свободна.

/** Сколько видеопамяти нужно свободной и с какой загрузки видеокарта считается занятой. */
export const GPU_FREE_RULE = Object.freeze({ needBytes: GiB, busyPercent: 50 });

/** nvidia-smi --query-gpu=name,memory.free,utilization.gpu --format=csv,noheader,nounits → [{name, vramFreeBytes, utilization}] */
export function parseNvidiaLoad(text) {
  return String(text ?? "").split(/\r?\n/).filter((l) => l.trim()).flatMap((line) => {
    const [name, free, util] = line.split(",").map((c) => c.trim());
    if (!name || util === undefined) return [];
    return [{ name, vramFreeBytes: num(free) != null ? num(free) * MiB : null, utilization: num(util) }];
  });
}

/**
 * Загрузка видеокарты device ({vendor, name}) сейчас: {vramFreeBytes, utilization} (поля —
 * null, если не узнать) или null — узнать нечем (Windows без NVIDIA, macOS). Не бросает;
 * не дольше timeoutMs. NVIDIA — nvidia-smi (везде), остальные на Linux — sysfs amdgpu.
 */
export async function gpuLoad(device, {
  platform = process.platform, env = process.env, run = defaultRun, exists = existsSync,
  readFile = (p) => fsReadFile(p, "utf8"), readdir = (p) => fsReaddir(p), timeoutMs = 3000,
} = {}) {
  try {
    if (device?.vendor === "nvidia") {
      const programFiles = env.ProgramW6432 || env.ProgramFiles || "C:\\Program Files";
      const dirs = [win32.dirname(windowsProgram("cmd.exe", { platform, env })), win32.join(programFiles, "NVIDIA Corporation", "NVSMI"), "/usr/bin", "/usr/local/bin", "/usr/lib/wsl/lib"];
      const smi = findProgram("nvidia-smi", { platform, env, exists, extra: dirs });
      if (!smi) return null;
      const r = await run(smi, ["--query-gpu=name,memory.free,utilization.gpu", "--format=csv,noheader,nounits"], { timeoutMs });
      if (r.code !== 0) return null;
      const rows = parseNvidiaLoad(r.stdout);
      return rows.find((row) => sameGpuName(row.name, device.name)) ?? rows[0] ?? null;
    }
    // sysfs есть только на Linux: на остальных readdir падает — «не узнать».
    const vendorId = Object.entries(VENDOR_IDS).find(([, v]) => v === device?.vendor)?.[0];
    if (!vendorId) return null;
    const cards = (await readdir("/sys/class/drm")).filter((n) => /^card\d+$/.test(n)).sort();
    const read = async (path) => { try { return num(await readFile(path)); } catch { return null; } };
    for (const card of cards) {
      const base = `/sys/class/drm/${card}/device`;
      const id = String(await readFile(`${base}/vendor`).catch(() => "")).trim().replace(/^0x/i, "").toLowerCase();
      if (id !== vendorId) continue;
      const total = await read(`${base}/mem_info_vram_total`);
      if (!total) continue; // встроенная: своей памяти нет
      const used = await read(`${base}/mem_info_vram_used`);
      return { vramFreeBytes: used != null ? Math.max(0, total - used) : null, utilization: await read(`${base}/gpu_busy_percent`) };
    }
    return null;
  } catch { return null; }
}

/**
 * Свободна ли видеокарта по загрузке load (gpuLoad): {free, reason: vram|busy|null}. Не узнали
 * загрузку — свободна: так же сервер моделей грузит модель, когда свободная память неизвестна.
 */
export function gpuFree(load, { needBytes = GPU_FREE_RULE.needBytes, busyPercent = GPU_FREE_RULE.busyPercent } = {}) {
  if (load?.vramFreeBytes != null && load.vramFreeBytes < needBytes) return { free: false, reason: "vram" };
  if (load?.utilization != null && load.utilization >= busyPercent) return { free: false, reason: "busy" };
  return { free: true, reason: null };
}

// --- CLI для поддержки -----------------------------------------------------------------

export function summary(hw) {
  return { hardware: hw, backend: pickBackend(hw), budget: memoryBudget(hw) };
}

function human({ hardware: hw, backend, budget }) {
  const gb = (b) => (b == null ? "?" : `${(b / GiB).toFixed(1)} GB`);
  const lines = [
    `${hw.platform} ${hw.osVersion ?? hw.osRelease ?? ""} — ${hw.cpu.model ?? "CPU"} (${hw.cpu.arch}${hw.cpu.translated ? `, Node ${hw.cpu.nodeArch} emulated` : ""}), ${hw.cpu.physicalCores ?? "?"}/${hw.cpu.logicalCores ?? "?"} cores`,
    `RAM ${gb(hw.memory.totalBytes)} (available ${gb(hw.memory.availableBytes)}${hw.memory.limitBytes ? `, limit ${gb(hw.memory.limitBytes)}` : ""})`,
    ...hw.gpus.map((g) => `GPU ${g.name} [${g.vendor}${g.integrated ? ", integrated" : ""}${g.unifiedMemory ? ", unified memory" : ""}] VRAM ${gb(g.vramBytes)}${g.driver ? `, driver ${g.driver}` : ""}${g.computeCap ? `, cc ${g.computeCap}` : ""}`),
    `backend: ${backend.backend ?? `unavailable (${backend.reason})`}${backend.acceleration ? `, acceleration cuda ${backend.acceleration.cuda}` : ""}${backend.advice.length ? `, advice: ${backend.advice.join(", ")}` : ""}`,
    `budget: ${budget.kind} ${gb(budget.bytes)}`,
    ...hw.notes.map((n) => `note ${n.probe}: ${n.message}`),
    `(${hw.elapsedMs} ms)`,
  ];
  return lines.join("\n");
}

if (isMain(import.meta.url)) {
  const result = summary(await detectHardware());
  process.stdout.write(process.argv.includes("--json") ? `${JSON.stringify(result, null, 2)}\n` : `${human(result)}\n`);
}
