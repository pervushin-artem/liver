// Разбор выводов проб железа (hardware.mjs): nvidia-smi, реестр Windows, system_profiler,
// /proc, pmset, vm_stat, rocm-smi — чистые функции; их проверяют записанные выводы каждой
// системы (tests/test-hardware.mjs). Сами пробы запускает hardware.mjs.

export const GiB = 1024 ** 3;
export const MiB = 1024 ** 2;

// --- разбор выводов (чистые функции, их проверяют записанные выводы) -------------------

export const num = (v) => {
  const t = String(v ?? "").trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
export const VENDOR_IDS = { "10de": "nvidia", "1002": "amd", "1022": "amd", "8086": "intel", "106b": "apple", "5143": "qualcomm", "qcom": "qualcomm", "1414": "microsoft" };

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

export function gpu(fields) {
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

