// Возможности систем (console-core/platform/): семейство, железо, управление компьютером,
// консоли, песочница Codex, автозапуск, сведения о процессах — для каждой системы.
import test from "node:test";
import assert from "node:assert/strict";

import { autostartNeedsLinger } from "../console-core/platform/autostart.mjs";
import { codexUsesWindowsSandbox } from "../console-core/platform/codex-binary.mjs";
import { blocksOwnerInput, computerDriverKind, gamesMayMissRelativeMouse } from "../console-core/platform/computer.mjs";
import { consoleHostSupported, tmuxConsoles } from "../console-core/platform/consoles.mjs";
import { processInfoFromPs } from "../console-core/platform/processes.mjs";
import { isIntelMac, libcMatters, mayRunInWsl, systemKind } from "../console-core/platform/system.mjs";
import { hostSupported } from "../console-host/runtime.mjs";

const ALL = ["win32", "darwin", "linux"];

test("семейство системы; неизвестная — null", () => {
  assert.deepEqual(ALL.map(systemKind), ["windows", "macos", "linux"]);
  assert.equal(systemKind("freebsd"), null);
  assert.equal(systemKind(null), null);
});

test("железо: WSL и библиотека C — Linux, Mac на Intel — по процессору", () => {
  assert.deepEqual(ALL.map(mayRunInWsl), [false, false, true]);
  assert.deepEqual(ALL.map(libcMatters), [false, false, true]);
  assert.equal(libcMatters(null), false, "система не указана — не эта машина");
  assert.equal(isIntelMac("darwin", "x64"), true);
  assert.equal(isIntelMac("darwin", "arm64"), false);
  assert.equal(isIntelMac("darwin", undefined), false);
  for (const platform of ["win32", "linux"]) assert.equal(isIntelMac(platform, "x64"), false);
});

test("управление компьютером: помощник по системе и что видит владелец", () => {
  assert.deepEqual(ALL.map(computerDriverKind), ["computer-win", "cliclick", "xdotool"]);
  assert.equal(computerDriverKind("freebsd"), "xdotool");
  assert.deepEqual(ALL.map(blocksOwnerInput), [true, false, false]);
  assert.deepEqual(ALL.map(gamesMayMissRelativeMouse), [false, true, false]);
});

test("консоли: держатели на Windows, tmux на Linux и macOS — как hostSupported держателя", () => {
  assert.deepEqual(ALL.map(consoleHostSupported), [true, false, false]);
  assert.deepEqual(ALL.map(tmuxConsoles), [false, true, true]);
  for (const platform of ALL) assert.equal(consoleHostSupported(platform), hostSupported(platform), platform);
});

test("песочница Windows у Codex, linger у автозапуска, сведения о процессах из ps", () => {
  assert.deepEqual(ALL.map(codexUsesWindowsSandbox), [true, false, false]);
  assert.deepEqual(ALL.map(autostartNeedsLinger), [false, false, true]);
  assert.deepEqual(ALL.map(processInfoFromPs), [false, true, true]);
});
