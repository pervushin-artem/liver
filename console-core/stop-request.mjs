// Просьба агенту остановиться самому — файл в его каталоге: «<режим> <время ISO>». Одна на службу и
// тех, кто её читает: мост Codex (codex-bridge/bridge-shutdown.mjs), роутер чатов
// (claude-router/router.mjs), лаунчер общего режима Claude (launch-claude-shared.mjs). То же пишет
// супервизор Windows — Stop-AgentFromRow в panel/supervisor-launch.ps1.
//
//   drain     — довести начатое и выйти (сон);
//   interrupt — прервать ход, сохранить историю и выйти («Остановить»); понимает только мост Codex.
//
// Файл появляется целиком (writeFileAtomic): читают его по событию появления, и пустой был бы drain.
//
// Правило у всех читающих одно (stopRequestReader): просьба, данная этому процессу, исполняется, в какой бы
// миг запуска ни пришла; оставшаяся от прежнего убирается.

import { existsSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { knownEngine, routerDirOf } from "./engines.mjs";
import { retryTransient, writeFileAtomic } from "./fsutil.mjs";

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

/** Режим по тексту просьбы. Непонятная — drain: принятый ответ не теряется, а агент всё равно выйдет. */
export function stopModeFromRequest(text) {
  return /^\s*interrupt\b/i.test(String(text ?? "")) ? "interrupt" : "drain";
}

/** Часы того, кто просит, и запуск, как его видит система, расходятся со здешними на доли секунды. */
const SLACK_MS = 1000;
/** Один раз, при загрузке: на Linux process.uptime() не считает сон машины, и позже ответ был бы другим. */
const STARTED = Date.now() - process.uptime() * 1000;

/**
 * Читатель просьб из file; заводят его при запуске, когда агент уже за этим процессом. Ответ —
 * функция: режим или null, если просьбы нет или файл пока занят (он остаётся лежать).
 *
 * По времени судят только то, что лежало при первом взгляде, — он здесь же: данное до запуска (since)
 * или «в будущем» (часы перевели назад) — прежнему процессу и убирается. Появившееся позже — этому,
 * что бы ни показывали часы. Время — из просьбы; без него — время файла.
 */
export function stopRequestReader(file, { since = STARTED, now = Date.now } = {}) {
  let seen = false;
  function look() {
    if (!existsSync(file)) { seen = true; return null; }
    // Сначала переименование: новая просьба, положенная в этот миг, не удаляется вместе со старой.
    const taken = `${file}.taken`;
    try { retryTransient(() => renameSync(file, taken), { attempts: 4, stepMs: 25 }); } catch { return null; }
    let text = "";
    let at = NaN; // не прочлась — исполняется
    try {
      text = retryTransient(() => readFileSync(taken, "utf8"), { attempts: 4, stepMs: 25 });
      at = Date.parse(text.trim().split(/\s+/)[1]) || statSync(taken).mtimeMs;
    } catch { /* режим — drain */ }
    try { rmSync(taken, { force: true }); } catch { /* занят — его заменит следующая просьба */ }
    const foreign = !seen && (at < since - SLACK_MS || at > now() + SLACK_MS);
    seen = true;
    return foreign ? null : stopModeFromRequest(text);
  }
  let waiting = look();
  return () => {
    const mode = waiting ?? look();
    waiting = null;
    return mode;
  };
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
