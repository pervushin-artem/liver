// Место на диске и переезд каталогов агентов по проектам в веб-панели
// (console-core/disk-usage.mjs, install/move-to-projects.mjs).

import { liverDataRoot, projectsRoot, readFleetStatus } from "../console-core/index.mjs";
import { registryOrNull } from "../console-core/config.mjs";
import { diskUsage } from "../console-core/disk-usage.mjs";
import { nodeChildEnv } from "../console-core/platform/programs.mjs";
import { launchMove, planProjects, readMoveResult } from "../install/move-to-projects.mjs";
import { busyAgents, moveActive, readMoveProgress } from "../console-core/move-progress.mjs";
import { HttpError } from "./server-errors.mjs";

/** Запуск переезда по умолчанию (createPanel, startProjectsMove): отдельным процессом. */
export const defaultProjectsMove = (env) => ({ waitMinutes = 0 } = {}) => launchMove("run", { env: nodeChildEnv(env), waitMinutes });

/** startProjectsMove — подмена createPanel. */
export function createDisk({ env, clock, tr }, { startProjectsMove }) {
  // Место на диске считается долго (записи разговоров бывают в гигабайты): результат живёт
  // 5 минут, одновременные запросы ждут один подсчёт.
  let disk = null;
  function diskView(refresh) {
    if (refresh || !disk || clock() - disk.at > 5 * 60_000) {
      const pending = diskUsage({ env }).catch((error) => { if (disk?.pending === pending) disk = null; throw error; });
      disk = { at: clock(), pending };
    }
    return disk.pending;
  }

  // Каталоги агентов по проектам (install/move-to-projects.mjs): данные в папке Liver, а
  // раскладка прежняя — страница предлагает разложить. busy — кто посреди хода прямо сейчас:
  // страница предлагает подождать их или остановить сразу. progress — шаг идущего переезда
  // (console-core/move-progress.mjs), failure — почему не удался прошлый: код и подробности,
  // текст — на странице, на языке панели.
  let movingSince = 0;
  function layoutView() {
    if (!liverDataRoot(env) || projectsRoot(env)) return { available: false };
    const { moves, problems } = planProjects({ env });
    const last = readMoveResult(env);
    const active = moveActive(env);
    // Между кнопкой и первой записью хода — секунды запуска процесса: «идёт» и тогда.
    const moving = active || (movingSince > 0 && !(Date.parse(last?.at) >= movingSince) && Date.now() - movingSince < 60_000);
    const failure = last?.ok === false ? { code: String(last.code ?? "other"), params: last.params ?? {}, error: String(last.error ?? "") } : null;
    return {
      available: true, agents: moves.length, problems, moving, error: failure?.error ?? "", failure,
      busy: moving ? [] : busyAgents(readFleetStatus(env), registryOrNull(env)), progress: active ? readMoveProgress(env) : null,
    };
  }

  const routes = [
    ["GET", /^\/api\/layout$/, () => layoutView()],
    // { wait: минуты } — сначала дождаться занятых (не дольше); { interrupt: true } — прервать
    // их сразу («Остановить сейчас»). Ни того, ни другого — только если никто не занят прямо
    // сейчас: занятые проверяются заново, а не по странице, открытой минуты назад; заняты —
    // 409 со списком, страница снова предлагает выбор.
    ["POST", /^\/api\/layout$/, (body) => {
      const view = layoutView();
      if (!view.available || view.moving) throw new HttpError(409, tr("server.layout.not_now"));
      if (view.problems.length) throw new HttpError(409, tr("server.layout.blocked", { problems: view.problems.join("; ") }));
      const wait = Number(body?.wait ?? 0);
      if (!Number.isFinite(wait) || wait < 0 || wait > 60) throw new HttpError(400, tr("server.layout.bad_wait"));
      if (wait === 0 && body?.interrupt !== true && view.busy.length) {
        throw new HttpError(409, tr("server.layout.busy", { names: view.busy.map((a) => a.name).join(", ") }), { busy: view.busy });
      }
      movingSince = Date.now();
      startProjectsMove({ waitMinutes: Math.round(wait) });
      return { started: true };
    }],
    ["GET", /^\/api\/disk$/, () => diskView(false)],
    ["POST", /^\/api\/disk\/refresh$/, () => diskView(true)],
  ];

  return { routes };
}
