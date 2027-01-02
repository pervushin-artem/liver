// Открыть веб-панель (запускает open.mjs): поднять сервер, если он не запущен, получить одноразовую ссылку
// входа и открыть панель — в программе Liver (desktop/), а по --browser — в браузере.
//
// Запускается ярлыком (install\start-panel.ps1) или командой. Сервер живёт отдельным
// процессом без окна и переживает закрытие окна. Заодно поднимается супервизор агентов
// (console-core/supervisor.mjs), если он ещё не работает: веб-панель — это и есть пульт,
// консольное окно больше не нужно. Повторный запуск ничего не дублирует — только открывает
// панель.
//
// --no-browser — поднять сервер и супервизор, не открывая страницу (автозапуск при входе в
// систему). --print-url — напечатать ссылку входа (для окна программы Liver).
// Сообщения — на языке панели (settings.json), пока язык не выбран — по-английски.
//
// Секрет панели отсюда не уходит НИКУДА: тот, кто слушает порт, сначала
// доказывает подписью, что он и есть панель, и только потом получает запрос
// ссылки — тоже подписанный, а не с секретом (см. auth.mjs). Процесс, занявший
// порт раньше панели, не получит ни секрета, ни возможности подсунуть ссылку.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureSupervisor, readFleetStatus } from "../console-core/index.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { closeDesktopApp, desktopAppPids, electronBinary } from "../install/install-desktop.mjs";
import { openUrl as openAddress } from "../console-core/platform/open-url.mjs";
import { desktopAppEnv, nodeChildEnv } from "../console-core/platform/programs.mjs";
import { newNonce, sameSecret, sign } from "../console-core/signature.mjs";
import { launchAuthorization } from "./auth.mjs";
import { panelSettingsPath, readPanelSettings } from "./settings.mjs";
import { unfinishedMove, unfinishedMoveError } from "../console-core/move-pending.mjs";
import { activeStopMark, clearStopMark, moveHold } from "../console-core/panel-stop-mark.mjs";
import { VIA_TASK_ARG, startThroughTask } from "../console-core/elevation.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке

const here = dirname(fileURLToPath(import.meta.url));

/** "ours" — на порту наша панель; "none" — никого; "foreign" — чужой процесс. */
async function probe(base, secret, fetchImpl) {
  const nonce = newNonce();
  let response;
  try { response = await fetchImpl(`${base}/api/health?nonce=${nonce}`); } catch { return "none"; }
  const body = await response.json().catch(() => null);
  return response.ok && sameSecret(sign(secret, "health", nonce), body?.proof) ? "ours" : "foreign";
}

/**
 * Сервер панели — отдельный процесс Node; на Electron без системного Node — см. nodeChildEnv.
 * Не запустился (spawn 'error') — не падение вызвавшего: openPanel скажет «не поднялся».
 */
export function startServerProcess(env, { spawnImpl = spawn } = {}) {
  const child = spawnImpl(process.execPath, [join(here, "server.mjs")], { detached: true, stdio: "ignore", windowsHide: true, env: nodeChildEnv(env) });
  child.once?.("error", () => {});
  child.unref();
}

/** Нет программы для открытия адреса (сервер без рабочего стола) — адрес показывается в консоли. */
export async function openInBrowser(url, { onFail = (u) => console.log(panelTranslator()("open.in_browser", { url: u })), ...options } = {}) {
  if (!await openAddress(url, options)) onFail(url);
}

/** Отвечает ли на порту панели наша панель (подписью), не поднимая её. */
export async function panelRunning({ env = process.env, fetchImpl = fetch } = {}) {
  const settings = readPanelSettings(env);
  return (await probe(`http://127.0.0.1:${settings.port}`, settings.secret, fetchImpl)) === "ours";
}

/** Сколько ждать сервер и службу от задачи Планировщика: она запускает Electron, а тот — Node; при входе в Windows это долго. */
const TASK_MS = 45_000;
const POLL_MS = 200;

/** viaTask — этот процесс запустила сама задача (console-core/elevation.mjs). */
export async function openPanel({
  env = process.env, settings = readPanelSettings(env, { create: true }),
  fetchImpl = fetch, startServer = startServerProcess, openUrl = openInBrowser, waitMs = 8000,
  supervise = false, startSupervisor = ensureSupervisor, openBrowser = true, stopMarkDir = undefined,
  viaTask = false, throughTask = startThroughTask, taskMs = TASK_MS, log = (line) => console.error(line),
} = {}) {
  const base = `http://127.0.0.1:${settings.port}`;
  const tr = panelTranslator(env);
  const foreign = () => new Error(tr("open.foreign_port", { port: settings.port, path: panelSettingsPath(env) }));

  const ask = async () => {
    const state = await probe(base, settings.secret, fetchImpl);
    if (state === "foreign") throw foreign();
    return state === "ours";
  };
  /** Ждать, пока ready() не скажет «да», до срока until. */
  const before = async (until, ready) => {
    for (;;) {
      if (await ready()) return true;
      if (Date.now() > until) return false;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  };
  const serviceUp = () => { const { running, reason } = readFleetStatus(env); return running || reason === "starting"; };

  const serverUp = await ask();
  if (!serverUp) {
    // Идёт переезд данных: сервер и служба на прежних путях испортили бы его (console-core/panel-stop-mark.mjs).
    if (activeStopMark(settings.port, { dir: stopMarkDir })?.reason === "move") throw new Error(tr("open.move_running"));
    if (unfinishedMove(env)) throw unfinishedMoveError(env);
    // Запуск — решение поднять панель снова: метка «остановлен нарочно» больше не нужна.
    clearStopMark(settings.port, { dir: stopMarkDir, reason: "stop" });
  }
  // Windows: права у сервера и службы — те, что выбрал человек, а не те, что у этого процесса.
  const needed = !serverUp || (supervise && !serviceUp() && !moveHold(env, { dir: stopMarkDir }));
  const tasked = needed && throughTask({ appDir: DESKTOP_DIR, env, viaTask, log });
  const taskUntil = Date.now() + taskMs;
  if (!serverUp && !(tasked && await before(taskUntil, ask))) {
    if (tasked) log(`elevation: no server from the task in ${Math.round(taskMs / 1000)} s, starting it without the task`);
    startServer(env);
    if (!await before(Date.now() + waitMs, ask)) throw new Error(tr("open.not_started", { base }));
  }

  // После проверки порта: супервизор не поднимается, если на порту чужой.
  if (supervise && !(tasked && await before(taskUntil, serviceUp))) await startSupervisor({ env });
  if (!openBrowser) return null;

  const { header, nonce } = launchAuthorization(settings.secret);
  const response = await fetchImpl(`${base}/api/launch-code`, { method: "POST", headers: { Authorization: header } });
  if (!response.ok) throw new Error(tr("open.link_refused", { status: response.status }));
  const { url, proof } = await response.json();
  if (typeof url !== "string" || !url.startsWith(`${base}/login?code=`) || !sameSecret(sign(settings.secret, "launch-url", nonce, url), proof)) {
    throw foreign();
  }
  openUrl(url);
  return url;
}

/**
 * Куда вести человека. Панель открывается только в программе Liver.
 * Программы нет — "missing": ошибка с командой установки, а не тихий переход в браузер.
 * --browser — браузер явно (компьютер без экрана); --no-browser — ничего не открывать
 * (автозапуск: только сервер и служба).
 */
export function launchTarget({ argv = process.argv, appInstalled = desktopAppInstalled() } = {}) {
  if (argv.includes("--no-browser")) return "none";
  if (argv.includes("--browser")) return "browser";
  return appInstalled ? "app" : "missing";
}

export const DESKTOP_DIR = join(here, "..", "desktop");
export const desktopAppInstalled = (platform = process.platform) => existsSync(electronBinary(DESKTOP_DIR, platform));
/** electron.exe программы Liver этой папки (задачи Планировщика заданий, console-core/elevation.mjs). */
export const desktopProgram = (platform = process.platform) => electronBinary(DESKTOP_DIR, platform);
/** Закрыть программу Liver этой папки. */
export const closeDesktopWindow = () => closeDesktopApp({ appDir: DESKTOP_DIR });
/** Номера процессов программы Liver этой папки — обоих видов окна. */
export const desktopWindowPids = () => desktopAppPids({ appDir: DESKTOP_DIR });
/** Открыта ли программа Liver этой папки. */
export const desktopWindowOpen = () => desktopWindowPids().length > 0;

/**
 * Окно программы Liver: она сама возьмёт ссылку входа (open.mjs --print-url). Уже открыта —
 * вторая копия не запускается, а показывает окно и входит заново по свежей ссылке (после
 * перезапуска сервера прежний вход недействителен). Без ELECTRON_RUN_AS_NODE: с ним Electron
 * запустился бы как Node, а не окном.
 */
export function openDesktopApp({ args = [], platform = process.platform, spawnImpl = spawn, env = process.env, dir = DESKTOP_DIR } = {}) {
  const child = spawnImpl(electronBinary(dir, platform), [dir, ...args], { detached: true, stdio: "ignore", windowsHide: false, cwd: dir, env: desktopAppEnv(env) });
  child.unref();
}

/** Вся команда open.mjs: параметры — из process.argv, не вышло — код 1 и причина в stderr. */
export async function main() {
  const tr = panelTranslator();
  try {
    const noBrowser = process.argv.includes("--no-browser");
    const supervise = !process.argv.includes("--no-supervisor");
    const viaTask = process.argv.includes(VIA_TASK_ARG);
    // Переезд каталогов агентов оборвался (питание, убитый процесс) — сначала закончить его.
    const { settleMove } = await import("../install/move-to-projects.mjs");
    settleMove({ log: (line) => console.error(line) }); // не закончить — ошибка, и панель не поднимается
    // --print-url — ссылку входа не открывать, а напечатать одной строкой: её открывает
    // окно программы Liver (desktop/), а не браузер.
    if (process.argv.includes("--print-url")) {
      await openPanel({ supervise, viaTask, openUrl: (url) => process.stdout.write(`${url}\n`) });
    } else {
      const target = launchTarget();
      await openPanel({ supervise, viaTask, openBrowser: target === "browser" });
      if (target === "app") openDesktopApp();
      if (target === "missing") throw new Error(tr("open.app_missing"));
      console.log(tr(target === "app" ? "open.started_app" : !noBrowser ? "open.started" : supervise ? "open.started_supervisor" : "open.started_no_supervisor"));
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
