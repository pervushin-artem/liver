// Установочный файл (docs/РАЗРАБОТКА.md, «Выпуск версии»): свои программы в PATH, подготовка
// Claude одной кнопкой, удаление, и одинаковые правила у частей трёх систем. Сам файл собирает
// и ставит на чистые машины .github/workflows/release.yml.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { bundledNode, bundledPath } from "../console-core/platform/bundled.mjs";
import { claudeInstaller, pluginInstalled, prepareClaude, setupClaude } from "../console-core/claude-setup.mjs";
import { nodeCommand } from "../desktop/panel-link.mjs";
import { electronBinary, launcherPlan } from "../install/install-desktop.mjs";
import { createWithAdmin } from "../install/install.mjs";
import { removeLaunchers } from "../install/uninstall.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), "utf8").replaceAll("\r\n", "\n");
const withDir = (fn) => { const dir = mkdtempSync(join(tmpdir(), "liver-package-")); try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };

test("PATH: свой Node первым, git и bun человека главнее принесённых; повтор ничего не меняет", () => {
  const win = { root: "C:\\L\\app\\runtime", platform: "win32", home: "C:\\U", exists: () => true };
  const path = bundledPath("C:\\Windows;C:\\Git\\cmd", win);
  assert.equal(path, "C:\\L\\app\\runtime\\node;C:\\Windows;C:\\Git\\cmd;C:\\U\\.local\\bin;C:\\L\\app\\runtime\\git\\cmd;C:\\L\\app\\runtime\\bun");
  assert.equal(bundledPath(path, win), path);
  const unix = { root: "/opt/Liver/app/runtime", home: "/h", exists: () => true };
  assert.equal(bundledPath("/usr/bin", { ...unix, platform: "linux" }), "/opt/Liver/app/runtime/node/bin:/usr/bin:/h/.local/bin:/opt/Liver/app/runtime/bin");
  // Mac без инструментов разработчика: /usr/bin/git открывает окно их установки, а не работает.
  const bare = bundledPath("/usr/bin", { ...unix, platform: "darwin", exists: (p) => !/CommandLineTools|xcode/.test(p) }).split(":");
  assert.ok(bare.indexOf("/opt/Liver/app/runtime/bin") < bare.indexOf("/usr/bin"));
  // Homebrew на Mac — и без своих программ, и перед системными /usr/bin (python3 с faster-whisper).
  const mac = bundledPath("/usr/bin", { ...unix, platform: "darwin", exists: (p) => !p.includes("runtime") }).split(":");
  assert.ok(mac.indexOf("/opt/homebrew/bin") >= 0 && mac.indexOf("/opt/homebrew/bin") < mac.indexOf("/usr/bin"), mac.join(":"));
  // Установка из репозитория: своих программ нет.
  assert.equal(bundledPath("/usr/bin", { ...unix, platform: "linux", exists: () => false }), "/usr/bin");
  assert.equal(bundledNode({ root: "/x", platform: "linux", exists: () => false }), null);
  assert.equal(nodeCommand({ env: {}, bundled: "/L/node" }).program, "/L/node");
  assert.equal(nodeCommand({ env: {}, bundled: null }).program, "node");
});

test("«Подключить» Claude: ставится только то, чего нет; сбой — словами, вход последним", () => {
  const make = ({ claude, plugin, signedIn = false, broken = "", fn = setupClaude }) => {
    const calls = [];
    const state = { claude, plugin };
    const lines = [];
    const ok = fn({
      platform: "linux", t: (key) => key, log: (line) => lines.push(line), exists: () => false, installed: () => state.plugin,
      run: (program, args) => {
        if (program === "/bin/bash") { calls.push("install"); state.claude = broken !== "install"; return 0; }
        if (args[0] === "--version") return program === "bun" || state.claude ? 0 : 1;
        if (args.join(" ") === "auth status") return signedIn ? 0 : 1;
        calls.push(args.slice(0, 2).join(" "));
        if (args[1] === "install") state.plugin = broken !== "plugin";
        return 0;
      },
    });
    return { ok, calls, last: lines.at(-1) };
  };
  assert.deepEqual(make({ claude: false, plugin: false }), { ok: true, calls: ["install", "plugin marketplace", "plugin install", "auth login"], last: "claude.setup.done" });
  assert.deepEqual(make({ claude: true, plugin: true, signedIn: true }).calls, []);
  // Установка и запуск панели (--prepare): то же без входа — окно входа не открывается.
  assert.deepEqual(make({ claude: false, plugin: false, fn: prepareClaude }), { ok: true, calls: ["install", "plugin marketplace", "plugin install"], last: "claude.setup.plugin" });
  assert.deepEqual(make({ claude: true, plugin: true, fn: prepareClaude }).calls, []);
  assert.equal(make({ claude: false, plugin: false, broken: "install", fn: prepareClaude }).ok, false);
  assert.deepEqual(make({ claude: false, plugin: false, broken: "install" }), { ok: false, calls: ["install"], last: "claude.setup.install_failed" });
  assert.equal(make({ claude: true, plugin: false, broken: "plugin" }).last, "claude.setup.plugin_failed");
  assert.match(claudeInstaller("win32")[1].at(-1), /https:\/\/claude\.ai\/install\.ps1/);
  assert.match(claudeInstaller("darwin")[1].at(-1), /https:\/\/claude\.ai\/install\.sh/);
  withDir((dir) => {
    assert.equal(pluginInstalled({ env: { CLAUDE_CONFIG_DIR: dir } }), false);
    mkdirSync(join(dir, "plugins"));
    writeFileSync(join(dir, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "telegram@claude-plugins-official": [] } }));
    assert.equal(pluginInstalled({ env: { CLAUDE_CONFIG_DIR: dir } }), true);
  });
});

test("удаление убирает только свои значки", { skip: process.platform === "win32" ? "Linux и macOS; ярлык Windows проверяет release.yml" : false }, () => withDir((home) => {
  const repo = join(home, "Liver", "app");
  const linux = launcherPlan({ repo, platform: "linux", home, desktopDir: join(home, "Desktop") });
  for (const path of [linux.path, linux.desktopPath]) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, linux.content); }
  writeFileSync(linux.desktopPath, "Exec=/other/liver\n");
  assert.deepEqual(removeLaunchers({ repo, platform: "linux", home, desktopDir: join(home, "Desktop") }), [linux.path]);
  assert.ok(existsSync(linux.desktopPath), "чужой остаётся");
  const mac = launcherPlan({ repo, platform: "darwin", home });
  mkdirSync(dirname(mac.script), { recursive: true });
  writeFileSync(mac.script, mac.content);
  symlinkSync(mac.path, mac.link);
  assert.deepEqual(removeLaunchers({ repo, platform: "darwin", home }), [mac.link, mac.path]);
  assert.ok(electronBinary(repo, "darwin"));
}));

test("папка Liver закрыта одинаково, чем бы её ни создали", () => {
  const calls = [];
  createWithAdmin("C:\\x\\Liver", { platform: "win32", run: (program, args) => { calls.push(args); return "S-1-5-21-1-2-3-1001"; } });
  const inner = Buffer.from(/'-EncodedCommand','([^']+)'/.exec(calls[1].at(-1))[1], "base64").toString("utf16le");
  const rights = (text) => [...text.matchAll(/\*(?:\$\{Sid\}|S-[\d-]+):\(OI\)\(CI\)F/g)].map(([r]) => r.replace(/\$\{Sid\}|S-1-5-21-[\d-]+/, "человек"));
  const ps = read("install/package/prepare-folder.ps1");
  assert.equal(rights(ps).length, 3);
  assert.deepEqual(rights(ps), rights(inner));
  assert.match(ps, /\/inheritance:r/);
  assert.match(read("install/package/place.sh"), /install -d -o "\$uid" -g "\$group" -m 700 "\$base"/);
});

test("Windows: папка создаётся настоящим сценарием и закрыта от других", { skip: process.platform === "win32" ? false : "только Windows" }, () => withDir((dir) => {
  const base = join(dir, "It's Мой", "Liver");
  execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "install", "package", "prepare-folder.ps1"), "-Path", base], { env: { ...process.env, USERPROFILE: join(dir, "profile") } });
  const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", "$a = [IO.Directory]::GetAccessControl($env:BASE); $a.AreAccessRulesProtected; $a.Access.Count"], { encoding: "utf8", env: { ...process.env, BASE: base } });
  assert.deepEqual(out.trim().split(/\r?\n/), ["True", "3"]);
}));

test("сборка: у каждой чужой программы адрес https и sha256 для всех систем; сценарии оболочки верны", () => {
  const parts = JSON.parse(read("tools/package-parts.json"));
  const systems = ["win32-x64", "darwin-arm64", "darwin-x64", "linux-x64"];
  for (const [name, part] of Object.entries(parts)) {
    assert.match(part.base, /^https:\/\/(nodejs\.org|github\.com)\//, name);
    const need = name === "cliclick" ? systems.filter((s) => s.startsWith("darwin")) : name === "tmux" ? systems.slice(1) : systems;
    for (const system of need) assert.match(part[system]?.[1] ?? "", /^[0-9a-f]{64}$/, `${name} ${system}`);
  }
  for (const file of ["place.sh", "macos-postinstall.sh", "linux/postinst", "linux/prerm", "linux/liver"]) {
    const path = join(ROOT, "install", "package", file);
    assert.doesNotMatch(readFileSync(path, "utf8"), /\r/, `${file}: CRLF оболочка не поймёт`);
    if (process.platform !== "win32") execFileSync("sh", ["-n", path]);
  }
  // place.sh меняет рабочую папку: архив с относительным путём он бы не нашёл.
  assert.match(read("install/package/macos-postinstall.sh"), /"\$PWD\/payload\.tar\.gz"/);
  // Путь Electron записан и в профиле AppArmor: разойдутся — окно на Ubuntu не откроется.
  assert.ok(read("install/package/linux/apparmor").includes(`profile liver ${electronBinary("/opt/Liver/app/desktop", "linux").replaceAll("\\", "/")} `));
});

// Установка из git на Ubuntu 23.10+ (16.12.2026, аудит систем): без профиля AppArmor окно
// Liver не стартует — установщик выдаёт готовые команды с тем же профилем, что у .deb.
test("Linux из git: ограничение AppArmor — команды профиля; нет ограничения или профиль есть — молчим", async () => {
  const { apparmorProfile, linuxSandboxFix } = await import("../install/install-desktop.mjs");
  const electron = "/home/u/liver/desktop/node_modules/electron/dist/electron";
  const files = (map) => (path) => { if (!(path in map)) throw new Error("нет"); return map[path]; };
  // Тот же профиль, что ставит пакет .deb, — со своим путём.
  assert.equal(apparmorProfile("/opt/Liver/app/desktop/node_modules/electron/dist/electron"), read("install/package/linux/apparmor"));
  assert.match(apparmorProfile("/home/u/my liver/electron"), /profile liver "\/home\/u\/my liver\/electron" flags/);
  const fix = linuxSandboxFix({ electron, exists: () => true, read: files({ "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "1\n" }) });
  assert.equal(fix[0], "sudo tee /etc/apparmor.d/liver >/dev/null <<'LIVER'");
  assert.equal(fix.slice(1, -2).join("\n") + "\n", apparmorProfile(electron));
  assert.deepEqual(fix.slice(-2), ["LIVER", "sudo apparmor_parser -r /etc/apparmor.d/liver"]);
  assert.equal(linuxSandboxFix({ electron, exists: () => true, read: files({ "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "0" }) }), null);
  assert.equal(linuxSandboxFix({ electron, exists: () => true, read: files({}) }), null, "ядро без этой настройки");
  assert.equal(linuxSandboxFix({ electron, exists: () => true, read: files({ "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "1", "/etc/apparmor.d/liver": apparmorProfile(electron) }) }), null);
});

test("установка = установлено всё: установщик Windows ставит Claude Code и плагин, панель — при запуске", () => {
  const iss = read("install/package/windows.iss");
  assert.match(iss, /claude-setup\.mjs"" --prepare"; WorkingDir: "\{app\}\\app"; StatusMsg: "\{cm:PreparingClaude\}"; Flags: runhidden waituntilterminated/);
  assert.match(iss, /ru\.PreparingClaude=/);
  assert.match(iss, /en\.PreparingClaude=/);
  assert.match(iss, /runtime\\voice-seed\\\*"; DestDir: "\{app\}\\app\\runtime\\voice-seed"; Flags: ignoreversion nocompression/, "распознавание голоса — в установщике, без повторного сжатия");
  const server = read("web-panel/server.mjs");
  assert.match(server, /panel\.startVoiceAuto\(\);\n\s*panel\.startClaudePrepare\(\);/, "запуск панели доставляет недостающее");
  assert.match(server, /if \(claudePrep\) throw new HttpError\(409, tr\("claude\.setup\.preparing"\)\)/, "«Подключить» ждёт фоновую установку");
  assert.match(read("tools/build-package.mjs"), /prepareSeed\(\{ into: join\(RUNTIME, "voice-seed"\) \}\)/);
});
