// Снятие процесса вместе с потомками — на Windows, macOS и Linux.
//
// claude поднимает MCP-серверы, codex app-server — команды и инструменты. child.kill() на
// Windows — TerminateProcess одного процесса: потомки остаются сиротами, держат рабочую
// папку проекта и каналы и копятся (так сессии роутера чатов оставляли chat-mcp.mjs).
// На Linux и macOS дерево снимает сигнал группе, поэтому такие процессы запускаются своей
// группой (TREE_SPAWN). На Windows — по снимку со временем запуска (bornUnder в processes.mjs),
// не taskkill /T: номер родителя у сироты не меняется, и программа, запущенная выходящей сразу
// запускалкой (Discord, Slack — Update.exe), числилась бы ребёнком процесса, получившего номер
// запускалки, — taskkill /T снял бы её (так 30.12.2026 пауза агентов закрыла Discord). Снимка
// нет — снимается только сам процесс.
//
// Отдельно от processes.mjs: его грузят прежние версии при обновлении (console-host/runtime.mjs),
// и нового импорта (process-memory.mjs) там быть не может.

import { takeWindowsSnapshotSync } from "./process-memory.mjs";
import { descendants, indexSnapshot } from "./processes.mjs";

/** Параметры spawn для процесса, которого потом снимают killTree: своя группа на Linux и macOS. */
export const TREE_SPAWN = Object.freeze({ detached: process.platform !== "win32" });

/** Снять процесс и всех его потомков. Процесс не запустился (нет pid) — ничего. */
export function killTree(child, { platform = process.platform, snapshot = takeWindowsSnapshotSync, kill = (pid) => process.kill(pid) } = {}) {
  if (!child?.pid) return;   // kill(-0) снял бы группу самого вызывающего
  if (platform === "win32") {
    let rows = [];
    try { rows = snapshot(); } catch { /* без снимка — только сам процесс */ }
    const tree = [...descendants(indexSnapshot(rows), child.pid)].reverse();   // сначала глубокие
    for (const pid of [...tree.map((row) => row.pid), child.pid]) { try { kill(pid); } catch { /* уже вышел */ } }
    return;
  }
  try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* уже нет */ } }
}
