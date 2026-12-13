// Проверка настоящей установки (checks.yml, install): после install/install.mjs без вопросов
// программа и данные лежат рядом в папке программ, ярлык — на рабочем столе, а панель
// поднимается из установленной папки и пишет данные туда же. Только для чистых машин CI:
// на рабочем компьютере скрипт поднял бы настоящую панель.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

if (!process.env.CI) throw new Error("только для CI");
const base = join({ win32: process.env.ProgramFiles, darwin: "/Applications" }[process.platform] ?? "/opt", "Liver");
const [app, data] = [join(base, "app"), join(base, "data")];
assert.deepEqual(readdirSync(base).sort(), ["app", "data"]);
assert.ok(existsSync(join(app, ".git")), "без .git панель не обновится");
accessSync(app, constants.W_OK);
if (process.platform !== "win32") assert.equal(statSync(base).mode & 0o777, 0o700, "данные видны другим пользователям");
else {
  const rights = execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-Acl -LiteralPath '${base}').Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }`], { encoding: "utf8" });
  assert.doesNotMatch(rights, /S-1-1-0\b|S-1-5-11\b|S-1-5-32-545\b/, "данные видны другим пользователям");
}

const icon = { win32: "Liver.lnk", darwin: "Liver.command" }[process.platform] ?? "liver.desktop";
assert.ok(existsSync(join(homedir(), "Desktop", icon)), `нет ярлыка ${icon}`);

const out = execFileSync(process.execPath, [join(app, "web-panel", "open.mjs"), "--print-url", "--no-supervisor"], { encoding: "utf8", timeout: 90_000 });
assert.match(out, /http:\/\/127\.0\.0\.1:\d+/);
assert.ok(readdirSync(join(data, "panel")).length > 0, "панель не пишет в data рядом с программой");
assert.ok(!existsSync(join(homedir(), "Desktop", "Liver")) && !existsSync(join(homedir(), ".agent-console")), "данные появились в другом месте");
console.log(`ok: ${base}`);
process.exit(0);
