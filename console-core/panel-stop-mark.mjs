// Метка «сервер панели остановлен нарочно». Её ставят: сервер по «Остановить» (reason "stop"),
// переезд данных — install/move-to-liver.mjs и install/move-to-projects.mjs (reason "move", с
// pid переезда). Её читают: сторож программы Liver (console-core/server-watch.mjs) — с меткой он
// сервер не поднимает; open.mjs — во время переезда сервер не поднимает вовсе (иначе панель и
// служба встали бы на прежних путях данных), а метку «stop» снимает: запуск значком — решение
// владельца поднять панель снова. Метку «move» уважают и все, кто поднимает службу (moveHold):
// ensureSupervisor (console-core/supervisor.mjs), супервизор Windows при старте (Get-MoveHold
// в panel/agent-config.ps1 — тот же файл) и служба Linux и macOS (runService); шапка панели
// пишет «остановлена на переезд», а не «не работает». Имя файла, сроки и допуск сверки — таблица
// panel-stop-mark.json рядом: её же читает Get-MoveHold, копия числа разъехалась бы молча.
//
// Метка лежит не в каталоге консоли: переезд данных переносит сам этот каталог. Ключ — порт
// панели (он переезд переживает) и имя пользователя; папка — временная папка пользователя
// (на Linux — XDG_RUNTIME_DIR, если есть: /tmp общий). Срок: переезд, чей процесс умер или
// идёт дольше двух часов, сторожа не держит; «stop» — до следующего запуска, но не дольше 30 дней.
// Кроме номера процесса переезда метка хранит время его запуска (started): номер умершего
// переезда может достаться другой программе, и тогда живой номер с другим временем запуска —
// не переезд. Время запуска видно по-своему на каждой системе (processStartTime); не узнали —
// судим по номеру, как прежде. Сверка односторонняя: записанное время — «сейчас минус
// process.uptime()» самого переезда, оно ПОЗЖЕ времени создания процесса системой (на
// холодном или проверяемом антивирусом запуске — на секунды), а программа, получившая номер
// умершего переезда, запущена позже его. Поэтому другой процесс — только «запущен позже
// записанного больше чем на допуск»; запущенный раньше записанного — тот самый переезд.
//
// На Windows время запуска чужого процесса без PowerShell не узнать, а его запуск — секунды.
// Кто спрашивает часто в своём цикле событий (сторож программы Liver раз в 5 с, запросы
// сервера панели), берёт startTimeInBackground: ответ из памяти, свежий узнаётся в фоне,
// цикл не стоит. Синхронный processStartTime — для разовых вызовов при запуске (служба,
// open.mjs, ensureSupervisor).

import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { readJsonRequired } from "./fsutil.mjs";
import { unfinishedMove } from "./move-pending.mjs";
import { consoleHome } from "./paths.mjs";
import { windowsProgram } from "./platform/exec-search.mjs";
import { xdgUserDirs } from "./platform/paths.mjs";
import { pidAlive, processInfoFromPs } from "./platform/processes.mjs";
import { windowsPowerShellEnv } from "./winps.mjs";

/** Таблица метки (panel-stop-mark.json), общая с супервизором Windows. */
export const STOP_MARK_TABLE = Object.freeze(readJsonRequired(fileURLToPath(new URL("./panel-stop-mark.json", import.meta.url))));
export const STOP_MARK_LIMITS = Object.freeze(Object.fromEntries(Object.entries(STOP_MARK_TABLE.limitsHours).map(([reason, hours]) => [reason, hours * 3600_000])));
const MOVE = STOP_MARK_TABLE.moveReason;

export function stopMarkDir(env = process.env, platform = process.platform) {
  return (xdgUserDirs(platform) && String(env.XDG_RUNTIME_DIR ?? "").trim()) || tmpdir();
}

const OTHER_CHARS = new RegExp(`[^${STOP_MARK_TABLE.userChars}]`, "g");

function user() {
  try { return String(userInfo().username).replace(OTHER_CHARS, "_") || STOP_MARK_TABLE.userFallback; } catch { return STOP_MARK_TABLE.userFallback; }
}

export const stopMarkFile = (port, { dir = stopMarkDir() } = {}) => join(dir, STOP_MARK_TABLE.fileName.replace("{user}", user()).replace("{port}", String(Number(port))));

/** Насколько могут расходиться два взгляда на время запуска одного процесса. */
export const START_TIME_SLACK_MS = STOP_MARK_TABLE.startSlackSeconds * 1000;
const startCache = new Map();

const START_CACHE_MS = 15_000;
const startPending = new Set();

/** ps -o etime=: «[[дд-]чч:]мм:сс» — сколько секунд процесс уже идёт, или null. */
export function parseElapsed(text) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(text ?? "").trim());
  if (!match) return null;
  const [, days = 0, hours = 0, minutes, seconds] = match;
  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

/**
 * Команда и разбор ответа для времени запуска pid. Windows — Get-Process. macOS и Linux —
 * ps -o etime= (сколько процесс уже идёт), время запуска = сейчас минус это: без местного
 * времени и перехода на летнее, как было бы у lstart.
 */
function startTimeQuery(pid, platform) {
  if (!processInfoFromPs(platform)) {
    return {
      file: windowsProgram("powershell.exe", { platform }),
      args: ["-NoProfile", "-NonInteractive", "-Command",
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds() }`],
      env: windowsPowerShellEnv(process.env),
      parse: (out) => { const text = String(out).trim(); const ms = Number(text); return text && Number.isFinite(ms) ? ms : null; },
    };
  }
  return {
    file: "ps",
    args: ["-o", "etime=", "-p", String(pid)],
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
    parse: (out, now) => { const elapsed = parseElapsed(out); return elapsed === null ? null : now - elapsed * 1000; },
  };
}

/**
 * Время запуска процесса pid (мс) или null — не узнать; синхронно (запуск PowerShell на
 * Windows — секунды: только для разовых вызовов). Свой процесс — по его же часам. Ответ
 * помнится 15 секунд.
 */
export function processStartTime(pid, { platform = process.platform, exec = execFileSync, now = Date.now() } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid) return Math.round(now - process.uptime() * 1000);
  const cached = startCache.get(pid);
  if (cached && now - cached.at < START_CACHE_MS) return cached.value;
  let value = null;
  try {
    const query = startTimeQuery(pid, platform);
    const out = exec(query.file, query.args, { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: query.env });
    value = query.parse(out, now);
  } catch { value = null; }
  startCache.set(pid, { at: now, value });
  return value;
}

/**
 * Время запуска pid, не останавливая цикл событий: что уже известно (и устаревшее, пока
 * свежее узнаётся), иначе null — «не узнать», судим по номеру. Устаревший или неизвестный
 * ответ запускает фоновый запрос (execFile), один на номер за раз.
 */
export function startTimeInBackground(pid, { platform = process.platform, exec = execFile, now = Date.now() } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid) return Math.round(now - process.uptime() * 1000);
  const cached = startCache.get(pid);
  if (cached && now - cached.at < START_CACHE_MS) return cached.value;
  if (!startPending.has(pid)) {
    startPending.add(pid);
    const done = (value) => { startPending.delete(pid); startCache.set(pid, { at: Date.now(), value }); };
    try {
      const query = startTimeQuery(pid, platform);
      const child = exec(query.file, query.args, { encoding: "utf8", timeout: 10_000, windowsHide: true, env: query.env }, (error, out) => {
        let value = null;
        if (!error) { try { value = query.parse(out, Date.now()); } catch { value = null; } }
        done(value);
      });
      child?.stdin?.end?.();   // PowerShell с открытым входом может ждать его конца
    } catch { done(null); }
  }
  return cached ? cached.value : null;
}

/**
 * Поставить метку. reason: "stop" | "move"; у "move" — pid процесса переезда и время его
 * запуска (started).
 */
export function writeStopMark(port, reason, { dir, pid = reason === MOVE ? process.pid : null, now = Date.now(), started, startTimeOf = processStartTime } = {}) {
  const file = stopMarkFile(port, { dir });
  mkdirSync(join(file, ".."), { recursive: true });
  const startedAt = started !== undefined ? started : (Number.isInteger(pid) ? startTimeOf(pid) : null);
  writeFileSync(file, JSON.stringify({
    reason, pid, ...(Number.isFinite(startedAt) ? { started: startedAt } : {}),
    at: new Date(now).toISOString(), until: now + (STOP_MARK_LIMITS[reason] ?? STOP_MARK_LIMITS[MOVE]),
  }), { mode: 0o600 });
  return file;
}

/**
 * Действующая метка или null: срок не вышел, процесс переезда жив — тот самый: запущен не
 * позже записанного (с допуском). Позже — номер достался другой программе.
 */
export function activeStopMark(port, { dir, now = Date.now(), isAlive = pidAlive, startTimeOf = processStartTime } = {}) {
  if (!(Number(port) > 0)) return null;
  let mark;
  try { mark = JSON.parse(readFileSync(stopMarkFile(port, { dir }), "utf8")); } catch { return null; }
  if (!mark || !(Number(mark.until) > now)) return null;
  if (Number.isInteger(mark.pid)) {
    if (!isAlive(mark.pid)) return null;
    if (Number.isFinite(mark.started)) {
      const started = startTimeOf(mark.pid);
      if (Number.isFinite(started) && started > mark.started + START_TIME_SLACK_MS) return null;
    }
  }
  return mark;
}

/** Снять метку; reason — только метку этого вида (переезд не снимает чужую «stop»). */
export function clearStopMark(port, { dir, reason = null } = {}) {
  const file = stopMarkFile(port, { dir });
  if (reason) {
    let mark = null;
    try { mark = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
    if (mark?.reason !== reason) return;
  }
  rmSync(file, { force: true });
}

/** Порт панели из её настроек (web-panel/settings.mjs, web-panel.json); настроек нет — null. */
export function panelPort(env = process.env) {
  try {
    const port = JSON.parse(readFileSync(join(consoleHome(env), "web-panel.json"), "utf8").replace(/^\uFEFF/, "")).port;
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch { return null; }
}

/**
 * Службу и сервер панели не поднимать: идёт переезд данных (метка «move») или прошлый оборвался
 * и папки ещё не возвращены (move-pending.mjs; unfinished — файл его записи). Метка или null.
 */
export function moveHold(env = process.env, { dir, now, isAlive, startTimeOf } = {}) {
  const mark = activeStopMark(panelPort(env), { dir, now, isAlive, startTimeOf });
  if (mark?.reason === MOVE) return mark;
  const unfinished = unfinishedMove(env);
  return unfinished ? { reason: MOVE, unfinished } : null;
}
