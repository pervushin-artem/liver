// Программа, которая меняет задачи Планировщика заданий (elevation.mjs): своя программа окна, Liver.exe. Она же просит
// права администратора, и окно UAC называет её. Другой запасной нет: окно о чужой программе человек не поймёт.

import { ensureWindowShell, placedTaskProgram, whileBusy } from "./window-shell.mjs";

/** Её могли ещё не скачать. Человек в это время ждёт ответа на нажатие. */
const DOWNLOAD_MS = 3 * 60_000;
/** Её уже ставит сервер панели. */
const BUSY_MS = 60_000;

/**
 * { program } — на месте (не было — скачана и сверена с таблицей) или { reason, detail }: program_busy — ещё ставится,
 * program_download — не скачалась, program_failed — не встала. onWait — её придётся ждать.
 */
export async function taskProgram({ placed = placedTaskProgram, ensure = ensureWindowShell, busyMs = BUSY_MS, onWait = () => {} } = {}) {
  const ready = placed();
  if (ready) return { program: ready };
  onWait();
  const signal = AbortSignal.timeout(DOWNLOAD_MS);
  const { state, reason, detail } = await whileBusy(() => ensure({ engine: null, judge: false, signal }), busyMs);
  const program = placed();
  if (program) return { program };
  if (state === "busy") return { reason: "program_busy" };
  if (state === "cancelled" || reason === "download" || reason === "absent") return { reason: "program_download" };
  return { reason: "program_failed", detail: [reason ?? state, detail].filter(Boolean).join(": ") };
}
