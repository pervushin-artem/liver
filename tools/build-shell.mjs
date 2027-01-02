// Сборка своей оболочки окна (shell/) для раздачи: .github/workflows/shell.yml, порядок выпуска —
// docs/РАЗРАБОТКА.md, «Сборка своей оболочки окна».
//
//   node tools/build-shell.mjs --notices <cargo-about>   тексты лицензий всех целей: dist/shell/NOTICE-<цель>.txt
//   node tools/build-shell.mjs                           программа цели, на которой запущено:
//                                                        dist/shell/liver-shell-<номер>-<цель>.tar.gz; тексты уже рядом
//   node tools/build-shell.mjs --part <папка>            часть shell для tools/package-parts.json по архивам из папки
//   node tools/build-shell.mjs --verify <папка>         архивы из папки (и вложенных) — те, что в таблице
//
// В архиве — liver-shell (на Windows Liver.exe, на macOS Liver.app), LICENSE и NOTICE-shell.txt. Номер — version из shell/Cargo.toml.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { MAX_TEXT } from "../console-core/notices.mjs";
import { macBundleInfo, shellBinary } from "../console-core/platform/desktop.mjs";
import { isMain } from "../console-core/platform/is-main.mjs";
import { systemTar } from "../console-core/platform/programs.mjs";
import { shellProgramIn } from "../console-core/platform/window-shell.mjs";
import { partTarget } from "../console-core/runtime-parts.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHELL = join(REPO, "shell");
const OUT = join(REPO, "dist", "shell");
const NOTICE = "NOTICE-shell.txt";
const RELEASES = "https://github.com/pervushin-artem/liver/releases/download/";

/** Цели: имя части установщика (partTarget) — имя у Rust. */
export const SHELL_TARGETS = Object.freeze({
  "win32-x64": "x86_64-pc-windows-msvc",
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
});
/** Старше этой glibc у поддерживаемых систем нет: Ubuntu 22.04 (у Debian 12 — 2.36). */
export const GLIBC_MAX = "2.35";
/** Ниже этой macOS не работает и нынешнее окно на Electron. */
export const MACOS_MIN = "12.0";

export const shellVersion = (manifest = readFileSync(join(SHELL, "Cargo.toml"), "utf8")) => /^version = "(\d+\.\d+\.\d+)"$/m.exec(manifest)[1];
/** Номер протокола самой программы; что у host.mjs тот же — tests/test-shell.mjs. */
export const shellProtocol = (source = readFileSync(join(SHELL, "src", "host.rs"), "utf8")) => Number(/^pub const PROTOCOL: u32 = (\d+);$/m.exec(source)[1]);
export const archiveName = (version, target) => `liver-shell-${version}-${target}.tar.gz`;

const run = (program, args, options = {}) => execFileSync(program, args, { windowsHide: true, stdio: "inherit", ...options });
const ask = (program, args, options = {}) => execFileSync(program, args, { windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });

// --- Что программа просит у системы ---

/** Библиотеки C из Visual C++ и его же api-ms-win-crt: на чистой Windows первых нет. */
export const windowsRuntimeImports = (program) => [...new Set(program.toString("latin1").match(/\b(?:vcruntime|msvcp|api-ms-win-crt)[\w-]*\.dll\b/gi) ?? [])];

/** Версии glibc новее max по выводу readelf --version-info. */
export const glibcAbove = (versions, max = GLIBC_MAX) => [...new Set([...versions.matchAll(/\bGLIBC_(\d+(?:\.\d+)+)/g)].map((found) => found[1]))]
  .filter((version) => version.localeCompare(max, "en", { numeric: true }) > 0);

/** Библиотеки не из самой macOS по выводу otool -L (первая строка — сама программа). */
export const foreignMacLibraries = (listing) => listing.trim().split("\n").slice(1).map((line) => line.trim().split(" (")[0]).filter((path) => !/^\/(?:usr\/lib|System\/Library)\//.test(path));

function refuse(what, found) {
  if (found.length) throw new Error(`${what}: ${found.join(", ")}`);
}

// --- Сборка по системам: program — собранное cargo, dir — что войдёт в архив ---

function placeWindows(program, dir) {
  refuse("программа просит библиотеки, которых нет на чистой Windows", windowsRuntimeImports(readFileSync(program)));
  cpSync(program, shellProgramIn(dir, "win32"));
}

function placeLinux(program, dir) {
  refuse(`программа просит glibc новее ${GLIBC_MAX}`, glibcAbove(ask("readelf", ["--version-info", "--wide", program])));
  cpSync(program, join(dir, "liver-shell"));
  chmodSync(join(dir, "liver-shell"), 0o755);
}

/** Info.plist: страница панели — http на этом компьютере, остальным адресам правило macOS «только https» остаётся. */
export const shellBundleInfo = (version) => macBundleInfo({
  CFBundleExecutable: "liver-shell", CFBundleShortVersionString: version, CFBundleVersion: version,
  LSMinimumSystemVersion: MACOS_MIN, NSHighResolutionCapable: true, NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
});

function placeMac(program, dir, version) {
  refuse("программа просит библиотеки не из macOS", foreignMacLibraries(ask("otool", ["-L", program])));
  const app = join(dir, "Liver.app");
  const inside = (...path) => join(app, "Contents", ...path);
  for (const folder of ["MacOS", "Resources"]) mkdirSync(inside(folder), { recursive: true });
  cpSync(program, inside("MacOS", "liver-shell"));
  chmodSync(inside("MacOS", "liver-shell"), 0o755);
  writeFileSync(inside("Info.plist"), shellBundleInfo(version));
  run("sips", ["-s", "format", "icns", join(REPO, "desktop", "icon.png"), "--out", inside("Resources", "icon.icns")], { stdio: "ignore" });
  // Без сертификата Apple: программу Apple Silicon без подписи macOS не запускает вовсе.
  run("codesign", ["--force", "--sign", "-", app]);
  run("codesign", ["--verify", "--strict", app]);
}

const PLACES = { "win32-x64": placeWindows, "darwin-arm64": placeMac, "darwin-x64": placeMac, "linux-x64": placeLinux, "linux-arm64": placeLinux };

function build(target = partTarget()) {
  const place = PLACES[target];
  if (!place) throw new Error(`${target}: своей оболочки для этой системы нет`);
  const notice = join(OUT, `NOTICE-${target}.txt`);
  if (!existsSync(notice)) throw new Error(`нет ${notice}: сначала --notices`);
  const version = shellVersion();
  // Из папки shell: там версия Rust (rust-toolchain.toml) и ключи сборки (.cargo/config.toml).
  run("cargo", ["build", "--release", "--locked"], { cwd: SHELL, env: { ...process.env, MACOSX_DEPLOYMENT_TARGET: MACOS_MIN } });
  const dir = join(OUT, "content");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  place(shellBinary(SHELL), dir, version);
  cpSync(join(REPO, "LICENSE"), join(dir, "LICENSE"));
  cpSync(notice, join(dir, NOTICE));
  const archive = join(OUT, archiveName(version, target));
  // COPYFILE_DISABLE: tar macOS не добавляет к файлам их двойников «._…» с атрибутами.
  run(systemTar(), ["-czf", archive, "-C", dir, ...readdirSync(dir)], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return archive;
}

// --- Тексты лицензий ---

const TITLE = [
  "The Liver window program (liver-shell) is part of Liver: GNU AGPL 3.0 or later, https://github.com/pervushin-artem/liver",
  "It contains the Rust standard library and the libraries below, each under its own license and unmodified.",
  "Their source code, including that of the libraries under the Mozilla Public License 2.0, is at the address next to each name.",
  "",
  "Программа окна Liver (liver-shell) — часть Liver: GNU AGPL 3.0 или новее, https://github.com/pervushin-artem/liver",
  "В неё входят стандартная библиотека Rust и библиотеки ниже, каждая под своей лицензией и без изменений.",
  "Их исходный код, в том числе библиотек под Mozilla Public License 2.0, — по адресу рядом с именем.",
].join("\n");

const ENTITIES = { lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", amp: "&" };
/** Символ по записи HTML: &lt;, &#34;, &#x27;. */
const symbol = (whole, name) => (/^#x/i.test(name) ? String.fromCodePoint(parseInt(name.slice(2), 16))
  : name.startsWith("#") ? String.fromCodePoint(Number(name.slice(1))) : ENTITIES[name] ?? whole);

/** Один и тот же текст лицензии (<pre>) — один раз: у стандартной библиотеки их сотни. Дальше — ссылка на его номер. */
function onceEach(html) {
  const seen = new Map();
  return html.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (whole, text) => {
    const key = text.replace(/\s+/g, " ").trim();
    const number = seen.get(key);
    if (number) return `<p>(the same as text ${number} above)</p>`;
    seen.set(key, seen.size + 1);
    return `<p>Text ${seen.size}:</p>${whole}`;
  });
}

/** Текст страницы HTML. */
export const htmlText = (html) => onceEach(html).replace(/<(head|style|script)\b[\s\S]*?<\/\1>/gi, "").replace(/<br\b[^>]*>|<\/(?:p|h\d|li|div|summary|pre|tr)>/gi, "\n").replace(/<[^>]+>/g, "")
  .replace(/&(#?\w+);/g, symbol).replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();

/** Лицензии стандартной библиотеки Rust и того, что в ней: едут вместе с самим Rust. */
function rustNotices() {
  const sysroot = ask("rustc", ["--print", "sysroot"], { cwd: SHELL }).trim();
  const docs = join(sysroot, "share", "doc", "rust");
  return htmlText(readFileSync(join(docs, "COPYRIGHT-library.html"), "utf8"));
}

function notices(cargoAbout) {
  mkdirSync(OUT, { recursive: true });
  const line = "=".repeat(80);
  const rust = `${line}\nThe Rust standard library\n\n${rustNotices()}`;
  const loader = `${line}\nMicrosoft Edge WebView2 loader\n\n${readFileSync(join(SHELL, "licenses", "webview2-loader.txt"), "utf8").trim()}`;
  for (const [target, triple] of Object.entries(SHELL_TARGETS)) {
    const libraries = ask(cargoAbout, ["generate", "--locked", "--fail", "--target", triple, "notices.hbs"], { cwd: SHELL, stdio: ["ignore", "pipe", "inherit"] });
    const parts = [TITLE, libraries.trim(), ...(target.startsWith("win32") ? [loader] : []), rust];
    const text = `${parts.join("\n\n")}\n`;
    if (text.length > MAX_TEXT) throw new Error(`${target}: тексты лицензий длиннее, чем покажет панель (${text.length} знаков из ${MAX_TEXT})`);
    writeFileSync(join(OUT, `NOTICE-${target}.txt`), text);
  }
}

// --- Часть для таблицы установщика ---

/** Часть shell: номер, протокол и по архиву с sha256 на каждую цель. Не хватает архива — исключение. */
export function shellPart(dir, { version = shellVersion(), protocol = shellProtocol() } = {}) {
  const files = Object.keys(SHELL_TARGETS).map((target) => {
    const name = archiveName(version, target);
    return [target, [name, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")]];
  });
  return { version, protocol, base: `${RELEASES}runtime-shell-${version}/`, ...Object.fromEntries(files) };
}

/** Сверить скачанные для выкладки архивы с частью shell таблицы: все цели и ничего лишнего, иначе исключение. */
export function verifyPart(dir, part = JSON.parse(readFileSync(join(REPO, "tools", "package-parts.json"), "utf8")).shell) {
  const wanted = new Map(Object.keys(SHELL_TARGETS).map((target) => part[target]));
  const found = readdirSync(dir, { recursive: true }).map((file) => join(dir, file)).filter((file) => statSync(file).isFile());
  for (const file of found) {
    const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
    if (wanted.get(basename(file)) !== sha256) throw new Error(`${file}: не тот, что в таблице (sha256 ${sha256})`);
    wanted.delete(basename(file));
  }
  if (wanted.size) throw new Error(`нет архивов: ${[...wanted.keys()].join(", ")}`);
}

if (isMain(import.meta.url)) {
  const [mode, value] = process.argv.slice(2);
  if (mode === "--notices" && value) notices(value);
  else if (mode === "--part" && value) console.log(JSON.stringify({ shell: shellPart(value) }, null, 2));
  else if (mode === "--verify" && value) { verifyPart(value); console.log("ok"); }
  else if (!mode) console.log(build());
  else throw new Error("build-shell.mjs [--notices <cargo-about> | --part <папка> | --verify <папка>]");
}
