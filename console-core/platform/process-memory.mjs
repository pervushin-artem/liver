// Снимок процессов машины с памятью — по системам (docs/ПЕРЕНОС.md, «Интерфейс платформы»).
// Кому какой процесс принадлежит, решает console-core/agent-memory.mjs по этому снимку.
//
// Один снимок — все процессы разом: номер, родитель, время старта, имя. Память — та, что
// процесс занимает в ОЗУ сам, без общих с другими страниц, насколько система это отдаёт:
// - Windows — приватный рабочий набор (как столбец «Память» Диспетчера задач). Не
//   PrivateMemorySize: она включает выгруженное в файл подкачки и на замере 02.09.2026
//   давала 12,2 ГБ при 7,2 ГБ занятой ОЗУ. Система старше Windows 10 1809 приватного набора
//   не отдаёт — полный рабочий набор, метрика «workingSet»;
// - Linux — Pss из /proc/<pid>/smaps_rollup (общие страницы — долей), не читается — VmRSS;
// - macOS — RSS из одного вызова ps (свою долю общих страниц без root не узнать).
//
// Цена (замер 29.12.2026, Windows 11, ~400 процессов): запуск powershell.exe со сборкой C#
// (Add-Type) — 0,4–0,9 с до первого снимка, поэтому на Windows помощник один и живёт, пока
// снимки просят; снимок в нём — ~0,015 с процессора помощника и ~0,005 с у node (WMI стоил бы ~0,3 с: Win32_Process и счётчики процессов в WmiPrvSE).
// Без просьб IDLE_MS помощник выходит сам.

import { execFile, spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { basename } from "node:path";

import { windowsPowerShellEnv } from "../winps.mjs";
import { windowsProgram } from "./exec-search.mjs";

/** Помощник Windows без просьб дольше этого — выходит. */
const IDLE_MS = 60_000;
/** Ответ помощника больше этого — сбой, а не снимок (в ответе ~0,1–1 МБ). */
const MAX_REPLY = 32 * 1024 * 1024;
/** Снимок дольше этого — отказ: помощник завис (или не поднялся на перегруженной машине). */
const TAKE_TIMEOUT_MS = 30_000;

// --- Windows: один PowerShell на все снимки ---------------------------------------------
//
// Строка на stdin — просьба о снимке; ответ — строки снимка (process-snapshot-win.cs) и
// последняя «END метрика» или «FAIL причина». stdin закрыт — выход. Скрипт — через
// -EncodedCommand: в C# есть кавычки, а их -Command из командной строки теряет.
const WINDOWS_SOURCE = readFileSync(new URL("./process-snapshot-win.cs", import.meta.url), "utf8");
const WINDOWS_HELPER = [
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
  `Add-Type -TypeDefinition @'\n${WINDOWS_SOURCE}\n'@`,
  "while ($null -ne [Console]::In.ReadLine()) {",
  "  try { $out = [LiverProcessSnapshot]::Take() } catch { $out = 'FAIL ' + ([string]$_.Exception.Message -replace '[\\r\\n]', ' ') + [char]10 }",
  "  [Console]::Out.Write($out)",
  "  [Console]::Out.Flush()",
  "}",
].join("\n");
const encoded = (script) => Buffer.from(script, "utf16le").toString("base64");

const num = (s) => (s === "" || s == null ? null : Number(s));

/** Ответ помощника Windows → { metric, rows }; «FAIL» или обрыв — исключение. */
export function parseWindowsSnapshot(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const end = lines.findIndex((l) => l.startsWith("END ") || l.startsWith("FAIL "));
  if (end < 0) throw new Error("process snapshot: no END line");
  if (lines[end].startsWith("FAIL ")) throw new Error(`process snapshot: ${lines[end].slice(5)}`);
  const rows = [];
  for (const line of lines.slice(0, end)) {
    const [pid, ppid, created, bytes, name = "", ...command] = line.split("\t");
    const row = { pid: num(pid), ppid: num(ppid), created: num(created), bytes: num(bytes), name, command: command.join(" ") };
    if (Number.isSafeInteger(row.pid) && row.pid > 0) rows.push(row);
  }
  return { metric: lines[end].slice(4).trim() === "private" ? "private" : "workingSet", rows };
}

/** Помощник Windows: take() — снимок, close() — выход. Упал или завис — следующий take поднимет новый. */
export function createWindowsHelper({ run = spawn, idleMs = IDLE_MS, timeoutMs = TAKE_TIMEOUT_MS } = {}) {
  let child = null;
  let buffer = "";
  let pending = null;
  let idle = null;

  function stop() {
    clearTimeout(idle);
    if (!child) return;
    const c = child;
    child = null;
    try { c.stdin.end(); } catch { /* уже закрыт */ }
    try { c.kill(); } catch { /* уже вышел */ }
  }
  function fail(error) {
    const p = pending;
    pending = null;
    stop();
    p?.reject(error);
  }
  function start() {
    buffer = "";
    child = run(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(WINDOWS_HELPER)],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: windowsPowerShellEnv() });
    const mine = child;
    mine.stdout.setEncoding("utf8");
    mine.stdout.on("data", (chunk) => {
      if (mine !== child || !pending) return;
      // Конец ответа ищется только в хвосте: весь буфер на каждом куске — квадратично.
      const tail = buffer.slice(-512) + chunk;
      buffer += chunk;
      if (buffer.length > MAX_REPLY) { fail(new Error("process snapshot: reply too large")); return; }
      if (!/(^|\n)(END|FAIL) [^\n]*\n/.test(tail)) return;
      const text = buffer;
      buffer = "";
      const p = pending;
      pending = null;
      try { p.resolve(parseWindowsSnapshot(text)); } catch (error) { p.reject(error); }
    });
    mine.once("error", (error) => { if (mine === child) fail(error); });
    // Запись в вышедший помощник (EPIPE) — не падение сервера: его выход ловит «exit» ниже.
    mine.stdin.on("error", () => {});
    mine.once("exit", () => { if (mine === child) fail(new Error("process snapshot: helper exited")); });
  }
  // Пока снимок ждут, помощник держит процесс живым; между снимками — нет: простаивающий
  // помощник не мешает серверу панели выйти.
  function hold(on) {
    for (const handle of [child, child?.stdout, child?.stdin]) { try { if (on) handle?.ref?.(); else handle?.unref?.(); } catch { /* уже закрыт */ } }
  }
  function take() {
    if (pending) return pending.promise;
    clearTimeout(idle);
    if (!child) start();
    let resolve, reject;
    const promise = new Promise((ok, no) => { resolve = ok; reject = no; });
    const timer = setTimeout(() => fail(new Error("process snapshot: timeout")), timeoutMs);
    hold(true);
    const settle = () => { clearTimeout(timer); hold(false); };
    pending = { promise, resolve: (v) => { settle(); resolve(v); }, reject: (e) => { settle(); reject(e); } };
    child.stdin.write("\n");
    // И после отказа («FAIL»): помощник, которого больше не спрашивают, выходит сам.
    const later = () => { if (!pending && child) { clearTimeout(idle); idle = setTimeout(stop, idleMs); idle.unref?.(); } };
    promise.then(later, later);
    return promise;
  }
  return { take, close: stop, get running() { return Boolean(child); } };
}

// --- Linux: /proc без запуска программ -----------------------------------------------------

/** /proc/<pid>/stat → { ppid, ticks, name }; имя в скобках может содержать пробелы и скобки. */
export function parseLinuxStat(text) {
  const s = String(text ?? "");
  const open = s.indexOf("(");
  const close = s.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const fields = s.slice(close + 2).split(" ");
  const ppid = Number(fields[1]);
  const ticks = Number(fields[19]);
  return Number.isSafeInteger(ppid) && Number.isSafeInteger(ticks) ? { ppid, ticks, name: s.slice(open + 1, close) } : null;
}

/** Память процесса Linux, байты: Pss из smaps_rollup, иначе VmRSS из status; не нашли — null. */
export function parseLinuxMemory(smapsRollup, status) {
  const pss = /^Pss:\s+(\d+)\s+kB/m.exec(String(smapsRollup ?? ""));
  if (pss) return { bytes: Number(pss[1]) * 1024, metric: "pss" };
  const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(String(status ?? ""));
  return rss ? { bytes: Number(rss[1]) * 1024, metric: "rss" } : null;
}

// USER_HZ — 100 на всех обычных сборках ядра; время старта нужно, чтобы отличить
// процесс от другого с тем же номером, поэтому точности до такта хватает.
const USER_HZ = 100;

function linuxSnapshot(read = (p) => readFileSync(p, "utf8"), list = () => readdirSync("/proc")) {
  const btime = Number(/^btime\s+(\d+)/m.exec(read("/proc/stat"))?.[1]);
  const rows = [];
  for (const entry of list()) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try { stat = parseLinuxStat(read(`/proc/${entry}/stat`)); } catch { continue; } // процесс уже вышел
    if (!stat) continue;
    rows.push({ pid: Number(entry), ppid: stat.ppid, created: Number.isFinite(btime) ? btime * 1000 + Math.round(stat.ticks * 1000 / USER_HZ) : null, bytes: null, name: stat.name, command: null });
  }
  let metric = "pss";
  // Память и командная строка — только тем, кого спросили (деревья агентов): smaps_rollup
  // обходит страницы процесса, всем сотням процессов машины это ни к чему.
  function measure(pids) {
    const out = new Map();
    for (const pid of pids) {
      const safe = (file) => { try { return read(`/proc/${pid}/${file}`); } catch { return ""; } };
      const memory = parseLinuxMemory(safe("smaps_rollup"), safe("status"));
      if (memory?.metric === "rss") metric = "rss";
      out.set(pid, { bytes: memory?.bytes ?? null, command: safe("cmdline").replace(/\0+$/, "").replace(/\0/g, " ") });
    }
    return out;
  }
  return { rows, measure, get metric() { return metric; } };
}

// --- macOS: один вызов ps -------------------------------------------------------------------

/** Вывод `ps -axww -o pid= -o ppid= -o rss= -o lstart= -o args=` (LC_ALL=C, TZ=UTC) → строки снимка. */
export function parsePsSnapshot(text) {
  const rows = [];
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})\s+(\S.*?)\s*$/.exec(line);
    if (!m) continue;
    const created = Date.parse(`${m[4]} UTC`);
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), created: Number.isFinite(created) ? created : null, bytes: Number(m[3]) * 1024,
      name: basename(m[5].split(" ")[0]), command: m[5] });
  }
  return rows;
}

function psSnapshot(runFile = execFile) {
  return new Promise((resolve, reject) => {
    // Каждое поле — своим -o: после «=» ps считает заголовком всё до конца аргумента, и
    // «pid=,ppid=» дал бы одну колонку с заголовком «,ppid=».
    runFile("/bin/ps", ["-axww", "-o", "pid=", "-o", "ppid=", "-o", "rss=", "-o", "lstart=", "-o", "args="], { encoding: "utf8", windowsHide: true, timeout: 15_000,
      maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } },
    (error, stdout) => (error ? reject(error) : resolve(parsePsSnapshot(stdout))));
  });
}

// --- общее -------------------------------------------------------------------------------

const lookup = (rows) => {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  return (pids) => new Map(pids.map((pid) => [pid, { bytes: byPid.get(pid)?.bytes ?? null, command: byPid.get(pid)?.command ?? null }]));
};

/**
 * Снимки процессов этой системы. take() → { metric, rows: [{pid, ppid, created, name}],
 * measure(pids) → Map(pid → {bytes, command}), costMs }. close() — отпустить помощника.
 */
export function createProcessSnapshots({ platform = process.platform, windows = null } = {}) {
  let helper = windows;
  async function take() {
    const started = Date.now();
    if (platform === "win32") {
      helper ??= createWindowsHelper();
      const { metric, rows } = await helper.take();
      return { metric, rows, measure: lookup(rows), costMs: Date.now() - started };
    }
    if (platform === "linux") {
      const snap = linuxSnapshot();
      return { get metric() { return snap.metric; }, rows: snap.rows, measure: snap.measure, costMs: Date.now() - started };
    }
    const rows = await psSnapshot();
    return { metric: "rss", rows, measure: lookup(rows), costMs: Date.now() - started };
  }
  return { take, close: () => helper?.close() };
}

export const forTests = { linuxSnapshot };
