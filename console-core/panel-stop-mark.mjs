// Метка «сервер панели остановлен нарочно». Её ставят: сервер по «Остановить» (reason "stop"),
// переезд данных — install/move-to-liver.mjs и install/move-to-projects.mjs (reason "move", с
// pid переезда). Её читают: сторож программы Liver (desktop/server-watch.mjs) — с меткой он
// сервер не поднимает; open.mjs — во время переезда сервер не поднимает вовсе (иначе панель и
// служба встали бы на прежних путях данных), а метку «stop» снимает: запуск значком — решение
// владельца поднять панель снова.
//
// Метка лежит не в каталоге консоли: переезд данных переносит сам этот каталог. Ключ — порт
// панели (он переезд переживает) и имя пользователя; папка — временная папка пользователя
// (на Linux — XDG_RUNTIME_DIR, если есть: /tmp общий). Срок: переезд, чей процесс умер или
// идёт дольше двух часов, сторожа не держит; «stop» — до следующего запуска, но не дольше 30 дней.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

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

/** Поставить метку. reason: "stop" | "move"; у "move" — pid процесса переезда. */
export function writeStopMark(port, reason, { dir, pid = reason === "move" ? process.pid : null, now = Date.now() } = {}) {
  const file = stopMarkFile(port, { dir });
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ reason, pid, at: new Date(now).toISOString(), until: now + (STOP_MARK_LIMITS[reason] ?? STOP_MARK_LIMITS.move) }), { mode: 0o600 });
  return file;
}

/** Действующая метка или null: срок не вышел, процесс переезда жив. */
export function activeStopMark(port, { dir, now = Date.now(), isAlive = alive } = {}) {
  if (!(Number(port) > 0)) return null;
  let mark;
  try { mark = JSON.parse(readFileSync(stopMarkFile(port, { dir }), "utf8")); } catch { return null; }
  if (!mark || !(Number(mark.until) > now)) return null;
  if (Number.isInteger(mark.pid) && !isAlive(mark.pid)) return null;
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
