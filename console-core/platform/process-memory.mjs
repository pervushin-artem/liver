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
// Без просьб IDLE_MS помощник выходит сам, если не держит мьютекс (win-mutex.mjs).

import { execFile, spawn, spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { basename, win32 } from "node:path";

import { windowsPowerShellEnv } from "../winps.mjs";
import { windowsProgram } from "./exec-search.mjs";

/** Помощник Windows без просьб дольше этого — выходит. */
const IDLE_MS = 60_000;
/** Ответ помощника больше этого — сбой (снимок — ~0,1–1 МБ). */
const MAX_REPLY = 32 * 1024 * 1024;
/** Ответ дольше этого — отказ: помощник завис (или не поднялся на перегруженной машине). */
const TAKE_TIMEOUT_MS = 30_000;
/** Закрытому помощнику — столько, чтобы отпустить мьютексы самому, потом его убивают. */
const EXIT_GRACE_MS = 2_000;

// --- Windows: один PowerShell на все снимки и мьютексы ---------------------------------
//
// Один помощник на процесс службы: снимки (process-snapshot-win.cs) и именованные мьютексы
// (win-mutex.cs, смысл — win-mutex.mjs) — в одном powershell.exe (~96 МБ, замер CI 30.12.2026):
// второй постоянный PowerShell стоил бы столько же ещё раз. Просьба — строка на stdin:
// пустая — снимок; «HOLD имя», «RELEASE имя», «PROBE имя» — мьютекс. Ответ — строки и последняя
// «END …» или «FAIL причина»; ответы идут в порядке просьб. stdin закрыт — помощник отпускает
// мьютексы и выходит; убит — ядро снимает их само. Скрипт — через -EncodedCommand: в C# есть
// кавычки, а их -Command из командной строки теряет. Оба текста C# — одной сборкой Add-Type
// (вторая стоила бы ещё запуск компилятора).
const WINDOWS_SOURCE = readFileSync(new URL("./process-snapshot-win.cs", import.meta.url), "utf8");
const MUTEX_SOURCE = readFileSync(new URL("./win-mutex.cs", import.meta.url), "utf8");
const WINDOWS_HELPER = [
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
  `Add-Type -TypeDefinition @'\n${WINDOWS_SOURCE}\n${MUTEX_SOURCE}\n'@`,
  "while ($null -ne ($line = [Console]::In.ReadLine())) {",
  "  try {",
  "    if ($line -ceq '') { $out = [LiverProcessSnapshot]::Take() }",
  "    elseif ($line -clike 'HOLD *') { $out = [LiverMutexes]::Hold($line.Substring(5)) }",
  "    elseif ($line -clike 'RELEASE *') { $out = [LiverMutexes]::Release($line.Substring(8)) }",
  "    elseif ($line -clike 'PROBE *') { $out = [LiverMutexes]::Probe($line.Substring(6)) }",
  "    else { $out = 'FAIL unknown request' + [char]10 }",
  "  } catch { $out = 'FAIL ' + ([string]$_.Exception.Message -replace '[\\r\\n]', ' ') + [char]10 }",
  "  [Console]::Out.Write($out)",
  "  [Console]::Out.Flush()",
  "}",
  "[LiverMutexes]::ReleaseAll()",
].join("\n");
const encoded = (script) => Buffer.from(script, "utf16le").toString("base64");

// Разовый снимок без постоянного помощника — для редкого и синхронного (запасной путь killTree
// в process-tree.mjs): сборка C# и запуск powershell.exe стоят около секунды.
const WINDOWS_ONCE = [
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
  `Add-Type -TypeDefinition @'\n${WINDOWS_SOURCE}\n'@`,
  "[Console]::Out.Write([LiverProcessSnapshot]::Take())",
].join("\n");

/** Разовый снимок Windows синхронно: строки parseWindowsSnapshot; сбой — исключение. */
export function takeWindowsSnapshotSync({ run = spawnSync, timeoutMs = TAKE_TIMEOUT_MS } = {}) {
  const out = run(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(WINDOWS_ONCE)],
    { encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], env: windowsPowerShellEnv() });
  if (out.error) throw out.error;
  return parseWindowsSnapshot(out.stdout).rows;
}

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

/** Имя процесса помощника снимков на этой системе; null — помощника нет (Linux, macOS). */
export const helperProcessName = (platform = process.platform) => (platform === "win32" ? win32.basename(windowsProgram("powershell.exe", { platform })) : null);

/**
 * Помощник Windows. take() — снимок; request(строка) — сырой ответ (мьютексы, win-mutex.mjs);
 * keep() — не выходить по простою, пока не позовут возвращённую функцию (в помощнике мьютексы);
 * она касается только того помощника, при котором её взяли: после его ухода — ничего не делает.
 * onEnd(fn) — помощник ушёл (упал, завис, закрыт): fn(причина), вернёт отписку; close() — выход.
 * Ушёл — мьютексы его сняты ядром; следующая просьба поднимет новый. Зависшая просьба (снимок
 * дольше timeoutMs) убивает помощника — и мьютексы с ним: держатель узнает об этом по onEnd.
 * Выход по простою и close() — закрыть stdin и дать помощнику отпустить мьютексы самому
 * (EXIT_GRACE_MS), потом убить; сбой — убить сразу.
 */
export function createWindowsHelper({ run = spawn, idleMs = IDLE_MS, timeoutMs = TAKE_TIMEOUT_MS, schedule = setTimeout } = {}) {
  let child = null;
  let buffer = "";
  let lineStart = 0; // начало ещё не проверенной строки буфера
  const queue = []; // ждут ответа, по порядку просьб: { resolve, reject, timer }
  let snapshot = null; // снимок в пути: второй take() ждёт его же
  let idle = null;
  let keeps = 0;
  let generation = 0; // номер помощника: keep() прежнего не трогает нынешний
  const ends = new Set();

  // Пока ответа ждут, помощник держит процесс живым; между просьбами — нет: простаивающий
  // помощник (и даже держащий мьютекс) не мешает процессу выйти, а выход закрывает stdin.
  function hold(on) {
    for (const handle of [child, child?.stdout, child?.stdin]) { try { if (on) handle?.ref?.(); else handle?.unref?.(); } catch { /* уже закрыт */ } }
  }
  function scheduleIdle() {
    clearTimeout(idle);
    if (!child || queue.length || keeps > 0) return;
    idle = schedule(() => stop(new Error("windows helper: idle"), { graceful: true }), idleMs);
    idle.unref?.();
  }
  function stop(reason = new Error("windows helper: closed"), { graceful = false } = {}) {
    clearTimeout(idle);
    if (!child) return;
    const c = child;
    child = null;
    buffer = "";
    lineStart = 0;
    keeps = 0;
    try { c.stdin.end(); } catch { /* уже закрыт */ }
    const kill = () => { try { c.kill(); } catch { /* уже вышел */ } };
    if (graceful) {
      // Не дождался (завис) — убить; таймер не держит процесс: выйдет node — stdin закрыт и так.
      const killer = setTimeout(kill, EXIT_GRACE_MS);
      killer.unref?.();
      c.once("exit", () => clearTimeout(killer));
    } else {
      kill();
    }
    for (const fn of [...ends]) fn(reason);
  }
  function fail(error) {
    const waiting = queue.splice(0);
    stop(error);
    for (const entry of waiting) { clearTimeout(entry.timer); entry.reject(error); }
  }
  function answered(text) {
    const entry = queue.shift();
    clearTimeout(entry.timer);
    if (!queue.length) hold(false);
    entry.resolve(text);
  }
  function start() {
    generation++;
    buffer = "";
    lineStart = 0;
    child = run(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(WINDOWS_HELPER)],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: windowsPowerShellEnv() });
    const mine = child;
    mine.stdout.setEncoding("utf8");
    mine.stdout.on("data", (chunk) => {
      if (mine !== child || !queue.length) return;
      buffer += chunk;
      if (buffer.length > MAX_REPLY) { fail(new Error("windows helper: reply too large")); return; }
      // Каждая строка проверяется один раз: весь буфер на каждом куске — квадратично.
      for (let nl = buffer.indexOf("\n", lineStart); nl >= 0 && queue.length; nl = buffer.indexOf("\n", lineStart)) {
        if (buffer.startsWith("END ", lineStart) || buffer.startsWith("FAIL ", lineStart)) {
          const text = buffer.slice(0, nl + 1);
          buffer = buffer.slice(nl + 1);
          lineStart = 0;
          answered(text);
        } else {
          lineStart = nl + 1;
        }
      }
      if (mine === child && !queue.length) scheduleIdle();
    });
    mine.once("error", (error) => { if (mine === child) fail(error); });
    // Запись в вышедший помощник (EPIPE) — не падение сервера: его выход ловит «exit» ниже.
    mine.stdin.on("error", () => {});
    mine.once("exit", () => { if (mine === child) fail(new Error("windows helper: exited")); });
  }
  function request(line, ms = timeoutMs) {
    if (/[\r\n]/.test(line)) return Promise.reject(new Error("windows helper: line break in request"));
    clearTimeout(idle);
    if (!child) start();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error("windows helper: timeout")), ms);
      queue.push({ resolve, reject, timer });
      hold(true);
      child.stdin.write(`${line}\n`);
    });
  }
  function take() {
    if (snapshot) return snapshot;
    // После отказа («FAIL») тоже: помощник, которого больше не спрашивают, выходит сам.
    snapshot = request("").then(parseWindowsSnapshot).finally(() => { snapshot = null; });
    return snapshot;
  }
  function keep() {
    if (!child) start(); // держат — значит, помощник нужен: счёт идёт у этого помощника
    const mine = generation;
    let done = false;
    keeps++;
    clearTimeout(idle);
    return () => {
      if (done) return;
      done = true;
      if (mine !== generation || !child) return; // тот помощник ушёл, и счёт уже обнулён
      keeps = Math.max(0, keeps - 1);
      scheduleIdle();
    };
  }
  function onEnd(fn) { ends.add(fn); return () => ends.delete(fn); }
  return { take, request, keep, onEnd, close: () => stop(undefined, { graceful: true }), get running() { return Boolean(child); }, get pid() { return child?.pid ?? null; } };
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
