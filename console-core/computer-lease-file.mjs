// Файл аренды компьютера (console-core/computer-lease.mjs) — только чтение и «держится ли».
// Отдельно и без тяжёлых зависимостей: его же читает команда для скриптов агента
// (console-core/computer-status.mjs), которую опрашивают раз в секунду.

import { existsSync, readFileSync, statSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

import { stripBom } from "./fsutil.mjs";
import { consoleHome } from "./paths.mjs";

/** Сколько без действий аренда держится: дольше агент за экраном не думает. */
export const LEASE_IDLE_MS = 3 * 60_000;

export const leaseDir = (env = process.env) => join(consoleHome(env), "computer");
export const leaseFile = (env = process.env) => join(leaseDir(env), "lease.json");
/** Пульс держателя: файл трогает его процесс раз в BEAT_MS (номер процесса Windows отдаёт снова). */
export const BEAT_MS = 10_000;
export const BEAT_STALE_MS = 60_000;
const safe = (id) => String(id ?? "").replace(/[^A-Za-z0-9_.-]/g, "_");
export const beatFile = (env, agentId, pid) => join(leaseDir(env), `beat-${safe(agentId)}-${Number(pid) || 0}`);
/**
 * Метка «владелец забрал управление у агента»: пишется сразу, без замка аренды, — команда для
 * скриптов (computer-status.mjs) по ней отвечает «пауза», даже если аренду ещё не переписали.
 * Снимает её только то, что снова пускает агента: аренда, взятая им после нового сообщения владельца.
 */
export const stopMarkFile = (env, agentId) => join(leaseDir(env), `stopped-${safe(agentId)}`);
export const stopMarked = (env, agentId) => existsSync(stopMarkFile(env, agentId));

/** Сколько мс назад держатель отметился (реальное время), или null — пульса нет. */
export function beatAge(env, holder, realNow = Date.now()) {
  try { return realNow - statSync(beatFile(env, holder.agentId, holder.pid)).mtimeMs; } catch { return null; }
}

/** Жив ли процесс: EPERM — жив, но чужой. */
export function processAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

export function readLeaseFile(env = process.env) {
  try {
    const data = JSON.parse(stripBom(readFileSync(leaseFile(env), "utf8")));
    return { holder: data?.holder?.agentId || data?.holder?.owner === true ? data.holder : null, waiters: Array.isArray(data?.waiters) ? data.waiters.filter((w) => w?.agentId) : [] };
  } catch { return { holder: null, waiters: [] }; }
}

/**
 * Почему аренда уже ничья: "dead" — держателя нет (или взята до загрузки машины), "expired" —
 * резерв (computer_reserve) кончился, "idle" — долго без действий; null — держится. Пока резерв
 * идёт, простой не в счёт. beat — сколько мс назад держатель отметился (beatAge).
 */
export function staleReason(holder, { now = Date.now(), alive = processAlive, bootedAt = Date.now() - uptime() * 1000, idleMs = LEASE_IDLE_MS, beat } = {}) {
  if (!holder) return null;
  const since = Date.parse(holder.since);
  // Аренду владельца снимает его простой (checkOwner), а не номер процесса; перезагрузка — тоже.
  if (holder.owner) return Number.isFinite(since) && since < bootedAt ? "dead" : null;
  if (!alive(holder.pid) || (Number.isFinite(since) && since < bootedAt)) return "dead";
  // Номер процесса мог достаться другой программе: держатель с пульсом жив, только пока отмечается.
  if (holder.beat && !(Number.isFinite(beat) && beat <= BEAT_STALE_MS)) return "dead";
  const until = Date.parse(holder.reservedUntil);
  if (Number.isFinite(until)) return now < until ? null : "expired";
  const last = Date.parse(holder.lastActivity);
  if (!Number.isFinite(last) || now - last >= idleMs) return "idle";
  return null;
}

/** staleReason с пульсом из файла: так смотрят все, кроме проверок с подставным временем пульса. */
export function leaseStale(env, holder, opts = {}) {
  return holder ? staleReason(holder, { beat: holder.beat ? beatAge(env, holder) : undefined, ...opts }) : null;
}
