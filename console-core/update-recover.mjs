// Восстановление после обновления, которое оборвалось: пропало питание, убит процесс. Работает из копии
// (.liver-update/code, update-journal.mjs), потому что файлы самой программы могут быть от двух версий.
//
// Кто его запускает — кто первым окажется на месте; замок один, лишний запуск ничего не делает:
//   - сторож обновления — сразу, как его процесс умер (--watch);
//   - разовый запуск при входе в систему — после пропажи питания (platform/login-once.mjs);
//   - программа Liver — первым делом, до своих модулей (desktop/start.mjs, --open): на Windows она
//     держит файлы, которые надо вернуть, поэтому выходит и открывается отсюда снова;
//   - Liver.app и /usr/bin/liver — до самой программы;
//   - web-panel/open.mjs — автозапуск и запуск без окна.
// Обновление ещё идёт — ждём его конца, --wait — не дольше стольких мс.
// Обновление закончилось, но версия ещё на испытании — сторож остаётся ждать её подтверждения (update-trial.mjs);
// --trial — то же сразу.
//
//   resume.mjs [--watch | --trial] [--wait <мс>] [--wait-pid <pid>] [--open [аргументы программы]]
//
// Коды: 0 — целая версия на месте; 1 — вернуть не вышло; 3 (LIBS_LEFT) — код прежний целиком, но библиотеки
// держит другая программа: панель открывается и говорит об этом; 4 — обновление ещё идёт. Причина —
// последней строкой stderr и в failed.txt; запись остаётся, и следующий запуск начинает заново.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

import { gitReason, gitRunner } from "./git-exec.mjs";
import { electronBinary } from "./platform/desktop.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { noticeAfter } from "./platform/notice.mjs";
import { pidAlive } from "./platform/processes.mjs";
import { desktopAppEnv } from "./platform/programs.mjs";
import { LIBS_LEFT, RESUMED_ARG } from "./update-gate.mjs";
import { closeUpdateRecord, leaveUpdateDir, noteFailure, noteProblem, readUpdateRecord, recoveryLog, settleProblem, takeUpdateLock, updatePaths } from "./update-journal.mjs";
import { restorePrevious } from "./update-restore.mjs";
import { rejectVersion, watchTrial } from "./update-trial.mjs";

const BUSY = 4;
/** Обновление скачивает библиотеки до записи; под ней — минуты. */
const UPDATE_WAIT_MS = 20 * 60_000;
const PROGRAM_EXIT_MS = 30_000;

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

export async function waitFor(ready, timeoutMs, stepMs = 500) {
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

/** Открыть программу Liver этой папки; → 0 или 1 — не запустилась. */
export function openProgram(root, args = []) {
  const appDir = join(root, "desktop");
  const child = spawn(electronBinary(appDir), [appDir, ...args], { cwd: appDir, detached: true, stdio: "ignore", windowsHide: false, env: desktopAppEnv() });
  return new Promise((done) => {
    child.once("error", () => done(1));
    child.once("spawn", () => { child.unref(); done(0); });
  });
}

/** Сказать человеку в самой панели, что вернулась прежняя версия; о перенесённых правках уже сказано. */
function noteRestored(record, { moved, kept }) {
  if (record.reverted && !moved) {
    rejectVersion(record.home, record.to);
    noteProblem(record.home, "update.reverted", { current: record.current, tag: record.target });
  } else if (moved || kept.length) settleProblem(record.home);
  else noteProblem(record.home, "update.recovered", { current: record.current });
}

/** Весь запуск resume.mjs; → код выхода. watch — подмены испытания в тестах. */
export async function resumeUpdate({ root = ROOT_OF_COPY, argv = process.argv.slice(2), git, watch = {} } = {}) {
  const open = argv.indexOf("--open");
  const own = open < 0 ? argv : argv.slice(0, open);
  const number = (name, otherwise) => (own.includes(name) ? Number(own[own.indexOf(name) + 1]) : otherwise);
  const trial = () => watchTrial(root, { ...watch, restore: () => resumeLocked(root, { git, waitMs: UPDATE_WAIT_MS, waitPid: 0, quiet: true }) });
  if (own.includes("--trial")) return trial();
  if (own.includes("--watch")) {
    await updateOver();
    const paths = updatePaths(root);
    if (!existsSync(paths.record)) {
      if (existsSync(paths.trial)) return trial();
      if (!existsSync(paths.lock)) return 0; // обновление закончило само
    }
  }
  // Окно, которое нас запустило, ждёт этого слова и только тогда закрывается (desktop/start.mjs).
  if (process.connected) { process.send("ready"); process.disconnect(); }

  const { record, code } = await resumeLocked(root, { git, waitMs: number("--wait", UPDATE_WAIT_MS), waitPid: number("--wait-pid", 0), quiet: own.includes("--watch") || own.includes("--wait") });
  if (open < 0) return code;
  if (record) recoveryLog(record)("opening Liver");
  return (await openProgram(root, [...argv.slice(open + 1), RESUMED_ARG])) || code;
}

/** Возврат под замком. → { record, code, whole, done }: whole — код одной версии, панель можно запускать; done — что вернули мы. */
async function resumeLocked(root, { git, waitMs, waitPid, quiet }) {
  let record = null;
  let done = null;
  let hide = () => {};
  const fail = (code, text, detail) => {
    if (record) recoveryLog(record)(`error: ${detail}`);
    if (code !== BUSY) try { noteFailure(root, text); } catch { /* папка не пишется — причина в stderr */ }
    console.error(text);
    return { record, code, whole: code === LIBS_LEFT, done };
  };
  try {
    record = readUpdateRecord(root);
    // Программу открыли, а окна ещё нет — сказать, что Liver не завис (platform/notice.mjs).
    if (!quiet && record) hide = noticeAfter(record.texts.working);
    if (waitPid) await waitFor(() => !pidAlive(waitPid), PROGRAM_EXIT_MS, 100);
    // Записи нет — обновление закончило (или оборвалось, когда менять было ещё нечего): ждать некого,
    // а свободный замок значит, что после него осталось прибрать.
    const release = await waitFor(() => takeUpdateLock(root) ?? (existsSync(updatePaths(root).record) ? null : "done"), waitMs);
    if (!release) return fail(BUSY, record.texts.busy, "another update is still running");
    if (release !== "done") try {
      done = await recoverUpdate(root, git ? { git } : {});
      if (done) {
        recoveryLog(record)(`restored ${done.from} (update to ${done.to} ${record.reverted ? "did not work" : "was interrupted"})${done.moved ? "; the code was switched by hand, left as is" : ""}${done.kept.length ? `; changed files saved to ${done.keepDir}: ${done.kept.join(", ")}` : ""}`);
        // Версия уже возвращена: записка, которая не записалась, не мешает запустить панель.
        try { noteRestored(record, done); } catch (error) { recoveryLog(record)(`note: ${error.message}`); }
      }
    } finally { leaveUpdateDir(root, release); }
    return { record, code: 0, whole: true, done };
  } catch (error) {
    if (!record) return fail(1, gitReason(error), error.stack);
    if (error.noAccess) return fail(1, record.texts.access, error.stack);
    if (error.part === "libs") {
      noteProblem(record.home, "update.libs_left", { current: record.current });
      return fail(LIBS_LEFT, record.texts.failed.replace("{error}", () => gitReason(error)), error.stack);
    }
    return fail(1, record.texts.failed.replace("{error}", () => gitReason(error)), error.stack);
  } finally { hide(); }
}
