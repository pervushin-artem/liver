// Программа, подложенная в текущую папку, не запускается вместо настоящей
// (console-core/platform/exec-search.mjs, 01.12.2026). Подложенное — копия безобидной
// системной whoami.exe во временной папке.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { windowsProgram } from "../console-core/platform/exec-search.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const windowsOnly = process.platform === "win32" ? false : "только Windows";

function modules(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules") return [];
    const path = `${dir}/${entry.name}`;
    return entry.isDirectory() ? modules(path) : entry.name.endsWith(".mjs") ? [path] : [];
  });
}

test("каждый модуль, который запускает программы, отключает поиск в текущей папке", () => {
  const launching = ["console-core", "web-panel", "claude-router", "codex-bridge", "secretary-bridge", "panel"].flatMap(modules)
    .filter((path) => /^import .*"node:child_process";/m.test(readFileSync(join(ROOT, path), "utf8")));
  assert.ok(launching.length > 12, `найдено ${launching.length}`);
  for (const path of launching) {
    const text = readFileSync(join(ROOT, path), "utf8");
    // Мост Codex запускает программы только с childEnv: защиту включает child-env.mjs.
    if (path === "console-core/update-gate.mjs") assert.match(text, /^process\.env\.NoDefaultCurrentDirectoryInExePath = "1";/m, "без своих импортов: включает сам");
    else if (path.startsWith("codex-bridge/")) assert.match(text, /from "\.\/child-env\.mjs"/, path);
    else assert.match(text, /^import .*"[./]+(console-core\/)?(platform\/)?exec-search\.mjs";/m, path);
    // Системные программы Windows — только полным путём.
    assert.doesNotMatch(text, /(spawn|spawnSync|execFile|execFileSync|spawnImpl)\(\s*"(powershell|cmd|taskkill|icacls)(\.exe)?"/, path);
  }
  for (const path of ["console-core/platform/programs.mjs", "codex-bridge/sandbox-profile.mjs", "codex-bridge/state-safety.mjs"]) {
    assert.doesNotMatch(readFileSync(join(ROOT, path), "utf8"), /\["cmd\.exe"/, path);
  }
  const ps = readFileSync(join(ROOT, "panel/agent-config.ps1"), "utf8");
  assert.match(ps, /^\$env:NoDefaultCurrentDirectoryInExePath = '1'/m, "и у лаунчеров PowerShell, чтобы досталось claude и плагину");
});

test("полные пути системных программ", () => {
  const options = { platform: "win32", env: { SystemRoot: "D:\\Win" } };
  assert.equal(windowsProgram("cmd.exe", options), "D:\\Win\\System32\\cmd.exe");
  assert.equal(windowsProgram("powershell.exe", options), "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(windowsProgram("cmd.exe", { platform: "win32", env: {} }), "C:\\Windows\\System32\\cmd.exe");
  assert.equal(windowsProgram("x", { platform: "linux" }), "x");
});

test("системные программы на этой машине есть по этим путям", { skip: windowsOnly }, () => {
  for (const name of ["cmd.exe", "powershell.exe", "taskkill.exe"]) assert.ok(existsSync(windowsProgram(name)), name);
});

test("настоящий запуск: подложенная программа не запускается, без защиты — запускается", { skip: windowsOnly, timeout: 120_000 }, () => {
  const whoami = windowsProgram("whoami.exe");
  const who = execFileSync(whoami, { windowsHide: true, encoding: "utf8" }).trim().toLowerCase();
  const root = mkdtempSync(join(tmpdir(), "exec-search-"));
  try {
    for (const dir of ["project", "clean"]) mkdirSync(join(root, dir));
    // Имени planted-tool в PATH нет: с защитой запускать нечего.
    const names = ["planted-tool", "taskkill"];
    for (const name of names) copyFileSync(whoami, join(root, "project", `${name}.exe`));
    const child = join(root, "child.mjs");
    writeFileSync(child, `
import { spawnSync } from "node:child_process";
const [guard, cwd] = process.argv.slice(2);
if (guard) await import(guard);
console.log(JSON.stringify(${JSON.stringify(names)}.map((name) => String(spawnSync(name, [], { encoding: "utf8", timeout: 10000, windowsHide: true, input: "", ...(cwd ? { cwd } : {}) }).stdout ?? "").trim().toLowerCase())));
`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "nodefaultcurrentdirectoryinexepath"));
    const guards = ["console-core/platform/exec-search.mjs", "codex-bridge/child-env.mjs"].map((path) => new URL(`../${path}`, import.meta.url).href);
    for (const [place, cwd, option] of [["текущая папка", "project", ""], ["параметр cwd", "clean", join(root, "project")]]) {
      const run = (guard) => {
        const r = spawnSync(process.execPath, [child, guard, option], { cwd: join(root, cwd), env, encoding: "utf8", timeout: 60_000, windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
        return JSON.parse(r.stdout).map((out) => out === who);
      };
      assert.deepEqual(run(""), [true, true], `негатив-контроль: ${place}`);
      for (const guard of guards) assert.deepEqual(run(guard), [false, false], `${place}: ${guard}`);
    }
  } finally { removeTestDir(root); }
});
