// Программа Liver (Electron, desktop/) по системам: где лежит Electron, какой значок запуска
// ставит установщик, как найти запущенную программу (docs/ПЕРЕНОС.md, «Интерфейс платформы»).
// Решения — чистые функции с системой параметром, без запуска программ: модуль берут и окно
// Electron, и печать PDF (tests/test-platform-desktop.mjs). Сами запросы к системе —
// desktop-processes.mjs.

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { posix, resolve, win32 } from "node:path";

/** Путь по правилам системы, где программа, а не той, где его считают. */
const pathFor = (platform) => (platform === "win32" ? win32 : posix);

/** Путь к исполняемому Electron внутри <appDir>/node_modules. */
export function electronBinary(appDir, platform = process.platform) {
  const program = { win32: ["electron.exe"], darwin: ["Electron.app", "Contents", "MacOS", "Electron"] }[platform] ?? ["electron"];
  return pathFor(platform).join(appDir, "node_modules", "electron", "dist", ...program);
}

/** Своя оболочка окна, собранная cargo в папке shell/ (docs/АРХИТЕКТУРА.md, «Своя оболочка окна»). */
export function shellBinary(shellDir, platform = process.platform) {
  return pathFor(platform).join(shellDir, "target", "release", platform === "win32" ? "liver-shell.exe" : "liver-shell");
}

const plistValue = (value) => (value === true ? "<true/>"
  : typeof value === "object" ? `<dict>${plistEntries(value)}</dict>` : `<string>${value}</string>`);
const plistEntries = (fields) => Object.entries(fields).map(([key, value]) => `<key>${key}</key>${plistValue(value)}`).join("");

/**
 * Info.plist программы Liver.app. Имя и идентификатор одни, чем бы окно ни рисовалось: по ним macOS узнаёт
 * программу. more — что добавить: строка, true или вложенный набор.
 */
export function macBundleInfo(more) {
  const fields = { CFBundleName: "Liver", CFBundleIdentifier: "local.liver.app", CFBundleIconFile: "icon", CFBundlePackageType: "APPL", ...more };
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n${Object.entries(fields).map(([key, value]) => `  <key>${key}</key>${plistValue(value)}`).join("\n")}\n</dict></plist>\n`;
}

/**
 * Окно своей оболочки пролежало в трее столько — его страница отпускается целиком, с процессами движка. Меньше —
 * закрытое по ошибке окно открывалось бы заново; больше — память занята зря.
 */
export const PAGE_RELEASE_MS = 30_000;

/** Профиль окна своей оболочки: хранилище страницы и замок одной копии. Только этого человека. */
export function shellProfileDir({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === "win32") return win32.join(env.LOCALAPPDATA || win32.join(home, "AppData", "Local"), "Liver", "window");
  if (platform === "darwin") return posix.join(home, "Library", "Application Support", "Liver", "window");
  // По правилам XDG относительный путь не считается.
  const data = posix.isAbsolute(env.XDG_DATA_HOME ?? "") ? env.XDG_DATA_HOME : posix.join(home, ".local", "share");
  return posix.join(data, "liver", "window");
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

/**
 * Кто такое окно Liver на панели задач Windows: { id, command, name, icon }; на других системах — null. По id панель
 * ставит окно, чем бы оно ни рисовалось, к ярлыку Liver (desktop/shortcuts.mjs); command запускает закреплённое окно:
 * путь своей оболочки меняется с каждым номером. У каждой папки Liver id свой.
 */
export function taskbarIdentity(appDir, platform = process.platform) {
  if (launcherKind(platform) !== "shortcut") return null;
  const hash = createHash("sha256").update(win32.resolve(appDir).toLowerCase()).digest("hex").slice(0, 10);
  return { id: `Liver.Panel.${hash}`, command: `"${electronBinary(appDir, platform)}" "${appDir}"`, name: "Liver", icon: `${win32.join(appDir, appIconFile(platform))},0` };
}

/** Файл значка окна в desktop/: .ico на Windows, .png на остальных. */
export function appIconFile(platform = process.platform) {
  return launcherKind(platform) === "shortcut" ? "icon.ico" : "icon.png";
}

/** Есть ли у программы своё меню в строке меню системы: macOS. */
export function hasAppMenu(platform = process.platform) {
  return launcherKind(platform) === "bundle";
}

/** Нужна ли окну проверка ограничения AppArmor (linux-sandbox.mjs): Linux. */
export function windowNeedsAppArmor(platform = process.platform) {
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
