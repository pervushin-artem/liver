// Перезапуск панели после обновления (console-core/update.mjs) и по кнопке «Включить новую
// версию». Его запускает сервер перед выходом (web-panel/restart-launch.mjs). По шагам:
// 1. метка готовности (--ready <токен>): сервер выходит, только увидев её;
// 2. ждёт, пока прежний сервер выйдет (не вышел за 20 с — завершает его);
// 3. поднимает новый сервер через open.mjs — сразу, чтобы окно не ждало, пока остановится служба;
// 4. останавливает прежнюю фоновую службу (команда quit) и поднимает её с новым кодом;
// 5. программа Liver запускается ещё раз: уже открытая показывает окно и входит заново по
//    свежей ссылке (desktop/main.mjs, second-instance), закрытая на время обновления
//    (обновлялась сама программа) — открывается. Браузер не открывается.
// Агентов перезапуск службы не трогает.
//
// Каждый шаг и каждая ошибка — в журнале restart.log каталога консоли (рядом с service.log):
// вывода у помощника нет (запущен без окна и без stdio), и без журнала его сбой не виден.
// Модули панели грузятся уже после того, как журнал открыт: сломанный импорт тоже попадает туда.
//
//   node web-panel/restart.mjs [--wait-pid <pid>] [--ready <токен>] [--no-browser]
//   (--no-browser — не трогать окно)

import { appendFileSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { isMain } from "../console-core/platform/is-main.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Журнал больше этого — прежний уходит в restart.log.1.
const LOG_LIMIT = 256 * 1024;

export const restartLogName = "restart.log";

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

const detail = (error) => String(error?.stack || error?.message || error);

/** Журнал шагов: строка на шаг, время и pid. Не пишется — не мешает перезапуску. */
export function openRestartLog(file) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    if (statSync(file, { throwIfNoEntry: false })?.size > LOG_LIMIT) renameSync(file, `${file}.1`);
  } catch { /* без журнала, но перезапуск идёт */ }
  return (step, text = "") => {
    try { appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${step}${text ? `: ${text}` : ""}\n`, { mode: 0o600 }); } catch { /* диск */ }
  };
}

async function defaultDeps() {
  const core = await import("../console-core/index.mjs");
  const open = await import("./open.mjs");
  const { restartReadyFile } = await import("./restart-launch.mjs");
  return {
    readFleetStatus: core.readFleetStatus, enqueueCommand: core.enqueueCommand, waitForCommandResult: core.waitForCommandResult,
    ensureSupervisor: core.ensureSupervisor, openPanel: open.openPanel,
    desktopAppInstalled: open.desktopAppInstalled, openDesktopApp: open.openDesktopApp, readyFile: restartReadyFile,
  };
}

/**
 * Весь перезапуск. Возвращает true — сервер поднят; false — нет (причина в журнале).
 * deps — для проверок: подставные шаги вместо настоящих.
 */
export async function runRestart({ env = process.env, argv = process.argv, log, deps, serverWaitMs = 30_000, killWaitMs = 20_000 } = {}) {
  const arg = (name) => { const i = argv.indexOf(name); return i > 0 ? argv[i + 1] : null; };
  log("start", `node ${process.version}, ${process.platform}, args ${JSON.stringify(argv.slice(2))}`);
  let d;
  try { d = deps ?? await defaultDeps(); } catch (error) { log("error: modules", detail(error)); return false; }

  const token = arg("--ready");
  if (token) {
    try {
      const file = d.readyFile(env);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ token, pid: process.pid }), { mode: 0o600 });
      log("ready");
    } catch (error) { log("error: ready mark", detail(error)); }
  }

  const pid = Number(arg("--wait-pid"));
  if (Number.isInteger(pid) && pid > 0) {
    const deadline = Date.now() + killWaitMs;
    while (alive(pid) && Date.now() < deadline) await sleep(200);
    if (alive(pid)) {
      // Прежний сервер держит порт: новый не поднялся бы, окно осталось бы на старом коде.
      log("old server still running, stopping it", String(pid));
      try { process.kill(pid); } catch (error) { log("error: stop old server", detail(error)); }
      for (let i = 0; i < 25 && alive(pid); i++) await sleep(200);
    }
    log("old server gone", String(pid));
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

  try {
    if (d.readFleetStatus(env).running) {
      const id = d.enqueueCommand(env, { action: "quit" });
      log("service: quit sent");
      await d.waitForCommandResult(env, id, { timeoutMs: 15_000 });
      for (let i = 0; i < 60 && d.readFleetStatus(env).running; i++) await sleep(500);
      log(d.readFleetStatus(env).running ? "service: still running" : "service: stopped");
    } else log("service: was not running");
  } catch (error) { log("error: service quit", detail(error)); }
  if (up) {
    try { log("service", String(await d.ensureSupervisor({ env }))); } catch (error) { log("error: service start", detail(error)); }
  }

  if (!argv.includes("--no-browser")) {
    try {
      if (d.desktopAppInstalled()) { d.openDesktopApp({ env }); log("app opened"); }
    } catch (error) { log("error: app", detail(error)); }
  }
  log(up ? "done" : "failed: server not started");
  return up;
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
