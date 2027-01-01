// Записанное — на самом диске, а не в памяти системы (fsync). Нужно там, где порядок записей важен и
// после пропажи питания: обновление (update-journal.mjs) сначала кладёт на диск новые файлы и только
// потом снимает запись «идёт обновление» — иначе после перезагрузки записи уже нет, а файлы пустые.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";

import { retryTransient } from "./fsutil.mjs";
import { hasPosixModes } from "./platform/files.mjs";

const AT_ONCE = 16;

async function flushFile(path) {
  let file;
  // «r+»: Windows сбрасывает на диск только файл, открытый на запись.
  try { file = await open(path, "r+"); } catch { return; /* удалён или только для чтения — сбрасывать нечего */ }
  try { await file.sync(); } finally { await file.close(); }
}

/** Сбросить на диск файлы; чего нет — пропускается. Сбой самого диска — исключение. */
export async function flushFiles(paths) {
  const queue = [...paths];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { while (queue.length) await flushFile(queue.pop()); }));
}

/** Все обычные файлы папки (ссылки не раскрываются). */
function filesIn(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

export const flushTree = (dir) => flushFiles(filesIn(dir));

/** Имена в папке (создание, переименование, удаление). На Windows их порядок хранит журнал NTFS. */
export function flushDir(dir) {
  if (!hasPosixModes()) return;
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Сбросить на диск пути папки root: содержимое файлов и имена в их папках (добавлен, удалён). */
export async function flushPaths(root, paths) {
  const all = [...paths].map((path) => join(root, path));
  await flushFiles(all);
  for (const dir of new Set(all.map((path) => dirname(path)))) if (existsSync(dir)) flushDir(dir);
}

/** Записать файл целиком или никак — и чтобы это пережило пропажу питания. */
export function writeFileDurable(path, text, { mode = 0o600 } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const fd = openSync(tmp, "wx", mode);
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    retryTransient(() => renameSync(tmp, path), { attempts: 10, stepMs: 30 });
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  flushDir(dirname(path));
}
