// Установщик (install/install.mjs): папка Liver с app и data рядом — в выбранном месте, данные
// программы там же. Настоящие папки во временном каталоге; права администратора — подменены.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { translator } from "../console-core/i18n.mjs";
import { LIVER_MARKER, liverDataRoot, ownDataRoot } from "../console-core/paths.mjs";
import { closeFromOthers, createWithAdmin, installSteps, knownPlace, liverBase, placeLiver } from "../install/install.mjs";
import { programsDir } from "../console-core/platform/paths.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const t = translator("ru");
const quiet = { t, log() {} };
async function withDir(fn) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "liver-install-")));
  try { return await fn(dir); } finally { removeTestDir(dir); }
}
const download = (dir) => { mkdirSync(join(dir, ".git"), { recursive: true }); writeFileSync(join(dir, "README.md"), "liver"); return dir; };
const HOME = { USERPROFILE: userInfo().homedir, HOME: userInfo().homedir };

test("место: папка программ по умолчанию; своя — с кавычками, ~, относительная и сама Liver", () => {
  assert.equal(programsDir({ platform: "win32", env: { ProgramFiles: "C:\\Program Files" } }), "C:\\Program Files");
  assert.deepEqual(["darwin", "linux"].map((platform) => programsDir({ platform, env: {} })), ["/Applications", "/opt"]);
  const cwd = join(ROOT, "x");
  assert.equal(liverBase("y", { cwd }), join(cwd, "y", "Liver"));
  assert.equal(liverBase(` "${join(cwd, "a b")}" `, { cwd }), join(cwd, "a b", "Liver"));
  assert.equal(liverBase(join(cwd, "Liver"), { cwd }), join(cwd, "Liver"), "Liver в Liver не вкладывается");
  assert.equal(liverBase("~/z", { cwd, home: join(ROOT, "h") }), join(ROOT, "h", "z", "Liver"));
});

test("скачанное становится Liver/app, данные — рядом и с меткой; вторая установка туда же — отказ", () => withDir((dir) => {
  const repo = download(join(dir, "liver-setup"));
  const base = join(dir, "Programs", "Liver");
  assert.deepEqual(placeLiver({ base, repo, ...quiet }), { app: join(base, "app"), leftover: null });
  assert.deepEqual(readdirSync(base).sort(), ["app", "data"]);
  assert.deepEqual(readdirSync(join(base, "data")), [LIVER_MARKER]);
  assert.ok(existsSync(join(base, "app", ".git")) && !existsSync(repo));
  assert.throws(() => placeLiver({ base, repo: download(join(dir, "again")), ...quiet }), /уже есть программа/);
  assert.ok(existsSync(join(dir, "again", "README.md")), "скачанное цело");
  // Программу удалили, данные остались: новая встаёт к ним, метка прежняя.
  rmSync(join(base, "app"), { recursive: true });
  writeFileSync(join(base, "data", LIVER_MARKER), "прежняя");
  placeLiver({ base, repo: join(dir, "again"), ...quiet });
  assert.equal(readFileSync(join(base, "data", LIVER_MARKER), "utf8"), "прежняя");
}));

test("скачали в папку liver там, где будет Liver; занято, чужой диск, внутрь себя", () => withDir((dir) => {
  const repo = download(join(dir, "Liver"));
  const fail = () => { throw Object.assign(new Error("busy"), { code: "EPERM" }); };
  assert.throws(() => placeLiver({ base: repo, repo, ...quiet, rename: fail }), /выйдите из неё/);
  placeLiver({ base: repo, repo, ...quiet });
  assert.deepEqual(readdirSync(dir), ["Liver"]);
  assert.deepEqual(readdirSync(repo).sort(), ["app", "data"]);
  assert.ok(existsSync(join(repo, "app", "README.md")));
  const other = download(join(dir, "setup"));
  assert.equal(placeLiver({ base: join(dir, "d", "Liver"), repo: other, ...quiet, rename: fail }).leftover, other, "не перенеслось — копия");
  assert.ok(existsSync(join(dir, "d", "Liver", "app", "README.md")));
  assert.throws(() => placeLiver({ base: join(other, "Liver"), repo: other, ...quiet }), /внутрь скачанной/);
}));

test("папка программ: права один раз и только на новую папку; отказ — понятная ошибка, скачанное цело", { skip: process.platform === "win32" || process.getuid?.() === 0 ? "права проверяются на Linux и macOS обычным пользователем" : false }, () => withDir((dir) => {
  const programs = join(dir, "opt");
  mkdirSync(programs, { mode: 0o555 });
  const repo = download(join(dir, "setup"));
  const base = join(programs, "Liver");
  assert.throws(() => placeLiver({ base, repo, ...quiet, admin: () => { throw new Error("нет"); } }), /Нет права писать/);
  assert.ok(existsSync(join(repo, "README.md")));
  execFileSync("chmod", ["755", programs], { windowsHide: true });
}));

test("запрос прав: Windows — новая папка только владельцу, по SID; Linux и macOS — sudo install", () => {
  const calls = [];
  createWithAdmin("C:\\Program Files\\It's\\Liver", { platform: "win32", run: (program, args) => { calls.push([program, ...args]); return "S-1-5-21-1-2-3-1001\r\n"; } });
  assert.match(calls[1].at(-1), /-Verb RunAs .*-Wait .*exit \$p\.ExitCode/);
  // Системные программы — полным путём из System32, и в окне администратора тоже: не первая по PATH.
  const ps = /^[A-Z]:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i;
  assert.ok(calls.every(([program]) => ps.test(program)), calls.map(([p]) => p).join());
  assert.match(calls[1].at(-1), /Start-Process -FilePath '[A-Z]:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe' -Verb RunAs/i);
  const inner = Buffer.from(/'-EncodedCommand','([^']+)'/.exec(calls[1].at(-1))[1], "base64").toString("utf16le");
  assert.match(inner, /New-Item -ItemType Directory -Path 'C:\\Program Files\\It''s\\Liver' \|/, "существующую папку New-Item не примет");
  assert.match(inner, /\/inheritance:r \/grant:r '\*S-1-5-21-1-2-3-1001:\(OI\)\(CI\)F' '\*S-1-5-18:[^']+' '\*S-1-5-32-544:[^']+' /);
  assert.match(inner, /& '[A-Z]:\\Windows\\System32\\icacls\.exe' 'C:/i, "icacls в окне администратора — полным путём");
  assert.throws(() => createWithAdmin("C:\\x", { platform: "win32", run: () => "'; calc" }), /no SID/);
  const unix = [];
  createWithAdmin("/opt/Liver", { platform: "linux", uid: 1000, gid: 1000, run: (program, args) => unix.push([program, ...args]) });
  assert.deepEqual(unix, [["sudo", "install", "-d", "-o", "1000", "-g", "1000", "-m", "700", "/opt/Liver"]]);
});

test("новая папка Liver закрыта от других пользователей компьютера и без запроса прав", () => withDir((dir) => {
  const base = join(dir, "Liver");
  placeLiver({ base, repo: download(join(dir, "setup")), ...quiet });
  if (process.platform !== "win32") { assert.equal(statSync(base).mode & 0o777, 0o700); return; }
  // Вне профиля (здесь профилем названа другая папка) — настоящий icacls: ни наследования, ни «Все».
  closeFromOthers(base, { home: join(dir, "profile") });
  const rights = execFileSync("powershell.exe", ["-NoProfile", "-Command", `$a = [IO.Directory]::GetAccessControl('${base}'); $a.AreAccessRulesProtected; $a.Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }`], { windowsHide: true, encoding: "utf8" }).trim().split(/\r?\n/);
  assert.equal(rights.shift(), "True");
  assert.equal(new Set(rights).size, 3, rights.join());
  assert.ok(rights.every((sid) => sid === "S-1-5-18" || sid === "S-1-5-32-544" || sid.startsWith("S-1-5-21-")), rights.join());
  writeFileSync(join(base, "data", "x"), "");
}));

test("что запускается после раскладки", () => {
  const names = (options) => installSteps({ app: "/L/app", ...options }).map((s) => [s.program, ...s.args].join(" ").replaceAll("\\", "/"));
  const win = names({ platform: "win32", autostart: true });
  assert.ok(/^npm\.cmd ci/.test(win[0]) && /install\.ps1 -Autostart$/.test(win[1]) && win.length === 2);
  assert.match(win[1], /^[A-Z]:\/Windows\/System32\/WindowsPowerShell\/v1\.0\/powershell\.exe /i, "install.ps1 — полным путём");
  const linux = names({ platform: "linux", autostart: true });
  assert.deepEqual(linux.map((s) => /install\/([\w-]+)\.mjs/.exec(s)[1]), ["setup", "install-desktop", "autostart"]);
  assert.equal(names({ platform: "darwin" }).length, 2);
  // Из установочного файла: библиотеки уже внутри, npm и сеть не нужны.
  assert.deepEqual(names({ platform: "win32", packaged: true }).map((s) => /([\w-]+\.(?:ps1|mjs))/.exec(s)[1]), ["install.ps1"]);
  assert.deepEqual(names({ platform: "darwin", packaged: true }).map((s) => /install\/([\w-]+)\.mjs/.exec(s)[1]), ["install-desktop"]);
});

test("данные — рядом с установленной программой; подставной профиль до них не доходит", () => withDir((dir) => {
  const base = join(dir, "Liver");
  const app = join(base, "app");
  for (const part of ["console-core", "panel", "locales"]) cpSync(join(ROOT, part), join(app, part), { recursive: true });
  assert.equal(ownDataRoot(HOME, app), null, "метки нет");
  mkdirSync(join(base, "data"));
  writeFileSync(join(base, "data", LIVER_MARKER), "{}");
  assert.equal(liverDataRoot(HOME, app), join(base, "data"));
  assert.equal(liverDataRoot({ USERPROFILE: dir, HOME: dir }, app), null);
  assert.deepEqual(knownPlace({ repo: app, env: HOME }), { inPlace: true });
  assert.deepEqual(knownPlace({ repo: join(dir, "Liver", "app"), env: { USERPROFILE: dir, HOME: dir } }), { base }, "скачали сразу в Liver/app");
  const old = join(dir, "old");
  mkdirSync(join(old, "Desktop", "Liver", "data", "panel"), { recursive: true });
  assert.deepEqual(knownPlace({ repo: join(dir, "liver-setup"), env: { USERPROFILE: old, HOME: old }, platform: "darwin" }), { inPlace: true }, "панель уже работает с данными на рабочем столе — не новая установка");
  // Настоящие процессы из установленной папки: Node и PowerShell называют одно место.
  const env = { ...process.env, ...HOME };
  for (const name of ["AGENT_CONSOLE_HOME", "AGENT_CONSOLE_CLAUDE_CHANNELS", "AGENT_CONSOLE_CODEX_CHANNELS", "AGENT_CONSOLE_SECRETARY_HOME"]) delete env[name];
  const paths = pathToFileURL(join(app, "console-core", "paths.mjs")).href;
  assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", `import { consoleHome } from "${paths}"; process.stdout.write(consoleHome())`], { windowsHide: true, env, encoding: "utf8" }), join(base, "data", "panel"));
  if (process.platform !== "win32") return;
  for (const script of [". .\\agent-config.ps1; Get-AgentConsoleHome", ". .\\i18n.ps1; Get-PanelI18nHome"]) {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`], { windowsHide: true, env, cwd: join(app, "panel"), encoding: "utf8" });
    assert.equal(out.trim(), join(base, "data", "panel"), script);
  }
}));

test("README и сайт ведут на те же установочные файлы, что собирает выпуск", () => {
  const read = (file) => readFileSync(join(ROOT, file), "utf8");
  const files = ["Liver-Setup-Windows.exe", "Liver-Mac-Apple.pkg", "Liver-Mac-Intel.pkg", "Liver-Linux.deb", "Liver-Linux-ARM.deb"];
  for (const file of ["README.md", "README.ru.md", "site/index.html"]) {
    const links = new Set([...read(file).matchAll(/liver\/releases\/latest\/download\/([\w.-]+)/g)].map((m) => m[1]));
    assert.deepEqual([...links].sort(), [...files].sort(), file);
  }
  for (const file of ["README.md", "README.ru.md"]) assert.match(read(file), /node liver-setup\/install\/install\.mjs/, file);
  const build = read("tools/build-package.mjs");
  assert.ok(build.includes('Liver-Mac-${process.arch === "arm64" ? "Apple" : "Intel"}.pkg'));
  assert.match(read("install/package/windows.iss"), /OutputBaseFilename=Liver-Setup-Windows/);
});

// Владелец, 16.12.2026: Linux — для всех компьютеров, и для ARM тоже.
test("Linux собирается и для x64, и для ARM: свои части, процессор dpkg и постоянные имена", async () => {
  const { debArch, linuxPackageName } = await import("../tools/build-package.mjs");
  assert.equal(debArch("x64"), "amd64");
  assert.equal(debArch("arm64"), "arm64");
  assert.throws(() => debArch("ia32"));
  assert.equal(linuxPackageName("x64"), "Liver-Linux.deb");
  assert.equal(linuxPackageName("arm64"), "Liver-Linux-ARM.deb");
  const parts = JSON.parse(readFileSync(join(ROOT, "tools", "package-parts.json"), "utf8"));
  for (const name of ["node", "git", "bun", "tmux"]) {
    for (const target of ["linux-x64", "linux-arm64"]) {
      const entry = parts[name]?.[target];
      assert.ok(entry, `${name} ${target}`);
      assert.match(entry[1], /^[0-9a-f]{64}$/, `${name} ${target}: sha256`);
    }
  }
  assert.match(readFileSync(join(ROOT, "install", "package", "linux", "control"), "utf8"), /^Architecture: @ARCH@$/m);
  const release = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.equal((release.match(/ubuntu-24\.04-arm/g) ?? []).length, 2, "ARM в сборке и в проверке установки");
});
