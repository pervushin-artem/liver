// Библиотеки частей программы при обновлении: новые ставятся рядом (.liver-update/libs-<номер>), пока
// прежние работают, и подменяют их двумя переименованиями. Сети и места не хватило — прежняя версия
// не тронута вовсе; возврат — те же переименования назад, сеть ему не нужна.
//
// Между двумя переименованиями папки node_modules нет ни одной: этот миг закрывают сторож и запуск при
// входе в систему (update-journal.mjs). На Windows папку, в которой программа держит открытый файл,
// не переименовать: переименование не делается целиком, и прежние библиотеки остаются на месте.

import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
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

/** Папки dirs правки ref — в отдельную папку src. Индекс свой: индекс программы и её файлы не меняются. */
export async function exportTree(git, ref, src, dirs) {
  mkdirSync(src, { recursive: true });
  await git([`--work-tree=${src}`, "checkout", "--quiet", ref, "--", ...dirs], { env: { GIT_INDEX_FILE: `${src}.index` } });
}

/** Метка «эти библиотеки знает обновление id» — в прежних и в новых: npm ci человека сотрёт её вместе с ними. */
const MARK = ".liver-update";
function isOurs(place, id) {
  try { return readFileSync(join(place, MARK), "utf8") === id; } catch { return false; /* метки нет — поставил человек */ }
}

/**
 * Часть из соседней папки (file: в package.json) npm кладёт ссылкой — в папку обновления, которую потом
 * уберут. Вместо ссылок — сами файлы.
 */
function inlineLinks(modules) {
  const scopes = readdirSync(modules).filter((name) => name.startsWith("@"));
  for (const dir of [modules, ...scopes.map((name) => join(modules, name))]) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      const real = realpathSync(path);
      unlinkSync(path);
      cpSync(real, path, { recursive: true, verbatimSymlinks: true });
    }
  }
}

/**
 * Поставить библиотеки части dir правки ref в папку обновления. Сама часть берётся из git целиком, а не
 * двумя файлами: её package.json может ссылаться на соседние. install(dir, cwd) — npm ci и своё.
 */
export async function stageLibs({ root, git, id, ref, dir, install }) {
  const { base, fresh, place } = libPaths(root, id, dir);
  const src = join(base, "src");
  await exportTree(git, ref, src, [dir]);
  await install(dir, join(src, dir));
  inlineLinks(join(src, dir, "node_modules"));
  writeFileSync(join(src, dir, "node_modules", MARK), id);
  rename(join(src, dir, "node_modules"), fresh);
  rmSync(src, { recursive: true, force: true });
  await flushTree(fresh);
  if (existsSync(place)) writeFileSync(join(place, MARK), id);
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

/** Папка, в которую убрать лишнее: прошлая попытка могла уже занять её. */
const freeName = (path) => (existsSync(path) ? `${path}-${randomBytes(4).toString("hex")}` : path);

/**
 * Вернуть библиотеки после обрыва с любого места подмены; повтор безопасен: old есть, только пока
 * прежние не на своём месте. want — чьи нужны коду, который останется: "old" — прежние; "new" — человек
 * сам перешёл на код с новыми. moved — код оставил человек: библиотеки, которые он поставил сам (npm ci),
 * не трогаются. Иначе занятое место — не помеха: стоят не те, что нужны прежней версии.
 */
export function restoreLibs(root, id, dir, { want = "old", moved = false } = {}) {
  const { fresh, old, place } = libPaths(root, id, dir);
  const taken = existsSync(place);
  if (moved && taken && !isOurs(place, id)) return;
  const [from, aside] = want === "new" ? [fresh, old] : [old, fresh];
  if (!existsSync(from)) return;
  mkdirSync(dirname(place), { recursive: true });
  if (taken) rename(place, freeName(aside));
  rename(from, place);
  for (const path of [fresh, place].map(dirname)) flushDir(path);
}
