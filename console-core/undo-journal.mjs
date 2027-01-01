// Журнал отката одной операции с файлами: каждый сделанный шаг записывает, как его вернуть, а
// сбой возвращает всё в обратном порядке. Один на операции, которые переносят папки и пишут
// реестр последним (правка проекта, смена движка, перенос агента и старых агентов Codex,
// переезды install/): сорвалась запись — папки снова там, где их ждёт реестр.
//
// Журнал в памяти: он на ошибку, а не на убитый процесс. Операции, которым важен и обрыв,
// держат рядом свой файл незавершённого переезда (install/move-to-liver.mjs, move-to-projects.mjs).

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync } from "node:fs";
import { dirname } from "node:path";

import { retryTransient, writeFileAtomic } from "./fsutil.mjs";
import { TextError } from "./i18n.mjs";

// Возврат — последний шанс вернуть как было: занятое на миг (антивирус) ждём дольше, чем вперёд.
const insist = (fn) => retryTransient(fn, { attempts: 10, stepMs: 30 });

export function undoJournal() {
  const steps = [];

  /** Шаг сделан (или начат, если возврат безвреден): what — путь для человека, undo — как вернуть. */
  function add(what, undo) { steps.push({ what, undo }); }

  /** Папка вместе с недостающими родителями; возврат убирает созданные, если они пусты. */
  function mkdir(dir) {
    const missing = [];
    for (let at = dir; !existsSync(at) && dirname(at) !== at; at = dirname(at)) missing.push(at);
    mkdirSync(dir, { recursive: true });
    if (missing.length) add(dir, () => { for (const at of missing) { try { rmdirSync(at); } catch { return; /* не пуста или уже нет — чужого не трогаем */ } } });
  }

  function rename(from, to) {
    mkdir(dirname(to));
    renameSync(from, to);
    add(to, () => insist(() => { mkdirSync(dirname(from), { recursive: true }); renameSync(to, from); }));
  }

  /** Запомнить файл (или что его нет) перед правкой: возврат пишет прежнее содержимое. */
  function keep(path) {
    const before = existsSync(path) ? readFileSync(path) : null;
    add(path, () => (before === null ? insist(() => rmSync(path, { force: true })) : writeFileAtomic(path, before)));
  }

  /** Вернуть всё, что сделано. Сбой одного шага не отменяет остальные; → [{ what, error }] — что не вернулось. */
  function rollback() {
    const failed = [];
    for (const { what, undo } of steps.splice(0).reverse()) {
      try { undo(); } catch (error) { failed.push({ what, error }); }
    }
    return failed;
  }

  /** Вернуть всё и бросить error; вернулось не всё — ошибка называет, что осталось на новом месте. */
  function fail(error) {
    const failed = rollback();
    if (!failed.length) throw error;
    throw Object.assign(new TextError("registry.undo.partial", {
      error: error?.key ? { key: error.key, params: error.params ?? {} } : String(error?.message ?? error),
      paths: failed.map(({ what }) => what).join(", "),
    }), { cause: error });
  }

  return { add, mkdir, rename, keep, rollback, fail };
}
