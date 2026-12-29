// Процессы по системам (docs/ПЕРЕНОС.md, «Интерфейс платформы»).
//
// Номер процесса система выдаёт заново, поэтому «процесс с таким pid жив» ещё не значит
// «это наш процесс»: сверяются командная строка и время старта. Не удалось узнать —
// null, и вызывающий процесс НЕ трогает.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { windowsPowerShellEnv } from "../winps.mjs";
import { windowsProgram } from "./exec-search.mjs";

/**
 * Жив ли процесс с этим номером — на Windows, macOS и Linux одинаково: сигнал 0 ничего не
 * шлёт, только проверяет. EPERM — процесс есть, но чужой (другой пользователь, служба):
 * жив. Мёртв — только ESRCH: непонятный отказ значит «может быть жив», и замок такого
 * владельца не снимается. Номер — целое от 1 до 2^31−1 (число или строка из цифр): kill(0)
 * и kill(-1) проверили бы свою группу или все процессы и ответили бы «жив», а больший номер
 * Node отвергает исключением, которое здесь прочиталось бы как «жив». Жив — ещё не
 * «наш»: номер система выдаёт заново (processIdentity сверяет командную строку и старт).
 * Свой pidAlive в модуле не заводится (tests/test-code-standard.mjs).
 */
export function pidAlive(pid) {
  const n = typeof pid === "string" && /^\s*\d+\s*$/.test(pid) ? Number(pid) : pid;
  if (!Number.isInteger(n) || n <= 0 || n > 0x7fffffff) return false;
  try { process.kill(n, 0); return true; } catch (error) { return error?.code !== "ESRCH"; }
}

/**
 * Сведения о процессах (память, время старта, кто слушает порт) — из ps и lsof: Linux и macOS.
 * На Windows их дают PowerShell (Get-CimInstance, Get-NetTCPConnection) и tasklist.
 */
export function processInfoFromPs(platform = process.platform) {
  return platform !== "win32";
}

/** Строка `ps -o lstart= -o command=`: время в UTC (24 знака), затем команда. */
export function parsePsIdentity(output) {
  const m = /^\s*([A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})\s+(\S[^\n]*)/.exec(String(output ?? ""));
  const created = m ? Date.parse(`${m[1]} UTC`) : NaN;
  return Number.isFinite(created) ? { commandLine: m[2].trimEnd(), created } : null;
}

/**
 * Отметка старта на Linux: загрузка системы + такты ядра с её начала. ps вычисляет время
 * старта от текущих часов: их перевели (после загрузки без часов реального времени — на
 * годы) — и свой процесс показался бы чужим.
 */
function linuxStamp(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  // Имя процесса в скобках может содержать пробелы и скобки — поля считаются после него.
  const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return /^\d+$/.test(ticks) && boot ? `${boot}:${ticks}` : null;
}

function posixIdentity(pid) {
  // LC_ALL=C и UTC — чтобы время не зависело от языка и часового пояса машины.
  return parsePsIdentity(execFileSync("/bin/ps", ["-ww", "-o", "lstart=", "-o", "command=", "-p", String(pid)], { windowsHide: true,
    encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  }));
}

function windowsIdentity(pid) {
  const out = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
    // Вывод — в UTF-8, как его читает node: иначе путь с кириллицей в командной строке
    // приходил бы в кодировке консоли (866 или 437 — смотря какая Windows).
    `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { [pscustomobject]@{ c = $p.CommandLine; t = $p.CreationDate.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress }`],
  // 45 с: холодный старт PowerShell с CIM на занятой машине доходил до 15 с (CI, 03.12.2026),
  // и свой процесс выглядел пропавшим. Не дождались — null, вызывающий процесс не трогает.
  { encoding: "utf8", windowsHide: true, timeout: 45_000, env: windowsPowerShellEnv() });
  if (!out.trim()) return null;
  const j = JSON.parse(out);
  const created = Date.parse(j.t);
  return Number.isFinite(created) ? { commandLine: String(j.c ?? ""), created } : null;
}

/**
 * @returns {{commandLine:string, created:number, stamp:string}|null} created — время старта,
 *   мс; stamp — отметка старта для точного сравнения: у процесса она не меняется, у
 *   другого процесса с тем же номером она другая.
 */
export function processIdentity(pid) {
  const id = Number(pid);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  try {
    const before = process.platform === "linux" ? linuxStamp(id) : null;
    const info = process.platform === "win32" ? windowsIdentity(id) : posixIdentity(id);
    if (!info) return null;
    if (process.platform !== "linux") return { ...info, stamp: String(info.created) };
    // Между чтениями номер мог достаться другому процессу.
    return before && linuxStamp(id) === before ? { ...info, stamp: before } : null;
  } catch { return null; }
}

/** Таблица процессов «pid ppid» построчно → Map(pid -> ppid). */
export function parsePidTable(text) {
  const table = new Map();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(ppid)) table.set(pid, ppid);
  }
  return table;
}

/** Предки процесса по таблице, ближайший первым (без него самого). */
export function ancestorsIn(table, pid) {
  const chain = [];
  const seen = new Set([pid]);
  for (let cur = table.get(pid); cur > 0 && !seen.has(cur) && chain.length < 64; cur = table.get(cur)) {
    chain.push(cur);
    seen.add(cur);
  }
  return chain;
}

/** Предки процесса, ближайший первым; не удалось узнать — null. */
export function processAncestors(pid = process.pid) {
  try {
    const text = process.platform === "win32"
      ? execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.ParentProcessId }"],
      { encoding: "utf8", windowsHide: true, timeout: 45_000, env: windowsPowerShellEnv() })
      : execFileSync("/bin/ps", ["-A", "-o", "pid=", "-o", "ppid="], { windowsHide: true, encoding: "utf8", timeout: 10_000 });
    return ancestorsIn(parsePidTable(text), pid);
  } catch { return null; }
}

// Потомки агента, которые выполняют работу: оболочки (через них идут фоновые команды),
// python, ffmpeg. MCP-серверы (node, bun) — служебные. Тот же список, что на Windows.
const WORK = /^-?(bash|sh|zsh|dash|fish|python[\d.]*|ffmpeg|ffprobe)$/;

// Слушатель таймеров панели (хук asyncRewake, `sh -c "node timer-listener.mjs"`) живёт всю
// сессию: это служба, а не работа, — иначе агент Claude не засыпал бы никогда (19.12.2026).
// Так же служба — сервер управления компьютером (computer-mcp.mjs): после первого действия с
// экраном он держит своего помощника всю сессию. Ветка службы пропускается целиком.
// Тот же список — $BackgroundServicePattern в panel/agent-sleep.ps1.
const SERVICE = /(timer-listener|computer-mcp)\.mjs/;

/** Есть ли у процесса рабочие потомки; text — вывод `ps -A -o pid= -o ppid= -o args=`. */
export function hasWorkingDescendants(text, pid) {
  return workingDescendants(text, pid, 1).length > 0;
}

/** Рабочие потомки процесса pid: [{pid, args}] — не больше limit (их команды называет пауза агентов). */
export function workingDescendants(text, pid, limit = Infinity) {
  const found = [];
  const children = new Map();
  for (const line of String(text).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!m) continue;
    const parent = Number(m[2]);
    if (!children.has(parent)) children.set(parent, []);
    // Имя — первое слово команды без пути (macOS даёт полный путь).
    children.get(parent).push({ pid: Number(m[1]), name: m[3].split(/\s+/)[0].split("/").at(-1), args: m[3] });
  }
  const seen = new Set([pid]);
  for (const current of seen) {
    for (const child of children.get(current) ?? []) {
      if (SERVICE.test(child.args)) continue;
      if (WORK.test(child.name)) {
        found.push({ pid: child.pid, args: child.args });
        if (found.length >= limit) return found;
      }
      seen.add(child.pid);
    }
  }
  return found;
}

/** Идёт ли у агента фоновая работа (Linux и macOS). Не удалось узнать — «да»: усыпить значило бы её оборвать. */
export function hasBackgroundWork(pid) {
  try {
    return hasWorkingDescendants(execFileSync("/bin/ps", ["-A", "-ww", "-o", "pid=", "-o", "ppid=", "-o", "args="], { windowsHide: true,
      encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    }), pid);
  } catch { return true; }
}

/** Команды фоновой работы агента (Linux и macOS); не удалось узнать — пусто. */
export function backgroundCommands(pid) {
  try {
    return workingDescendants(execFileSync("/bin/ps", ["-A", "-ww", "-o", "pid=", "-o", "ppid=", "-o", "args="], { windowsHide: true,
      encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    }), pid, 20).map((item) => item.args);
  } catch { return []; }
}

/** Память процессов вместе с потомками, КБ: Map(pid -> КБ); text — `ps -A -o pid= -o ppid= -o rss=`. */
export function treeMemory(text, pids) {
  const own = new Map();
  const children = new Map();
  for (const line of String(text).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const [pid, parent, rss] = m.slice(1).map(Number);
    own.set(pid, rss);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(pid);
  }
  return new Map(pids.map((root) => {
    const seen = new Set([root]); // множество растёт по ходу обхода и не даёт зациклиться
    let total = 0;
    for (const pid of seen) {
      total += own.get(pid) ?? 0;
      for (const child of children.get(pid) ?? []) seen.add(child);
    }
    return [root, total];
  }));
}

/** Память агентов, МБ (Linux и macOS). Не удалось узнать — пусто: снимок важнее этой цифры. */
export function processMemoryMb(pids) {
  if (!pids.length) return new Map();
  try {
    const text = execFileSync("/bin/ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "rss="], { windowsHide: true,
      encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    });
    return new Map([...treeMemory(text, pids)].map(([pid, kb]) => [pid, Math.round(kb / 1024)]));
  } catch { return new Map(); }
}

// --- Снятие процесса вместе с потомками -------------------------------------------------
//
// claude поднимает MCP-серверы, codex app-server — команды и инструменты. child.kill() на
// Windows — TerminateProcess одного процесса: потомки остаются сиротами, держат рабочую
// папку проекта и каналы и копятся (так сессии роутера чатов оставляли chat-mcp.mjs).
// Дерево на Windows снимает только taskkill /T, на Linux и macOS — сигнал группе, поэтому
// такие процессы запускаются своей группой (TREE_SPAWN).

/** Параметры spawn для процесса, которого потом снимают killTree: своя группа на Linux и macOS. */
export const TREE_SPAWN = Object.freeze({ detached: process.platform !== "win32" });

/** Снять процесс и всех его потомков. Процесс не запустился (нет pid) — ничего. */
export function killTree(child, { platform = process.platform, run = spawnSync } = {}) {
  if (!child?.pid) return;   // kill(-0) снял бы группу самого вызывающего
  if (platform === "win32") {
    run(windowsProgram("taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* уже нет */ } }
}
