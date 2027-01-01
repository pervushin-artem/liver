// Библиотеки частей программы при обновлении: новые ставятся рядом (.liver-update/libs-<номер>), пока
// прежние работают, и подменяют их двумя переименованиями. Сети и места не хватило — прежняя версия
// не тронута вовсе; возврат — те же переименования назад, сеть ему не нужна.
//
// Между двумя переименованиями папки node_modules нет ни одной: этот миг закрывают сторож и запуск при
// входе в систему (update-journal.mjs). На Windows папку, в которой программа держит открытый файл,
// не переименовать: переименование не делается целиком, и прежние библиотеки остаются на месте.

import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { flushDir, flushTree } from "./disk-flush.mjs";
import { isTransientFsError, retryTransient } from "./fsutil.mjs";
import { libsDir } from "./update-journal.mjs";

const libPaths = (root, id, dir) => {
  const base = join(libsDir(root, id), dir);
  return { base, fresh: join(base, "new"), old: join(base, "old"), place: join(root, dir, "node_modules") };
};

// Антивирус держит только что записанные файлы секундами.
const rename = (from, to) => retryTransient(() => renameSync(from, to), { attempts: 25, stepMs: 40, budgetMs: 10_000 });

/** Номер содержимого package-lock.json части в правке ref или null — его там нет. */
export const lockIn = (git, ref, dir) => git(["rev-parse", "--verify", "--quiet", `${ref}:${dir}/package-lock.json`]).then((id) => id || null, () => null);

/**
 * Поставить библиотеки части dir правки ref в папку обновления. Сама часть берётся из git целиком, а не
 * двумя файлами: её package.json может ссылаться на соседние. install(dir, cwd) — npm ci и своё.
 */
export async function stageLibs({ root, git, id, ref, dir, install }) {
  const { base, fresh } = libPaths(root, id, dir);
  const src = join(base, "src");
  mkdirSync(src, { recursive: true });
  // Свой индекс: индекс программы и её файлы не меняются.
  await git([`--work-tree=${src}`, "checkout", "--quiet", ref, "--", dir], { env: { GIT_INDEX_FILE: join(base, "index") } });
  await install(dir, join(src, dir));
  rename(join(src, dir, "node_modules"), fresh);
  rmSync(src, { recursive: true, force: true });
  await flushTree(fresh);
}

/** Подменить: прежние — в old, новые — на место. Занято — исключение с busy: true. */
export function swapLibs(root, id, dir) {
  const { fresh, old, place } = libPaths(root, id, dir);
  try {
    if (existsSync(place)) rename(place, old);
    rename(fresh, place);
    for (const dir of [fresh, place].map(dirname)) flushDir(dir);
  } catch (error) {
    throw Object.assign(new Error(`${dir}: ${error.message}`, { cause: error }), { dir, busy: isTransientFsError(error) });
  }
}

/**
 * Вернуть прежние библиотеки — с любого места подмены, повтор безопасен: old есть, только пока они не
 * на своём месте. keepNew — человек сам перешёл на код, которому нужны новые: доводится подмена.
 */
export function restoreLibs(root, id, dir, { keepNew = false } = {}) {
  const { fresh, old, place } = libPaths(root, id, dir);
  if (keepNew) {
    if (existsSync(fresh)) swapLibs(root, id, dir);
    return;
  }
  if (!existsSync(old)) return;
  mkdirSync(dirname(place), { recursive: true });
  if (existsSync(place)) rename(place, fresh);
  rename(old, place);
}
