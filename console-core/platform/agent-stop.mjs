// Принудительная остановка агента со всем, что он поднял, — одним именем на всех системах
// (docs/АРХИТЕКТУРА.md, «Снятие процессов агента»): killAgent. Мягкая просьба — до неё и отдельно
// (console-core/stop-request.mjs, SIGTERM службы Linux и macOS).
//
// - Linux и macOS — своя группа процессов: её дал агенту запуск (platform/agent-launch.mjs).
// - Windows — задание лаунчера (agent-job-win.cs): процесс агента и его живое дерево — сразу,
//   остальные участники (их родитель вышел) — просьба, отсрочка, потом принудительно; службы панели,
//   поднятые агентом, другие агенты и всё под ними живут. Правило одно — stopGroups в agent-reap.mjs.
//   Сам лаунчер не снимается: увидев выход агента, он отпускает замок и выходит, а вкладка закрывается
//   штатно. Задания нет или обёртка не ответила — те же правила для дерева по снимку со временем
//   запуска, никогда taskkill /T: номер родителя у сироты чужой.
// То же у супервизора PowerShell — Stop-AgentTrees в panel/agent-quit.ps1.
//
// Агента находит agent-search.mjs: process и launcher — строки снимка. Номер мог достаться другому
// процессу, поэтому на Windows сверяется и время запуска.

import { stopGroups } from "../agent-reap.mjs";
import { TextError } from "../i18n.mjs";
import { createWindowsHelper } from "./process-memory.mjs";
import { jobAnswer, jobMembers, jobRunOptions, STOP_TIMEOUT_MS } from "./process-tree.mjs";
import { descendants, indexSnapshot } from "./processes.mjs";
import { runFile, treeJobTool } from "./tree-job-tool.mjs";

/** Снимок процессов без постоянного помощника; у службы свой — она передаёт его. */
async function takeSnapshot() {
  const helper = createWindowsHelper();
  try { return (await helper.take()).rows; } finally { helper.close(); }
}

const sameProcess = (rows, target) => rows.find((row) => row.pid === target.pid && row.created === target.created) ?? null;

/**
 * Участники задания лаунчера: { group, rows } — вход stopGroups. null — обёртки нет: почему, её
 * подготовка уже сказала в журнал. Задания нет, оно не этого агента или обёртка не ответила — исключение.
 */
async function jobGroup(target, launcher, { tool, run }) {
  const path = await tool.prepare();
  if (!path) return null;
  const text = jobAnswer(await run(path, ["members", String(launcher.pid)], jobRunOptions(STOP_TIMEOUT_MS)));
  if (text === null) throw new Error("the job is not found");
  const { members, rows } = jobMembers(text);
  // Участие в задании само доказывает, чей процесс: сверяется только, что номера не достались другим.
  if (!members.includes(target.pid) || !sameProcess(rows, target) || !sameProcess(rows, launcher)) throw new Error("the job belongs to another process");
  return { group: { launcher: launcher.pid, members, jobs: text }, rows };
}

/** Дерево агента по снимку — та же группа без задания; агент уже вышел — null. */
async function treeGroup(target, snapshot) {
  let rows;
  // Без снимка не узнать ни детей, ни того, тот ли это процесс: не трогаем никого.
  try { rows = await snapshot(); } catch (error) { throw new TextError("ps.quit.tree_unconfirmed", { pid: target.pid, reason: error.message }); }
  if (!sameProcess(rows, target)) return null;
  return { group: { launcher: target.pid, members: [target.pid, ...[...descendants(indexSnapshot(rows), target.pid)].map((row) => row.pid)] }, rows };
}

async function killWindowsAgent({ process: target, launcher = null, marker = "" }, { env = process.env, tool = treeJobTool(env), run = runFile, snapshot = takeSnapshot, self = process.pid, ...stop } = {}) {
  let found = null;
  if (launcher) {
    try { found = await jobGroup(target, launcher, { tool, run }); }
    catch (error) { tool.report("agent", `agent ${target.pid} is not stopped by its job, using a snapshot: ${error.message}`); }
  }
  found ??= await treeGroup(target, snapshot);
  if (found) await stopGroups([{ ...found.group, root: target.pid, marker }], found.rows, { env, keep: [self], ...stop });
}

/** Группой — вместе с детьми; запущенный вручную может не быть главой группы — тогда сам. */
function killGroup({ process: { pid } }, signal) {
  try { signal(-pid, "SIGKILL"); } catch { signal(pid, "SIGKILL"); }
}

/**
 * Снять агента: { process: { pid, created }, launcher: { pid, created } | null, marker } — как отвечает
 * agent-search.mjs; на Linux и macOS нужен только process.pid. marker — метка агента (agentMarker): с ней
 * убранные сироты Windows попадают в запись для сообщения после паузы; на Linux и macOS её ведёт
 * reapMarked. Вышел ли агент, проверяет вызывающий.
 * Исключение — снять не вышло или на Windows не узнать, что снимать.
 */
export async function killAgent(target, { platform = process.platform, signal = (pid, name) => process.kill(pid, name), ...windows } = {}) {
  if (platform === "win32") await killWindowsAgent(target, windows); else killGroup(target, signal);
}
