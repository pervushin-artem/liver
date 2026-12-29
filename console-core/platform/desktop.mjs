// Программа Liver (Electron, desktop/) по системам: где лежит Electron, какой значок запуска
// ставит установщик, как найти запущенную программу (docs/ПЕРЕНОС.md, «Интерфейс платформы»).
// Решения — чистые функции с системой параметром, без запуска программ: модуль берут и окно
// Electron, и печать PDF (tests/test-platform-desktop.mjs). Сами запросы к системе —
// desktop-processes.mjs.

import { join, resolve } from "node:path";

/** Путь к исполняемому Electron внутри <appDir>/node_modules. */
export function electronBinary(appDir, platform = process.platform) {
  const dist = join(appDir, "node_modules", "electron", "dist");
  if (platform === "win32") return join(dist, "electron.exe");
  if (platform === "darwin") return join(dist, "Electron.app", "Contents", "MacOS", "Electron");
  return join(dist, "electron");
}

/**
 * Какой значок запуска ставит установщик (install/install-desktop.mjs): "shortcut" — ярлык
 * .lnk на рабочем столе (Windows), "bundle" — ~/Applications/Liver.app (macOS),
 * "desktop-entry" — liver.desktop в меню приложений (Linux и остальные).
 */
export function launcherKind(platform = process.platform) {
  if (platform === "win32") return "shortcut";
  return platform === "darwin" ? "bundle" : "desktop-entry";
}

/** Файл значка окна в desktop/: .ico на Windows, .png на остальных. */
export function appIconFile(platform = process.platform) {
  return launcherKind(platform) === "shortcut" ? "icon.ico" : "icon.png";
}

/** Есть ли у программы своё меню в строке меню системы: macOS. */
export function hasAppMenu(platform = process.platform) {
  return launcherKind(platform) === "bundle";
}

/**
 * Нужна ли Electron проверка ограничения AppArmor (Ubuntu 23.10+ запрещает пространства имён
 * программам без профиля, и песочница Electron не стартует): Linux.
 */
export function electronNeedsAppArmor(platform = process.platform) {
  return platform === "linux";
}

/** Печатать PDF в Electron без графического сеанса (служба, ssh) — ozone headless: Linux. */
export function headlessOzone(platform = process.platform) {
  return platform === "linux";
}

/**
 * Запущен ли процесс из listElectronProcesses этой программой (exe — полный путь): на Windows
 * путь сверяется без учёта регистра, иначе — начало командной строки.
 */
export function runsExecutable(command, exe, platform = process.platform) {
  if (platform === "win32") return Boolean(command) && resolve(command).toLowerCase() === exe.toLowerCase();
  return command === exe || command.startsWith(`${exe} `);
}
