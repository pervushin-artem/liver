// Сборка своей оболочки окна для раздачи (tools/build-shell.mjs, .github/workflows/shell.yml): что программе
// нельзя просить у системы, Info.plist, тексты лицензий, часть для таблицы установщика. Сама сборка и окно
// из архива — в том же workflow.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { launcherPlan } from "../install/install-desktop.mjs";
import { partFiles } from "../console-core/runtime-parts.mjs";
import { PROTOCOL } from "../shell/host.mjs";
import { SHELL_TARGETS, archiveName, foreignMacLibraries, glibcAbove, htmlText, shellBundleInfo, shellPart, shellProtocol, shellVersion, verifyPart, windowsRuntimeImports } from "../tools/build-shell.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(join(ROOT, file), "utf8").replaceAll("\r\n", "\n");

test("программа просит у системы только то, что есть на чистой: Visual C++, glibc, библиотеки macOS", () => {
  assert.deepEqual(windowsRuntimeImports(Buffer.from("\0KERNEL32.dll\0VCRUNTIME140.dll\0api-ms-win-crt-heap-l1-1-0.dll\0VCRUNTIME140.dll\0")), ["VCRUNTIME140.dll", "api-ms-win-crt-heap-l1-1-0.dll"]);
  assert.deepEqual(windowsRuntimeImports(Buffer.from("\0KERNEL32.dll\0api-ms-win-core-synch-l1-2-0.dll\0")), []);
  assert.match(read("shell/.cargo/config.toml"), /^\[target\.x86_64-pc-windows-msvc\]\nrustflags = .*\+crt-static/m);
  const versions = "  0x0010:   Name: GLIBC_2.2.5  Flags: none\n  0x0020:   Name: GLIBC_2.35\n  Name: GLIBC_2.39  Flags: none\n Name: GLIBC_2.39\n Name: GCC_3.0";
  assert.deepEqual(glibcAbove(versions), ["2.39"], "2.2.5 и 2.35 — не новее 2.35");
  assert.deepEqual(foreignMacLibraries("liver-shell:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n\t/System/Library/Frameworks/WebKit.framework/Versions/A/WebKit (x)\n\t/opt/homebrew/lib/libz.dylib (y)\n"), ["/opt/homebrew/lib/libz.dylib"]);
});

test("Liver.app: имя и идентификатор те же, что у значка установщика, http — только этому компьютеру", () => {
  const info = shellBundleInfo("1.2.3");
  const launcher = launcherPlan({ repo: "/repo", platform: "darwin", home: "/home" }).info;
  const value = (text, key) => new RegExp(`<key>${key}</key><string>([^<]+)</string>`).exec(text)?.[1];
  for (const key of ["CFBundleName", "CFBundleIdentifier"]) assert.equal(value(info, key), value(launcher, key), key);
  assert.equal(value(launcher, "CFBundleIdentifier"), "local.liver.app");
  assert.equal(value(info, "CFBundleExecutable"), "liver-shell");
  assert.equal(value(info, "CFBundleVersion"), "1.2.3");
  assert.match(info, /<key>NSAppTransportSecurity<\/key><dict><key>NSAllowsLocalNetworking<\/key><true\/><\/dict>/);
  assert.doesNotMatch(info, /NSAllowsArbitraryLoads/);
});

test("лицензии: страница HTML становится текстом, разметка из самого текста остаётся", () => {
  assert.equal(htmlText("<html><head><title>x</title></head><body><h1>Std</h1><p>A &amp; B &#60;a@b&#x3e;</p>\n\n\n<pre>MIT &amp;lt;</pre></body></html>"), "Std\nA & B <a@b>\n\nText 1:\nMIT &lt;");
  assert.equal(htmlText("<pre>MIT\n  a</pre><pre>BSD</pre><pre>MIT a</pre>"), "Text 1:\nMIT\n  a\nText 2:\nBSD\n(the same as text 1 above)");
  // Библиотеку под MPL отдают вместе с адресом исходников.
  assert.match(read("shell/notices.hbs"), /https:\/\/crates\.io\/crates\/\{\{\{crate\.name\}\}\}\/\{\{\{crate\.version\}\}\}/);
  const accepted = /^accepted = \[(.+)\]$/m.exec(read("shell/about.toml"))[1].match(/"[^"]+"/g);
  assert.ok(accepted.length > 3);
  for (const license of accepted) assert.doesNotMatch(license, /GPL|SSPL|BUSL|CC-BY-(NC|ND)/, "решается отдельно");
});

test("часть shell: архив и sha256 каждой цели; без архива — отказ", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-build-shell-"));
  try {
    const targets = Object.keys(SHELL_TARGETS);
    for (const target of targets.slice(1)) writeFileSync(join(dir, archiveName("1.2.3", target)), target);
    assert.throws(() => shellPart(dir, { version: "1.2.3" }), /ENOENT/);
    writeFileSync(join(dir, archiveName("1.2.3", targets[0])), targets[0]);
    const part = shellPart(dir, { version: "1.2.3", protocol: 7 });
    assert.deepEqual([part.version, part.protocol], ["1.2.3", 7]);
    for (const target of targets) {
      assert.deepEqual(partFiles(part, target), [[`https://github.com/pervushin-artem/liver/releases/download/runtime-shell-1.2.3/liver-shell-1.2.3-${target}.tar.gz`, createHash("sha256").update(target).digest("hex")]]);
    }
    verifyPart(dir, part);
    assert.throws(() => verifyPart(dir, { ...part, [targets[1]]: [archiveName("1.2.3", targets[1]), "0".repeat(64)] }), /не тот/);
    writeFileSync(join(dir, "extra.txt"), "x");
    assert.throws(() => verifyPart(dir, part), /extra\.txt/);
    rmSync(join(dir, "extra.txt"));
    rmSync(join(dir, archiveName("1.2.3", targets[2])));
    assert.throws(() => verifyPart(dir, part), new RegExp(targets[2]));
    assert.equal(shellProtocol(), PROTOCOL);
    assert.match(shellVersion(), /^\d+\.\d+\.\d+$/);
  } finally { removeTestDir(dir); }
});

test("таблица установщика: часть shell — все цели одного номера, протокол тот же, что у панели", () => {
  const { shell } = JSON.parse(read("tools/package-parts.json"));
  assert.equal(shell.protocol, PROTOCOL, "протокол поменялся — нужна новая сборка оболочки и её часть в таблице");
  assert.ok(shell.base.endsWith(`/runtime-shell-${shell.version}/`), shell.base);
  for (const target of Object.keys(SHELL_TARGETS)) {
    const [[url, sha256]] = partFiles(shell, target);
    assert.equal(url, shell.base + archiveName(shell.version, target));
    assert.match(sha256, /^[0-9a-f]{64}$/, target);
  }
});

test("workflow: вручную и на ветках при изменении того, из чего собрано, все пять целей, без кэша и без выкладки", () => {
  const workflow = read(".github/workflows/shell.yml");
  const [, triggers] = /^on:\n([\s\S]*?)^permissions:/m.exec(workflow);
  assert.deepEqual(triggers.match(/^  \w+:/gm), ["  workflow_dispatch:", "  push:"]);
  assert.match(triggers, /^    branches-ignore: \[main\]$/m, "слитое в main уже собрано на ветке");
  // Всё, что берут сборщик (прямые зависимости) и программа (файлы внутри неё), запускает сборку.
  const paths = [...triggers.matchAll(/^      - "(.+)"$/gm)].map(([, path]) => path);
  const watched = (file) => paths.some((path) => (path.endsWith("/**") ? file.startsWith(path.slice(0, -2)) : path === file));
  // Таблица частей — не из чего собрано, а с чем сверяют готовое (--verify).
  const builder = read("tools/build-shell.mjs");
  const needed = [
    ...[...builder.matchAll(/from "\.\.\/([^"]+)"/g)].map(([, file]) => file),
    ...[...builder.matchAll(/join\(REPO, ((?:"[^"]+"(?:, )?)+)\)/g)].map(([, parts]) => JSON.parse(`[${parts}]`).join("/")).filter((file) => !["shell", "dist/shell", "tools/package-parts.json"].includes(file)),
    ...readdirSync(join(ROOT, "shell", "src"), { recursive: true }).filter((file) => file.endsWith(".rs"))
      .flatMap((file) => [...read(join("shell", "src", file)).matchAll(/include_(?:str|bytes)!\("\.\.\/\.\.\/([^"]+)"\)/g)].map(([, path]) => path)),
  ];
  for (const file of ["LICENSE", "desktop/icon.png", "desktop/tray.png", "locales/ru/desktop.json", "console-core/runtime-parts.mjs"]) assert.ok(needed.includes(file), `${file}: разбор зависимостей его не нашёл`);
  assert.deepEqual(needed.filter((file) => !watched(file)), []);
  for (const path of paths) assert.ok(existsSync(join(ROOT, path.replace(/\/\*\*$/, ""))), path);
  // Порядок — как у SHELL_TARGETS; Ubuntu — старая: от её glibc зависит, где программа запустится.
  const runners = { "win32-x64": "windows-latest", "darwin-arm64": "macos-15", "darwin-x64": "macos-15-intel", "linux-x64": "ubuntu-22.04", "linux-arm64": "ubuntu-22.04-arm" };
  assert.deepEqual(Object.keys(runners), Object.keys(SHELL_TARGETS));
  assert.ok(workflow.includes(`os: [${Object.values(runners).join(", ")}]`));
  // Сумма — раньше чужого кода, сверка — прямо перед выгрузкой архива.
  const order = ["id: build", "npm ci", "BUILT: ${{ steps.build.outputs.sha256 }}", "name: shell-${{ matrix.os }}"].map((text) => workflow.indexOf(text));
  assert.ok(order[0] > 0 && order.every((at, i) => !i || at > order[i - 1]), String(order));
  assert.doesNotMatch(workflow, /actions\/cache@|^\s+cache:|gh release|secrets\./m);
});
