// Принудительная остановка агента со всем, что он поднял, — одним именем на всех системах
// (docs/АРХИТЕКТУРА.md, «Снятие процессов агента»): killAgent. Мягкая просьба — до неё и отдельно
// (console-core/stop-request.mjs, SIGTERM службы Linux и macOS).
//
// - Linux и macOS — своя группа процессов: её дал агенту запуск (platform/agent-launch.mjs).
// - Windows — задание лаунчера (agent-job-win.cs): снимаются его участники, кроме служб панели,
//   поднятых агентом, других агентов и всего под ними — правило одно, reap-targets.mjs. Сам лаунчер
//   не снимается: увидев выход агента, он убирает оставшееся, отпускает замок и выходит, а вкладка
//   закрывается штатно. Задания нет или обёртка не ответила — дерево по снимку со временем запуска
//   (treeTargets в process-tree.mjs), никогда taskkill /T: номер родителя у сироты чужой.
// То же у супервизора PowerShell — Stop-AgentTree в panel/agent-quit.ps1.
//
// Агента находит agent-search.mjs: process и launcher — строки снимка. Номер мог достаться другому
// процессу, поэтому на Windows сверяется и время запуска.

import { TextError } from "../i18n.mjs";
import { createWindowsHelper } from "./process-memory.mjs";
import { jobAnswer, jobRunOptions, stopRounds, STOP_TIMEOUT_MS, treeTargets } from "./process-tree.mjs";
import { runFile, treeJobTool } from "./tree-job-tool.mjs";

/** Снимок процессов без постоянного помощника; у службы свой — она передаёт его. */
async function takeSnapshot() {
  const helper = createWindowsHelper();
  try { return (await helper.take()).rows; } finally { helper.close(); }
}

const sameProcess = (rows, target) => rows.find((row) => row.pid === target.pid && row.created === target.created) ?? null;

/** Снять по заданию лаунчера. false — задания нет или оно не этого агента: решает снимок. */
async function killByJob(target, launcher, { tool, run, now }) {
  const path = await tool.prepare();
  if (!path) return false; // почему — подготовка уже сказала в журнал
  const deadline = now() + STOP_TIMEOUT_MS;
  const rounds = stopRounds(launcher.pid, { launcher: true, owns: (members, rows) => members.has(target.pid) && Boolean(sameProcess(rows, target) && sameProcess(rows, launcher)) });
  let step = rounds.next();
  while (!step.done) step = rounds.next(jobAnswer(await run(path, step.value, jobRunOptions(deadline - now()))));
  return true;
}

async function killWindowsAgent({ process: target, launcher = null }, { env = process.env, tool = treeJobTool(env), run = runFile, snapshot = takeSnapshot, kill = (pid) => process.kill(pid), now = Date.now } = {}) {
  if (launcher) {
    try { if (await killByJob(target, launcher, { tool, run, now })) return; }
    catch (error) { tool.report("agent", `agent ${target.pid} is not stopped by its job, using a snapshot: ${error.message}`); }
  }
  let rows;
  // Без снимка не узнать ни детей, ни того, тот ли это процесс: не трогаем никого.
  try { rows = await snapshot(); } catch (error) { throw new TextError("ps.quit.tree_unconfirmed", { pid: target.pid, reason: error.message }); }
  if (!sameProcess(rows, target)) return; // уже вышел
  for (const pid of [...treeTargets(rows, target.pid).map((row) => row.pid), target.pid]) { try { kill(pid); } catch { /* уже вышел; живого увидит вызывающий */ } }
}

/** Группой — вместе с детьми; запущенный вручную может не быть главой группы — тогда сам. */
function killGroup({ process: { pid } }, signal) {
  try { signal(-pid, "SIGKILL"); } catch { signal(pid, "SIGKILL"); }
}

/**
 * Снять агента: { process: { pid, created }, launcher: { pid, created } | null } — как отвечает
 * agent-search.mjs; на Linux и macOS нужен только process.pid. Вышел ли он, проверяет вызывающий.
 * Исключение — снять не вышло или на Windows не узнать, что снимать.
 */
export async function killAgent(target, { platform = process.platform, signal = (pid, name) => process.kill(pid, name), ...windows } = {}) {
  if (platform === "win32") await killWindowsAgent(target, windows); else killGroup(target, signal);
}
