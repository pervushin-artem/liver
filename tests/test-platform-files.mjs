// Файлы, права и секреты по системам (console-core/platform/files.mjs): каждая функция — для
// каждой системы, на любой машине.
import test from "node:test";
import assert from "node:assert/strict";
import { constants } from "node:fs";

import { hasPosixModes, isTransientFsRefusal, quarantineClearCommand, readOpenFlags, secretsViaDpapi } from "../console-core/platform/files.mjs";
import { isLockContention } from "../console-core/fsutil.mjs";

test("права битами режима — Linux и macOS; на Windows — нет", () => {
  assert.equal(hasPosixModes("win32"), false);
  assert.equal(hasPosixModes("linux"), true);
  assert.equal(hasPosixModes("darwin"), true);
});

test("временный отказ файловой системы — только Windows и только EPERM, EBUSY, EACCES", () => {
  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    assert.equal(isTransientFsRefusal({ code }, "win32"), true, code);
    for (const platform of ["linux", "darwin"]) assert.equal(isTransientFsRefusal({ code }, platform), false, `${platform} ${code}`);
  }
  assert.equal(isTransientFsRefusal({ code: "ENOENT" }, "win32"), false);
  assert.equal(isTransientFsRefusal(null, "win32"), false);
  // Замок: EEXIST — «занято» везде, временный отказ — только на Windows.
  assert.equal(isLockContention({ code: "EEXIST" }, "linux"), true);
  assert.equal(isLockContention({ code: "EBUSY" }, "win32"), true);
  assert.equal(isLockContention({ code: "EBUSY" }, "darwin"), false);
});

test("чужой файл открывается без ожидания канала на Linux и macOS", () => {
  assert.equal(readOpenFlags("win32"), "r");
  for (const platform of ["linux", "darwin"]) assert.equal(readOpenFlags(platform), constants.O_RDONLY | constants.O_NONBLOCK, platform);
});

test("метку карантина снимают только на macOS: папку — целиком, файл — сам", () => {
  assert.deepEqual(quarantineClearCommand("/x/engine", { recursive: true, platform: "darwin" }), ["xattr", ["-dr", "com.apple.quarantine", "/x/engine"]]);
  assert.deepEqual(quarantineClearCommand("/x/m.gguf", { platform: "darwin" }), ["xattr", ["-d", "com.apple.quarantine", "/x/m.gguf"]]);
  for (const platform of ["win32", "linux", null]) assert.equal(quarantineClearCommand("/x", { recursive: true, platform }), null, String(platform));
});

test("секреты шифрует DPAPI только на Windows", () => {
  assert.equal(secretsViaDpapi("win32"), true);
  assert.equal(secretsViaDpapi("linux"), false);
  assert.equal(secretsViaDpapi("darwin"), false);
});
