// Восстановление после обновления, которое оборвалось: пропало питание, убит процесс. Работает из копии
// (.liver-update/code, update-journal.mjs), потому что файлы самой программы могут быть от двух версий.
//
// Кто его запускает — кто первым окажется на месте; замок один, лишний запуск ничего не делает:
//   - сторож обновления — сразу, как его процесс умер (--watch);
//   - разовый запуск при входе в систему — после пропажи питания (platform/login-once.mjs);
//   - программа Liver — первым делом, до своих модулей (desktop/start.mjs, --open): на Windows она
//     держит файлы, которые надо вернуть, поэтому выходит и открывается отсюда снова;
//   - Liver.app и /usr/bin/liver — до самой программы;
//   - web-panel/open.mjs и install/start-panel.ps1 (автозапуск, файлы запуска Windows).
// Обновление ещё идёт — ждём его конца.
//
//   resume.mjs [--watch] [--wait-pid <pid>] [--open [аргументы программы]]
//
// Не вышло — код 1, причина последней строкой stderr и в failed.txt; запись остаётся, и следующий запуск
// начинает заново.

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

import { gitReason, gitRunner } from "./git-exec.mjs";
import { electronBinary } from "./platform/desktop.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { pidAlive } from "./platform/processes.mjs";
import { desktopAppEnv, nodeChildEnv } from "./platform/programs.mjs";
import { closeUpdateRecord, leaveUpdateDir, noteFailure, readUpdateRecord, takeUpdateLock, updatePaths } from "./update-journal.mjs";
import { restorePrevious } from "./update-restore.mjs";

/** Программу или панель уже запускали после восстановления: второй раз не пробуют — иначе круг. */
export const RESUMED_ARG = "--liver-update-resumed";
/** Обновление скачивает библиотеки до записи; под ней — минуты. */
const UPDATE_WAIT_MS = 20 * 60_000;
const PROGRAM_EXIT_MS = 30_000;
const LOG_LIMIT = 256 * 1024;

const here = dirname(fileURLToPath(import.meta.url));
/** Папка программы: этот файл — в .liver-update/code/console-core. */
const ROOT_OF_COPY = join(here, "..", "..", "..");

const keepDirOf = (record) => join(record.home, "update-kept", new Date().toISOString().replace(/[:.]/g, "-"));

/**
 * Привести программу в рабочее состояние, если обновление оборвалось. Зовёт держатель замка.
 * → null — нечего; иначе { from, to, moved, kept, keepDir }. Не вышло — исключение, запись остаётся.
 */
export async function recoverUpdate(root, { git = gitRunner(root) } = {}) {
  const record = readUpdateRecord(root);
  if (!record) return null;
  const keepDir = keepDirOf(record);
  const result = await restorePrevious({ root, git, record, keepDir });
  closeUpdateRecord(root);
  return { from: record.from, to: record.to, keepDir, ...result };
}

function recoveryLog(record) {
  const file = join(record.home, "update-recovery.log");
  return (line) => {
    try {
      mkdirSync(record.home, { recursive: true });
      if (statSync(file, { throwIfNoEntry: false })?.size > LOG_LIMIT) rmSync(file);
      appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${line}\n`, { mode: 0o600 });
    } catch { /* без журнала, но программа возвращается */ }
  };
}

async function waitFor(ready, timeoutMs, stepMs = 500) {
  for (const deadline = Date.now() + timeoutMs; ;) {
    const got = ready();
    if (got || Date.now() > deadline) return got;
    await sleep(stepMs);
  }
}

/** Дождаться, пока обновление отпустит канал: закончило или его процесса больше нет. */
const updateOver = () => new Promise((done) => {
  process.stdin.on("error", done).on("end", done).on("close", done).resume();
});

function openProgram(root, args) {
  const appDir = join(root, "desktop");
  const child = spawn(electronBinary(appDir), [appDir, ...args, RESUMED_ARG], { cwd: appDir, detached: true, stdio: "ignore", windowsHide: false, env: desktopAppEnv() });
  return new Promise((done) => {
    child.once("error", () => done(1));
    child.once("spawn", () => { child.unref(); done(0); });
  });
}

/** Весь запуск resume.mjs; → код выхода. */
export async function resumeUpdate({ root = ROOT_OF_COPY, argv = process.argv.slice(2), git } = {}) {
  const open = argv.indexOf("--open");
  const own = open < 0 ? argv : argv.slice(0, open);
  if (own.includes("--watch")) {
    await updateOver();
    const { record, lock } = updatePaths(root);
    if (!existsSync(record) && !existsSync(lock)) return 0; // обновление закончило само
  }
  const waitPid = own.includes("--wait-pid") ? Number(own[own.indexOf("--wait-pid") + 1]) : 0;
  if (waitPid) await waitFor(() => !pidAlive(waitPid), PROGRAM_EXIT_MS, 100);

  let code = 0;
  let record = null;
  try {
    record = readUpdateRecord(root);
    // Записи нет — обновление закончило (или оборвалось, когда менять было ещё нечего): ждать некого,
    // а свободный замок значит, что после него осталось прибрать.
    const release = await waitFor(() => takeUpdateLock(root) ?? (existsSync(updatePaths(root).record) ? null : "done"), UPDATE_WAIT_MS);
    if (!release) throw new Error("another update is still running");
    if (release !== "done") try {
      const done = await recoverUpdate(root, git ? { git } : {});
      if (done) recoveryLog(record)(`restored ${done.from} (update to ${done.to} was interrupted)${done.moved ? "; the code was switched by hand, left as is" : ""}${done.kept.length ? `; changed files saved to ${done.keepDir}: ${done.kept.join(", ")}` : ""}`);
    } finally { leaveUpdateDir(root, release); }
  } catch (error) {
    code = 1;
    const text = String(record?.failed ?? "{error}").replace("{error}", gitReason(error));
    if (record) recoveryLog(record)(`error: ${error.stack}`);
    try { noteFailure(root, text); } catch { /* папка не пишется — причина в stderr */ }
    console.error(text);
  }
  if (open >= 0) return (await openProgram(root, argv.slice(open + 1))) || code;
  return code;
}

/**
 * Для запуска панели (web-panel/open.mjs): обновление оборвалось — восстановить отдельным процессом и
 * запустить ту же команду заново: этот процесс уже загрузил модули, возможно, от двух версий.
 * → null — обрыва не было, продолжать; иначе код выхода, продолжать нельзя.
 */
export function resumeBeforeStart({ root = join(here, ".."), argv = process.argv } = {}) {
  const { record, resume } = updatePaths(root);
  if (argv.includes(RESUMED_ARG) || !existsSync(record)) return null;
  const run = (args, stdio) => spawnSync(process.execPath, args, { cwd: homedir(), encoding: "utf8", env: nodeChildEnv(), stdio, windowsHide: true });
  const done = run([resume], ["ignore", "ignore", "pipe"]);
  if (done.status !== 0) {
    console.error(String(done.stderr ?? "").trim().split(/\r?\n/).at(-1) || String(done.error?.message ?? done.signal));
    return 1;
  }
  return run([...argv.slice(1), RESUMED_ARG], "inherit").status ?? 1;
}
