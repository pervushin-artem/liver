// Сверка супервизора Windows с решателем на Node (panel/supervisor-shadow.ps1) — чтение для веб-панели:
// <каталог консоли>/runtime/shadow.json. Пишет его только супервизор; на Linux и macOS файла нет.

import { join } from "node:path";

import { readFleetStatus, runtimeDir } from "./agent-status.mjs";
import { readJsonOrDefault } from "./fsutil.mjs";

export const shadowPath = (env = process.env) => join(runtimeDir(env), "shadow.json");

/** Виды расхождений; незнакомый (супервизор новее страницы) — other. */
export const SHADOW_KINDS = Object.freeze(["state", "pid", "copies", "channel", "tab", "activity", "limit", "sleep", "sleep-busy", "wake", "restart", "schedule", "timers", "error"]);

const isoOrNull = (value) => { const at = Date.parse(value ?? ""); return Number.isFinite(at) ? new Date(at).toISOString() : null; };
const countOf = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);

/**
 * Доля сверенных проходов, с которой счёту расхождений можно верить. Решатель отвечает за миллисекунды,
 * и без сбоев пропусков нет вовсе; каждый сбой стоит паузы от 5 с. Одна сотая — около 15 минут в сутки:
 * больше — сверка стояла, и «расхождений нет» значило бы «не смотрели».
 */
export const SHADOW_MIN_SHARE = 0.99;
/** Отчёт пишется раз в минуту; старше — супервизор жив, а сверка в нём нет (ещё прежняя версия, сбой записи). */
export const SHADOW_STALE_MS = 180_000;

/**
 * Идёт ли сверка сейчас: stopped — супервизор не работает, off — выключена в коде, stale — жив, но о сверке
 * молчит, paused — решатель снят и поднимется после паузы, running — идёт. Файл остаётся на диске и после
 * гибели супервизора, поэтому о «сейчас» судят не по нему одному.
 */
function shadowState(saved, { running, now }) {
  if (!running) return "stopped";
  if (saved.enabled === false) return "off";
  if (!(Math.abs(now - Date.parse(saved.writtenAt ?? "")) <= SHADOW_STALE_MS)) return "stale";
  return saved.part?.running === true ? "running" : "paused";
}

/** Отчёт сверки или null — сверки на этой машине нет. */
export function readShadow(env = process.env, { now = Date.now(), isAlive } = {}) {
  const saved = readJsonOrDefault(shadowPath(env));
  if (!saved || typeof saved !== "object") return null;
  const passes = countOf(saved.passes), missed = countOf(saved.missed);
  const all = passes + missed;
  return {
    state: shadowState(saved, { running: readFleetStatus(env, { now, isAlive }).running, now }),
    since: isoOrNull(saved.since), writtenAt: isoOrNull(saved.writtenAt), passes, missed,
    trusted: all ? passes / all >= SHADOW_MIN_SHARE : null, // null — проходов ещё не было
    part: { passMs: Number(saved.part?.passMs) || 0, memoryMb: countOf(saved.part?.memoryMb) },
    faults: (Array.isArray(saved.faults) ? saved.faults : []).filter((item) => countOf(item?.count)).map((item) => ({ reason: String(item.reason ?? ""), count: item.count, lastAt: isoOrNull(item.lastAt) })),
    differences: (Array.isArray(saved.differences) ? saved.differences : []).filter((item) => countOf(item?.count)).map((item) => ({
      kind: SHADOW_KINDS.includes(item.kind) ? item.kind : "other", count: item.count, open: countOf(item.open), lastAt: isoOrNull(item.lastAt),
      agent: String(item.agent ?? ""), supervisor: String(item.supervisor ?? ""), part: String(item.part ?? ""),
    })),
  };
}
