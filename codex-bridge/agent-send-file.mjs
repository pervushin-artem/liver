// Откуда агент Codex может отправить файл в Telegram — те же правила, что у роутера чатов
// Claude (claude-router/router.mjs, snapshotFor): своя папка outbox и картинки моста,
// а также папка проекта и папка данных проекта. Служебные каталоги агента и консоли
// закрыты, даже если лежат внутри папки проекта; файлы-секреты (ключи, пароли, токены)
// из папок проекта не уходят — их нужно сознательно скопировать в outbox.
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fixedRoot, isPathInside, snapshotOutboundFile } from "./outbound-file-snapshot.mjs";
import { isSecretPath } from "../claude-router/session-runner.mjs";

const realOf = (path) => { try { return realpathSync.native(path); } catch { return resolve(path); } };

/**
 * Снимок исходящего файла агента Codex.
 * outboxDir, imagesDir — в stateDir (агент пишет туда, поэтому основа корня — каталог над ним);
 * generated — картинки встроенного генератора текущего разговора, {base, path} (или null):
 * в папку разговора пишет Codex, поэтому основа — каталог, в который он не пишет;
 * projectDirs — папка проекта и папка данных проекта; consoleHome — каталог панели.
 */
export async function snapshotAgentFile(requestedPath, {
  stateDir, outboxDir, imagesDir, generated = null, projectDirs = [], consoleHome = "",
  snapshot = snapshotOutboundFile,
}) {
  const candidate = resolve(isAbsolute(requestedPath) ? requestedPath : join(outboxDir, requestedPath));
  const own = [outboxDir, imagesDir].map((path) => ({ base: dirname(stateDir), path }));
  if (generated) own.push(generated);
  const project = projectDirs.filter((dir) => typeof dir === "string" && isAbsolute(dir)).map((dir) => resolve(dir));
  const snap = await snapshot(candidate, { allowedRoots: [...own, ...project] });
  const real = snap.canonicalPath;
  const inOwn = own.map((root) => fixedRoot(root, realOf(root.base))).some((dir) => isPathInside(real, dir));
  if (inOwn) return snap;
  const forbidden = [stateDir, consoleHome].filter(Boolean).map(realOf);
  if (forbidden.some((dir) => isPathInside(real, dir))) {
    throw new Error("отказ: файл из служебного каталога агента или панели");
  }
  if (isSecretPath(real) || isSecretPath(candidate)) {
    throw new Error("отказ: файл похож на секрет (ключ, пароль, токен) — скопируй его в outbox, если его правда нужно отправить");
  }
  return snap;
}
