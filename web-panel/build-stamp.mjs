// Страница и сервер — всегда одной версии.
//
// Код сервера живёт в памяти с его запуска, а страницу он раньше читал с диска при каждом
// запросе. После обновления файлов без перезапуска старый сервер отдавал новую страницу,
// не знал её запросов, и панель не открывалась («нет такого метода», 01.12.2026). Теперь
// страница читается один раз при запуске, а то, что на диске уже другая версия, видно в
// панели (outdated).

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { currentVersion } from "../console-core/code-version.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ASSET_RE = /^[a-z0-9-]+\.(html|js|css|svg|woff2)$/;
// Что исполняет или отдаёт сервер панели.
const CODE_DIRS = ["web-panel", "console-core", "locales"].map((name) => join(ROOT, name));
const CHECK_MS = 60_000;

/**
 * Номер версии, с которой запущен этот сервер (заголовок окна и страницы): его код в памяти с
 * запуска. Правки пришли на диск без перезапуска (git pull) — номер прежний, а панель говорит
 * «Установлена новая версия Liver» (outdated); после перезапуска — новый.
 */
export const RUNNING_VERSION = currentVersion(ROOT);

/** Файлы страницы в памяти: Map(имя → содержимое). */
export function readAssets(dir) {
  return new Map(readdirSync(dir).filter((name) => ASSET_RE.test(name)).map((name) => [name, readFileSync(join(dir, name))]));
}

function filesIn(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? filesIn(path) : /\.(mjs|js|json|html|css)$/.test(entry.name) ? [path] : [];
    });
}

/** Отпечаток по содержимому: время файла меняется и без правки (например, от git). */
export function codeStamp(dirs = CODE_DIRS) {
  const hash = createHash("sha256");
  for (const path of dirs.flatMap(filesIn)) hash.update(`${path}\n`).update(readFileSync(path)).update("\n");
  return hash.digest("hex");
}

/**
 * Возвращает функцию «на диске уже другая версия?». Диск читается не чаще раза в минуту.
 * Не прочитался (файлы как раз обновляются) — прежний ответ: панель работает и без него.
 */
export function watchCode({ stamp = codeStamp, now = Date.now } = {}) {
  let started = null;
  try { started = stamp(); } catch { /* сравнивать не с чем */ }
  let checkedAt = now();
  let outdated = false;
  return () => {
    if (started !== null && now() - checkedAt >= CHECK_MS) {
      checkedAt = now();
      try { outdated = stamp() !== started; } catch { /* в следующий раз */ }
    }
    return outdated;
  };
}
