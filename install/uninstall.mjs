// Перед удалением Liver (его зовут удаление в Windows и пакет Linux): закрыть программу,
// остановить агентов, службу и панель, убрать значки, автозапуск и задачи Планировщика заданий. Папку программы удаляет
// сам установщик, данные (Liver/data) остаются: поставил снова — всё на месте.
//
//   node install/uninstall.mjs [<файл>]   в файл — что человеку осталось сделать самому; нечего — файла нет
// Не остановилось — код 1 и причина: удалять файлы под работающими агентами нельзя.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { consoleHome, secretaryRoot } from "../console-core/paths.mjs";
import { refusalText, removeTasks } from "../console-core/elevation.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { elevationSupported, legacyAutostartLink } from "../console-core/platform/elevation.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { closeDesktopApp } from "../console-core/desktop-app.mjs";
import { desktopFolder, electronBinary, launcherPlan } from "./install-desktop.mjs";
import { restoreDecisions, stopEverything } from "./move-to-liver.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Значки этой установки. Чужой файл с тем же именем остаётся. */
export function removeLaunchers({ repo = REPO, platform = process.platform, home = homedir(), desktopDir } = {}) {
  const plan = launcherPlan({ repo, platform, home, ...(desktopDir ? { desktopDir } : {}) });
  const removed = [];
  const drop = (path) => { rmSync(path, { recursive: true, force: true }); removed.push(path); };
  const mine = (file) => existsSync(file) && readFileSync(file, "utf8").includes(electronBinary(join(repo, "desktop"), platform));
  if (plan.kind === "shortcut") { if (existsSync(plan.path)) drop(plan.path); return removed; }
  if (plan.kind === "bundle") {
    let link = null;
    try { link = lstatSync(plan.link).isSymbolicLink() ? readlinkSync(plan.link) : null; } catch { /* нет значка */ }
    if (link === plan.path) drop(plan.link);
    if (mine(plan.script)) drop(plan.path);
    return removed;
  }
  for (const path of [plan.path, plan.desktopPath]) if (path && mine(path)) drop(path);
  return removed;
}

async function main(notice) {
  const log = (line) => console.log(line);
  const app = await closeDesktopApp({ log });
  if (app.left.length) throw new Error(`Liver is still running (pid ${app.left.join(", ")})`);
  const saved = { decisions: null, stoppedSecretaries: [] };
  await stopEverything(process.env, log, saved);
  restoreDecisions({ panel: consoleHome(), secretary: secretaryRoot() }, saved.decisions, saved.stoppedSecretaries);
  // Автозапуск Windows — ярлык и задачи Планировщика (повышение прав); Linux и macOS — служба пользователя.
  if (elevationSupported()) {
    rmSync(legacyAutostartLink(), { force: true });
    // Задачи Планировщика заданий (права администратора, автозапуск). Созданные с правами администратора Windows
    // может дать убрать только через окно UAC. Не убрались — удаление идёт дальше, но человек об этом узнаёт: задача
    // с правами запустит что угодно, что положат на место её программы.
    const result = await removeTasks({ appDir: join(REPO, "desktop") }).catch((error) => ({ ok: false, reason: "left_unknown", detail: error.message }));
    if (!result.ok) {
      const text = refusalText(panelTranslator(), result);
      log(`! ${text}`);
      if (result.detail) log(`! ${result.detail}`);
      if (notice) writeFileSync(notice, text);
    }
  } else {
    try { execFileSync(process.execPath, [join(REPO, "install", "autostart.mjs"), "off"], { windowsHide: true, stdio: "ignore" }); } catch { /* не было */ }
  }
  for (const path of removeLaunchers({ desktopDir: desktopFolder() })) log(`- ${path}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv[2]); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
