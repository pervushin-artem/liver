// Запись «идёт обновление» и всё, что нужно, чтобы вернуть прежнюю версию, если оно оборвётся.
//
// Папка .liver-update в папке программы (git её не видит: внутри свой .gitignore):
//   update.json     — запись: прежняя и новая правка, ветка, библиотеки. Есть она — обновление не
//                     закончено. Появляется последней из приготовлений и удаляется, когда новая версия
//                     стоит целиком и проверена: удаление и есть «обновлено»;
//   libs-<номер>/   — библиотеки: new — новые, old — прежние (update-libs.mjs);
//   code/           — копия console-core прежней версии: восстановлению нельзя полагаться на файлы
//                     программы, они могут быть от двух версий сразу;
//   resume.mjs, resume.sh — запуск восстановления (update-recover.mjs); resume.sh — для Linux и macOS;
//   lock            — замок: держит обновление, пока идёт, и восстановление.
//
// Кто запускает восстановление — в update-recover.mjs. Имена update.json, resume.mjs, resume.sh и поле
// node — договор с desktop/start.mjs, Liver.app и /usr/bin/liver: они бывают от другой версии.

import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { cpSync, existsSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { flushDir, flushTree, writeFileDurable } from "./disk-flush.mjs";
import { tryFileLock } from "./file-lock.mjs";
import { readJsonState, retryTransient } from "./fsutil.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { clearLoginOnce, setLoginOnce } from "./platform/login-once.mjs";
import { pidAlive, processIdentity } from "./platform/processes.mjs";

const CORE_DIR = dirname(fileURLToPath(import.meta.url));
/** Дольше всего, что делает обновление под замком (скачивание библиотек — до получаса на часть). */
const LOCK_STALE_MS = 6 * 3600_000;
/** Процесс моложе замка больше чем на столько — не владелец: номер умершего достался другому. */
const REUSED_PID_MS = 60_000;

export function updatePaths(root) {
  const dir = join(root, ".liver-update");
  return { dir, record: join(dir, "update.json"), lock: join(dir, "lock"), code: join(dir, "code"), resume: join(dir, "resume.mjs"), shell: join(dir, "resume.sh") };
}

/** Запись незаконченного обновления или null. Не читается (занята) — исключение: «не знаю» — не «нет». */
export const readUpdateRecord = (root) => readJsonState(updatePaths(root).record, { valid: (r) => typeof r?.from === "string" && typeof r.to === "string" && Array.isArray(r.parts) });

/** «pid время» владельца замка → он ли это: ждущий спрашивает раз за разом, а на Windows это PowerShell. */
const owners = new Map();

/**
 * Замок обновления: null — занят; иначе функция, которая его снимает. После перезагрузки номер
 * оборванного обновления мог достаться другой программе — сверяется и время запуска.
 */
export function takeUpdateLock(root) {
  const alive = (pid, at) => {
    if (!pidAlive(pid)) return false;
    const key = `${pid} ${at}`;
    if (!owners.has(key)) {
      const born = processIdentity(pid)?.created;
      owners.set(key, !(Number.isFinite(born) && born - Date.parse(at) > REUSED_PID_MS));
    }
    return owners.get(key);
  };
  return tryFileLock(updatePaths(root).lock, { staleMs: LOCK_STALE_MS, alive });
}

const shQuote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

/** Новый номер обновления: папка библиотек у каждого своя, остаток прошлого с ней не спутать. */
export const newUpdateId = () => randomBytes(4).toString("hex");

export const libsDir = (root, id) => join(updatePaths(root).dir, `libs-${id}`);

/** Папка .liver-update, которую git не показывает изменением. */
export function openUpdateDir(root) {
  writeFileDurable(join(updatePaths(root).dir, ".gitignore"), "*\n");
}

/**
 * Начать: копия кода восстановления, запуск при входе в систему, сторож, последней — запись.
 * С этого мига обрыв в любом месте возвращает прежнюю версию. log — строка о том, что не вышло.
 */
export async function openUpdateRecord(root, record, { log = () => {} } = {}) {
  const paths = updatePaths(root);
  rmSync(paths.code, { recursive: true, force: true });
  cpSync(CORE_DIR, join(paths.code, "console-core"), { recursive: true });
  await flushTree(paths.code);
  writeFileDurable(paths.resume, 'const { resumeUpdate } = await import(new URL("code/console-core/update-recover.mjs", import.meta.url).href);\nprocess.exitCode = await resumeUpdate();\n');
  writeFileDurable(paths.shell, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(paths.resume)} "$@"\n`);
  // Без запуска при входе обновление всё равно защищено сторожем и значком программы.
  try { setLoginOnce({ root, node: process.execPath, script: paths.resume, shell: paths.shell }); } catch (error) { log(`login: ${error.message}`); }
  writeFileDurable(paths.record, `${JSON.stringify({ format: 1, ...record, node: process.execPath, at: new Date().toISOString() }, null, 2)}\n`);
  return startWatch(paths.resume, log);
}

/**
 * Сторож — отдельный процесс, который ждёт конца канала: канал закрывает и само обновление, когда
 * закончило, и система, когда его процесс убит. Запись к этому мигу на месте — значит, оборвалось.
 * → закрыть канал.
 */
function startWatch(resume, log) {
  // Своя папка — не папка программы: занятую папку Windows не даст ни убрать, ни переименовать.
  const child = spawn(process.execPath, [resume, "--watch"], { cwd: homedir(), detached: true, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  child.once("error", (error) => log(`watch: ${error.message}`));
  child.stdin.on("error", () => { /* сторож уже вышел */ });
  child.unref();
  child.stdin.unref?.();
  return () => child.stdin.end();
}

/** Закончить: новая версия целиком на месте — или прежняя целиком возвращена. */
export function closeUpdateRecord(root) {
  const { record, dir } = updatePaths(root);
  retryTransient(() => rmSync(record, { force: true }), { attempts: 20, stepMs: 50 });
  if (existsSync(dir)) flushDir(dir);
}

/**
 * Убрать всё, кроме записи незаконченного обновления и того, что ей нужно. Зовёт держатель замка —
 * перед тем, как его снять. Занятое (на Windows — программа, запущенная из прежних библиотек)
 * остаётся до следующего обновления.
 */
export function sweepUpdateDir(root) {
  const paths = updatePaths(root);
  if (!existsSync(paths.dir) || existsSync(paths.record)) return;
  try { clearLoginOnce({ root }); } catch { /* разовый запуск без записи ничего не делает */ }
  // Оборвётся и уборка — resume.mjs её повторит: он уходит после библиотек (самого большого), а его код — за ним.
  const last = [paths.resume, paths.shell, paths.code].map((path) => basename(path));
  const names = readdirSync(paths.dir).filter((name) => name !== ".gitignore" && !name.startsWith("lock"));
  for (const name of names.sort((a, b) => last.indexOf(a) - last.indexOf(b))) {
    try { rmSync(join(paths.dir, name), { recursive: true, force: true }); } catch { /* занято — уберёт следующее обновление */ }
  }
}

/** Снять замок и убрать пустую папку. */
export function leaveUpdateDir(root, release) {
  sweepUpdateDir(root);
  release();
  const { dir } = updatePaths(root);
  try {
    if (readdirSync(dir).join() !== ".gitignore") return;
    rmSync(join(dir, ".gitignore"));
    rmdirSync(dir);
  } catch { /* папку уже занял следующий запуск */ }
}

/** Текст отказа для человека — рядом с записью, до его показа. */
export const noteFailure = (root, text) => writeFileSync(join(updatePaths(root).dir, "failed.txt"), `${text}\n`);
