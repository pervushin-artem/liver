// Программа Liver по системам (console-core/platform/desktop.mjs): Electron, значок запуска,
// меню, запущенная программа.
import test from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";

import { appIconFile, electronBinary, electronNeedsAppArmor, hasAppMenu, headlessOzone, launcherKind, runsExecutable, shellBinary, shellProfileDir, taskbarIdentity } from "../console-core/platform/desktop.mjs";
import { electronBinary as installerElectron } from "../install/install-desktop.mjs";

test("Electron и значок запуска — свои на каждой системе", () => {
  const dist = join("app", "node_modules", "electron", "dist");
  assert.equal(electronBinary("app", "win32"), join(dist, "electron.exe"));
  assert.equal(electronBinary("app", "darwin"), join(dist, "Electron.app", "Contents", "MacOS", "Electron"));
  assert.equal(electronBinary("app", "linux"), join(dist, "electron"));
  assert.equal(installerElectron, electronBinary, "установщик отдаёт ту же функцию");
  assert.equal(launcherKind("win32"), "shortcut");
  assert.equal(launcherKind("darwin"), "bundle");
  assert.equal(launcherKind("linux"), "desktop-entry");
  assert.equal(appIconFile("win32"), "icon.ico");
  for (const platform of ["linux", "darwin"]) assert.equal(appIconFile(platform), "icon.png");
});

test("своя оболочка окна: программа и профиль — свои на каждой системе", () => {
  const release = join("shell", "target", "release");
  assert.equal(shellBinary("shell", "win32"), join(release, "liver-shell.exe"));
  for (const platform of ["linux", "darwin"]) assert.equal(shellBinary("shell", platform), join(release, "liver-shell"));
  assert.equal(shellProfileDir({ platform: "win32", env: { LOCALAPPDATA: "D:\\Local" }, home: "C:\\h" }), "D:\\Local\\Liver\\window");
  assert.equal(shellProfileDir({ platform: "win32", env: {}, home: "C:\\h" }), "C:\\h\\AppData\\Local\\Liver\\window");
  assert.equal(shellProfileDir({ platform: "darwin", env: { XDG_DATA_HOME: "/x" }, home: "/h" }), "/h/Library/Application Support/Liver/window");
  assert.equal(shellProfileDir({ platform: "linux", env: { XDG_DATA_HOME: "/x" }, home: "/h" }), "/x/liver/window");
  for (const env of [{}, { XDG_DATA_HOME: "" }, { XDG_DATA_HOME: "relative" }]) assert.equal(shellProfileDir({ platform: "linux", env, home: "/h" }), "/h/.local/share/liver/window");
});

test("окно на панели задач Windows: имя своё у каждой папки Liver, запуск — программой Liver, а не файлом с номером", () => {
  const own = taskbarIdentity("C:\\Liver\\app\\desktop", "win32");
  assert.match(own.id, /^Liver\.Panel\.[0-9a-f]{10}$/);
  assert.equal(taskbarIdentity("c:\\liver\\app\\DESKTOP\\", "win32").id, own.id, "та же папка");
  assert.notEqual(taskbarIdentity("D:\\Liver\\app\\desktop", "win32").id, own.id);
  assert.equal(own.command, `"${electronBinary("C:\\Liver\\app\\desktop", "win32")}" "C:\\Liver\\app\\desktop"`);
  assert.equal(own.icon, "C:\\Liver\\app\\desktop\\icon.ico,0");
  for (const platform of ["linux", "darwin"]) assert.equal(taskbarIdentity("/opt/Liver/app/desktop", platform), null);
});

test("меню программы — macOS; AppArmor и печать без экрана — Linux", () => {
  assert.deepEqual(["win32", "darwin", "linux"].map(hasAppMenu), [false, true, false]);
  assert.deepEqual(["win32", "darwin", "linux"].map(electronNeedsAppArmor), [false, false, true]);
  assert.deepEqual(["win32", "darwin", "linux"].map(headlessOzone), [false, false, true]);
});

test("запущенная программа: на Windows — путь без учёта регистра, иначе — начало командной строки", () => {
  const exe = resolve("app", "electron.exe");
  assert.equal(runsExecutable(exe.toUpperCase(), exe, "win32"), true);
  assert.equal(runsExecutable("", exe, "win32"), false);
  assert.equal(runsExecutable(resolve("other.exe"), exe, "win32"), false);
  for (const platform of ["linux", "darwin"]) {
    assert.equal(runsExecutable("/a/electron /a/desktop", "/a/electron", platform), true);
    assert.equal(runsExecutable("/a/electron", "/a/electron", platform), true);
    assert.equal(runsExecutable("/a/electron2 /a", "/a/electron", platform), false);
    assert.equal(runsExecutable("/A/electron", "/a/electron", platform), false, "регистр различается");
  }
});
