// Номер версии кода — из git: последняя метка выпуска плюс число правок после неё (владелец,
// 29.12.2026: «каждая мелкая правка — +0.0001, установщик — только когда их накопилось»).
//
// Метка v1.3002.0 и 50 правок после неё — 1.3052. Правки считаются по первым родителям
// (--first-parent): слитая ветка — одна правка main. Так номер растёт с каждой правкой main
// сам, без ручного шага, без коммитов-«поднял номер» и без споров за файл VERSION. Выпуск
// ставит метку на правку с её же номером, поэтому номера после него не меняются (число правок
// от прежней метки = до новой + после неё). Человеку git не нужен: установщик кладёт программу
// с .git и метками, обновление приносит их вместе с правками (update.mjs).
//
// Нет git, меток или папка не клон — номер из VERSION (номер последнего выпуска, его вписывает
// tools/next-version.mjs). Считается git describe: один быстрый процесс; ответ запоминается,
// пока не сдвинулись вершина и метки (файлы .git/HEAD, её ветки, меток) — окно спрашивает часто.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { encodeVersion, parseVersion, SEMVER_TAG, versionFile } from "./version.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке; git из установки — в PATH

/** Метки выпусков для git describe (служебные runtime-* — не выпуски). */
const RELEASE_GLOB = "v[0-9]*";

/** Номер по метке и числу правок после неё: ("v1.3002.0", 50) → "1.3052.0". */
function versionFromDescribe(tag, distance) {
  if (!SEMVER_TAG.test(String(tag)) || !Number.isInteger(distance) || distance < 0) return null;
  // На самой метке — её запись как есть (прежняя v1.1.0 — «1.1.0», а не равная ей «1.1000.0»).
  if (distance === 0) return tag.slice(1);
  const { major, value } = parseVersion(tag);
  return encodeVersion(major, value + distance);
}

/** Разбор вывода git describe --long: "v1.3002.0-50-gc1561f3" → {tag, distance}. */
function parseDescribe(text) {
  const match = /^(v\d+\.\d+\.\d+)-(\d+)-g[0-9a-f]+$/.exec(String(text ?? "").trim());
  return match ? { tag: match[1], distance: Number(match[2]) } : null;
}

/** Аргументы git для номера правки ref: ближайшая метка выпуска и число правок после неё. */
export const describeArgs = (ref = "HEAD") => ["describe", "--tags", "--long", "--first-parent", "--match", RELEASE_GLOB, ref];

/** Номер по выводу git describeArgs(): "1.3052.0" или null. */
export function versionFromDescribeText(text) {
  const found = parseDescribe(text);
  return found ? versionFromDescribe(found.tag, found.distance) : null;
}

const defaultGit = (root) => (args) => execFileSync("git", args, {
  cwd: root, encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "ignore"],
  env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
}).trim();

/** Номер правки ref по меткам ("1.3052.0") или null, если меток нет или git не ответил. */
export function versionAt(root, ref = "HEAD", { git = defaultGit(root) } = {}) {
  try { return versionFromDescribeText(git(describeArgs(ref))); }
  catch { return null; }   // нет меток, не клон, нет git — решает вызывающий
}

/** Папка git клона и общая папка (у рабочей копии git worktree .git — файл со ссылкой). */
function gitDirs(root) {
  const dot = join(root, ".git");
  let dir = dot;
  try {
    if (statSync(dot).isFile()) {
      const link = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, "utf8"))?.[1]?.trim();
      if (!link) return null;
      dir = isAbsolute(link) ? link : resolve(root, link);
    }
  } catch { return null; }   // .git нет — не клон
  let common = dir;
  try { common = resolve(dir, readFileSync(join(dir, "commondir"), "utf8").trim()); } catch { /* обычный клон: общая папка — она сама */ }
  return { dir, common };
}

/** Отпечаток вершины: HEAD, файл её ветки, packed-refs. Сдвинулась вершина — другой отпечаток. */
function headKey(root) {
  const dirs = gitDirs(root);
  if (!dirs) return null;
  const read = (path) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
  const stamp = (path) => { try { return String(statSync(path).mtimeMs); } catch { return ""; } };
  const head = read(join(dirs.dir, "HEAD"));
  const ref = /^ref:\s*(\S+)/.exec(head)?.[1];
  const tags = join(dirs.common, "refs", "tags");
  return [head, ref ? read(join(dirs.common, ref)) : "", stamp(join(dirs.common, "packed-refs")), stamp(tags)].join("\n");
}

const cache = new Map();   // папка → {key, version}

/**
 * Версия кода в папке root: из git (метка + правки после неё), иначе из VERSION. Трёхчастная,
 * как метки: "1.3052.0" (formatVersion покажет «1.3052»).
 */
export function currentVersion(root, { git } = {}) {
  const key = git ? null : headKey(root);
  const hit = key !== null ? cache.get(root) : null;
  if (hit && hit.key === key) return hit.version;
  const counted = existsSync(join(root, ".git")) ? versionAt(root, "HEAD", git ? { git } : {}) : null;
  // Запасной ответ не запоминается: git мог не ответить случайно (занят, предел времени).
  if (counted && key !== null) cache.set(root, { key, version: counted });
  return counted ?? versionFile(root);
}
