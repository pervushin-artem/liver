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
//   trial.json      — та же запись, когда новая версия уже стоит, но ещё не подтвердила, что работает
//                     (update-trial.mjs): пока она есть, прежние библиотеки и code/ не убираются;
//   lock            — замок: держит обновление, пока идёт, испытание новой версии и восстановление.
// Что сказать человеку в самой панели — update-problem.json каталога панели (noteProblem).
//
// Кто запускает восстановление — в update-recover.mjs. Имена update.json, resume.mjs, resume.sh и поле
// node — договор с update-gate.mjs, Liver.app и /usr/bin/liver: они бывают от другой версии.

import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { cpSync, existsSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { flushDir, flushTree, writeFileDurable } from "./disk-flush.mjs";
import { tryFileLock } from "./file-lock.mjs";
import { readJsonOrDefault, readJsonState, retryTransient, writeFileAtomic } from "./fsutil.mjs";
import { appendLog } from "./log-file.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { clearLoginOnce, setLoginOnce } from "./platform/login-once.mjs";
import { bornAs, ownBirth, pidAlive, processIdentity } from "./platform/processes.mjs";
import { longLivedNode } from "./platform/programs.mjs";
import { resumeEnv } from "./update-gate.mjs";

const CORE_DIR = dirname(fileURLToPath(import.meta.url));
/** Замок, в который владелец не успел записать себя (упал между созданием и записью). */
const LOCK_STALE_MS = 60_000;
/** Замок прежней версии, без отметки запуска: процесс моложе его больше чем на столько — не владелец. */
const REUSED_PID_MS = 60_000;
/** Узнанного владельца помнить столько: он мог закончить, а номер — тут же достаться другой программе. */
const OWNER_KNOWN_MS = 10_000;
/** «Не узнали» — столько: система занята, и спрашивать её на каждой попытке взять замок — только занимать дальше. */
const OWNER_UNKNOWN_MS = 3_000;

export function updatePaths(root) {
  const dir = join(root, ".liver-update");
  return { dir, record: join(dir, "update.json"), trial: join(dir, "trial.json"), lock: join(dir, "lock"), code: join(dir, "code"), resume: join(dir, "resume.mjs"), shell: join(dir, "resume.sh") };
}

/** Запись незаконченного обновления или null. Не читается (занята) — исключение: «не знаю» — не «нет». */
export const readUpdateRecord = (root) => readJsonState(updatePaths(root).record, { valid: (r) => typeof r?.from === "string" && typeof r.to === "string" && Array.isArray(r.parts) });

/** «pid время» замка → { owner, at }: его ли это процесс, null — не узнали. Ждущий спрашивает раз за разом, а на Windows это PowerShell. */
const owners = new Map();

function olderThanLock(pid, at) {
  const created = processIdentity(pid)?.created;
  return Number.isFinite(created) ? created - Date.parse(at) <= REUSED_PID_MS : null;
}
const askOwner = (pid, { at, born }) => (born ? bornAs(pid, born) : olderThanLock(pid, at));

/**
 * Жив ли владелец замка: его номер мог достаться другой программе (Windows раздаёт освободившиеся
 * сразу), поэтому сверяется и его запуск (bornAs). Не узнали, он ли это, — «жив», но вскоре спросим снова.
 * Для tryFileLock с ownerOnly.
 */
export function lockOwnerAlive(pid, { at, born }, isOwner = askOwner) {
  if (!pidAlive(pid)) return false;
  const key = `${pid} ${at}`;
  const known = owners.get(key);
  if (known?.owner === false) return false;
  if (known && Date.now() - known.at < (known.owner ? OWNER_KNOWN_MS : OWNER_UNKNOWN_MS)) return true;
  const owner = isOwner(pid, { at, born });
  owners.set(key, { owner, at: Date.now() });
  return owner ?? pidAlive(pid); // процесс мог кончиться, пока о нём спрашивали
}

/**
 * Замок обновления: null — занят; иначе функция, которая его снимает. Живого владельца
 * не снимает и возраст: ноутбук мог уснуть посреди обновления. В папку нельзя писать (программу
 * обновлял другой пользователь) — исключение с noAccess, а не «занят».
 */
export function takeUpdateLock(root) {
  const { dir, lock } = updatePaths(root);
  try {
    const release = tryFileLock(lock, { staleMs: LOCK_STALE_MS, alive: lockOwnerAlive, ownerOnly: true });
    // Windows отвечает «нет доступа» и на занятый замок, и на папку без прав: различает проба.
    if (!release) writeProbe(dir);
    return release;
  } catch (error) {
    if (error?.code === "ENOENT") return null; // владелец в этот миг закончил и убрал папку: спросить ещё раз
    throw ["EACCES", "EPERM", "EROFS"].includes(error?.code) ? Object.assign(error, { noAccess: true }) : error;
  }
}

const PROBE = "lock.probe-";
function writeProbe(dir) {
  const file = join(dir, `${PROBE}${process.pid}`);
  retryTransient(() => writeFileSync(file, ""), { attempts: 10, stepMs: 30 });
  rmSync(file, { force: true });
}

const shQuote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

/** Новый номер обновления: папка библиотек у каждого своя, остаток прошлого с ней не спутать. */
export const newUpdateId = () => randomBytes(4).toString("hex");

export const libsDir = (root, id) => join(updatePaths(root).dir, `libs-${id}`);

/** Что копируется рядом с кодом ядра: без словарей и их движка (i18n.mjs) оно не загрузится. */
const CORE_NEEDS = ["locales", join("web-panel", "public", "i18n.js")];

/** Папка .liver-update, которую git не показывает изменением. */
export function openUpdateDir(root) {
  writeFileDurable(join(updatePaths(root).dir, ".gitignore"), "*\n");
}

/**
 * Начать: копия кода восстановления, запуск при входе в систему, сторож, последней — запись.
 * С этого мига обрыв в любом месте возвращает прежнюю версию. log — строка о том, что не вышло; node —
 * чем выполнять восстановление: { program, electron } (longLivedNode).
 */
export async function openUpdateRecord(root, record, { log = () => {}, node = longLivedNode() } = {}) {
  const paths = updatePaths(root);
  rmSync(paths.code, { recursive: true, force: true });
  cpSync(CORE_DIR, join(paths.code, "console-core"), { recursive: true });
  for (const path of CORE_NEEDS) cpSync(join(CORE_DIR, "..", path), join(paths.code, path), { recursive: true });
  await flushTree(paths.code);
  writeFileDurable(paths.resume, 'const { resumeUpdate } = await import(new URL("code/console-core/update-recover.mjs", import.meta.url).href);\nprocess.exitCode = await resumeUpdate();\n');
  writeFileDurable(paths.shell, `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec ${shQuote(node.program)} ${shQuote(paths.resume)} "$@"\n`);
  // Без запуска при входе обновление всё равно защищено сторожем и значком программы.
  try { setLoginOnce({ root, node: node.program, electron: node.electron, script: paths.resume, shell: paths.shell }); } catch (error) { log(`login: ${error.message}`); }
  writeFileDurable(paths.record, `${JSON.stringify({ format: 1, ...record, applier: { pid: process.pid, born: ownBirth() }, node: node.program, at: new Date().toISOString() }, null, 2)}\n`);
  return startWatch(node.program, paths.resume, log);
}

/**
 * Сторож — отдельный процесс, который ждёт конца канала: канал закрывает и само обновление, когда
 * закончило, и система, когда его процесс убит. Запись к этому мигу на месте — значит, оборвалось.
 * → закрыть канал.
 */
function startWatch(program, resume, log) {
  // Своя папка — не папка программы: занятую папку Windows не даст ни убрать, ни переименовать.
  const child = spawn(program, [resume, "--watch"], { cwd: homedir(), detached: true, stdio: ["pipe", "ignore", "ignore"], windowsHide: true, env: resumeEnv() });
  child.once("error", (error) => log(`watch: ${error.message}`));
  child.stdin.on("error", () => { /* сторож уже вышел */ });
  child.unref();
  child.stdin.unref?.();
  return () => child.stdin.end();
}

const problemFile = (home) => join(home, "update-problem.json");
/** Куда перенесены правки человека: помнится, пока он сам не нажал «Понятно». */
const KEPT = "update.recovered_kept";

/** Что сказать человеку в панели (server-update.mjs): [{ key, params, at }], key — ключ словаря. */
export function readProblems(home) {
  const list = readJsonOrDefault(problemFile(home));
  return Array.isArray(list) ? list.filter((problem) => typeof problem?.key === "string") : [];
}
function writeProblems(home, list) {
  try {
    if (list.length) writeFileAtomic(problemFile(home), `${JSON.stringify(list, null, 2)}\n`);
    else rmSync(problemFile(home), { force: true });
  } catch { /* записка не важнее самого возврата: он уже сделан или идёт */ }
}
const keptNotes = (home) => readProblems(home).filter(({ key }) => key === KEPT);
export const noteProblem = (home, key, params = {}) => writeProblems(home, [...keptNotes(home), { key, params, at: new Date().toISOString() }]);
export const noteKept = (home, params) => noteProblem(home, KEPT, params);
/** Всё наладилось: говорить осталось только о перенесённых правках. */
export const settleProblem = (home) => writeProblems(home, keptNotes(home));
export const dismissProblems = (home) => writeProblems(home, []);

/** Журнал того, что сделано с обновлением уже без него: update-recovery.log каталога панели. */
export const recoveryLog = (record) => (line) => {
  try { appendLog(join(record.home, "update-recovery.log"), `${new Date().toISOString()} [${process.pid}] ${line}\n`); } catch { /* без журнала, но программа возвращается */ }
};

/** Закончить: новая версия целиком на месте — или прежняя целиком возвращена. Испытание — первым: запись важнее. */
export function closeUpdateRecord(root) {
  const { record, trial, dir } = updatePaths(root);
  for (const file of [trial, record]) retryTransient(() => rmSync(file, { force: true }), { attempts: 20, stepMs: 50 });
  if (existsSync(dir)) flushDir(dir);
}

/**
 * Убрать всё, кроме записи незаконченного обновления или испытания и того, что им нужно. Зовёт держатель замка —
 * перед тем, как его снять. Занятое (на Windows — программа, запущенная из прежних библиотек)
 * остаётся до следующего обновления.
 */
export function sweepUpdateDir(root) {
  const paths = updatePaths(root);
  if (!existsSync(paths.dir) || existsSync(paths.record) || existsSync(paths.trial)) return;
  try { clearLoginOnce({ root }); } catch { /* разовый запуск без записи ничего не делает */ }
  // Оборвётся и уборка — resume.mjs её повторит: он уходит после библиотек (самого большого), а его код — за ним.
  const last = [paths.resume, paths.shell, paths.code].map((path) => basename(path));
  const names = readdirSync(paths.dir).filter((name) => name !== ".gitignore" && (!name.startsWith("lock") || name.startsWith(PROBE)));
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
    if (readdirSync(dir).some((name) => name !== ".gitignore")) return;
    rmSync(join(dir, ".gitignore"), { force: true });
    rmdirSync(dir);
  } catch { /* папку уже занял следующий запуск */ }
}

/** Текст отказа для человека — рядом с записью: его покажет desktop/start.mjs, если сама программа не загрузится. */
export const noteFailure = (root, text) => writeFileSync(join(updatePaths(root).dir, "failed.txt"), `${text}\n`);
