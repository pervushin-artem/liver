// Откуда агент Codex может отправить файл в Telegram: своя папка outbox и картинки моста,
// картинки встроенного генератора, папка проекта и папка данных проекта. Правило проверки —
// общее с роутером чатов Claude (console-core/agent-outbound-file.mjs): служебные каталоги
// агента и панели закрыты, даже если лежат внутри папки проекта; файлы-секреты из папок
// проекта не уходят — их нужно сознательно скопировать в outbox.
import { dirname, isAbsolute, resolve } from "node:path";

import { SECRETS, snapshotAgentFile as snapshotOutbound } from "../console-core/agent-outbound-file.mjs";

/**
 * Снимок исходящего файла агента Codex.
 * outboxDir, imagesDir — в stateDir (агент пишет туда, поэтому основа корня — каталог над ним);
 * generated — картинки встроенного генератора текущего разговора, {base, path} (или null):
 * в папку разговора пишет Codex, поэтому основа — каталог, в который он не пишет;
 * projectDirs — папка проекта и папка данных проекта; consoleHome — каталог панели.
 * Относительный путь — от outbox.
 */
export async function snapshotAgentFile(requestedPath, {
  stateDir, outboxDir, imagesDir, generated = null, projectDirs = [], consoleHome = "", snapshot,
}) {
  const own = [outboxDir, imagesDir].map((path) => ({ base: dirname(stateDir), path }));
  if (generated) own.push(generated);
  const roots = projectDirs.filter((dir) => typeof dir === "string" && isAbsolute(dir)).map((dir) => resolve(dir));
  return snapshotOutbound(requestedPath, {
    own, roots, forbidden: [stateDir, consoleHome], secrets: SECRETS.outsideOwn, relativeTo: outboxDir,
    ...(snapshot ? { snapshot } : {}),
  });
}
