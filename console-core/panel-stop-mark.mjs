// Метка «сервер панели остановлен нарочно». Её ставят: сервер по «Остановить» (reason "stop"),
// переезд данных — install/move-to-liver.mjs и install/move-to-projects.mjs (reason "move", с
// pid переезда). Её читают: сторож программы Liver (desktop/server-watch.mjs) — с меткой он
// сервер не поднимает; open.mjs — во время переезда сервер не поднимает вовсе (иначе панель и
// служба встали бы на прежних путях данных), а метку «stop» снимает: запуск значком — решение
// владельца поднять панель снова. Метку «move» уважают и все, кто поднимает службу (moveHold):
// ensureSupervisor (console-core/supervisor.mjs), супервизор Windows при старте (Get-MoveHold
// в panel/agent-config.ps1 — тот же файл) и служба Linux и macOS (runService); шапка панели
// пишет «остановлена на переезд», а не «не работает».
//
// Метка лежит не в каталоге консоли: переезд данных переносит сам этот каталог. Ключ — порт
// панели (он переезд переживает) и имя пользователя; папка — временная папка пользователя
// (на Linux — XDG_RUNTIME_DIR, если есть: /tmp общий). Срок: переезд, чей процесс умер или
// идёт дольше двух часов, сторожа не держит; «stop» — до следующего запуска, но не дольше 30 дней.
// Кроме номера процесса переезда метка хранит время его запуска (started): номер умершего
// переезда может достаться другой программе, и тогда живой номер с другим временем запуска —
// не переезд. Время запуска видно по-своему на каждой системе (processStartTime); не узнали —
// судим по номеру, как прежде.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import { consoleHome } from "./paths.mjs";

export const STOP_MARK_LIMITS = { stop: 30 * 24 * 3600_000, move: 2 * 3600_000 };

export function stopMarkDir(env = process.env, platform = process.platform) {
  return (platform === "linux" && String(env.XDG_RUNTIME_DIR ?? "").trim()) || tmpdir();
}

function user() {
  try { return String(userInfo().username).replace(/[^A-Za-z0-9_.-]/g, "_") || "user"; } catch { return "user"; }
}

export const stopMarkFile = (port, { dir = stopMarkDir() } = {}) => join(dir, `liver-panel-${user()}-${Number(port)}.stopped.json`);

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** Насколько могут расходиться два взгляда на время запуска одного процесса. */
export const START_TIME_SLACK_MS = 5000;
const startCache = new Map();

/**
 * Время запуска процесса pid (мс) или null — не узнать. Windows — Get-Process, macOS и
 * Linux — ps (lstart, с точностью до секунды). Свой процесс — по его же часам. Ответ
 * помнится 15 секунд: сторож программы спрашивает часто.
 */
export function processStartTime(pid, { platform = process.platform, exec = execFileSync, now = Date.now() } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid) return Math.round(now - process.uptime() * 1000);
  const cached = startCache.get(pid);
  if (cached && now - cached.at < 15_000) return cached.value;
  let value = null;
  try {
    const options = { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] };
    if (platform === "win32") {
      const out = exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds() }`], options);
      const ms = Number(String(out).trim());
      value = String(out).trim() && Number.isFinite(ms) ? ms : null;
    } else {
      const out = exec("ps", ["-o", "lstart=", "-p", String(pid)], { ...options, env: { ...process.env, LC_ALL: "C", LANG: "C" } });
      const ms = Date.parse(String(out).trim().replace(/\s+/g, " "));
      value = Number.isFinite(ms) ? ms : null;
    }
  } catch { value = null; }
  startCache.set(pid, { at: now, value });
  return value;
}

/**
 * Поставить метку. reason: "stop" | "move"; у "move" — pid процесса переезда и время его
 * запуска (started).
 */
export function writeStopMark(port, reason, { dir, pid = reason === "move" ? process.pid : null, now = Date.now(), started, startTimeOf = processStartTime } = {}) {
  const file = stopMarkFile(port, { dir });
  mkdirSync(join(file, ".."), { recursive: true });
  const startedAt = started !== undefined ? started : (Number.isInteger(pid) ? startTimeOf(pid) : null);
  writeFileSync(file, JSON.stringify({
    reason, pid, ...(Number.isFinite(startedAt) ? { started: startedAt } : {}),
    at: new Date(now).toISOString(), until: now + (STOP_MARK_LIMITS[reason] ?? STOP_MARK_LIMITS.move),
  }), { mode: 0o600 });
  return file;
}

/**
 * Действующая метка или null: срок не вышел, процесс переезда жив — тот самый: его время
 * запуска совпадает с записанным (номер мог достаться другой программе).
 */
export function activeStopMark(port, { dir, now = Date.now(), isAlive = alive, startTimeOf = processStartTime } = {}) {
  if (!(Number(port) > 0)) return null;
  let mark;
  try { mark = JSON.parse(readFileSync(stopMarkFile(port, { dir }), "utf8")); } catch { return null; }
  if (!mark || !(Number(mark.until) > now)) return null;
  if (Number.isInteger(mark.pid)) {
    if (!isAlive(mark.pid)) return null;
    if (Number.isFinite(mark.started)) {
      const started = startTimeOf(mark.pid);
      if (Number.isFinite(started) && Math.abs(started - mark.started) > START_TIME_SLACK_MS) return null;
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

/** Идёт переезд данных (метка «move»): службу и сервер панели не поднимать. Метка или null. */
export function moveHold(env = process.env, { dir, now, isAlive, startTimeOf } = {}) {
  const mark = activeStopMark(panelPort(env), { dir, now, isAlive, startTimeOf });
  return mark?.reason === "move" ? mark : null;
}
