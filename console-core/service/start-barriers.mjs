// Поднимется ли лежащий агент: одобрен ли его доступ и есть ли чем его изолировать. Служба Linux и macOS и
// решатель Windows спрашивают об этом на каждом проходе о каждом лежащем, а ответ стоит разбора всех одобрений
// и обхода чужих каталогов — почти вся цена прохода при десятках спящих. Поэтому «можно» помнится, пока файлы,
// от которых оно зависит, те же. «Нельзя» не помнится: причиной мог быть файл, занятый в тот миг.
//
// Это — для строк и решений службы. Сам запуск сверяет доступ и изоляцию заново (лаунчер).

import { statSync } from "node:fs";
import { join } from "node:path";

import { sourcePath } from "../guard-kinds.mjs";
import { file as guardFile } from "../guard-store.mjs";
import { codexHome, configPath } from "../paths.mjs";
import { accessBlocked, harnessOf, isolationBlocked } from "./fleet.mjs";

/** Изоляция смотрит и на каталоги агентов вне реестра: их отметок здесь нет, поэтому ответ живёт не дольше. */
const MAX_AGE_MS = 60_000;
/** Файл записан только что — вторая запись могла лечь в тот же отсчёт времени файловой системы: отметке не верят. */
const FRESH_MS = 2000;

/** {access(agent), isolation(agent)} → закрыт ли запуск. clock — настоящее время: с ним сравнивают время файлов. */
export function createStartBarriers({ env = process.env, clock = Date.now, accessCheck = accessBlocked, isolationCheck = isolationBlocked, stat = statSync } = {}) {
  const open = new Map(); // «вид ключ» → { stamp, at } последнего «можно»
  const guard = ["approved", "totp", "key"].map((name) => guardFile(env, name));

  /** Отметка файлов и время позднейшего; null — не снялась (к файлу не пускают): помнить не по чему. */
  function look(files) {
    let newest = 0;
    try {
      const stamp = files().map((path) => {
        const seen = stat(path, { throwIfNoEntry: false });
        newest = Math.max(newest, seen?.mtimeMs ?? 0);
        return seen ? `${seen.mtimeMs}:${seen.size}:${seen.ino}` : "-";
      }).join("|");
      return { stamp, newest };
    } catch { return null; } // что с файлом, скажет сама сверка
  }

  function ask(id, files, blocked) {
    const seen = look(files);
    if (!seen) { open.delete(id); return blocked(); }
    const { stamp, newest } = seen;
    const at = clock();
    const known = open.get(id);
    if (known?.stamp === stamp && at >= known.at && at - known.at < MAX_AGE_MS) return false;
    open.delete(id);
    if (blocked()) return true;
    if (at - newest > FRESH_MS) open.set(id, { stamp, at });
    return false;
  }

  return {
    access: (agent) => ask(`access ${agent.key}`, () => [...guard, ...agent.checks.map(({ kind, id, dir = "" }) => sourcePath(kind, id, env, dir))], () => accessCheck(agent, { env })),
    isolation: (agent) => harnessOf(agent) === "codex"
      && ask(`isolation ${agent.key}`, () => [...guard, configPath(env), join(codexHome(env), "config.toml")], () => isolationCheck(agent, { env })),
  };
}
