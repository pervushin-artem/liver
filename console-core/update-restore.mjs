// Вернуть прежнюю версию программы целиком: код и библиотеки. Одно и то же делают откат в самом
// обновлении (update.mjs) и восстановление после обрыва (update-recover.mjs). Сеть не нужна; оборвалось
// и само — повтор начинает сначала и приходит туда же.
//
// Что остаётся от перехода git, убитого на середине: часть файлов новой версии и часть прежней, вершина
// и индекс — прежние, замок index.lock. Новые файлы, которых в прежней версии не было, git своими не
// считает: `reset --hard` их оставил бы, и следующее обновление навсегда отказало бы («untracked files
// would be overwritten»). Поэтому они убираются поимённо.
//
// Чужое не стирается. До обновления правок кода у человека нет (иначе update.dirty), но между обрывом и
// восстановлением могло пройти сколько угодно: файл, который не совпадает ни с прежней, ни с новой
// версией, сначала копируется в update-kept каталога панели, как и папка, которая стоит на месте файла;
// панель говорит об этом. Человек сам перешёл на другую правку — код не трогается вовсе.

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { flushPaths, flushTree } from "./disk-flush.mjs";
import { retryTransient } from "./fsutil.mjs";
import { gitProcessesWith } from "./platform/processes.mjs";
import { noteKept } from "./update-journal.mjs";
import { lockIn, restoreLibs } from "./update-libs.mjs";

/** Своему git столько хватает с запасом: дольше обновление его и само не ждёт (git-exec.mjs). */
const STRAY_GIT_MS = 60_000;
/** Замок git, который держит другая программа (редактор обновляет состояние), живёт доли секунды. */
const FOREIGN_LOCK_MS = 2_000;
const HASH_AT_ONCE = 100;

/** Индекс и ссылки git — на диске сразу: пропажа питания не оставит их пустыми. */
export const GIT_TO_DISK = Object.freeze({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsync", GIT_CONFIG_VALUE_0: "all" });

const list = (text) => text.split("\0").filter(Boolean);
const quiet = (git, args) => git(args).then((text) => text, () => null);

/** Что меняет переход from → to: Map(путь → { status, old, next }) — номера содержимого. */
export async function changedPaths(git, from, to) {
  const out = list(await git(["diff", "--raw", "--no-renames", "--no-abbrev", "-z", from, to]));
  const changed = new Map();
  for (let i = 0; i + 1 < out.length; i += 2) {
    const [, , old, next, status] = out[i].split(" ");
    changed.set(out[i + 1], { status, old, next });
  }
  return changed;
}

/** Команда возврата кода — и для человека, если сами не смогли. */
export const restoreCommand = ({ branch, from }) => (branch ? ["reset", "--quiet", "--hard", from] : ["checkout", "--quiet", "--force", "--detach", from]);

/**
 * Убитое обновление оставляет своего git работать дальше: дождаться его, иначе он допишет новую версию
 * поверх возвращённой. Он узнаётся по номеру правки в командной строке.
 */
async function strayGitGone({ from, to }, strayGit) {
  const deadline = Date.now() + STRAY_GIT_MS;
  for (;;) {
    const found = strayGit([from, to]);
    if (found && !found.length) return;
    if (Date.now() > deadline) {
      if (found) throw new Error(`git: pid ${found.join(", ")}`);
      return; // список процессов не узнать, а срок любого нашего git уже вышел
    }
    await sleep(500);
  }
}

async function dropGitLocks(root, git, { branch }) {
  const names = ["index.lock", "HEAD.lock", "ORIG_HEAD.lock", ...(branch ? [`refs/heads/${branch}.lock`] : [])];
  const files = (await git(["rev-parse", ...names.flatMap((name) => ["--git-path", name])])).split(/\r?\n/).map((file) => resolve(root, file));
  const deadline = Date.now() + FOREIGN_LOCK_MS;
  while (files.some((file) => existsSync(file)) && Date.now() < deadline) await sleep(100);
  for (const file of files) retryTransient(() => rmSync(file, { force: true }), { attempts: 10, stepMs: 30 });
}

/** Отличия файлов программы от правки from. Индекс испорчен (питание пропало) — собрать заново. */
async function editedPaths(root, git, from) {
  const args = ["diff", "--name-only", "--no-renames", "-z", from, "--"];
  const names = await quiet(git, args);
  if (names !== null) return list(names);
  rmSync(resolve(root, await git(["rev-parse", "--git-path", "index"])), { force: true });
  await git(["read-tree", from]);
  return list(await git(args));
}

const entryAt = (path) => {
  try { return lstatSync(path); } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null; // ENOTDIR — на месте папки стоит файл
    throw error;
  }
};
const isFile = (path) => entryAt(path)?.isFile() ?? false;
/** Файл или ссылка — то, что git кладёт одним именем. */
const isEntry = (path) => entryAt(path)?.isDirectory() === false;
/** Файлы и ссылки папки path, пути — от папки программы, через «/», как у git. */
const entriesIn = (root, path) => readdirSync(join(root, path), { withFileTypes: true, recursive: true })
  .filter((entry) => !entry.isDirectory()).map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"));

/**
 * Скопировать в keepDir то, что не совпадает ни с прежней, ни с новой версией; → пути скопированного.
 * git при возврате молча удаляет всё, что стоит на месте его файла, — и папку, и файл на месте папки. Файл
 * мог стать папкой (или наоборот) и в самой новой версии: её пути есть в changed, их сверяет содержимое.
 */
async function keepForeign(root, git, paths, changed, keepDir) {
  const kept = new Set();
  const keep = (path) => {
    if (kept.has(path)) return;
    mkdirSync(dirname(join(keepDir, path)), { recursive: true });
    cpSync(join(root, path), join(keepDir, path), { recursive: true, verbatimSymlinks: true });
    kept.add(path);
  };
  const files = [];
  for (const path of paths) {
    const full = join(root, path);
    if (changed.get(path)?.status !== "A") {
      for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) if (isEntry(join(root, dir)) && !changed.has(dir)) keep(dir);
    }
    // Пустой файл — недописанный: сохранять в нём нечего.
    if (isFile(full)) { if (entryAt(full).size > 0) files.push(path); }
    else if (isEntry(full)) keep(path);
    else if (entryAt(full)) for (const inside of entriesIn(root, path)) if (!changed.has(inside)) keep(inside);
  }
  for (let i = 0; i < files.length; i += HASH_AT_ONCE) {
    const part = files.slice(i, i + HASH_AT_ONCE);
    const ids = (await git(["hash-object", "--", ...part])).split(/\r?\n/);
    part.forEach((path, n) => {
      const own = changed.get(path);
      if (!own || (ids[n] !== own.old && ids[n] !== own.next)) keep(path);
    });
  }
  if (kept.size) await flushTree(keepDir); // на диске раньше, чем git уберёт оригинал
  return [...kept];
}

/** Убрать файл и папки над ним, которые от этого опустели. */
function removeFile(root, path) {
  retryTransient(() => rmSync(join(root, path), { force: true }), { attempts: 10, stepMs: 30 });
  for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
    try { rmdirSync(join(root, dir)); } catch { return; /* не пуста или её нет — выше смотреть нечего */ }
  }
}

/** Где стоит программа: правка, ветка и перешёл ли на них человек сам, мимо обновления. */
async function position(git, { from, to, branch }) {
  const head = await quiet(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const now = (await quiet(git, ["symbolic-ref", "--quiet", "--short", "HEAD"])) ?? "";
  return { head, branch: now, moved: Boolean(head) && ((head !== from && head !== to) || now !== branch) };
}

async function restoreCode(root, git, record, keepDir) {
  const { from, to, branch } = record;
  const at = await position(git, record);
  if (at.moved) return { moved: true, kept: [] };
  await dropGitLocks(root, git, record);
  // Ссылка ветки не дописана (питание пропало): git не читает с ней ничего.
  if (!at.head && branch) {
    rmSync(resolve(root, await git(["rev-parse", "--git-path", `refs/heads/${branch}`])), { force: true });
    await git(["update-ref", `refs/heads/${branch}`, from], { env: GIT_TO_DISK });
  }
  const changed = await changedPaths(git, from, to);
  const before = new Set(record.existed);
  const added = [...changed].filter(([path, { status }]) => status === "A" && !before.has(path) && isEntry(join(root, path))).map(([path]) => path);
  const edited = (await editedPaths(root, git, from)).filter((path) => !before.has(path));
  const kept = await keepForeign(root, git, [...new Set([...edited, ...added])], changed, keepDir);
  if (kept.length) noteKept(record.home, { current: record.current, dir: keepDir });
  for (const path of added) removeFile(root, path);
  await git(restoreCommand(record), { env: GIT_TO_DISK });
  const now = await position(git, record);
  if (now.head !== from || now.branch !== branch || await git(["status", "--porcelain", "--untracked-files=no"])) throw new Error("git: the previous version did not come back");
  await flushPaths(root, new Set([...changed.keys(), ...edited]));
  return { moved: false, kept };
}

/**
 * Вернуть версию record.from. → { moved, kept }: moved — человек сам перешёл на другую правку, её код
 * остался; kept — что скопировано в keepDir. Всё возвращённое — уже на диске, а не в памяти системы.
 * Не вышло — исключение с part: "libs" (код вернулся, библиотеки заняты) или "code"; повтор — тем же
 * вызовом.
 */
export async function restorePrevious({ root, git, record, keepDir, strayGit = gitProcessesWith }) {
  let result;
  let busy = null;
  try {
    await strayGitGone(record, strayGit);
    const { moved } = await position(git, record);
    // Библиотеки — первыми: без них программу не открыть.
    for (const part of record.parts) {
      const want = moved && (await lockIn(git, "HEAD", part.dir)) === part.lock ? "new" : "old";
      try { restoreLibs(root, record.id, part.dir, { want, moved }); } catch (error) { busy ??= error; }
    }
    result = await restoreCode(root, git, record, keepDir);
  } catch (error) { throw Object.assign(new Error(error.message, { cause: error }), { part: "code" }); }
  if (busy) throw Object.assign(new Error(busy.message, { cause: busy }), { part: "libs" });
  return result;
}
