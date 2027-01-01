// Поднять демона моделей и заменить его, когда сменился его код. Зовут оба супервизора
// (panel/launch-all.ps1 через cli.mjs ensure и служба Linux/macOS) — не мост: мост снимает дерево своих
// процессов, а сервер моделей общий. Устройство — docs/АРХИТЕКТУРА.md, «Сервер моделей».
//
// Демон переживает и супервизор, и панель, поэтому сам до новой версии не дошёл бы. Замена загружает
// модель заново, и потому: код сверяется только его собственный (code-stamp.mjs), а не всей панели; меняют,
// только когда ни у одного агента с моделью этого сервера нет хода. Уйти прежнего просит новый демон, а не
// супервизор (daemon.mjs, REPLACE_ARG): обход супервизора не ждёт, пока освободится память модели.

import { spawn } from "node:child_process";

import { isPaused, readPause } from "../agent-pause.mjs";
import { readFleetStatus } from "../agent-status.mjs";
import { sameCode } from "../code-stamp.mjs";
import { ENGINE_TABLE } from "../engines.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке
import { nodeChildEnv } from "../platform/programs.mjs";
import { DAEMON_SCRIPT, REPLACE_ARG, modelServerWanted, readModelServer } from "./index.mjs";

/** Ход идёт, ждёт своей очереди или разрешения человека. */
const IN_TURN = new Set(["working", "queued", "permission-wait"]);

/** Нет ли ходов у агентов на моделях этого сервера — по снимку супервизора; снимка нет — неизвестно, значит «есть». */
function noTurns(fleet) {
  return fleet.running && !fleet.agents.some((agent) => ENGINE_TABLE[agent.kind]?.modelServer && [agent, ...agent.chats ?? []].some(({ state }) => IN_TURN.has(state)));
}

/** Сменился ли код демона. Файл на миг не читается — не сменился: сверит следующий обход. */
function outdated({ code }) {
  try { return !sameCode(code); } catch { return false; }
}

/** → disabled | paused | running | started | replacing (поднят новый, он и попросит прежнего уйти). */
export function ensureModelServer(env = process.env, { spawnImpl = spawn, fleet = () => readFleetStatus(env) } = {}) {
  if (!modelServerWanted(env)) return "disabled";
  // Пауза агентов (agent-pause.mjs): видеокарта — владельцу; поднимется после снятия.
  if (isPaused(readPause(env))) return "paused";
  const current = readModelServer(env);
  if (current.alive && !(outdated(current) && noTurns(fleet()))) return "running";
  const args = current.alive ? [DAEMON_SCRIPT, REPLACE_ARG, String(current.pid)] : [DAEMON_SCRIPT];
  const child = spawnImpl(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true, env: nodeChildEnv(env) });
  child.once?.("error", (error) => console.error(`сервер моделей не запущен: ${error.message}`));
  child.unref?.();
  return current.alive ? "replacing" : "started";
}
