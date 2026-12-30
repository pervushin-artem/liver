// Пути по системам (console-core/platform/paths.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

import {
  claudeAllowPath, claudeDenyPath, diskKey, foldDriveCase, foldPathCase, hasDriveLetters, homeFromEnv, ipcPath, localDiskRoot, pathEnvValue,
  pathFlavor, pathListSeparator, pathsFor, pathsIgnoreCase, programsDir, usesNamedPipes, xdgUserDirs,
} from "../console-core/platform/paths.mjs";
import { programsDir as installerProgramsDir } from "../install/install.mjs";
import { createOutboundFileSnapshotter } from "../console-core/outbound-file-snapshot.mjs";
import { routerSource } from "./helpers/router-source.mjs";

test("корень диска: буква на Windows, / на Linux и macOS", () => {
  assert.equal(localDiskRoot("C:\\Users\\me\\a.txt", "win32"), "C:\\");
  assert.equal(win32.resolve(localDiskRoot("d:/a.txt", "win32")), "d:\\");
  for (const platform of ["linux", "darwin"]) {
    assert.equal(localDiskRoot("/home/me/a.txt", platform), "/");
    assert.equal(localDiskRoot("home/a.txt", platform), null);
  }
});

test("сетевой путь, путь устройства и относительный — не локальный диск", () => {
  for (const path of ["\\\\server\\share\\a.txt", "//server/share/a.txt", "\\\\?\\C:\\a.txt", "\\\\?\\UNC\\server\\share\\a.txt", "\\\\.\\C:\\a.txt", "C:a.txt", "a.txt", "", null]) {
    assert.equal(localDiskRoot(path, "win32"), null, String(path));
    // Негатив-контроль: path.parse принял бы сетевой путь за корень.
    if (String(path).startsWith("\\\\server")) assert.equal(win32.parse(path).root, "\\\\server\\share\\");
  }
});

test("сетевой путь отклоняется до любого обращения к нему", { skip: process.platform !== "win32" && "только Windows" }, async () => {
  const touched = [];
  const touch = async (path) => { touched.push(path); throw new Error("обращение к диску"); };
  const snapshot = createOutboundFileSnapshotter({ openFile: touch, realpathFile: touch, statPath: touch });
  const path = "\\\\server\\share\\a.txt";
  const roots = [localDiskRoot(path), "C:\\project"].filter(Boolean);
  await assert.rejects(snapshot(path, { allowedRoots: roots }), /вне разрешённого каталога/);
  assert.ok(!touched.some((p) => String(p).startsWith("\\\\")), touched.join());
});

test("правила Claude: абсолютный путь — с двух слэшей на каждой системе", () => {
  assert.equal(claudeDenyPath("C:\\Данные\\Я\\p\\", "win32"), "//c/Данные/Я/p");
  assert.equal(claudeDenyPath("C:\\", "win32"), "//c");
  for (const platform of ["linux", "darwin"]) {
    assert.equal(claudeDenyPath("/home/me/p/", platform), "//home/me/p", "«/home/…» — путь от файла настроек, запрет не действовал бы");
    assert.equal(claudeAllowPath("/home/me/../p", platform), "//home/p");
  }
});

test("правила Claude: знаки шаблона в запрете — «?», разрешения с ними нет", () => {
  // Исполнением (Claude 2.1.332): запрет на «br [x]» папку не закрывал, на «br ?x?» — закрывал.
  assert.equal(claudeDenyPath("C:\\p [x] (1) {y} !z", "win32"), "//c/p ?x? (1) {y} !z");
  assert.equal(claudeDenyPath("/p[a]*?\\b", "linux"), "//p?a????b");
  for (const path of ["/a[1]/x", "/a*/x", "/a?/x", "/a\\b/x"]) assert.equal(claudeAllowPath(path, "linux"), null, path);
  assert.equal(claudeAllowPath("C:\\a [1]", "win32"), null);
  assert.equal(claudeAllowPath("C:\\a (1)", "win32"), "//c/a (1)");
});

test("роутер чатов: запреты действуют и для папок со скобками, разрешений на них нет", async () => {
  const { buildChatSettings } = await import("../claude-router/session-runner.mjs");
  const { createChatStore } = await import("../claude-router/chat-store.mjs");
  const root = mkdtempSync(join(tmpdir(), "rules [1] "));
  try {
    const stateDir = join(root, "s");
    const store = createChatStore({ stateDir, consoleHome: join(root, "c"), agentId: "a" });
    const { allow, deny } = buildChatSettings({ profile: "restricted", key: "grp-1", store, stateDir, siblings: ["grp-1", "dm-2"], workDir: join(root, "w"), home: root }).permissions;
    assert.ok(deny.includes(`Read(${claudeDenyPath(store.paths("dm-2").dir)}/**)`));
    assert.ok(deny.includes(`Read(${claudeDenyPath(stateDir)}/.env)`));
    for (const rule of deny.filter((r) => /^(Read|Edit)\(\/\//.test(r))) assert.doesNotMatch(rule, /[[\]]/);
    assert.deepEqual(allow.filter((r) => /^(Read|Edit)\(/.test(r)), []);
  } finally { removeTestDir(root); }
});

test("роутер берёт корень диска из общего модуля", () => {
  const router = routerSource;
  assert.match(router, /localDiskRoot\(/);
  assert.doesNotMatch(router, /slice\(0, 3\)|parse\([^)]*\)\.root/);
});

test("вид путей, разделитель PATH и домашняя папка по системам", () => {
  assert.deepEqual(["win32", "darwin", "linux"].map(hasDriveLetters), [true, false, false]);
  assert.deepEqual(["win32", "darwin", "linux"].map(pathFlavor), ["win32", "posix", "posix"]);
  assert.equal(pathsFor("win32"), win32);
  for (const platform of ["darwin", "linux"]) assert.equal(pathsFor(platform), posix);
  assert.deepEqual(["win32", "darwin", "linux"].map(pathListSeparator), [";", ":", ":"]);
  assert.equal(pathEnvValue({ Path: "C:\\a" }, "win32"), "C:\\a", "Windows: имя без учёта регистра");
  assert.equal(pathEnvValue({ Path: "/a" }, "linux"), undefined);
  assert.equal(pathEnvValue({ PATH: "/a" }, "darwin"), "/a");
  const env = { USERPROFILE: "C:\\Users\\me", HOME: "/home/me" };
  assert.equal(homeFromEnv(env, "win32"), env.USERPROFILE);
  for (const platform of ["darwin", "linux"]) assert.equal(homeFromEnv(env, platform), env.HOME);
});

test("регистр в путях: Windows и macOS не различают, Linux различает; буква диска — только Windows", () => {
  assert.deepEqual(["win32", "darwin", "linux"].map(pathsIgnoreCase), [true, true, false]);
  assert.deepEqual(["win32", "darwin", "linux"].map((p) => foldPathCase("/A/b", p)), ["/a/b", "/a/b", "/A/b"]);
  assert.deepEqual(["win32", "darwin", "linux"].map((p) => foldDriveCase("C:\\A", p)), ["c:\\a", "C:\\A", "C:\\A"]);
  assert.equal(diskKey("D:\\Models\\x", "win32"), "d:\\");
  for (const platform of ["darwin", "linux"]) assert.equal(diskKey("/Volumes/x", platform), "/Volumes/x");
});

test("папка программ, папки XDG и каналы между процессами по системам", () => {
  assert.equal(programsDir({ platform: "win32", env: { ProgramW6432: "D:\\PF", ProgramFiles: "C:\\PF86" } }), "D:\\PF");
  assert.equal(programsDir({ platform: "win32", env: {} }), "C:\\Program Files");
  assert.equal(programsDir({ platform: "darwin", env: {} }), "/Applications");
  assert.equal(programsDir({ platform: "linux", env: {} }), "/opt");
  assert.equal(installerProgramsDir, programsDir, "установщик отдаёт ту же функцию");
  assert.deepEqual(["win32", "darwin", "linux"].map(xdgUserDirs), [false, false, true]);
  assert.deepEqual(["win32", "darwin", "linux"].map(usesNamedPipes), [true, false, false]);
  assert.equal(ipcPath("liver-x", "win32", {}), "\\\\.\\pipe\\liver-x");
  for (const platform of ["darwin", "linux"]) {
    assert.equal(ipcPath("liver-x", platform, { XDG_RUNTIME_DIR: "/run/user/1" }), join("/run/user/1", "liver-x.sock"));
    assert.equal(ipcPath("liver-x", platform, {}), join("/tmp", "liver-x.sock"));
  }
});
