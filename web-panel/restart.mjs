// Перезапуск панели после обновления (console-core/update.mjs): ждёт, пока прежний
// сервер выйдет, перезапускает фоновую службу (новый код супервизора) и поднимает
// сервер заново через open.mjs. Сессии прежнего сервера жили в его памяти, поэтому
// программа Liver запускается ещё раз: уже открытая показывает окно и входит заново по
// свежей ссылке (desktop/main.mjs, second-instance), закрытая на время обновления
// (обновлялась сама программа) — открывается. Браузер не открывается.
// Агентов перезапуск службы не трогает.
//
//   node web-panel/restart.mjs --wait-pid <pid> [--no-browser]   (--no-browser — не трогать окно)

import { enqueueCommand, readFleetStatus, waitForCommandResult } from "../console-core/index.mjs";
import { desktopAppInstalled, openDesktopApp, openPanel } from "./open.mjs";

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

const pid = Number(arg("--wait-pid"));
if (Number.isInteger(pid) && pid > 0) {
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(200);
}
try {
  if (readFleetStatus(process.env).running) {
    const id = enqueueCommand(process.env, { action: "quit" });
    await waitForCommandResult(process.env, id, { timeoutMs: 15_000 });
    for (let i = 0; i < 60 && readFleetStatus(process.env).running; i++) await sleep(500);
  }
} catch { /* служба не ответила — openPanel поднимет её заново */ }
await openPanel({ supervise: true, openBrowser: false });
if (!process.argv.includes("--no-browser") && desktopAppInstalled()) openDesktopApp();
