// Открытая программа Liver одной папки: найти её окна и закрыть их. Её файлы заняты, пока она открыта, — на
// Windows их не заменить, поэтому закрывают обновление (update.mjs), возврат неработающей версии
// (update-trial.mjs), перенос (install/move-app-to-liver.mjs) и удаление (install/uninstall.mjs).

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { panelTranslator } from "./i18n.mjs";
import { electronBinary, runsExecutable } from "./platform/desktop.mjs";
import { listElectronProcesses, listShellPids } from "./platform/desktop-processes.mjs";
import { forgetWindowRun } from "./window-mark.mjs";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "desktop");

/** pid запущенной программы Liver этой папки — Electron и своей оболочки, без вспомогательных процессов macOS. */
export function desktopAppPids({ appDir = APP_DIR, platform = process.platform, list = listElectronProcesses } = {}) {
  const exe = resolve(electronBinary(appDir, platform));
  const running = list(platform);
  const electron = running.filter((p) => p.pid > 0 && p.pid !== process.pid && runsExecutable(p.command, exe, platform)).map((p) => p.pid);
  return [...electron, ...listShellPids(dirname(resolve(appDir)), { platform, list: () => running })];
}

/**
 * Закрыть программу Liver этой папки. Агенты, служба и сервер панели — отдельные процессы
 * и работают дальше. {closed} — какие процессы были открыты, {left} — какие не закрылись
 * (пусто — программа закрыта).
 */
export async function closeDesktopApp({ appDir = APP_DIR, platform = process.platform, list = listElectronProcesses, kill = (pid) => process.kill(pid), log = () => {}, waitMs = 10_000, forget = forgetWindowRun } = {}) {
  const closed = desktopAppPids({ appDir, platform, list });
  if (!closed.length) return { closed, left: [] };
  log(panelTranslator()("install.desktop.closing", { pids: closed.join(", ") }));
  for (const pid of closed) { try { kill(pid); } catch { /* уже вышел */ } }
  const deadline = Date.now() + waitMs;
  let left = closed;
  while ((left = desktopAppPids({ appDir, platform, list })).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  forget(closed.filter((pid) => !left.includes(pid)));
  return { closed, left };
}
