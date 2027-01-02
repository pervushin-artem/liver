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
// Windows, права администратора (console-core/elevation.mjs): помощник наследует права сервера. Нужны
// другие (выключатель включили, а панель без прав, или выключили, а она с ними) — сервер и службу
// поднимает задача Планировщика заданий, её зовёт openPanel; прежнюю службу помощник останавливает до
// неё. Окну права не нужны, и перезапуск его не закрывает — кроме окна, которое ещё работает с правами
// администратора (его открыл код до нынешнего): оно закрывается и открывается обычным.
//
// Каждый шаг и каждая ошибка — в журнале restart.log каталога консоли (рядом с service.log):
// вывода у помощника нет (запущен без окна и без stdio), и без журнала его сбой не виден.
// Модули панели, и сам общий журнал тоже, грузятся уже после того, как журнал открыт: сломанный
// импорт попадает туда же. Поэтому вверху — только node: и is-main.mjs, у которого своих импортов нет.
//
//   node web-panel/restart.mjs [--wait-pid <pid>] [--ready <токен>] [--no-browser]
//   (--no-browser — не трогать окно)

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { isMain } from "../console-core/platform/is-main.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const restartLogName = "restart.log";

const detail = (error) => String(error?.stack || error?.message || error);

async function defaultDeps() {
  const core = await import("../console-core/index.mjs");
  const open = await import("./open-panel.mjs");
  const { restartReadyFile } = await import("./restart-launch.mjs");
  const elevation = await import("../console-core/elevation.mjs");
  const { closeElevatedWindow } = await import("./elevated-window.mjs");
  return {
    readFleetStatus: core.readFleetStatus, enqueueCommand: core.enqueueCommand, waitForCommandResult: core.waitForCommandResult,
    ensureSupervisor: core.ensureSupervisor, openPanel: open.openPanel,
    desktopAppInstalled: open.desktopAppInstalled, openDesktopApp: open.openDesktopApp, readyFile: restartReadyFile,
    relaunchTarget: (env) => elevation.relaunchTarget({ appDir: open.DESKTOP_DIR, env }),
    closeElevatedWindow,
  };
}

/**
 * Весь перезапуск. Возвращает true — сервер поднят; false — нет (причина в журнале).
 * deps — для проверок: подставные шаги вместо настоящих.
 */
export async function runRestart({ env = process.env, argv = process.argv, log, deps, serverWaitMs = 30_000, exitWaitMs = 20_000 } = {}) {
  log("start", `node ${process.version}, ${process.platform}, args ${JSON.stringify(argv.slice(2))}`);
  let d;
  try {
    const { takeRestartLock } = await import("./restart-launch.mjs");
    const { pidAlive } = await import("../console-core/platform/processes.mjs");
    d = { takeRestartLock, pidAlive, ...(deps ?? await defaultDeps()) };
  } catch (error) { log("error: modules", detail(error)); return false; }
  const lock = join(dirname(d.readyFile(env)), "restart.lock");
  let release;
  try {
    release = d.takeRestartLock(lock);
    if (!release) { log("another restart is running, leaving"); return false; }
  } catch (error) { log("error: lock", detail(error)); return false; }
  try { return await restartSteps({ env, argv, log, d, serverWaitMs, exitWaitMs }); } finally { release(); }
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

  const withWindow = !argv.includes("--no-browser");
  const pid = Number(arg("--wait-pid"));
  if (Number.isInteger(pid) && pid > 0) {
    const deadline = Date.now() + exitWaitMs;
    while (d.pidAlive(pid) && Date.now() < deadline) await sleep(200);
    // Сервер не вышел — он не дождался этого помощника и отказался от перезапуска: работающую
    // панель не трогаем.
    if (d.pidAlive(pid)) { log("old server still running: restart cancelled", String(pid)); return false; }
    log("old server gone", String(pid));
  }

  // Другие права — другая служба: прежняя мешала бы той, что поднимет задача.
  let viaTask = null;
  try { viaTask = d.relaunchTarget?.(env) ?? null; } catch (error) { log("error: elevation", detail(error)); }
  if (viaTask) {
    log("via task", viaTask);
    await stopService({ env, log, d });
  }

  let up = false;
  for (let attempt = 1; attempt <= 2 && !up; attempt++) {
    try {
      await d.openPanel({ env, supervise: Boolean(viaTask), openBrowser: false, waitMs: serverWaitMs, log: (line) => log("server", line) });
      up = true;
      log("server up");
    } catch (error) {
      log(`error: server start (attempt ${attempt})`, detail(error));
      if (attempt === 1) await sleep(2000);
    }
  }

  // Новый сервер не поднялся — прежняя служба остаётся: без неё агентами не управлял бы никто.
  if (!up) log("service: left running (no new server)");
  else if (!viaTask) await stopService({ env, log, d });
  if (up && !viaTask) {
    try { log("service", String(await d.ensureSupervisor({ env }))); } catch (error) { log("error: service start", detail(error)); }
  }

  if (withWindow) {
    try {
      if (d.desktopAppInstalled()) {
        try {
          const closed = await d.closeElevatedWindow?.({ env, log }) ?? [];
          if (closed.length) log("app with administrator rights closed", closed.join(", "));
        } catch (error) { log("error: app with administrator rights", detail(error)); } // окно открыть важнее
        d.openDesktopApp({ env });
        log("app opened");
      }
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

if (isMain(import.meta.url)) {
  let file = join(tmpdir(), "liver-restart.log");
  // Запись без модулей панели — пока общий журнал (restart-log.mjs) не загружен; строка та же.
  let log = (step, text = "") => {
    try { appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${step}${text ? `: ${text}` : ""}\n`, { mode: 0o600 }); } catch { /* журнал не пишется — перезапуск важнее */ }
  };
  process.on("uncaughtException", (error) => { log("error: uncaught", detail(error)); process.exit(1); });
  process.on("unhandledRejection", (error) => { log("error: unhandled", detail(error)); process.exit(1); });
  try {
    const { consoleHome } = await import("../console-core/paths.mjs");
    file = join(consoleHome(process.env), restartLogName);
  } catch (error) { log("error: console home", detail(error)); }
  try {
    const { openRestartLog } = await import("./restart-log.mjs");
    log = openRestartLog(file);
  } catch (error) { log("error: log module", detail(error)); }
  const ok = await runRestart({ log });
  process.exit(ok ? 0 : 1);
}
