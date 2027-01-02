// Проверка настоящей установки (checks.yml, install): после install/install.mjs без вопросов
// программа и данные лежат рядом в папке программ, ярлык — на рабочем столе, а панель
// поднимается из установленной папки и пишет данные туда же. Только для чистых машин CI:
// на рабочем компьютере скрипт поднял бы настоящую панель.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

if (!process.env.CI) throw new Error("только для CI");
const base = join({ win32: process.env.ProgramFiles, darwin: "/Applications" }[process.platform] ?? "/opt", "Liver");
const [app, data] = [join(base, "app"), join(base, "data")];
assert.deepEqual(readdirSync(base).sort(), ["app", "data"]);
assert.ok(existsSync(join(app, ".git")), "без .git панель не обновится");
accessSync(app, constants.W_OK);
const load = (name) => import(pathToFileURL(join(app, "console-core", name)).href);
const { hasPosixModes } = await load("platform/files.mjs");
if (hasPosixModes()) assert.equal(statSync(base).mode & 0o777, 0o700, "данные видны другим пользователям");
else {
  const rights = execFileSync("powershell.exe", ["-NoProfile", "-Command", `[IO.Directory]::GetAccessControl('${base}').Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }`], { windowsHide: true, encoding: "utf8" });
  assert.match(rights, /S-1-5-18/);
  assert.doesNotMatch(rights, /S-1-1-0\b|S-1-5-11\b|S-1-5-32-545\b/, "данные видны другим пользователям");
}

const icon = { win32: "Liver.lnk", darwin: "Liver.app" }[process.platform] ?? "liver.desktop";
assert.ok(existsSync(join(homedir(), "Desktop", icon)), `нет ярлыка ${icon}`);

// Программа окна встала вместе с Liver: первое открытие — уже новым окном.
const { windowShellStatus } = await load("window-shell.mjs");
const placed = windowShellStatus();
assert.ok(["ready", "unchecked"].includes(placed.state), JSON.stringify(placed));
const { readNewWindow } = await load("i18n.mjs");
assert.equal(readNewWindow(), true);

const out = execFileSync(process.execPath, [join(app, "web-panel", "open.mjs"), "--print-url", "--no-supervisor"], { windowsHide: true, encoding: "utf8", timeout: 90_000 });
assert.match(out, /http:\/\/127\.0\.0\.1:\d+/);
assert.ok(readdirSync(join(data, "panel")).length > 0, "панель не пишет в data рядом с программой");
assert.ok(!existsSync(join(homedir(), "Desktop", "Liver")) && !existsSync(join(homedir(), ".agent-console")), "данные появились в другом месте");
// Установка с прежней раскладкой (data/agents/<движок>): настоящий переезд с остановкой и
// подъёмом службы и панели. Агент выключен: токена у него нет.
const marker = join(data, "liver-data.json");
assert.equal(JSON.parse(readFileSync(marker, "utf8")).layout, 2, "новая установка — сразу по проектам");
writeFileSync(marker, "{}");
const work = join(homedir(), "check-project");
mkdirSync(work, { recursive: true });
const { addAgent, addProject, emptyConfig, updateRegistry } = await load("config.mjs");
const { agentStateDir } = await load("paths.mjs");
updateRegistry((config) => addAgent(addProject(config ?? emptyConfig(), { id: "demo", name: "Demo", workDir: work }), { id: "demo-bot", engine: "claude", project: "demo", enabled: false }));
mkdirSync(agentStateDir("demo-bot"), { recursive: true });
assert.equal(agentStateDir("demo-bot"), join(data, "agents", "claude", "demo-bot"));
writeFileSync(join(agentStateDir("demo-bot"), "session.id"), "s-1");
execFileSync(process.execPath, [join(app, "install", "move-to-projects.mjs"), "run"], { windowsHide: true, stdio: "inherit", timeout: 240_000, cwd: homedir() });
assert.equal(readFileSync(join(data, "projects", "demo", "demo-bot", "session.id"), "utf8"), "s-1");
assert.ok(!existsSync(join(data, "agents")));
const again = execFileSync(process.execPath, [join(app, "web-panel", "open.mjs"), "--print-url", "--no-supervisor"], { windowsHide: true, encoding: "utf8", timeout: 90_000 });
assert.match(again, /http:\/\/127\.0\.0\.1:\d+/, "панель после переезда отвечает");
assert.equal(execFileSync("git", ["status", "--porcelain"], { windowsHide: true, cwd: app, encoding: "utf8" }), "", "установка изменила файлы программы — она не сможет обновиться");
console.log(`ok: ${base}`);
process.exit(0);
