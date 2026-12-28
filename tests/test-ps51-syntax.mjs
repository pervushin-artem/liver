// Каждый файл PowerShell репозитория разбирается парсером Windows PowerShell 5.1
// (docs/ЭТАЛОН-КОДА.md, «PowerShell — Windows PowerShell 5.1»). Наборы tests/Test-*.ps1
// исполняют не все ветки, а синтаксис PowerShell 7 (`??`, `?.`, тернарный оператор, `&&` и
// `||`) роняет в 5.1 весь файл ещё до запуска — даже если ошибка в ветке, которая не идёт.
//
// Разбор — [System.Management.Automation.Language.Parser]::ParseFile самого powershell.exe
// (5.1), без исполнения. `?.` и `?[` 5.1 ошибкой не считает: для него «?» — буква имени
// переменной, и `$a?.b` — свойство переменной `a?`. Такие имена ищутся отдельно, по дереву
// разбора: имя переменной, кончающееся на «?», — признак синтаксиса PowerShell 7.
// Только Windows: на Linux и macOS есть лишь pwsh (PowerShell 7), его парсер этот синтаксис
// принимает.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";

// Список файлов — в файле (UTF-8), ответ — JSON только из ASCII: вывод powershell.exe идёт
// в кодировке консоли, а пути и сообщения парсера бывают не-ASCII и на языке системы.
const CHECK = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$files = [IO.File]::ReadAllLines($env:LIVER_PS_FILES, [Text.Encoding]::UTF8)
$found = New-Object System.Collections.ArrayList
foreach ($file in $files) {
  $tokens = $null; $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
  foreach ($e in $errors) { [void]$found.Add([pscustomobject]@{ file = $file; line = $e.Extent.StartLineNumber; kind = [string]$e.ErrorId }) }
  $vars = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.VariableExpressionAst] -and ([string]$n.VariablePath.UserPath).EndsWith('?') }, $true)
  foreach ($v in $vars) { [void]$found.Add([pscustomobject]@{ file = $file; line = $v.Extent.StartLineNumber; kind = 'NullConditional' }) }
}
$json = ConvertTo-Json -Compress -Depth 3 -InputObject @{ version = $PSVersionTable.PSVersion.ToString(); edition = [string]$PSVersionTable.PSEdition; count = $files.Count; found = @($found) }
[Console]::Out.Write([regex]::Replace($json, '[^\x00-\x7F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value }))
`;

/** Разобрать файлы парсером Windows PowerShell 5.1: { version, edition, count, found: [{ file, line, kind }] }. */
function parse51(files) {
  const dir = mkdtempSync(join(tmpdir(), "liver-ps51-"));
  try {
    const list = join(dir, "files.txt");
    writeFileSync(list, files.join("\n"), "utf8");
    const out = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(CHECK, "utf16le").toString("base64")], {
      encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 300_000, maxBuffer: 16 * 1024 * 1024, env: { ...windowsPowerShellEnv(), LIVER_PS_FILES: list },
    });
    const result = JSON.parse(out);
    return { ...result, found: [result.found ?? []].flat() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function tracked() {
  return execFileSync("git", ["-C", ROOT, "ls-files", "-z", "*.ps1", "*.psm1"], { windowsHide: true, encoding: "utf8" }).split("\0").filter(Boolean);
}

test("каждый .ps1 и .psm1 разбирается Windows PowerShell 5.1 без ошибок и без `?.`", { skip: !windows && "только Windows: парсер 5.1 есть лишь в powershell.exe" }, () => {
  const files = tracked();
  assert.ok(files.includes("panel/launch-all.ps1") && files.length > 30, "обход не сломан");
  const result = parse51(files.map((f) => join(ROOT, f)));
  assert.match(result.version, /^5\.1\./, "разбирает именно Windows PowerShell 5.1");
  assert.equal(result.edition, "Desktop");
  assert.equal(result.count, files.length, "разобраны все файлы");
  const bad = result.found.map((f) => `${f.file.slice(ROOT.length).replaceAll("\\", "/")}:${f.line}: ${f.kind}`);
  assert.deepEqual(bad, [], "синтаксис PowerShell 7 или ошибка разбора: файл не загрузится в Windows PowerShell 5.1");
});

test("негатив-контроль: парсер 5.1 находит `??`, `?.`, `?[`, тернарный оператор, `&&` и `||`", { skip: !windows && "только Windows" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-ps51-bad-"));
  try {
    const samples = {
      "coalesce.ps1": "$a = $null\n$b = $a ?? 1\n",
      "member.ps1": "$a = @{ b = 1 }\n$c = $a?.b\n",
      "index.ps1": "$a = @(1)\n$c = ${a}?[0]\n$d = $a?[0]\n",
      "ternary.ps1": "$a = $true\n$c = $a ? 1 : 2\n",
      "and.ps1": "Get-Date && Get-Date\n",
      "or.ps1": "Get-Date || Get-Date\n",
      "good.ps1": "\uFEFF$a = if ($null -eq $b) { 1 } else { 2 }\n# $x ?? 1 в комментарии — не код\n$s = '$y?.z — в строке'\n",
    };
    for (const [name, text] of Object.entries(samples)) writeFileSync(join(dir, name), text, "utf8");
    const { found } = parse51(Object.keys(samples).map((n) => join(dir, n)));
    const hit = (name) => found.filter((f) => f.file.endsWith(name)).length;
    for (const name of Object.keys(samples).filter((n) => n !== "good.ps1")) assert.ok(hit(name) > 0, `${name} не найден: ${JSON.stringify(found)}`);
    assert.equal(hit("good.ps1"), 0, "синтаксис 5.1, комментарий и строка — не находки");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
