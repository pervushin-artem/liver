// Покажет ли рабочий стол значок Liver. На Linux значки принимает служба рабочего стола (StatusNotifierWatcher), и у
// части столов её нет: закрытое окно там возвращает только новый запуск Liver, и человеку об этом говорит страница.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import "./exec-search.mjs"; // не искать программы в текущей папке

const WATCHER = "org.kde.StatusNotifierWatcher";
const ASK_MS = 5_000;

const ask = async () => (await promisify(execFile)("busctl",
  ["--user", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "NameHasOwner", "s", WATCHER],
  { windowsHide: true, timeout: ASK_MS })).stdout;

/** true — есть где, false — негде, null — не узнать (шины сеанса не видно). */
export async function trayShown({ platform = process.platform, run = ask } = {}) {
  if (platform !== "linux") return true;
  let said = "";
  try { said = String(await run()).trim(); } catch { /* ни шины, ни busctl */ }
  return { "b true": true, "b false": false }[said] ?? null;
}
