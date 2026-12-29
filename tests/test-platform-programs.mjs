// Внешние программы по системам (console-core/platform/programs.mjs) и то, что их
// использует: роутер, PDF, открытие панели, супервизор, голосовые в мосте Codex.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { browserCandidates, claudeProgram, openUrlCommand } from "../console-core/platform/programs.mjs";
import { ensureSupervisor } from "../console-core/supervisor.mjs";
import { openInBrowser } from "../web-panel/open.mjs";
import { routerSource } from "./helpers/router-source.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("Claude: своя копия в ~/.local/bin, иначе PATH", () => {
  const found = (platform, home) => claudeProgram({ platform, home, exists: () => true });
  assert.equal(found("win32", "C:\\Users\\me"), "C:\\Users\\me\\.local\\bin\\claude.exe");
  assert.equal(found("linux", "/home/me"), "/home/me/.local/bin/claude");
  assert.equal(found("darwin", "/Users/me"), "/Users/me/.local/bin/claude");
  assert.equal(claudeProgram({ platform: "linux", home: "/home/me", exists: () => false }), "claude");
});

test("браузеры для PDF — полными путями своей системы", () => {
  for (const path of browserCandidates("win32")) assert.match(path, /^C:\\.*\.exe$/);
  for (const platform of ["linux", "darwin"]) {
    assert.ok(browserCandidates(platform).length > 0);
    for (const path of browserCandidates(platform)) assert.match(path, /^\/(?!.*\.exe$)/);
  }
  assert.deepEqual(browserCandidates("freebsd"), []);
});

test("адрес открывает программа своей системы; нет её — сообщается адрес, а не падение", () => {
  const url = "http://127.0.0.1:1/login?code=x";
  assert.deepEqual(openUrlCommand(url, "win32"), [windowsProgram("cmd.exe", { platform: "win32" }), "/c", "start", "", url]);
  assert.deepEqual(openUrlCommand(url, "darwin"), ["/usr/bin/open", url]);
  assert.deepEqual(openUrlCommand(url, "linux"), ["xdg-open", url]);
  const child = Object.assign(new EventEmitter(), { unref() {} });
  const failed = [];
  openInBrowser(url, { platform: "linux", spawnImpl: (program) => { assert.equal(program, "xdg-open"); return child; }, onFail: (u) => failed.push(u) });
  child.emit("error", Object.assign(new Error("нет программы"), { code: "ENOENT" }));
  assert.deepEqual(failed, [url]);
});

test("панель поднимает службу своей системы и не зовёт powershell.exe из PATH", async () => {
  const home = mkdtempSync(join(tmpdir(), "sup-"));
  try {
    for (const platform of ["linux", "darwin"]) {
      const calls = [];
      const start = (event) => (file, args, options) => {
        calls.push({ file, args, options });
        const child = Object.assign(new EventEmitter(), { unref() {} });
        setImmediate(() => child.emit(event, new Error("не запустилась")));
        return child;
      };
      const options = { env: { AGENT_CONSOLE_HOME: home, CLAUDECODE: "1" }, status: { running: false }, platform };
      assert.equal(await ensureSupervisor({ ...options, spawnImpl: start("spawn") }), "started");
      assert.equal(calls[0].file, process.execPath);
      assert.match(calls[0].args[0].replaceAll("\\", "/"), /console-core\/service\/service\.mjs$/);
      assert.equal(calls[0].options.detached, true, "служба переживает панель");
      assert.equal(calls[0].options.env.CLAUDECODE, undefined);
      await assert.rejects(ensureSupervisor({ ...options, spawnImpl: start("error") }), /не запустилась/);
      assert.equal(await ensureSupervisor({ ...options, spawnImpl: () => assert.fail("уже работает"), status: { running: true } }), "running");
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("пути программ не зашиты мимо общего модуля; голосовые вне Windows — python3", () => {
  assert.doesNotMatch(routerSource, /claude\.exe/);
  assert.doesNotMatch(read("claude-router/pdf-render.mjs"), /Program Files|\.exe/);
  assert.doesNotMatch(read("web-panel/open.mjs"), /cmd\.exe/);
  assert.match(read("codex-bridge/voice-transcriber.mjs"), /platform === "win32" \? "python" : "python3"/);
  assert.match(read(".gitattributes"), /^\*\.sh text eol=lf$/m);
});
