// Следующий номер выпуска панели (docs/РАЗРАБОТКА.md, «Выпуск версии»): самая новая метка
// vX.Y.Z + 0.0001 — после v1.3.0 это v1.3001.0 («1.3001»), после v1.3001.0 — v1.3002.0.
//
//   node tools/next-version.mjs            напечатать метку следующего выпуска
//   node tools/next-version.mjs --write    и вписать номер в VERSION и desktop/package.json
//   node tools/next-version.mjs --major    следующий старший номер (2.0000) — новая версия
//   --root <папка>                         другой клон (по умолчанию — этот репозиторий)
//
// Метки берутся из git этой папки: перед выпуском — git fetch --tags. desktop/package-lock.json
// не трогается: панель ставит библиотеки программы Liver заново, когда меняется этот файл, —
// каждое обновление закрывало бы окно; npm ci номер самой программы в нём не сверяет.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { formatVersion, nextVersion } from "../console-core/version.mjs";
import { isMain } from "../console-core/platform/is-main.mjs";

/** Следующая метка для клона root: {tag: "v1.3001.0", version: "1.3001.0", shown: "1.3001"}. */
export function nextRelease(root, { major = false } = {}) {
  const tags = execFileSync("git", ["tag", "--list", "v*"], { cwd: root, encoding: "utf8", windowsHide: true }).split(/\r?\n/).filter(Boolean);
  const tag = nextVersion(tags, { major });
  return { tag, version: tag.slice(1), shown: formatVersion(tag) };
}

/** Вписать номер (трёхчастный, "1.3001.0") в VERSION и в version программы Liver. */
export function writeVersion(root, version) {
  writeFileSync(join(root, "VERSION"), `${version}\n`);
  const file = join(root, "desktop", "package.json");
  const text = readFileSync(file, "utf8");
  // Только поле version, без пересборки файла: остальное остаётся байт в байт.
  writeFileSync(file, text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`));
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--root");
  const root = at >= 0 ? args[at + 1] : join(dirname(fileURLToPath(import.meta.url)), "..");
  const next = nextRelease(root, { major: args.includes("--major") });
  if (args.includes("--write")) writeVersion(root, next.version);
  console.log(next.tag);
  console.error(`Liver ${next.shown}`);
}
