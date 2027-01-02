// Страница и сервер — всегда одной версии.
//
// Код сервера живёт в памяти с его запуска, файлы страницы на диске
// меняются и без перезапуска. Читай он их при каждом запросе — после обновления старый сервер
// отдал бы новую страницу, не знал бы её запросов, и панель не открылась бы. Поэтому
// страница читается один раз при запуске, а то, что на диске уже другая версия, видно в
// панели (outdated).

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { currentVersion } from "../console-core/code-version.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ASSET_RE = /^[a-z0-9-]+\.(html|js|css|svg|woff2)$/;
// Что исполняет или отдаёт сервер панели.
const CODE_DIRS = ["web-panel", "console-core", "locales"].map((name) => join(ROOT, name));
const CHECK_MS = 60_000;
const RETRY_MS = 5_000;

/**
 * Номер версии, с которой запущен этот сервер (заголовок окна и страницы): его код в памяти с
 * запуска. Правки пришли на диск без перезапуска (git pull) — номер прежний, а панель говорит
 * «Установлена новая версия Liver» (outdated); после перезапуска — новый.
 */
export const RUNNING_VERSION = currentVersion(ROOT);
/** Номер версии на диске — её панель включит после перезапуска. */
export const diskVersion = () => currentVersion(ROOT);

/** Файлы страницы в памяти: Map(имя → содержимое). */
export function readAssets(dir) {
  return new Map(readdirSync(dir).filter((name) => ASSET_RE.test(name)).map((name) => [name, readFileSync(join(dir, name))]));
}

// --- «на диске уже другая версия?» ------------------------------------------------
//
// Сверяется содержимое, а не время файла: оно меняется и без правки (например, от git). Но читается
// содержимое, только когда у файла сменились время или размер, — в покое сверка стоит одного stat на
// файл. Вся она идёт в фоне, по файлу за раз: поток сервера она не держит.

async function filesIn(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await filesIn(path));
    else if (/\.(mjs|js|json|html|css)$/.test(entry.name)) files.push(path);
  }
  return files;
}

/**
 * Файлы кода: Map(путь → { mark, digest, changedAt }); файл с прежней отметкой mark берётся из known.
 * changedAt — когда файл менялся последний раз: время правки или перемены сведений о нём (ctime
 * сдвигается и тогда, когда время правки подставили прежнее).
 */
async function readCode(dirs, known) {
  const look = async (path) => {
    const { size, mtimeMs, ctimeMs } = await stat(path);
    return { mark: `${size} ${mtimeMs} ${ctimeMs}`, changedAt: Math.max(mtimeMs, ctimeMs) };
  };
  const code = new Map();
  for (const dir of dirs) {
    for (const path of await filesIn(dir)) {
      // Отметка — до чтения, время — после: правка, попавшая между ними, видна по времени сразу,
      // а по сменившейся отметке файл прочтётся снова.
      const { mark } = await look(path);
      const before = known.get(path);
      if (before?.mark === mark) { code.set(path, before); continue; }
      const digest = createHash("sha256").update(await readFile(path)).digest("hex");
      code.set(path, { mark, digest, changedAt: (await look(path)).changedAt });
    }
  }
  return code;
}

const sameCode = (a, b) => a.size === b.size && [...a].every(([path, { digest }]) => b.get(path)?.digest === digest);

/**
 * Возвращает функцию «на диске уже другая версия?». Отвечает сразу — итогом последней сверки; новую
 * начинает не чаще раза в минуту, её итог увидит следующий вопрос. Не прочиталось (файлы как раз
 * обновляются) — прежний ответ: панель работает и без него. settled() — конец идущей сверки.
 *
 * Сравнивается с первой удавшейся сверкой. Она идёт уже после запуска, и код на диске к ней мог
 * смениться, поэтому файл, менявшийся позже startedAt (запуск процесса), значит «другая версия»:
 * в памяти сервера мог остаться прежний. Первая не удалась — повтор через RETRY_MS, а причина —
 * в onProblem: до неё панель о новой версии не скажет.
 */
export function watchCode({ dirs = CODE_DIRS, now = Date.now, startedAt = performance.timeOrigin, onProblem = () => {} } = {}) {
  let started = null;      // код первой удавшейся сверки
  let changedSince = false; // он сменился уже после запуска сервера
  let seen = new Map();    // код на диске по последней сверке
  let outdated = false;
  let checkedAt = now();
  let checking = null;
  const check = async () => {
    try {
      seen = await readCode(dirs, seen);
      if (!started) {
        started = seen;
        changedSince = [...seen.values()].some(({ changedAt }) => changedAt > startedAt);
      }
      outdated = changedSince || !sameCode(started, seen);
    } catch (error) {
      // Файлы меняются прямо сейчас — в следующий раз.
      if (!started) onProblem(error);
    }
    checking = null;
  };
  checking = check();
  const ask = () => {
    if (!checking && now() - checkedAt >= (started ? CHECK_MS : RETRY_MS)) {
      checkedAt = now();
      checking = check();
    }
    return outdated;
  };
  return Object.assign(ask, { settled: async () => { await checking; } });
}
