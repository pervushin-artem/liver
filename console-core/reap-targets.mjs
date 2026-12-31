// Кого снимать, а кого щадить при остановке: службы самой панели, поднятые агентом из своей сессии,
// и всё под ними живут дальше (docs/АРХИТЕКТУРА.md, «Процессы агента и их уборка»). Отдельно от
// agent-reap.mjs: то же решение берёт снятие процесса с потомками (platform/process-tree.mjs), а его
// грузят и маленькие постоянные процессы — сторож движка модели, мосты.

import { fileURLToPath } from "node:url";

import { readJsonRequired } from "./fsutil.mjs";

const PANEL = readJsonRequired(fileURLToPath(new URL("./agent-owner.json", import.meta.url))).panelProcesses.map((source) => new RegExp(source, "i"));

/** Служба самой панели (её не трогают): супервизор, сервер, демоны, окно Liver, установщик. */
export const isPanelProcess = (command) => PANEL.some((re) => re.test(String(command ?? "")));

/**
 * Кого убрать. processes — [{pid, ppid, command}], owned(p) — принадлежит ли агенту (метка,
 * участие в задании). keep — не трогать никогда (сам уборщик и его предки). roots — корни
 * агента (его лаунчер): цепочка родителей, дошедшая до корня, — агента, даже если выше стоит
 * служба панели. Процесс под службой панели (или сама служба) — в spared: агент поднял панель.
 */
export function selectReapTargets(processes, { owned, keep = [], roots = [] }) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const keepSet = new Set(keep.map(Number));
  const rootSet = new Set(roots.map(Number));
  const underPanel = (p) => {
    const seen = new Set();
    for (let cur = p; cur && !seen.has(cur.pid) && seen.size < 64; cur = byPid.get(cur.ppid)) {
      seen.add(cur.pid);
      if (cur !== p && rootSet.has(cur.pid)) return false;
      if (isPanelProcess(cur.command)) return true;
    }
    return false;
  };
  const targets = [];
  const spared = [];
  for (const p of processes) {
    if (keepSet.has(p.pid) || rootSet.has(p.pid) || !owned(p)) continue;
    (underPanel(p) ? spared : targets).push(p);
  }
  return { targets, spared };
}
