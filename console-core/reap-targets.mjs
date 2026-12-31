// Кого снимать, а кого щадить при остановке: службы самой панели, поднятые агентом из своей сессии,
// другие агенты, которых они запустили, и всё под ними живут дальше (docs/АРХИТЕКТУРА.md, «Процессы
// агента и их уборка»). Отдельно от agent-reap.mjs: то же решение берёт снятие процесса с потомками
// (platform/process-tree.mjs), а его грузят и маленькие постоянные процессы — сторож движка модели,
// мосты.

import { fileURLToPath } from "node:url";

import { readJsonRequired } from "./fsutil.mjs";
import { launchedBy } from "./platform/command-line.mjs";
import { bornUnder } from "./platform/processes.mjs";

const OWNER = readJsonRequired(fileURLToPath(new URL("./agent-owner.json", import.meta.url)));
/**
 * Подходит ли запущенное под образец списка. Сверяются программа, её скрипт и первое слово за ним
 * (launchedBy), а не вся строка: роль агента, папка проекта и файл в команде называют те же пути.
 */
const matcher = (samples) => {
  const tests = samples.map((sample) => Object.entries(sample).map(([part, source]) => [part, new RegExp(`(?:^|/)(?:${source})$`, "i")]));
  return (command) => {
    const launched = launchedBy(command);
    return tests.some((parts) => parts.every(([part, re]) => re.test(launched[part])));
  };
};

/** Служба самой панели (её не трогают): супервизор, сервер, демоны, окно Liver, установщик. */
export const isPanelProcess = matcher(OWNER.panelProcesses);
/** Лаунчер агента, держатель его консоли или окно Windows Terminal: под ним — другой агент. */
export const isAgentLauncher = matcher(OWNER.agentLaunchers);

/** Лаунчер, запущенный как угодно (powershell -Command, из своей консоли), выдаёт задание, которое он держит. */
const isPowerShell = (command) => /(?:^|\/)(powershell|pwsh)(\.exe)?$/i.test(launchedBy(command).program);

/**
 * Родитель строки по снимку; номер родителя достался процессу моложе ребёнка (bornUnder) — родителя нет.
 * Живёт здесь, а не в processes.mjs: тот держат загруженным процессы прежней версии (слушатель
 * таймеров, мосты), и новый модуль не нашёл бы в нём нового имени.
 */
export function parentIn(byPid, row) {
  const parent = byPid.get(row.ppid);
  return parent && parent !== row && bornUnder(row, parent) ? parent : null;
}

/** Предки процесса pid по снимку, ближайший первым. */
export function ancestorsOf(processes, pid) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const chain = new Set();
  const self = byPid.get(pid);
  for (let cur = self && parentIn(byPid, self); cur && cur !== self && !chain.has(cur.pid); cur = parentIn(byPid, cur)) chain.add(cur.pid);
  return [...chain];
}

/** Задания внутри задания (LiverAgentJob.NestedJobs): строки «NESTED <владелец> <участники…>» → Map(владелец → участники). */
export function parseNestedJobs(text) {
  const jobs = new Map();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.startsWith("NESTED ")) continue;
    const [owner, ...members] = line.slice(7).trim().split(" ").map(Number);
    jobs.set(owner, members);
  }
  return jobs;
}

/**
 * Кого убрать. processes — [{pid, ppid, command, created?}], owned(p) — принадлежит ли агенту (метка,
 * участие в задании). keep — не трогать никогда (сам уборщик и его предки). roots — корни
 * агента (его лаунчер): цепочка родителей, дошедшая до корня, — агента, даже если выше стоит
 * служба панели. Процесс под службой панели (или сама служба) — в spared: агент поднял панель.
 * launchers — так же щадить лаунчер другого агента: его служба могла уже выйти. Нужен там, где
 * принадлежность — задание Windows: в него входит всё, что запустила служба; узнаётся он по командной
 * строке или, поданный иначе, по своему заданию. jobs — задания внутри
 * задания (parseNestedJobs): участники задания пощажённого лаунчера — его, и потерявшие родителя.
 */
export function selectReapTargets(processes, { owned, keep = [], roots = [], launchers = false, jobs = new Map() }) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const keepSet = new Set(keep.map(Number));
  const rootSet = new Set(roots.map(Number));
  const isForeign = (p) => isPanelProcess(p.command) || (launchers && (isAgentLauncher(p.command) || (jobs.has(p.pid) && isPowerShell(p.command))));
  const underForeign = (p) => {
    const seen = new Set();
    for (let cur = p; cur && !seen.has(cur.pid) && seen.size < 64; cur = parentIn(byPid, cur)) {
      seen.add(cur.pid);
      if (cur !== p && rootSet.has(cur.pid)) return false;
      if (isForeign(cur)) return true;
    }
    return false;
  };
  const mine = processes.filter((p) => !keepSet.has(p.pid) && !rootSet.has(p.pid) && owned(p));
  const foreign = new Set(mine.filter(underForeign).map((p) => p.pid));
  for (const pid of [...foreign]) for (const member of jobs.get(pid) ?? []) foreign.add(member);
  return { targets: mine.filter((p) => !foreign.has(p.pid)), spared: mine.filter((p) => foreign.has(p.pid)) };
}
