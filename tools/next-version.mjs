// Номер выпуска панели (docs/РАЗРАБОТКА.md, «Выпуск версии»). Каждая правка main уже +0.0001
// (console-core/code-version.mjs: последняя метка + правки после неё); выпуск — это метка и
// установочные файлы на правке, которая вписывает свой номер в VERSION. Сама эта правка —
// ещё +0.0001: main на 1.3052 → выпуск 1.3053, номера не идут назад и не совпадают.
//
//   node tools/next-version.mjs            метка следующего выпуска и пора ли он (release due)
//   node tools/next-version.mjs --write    и вписать номер в VERSION и desktop/package.json
//   node tools/next-version.mjs --major    следующий старший номер (2.0000) — новая версия
//   node tools/next-version.mjs --check    после коммита выпуска: номер правки = VERSION? (метка)
//   --root <папка>                         другой клон (по умолчанию — этот репозиторий)
//
// Метки и история берутся из git этой папки: перед выпуском — git fetch --tags (клон не
// мелкий). desktop/package-lock.json не трогается: панель ставит библиотеки программы Liver
// заново, когда меняется этот файл, — каждое обновление закрывало бы окно; npm ci номер самой
// программы в нём не сверяет.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { versionAt } from "../console-core/code-version.mjs";
import { compareVersions, formatVersion, nextVersion, parseVersion, versionFile } from "../console-core/version.mjs";
import { isMain } from "../console-core/platform/is-main.mjs";

// Когда собирать установщики (docs/РАЗРАБОТКА.md, «Выпуск версии»). Установка всегда доводит
// программу до последней правки main (install/finish-install.mjs), поэтому установщик нужен новый,
// только когда менялся он сам или то, что он кладёт (runtime), — или раз в месяц, чтобы первая
// загрузка при установке была небольшой. Это напоминание: выпуск делает человек.
export const RELEASE_AFTER_DAYS = 30;
const PARTS = "tools/package-parts.json";
/** Файлы установщика и его частей: изменились с прошлой метки — пора собрать новые. */
export const INSTALLER_PATHS = ["install/package", "install/install.mjs", "install/finish-install.mjs", "tools/build-package.mjs", PARTS, "console-core/voice-parts.json"];

/** Части таблицы, которые установщик ещё не кладёт: ни выпуска, ни доставки обновлением они не просят. */
export const PREPARED_PARTS = ["shell"];

/** Таблица частей, какой её видит установщик. */
const installedParts = (text) => JSON.stringify(Object.entries(JSON.parse(text.replace(/^\uFEFF/, ""))).filter(([name]) => !PREPARED_PARTS.includes(name)));

/** Пора ли выпуск: {due, days, installerChanged}. releasedAt и now — мс. */
export function releaseDue({ releasedAt, now = Date.now(), installerChanged = [] }) {
  const days = Math.floor((now - releasedAt) / 86_400_000);
  return { due: days >= RELEASE_AFTER_DAYS || installerChanged.length > 0, days, installerChanged };
}

/** Последняя метка выпуска в истории HEAD: {tag, at (мс), installerChanged} или null. */
export function lastRelease(root) {
  const git = gitIn(root);
  let tag;
  try { tag = git("describe", "--tags", "--abbrev=0", "--first-parent", "--match", "v[0-9]*", "HEAD"); } catch { return null; }
  const at = Number(git("log", "-1", "--format=%ct", `${tag}^{commit}`)) * 1000;
  const installerChanged = git("diff", "--name-only", `${tag}..HEAD`, "--", ...INSTALLER_PATHS).split(/\r?\n/).filter(Boolean);
  const sameParts = () => {
    try { return installedParts(git("show", `${tag}:${PARTS}`)) === installedParts(git("show", `HEAD:${PARTS}`)); } catch { return false; }
  };
  return { tag, at, installerChanged: installerChanged.filter((file) => file !== PARTS || !sameParts()) };
}

const gitIn = (root) => (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
const releaseTags = (root) => gitIn(root)("tag", "--list", "v*").split(/\r?\n/).filter(Boolean);

/** Номер правки HEAD; без истории или меток выпуск считать нельзя — номер был бы меньше. */
function headVersion(root) {
  const version = versionAt(root, "HEAD");
  if (!version && releaseTags(root).length) throw new Error("номер правки не считается: нужна вся история и метки (git fetch --tags --unshallow)");
  return version;
}

/** Следующий выпуск для клона root: {tag: "v1.3053.0", version: "1.3053.0", shown: "1.3053"}. */
export function nextRelease(root, { major = false } = {}) {
  const tag = nextVersion(releaseTags(root), { major, after: headVersion(root) });
  return { tag, version: tag.slice(1), shown: formatVersion(tag) };
}

/** Сколько правок main с последнего выпуска (по номерам: правка HEAD минус VERSION). */
export function patchesSinceRelease(root) {
  const head = headVersion(root);
  const last = parseVersion(versionFile(root));
  if (!head) return 0;
  const now = parseVersion(head);
  return now.major === last.major ? Math.max(0, now.value - last.value) : now.value;
}

/** Вписать номер (трёхчастный, "1.3053.0") в VERSION и в version программы Liver. */
export function writeVersion(root, version) {
  writeFileSync(join(root, "VERSION"), `${version}\n`);
  const file = join(root, "desktop", "package.json");
  const text = readFileSync(file, "utf8");
  // Только поле version, без пересборки файла: остальное остаётся байт в байт.
  writeFileSync(file, text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`));
}

/**
 * После коммита выпуска: VERSION — номер этой правки (или следующий старший номер для --major),
 * и метки на ней ещё нет. Возвращает метку, которую ставить; иначе бросает с причиной.
 */
export function checkRelease(root) {
  const written = versionFile(root);
  const head = headVersion(root);
  const w = parseVersion(written), h = parseVersion(head);
  const major = w.major === h.major + 1 && w.value === 0;
  if (!major && compareVersions(written, head) !== 0) throw new Error(`VERSION ${formatVersion(written)}, а номер этой правки ${formatVersion(head)}: выпуск — сразу коммитом после --write, без других правок между`);
  const tag = `v${written}`;
  if (releaseTags(root).includes(tag)) throw new Error(`метка ${tag} уже есть`);
  return tag;
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--root");
  const root = at >= 0 ? args[at + 1] : join(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    if (args.includes("--check")) {
      const tag = checkRelease(root);
      console.log(tag);
      console.error(`Liver ${formatVersion(tag)}: метка и отправка — git tag -a ${tag} -m "Что нового: …" && git push --atomic origin main ${tag}`);
    } else {
      const since = patchesSinceRelease(root);
      const next = nextRelease(root, { major: args.includes("--major") });
      if (args.includes("--write")) writeVersion(root, next.version);
      console.log(next.tag);
      const last = lastRelease(root);
      const due = last ? releaseDue({ releasedAt: last.at, installerChanged: last.installerChanged }) : null;
      const why = due?.installerChanged.length ? `; installer changed: ${due.installerChanged.join(", ")}` : "";
      console.error(`Liver ${next.shown}. ${due?.due ? "release due" : "release not due yet"}: ${since} patches / ${due?.days ?? "?"} days since ${last?.tag ?? "-"}${why}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
