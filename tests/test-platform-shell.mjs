// Оболочка и короткие команды по системам (console-core/platform/shell.mjs).
import test from "node:test";
import assert from "node:assert/strict";

import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { claudeShellTools, hookShellCommand, listDirCommand, makeDirCommand, readFileCommand, shellArg } from "../console-core/platform/shell.mjs";
import { listCommand, readCommand } from "../codex-bridge/sandbox-profile.mjs";
import { shellArg as sessionShellArg } from "../console-core/agent-session.mjs";

test("аргумент оболочки: Windows — двойные кавычки и прямые слэши, Linux и macOS — одинарные", () => {
  assert.equal(shellArg("C:\\Users\\me\\a b", "win32"), '"C:/Users/me/a b"');
  for (const platform of ["linux", "darwin"]) assert.equal(shellArg("/home/it's $x", platform), "'/home/it'\\''s $x'", platform);
  assert.throws(() => shellArg("a\nb", "linux"), /перевод строки/);
  assert.equal(sessionShellArg, shellArg, "agent-session.mjs отдаёт ту же функцию");
});

test("инструменты-оболочки Claude: PowerShell — только на Windows", () => {
  assert.deepEqual(claudeShellTools("win32"), ["Bash", "PowerShell"]);
  assert.deepEqual(claudeShellTools("linux"), ["Bash"]);
  assert.deepEqual(claudeShellTools("darwin"), ["Bash"]);
});

test("команда хука — как её исполняет Claude Code: Git Bash на Windows, /bin/sh на Linux и macOS", () => {
  for (const platform of ["linux", "darwin"]) assert.deepEqual(hookShellCommand("node x", { platform }), ["/bin/sh", "-c", "node x"]);
  const exists = () => true;
  assert.deepEqual(hookShellCommand("node x", { platform: "win32", env: { ProgramFiles: "D:\\P" }, exists }), ["D:\\P\\Git\\bin\\bash.exe", "-c", "node x"]);
  assert.deepEqual(hookShellCommand("node x", { platform: "win32", env: { CLAUDE_CODE_GIT_BASH_PATH: "E:\\g\\bash.exe", ProgramFiles: "D:\\P" }, exists }), ["E:\\g\\bash.exe", "-c", "node x"], "путь Claude Code — первым");
  assert.equal(hookShellCommand("node x", { platform: "win32", env: {}, exists: () => false }), null, "нет Git Bash — null");
});

test("команды проверок песочницы — полным путём на каждой системе", () => {
  const cmd = windowsProgram("cmd.exe", { platform: "win32" });
  assert.deepEqual(listDirCommand("C:\\d", "win32"), [cmd, "/d", "/c", "dir", "/a", "/b", "C:\\d"]);
  assert.deepEqual(readFileCommand("C:\\f", "win32"), [cmd, "/d", "/c", "copy", "/b", "C:\\f", "nul"]);
  assert.deepEqual(makeDirCommand("C:\\d", "win32"), [cmd, "/d", "/c", "mkdir", "C:\\d"]);
  for (const platform of ["linux", "darwin"]) {
    assert.deepEqual(listDirCommand("/d", platform), ["/bin/ls", "-a", "--", "/d"]);
    assert.deepEqual(readFileCommand("/f", platform), ["/bin/sh", "-c", ': < "$1"', "sh", "/f"]);
    assert.deepEqual(makeDirCommand("/d", platform), ["/bin/mkdir", "--", "/d"]);
  }
  assert.equal(listCommand, listDirCommand, "sandbox-profile.mjs отдаёт те же функции");
  assert.equal(readCommand, readFileCommand);
});
