// Модуль, запущенный как программа, узнаёт себя и по пути через ссылку (macOS: /var → /private/var):
// иначе команда молча ничего не делала — так падал сервер моделей на macOS в CI.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMain } from "../console-core/platform/is-main.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("isMain: прямой запуск, импорт и путь через ссылку на папку", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "is-main-"));
  t.after(() => removeTestDir(dir));
  const helper = pathToFileURL(join(ROOT, "console-core", "platform", "is-main.mjs")).href;
  const real = join(dir, "real");
  spawnSync(process.execPath, ["-e", `require("fs").mkdirSync(${JSON.stringify(real)})`], { windowsHide: true });
  writeFileSync(join(real, "cli.mjs"), `import { isMain } from ${JSON.stringify(helper)};\nconsole.log(isMain(import.meta.url) ? "main" : "imported");\n`);
  const run = (file) => { const r = spawnSync(process.execPath, [file], { windowsHide: true, encoding: "utf8" }); return r.stdout.trim() || `stderr: ${r.stderr}`; };
  assert.equal(run(join(real, "cli.mjs")), "main");
  writeFileSync(join(dir, "use.mjs"), `import ${JSON.stringify(pathToFileURL(join(real, "cli.mjs")).href)};\n`);
  assert.equal(run(join(dir, "use.mjs")), "imported");
  let linked = null;
  try { symlinkSync(real, join(dir, "link"), process.platform === "win32" ? "junction" : "dir"); linked = join(dir, "link", "cli.mjs"); } catch { /* нет прав на ссылки */ }
  if (linked) assert.equal(run(linked), "main", "через ссылку на папку");
  if (process.platform === "win32") assert.equal(run(join(real.toUpperCase(), "cli.mjs")), "main", "регистр букв на Windows не важен");
  assert.equal(isMain(import.meta.url, null), false);
});

test("в коде панели нет самодельных проверок «запущен напрямую» — только isMain", () => {
  const bad = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!name.endsWith(".mjs")) continue;
      const text = readFileSync(path, "utf8");
      if (/import\.meta\.url\s*===\s*pathToFileURL\(|===\s*fileURLToPath\(import\.meta\.url\)|fileURLToPath\(import\.meta\.url\)\s*===\s*process\.argv\[1\]/.test(text)) bad.push(relative(ROOT, path));
    }
  };
  for (const dir of ["console-core", "claude-router", "web-panel", "tools"]) walk(join(ROOT, dir));
  assert.deepEqual(bad, []);
});
