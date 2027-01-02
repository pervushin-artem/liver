// Память агентов вживую — часть «memory» живого состояния (GET /api/live, server-live.mjs): один снимок
// процессов машины на всех агентов и все окна (console-core/platform/process-memory.mjs), деревья и
// суммы — console-core/agent-memory.mjs.
//
// Снимок — раз в EVERY_MS и только пока открыта и видна страница, где память показана. Никто не
// ждёт — ничего не снимается, а помощник Windows выходит сам (IDLE_MS).

import { freemem, totalmem } from "node:os";

import { memoryReport } from "../console-core/agent-memory.mjs";
import { readFleetStatus } from "../console-core/agent-status.mjs";
import { modelServerStatus } from "../console-core/model-server/index.mjs";
import { createProcessSnapshots } from "../console-core/platform/process-memory.mjs";

const EVERY_MS = 5000;
// Память процесса дрожит на каждом снимке. Меньше этой доли (и меньше 1 МБ) — не новость: показанное
// остаётся верным с той же точностью, а страница ничего не разбирает и не перерисовывает.
const SHARE = 0.02;
/** Свободная память машины меняется вся сразу: её порог — доля всей памяти. */
const FREE_SHARE = 0.01;

const notable = (before, after) => (before === undefined) !== (after === undefined) || Math.abs(after - before) > Math.max(1, before * SHARE);

/** Числа отчёта: что показано → МБ. */
function figures(report) {
  const out = new Map([["total", report.totalMb]]);
  for (const owner of [...report.agents, ...report.shared]) {
    const id = owner.key ?? `shared ${owner.id}`;
    out.set(id, owner.mb);
    for (const process of owner.processes) out.set(`${id} ${process.pid}`, process.mb);
  }
  return out;
}

/** Что показывать: новый отчёт — только когда в нём видна перемена, иначе прежний. */
export function settledMemory(before, after) {
  if (before.unavailable || after.unavailable) return before.unavailable && after.unavailable ? before : after;
  if (before.machine?.totalMb !== after.machine?.totalMb || before.metric !== after.metric) return after;
  if (after.machine && Math.abs(after.machine.freeMb - before.machine.freeMb) > after.machine.totalMb * FREE_SHARE) return after;
  const [was, now] = [figures(before), figures(after)];
  return [...new Set([...was.keys(), ...now.keys()])].some((id) => notable(was.get(id), now.get(id))) ? after : before;
}

export function createMemory(ctx, {
  snapshots = createProcessSnapshots(), fleet = () => readFleetStatus(ctx.env), serverStatus = () => modelServerStatus(ctx.env),
  machine = () => ({ totalBytes: totalmem(), freeBytes: freemem() }),
} = {}) {
  async function measure() {
    const status = fleet();
    let modelPid = null;
    try { modelPid = serverStatus()?.pid ?? null; } catch { modelPid = null; } // сервер моделей не настроен — его нет в списке
    const snapshot = await snapshots.take();
    return memoryReport({
      snapshot, agents: status.agents ?? [], writtenAt: status.writtenAt,
      shared: Number.isSafeInteger(modelPid) && modelPid > 0 ? [{ id: "model-server", pid: modelPid }] : [],
      machine: machine(), now: ctx.clock(),
    });
  }

  // Снимок не удался — страница показывает прочерк, причина — в server.log (раз в минуту).
  const read = () => measure().catch((error) => {
    ctx.failed("memory snapshot", String(error?.stack ?? error));
    return { at: new Date(ctx.clock()).toISOString(), unavailable: true, agents: [], shared: [], totalMb: null, machine: null };
  });

  return { live: { everyMs: EVERY_MS, read, settle: settledMemory, same: (report) => ({ ...report, at: null, costMs: null }) } };
}
