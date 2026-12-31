// Просьба агенту остановиться самому — файл в его каталоге: «<режим> <время ISO>». Одна на службу и
// тех, кто её читает: мост Codex (codex-bridge/bridge-shutdown.mjs), роутер чатов
// (claude-router/router.mjs), лаунчер общего режима Claude (launch-claude-shared.mjs). То же пишет
// супервизор Windows — Stop-AgentFromRow в panel/supervisor-launch.ps1.
//
//   drain     — довести начатое и выйти (сон);
//   interrupt — прервать ход, сохранить историю и выйти («Остановить»); понимает только мост Codex.
//
// Файл появляется целиком (writeFileAtomic): читают его по событию появления, и пустой был бы drain.

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { knownEngine, routerDirOf } from "./engines.mjs";
import { writeFileAtomic } from "./fsutil.mjs";

export const STOP_REQUEST_FILE = "stop.request";
/** Ответ лаунчера общего режима: агент оказался занят, сон отложен. */
export const STOP_DEFERRED_FILE = "stop.deferred";

/** Каталог просьбы. agent — { stateDir, kind — движок, shared — общий режим Claude }; просить некого (секретарь) — исключение. */
function requestDir({ stateDir, kind, shared = false }) {
  const engine = knownEngine(kind);
  if (!engine) throw new Error(`stop request: ${kind} does not read it`);
  if (engine.harness === "codex") return join(stateDir, engine.runtimeSubdir);
  return shared ? join(stateDir, "shared") : routerDirOf(stateDir, engine.id);
}

/** Попросить: mode — drain или interrupt, at — когда. Прежний ответ «отложено» — не на эту просьбу. */
export function requestStop(agent, mode, at = Date.now()) {
  if (mode !== "drain" && !(mode === "interrupt" && knownEngine(agent.kind)?.harness === "codex")) throw new Error(`stop request: ${agent.kind} does not know ${mode}`);
  const dir = requestDir(agent);
  rmSync(join(dir, STOP_DEFERRED_FILE), { force: true });
  writeFileAtomic(join(dir, STOP_REQUEST_FILE), `${mode} ${new Date(at).toISOString()}`);
}

/** Снять просьбу: агент не вышел в срок, и его снимают принудительно. */
export function withdrawStop(agent) {
  rmSync(join(requestDir(agent), STOP_REQUEST_FILE), { force: true });
}

/**
 * Отложил ли агент сон — ответ на просьбу; ответ снимается. Откладывает только лаунчер общего
 * режима: роутер чатов и мост Codex доводят начатое и выходят.
 */
export function takeStopDeferred(agent) {
  if (knownEngine(agent.kind)?.harness !== "claude" || !agent.shared) return false;
  const file = join(requestDir(agent), STOP_DEFERRED_FILE);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}
