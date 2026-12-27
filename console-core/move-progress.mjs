// Ход переезда каталогов агентов (install/move-to-projects.mjs) — файл
// <каталог консоли>/projects-move.progress.json. Его пишет процесс переезда на каждом шаге,
// читает страница «Место на диске» (через сервер панели, /api/layout): «жду, пока закончат»,
// «останавливаю агентов: 5 из 7 — ждём …», «перекладываю папки…», «поднимаю службу…».
//
// Это только ход для страницы. «Не поднимать службу и сервер, пока идёт переезд» — одна
// метка на все переезды: console-core/panel-stop-mark.mjs (reason "move", moveHold).

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { loadConfig } from "./config.mjs";
import { writeFileAtomic } from "./fsutil.mjs";
import { configPath, consoleHome } from "./paths.mjs";

/** Все шаги: страница показывает их подписями disk.layout.step.<шаг>. */
export const MOVE_STEPS = Object.freeze(["waiting", "stopping", "moving", "starting", "restoring", "done", "failed"]);
export const FINAL_STEPS = Object.freeze(["done", "failed"]);

export const moveProgressPath = (env = process.env) => join(consoleHome(env), "projects-move.progress.json");

/** Записать шаг: { step, ...подробности } — с номером процесса и временем. */
export function writeMoveProgress(env, { step, ...details }, { pid = process.pid, now = Date.now() } = {}) {
  if (!MOVE_STEPS.includes(step)) throw new Error(`неизвестный шаг переезда: ${step}`);
  const record = { pid, step, at: new Date(now).toISOString(), ...details };
  writeFileAtomic(moveProgressPath(env), `${JSON.stringify(record)}\n`);
  return record;
}

export function readMoveProgress(env = process.env) {
  try { return JSON.parse(readFileSync(moveProgressPath(env), "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
}

export function clearMoveProgress(env = process.env) { rmSync(moveProgressPath(env), { force: true }); }

const processAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
};

/** Идёт ли переезд вообще (любой шаг до итога, процесс жив). */
export function moveActive(env = process.env, { isAlive = processAlive } = {}) {
  const progress = readMoveProgress(env);
  return Boolean(progress && !FINAL_STEPS.includes(progress.step) && isAlive(Number(progress.pid)));
}

/**
 * Кто занят прямо сейчас — посреди хода: сам агент «работает» или «ждёт разрешения», или
 * так одна из сессий его чатов. Таких остановка прервёт на полуслове. [{ key, name }]
 */
const BUSY = new Set(["working", "permission-wait"]);
export function busyAgents(status, config = null) {
  if (!status?.running) return [];
  const title = agentTitle(config);
  return (status.agents ?? []).filter((a) => BUSY.has(a.state) || (a.chats ?? []).some((c) => BUSY.has(c.state))).map(({ key, name }) => ({ key, name: title(name) }));
}

/** Реестр для имён; не читается — имена остаются id. */
export function registryOrNull(env = process.env) {
  try { return loadConfig(configPath(env)); } catch { return null; }
}

/** Имя агента для владельца: назначение из реестра («Разработчик»), иначе id. */
export function agentTitle(config) {
  const purposes = new Map((config?.agents ?? []).filter((a) => a.purpose).map((a) => [a.id, String(a.purpose)]));
  return (name) => purposes.get(name) ?? name;
}
