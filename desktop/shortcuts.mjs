// Ярлыки Liver на Windows — к окну Liver на панели задач. Окно открывает другая программа (своя оболочка, shell/), и без
// общего имени (AppUserModelID) у закреплённого ярлыка и открытого окна были бы два значка. Имя — taskbarIdentity
// (console-core/platform/desktop.mjs), его же ставит себе каждое из двух окон.
//
// Ярлыки — те, что ведут в эту папку Liver: на рабочем столе, в меню «Пуск» и закреплённые на панели задач. Чужих не трогаем, а в
// своих меняем только имя и только когда его нет.

import { existsSync, readdirSync } from "node:fs";
import { win32 } from "node:path";

const same = (a, b) => win32.normalize(String(a ?? "")).toLowerCase() === win32.normalize(String(b ?? "")).toLowerCase();

/** Где человек держит ярлыки; app — Electron. */
function shortcutFolders(app) {
  const roaming = app.getPath("appData");
  return [
    app.getPath("desktop"),
    win32.join(roaming, "Microsoft", "Windows", "Start Menu", "Programs"),
    win32.join(roaming, "Microsoft", "Internet Explorer", "Quick Launch", "User Pinned", "TaskBar"),
  ];
}

/** Дать имя ярлыкам этой папки Liver. → пути исправленных. Сбой одного остальным не мешает и запуску — тоже. */
export function joinShortcuts({ shell, app, taskbar, appDir, program, log = () => {}, list = (dir) => (existsSync(dir) ? readdirSync(dir) : []) }) {
  const done = [];
  let folders = [];
  try { folders = shortcutFolders(app); } catch (error) { log(`shortcuts: ${error.message}`); }
  for (const folder of folders) {
    let names = [];
    try { names = list(folder).filter((name) => name.toLowerCase().endsWith(".lnk")); } catch (error) { log(`shortcuts: ${error.message}`); }
    for (const name of names) {
      const path = win32.join(folder, name);
      let found;
      try { found = shell.readShortcutLink(path); } catch { continue; } // не ярлык программы
      if (!same(found.target, program) || !same(String(found.args ?? "").trim().replace(/^"(.*)"$/, "$1"), appDir) || found.appUserModelId === taskbar.id) continue;
      let written = false;
      try { written = shell.writeShortcutLink(path, "update", { ...found, appUserModelId: taskbar.id }); } catch (error) { log(`shortcuts: ${error.message}`); }
      if (written) done.push(path);
      else log(`shortcuts: not written: ${path}`);
    }
  }
  return done;
}
