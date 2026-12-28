// Какой Codex запускают мост и панель (console-core/platform/codex-binary.mjs): тот, что
// поставлен по package-lock.json, на любой системе, и никогда — случайный из PATH.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { listCommand, readCommand } from "../codex-bridge/sandbox-profile.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const lock = JSON.parse(readFileSync(join(ROOT, "codex-bridge", "package-lock.json"), "utf8"));
const PREFIX = "node_modules/@openai/codex-";

test("путь есть для каждой системы, под которую Codex есть в package-lock.json", () => {
  const systems = Object.keys(lock.packages).filter((name) => /^node_modules\/@openai\/codex-(linux|darwin|win32)-/.test(name))
    .map((name) => name.slice(PREFIX.length));
  assert.equal(systems.length, 6, systems.join());
  for (const system of systems) {
    const [platform, arch] = system.split("-");
    const path = bundledCodexPath({ platform, arch, bridgeDir: "bridge" }).replaceAll("\\", "/");
    assert.ok(path.startsWith(`bridge/${PREFIX}${system}/vendor/`), path);
    assert.ok(path.endsWith(platform === "win32" ? "/bin/codex.exe" : "/bin/codex"), path);
  }
  assert.throws(() => bundledCodexPath({ platform: "freebsd", arch: "x64" }), /не выпускается/);
});

const exe = bundledCodexPath();
test("на этой системе программа на месте и ровно той версии, что в lock", { skip: !existsSync(exe) && "нет Codex моста (npm ci в codex-bridge)" }, () => {
  const version = execFileSync(exe, ["--version"], { encoding: "utf8", windowsHide: true });
  assert.equal(version.trim(), `codex-cli ${lock.packages["node_modules/@openai/codex"].version}`);
});

test("путь к Codex собирается в одном месте, поиска в PATH нет", () => {
  for (const dir of ["codex-bridge", "console-core", "console-core/platform", "web-panel", "claude-router"]) {
    for (const file of readdirSync(join(ROOT, dir)).filter((name) => name.endsWith(".mjs") && name !== "codex-binary.mjs")) {
      assert.doesNotMatch(readFileSync(join(ROOT, dir, file), "utf8"), /codex-win32-x64|x86_64-pc-windows-msvc|: "codex"\)/, `${dir}/${file}`);
    }
  }
});

test("проверка изоляции перечисляет папку командой своей системы", () => {
  assert.deepEqual(listCommand("C:\\x", "win32"), [`${process.env.SystemRoot || process.env.windir || "C:\\Windows"}\\System32\\cmd.exe`, "/d", "/c", "dir", "/a", "/b", "C:\\x"]);
  for (const platform of ["linux", "darwin"]) assert.deepEqual(listCommand("/x", platform), ["/bin/ls", "-a", "--", "/x"]);
  // Файл проверяется чтением: dir и ls видят его по записи в папке, даже когда он закрыт.
  assert.deepEqual(readCommand("C:\\x\\a.json", "win32"), [`${process.env.SystemRoot || process.env.windir || "C:\\Windows"}\\System32\\cmd.exe`, "/d", "/c", "copy", "/b", "C:\\x\\a.json", "nul"]);
  for (const platform of ["linux", "darwin"]) assert.deepEqual(readCommand("/x/a", platform), ["/bin/sh", "-c", ': < "$1"', "sh", "/x/a"]);
});
