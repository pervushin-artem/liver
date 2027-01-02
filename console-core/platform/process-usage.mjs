// Память и процессорное время процессов — по системам, для замера окна программы
// (tools/measure-window.mjs). Снимок — все процессы разом: номер, родитель, память в ОЗУ
// (рабочий набор / RSS) и процессорное время с запуска (пользователь + ядро), мс.
// - Windows — Win32_Process одним вызовом Windows PowerShell (WorkingSetSize,
//   KernelModeTime + UserModeTime в сотнях наносекунд). WMI стоит ~0,3 с процессора — для
//   замера раз в минуту это неважно; живой показ памяти агентов идёт другим путём
//   (process-memory.mjs).
// - Linux — /proc/<pid>/stat (родитель, utime + stime в тактах USER_HZ) и VmRSS из status.
// - macOS — один вызов /bin/ps (rss в КБ, time — [дни-][часы:]минуты:секунды.доли).

import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

import { windowsPowerShellEnv } from "../winps.mjs";
import { windowsProgram } from "./exec-search.mjs";
import { createProcessSnapshots } from "./process-memory.mjs";
import { bornUnder } from "./processes.mjs";

// USER_HZ — 100 на всех обычных сборках ядра Linux.
const USER_HZ = 100;

const WINDOWS_SCRIPT = [
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
  "Get-CimInstance Win32_Process | ForEach-Object { @($_.ProcessId, $_.ParentProcessId, $_.WorkingSetSize, ([uint64]$_.KernelModeTime + [uint64]$_.UserModeTime), $_.Name, $(if ($_.CreationDate) { [long][math]::Floor($_.CreationDate.ToFileTimeUtc() / 10000) }), $(if ($_.CommandLine -match '--type=') { [regex]::Matches($_.CommandLine, '--(?:type|utility-sub-type)=[\\w.-]+').Value -join ' ' })) -join [char]9 }",
].join("\n");
// Через -EncodedCommand: кавычки из командной строки -Command теряет (как process-memory.mjs).
const encoded = (script) => Buffer.from(script, "utf16le").toString("base64");

const int = (s) => (/^\d+$/.test(String(s ?? "").trim()) ? Number(String(s).trim()) : null);

/** Чем занят процесс браузерного движка: --utility-sub-type, а нет её — --type из командной строки; "" — главный или чужой. */
function processRole(command) {
  const option = (name) => new RegExp(`--${name}=([\\w.-]+)`).exec(String(command ?? ""))?.[1];
  return option("utility-sub-type") ?? option("type") ?? "";
}

/** Вывод WINDOWS_SCRIPT → [{pid, ppid, bytes, cpuMs, name, created, role}]; created — мс, null — система не отдала. */
export function parseWindowsUsage(text) {
  const rows = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const cells = line.split("\t");
    const [pid, ppid, bytes, ticks] = cells.map(int);
    if (!pid || ppid === null) continue;
    rows.push({ pid, ppid, bytes, cpuMs: ticks === null ? null : Math.round(ticks / 10_000), name: cells[4] ?? "", created: cells.length > 5 ? int(cells[5]) : null, role: processRole(cells[6]) });
  }
  return rows;
}

/**
 * Процессор программ, которые этот процесс запускал и дождался, мс с его запуска (Linux, cutime + cstime).
 * Windows такого счёта не ведёт, но у её помощников он и не нужен: они живут долго и видны в снимке — 0.
 * macOS его не отдаёт — null.
 */
export function exitedChildrenCpuMs({ platform = process.platform, stat = () => readFileSync("/proc/self/stat", "utf8") } = {}) {
  if (platform !== "linux") return platform === "win32" ? 0 : null;
  const text = stat();
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return Math.round((int(fields[13]) + int(fields[14])) * 1000 / USER_HZ);
}

/** /proc/<pid>/stat и status → {ppid, bytes, cpuMs}; имя в скобках может содержать пробелы и скобки. */
export function parseLinuxUsage(stat, status) {
  const s = String(stat ?? "");
  const close = s.lastIndexOf(")");
  if (close < 0) return null;
  const fields = s.slice(close + 2).split(" ");
  const ppid = int(fields[1]), utime = int(fields[11]), stime = int(fields[12]);
  if (ppid === null || utime === null || stime === null) return null;
  const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(String(status ?? ""));
  return { ppid, bytes: rss ? Number(rss[1]) * 1024 : null, cpuMs: Math.round((utime + stime) * 1000 / USER_HZ) };
}

/** Время ps macOS («1-02:03:04.50», «12:34.56», «0:00.01») → мс; не время — null. */
export function parsePsTime(text) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(String(text ?? "").trim());
  if (!m) return null;
  const [, days = "0", hours = "0", minutes, seconds] = m;
  return Math.round((((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000);
}

/** Вывод `ps -ax -o pid= -o ppid= -o rss= -o time=` → [{pid, ppid, bytes, cpuMs}]. */
export function parsePsUsage(text) {
  const rows = [];
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), bytes: Number(m[3]) * 1024, cpuMs: parsePsTime(m[4]) });
  }
  return rows;
}

const run = (program, args, options) => new Promise((resolve, reject) => {
  execFile(program, args, { encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, ...options },
    (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

function linuxUsage() {
  const rows = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let usage;
    try { usage = parseLinuxUsage(readFileSync(`/proc/${entry}/stat`, "utf8"), readFileSync(`/proc/${entry}/status`, "utf8")); } catch { continue; } // процесс уже вышел
    if (usage) rows.push({ pid: Number(entry), ...usage });
  }
  return rows;
}

/** Все процессы машины: [{pid, ppid, bytes, cpuMs}], на Windows — и name, created, role; bytes и cpuMs — null, если система не отдала. */
export async function processUsage({ platform = process.platform } = {}) {
  if (platform === "win32") {
    return parseWindowsUsage(await run(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(WINDOWS_SCRIPT)], { env: windowsPowerShellEnv() }));
  }
  if (platform === "linux") return linuxUsage();
  return parsePsUsage(await run("/bin/ps", ["-ax", "-o", "pid=", "-o", "ppid=", "-o", "rss=", "-o", "time="], { env: { ...process.env, LC_ALL: "C" } }));
}

/** Вывод `ps -ax -o pid= -o comm=` → номера служб WebKit. */
export function parseWebKitServices(text) {
  return new Set(String(text ?? "").split("\n").map((line) => /^\s*(\d+)\s+\S.*\/com\.apple\.WebKit\.[A-Za-z]+$/.exec(line.trimEnd())?.[1]).filter(Boolean).map(Number));
}

/**
 * Процессы системного браузерного движка, которые работают на окно, но не его потомки: на macOS
 * WebKit держит страницу, сеть и видеокарту службами, их запускает launchd. Чьи они, ps не
 * говорит, — считают те, что появились вместе с окном. На Windows и Linux таких нет: там это дети окна.
 */
export async function detachedWebServices({ platform = process.platform } = {}) {
  if (platform !== "darwin") return new Set();
  return parseWebKitServices(await run("/bin/ps", ["-ax", "-o", "pid=", "-o", "comm="], { env: { ...process.env, LC_ALL: "C" } }));
}

/** Вывод `top -l 1 -stats pid,mem,command` → Map(номер → {bytes, name}). */
export function parseTopMemory(text) {
  const unit = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 };
  return new Map([...String(text ?? "").matchAll(/^\s*(\d+)\s+(\d+(?:\.\d+)?)([BKMG])[+-]?\s+(\S.*?)\s*$/gm)].map(([, pid, size, letter, name]) => [Number(pid), { bytes: Math.round(Number(size) * unit[letter]), name }]));
}

/**
 * Память процессов pids без общих страниц: Map(номер → {bytes, name}, не отданных системой нет). Windows
 * и Linux — как память агентов (process-memory.mjs: приватный рабочий набор, Pss); macOS —
 * столбец «Память» Мониторинга системы (top, mem): RSS там включает общий кеш библиотек у
 * каждого процесса.
 */
export async function ownMemory(pids, { platform = process.platform } = {}) {
  if (platform === "darwin") {
    const all = parseTopMemory(await run("/usr/bin/top", ["-l", "1", "-stats", "pid,mem,command"], { env: { ...process.env, LC_ALL: "C" } }));
    return new Map([...all].filter(([pid]) => pids.includes(pid)));
  }
  const snapshots = createProcessSnapshots({ platform });
  try {
    const { rows, measure } = await snapshots.take();
    const memory = measure(pids);
    return new Map(rows.filter(({ pid }) => (memory.get(pid)?.bytes ?? null) !== null).map(({ pid, name }) => [pid, { bytes: memory.get(pid).bytes, name }]));
  } finally { snapshots.close(); }
}

/**
 * Процесс root и все его потомки по снимку rows (номера). Windows хранит у процесса номер вышедшего
 * родителя и отдаёт этот номер новому процессу: ребёнок старше своего «родителя» — чужая сирота, и
 * ни он, ни его дети в дерево не входят (bornUnder).
 */
export function treeOf(rows, root) {
  const children = new Map();
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  for (const r of rows) if (r.pid !== r.ppid && bornUnder(r, byPid.get(r.ppid))) children.set(r.ppid, [...(children.get(r.ppid) ?? []), r.pid]);
  const out = new Set();
  const queue = rows.some((r) => r.pid === root) ? [root] : [];
  while (queue.length) {
    const pid = queue.shift();
    if (out.has(pid)) continue;
    out.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}
