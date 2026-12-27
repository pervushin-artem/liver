// Запущен ли модуль как программа (node <файл>), а не импортирован. Сравнение — по настоящему
// пути: на macOS временная и домашние папки бывают ссылками (/var → /private/var), панель могут
// поставить в папку-ссылку, а на Windows регистр букв в пути не важен. Прямое сравнение
// import.meta.url с argv[1] в таких случаях молча давало «не программа» — и команда не делала ничего.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const real = (path) => {
  try { return realpathSync.native(path); } catch { return resolve(path); }
};
const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

/** true — этот модуль запущен напрямую (`node <путь к нему>`). */
export function isMain(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  let self;
  try { self = fileURLToPath(metaUrl); } catch { return false; }
  return same(real(resolve(argv1)), real(self));
}
