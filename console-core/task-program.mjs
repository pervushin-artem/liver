// Программа, которая меняет задачи Планировщика заданий (elevation.mjs): своя программа окна, Liver.exe. Она же просит
// права администратора, и окно UAC называет её. Другой запасной нет: окно о чужой программе человек не поймёт.

import { ensureWindowShell, placedShell, whileBusy } from "./window-shell.mjs";

/** Её могли ещё не скачать. Человек в это время ждёт ответа на нажатие. */
const DOWNLOAD_MS = 3 * 60_000;
/** Её уже ставит сервер панели. */
const BUSY_MS = 60_000;
/** Открывать окно ей здесь не нужно: годится ли она для этого, проверит тот, кому нужно окно. */
const unchecked = async () => ({ state: "unchecked" });

/**
 * { program } — на месте (не было — скачана и сверена с таблицей) или { reason, detail }: program_busy — ещё ставится,
 * program_download — не скачалась, program_failed — не встала.
 */
export async function taskProgram({ placed = placedShell, ensure = ensureWindowShell, busyMs = BUSY_MS } = {}) {
  const ready = placed();
  if (ready) return { program: ready };
  const signal = AbortSignal.timeout(DOWNLOAD_MS);
  const { state, reason, detail } = await whileBusy(() => ensure({ engine: null, check: unchecked, signal }), busyMs);
  const program = placed();
  if (program) return { program };
  if (state === "busy") return { reason: "program_busy" };
  if (state === "cancelled" || reason === "download" || reason === "absent") return { reason: "program_download" };
  return { reason: "program_failed", detail: [reason ?? state, detail].filter(Boolean).join(": ") };
}
