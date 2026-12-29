// Перезапуск панели после обновления (console-core/update.mjs) и по кнопке «Включить новую
// версию». Его запускает сервер перед выходом (web-panel/restart-launch.mjs). По шагам:
// 1. замок runtime/restart.lock: помощник один за раз (второй выходит, ничего не тронув);
// 2. метка готовности (--ready <токен>): сервер выходит, только увидев её;
// 3. ждёт, пока прежний сервер выйдет; не вышел за 20 с — сервер отказался от перезапуска
//    (помощник опоздал), и помощник выходит, ничего не тронув: работающий сервер не убивается;
// 4. поднимает новый сервер через open.mjs — сразу, чтобы окно не ждало, пока остановится служба;
// 5. только если новый сервер поднялся — останавливает прежнюю фоновую службу (команда quit) и
//    поднимает её с новым кодом; не поднялся — прежняя служба работает дальше;
// 6. программа Liver запускается ещё раз: уже открытая показывает окно и входит заново по
//    свежей ссылке (desktop/main.mjs, second-instance), закрытая на время обновления
//    (обновлялась сама программа) — открывается. Браузер не открывается.
// Агентов перезапуск службы не трогает.
//
// Windows, права администратора (console-core/elevation.mjs): помощник наследует права
// сервера. Нужны другие (выключатель включили, а панель без прав, или выключили, а она с
// ними) — шаги 4–6 делает задача Планировщика заданий: помощник закрывает окно Liver
// (иначе новое стало бы его второй копией), останавливает службу и запускает задачу;
// программа задачи поднимает сервер и службу со своими правами. Сервер не встал за срок —
// как обычно, без задачи, и окно — с VIA_TASK_ARG (не уходить в задачу снова).
//
// Каждый шаг и каждая ошибка — в журнале restart.log каталога консоли (рядом с service.log):
// вывода у помощника нет (запущен без окна и без stdio), и без журнала его сбой не виден.
// Модули панели грузятся уже после того, как журнал открыт: сломанный импорт тоже попадает туда.
//
//   node web-panel/restart.mjs [--wait-pid <pid>] [--ready <токен>] [--no-browser]
//   (--no-browser — не трогать окно)

import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { isMain } from "../console-core/platform/is-main.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Журнал больше этого — прежний уходит в restart.log.1.
const LOG_LIMIT = 256 * 1024;
// Замок старше этого — от упавшего помощника, даже если его pid достался другому процессу.
const LOCK_STALE_MS = 10 * 60_000;

export const restartLogName = "restart.log";

const detail = (error) => String(error?.stack || error?.message || error);

/**
 * Замок «помощник один за раз». true — взят; false — работает другой помощник (живой pid,
 * замок свежий). Замок упавшего помощника берётся заново.
 */
export function takeRestartLock(file, { now = Date.now(), isAlive = pidAlive } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const body = JSON.stringify({ pid: process.pid, at: now });
  try { writeFileSync(file, body, { flag: "wx", mode: 0o600 }); return true; } catch (error) { if (error.code !== "EEXIST") throw error; }
  let held = null;
  try { held = JSON.parse(readFileSync(file, "utf8")); } catch { held = null; }
  if (held && held.pid !== process.pid && isAlive(held.pid) && now - Number(held.at) < LOCK_STALE_MS) return false;
  writeFileSync(file, body, { mode: 0o600 });
  return true;
}

/** Снять свой замок (чужой — не трогать). */
export function releaseRestartLock(file) {
  try { if (JSON.parse(readFileSync(file, "utf8")).pid === process.pid) rmSync(file, { force: true }); } catch { /* нет замка */ }
}

/**
 * Журнал шагов: строка на шаг, время и pid. Не пишется — не мешает перезапуску.
 * Больше LOG_LIMIT — уходит в `.1`: при открытии и перед каждой записью, так что журнал
 * долго работающего сервера (server.log) тоже не растёт без предела. `repeatMs` — та же
 * строка (шаг и текст) в пределах окна не пишется снова: обработчик, который падает на
 * каждом опросе страницы, иначе заполнил бы журнал одной ошибкой.
 */
export function openRestartLog(file, { repeatMs = 0, now = Date.now } = {}) {
  const rotate = () => {
    if (statSync(file, { throwIfNoEntry: false })?.size > LOG_LIMIT) renameSync(file, `${file}.1`);
  };
  try {
    mkdirSync(dirname(file), { recursive: true });
    rotate();
  } catch { /* без журнала, но перезапуск идёт */ }
  const lastWritten = new Map(); // «шаг\0текст» -> время записи
  return (step, text = "") => {
    if (repeatMs > 0) {
      const at = now();
      const key = `${step}\0${text}`;
      if (at - (lastWritten.get(key) ?? -Infinity) < repeatMs) return;
      if (lastWritten.size >= 100) for (const [k, t] of lastWritten) if (at - t >= repeatMs) lastWritten.delete(k);
      if (lastWritten.size >= 100) lastWritten.clear();
      lastWritten.set(key, at);
    }
    try { rotate(); } catch { /* занят — пишем в прежний */ }
    try { appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${step}${text ? `: ${text}` : ""}\n`, { mode: 0o600 }); } catch { /* диск */ }
  };
}

async function defaultDeps() {
  const core = await import("../console-core/index.mjs");
  const open = await import("./open.mjs");
  const { restartReadyFile } = await import("./restart-launch.mjs");
  const elevation = await import("../console-core/elevation.mjs");
  return {
    readFleetStatus: core.readFleetStatus, enqueueCommand: core.enqueueCommand, waitForCommandResult: core.waitForCommandResult,
    ensureSupervisor: core.ensureSupervisor, openPanel: open.openPanel, panelRunning: open.panelRunning,
    desktopAppInstalled: open.desktopAppInstalled, openDesktopApp: open.openDesktopApp, readyFile: restartReadyFile,
    relaunchTarget: (env) => elevation.relaunchTarget({ appDir: open.DESKTOP_DIR, env }),
    runTask: elevation.runTask, viaTaskArg: elevation.VIA_TASK_ARG, closeDesktopApp: open.closeDesktopWindow,
  };
}

/**
 * Весь перезапуск. Возвращает true — сервер поднят; false — нет (причина в журнале).
 * deps — для проверок: подставные шаги вместо настоящих.
 */
export async function runRestart({ env = process.env, argv = process.argv, log, deps, serverWaitMs = 30_000, exitWaitMs = 20_000 } = {}) {
  log("start", `node ${process.version}, ${process.platform}, args ${JSON.stringify(argv.slice(2))}`);
  let d;
  try { d = deps ?? await defaultDeps(); } catch (error) { log("error: modules", detail(error)); return false; }
  const lock = join(dirname(d.readyFile(env)), "restart.lock");
  try {
    if (!takeRestartLock(lock)) { log("another restart is running, leaving"); return false; }
  } catch (error) { log("error: lock", detail(error)); return false; }
  try { return await restartSteps({ env, argv, log, d, serverWaitMs, exitWaitMs }); } finally { releaseRestartLock(lock); }
}

async function restartSteps({ env, argv, log, d, serverWaitMs, exitWaitMs }) {
  const arg = (name) => { const i = argv.indexOf(name); return i > 0 ? argv[i + 1] : null; };

  const token = arg("--ready");
  if (token) {
    try {
      const file = d.readyFile(env);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ token, pid: process.pid }), { mode: 0o600 });
      log("ready");
    } catch (error) { log("error: ready mark", detail(error)); }
  }

  // Через задачу или нет — решается до ожидания: окно закрывается сразу, пока его сторож
  // (desktop/server-watch.mjs) не поднял сервер сам с прежними правами.
  const withWindow = !argv.includes("--no-browser");
  let viaTask = null;
  if (withWindow && d.relaunchTarget) {
    try { viaTask = d.relaunchTarget(env); } catch (error) { log("error: elevation", detail(error)); }
  }
  if (viaTask) {
    log("via task", viaTask);
    try {
      const { left } = await d.closeDesktopApp();
      log(left.length ? "app still running" : "app closed", left.join(", "));
      // Окно не закрылось — оно держит замок одной копии, и окно задачи сразу вышло бы:
      // перезапуск как раньше, без задачи (права — со следующим запуском).
      if (left.length) { viaTask = null; log("via task: skipped, the window is still open"); }
    } catch (error) { viaTask = null; log("error: app close", detail(error)); }
  }

  const pid = Number(arg("--wait-pid"));
  if (Number.isInteger(pid) && pid > 0) {
    const deadline = Date.now() + exitWaitMs;
    while (pidAlive(pid) && Date.now() < deadline) await sleep(200);
    // Сервер не вышел — он не дождался этого помощника и отказался от перезапуска: работающую
    // панель не трогаем.
    if (pidAlive(pid)) { log("old server still running: restart cancelled", String(pid)); return false; }
    log("old server gone", String(pid));
  }

  if (viaTask) {
    await stopService({ env, log, d });
    if (await startViaTask(viaTask, { env, log, d, serverWaitMs })) { log("done"); return true; }
    log("via task: no server, starting without the task");
  }

  let up = false;
  for (let attempt = 1; attempt <= 2 && !up; attempt++) {
    try {
      await d.openPanel({ env, supervise: false, openBrowser: false, waitMs: serverWaitMs });
      up = true;
      log("server up");
    } catch (error) {
      log(`error: server start (attempt ${attempt})`, detail(error));
      if (attempt === 1) await sleep(2000);
    }
  }

  // Новый сервер не поднялся — прежняя служба остаётся: без неё агентами не управлял бы никто.
  if (!up) log("service: left running (no new server)");
  else await stopService({ env, log, d });
  if (up) {
    try { log("service", String(await d.ensureSupervisor({ env }))); } catch (error) { log("error: service start", detail(error)); }
  }

  if (withWindow) {
    try {
      // После неудачи с задачей — окно без неё: иначе оно снова ушло бы в ту же задачу.
      if (d.desktopAppInstalled()) { d.openDesktopApp({ env, args: viaTask ? [d.viaTaskArg] : [] }); log("app opened"); }
    } catch (error) { log("error: app", detail(error)); }
  }
  log(up ? "done" : "failed: server not started");
  return up;
}

/** Остановить прежнюю фоновую службу (команда quit) и дождаться её выхода. */
async function stopService({ env, log, d }) {
  try {
    if (d.readFleetStatus(env).running) {
      const id = d.enqueueCommand(env, { action: "quit" });
      log("service: quit sent");
      await d.waitForCommandResult(env, id, { timeoutMs: 15_000 });
      for (let i = 0; i < 60 && d.readFleetStatus(env).running; i++) await sleep(500);
      log(d.readFleetStatus(env).running ? "service: still running" : "service: stopped");
    } else log("service: was not running");
  } catch (error) { log("error: service quit", detail(error)); }
}

/** Запустить задачу и дождаться сервера, который поднимет её программа. true — поднялся. */
async function startViaTask(name, { env, log, d, serverWaitMs }) {
  try {
    if (!d.runTask(name)) { log("error: task did not start", name); return false; }
  } catch (error) { log("error: task", detail(error)); return false; }
  log("task started", name);
  const deadline = Date.now() + serverWaitMs;
  while (Date.now() < deadline) {
    try { if (await d.panelRunning({ env })) { log("server up (task)"); return true; } } catch (error) { log("error: probe", detail(error)); }
    await sleep(500);
  }
  return false;
}

if (isMain(import.meta.url)) {
  let log = () => {};
  try {
    const { consoleHome } = await import("../console-core/paths.mjs");
    log = openRestartLog(join(consoleHome(process.env), restartLogName));
  } catch (error) {
    log = openRestartLog(join(tmpdir(), "liver-restart.log"));
    log("error: console home", detail(error));
  }
  process.on("uncaughtException", (error) => { log("error: uncaught", detail(error)); process.exit(1); });
  process.on("unhandledRejection", (error) => { log("error: unhandled", detail(error)); process.exit(1); });
  const ok = await runRestart({ log });
  process.exit(ok ? 0 : 1);
}
