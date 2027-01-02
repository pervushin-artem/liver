// Испытание поставленной версии. Самопроверка обновления (update.mjs) только загружает новый код: версия
// могла пройти её, а сервер панели или служба с ней не встать или упасть. Поэтому после включения новая версия
// подтверждает, что работает, а не подтвердила за срок — возвращается прежняя.
//
//   1. Версия на месте: запись update.json переименована в trial.json (beginTrial). Прежние библиотеки и копия
//      кода в .liver-update остаются.
//   2. Сторож обновления (update-recover.mjs, --watch) — прежний код из копии — держит замок обновления и ждёт.
//      Его не стало вместе с компьютером — его снова запускает следующий запуск панели (update-gate.mjs, --trial).
//   3. Новый сервер панели, проверив себя и службу (web-panel/server-trial.mjs), удаляет trial.json (acceptTrial):
//      это и есть «подтверждено». Сторож прибирает папку и выходит.
//   4. Срок вышел: запись снова становится update.json — с этого мига версия такая же оборванная, как после
//      пропажи питания, и вернёт прежнюю любой, кто первым окажется на месте. Сторож останавливает сервер и службу
//      новой версии, возвращает прежнюю, запускает её и пишет владельцу (owner-notice.mjs).
//
// Судить нечего, пока жив прежний сервер (перезапуск не начался) и когда панель остановил человек: испытание
// продолжит следующий запуск. Сон компьютера в срок не входит. Возвращённую версию автообновление больше не
// ставит (rejectedVersion); человек кнопкой — может.

import { spawn } from "node:child_process";
import { existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { enqueueCommand, readFleetStatus, waitForCommandResult } from "./agent-status.mjs";
import { closeDesktopApp } from "./desktop-app.mjs";
import { flushDir, writeFileDurable } from "./disk-flush.mjs";
import { readJsonOptional, readJsonOrDefault, retryTransient, writeFileAtomic } from "./fsutil.mjs";
import { activeStopMark, panelPort } from "./panel-stop-mark.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { endScripts } from "./platform/own-scripts.mjs";
import { nodeChildEnv } from "./platform/programs.mjs";
import { leaveUpdateDir, lockOwnerAlive, recoveryLog, takeUpdateLock, updatePaths } from "./update-journal.mjs";

/** Запуск сервера, остановка прежней службы и подъём новой на медленной машине — до трёх минут. */
const LIMIT_MS = 5 * 60_000;
/** Сколько ждать выхода прежнего сервера: дольше — перезапуска не было. */
const OLD_SERVER_MS = 10 * 60_000;
const STEP_MS = 1_000;
/** Между двумя взглядами прошло больше — компьютер спал. */
const AWAKE_STEP_MS = 5_000;
const LOCK_WAIT_MS = 5_000;
/** Метка «остановлена» держится дольше — остановил человек; меньше — её сейчас снимет идущий запуск панели. */
const STOPPED_MS = 15_000;
const QUIT_MS = 20_000;
const REJECTED_KEPT = 20;

/** Версия поставлена и ждёт подтверждения: её запись или null. Файл не прочитался (занят) — исключение: это не «нет». */
export function readTrial(root) {
  let trial;
  try { trial = retryTransient(() => readJsonOptional(updatePaths(root).trial), { attempts: 20, stepMs: 50 }); } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return typeof trial?.from === "string" && typeof trial.to === "string" ? trial : null;
}

/** Новая версия на месте целиком: обновление закончено, началось испытание. Одно переименование — обрыв не оставит середины. */
export function beginTrial(root) {
  const { dir, record, trial } = updatePaths(root);
  retryTransient(() => renameSync(record, trial), { attempts: 20, stepMs: 50 });
  flushDir(dir);
}

/** Версия подтвердила, что работает. Сторож жив — папку приберёт он, нет — мы. */
export function acceptTrial(root, home) {
  const { to } = readTrial(root) ?? {};
  retryTransient(() => rmSync(updatePaths(root).trial, { force: true }), { attempts: 20, stepMs: 50 });
  if (to && rejectedVersion(home, to)) writeRejected(home, readRejected(home).filter((sha) => sha !== to));
  let release = null;
  try { release = takeUpdateLock(root); } catch { /* папка закрыта для записи: приберёт следующее обновление */ }
  if (release) leaveUpdateDir(root, release);
}

const rejectedFile = (home) => join(home, "update-rejected.json");
const readRejected = (home) => {
  const list = readJsonOrDefault(rejectedFile(home));
  return Array.isArray(list) ? list.filter((sha) => typeof sha === "string") : [];
};
const writeRejected = (home, list) => writeFileAtomic(rejectedFile(home), `${JSON.stringify(list.slice(-REJECTED_KEPT), null, 2)}\n`);
/** Эта правка уже ставилась и не заработала: сама панель её больше не ставит. */
export const rejectedVersion = (home, sha) => readRejected(home).includes(sha);
export const rejectVersion = (home, sha) => writeRejected(home, [...readRejected(home).filter((other) => other !== sha), sha]);

/** Дождаться решения: true — срок вышел, версия не подтвердила себя; false — подтвердила или судить нечего. */
async function expired(root, { applier, at }, { limitMs, stepMs, stopped, stoppedMs, applierAlive = (own) => lockOwnerAlive(own.pid, { at, born: own.born }) }) {
  const file = updatePaths(root).trial;
  let waited = 0;
  let held = 0;
  let rest = 0;
  for (let last = Date.now(); ;) {
    if (!existsSync(file)) return false;
    const now = Date.now();
    const step = Math.min(now - last, Math.max(AWAKE_STEP_MS, stepMs));
    last = now;
    const off = stopped();
    rest = off ? rest + step : 0;
    if (off) { if (rest >= stoppedMs) return false; }
    else if (applier && applierAlive(applier)) { if ((held += step) >= OLD_SERVER_MS) return false; }
    else if ((waited += step) >= limitMs) return true;
    await sleep(stepMs);
  }
}

/** Файлы, которые выполняют сервер панели, её перезапуск и служба агентов. Агенты — отдельные процессы. */
const panelScripts = (root) => [["web-panel", "server.mjs"], ["web-panel", "restart.mjs"], ["console-core", "service", "service.mjs"], ["panel", "launch-all.ps1"]].map((path) => join(root, ...path));

/** Остановить панель этой папки: служба — своей командой, что осталось — процессами. */
async function stopPanel(root, { env, log, desktop }) {
  try {
    if (readFleetStatus(env).running) {
      await waitForCommandResult(env, enqueueCommand(env, { action: "quit" }), { timeoutMs: QUIT_MS });
      for (const deadline = Date.now() + QUIT_MS; readFleetStatus(env).running && Date.now() < deadline;) await sleep(500);
    }
  } catch (error) { log(`service quit: ${error.message}`); }
  if (desktop) {
    try { await closeDesktopApp({ appDir: join(root, "desktop") }); } catch (error) { log(`window: ${error.message}`); }
  }
  if (!await endScripts(panelScripts(root), { log })) log("panel processes are still running");
}

/** Выполнить файл возвращённой версии отдельным процессом; → когда он закончил или не запустился. */
const runOwn = (root, script, ...args) => new Promise((done) => {
  const child = spawn(process.execPath, [join(root, ...script), ...args], { cwd: root, detached: true, stdio: "ignore", windowsHide: true, env: nodeChildEnv() });
  child.once("error", done);
  child.once("exit", done);
});
const startPanel = (root) => runOwn(root, ["web-panel", "restart.mjs"]);
const tellOwner = (root, { current, target }) => runOwn(root, ["console-core", "owner-notice.mjs"], "update.reverted", JSON.stringify({ current, tag: target }));

/**
 * Ждать подтверждения и, если его нет, вернуть прежнюю версию. restore() — возврат под своим замком
 * (update-recover.mjs) → { code, done }. → код выхода: 0 — целая версия на месте. stop, start, tell — подмены в тестах.
 */
export async function watchTrial(root, { restore, limitMs = LIMIT_MS, stepMs = STEP_MS, stoppedMs = STOPPED_MS, applierAlive, stop = stopPanel, start = startPanel, tell = tellOwner }) {
  let release = null;
  // Обновление ещё снимает свой замок. Не освободился — испытание уже сторожит другой.
  for (const deadline = Date.now() + LOCK_WAIT_MS; ; await sleep(100)) {
    if (!existsSync(updatePaths(root).trial)) return 0; // уже решено: замок заново создал бы убранную папку
    if ((release = takeUpdateLock(root))) break;
    if (Date.now() > deadline) return 0;
  }
  let trial;
  let log;
  try {
    trial = readTrial(root);
    if (!trial) return 0;
    log = recoveryLog(trial);
    // Каталог панели — из записи: сторож работает из копии кода, и место по умолчанию у неё другое.
    const env = { ...process.env, AGENT_CONSOLE_HOME: trial.home };
    if (!await expired(root, trial, { limitMs, stepMs, stoppedMs, applierAlive, stopped: () => Boolean(activeStopMark(panelPort(env))) })) return 0;
    log(`${trial.to} did not confirm that it works, returning ${trial.from}`);
    // Сразу, а не после возврата: возврат может не закончиться с первого раза, и тогда автообновление поставило бы её снова.
    try { rejectVersion(trial.home, trial.to); } catch (error) { log(`update-rejected: ${error.message}`); }
    writeFileDurable(updatePaths(root).record, `${JSON.stringify({ ...trial, reverted: true }, null, 2)}\n`);
    await stop(root, { env, log, desktop: trial.parts.some(({ dir }) => dir === "desktop") });
  } finally { leaveUpdateDir(root, release); }
  const { code, whole, done } = await restore();
  // Код не вернулся — запускать нечего: следующий запуск панели попробует снова.
  if (!whole) return code;
  await start(root);
  log("the previous version is started");
  if (!done?.moved) await tell(root, trial);
  return code;
}
