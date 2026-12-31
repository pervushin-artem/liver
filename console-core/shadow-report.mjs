// Сверка супервизора Windows с решателем на Node (panel/supervisor-shadow.ps1) — чтение для веб-панели:
// <каталог консоли>/runtime/shadow.json. Пишет его только супервизор; на Linux и macOS файла нет.

import { join } from "node:path";

import { runtimeDir } from "./agent-status.mjs";
import { readJsonOrDefault } from "./fsutil.mjs";

export const shadowPath = (env = process.env) => join(runtimeDir(env), "shadow.json");

/** Виды расхождений; незнакомый (супервизор новее страницы) — other. */
export const SHADOW_KINDS = Object.freeze(["state", "pid", "copies", "channel", "tab", "activity", "limit", "sleep", "sleep-busy", "wake", "restart", "schedule", "timers", "error"]);

const isoOrNull = (value) => { const at = Date.parse(value ?? ""); return Number.isFinite(at) ? new Date(at).toISOString() : null; };
const countOf = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);

/** Отчёт сверки или null — сверки на этой машине нет. */
export function readShadow(env = process.env) {
  const saved = readJsonOrDefault(shadowPath(env));
  if (!saved || typeof saved !== "object") return null;
  return {
    since: isoOrNull(saved.since), writtenAt: isoOrNull(saved.writtenAt), passes: countOf(saved.passes),
    part: { running: saved.part?.running === true, passMs: Number(saved.part?.passMs) || 0, memoryMb: countOf(saved.part?.memoryMb) },
    differences: (Array.isArray(saved.differences) ? saved.differences : []).filter((item) => countOf(item?.count)).map((item) => ({
      kind: SHADOW_KINDS.includes(item.kind) ? item.kind : "other", count: item.count, open: countOf(item.open), lastAt: isoOrNull(item.lastAt),
      agent: String(item.agent ?? ""), supervisor: String(item.supervisor ?? ""), part: String(item.part ?? ""),
    })),
  };
}
