// Установочный файл Liver для системы, на которой запущен (.github/workflows/release.yml):
//   Windows — Liver-Setup-Windows.exe (Inno Setup), macOS — Liver-Mac-<процессор>.pkg,
//   Linux — Liver-Linux.deb (x64) и Liver-Linux-ARM.deb (arm64: Raspberry Pi 4/5, ARM-ноутбуки, облачные ARM).
//
//   node tools/build-package.mjs [--payload-only]
//
// Внутри: программа (папка app с .git — обновляется она кнопкой, как и поставленная из
// репозитория), её библиотеки и runtime: Node, git, bun, tmux, ffmpeg и ffprobe, распознавание голоса (архив
// whisper.cpp цели и модель в runtime/voice-seed — при первом запуске панель ставит их без сети,
// console-core/voice-runtime.mjs), программа окна (runtime/shell/<номер>, console-core/window-shell.mjs). Рядом с
// программой в файле Windows — установщик движка WebView2: его ставят только там, где движка нет (install/webview2.mjs). Человеку ничего больше ставить не нужно. Чужие программы — с официальных адресов, по sha256 из tools/package-parts.json.
// Собирается из коммита, а не из рабочей папки: несохранённое в файл не попадёт.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMain } from "../console-core/platform/is-main.mjs";
import { versionAt } from "../console-core/code-version.mjs";
import { formatVersion, versionFile } from "../console-core/version.mjs";
import { ffmpegNotice, FFMPEG_FILE, partFiles as partFilesOf, placeFfmpeg as placeFfmpegInto } from "../console-core/runtime-parts.mjs";
import { portableGitNeedsPrefix, runtimeInBin } from "../console-core/platform/bundled.mjs";
import { consoleHostSupported } from "../console-core/platform/consoles.mjs";
import { systemTar, tarReadsZip } from "../console-core/platform/programs.mjs";
import { shellProgramIn } from "../console-core/platform/window-shell.mjs";
import { assertMicrosoftSigned } from "../console-core/platform/webview2.mjs";

// Общие с обновлением (console-core/runtime-parts.mjs): установщик и обновление кладут ffmpeg одинаково.
export { ffmpegNotice, FFMPEG_FILE };
export const partFiles = (part, target = TARGET) => partFilesOf(part, target);
export const placeFfmpeg = (dir, into, options = {}) => placeFfmpegInto(dir, into, { runtime: RUNTIME, gpl: join(REPO, "install", "package", "licenses", "gpl-3.0.txt"), ...options });
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "https://github.com/pervushin-artem/liver.git";
const DIST = join(REPO, "dist");
const PAYLOAD = join(DIST, "payload");
const APP = join(PAYLOAD, "app");
const RUNTIME = join(APP, "runtime");
const win = !runtimeInBin(); // Windows: свои программы — каждая в своей папке runtime
const TARGET = `${process.platform}-${process.arch}`;
const parts = JSON.parse(readFileSync(join(REPO, "tools", "package-parts.json"), "utf8"));
// Номер установщика — номер правки, из которой он собран (метка + правки после неё,
// code-version.mjs), как его покажет сама установленная программа. Без истории git — VERSION.
const version = versionAt(REPO) ?? versionFile(REPO);
const run = (program, args, options = {}) => execFileSync(program, args, { windowsHide: true, stdio: "inherit", ...options });
const tar = systemTar(); // bsdtar Windows понимает и zip

/** Файл по адресу с этой sha256 — в dist/parts. */
async function fetched(name, url, sha256) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  const got = createHash("sha256").update(data).digest("hex");
  if (got !== sha256) throw new Error(`${url}: sha256 ${got}, а ожидалась ${sha256}`);
  const file = join(DIST, "parts", `${name}-${basename(new URL(url).pathname)}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

async function part(name) {
  const files = partFiles(parts[name]);
  if (!files.length) return null;
  const dir = join(DIST, "parts", name);
  mkdirSync(dir, { recursive: true });
  for (const [url, sha256] of files) {
    const file = basename(new URL(url).pathname);
    const archive = await fetched(name, url, sha256);
    // .tar.gz и .tar.xz tar распознаёт сам (GNU tar на Linux зовёт xz, bsdtar Windows и macOS — свой).
    if (file.endsWith(".zip") && !tarReadsZip()) run("unzip", ["-q", archive, "-d", dir]);
    else run(tar, ["-xf", archive, "-C", dir]);
  }
  // Архив с одной папкой внутри — берём её содержимое.
  const inside = readdirSync(dir);
  return name !== "git" && inside.length === 1 && !inside[0].startsWith("tmux") ? join(dir, inside[0]) : dir;
}

/** Установщик движка WebView2 — у самой Microsoft, по закреплённому адресу; с её подписью. */
async function webviewInstaller() {
  const [[url, sha256]] = partFiles(parts.webview2);
  const file = await fetched("webview2", url, sha256).catch((error) => {
    throw new Error(`Установщика WebView2 по закреплённому адресу больше нет, или он другой (${error.message}). Закрепите нынешний: gh workflow run webview2.yml --ref main — и перенесите часть webview2 из итога запуска в tools/package-parts.json (docs/РАЗРАБОТКА.md, «Движок WebView2»).`, { cause: error });
  });
  await assertMicrosoftSigned(file);
  return file;
}

const script = (path, lines) => { writeFileSync(path, `#!/bin/sh\n${lines.join("\n")}\n`); chmodSync(path, 0o755); };

async function buildRuntime() {
  mkdirSync(RUNTIME, { recursive: true });
  for (const name of ["node", "git", "bun"]) cpSync(await part(name), join(RUNTIME, name), { recursive: true, verbatimSymlinks: true }); // не переименование: на Windows свежие файлы держит антивирус
  const shell = await part("shell");
  cpSync(shell, join(RUNTIME, "shell", parts.shell.version), { recursive: true, verbatimSymlinks: true });
  if (!existsSync(shellProgramIn(join(RUNTIME, "shell", parts.shell.version)))) throw new Error("в архиве нет программы окна");
  const ffmpeg = await part("ffmpeg");
  if (win) return placeFfmpeg(ffmpeg, join(RUNTIME, "ffmpeg"));
  const bin = join(RUNTIME, "bin");
  mkdirSync(bin);
  placeFfmpeg(ffmpeg, bin);
  script(join(bin, "bun"), ['exec "$(dirname "$0")/../bun/bun" "$@"']);
  script(join(bin, "bunx"), ['exec "$(dirname "$0")/../bun/bun" x "$@"']);
  // Этот git собран переносимым и сам своих частей не находит.
  script(join(bin, "git"), [
    'd="$(cd "$(dirname "$0")/../git" && pwd)"',
    'export GIT_EXEC_PATH="$d/libexec/git-core" GIT_TEMPLATE_DIR="$d/share/git-core/templates"',
    ...(portableGitNeedsPrefix() ? ['export PREFIX="$d"', '[ -n "$GIT_SSL_CAINFO" ] || [ ! -f "$d/ssl/cacert.pem" ] || export GIT_SSL_CAINFO="$d/ssl/cacert.pem"'] : []),
    'exec "$d/bin/git" "$@"',
  ]);
  for (const name of ["tmux", "cliclick"]) {
    const dir = await part(name);
    if (!dir) continue;
    cpSync(join(dir, name), join(bin, name));
    chmodSync(join(bin, name), 0o755);
  }
}

async function buildPayload() {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(APP, { recursive: true });
  const git = (...args) => run("git", args, { cwd: APP });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { windowsHide: true, cwd: REPO, encoding: "utf8" }).trim();
  git("init", "--quiet", "-b", "main");
  git("config", "core.autocrlf", "false");
  git("fetch", "--quiet", "--tags", pathToFileURL(REPO).href, sha);
  git("reset", "--quiet", "--hard", sha);
  git("remote", "add", "origin", ORIGIN);
  git("config", "branch.main.remote", "origin");
  git("config", "branch.main.merge", "refs/heads/main");
  // Ветка обновлений (console-core/update.mjs UPDATE_REF) — с той же правки: до первой проверки
  // с сетью установленная копия считает себя последней, а не «без источника обновлений».
  git("update-ref", "refs/remotes/origin/main", sha);
  await buildRuntime();
  // Установка — это установлено всё (владелец, 27.12.2026): распознавание голоса едет внутри.
  const { prepareSeed } = await import(pathToFileURL(join(APP, "console-core", "voice-runtime.mjs")).href);
  await prepareSeed({ into: join(RUNTIME, "voice-seed") });

  // Библиотеки ставит уже свой Node — тот, с которым они и будут работать.
  const { bundledNode, bundledPath } = await import(pathToFileURL(join(APP, "console-core", "platform", "bundled.mjs")).href);
  const node = bundledNode();
  const env = { ...process.env, PATH: bundledPath(process.env.PATH) };
  const npm = win ? [join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js")] : [join(RUNTIME, "node", "lib", "node_modules", "npm", "bin", "npm-cli.js")];
  for (const dir of ["codex-bridge", "desktop"]) run(node, [...npm, "ci", "--no-audit", "--no-fund"], { cwd: join(APP, dir), env });
  if (!existsSync(join(APP, "desktop", "node_modules", "electron", "dist"))) run(node, [join(APP, "desktop", "node_modules", "electron", "install.js")], { env });
  if (consoleHostSupported()) run(node, [join(APP, "console-host", "runtime.mjs"), "install"], { cwd: APP, env });
  // Скрытое Inno Setup по маске «*» не берёт, а без .git программа не обновится.
  if (win) run("attrib.exe", ["-h", join(APP, ".git")]);
  const dirty = execFileSync("git", ["status", "--porcelain"], { windowsHide: true, cwd: APP, encoding: "utf8" });
  if (dirty) throw new Error(`собранная программа отличается от коммита, и обновиться она не сможет:\n${dirty}`);
}

const archive = (file) => run("tar", ["-czf", file, "-C", APP, "."]);
const packageFile = (name) => join(REPO, "install", "package", name);

async function buildWindows() {
  const webview = await webviewInstaller();
  const iscc = join(process.env["ProgramFiles(x86)"], "Inno Setup 6", "ISCC.exe");
  run(iscc, ["/Qp", `/DVersion=${version}`, `/DDisplayVersion=${formatVersion(version)}`, `/DPayload=${PAYLOAD}`, `/DWebview=${webview}`, `/DOutput=${DIST}`, packageFile("windows.iss")]);
}

function buildMac() {
  const scripts = join(DIST, "scripts");
  mkdirSync(scripts);
  archive(join(scripts, "payload.tar.gz"));
  cpSync(packageFile("place.sh"), join(scripts, "place.sh"));
  cpSync(packageFile("macos-postinstall.sh"), join(scripts, "postinstall"));
  for (const name of ["place.sh", "postinstall"]) chmodSync(join(scripts, name), 0o755);
  run("pkgbuild", ["--nopayload", "--scripts", scripts, "--identifier", "local.liver.pkg", "--version", version, join(DIST, "liver.pkg")]);
  const distribution = join(DIST, "distribution.xml");
  writeFileSync(distribution, readFileSync(packageFile("macos-distribution.xml"), "utf8").replaceAll("@VERSION@", version).replaceAll("@ARCH@", process.arch === "arm64" ? "arm64" : "x86_64"));
  run("productbuild", ["--distribution", distribution, "--package-path", DIST, "--resources", packageFile("macos"), join(DIST, `Liver-Mac-${process.arch === "arm64" ? "Apple" : "Intel"}.pkg`)]);
}

function buildLinux() {
  const root = join(DIST, "deb");
  const put = (from, to, mode = 0o644) => { mkdirSync(dirname(join(root, to)), { recursive: true }); cpSync(from, join(root, to)); chmodSync(join(root, to), mode); };
  mkdirSync(join(root, "usr", "lib", "liver"), { recursive: true });
  archive(join(root, "usr", "lib", "liver", "payload.tar.gz"));
  put(packageFile("place.sh"), "usr/lib/liver/place.sh", 0o755);
  put(packageFile("linux/liver"), "usr/bin/liver", 0o755);
  put(packageFile("linux/tell-offline.sh"), "usr/lib/liver/tell-offline.sh", 0o755);
  put(packageFile("linux/liver.desktop"), "usr/share/applications/liver.desktop");
  put(join(REPO, "desktop", "icon.png"), "usr/share/pixmaps/liver.png");
  put(packageFile("linux/apparmor"), "etc/apparmor.d/liver");
  for (const name of ["postinst", "prerm"]) put(packageFile(`linux/${name}`), `DEBIAN/${name}`, 0o755);
  mkdirSync(join(root, "DEBIAN"), { recursive: true });
  writeFileSync(join(root, "DEBIAN", "control"), readFileSync(packageFile("linux/control"), "utf8").replace("@VERSION@", version).replace("@ARCH@", debArch()));
  writeFileSync(join(root, "DEBIAN", "conffiles"), "/etc/apparmor.d/liver\n");
  // Программа внутри уже сжата.
  run("dpkg-deb", ["--root-owner-group", "-Znone", "--build", root, join(DIST, linuxPackageName())]);
}

/** Процессор для dpkg и имя файла: имена постоянные — на них ведут сайт и README. */
export function debArch(arch = process.arch) {
  if (arch === "x64") return "amd64";
  if (arch === "arm64") return "arm64";
  throw new Error(`Linux на процессоре ${arch} не собирается`);
}
export const linuxPackageName = (arch = process.arch) => (debArch(arch) === "arm64" ? "Liver-Linux-ARM.deb" : "Liver-Linux.deb");

// Как модуль (тесты) — только имена и процессоры, без сборки.
if (isMain(import.meta.url)) {
  // Выпуск собирается с метки: VERSION в ней — тот же номер, иначе прежний код обновления
  // сказал бы «обновлено до» другого номера (docs/РАЗРАБОТКА.md, «Выпуск версии»).
  const exact = execFileSync("git", ["tag", "--points-at", "HEAD", "--list", "v*"], { windowsHide: true, cwd: REPO, encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
  if (exact.length && versionFile(REPO) !== version) throw new Error(`метка ${exact.join(", ")}: VERSION ${versionFile(REPO)}, а номер правки ${version}`);
  console.log(`Liver ${formatVersion(version)}`);
  await buildPayload();
  if (!process.argv.includes("--payload-only")) await ({ win32: buildWindows, darwin: buildMac, linux: buildLinux })[process.platform]();
}
