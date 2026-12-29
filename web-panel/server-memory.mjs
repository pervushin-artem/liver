// Память агентов вживую (GET /api/memory): один снимок процессов машины на всех агентов и все
// вкладки (console-core/platform/process-memory.mjs), деревья и суммы — console-core/agent-memory.mjs.
//
// Страница спрашивает раз в ~5 с, пока она открыта и видна (web-panel/public/memory.js).
// Свежий снимок (моложе FRESH_MS) отдаётся всем вкладкам без нового; снимок, который уже
// снимается, ждут, а не начинают второй. Никто не спрашивает — ничего не снимается, а
// помощник Windows выходит сам (IDLE_MS).

import { freemem, totalmem } from "node:os";

import { memoryReport } from "../console-core/agent-memory.mjs";
import { readFleetStatus } from "../console-core/agent-status.mjs";
import { modelServerStatus } from "../console-core/model-server/index.mjs";
import { createProcessSnapshots } from "../console-core/platform/process-memory.mjs";

/** Снимок моложе этого отдаётся без нового: две вкладки не удваивают цену. */
export const FRESH_MS = 4000;

export function createMemory(ctx, {
  snapshots = createProcessSnapshots(), fleet = () => readFleetStatus(ctx.env), serverStatus = () => modelServerStatus(ctx.env),
  machine = () => ({ totalBytes: totalmem(), freeBytes: freemem() }),
} = {}) {
  let last = null;
  let lastAt = -Infinity;
  let inFlight = null;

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

  async function memory() {
    if (last && ctx.clock() - lastAt < FRESH_MS) return last;
    // Снимок не удался — страница показывает прочерк, причина — в server.log (раз в минуту).
    inFlight ??= measure().catch((error) => {
      ctx.failed("memory snapshot", String(error?.stack ?? error));
      return { at: new Date(ctx.clock()).toISOString(), unavailable: true, agents: [], shared: [], totalMb: null, machine: null };
    }).then((report) => { last = report; lastAt = ctx.clock(); return report; }).finally(() => { inFlight = null; });
    return inFlight;
  }

  return { memory, close: () => snapshots.close(), routes: [["GET", /^\/api\/memory$/, () => memory()]] };
}
