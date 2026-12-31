// Все процессы машины с меткой агента (console-core/agent-owner.json, переменная marker) — по
// системам (docs/ПЕРЕНОС.md, «Интерфейс платформы»). Кому из агентов процесс принадлежит и что
// с ним делать, решает console-core/agent-reap.mjs; здесь только чтение.
//
// Метку ребёнок получает от родителя при запуске и уносит с собой, даже когда родитель умер и
// система переписала его родителем init (двойной fork демона, `nohup … &`): по дереву такого
// уже не найти, по метке — да.
// - Linux — /proc/<pid>/environ (только свои процессы: чужие отказывают, их пропускаем);
// - macOS — `ps -E` (окружение на момент запуска, только свои процессы);
// - Windows — не здесь: процессы агента держит задание Windows (panel/agent-job.ps1), а
//   окружение чужого процесса без чтения его памяти не узнать.

import { execFile, execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

import { joinWords, quotePaths } from "./command-line.mjs";
import { windowsProgram } from "./exec-search.mjs";
import { pidAlive } from "./processes.mjs";

/** Значение метки в строке окружения «ИМЯ=значение» (Linux: разделитель \0, macOS: пробел). */
export function markerIn(text, name, separator) {
  const prefix = `${name}=`;
  if (separator === "\0") {
    for (const entry of String(text ?? "").split("\0")) if (entry.startsWith(prefix)) return entry.slice(prefix.length);
    return null;
  }
  // macOS: окружение — словами после аргументов; метка — отдельным словом (значение без пробелов).
  // Последнее совпадение: окружение идёт после аргументов, а в аргументах тот же текст мог быть.
  const all = [...String(text ?? "").matchAll(new RegExp(`(?:^|\\s)${name}=(\\S+)`, "g"))];
  return all.length ? all.at(-1)[1] : null;
}

function linuxProcesses(name) {
  const rows = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      // Одно слово — программа сама переписала свою строку (setproctitle): как есть.
      const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+$/, "").split("\0");
      const command = argv.length > 1 ? joinWords(argv) : argv[0].trim();
      let marker = null;
      try { marker = markerIn(readFileSync(`/proc/${pid}/environ`, "utf8"), name, "\0"); } catch { /* чужой процесс: окружение закрыто — не наш */ }
      rows.push({ pid, ppid: Number.isSafeInteger(ppid) ? ppid : 0, command, marker });
    } catch { /* процесс вышел между чтениями */ }
  }
  return rows;
}

/** Строки `ps -o pid= -o ppid= -o args=` → [{pid, ppid, command}]. */
export function parsePsTable(text) {
  const rows = [];
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*?)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return rows;
}

function macProcesses(name) {
  // UTF-8, а не C: с C ps заменяет нелатинские буквы кодами, и путь службы на диске не найти.
  const ps = (args) => execFileSync("/bin/ps", args, { encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "en_US.UTF-8" } });
  // Две выдачи: команда — без окружения (её показывают человеку), метка — из выдачи с -E.
  const table = parsePsTable(ps(["-axww", "-o", "pid=", "-o", "ppid=", "-o", "args="]));
  const markers = new Map(parsePsTable(ps(["-axwwE", "-o", "pid=", "-o", "ppid=", "-o", "args="])).map((row) => [row.pid, markerIn(row.command, name, " ")]));
  return table.map((row) => ({ ...row, command: quotePaths(row.command), marker: markers.get(row.pid) ?? null }));
}

/**
 * Все процессы машины: [{pid, ppid, command, marker}], marker — значение метки name или null,
 * command — слова с пробелом внутри в кавычках (command-line.mjs).
 * Windows — исключение: там процессы агента перечисляет его задание.
 */
export function listMarkedProcesses(name, { platform = process.platform } = {}) {
  if (platform === "linux") return linuxProcesses(name);
  if (platform === "darwin") return macProcesses(name);
  throw new Error(`process markers: not on ${platform}`);
}

/**
 * Открыта ли программа (Linux и macOS; конец паузы «пока открыта программа»): matches(имя
 * процесса) — agent-pause.mjs programMatches. Не узнать — null.
 */
export function isProgramRunning(matches, { list = () => execFileSync("/bin/ps", ["-axww", "-o", "pid=", "-o", "ppid=", "-o", "args="],
  { encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }) } = {}) {
  try { return parsePsTable(list()).some((row) => matches(row.command.trim().split(/\s+/)[0] ?? "")); } catch { return null; }
}

/** Есть ли у этой системы метки процессов (окружение читается): Linux и macOS. На Windows — задание лаунчера. */
export const hasProcessMarkers = (platform = process.platform) => platform === "linux" || platform === "darwin";

/** Сколько ждать саму просьбу закрыться (taskkill). */
const ASK_TIMEOUT_MS = 3_000;

/** Действия над процессами этой системы: polite — да/нет или обещание; в проверках подменяются. */
export function systemOps(platform = process.platform) {
  if (platform === "win32") {
    return {
      // Без /F taskkill только просит окна процесса закрыться; у процесса без окна (консольный)
      // просьба не проходит (код не 0) — его ждать незачем. Обещанием: просят многих сразу.
      polite: (pid) => new Promise((done) => {
        execFile(windowsProgram("taskkill.exe"), ["/PID", String(pid)], { windowsHide: true, timeout: ASK_TIMEOUT_MS }, (error) => done(!error));
      }),
      force: (pid) => { try { process.kill(pid, "SIGKILL"); } catch { /* уже вышел */ } },
      alive: pidAlive,
    };
  }
  return {
    polite: (pid) => { try { process.kill(pid, "SIGTERM"); return true; } catch { return false; } },
    force: (pid) => { try { process.kill(pid, "SIGKILL"); } catch { /* уже вышел */ } },
    alive: pidAlive,
  };
}
