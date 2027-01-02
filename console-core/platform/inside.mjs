import { isAbsolute, relative, resolve, sep } from "node:path";

/** Путь строго внутри папки root, не она сама: файлы из отметок и архивов наружу не выводят. */
export function isInside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  return Boolean(rel) && !rel.startsWith("..") && !rel.split(sep).includes("..") && !isAbsolute(rel);
}
