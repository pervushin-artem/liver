// Отметка «остановлен человеком» — operator-stop.json в каталоге агента, одна на все системы: её же ставит и
// снимает супервизор Windows (panel/operator-stop.ps1). На диске, чтобы пережить перезапуск службы.
// Секретарь с ней — «в резерве»: не поднимается, пока не запустят. Агент Claude или Codex с ней спит,
// и работа, принятая до остановки, его не поднимает (service/agent-work.mjs); поднимают новое сообщение, срок
// таймера или задания и «Запустить». Снимает отметку любой подъём; сон, пауза и «Остановить» → «Всё» её агентам не ставят.
import { rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";

const markFile = (agent) => join(agent.stateDir, "operator-stop.json");

/** Когда человек остановил агента (мс); отметки нет — null. Испорченная — тоже отметка: время — у файла. */
export function stoppedAt(agent) {
  let written;
  try { written = statSync(markFile(agent)).mtimeMs; } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const at = Date.parse(readJsonOrDefault(markFile(agent))?.stoppedAt);
  return Number.isFinite(at) ? at : written;
}

export function markStopped(agent, now) {
  writeFileAtomic(markFile(agent), JSON.stringify({ stoppedAt: new Date(now).toISOString(), by: "operator" }));
}

export const clearStopped = (agent) => rmSync(markFile(agent), { force: true });
