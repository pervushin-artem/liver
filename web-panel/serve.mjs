// Панель на сервере без экрана: этот процесс держит systemd (serverUnit, console-core/platform/autostart.mjs).
// Сам он панель не выполняет, а следит за ней, как на компьютере — программа Liver: сервер или служба агентов
// пропали — поднимает их тем же open.mjs, что и всегда. Поэтому обновление, перезапуск и возврат версии здесь
// те же, что на компьютере, а обновление панели этот процесс не перезапускает.
//
//   systemctl --user stop    SIGTERM: остановить всё, с агентами (cli.mjs stop);
//   systemctl --user reload  SIGHUP: перезапустить сервер и службу, агентов не трогать (cli.mjs restart);
//   «Остановить» на странице или из Telegram — метка panel-stop-mark.mjs: выход с кодом 0, systemd не поднимает;
//   журнал — stdout: что случилось, а не каждая проверка.
//
// Первым всегда идёт open.mjs: оборванное обновление он вернёт до того, как загрузится остальной код. Поэтому
// статических импортов здесь — только node: и два мелких модуля platform/, а работа с панелью — дочерними процессами.

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { isMain } from "../console-core/platform/is-main.mjs";

const here = dirname(fileURLToPath(import.meta.url));
/** Пауза между неудачными запусками растёт: постоянная причина не забивает журнал. */
const RETRY_MS = 10_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Службы нет дольше — поднять: перезапуск и обновление панели меняют её сами и быстрее. */
const SERVICE_GONE_MS = 60_000;
const HUNG_MS = 10_000;

/** Скрипт панели отдельным процессом; → код выхода. Его слова — в журнал. */
const runScript = (name, ...args) => new Promise((done) => {
  const child = spawn(process.execPath, [join(here, name), ...args], { stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
  child.once("error", (error) => { console.error(error.message); done(1); });
  child.once("exit", (code) => done(code ?? 1));
});

/** Что нужно знать о панели: адрес, метка остановки, служба. Загружается после первого запуска. */
async function panelView(env = process.env) {
  const { SERVER_PROBE_MS, createServerWatch } = await import("../console-core/server-watch.mjs");
  const { activeStopMark, panelPort } = await import("../console-core/panel-stop-mark.mjs");
  const { readFleetStatus } = await import("../console-core/agent-status.mjs");
  const { endScripts } = await import("../console-core/platform/own-scripts.mjs");
  /** Принял соединение и молчит — завис; отказ в соединении — ещё запускается или его нет. */
  const hung = async () => {
    try { await fetch(`http://127.0.0.1:${panelPort(env)}/api/health`, { signal: AbortSignal.timeout(HUNG_MS) }); return false; } catch (error) { return error?.name === "TimeoutError"; }
  };
  return {
    stepMs: SERVER_PROBE_MS, createServerWatch,
    origin: () => `http://127.0.0.1:${panelPort(env)}`,
    stopReason: () => activeStopMark(panelPort(env))?.reason ?? null,
    endHung: async () => await hung() && endScripts([join(here, "server.mjs")]),
    serviceRuns: () => { const { running, reason } = readFleetStatus(env); return running || reason === "starting"; },
  };
}

/**
 * Держать панель, пока не остановят. → код выхода. run, view — подмены в тестах; signals — { stop, reload }:
 * сюда кладутся обработчики просьб.
 */
export async function servePanel({ run = runScript, view = panelView, signals, log = console.log, now = () => Date.now(), retryMs = RETRY_MS, serviceGoneMs = SERVICE_GONE_MS }) {
  let asked = null;      // "stop" | "reload"
  let wake = () => {};
  const ask = (what) => { if (asked !== "stop") asked = what; wake(); };
  signals.stop = () => ask("stop");
  signals.reload = () => ask("reload");
  const pause = (ms) => new Promise((done) => {
    const timer = setTimeout(done, asked ? 0 : ms);
    wake = () => { clearTimeout(timer); done(); };
  });

  /** Поднять сервер и службу; не вышло — ещё раз, всё реже. → false — тем временем попросили остановиться. */
  let panel = null;
  async function raise() {
    for (let wait = retryMs; asked !== "stop"; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      if (await run("open.mjs", "--no-browser") === 0) return true;
      // Зависший сервер держит порт, и новый на его место не встанет.
      if (await panel?.endHung()) log("the panel server was stuck and has been stopped");
      asked = asked === "stop" ? asked : null;
      await pause(wait);
    }
    return false;
  }

  if (await raise()) {
    panel = await view();
    log("Liver is running");
  }
  let goneAt = null;
  const watch = panel?.createServerWatch({ origin: panel.origin, stopped: () => panel.stopReason() !== null, revive: raise, note: () => log("the panel server does not answer, starting it") });
  while (asked !== "stop") {
    if (asked === "reload") {
      asked = null;
      log("restarting the panel, agents keep working");
      if (await run("cli.mjs", "restart") !== 0) await raise();
    }
    const answer = await watch.tick();
    if (panel.stopReason() === "stop") { log("the panel was stopped by its owner"); return 0; }
    if (answer !== "ok" || panel.serviceRuns()) goneAt = null;
    else if (now() - (goneAt ??= now()) >= serviceGoneMs) {
      log("the agent service is not running, starting it");
      goneAt = null;
      await raise();
    }
    if (!asked) await pause(panel.stepMs);
  }
  log("stopping the panel and its agents");
  return run("cli.mjs", "stop");
}

if (isMain(import.meta.url)) {
  const signals = {};
  const work = servePanel({ signals });
  process.on("SIGTERM", () => signals.stop());
  process.on("SIGINT", () => signals.stop());
  process.on("SIGHUP", () => signals.reload());
  process.exitCode = await work;
}
