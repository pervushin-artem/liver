// Слежение за зависимостями и автопроверки (docs/РАЗРАБОТКА.md, «Зависимости и
// безопасность»): каждый package.json под присмотром Dependabot, каждое действие
// GitHub Actions закреплено по SHA, у workflow минимальные права.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// console-host/runtime — установленные копии библиотек держателя консолей (не в git).
const SKIP = new Set(["node_modules", ".git", "runtime", "dist", "target"]);

function packageDirs(dir = ROOT, out = [], manifest = "package.json") {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) packageDirs(full, out, manifest);
    else if (name === manifest) out.push("/" + relative(ROOT, dir).replaceAll("\\", "/"));
  }
  return out;
}

const dependabot = readFileSync(join(ROOT, ".github", "dependabot.yml"), "utf8");
const workflowsDir = join(ROOT, ".github", "workflows");

test("каждый каталог с package.json под присмотром Dependabot", () => {
  const watched = [...dependabot.matchAll(/package-ecosystem:\s*npm\s*\n\s*directory:\s*(\S+)/g)].map((m) => m[1]);
  const dirs = packageDirs();
  assert.ok(dirs.length > 0);
  for (const dir of dirs) assert.ok(watched.includes(dir), `нет в dependabot.yml: ${dir}`);
  assert.match(dependabot, /package-ecosystem:\s*github-actions/);
});

test("в каждом npm-каталоге есть lock-файл (npm ci, воспроизводимая установка)", () => {
  for (const dir of packageDirs()) assert.ok(existsSync(join(ROOT, dir, "package-lock.json")), dir);
});

test("каждый каталог с Cargo.toml — с Cargo.lock и закреплённым Rust, под присмотром Dependabot; cargo в CI — с --locked", () => {
  const watched = [...dependabot.matchAll(/package-ecosystem:\s*cargo\s*\n\s*directory:\s*(\S+)/g)].map((m) => m[1]);
  const dirs = packageDirs(ROOT, [], "Cargo.toml");
  assert.deepEqual(dirs, watched);
  for (const dir of dirs) {
    assert.ok(existsSync(join(ROOT, dir, "Cargo.lock")), dir);
    assert.match(readFileSync(join(ROOT, dir, "rust-toolchain.toml"), "utf8"), /^channel = "\d+\.\d+\.\d+"$/m, dir);
  }
  const workflow = readFileSync(join(workflowsDir, "checks.yml"), "utf8");
  const commands = workflow.match(/^\s*(?:run: )?cargo (?:clippy|test|build)\b.*$/gm) ?? [];
  assert.ok(commands.length >= 3, "clippy, тесты и сборка");
  for (const command of commands) assert.match(command, / --locked\b/, command);
  assert.match(workflow, /cargo clippy .*-- -D warnings/);
});

test("действия GitHub Actions закреплены по SHA, права только на чтение", () => {
  const files = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = readFileSync(join(workflowsDir, file), "utf8");
    for (const [, ref] of text.matchAll(/uses:\s*[\w.-]+\/[\w./-]+@(\S+)/g)) {
      assert.match(ref, /^[0-9a-f]{40}$/, `${file}: не SHA — ${ref}`);
    }
    assert.match(text, /^permissions:\s*\n\s+contents:\s*read\s*$/m, `${file}: нужны permissions: contents: read`);
    // Публикация страницы проекта требует ровно этих двух прав; к коду они не относятся.
    const needed = file === "pages.yml" ? ["pages", "id-token"] : [];
    const writes = [...text.matchAll(/^\s+([\w-]+):\s*write\s*$/gm)].map((m) => m[1]);
    assert.deepEqual(writes.filter((name) => !needed.includes(name)), [], `${file}: права на запись не нужны`);
    assert.doesNotMatch(text, /pull_request_target/, `${file}: pull_request_target даёт чужому PR секреты`);
  }
});

test("push пропускает проверки, только если ручной прогон этого же коммита зелёный", () => {
  const text = readFileSync(join(workflowsDir, "checks.yml"), "utf8").replaceAll("\r\n", "\n");
  const job = (name) => text.split(/^  (?=[\w-]+:$)/m).find((part) => part.startsWith(`${name}:\n`)) ?? "";
  const gate = job("gate");
  assert.match(gate, /^    if: github\.event_name == 'push'$/m);
  assert.match(gate, /runs\?head_sha=\$GITHUB_SHA&event=workflow_dispatch&status=success"/);
  assert.match(gate, /\|\| count=0$/m, "запрос не удался — проверки идут");
  // !cancelled(): gate пропущен (PR, расписание, вручную) или упал — задание всё равно идёт.
  for (const name of ["audit", "linux", "shell", "test"]) {
    assert.match(job(name), /^    needs: gate\n    if: \$\{\{ !cancelled\(\) && needs\.gate\.outputs\.checked != 'true' \}\}$/m, name);
  }
});

// Время CI: библиотеки npm и архив Electron — из кэша, у тестов предел времени, зависший
// набор PowerShell не съедает всё задание.
test("CI: кэш npm и Electron, предел времени у тестов Node и у каждого набора PowerShell", () => {
  const workflow = readFileSync(join(workflowsDir, "checks.yml"), "utf8").replaceAll("\r\n", "\n");
  const job = (name) => workflow.split(/^  (?=[\w-]+:$)/m).find((part) => part.startsWith(`${name}:\n`)) ?? "";
  for (const name of ["linux", "macos", "test"]) assert.match(job(name), /cache: npm\n\s+cache-dependency-path: [|]?\s*codex-bridge\/package-lock\.json/, name);
  assert.match(job("test"), /desktop\/package-lock\.json\n/);
  assert.match(job("test"), /uses: actions\/cache@[0-9a-f]{40} # v\S+\n\s+with:\n\s+path: ~\/AppData\/Local\/electron\/Cache\n\s+key: electron-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('desktop\/package-lock\.json'\) \}\}/);
  assert.ok(job("test").indexOf("actions/cache@") < job("test").indexOf("node node_modules/electron/install.js"), "кэш — до загрузки Electron");
  assert.match(job("test"), /node (?:--import \S+ )?--test --test-timeout=\d+ tests\/\*\.mjs/);
  assert.match(job("test"), /Start-Job -ArgumentList \$_\.FullName[\s\S]*\$null \| powershell -NoProfile -ExecutionPolicy Bypass -File \$file[\s\S]*Wait-Job \$job -Timeout \d+/);
  // В shell: powershell у GitHub $ErrorActionPreference='stop': stderr набора без 2>&1
  // приходит из задания записями NativeCommandError, Receive-Job бросает их, и первый
  // набор, написавший в stderr, обрывает шаг — следующие не идут.
  assert.match(job("test"), /\$null \| powershell -NoProfile -ExecutionPolicy Bypass -File \$file 2>&1 \| ForEach-Object \{ "\$_" \}\n\s+"exit:\$LASTEXITCODE"/);
  const receives = job("test").match(/Receive-Job \$job[^\n)]*/g) ?? [];
  assert.ok(receives.length >= 2, "оба Receive-Job: готовое задание и по пределу времени");
  for (const r of receives) assert.match(r, /-ErrorAction Continue/, r);
});

// Плагин и bun для тестов правок плагина — одна находка (tests/helpers/plugin.mjs), и задание
// plugin гоняет все такие тесты на свежем server.ts: копия в каждом файле расходилась и
// не знала PLUGIN_SERVER_TS, так что правки плагина проверялись только у владельца.
test("личные данные в описаниях коммитов: прогон Linux берёт всю историю", () => {
  const workflow = readFileSync(join(workflowsDir, "checks.yml"), "utf8").replaceAll("\r\n", "\n");
  assert.match(workflow, /\n  linux:\n(?:    .*\n|\n)*?          fetch-depth: 0\n(?:    .*\n|\n)*?        run: node tools\/portable-tests\.mjs\n/);
});

test("тесты плагина находят его и bun только через tests/helpers/plugin.mjs, задание plugin гоняет их все", () => {
  const dir = join(ROOT, "tests");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".mjs"))) {
    const text = readFileSync(join(dir, file), "utf8");
    assert.doesNotMatch(text, /pluginServerFiles\(homedir\(\)\)/, `${file}: установленный плагин — через PLUGIN_SERVER`);
    assert.doesNotMatch(text, /for \(const candidate of \[[^\]]*\.bun/, `${file}: bun — через BUN`);
  }
  const workflow = readFileSync(join(workflowsDir, "checks.yml"), "utf8");
  assert.match(workflow, /PLUGIN_SERVER_TS="\$RUNNER_TEMP\/server\.ts" node (?:--import \S+ )?--test --test-concurrency=1 \$\(grep -l 'helpers\/plugin\.mjs' tests\/\*\.mjs\)/);
  // Настоящему плагину под bun (test-chat-log.mjs) нужны его зависимости: без них тест упал бы.
  assert.match(workflow, /for file in server\.ts package\.json bun\.lock;[^]*bun install --frozen-lockfile --ignore-scripts[^]*ffmpeg/);
});

// Установка запускает powershell.exe и с правами администратора: по имени его нашёл бы PATH.
test("установка зовёт powershell и icacls полным путём из System32, а не по имени", () => {
  const dir = join(ROOT, "install");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".mjs"))) {
    readFileSync(join(dir, file), "utf8").split(/\r?\n/).forEach((line, i) => {
      assert.doesNotMatch(line, /["'`](powershell|icacls)\.exe["'`]\s*,\s*\[|program:\s*["'`](powershell|icacls)|Start-Process powershell|& (powershell|icacls)\.exe/i, `${file}:${i + 1}`);
    });
  }
});

// 30.11.2026: лаунчер при отказе ждёт Enter. Тест, отдавший ему свой открытый
// stdin, висел 40 минут; с закрытым (в CI) — проходил. stdin закрывает `$null |`.
test("тесты PowerShell запускают дочерний powershell с закрытым stdin", () => {
  const dir = join(ROOT, "tests");
  for (const file of readdirSync(dir).filter((f) => /^Test-.*\.ps1$/.test(f))) {
    readFileSync(join(dir, file), "utf8").split(/\r?\n/).forEach((line, i) => {
      if (/& powershell(\.exe)? -NoProfile/.test(line)) assert.match(line, /\$null \| & powershell/, `${file}:${i + 1}`);
    });
  }
});
