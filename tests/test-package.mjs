// Установочный файл (docs/РАЗРАБОТКА.md, «Выпуск версии»): свои программы в PATH, подготовка
// Claude одной кнопкой, удаление, и одинаковые правила у частей трёх систем. Сам файл собирает
// и ставит на чистые машины .github/workflows/release.yml.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { bundledNode, bundledPath } from "../console-core/platform/bundled.mjs";
import { claudeInstaller } from "../console-core/platform/programs.mjs";
import { pluginInstalled, prepareClaude, setupClaude } from "../console-core/claude-setup.mjs";
import { nodeCommand } from "../desktop/panel-link.mjs";
import { electronBinary, launcherPlan } from "../install/install-desktop.mjs";
import { createWithAdmin } from "../install/install.mjs";
import { removeLaunchers } from "../install/uninstall.mjs";
import { FFMPEG_FILE, ffmpegNotice } from "../console-core/runtime-parts.mjs";
import { partFiles, placeFfmpeg } from "../tools/build-package.mjs";
import { signedByMicrosoft } from "../console-core/platform/webview2.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), "utf8").replaceAll("\r\n", "\n");
const withDir = (fn) => { const dir = mkdtempSync(join(tmpdir(), "liver-package-")); try { return fn(dir); } finally { removeTestDir(dir); } };

test("PATH: свой Node первым, git, bun и ffmpeg человека главнее принесённых; повтор ничего не меняет", () => {
  const win = { root: "C:\\L\\app\\runtime", platform: "win32", home: "C:\\U", exists: () => true };
  const path = bundledPath("C:\\Windows;C:\\ffmpeg\\bin;C:\\Git\\cmd", win);
  assert.equal(path, "C:\\L\\app\\runtime\\node;C:\\Windows;C:\\ffmpeg\\bin;C:\\Git\\cmd;C:\\U\\.local\\bin;C:\\L\\app\\runtime\\git\\cmd;C:\\L\\app\\runtime\\bun;C:\\L\\app\\runtime\\ffmpeg");
  assert.equal(bundledPath(path, win), path);
  assert.equal(bundledPath(path.replaceAll("runtime", "RUNTIME"), win), path.replaceAll("runtime", "RUNTIME"), "Windows: регистр не различается");
  const unix = { root: "/opt/Liver/app/runtime", home: "/h", exists: () => true };
  assert.equal(bundledPath("/usr/bin", { ...unix, platform: "linux" }), "/opt/Liver/app/runtime/node/bin:/usr/bin:/h/.local/bin:/opt/Liver/app/runtime/bin");
  // Mac без инструментов разработчика: /usr/bin/git открывает окно их установки, а не работает.
  const bare = bundledPath("/usr/bin", { ...unix, platform: "darwin", exists: (p) => !/CommandLineTools|xcode/.test(p) }).split(":");
  assert.ok(bare.indexOf("/opt/Liver/app/runtime/bin") < bare.indexOf("/usr/bin"));
  // …но Homebrew человека (его ffmpeg) и тогда раньше принесённого.
  assert.ok(bare.indexOf("/opt/homebrew/bin") >= 0 && bare.indexOf("/opt/homebrew/bin") < bare.indexOf("/opt/Liver/app/runtime/bin"), bare.join(":"));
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
      platform: "linux", t: (key) => key, log: (line) => lines.push(line), exists: () => false, installed: () => state.plugin, pluginPath: () => null,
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
  // Claude Code и плагин ставит сам пакет (как Windows), сбой сети установку не роняет.
  assert.match(read("install/package/place.sh"), /"\$base\/app\/console-core\/claude-setup\.mjs" --prepare \\\s*\|\| echo/);
});

test("Windows: папка создаётся настоящим сценарием и закрыта от других", { skip: process.platform === "win32" ? false : "только Windows" }, () => withDir((dir) => {
  const base = join(dir, "It's Мой", "Liver");
  execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "install", "package", "prepare-folder.ps1"), "-Path", base], { windowsHide: true, env: { ...process.env, USERPROFILE: join(dir, "profile") } });
  const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", "$a = [IO.Directory]::GetAccessControl($env:BASE); $a.AreAccessRulesProtected; $a.Access.Count"], { windowsHide: true, encoding: "utf8", env: { ...process.env, BASE: base } });
  assert.deepEqual(out.trim().split(/\r?\n/), ["True", "3"]);
}));

test("сборка: у каждой чужой программы адрес https и sha256 для всех систем; сценарии оболочки верны", () => {
  const parts = JSON.parse(read("tools/package-parts.json"));
  const systems = ["win32-x64", "darwin-arm64", "darwin-x64", "linux-x64"];
  for (const [name, part] of Object.entries(parts)) {
    assert.match(part.base, name === "webview2" ? /^https:\/\/[\w.-]+\.microsoft\.com\// : /^https:\/\/(nodejs\.org|github\.com)\//, name);
    const need = name === "cliclick" ? systems.filter((s) => s.startsWith("darwin")) : name === "tmux" ? systems.slice(1) : name === "webview2" ? ["win32-x64"] : systems;
    for (const system of need) {
      const files = partFiles(part, system);
      assert.ok(files.length, `${name} ${system}`);
      for (const [url, sha] of files) {
        assert.match(url, name === "webview2" ? /^https:\/\/[^/]+\/.+\.exe$/ : /^https:\/\/[^/]+\/.+\.(zip|tar\.gz|tar\.xz)$/, `${name} ${system}`);
        assert.match(sha, /^[0-9a-f]{64}$/, `${name} ${system}`);
      }
    }
  }
  for (const file of ["place.sh", "macos-postinstall.sh", "linux/postinst", "linux/prerm", "linux/liver", "linux/tell-offline.sh"]) {
    const path = join(ROOT, "install", "package", file);
    assert.doesNotMatch(readFileSync(path, "utf8"), /\r/, `${file}: CRLF оболочка не поймёт`);
    if (process.platform !== "win32") execFileSync("sh", ["-n", path], { windowsHide: true });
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

// Владелец, 29.12.2026: установка требует интернета и доводит программу до последней правки main.
// Здесь — порядок шагов чтением; что сценарии собираются и работают, проверяет сборка выпуска
// (ISCC, настоящая установка на чистых машинах, tools/check-package.mjs).
test("установка: без сети не начинается, в конце — до последней правки; не вышло — панель доделает", () => {
  const iss = read("install/package/windows.iss");
  const prepare = iss.slice(iss.indexOf("function PrepareToInstall"), iss.indexOf("procedure CurStepChanged"));
  assert.ok(prepare.indexOf("check-online.ps1") >= 0 && prepare.indexOf("check-online.ps1") < prepare.indexOf("prepare-folder.ps1"), "сеть — до создания папки и раскладки");
  assert.match(prepare, /Result := CustomMessage\('NeedInternet'\);\s*exit;/);
  for (const lang of ["en", "ru"]) assert.match(iss, new RegExp(`^${lang}\\.(NeedInternet|Updating|FinishLater)=`, "m"));
  const post = iss.slice(iss.indexOf("procedure CurStepChanged"));
  assert.ok(post.indexOf("'install.mjs'") < post.indexOf("'finish-install.mjs'"), "до последней правки — после install.mjs");
  // Сеть проверяет тот же git, что потом обновляет, с прокси системы (git его сам не берёт).
  const online = read("install/package/check-online.ps1");
  assert.match(online, /Invoke-LiverGit @\('ls-remote', '--exit-code', \$Url, 'refs\/heads\/main'\)/);
  assert.match(online, /GetSystemWebProxy\(\)\.GetProxy/);
  assert.match(online, /EnvironmentVariables\['HTTPS_PROXY'\] = \$script:Proxy/);
  assert.match(online, /'--get-urlmatch', 'http\.proxy'/, "свой http.proxy у git — главнее");
  assert.match(iss, /Source: "\{#Payload\}\\app\\runtime\\git\\\*"; DestDir: "\{tmp\}\\git"; Flags: dontcopy recursesubdirs/);
  assert.match(prepare, /ExtractTemporaryFiles\('\{tmp\}\\git\\\*'\)/);
  assert.match(prepare, /Git := ' -Git "' \+ ExpandConstant\('\{tmp\}\\git\\cmd\\git\.exe'\) \+ '"';/);
  assert.match(online, /@\(128, 2, -1\) -contains \$answer\.Code/, "git сломан (не запустился) — запасная проверка, а не «нет сети»");
  assert.match(prepare, /-Url "\{#Origin\}"' \+ Git,/, "не извлёкся — без пустого -Git (PowerShell счёл бы его пропущенным)");
  assert.match(iss, /#define Origin "https:\/\/github\.com\/pervushin-artem\/liver\.git"/);
  assert.ok(readFileSync(join(ROOT, "install", "package", "check-online.ps1")).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), "PowerShell с не-ASCII — с BOM");
  const place = read("install/package/place.sh");
  const lsRemote = place.indexOf("ls-remote --exit-code origin refs/heads/main");
  assert.ok(lsRemote > place.indexOf("tar -xzf") && lsRemote < place.indexOf('mv "$base/app.new" "$base/app"'), "без сети на месте ничего не остаётся");
  assert.match(place, /rm -rf "\$base\/app\.new"\n(\s*#.*\n)*\s*\[ -z "\$made" \] \|\| rmdir "\$base"[^\n]*\n\s*echo "Liver: для установки нужен интернет[^"]*\/ installing Liver needs the internet[^"]*" >&2\n\s*exit 75/,
    "и папку, созданную этим запуском, — пустая /opt/Liver или /Applications/Liver не остаётся");
  assert.match(place, /made=\n\[ -d "\$base" \] \|\| \{ install -d [^}]*; made=1; \}/);
  // env -i чистит окружение, но прокси сохраняются: без них git за прокси сказал бы «нет сети».
  for (const name of ["http_proxy", "https_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]) assert.match(place, new RegExp(`for v in [^\\n]*\\b${name}\\b`), name);
  assert.match(place, /switch_user env -i "\$@"/);
  assert.ok(place.indexOf('"$base/app/install/finish-install.mjs"') > place.indexOf('"$base/app/install/install.mjs"'), "до последней правки — после install.mjs");
  assert.match(place, /finish-install\.mjs" \|\| true/, "пропавшая сеть установку не роняет");
  // Установщик собран с веткой обновлений на своей правке.
  assert.match(read("tools/build-package.mjs"), /git\("update-ref", "refs\/remotes\/origin\/main", sha\)/);
});

test("установка = установлено всё: установщик Windows ставит Claude Code и плагин, панель — при запуске", () => {
  const iss = read("install/package/windows.iss");
  assert.match(iss, /claude-setup\.mjs"" --prepare"; WorkingDir: "\{app\}\\app"; StatusMsg: "\{cm:PreparingClaude\}"; Flags: runhidden waituntilterminated/);
  assert.match(iss, /ru\.PreparingClaude=/);
  // Окно установки — просто «Liver», без номера: установщик ставит последнюю версию, а не свою
  // (владелец 29.12). Номер для системы — трёхчастный, в списке программ.
  assert.match(iss, /AppVersion=\{#Version\}\r?\nAppVerName=Liver\r?\n/);
  assert.match(read("tools/build-package.mjs"), /`\/DVersion=\$\{version\}`, `\/DDisplayVersion=\$\{formatVersion\(version\)\}`/);
  assert.match(iss, /en\.PreparingClaude=/);
  assert.match(iss, /runtime\\voice-seed\\\*"; DestDir: "\{app\}\\app\\runtime\\voice-seed"; Flags: ignoreversion nocompression/, "распознавание голоса — в установщике, без повторного сжатия");
  const server = read("web-panel/server.mjs");
  assert.match(server, /panel\.startVoiceAuto\(\);\n\s*panel\.startClaudePrepare\(\);\n\s*panel\.startFfmpegEnsure\(\);/, "запуск панели доставляет недостающее");
  assert.match(server, /if \(!process\.env\.NODE_TEST_CONTEXT && process\.env\.AGENT_CONSOLE_TEST !== "1"\) \{\n\s*panel\.startVoiceAuto/, "под проверками — не качает и не ставит");
  assert.match(read("web-panel/server-accounts.mjs"), /if \(claudePrep\) throw new HttpError\(409, tr\("claude\.setup\.preparing"\)\)/, "«Подключить» ждёт фоновую установку");
  assert.match(read("tools/build-package.mjs"), /prepareSeed\(\{ into: join\(RUNTIME, "voice-seed"\) \}\)/);
});

// Установка — это установлено всё (владелец, 27.12.2026): ffmpeg и ffprobe едут в установочном файле.
test("движок WebView2 в установщике Windows: ставится только там, где его нет; файл закреплён и подписан Microsoft", () => {
  const iss = read("install/package/windows.iss");
  assert.match(iss, /Source: "\{#Webview\}"; DestName: "webview2\.exe"; Flags: dontcopy nocompression/);
  const webview = iss.slice(iss.indexOf("procedure InstallWebview"), iss.indexOf("procedure CurStepChanged"));
  assert.ok(webview.indexOf("'needed'") < webview.indexOf("ExtractTemporaryFile('webview2.exe')") && webview.indexOf("ExtractTemporaryFile('webview2.exe')") < webview.indexOf("'install \""), "сначала спросить, потом извлечь и поставить");
  const post = iss.slice(iss.indexOf("procedure CurStepChanged"));
  assert.ok(post.indexOf("if not Ready") < post.indexOf("InstallWebview;") && post.indexOf("InstallWebview;") < post.indexOf("'finish-install.mjs'"), "до обновления: оно проверяет программу окна");
  const { webview2 } = JSON.parse(read("tools/package-parts.json"));
  const [[url, sha256]] = partFiles(webview2, "win32-x64");
  assert.match(url, /^https:\/\/[\w.-]+\.microsoft\.com\/.+\/MicrosoftEdgeWebView2RuntimeInstallerX64\.exe$/, "у самой Microsoft: своего выпуска нет");
  assert.match(iss, /en\.Parts=.*WebView2.*terms/);
  assert.match(iss, /Result := Result \+ CustomMessage\('Parts'\)/, "условия названы до установки");
  assert.match(sha256, /^[0-9a-f]{64}$/);
  assert.ok(signedByMicrosoft("Valid|CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US\r\n"));
  for (const answer of ["HashMismatch|CN=Microsoft Corporation, O=Microsoft Corporation, C=US", "Valid|CN=O=Microsoft Corporation Ltd, O=Other, C=US", "Valid|CN=x, O=Microsoft Corporation Ltd", "NotSigned|", "", "Valid|CN=\"x, O=Microsoft Corporation, y\", O=Other", "Valid|CN=x|O=Microsoft Corporation"]) assert.ok(!signedByMicrosoft(answer), answer);
});

test("ffmpeg в установочном файле: закреплённые сборки, только ffmpeg и ffprobe, лицензия рядом, PATH у всех", () => withDir((dir) => {
  const parts = JSON.parse(read("tools/package-parts.json"));
  const ff = parts.ffmpeg;
  // Windows и Linux — LGPL-сборки FFmpeg-Builds с общим base, macOS — два подписанных архива martin-riedl.de.
  for (const system of ["win32-x64", "linux-x64", "linux-arm64"]) {
    const [[url]] = partFiles(ff, system);
    assert.ok(url.startsWith(ff.base) && /-lgpl(-shared)?-9\.1\.(zip|tar\.xz)$/.test(url), url);
  }
  for (const system of ["darwin-arm64", "darwin-x64"]) {
    assert.deepEqual(partFiles(ff, system).map(([url]) => url.replace(/^https:\/\/ffmpeg\.martin-riedl\.de\/download\/macos\/(arm64|amd64)\/\d+_9\.1\//, "")), ["ffmpeg.zip", "ffprobe.zip"]);
  }
  assert.deepEqual(partFiles({ base: "https://x/", t: ["a.zip", "1"] }, "t"), [["https://x/a.zip", "1"]], "прежний вид — как был");
  assert.deepEqual(partFiles({ base: "https://x/" }, "t"), []);

  assert.deepEqual(["ffmpeg", "ffprobe", "ffmpeg.exe", "avcodec-63.dll", "ffplay", "ffplay.exe", "LICENSE.txt", "ffmpeg.1"].filter((n) => FFMPEG_FILE.test(n)), ["ffmpeg", "ffprobe", "ffmpeg.exe", "avcodec-63.dll"]);
  // Раскладка на настоящих файлах: из архива BtbN (папка bin, LICENSE.txt) и из архивов macOS (в корне).
  const gpl = join(ROOT, "install", "package", "licenses", "gpl-3.0.txt");
  assert.match(readFileSync(gpl, "utf8"), /^\s*GNU GENERAL PUBLIC LICENSE\s+Version 3, 29 June 2007/);
  const btbn = join(dir, "btbn");
  mkdirSync(join(btbn, "bin"), { recursive: true });
  for (const name of ["ffmpeg.exe", "ffprobe.exe", "ffplay.exe", "avcodec-63.dll"]) writeFileSync(join(btbn, "bin", name), name);
  writeFileSync(join(btbn, "LICENSE.txt"), "GNU LESSER GENERAL PUBLIC LICENSE");
  const runtime = join(dir, "runtime");
  mkdirSync(runtime);
  placeFfmpeg(btbn, join(runtime, "ffmpeg"), { runtime, platform: "win32", gpl });
  assert.deepEqual(readdirSync(join(runtime, "ffmpeg")).sort(), ["avcodec-63.dll", "ffmpeg.exe", "ffprobe.exe"]);
  let notice = readFileSync(join(runtime, "NOTICE-ffmpeg.txt"), "utf8");
  assert.ok(notice.startsWith(ffmpegNotice("win32")) && notice.includes("GNU LESSER GENERAL PUBLIC LICENSE") && notice.includes("GNU GENERAL PUBLIC LICENSE"));
  assert.match(notice, /LGPL[\s\S]*https:\/\/ffmpeg\.org\/releases\/ffmpeg-9\.1\.tar\.xz/);
  const mac = join(dir, "mac");
  mkdirSync(mac);
  for (const name of ["ffmpeg", "ffprobe"]) writeFileSync(join(mac, name), name);
  placeFfmpeg(mac, join(runtime, "bin"), { runtime, platform: "darwin", gpl });
  assert.deepEqual(readdirSync(join(runtime, "bin")).sort(), ["ffmpeg", "ffprobe"]);
  notice = readFileSync(join(runtime, "NOTICE-ffmpeg.txt"), "utf8");
  assert.match(notice, /martin-riedl\.de[\s\S]*GPL version 3[\s\S]*https:\/\/ffmpeg\.org\/releases\/ffmpeg-9\.1\.tar\.xz[\s\S]*GNU GENERAL PUBLIC LICENSE/);
  assert.throws(() => placeFfmpeg(join(dir, "btbn"), join(dir, "x"), { runtime, platform: "linux", gpl }), /нет ffmpeg/, "в архиве не той системы — громкая ошибка");

  // Сборка: ffmpeg кладётся на всех системах, на Windows — в runtime/ffmpeg, иначе к tmux в runtime/bin.
  const build = read("tools/build-package.mjs");
  assert.match(build, /const ffmpeg = await part\("ffmpeg"\);\n\s*if \(win\) return placeFfmpeg\(ffmpeg, join\(RUNTIME, "ffmpeg"\)\);/);
  assert.match(build, /mkdirSync\(bin\);\n\s*placeFfmpeg\(ffmpeg, bin\);/);
  // На чистой машине оба запускаются по имени со своим PATH.
  const check = read("tools/check-package.mjs");
  for (const name of ["ffmpeg", "ffprobe"]) assert.ok(check.includes(`${name}: "runtime/ffmpeg/${name}.exe"`) && check.includes(`${name}: "runtime/bin/${name}"`), name);
  assert.match(check, /for \(const name of \["ffmpeg", "ffprobe"\]\) \{\n\s*const result = spawnSync\(name, \["-version"\]/);
  // Окна лаунчеров, открытые мимо панели, получают те же папки и тоже последними.
  assert.match(read("panel/agent-config.ps1"), /foreach \(\$bundledSub in @\('git\\cmd', 'bun', 'ffmpeg'\)\)[\s\S]*\$env:PATH = "\$env:PATH;\$bundledDir"/);
  // Ни один вызов ffmpeg не идёт мимо PATH: имя по умолчанию, а не свой путь или поиск.
  for (const file of ["console-core/video-note.mjs", "console-core/motion-frames.mjs", "claude-router/video-meta.mjs", "console-core/motion-note.mjs"]) {
    assert.match(read(file), /ffmpeg = "ffmpeg", ffprobe = "ffprobe"|ffprobe = "ffprobe", ffmpeg = "ffmpeg"/, file);
  }
  assert.match(read("codex-bridge/voice-transcriber.mjs"), /ffmpeg = "ffmpeg" \} = \{\}\) \{/);
}));

test("проверка установщика обновляет кодом прошлой версии — отдельным процессом на её файлах", () => {
  // Модуль, загруженный из новой версии, после отката на прошлую метку подтягивал бы свои новые
  // файлы (выпуск 1.3001 упал на runtime-parts.mjs) — а у человека обновляет код прошлой версии.
  const check = readFileSync(new URL("../tools/check-package.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const block = check.slice(check.indexOf('git("checkout", "-q", "-B", "main", previous);'), check.indexOf("finally {", check.indexOf('git("checkout", "-q", "-B", "main", previous);')));
  assert.match(block, /spawnSync\(process\.execPath, \["--input-type=module", "-e", script\]/);
  assert.match(block, /m\.applyUpdate\(/);
  assert.doesNotMatch(block, /await applyUpdate\(/, "не модулем новой версии");
});

test("Linux: всё для работы ставит сам пакет — управление компьютером и распаковка частей обновления — в Depends", () => {
  const control = read("install/package/linux/control");
  const depends = /^Depends: (.+)$/m.exec(control)[1].split(/,\s*/);
  for (const name of ["xdotool", "imagemagick", "libnotify-bin", "unzip", "xz-utils", "curl"]) assert.ok(depends.includes(name), name);
  assert.doesNotMatch(/^Recommends: (.+)$/m.exec(control)[1], /xdotool|imagemagick|libnotify/);
});

test("плагин Telegram: библиотеки ставятся при подготовке Claude, а не при первом запуске агента", async () => {
  const { pluginInstallPath } = await import("../console-core/claude-setup.mjs");
  const calls = [];
  const lines = [];
  const run = (program, args, options = {}) => { calls.push([program, ...args, options.cwd ?? ""].join(" ")); return 0; };
  const base = { platform: "linux", t: (k) => k, log: (l) => lines.push(l), installed: () => true, run, pluginPath: () => "/p/telegram/0.0.7" };
  assert.equal(prepareClaude({ ...base, exists: (p) => p === "/p/telegram/0.0.7" }), true);
  assert.ok(calls.includes("bun install --no-summary /p/telegram/0.0.7"), calls.join("\n"));
  calls.length = 0;
  prepareClaude({ ...base, exists: () => true });
  assert.ok(!calls.some((c) => c.startsWith("bun install")), "уже стоят — не ставим");
  // Сбой — словами, но Claude готов: плагин докачает сам.
  assert.equal(prepareClaude({ ...base, exists: (p) => p === "/p/telegram/0.0.7", run: (p, a) => (a[0] === "install" ? 1 : 0) }), true);
  assert.equal(lines.at(-1), "claude.setup.plugin_deps_failed");
  // installPath — из списка Claude Code.
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "plugpath-"));
  try {
    mkdirSync(join(home, ".claude", "plugins"), { recursive: true });
    writeFileSync(join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "telegram@claude-plugins-official": [{ installPath: "/x/0.0.9" }] } }));
    assert.equal(pluginInstallPath({ env: {}, home }), "/x/0.0.9");
    assert.equal(pluginInstallPath({ env: {}, home: join(home, "нет") }), null);
  } finally { removeTestDir(home); }
});

// Linux без сети: из меню и из магазина приложений вывода не видно — окно или уведомление на языке человека.
test("Linux: нет сети при раскладке — человек видит окно; пакет поставлен, доделает первый запуск", () => {
  const liver = read("install/package/linux/liver");
  assert.match(liver, /place \|\| code=\$\?/);
  assert.match(liver, /\[ "\$code" != 75 \] \|\| \{ \/usr\/lib\/liver\/tell-offline\.sh; exit 1; \}/);
  // Код 75 только у «нет сети»: 2 бывает и у tar, и у install.mjs — им окно про интернет не к месту.
  assert.doesNotMatch(read("install/package/place.sh"), /exit 2\b/);
  assert.match(read("install/package/macos-postinstall.sh"), /if \[ "\$code" = 75 \]/);
  // pkexec очищает окружение — прокси уходят параметрами, place.sh берёт только их.
  assert.match(liver, /pkexec \/usr\/lib\/liver\/place\.sh [^\n]* "\$@"/);
  assert.match(read("install/package/place.sh"), /http_proxy=\*\|https_proxy=\*\|no_proxy=\*[^)]*\) export "\$arg" ;;/);
  const postinst = read("install/package/linux/postinst");
  assert.match(postinst, /place\.sh \/opt\/Liver "\$uid" [^\n]*\|\| code=\$\?/);
  assert.match(postinst, /if \[ "\$code" = 75 \]; then[\s\S]*runuser -u [\s\S]*\/usr\/lib\/liver\/tell-offline\.sh <\/dev\/null >\/dev\/null 2>&1 &/, "от имени человека, в его сеансе, не задерживая dpkg");
  const tell = read("install/package/linux/tell-offline.sh");
  for (const tool of ["zenity", "kdialog", "notify-send"]) assert.match(tell, new RegExp(`command -v ${tool}`));
  assert.match(read("tools/build-package.mjs"), /put\(packageFile\("linux\/tell-offline\.sh"\), "usr\/lib\/liver\/tell-offline\.sh", 0o755\)/);
  if (process.platform === "win32") return;
  const path = join(ROOT, "install", "package", "linux", "tell-offline.sh");
  for (const [lang, text] of [["ru_RU.UTF-8", /нужен интернет/], ["en_US.UTF-8", /needs the internet/], ["", /needs the internet/]]) {
    const out = spawnSync("/bin/sh", [path], { windowsHide: true, encoding: "utf8", env: { PATH: "/nonexistent", LANG: lang } });
    assert.equal(out.status, 0);
    assert.match(out.stderr, text, lang || "без языка");
  }
});
