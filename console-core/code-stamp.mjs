// Отпечаток кода по содержимому файлов: им долгие процессы панели узнают, что код на диске уже
// другой. Кто чем пользуется: отпечаток кода агентов — agent-code.mjs; код одного процесса — со
// всем, что он загружает, — codeOf (сервер моделей, model-server/ensure.mjs).

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { retryTransient } from "./fsutil.mjs";

export const CODE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Отпечаток файлов paths (от корня root, через «/»): путь и содержимое каждого, по порядку списка. */
export function stampOf(root, paths) {
  const hash = createHash("sha256");
  for (const path of paths) hash.update(`/${path}\n`).update(retryTransient(() => readFileSync(join(root, path)), { attempts: 5, stepMs: 20 })).update("\n");
  return hash.digest("hex");
}

/** Что файл загружает: модуль или данные по относительному пути и данные рядом с ним — по имени (join(here, "x.json")). */
const LOADED = /["'](\.{1,2}\/[^"'\n]+\.(?:mjs|cjs|json|jinja|cs|ps1)|[\w-]+\.(?:json|cs))["']/g;

/**
 * Код процесса на диске: { stamp, files }. files — entries и всё, что они загружают, по цепочке: процесс с
 * этим кодом устарел, только когда сменился один из них, а не любой файл панели. entries и files — от корня.
 */
export function codeOf(entries, { root = CODE_ROOT } = {}) {
  const files = new Set();
  const queue = entries.map((entry) => join(root, entry));
  for (let path = queue.pop(); path; path = queue.pop()) {
    const name = relative(root, path).replaceAll("\\", "/");
    if (files.has(name)) continue;
    files.add(name);
    if (!/\.[mc]js$/.test(name)) continue;
    for (const [, loaded] of readFileSync(path, "utf8").matchAll(LOADED)) {
      const next = join(dirname(path), loaded);
      if (existsSync(next)) queue.push(next);
    }
  }
  const sorted = [...files].sort();
  return { stamp: stampOf(root, sorted), files: sorted };
}

/**
 * Тот ли код на диске, что назвал процесс (codeOf на его старте). Список файлов берётся у самого процесса:
 * сверяющий прежней версии и новый демон не разойдутся в том, что считать его кодом, и не станут менять его раз за
 * разом. Процесс кода не назвал (прежняя версия) — не тот; файла больше нет — не тот; не читается (занят) — исключение.
 */
export function sameCode(code, { root = CODE_ROOT } = {}) {
  if (typeof code?.stamp !== "string" || !Array.isArray(code.files)) return false;
  try { return stampOf(root, code.files) === code.stamp; } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}
