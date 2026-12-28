// Повтор доставки в консоль (console-core/console-retry.mjs) и журнал неполадок один раз
// (console-core/problem-log.mjs). Пауза одна у обеих служб: супервизор Windows
// (panel/console-input.ps1, Set-ConsoleInputRetry) считает её по тому же console-retry.json —
// на Windows это проверяется исполнением, ответы сверяются с Node число в число.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { CONSOLE_RETRY_FIRST_MS, CONSOLE_RETRY_MAX_MS, consoleRetryDelayMs, createRetryGate } from "../console-core/console-retry.mjs";
import { createProblemLog } from "../console-core/problem-log.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAILURES = Array.from({ length: 14 }, (_, i) => i + 1);

test("пауза повтора: 10 с, 20 с, 40 с… до 10 мин", () => {
  assert.equal(CONSOLE_RETRY_FIRST_MS, 10_000);
  assert.equal(CONSOLE_RETRY_MAX_MS, 600_000);
  assert.deepEqual(FAILURES.slice(0, 8).map(consoleRetryDelayMs), [10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 600_000, 600_000]);
});

test("супервизор Windows берёт паузу из того же файла, без своих чисел", () => {
  const ps = readFileSync(join(REPO, "panel", "console-input.ps1"), "utf8");
  assert.match(ps, /console-core\\console-retry\.json/);
  assert.doesNotMatch(ps, /^\$script:consoleInputRetry(Max)?Seconds = \d/m, "числа паузы набраны в PowerShell руками");
});

test("супервизор Windows считает те же паузы, что служба (исполнением)", { skip: process.platform !== "win32" && "только Windows" }, () => {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `. '${join(REPO, "panel", "console-input.ps1").replaceAll("'", "''")}'`,
    "$entry = @{ Failures = 0; RetryAt = [DateTime]::MinValue }",
    "$now = [DateTime]::new(2026, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)",
    `$out = foreach ($i in 1..${FAILURES.length}) { Set-ConsoleInputRetry $entry $now; [int](($entry.RetryAt - $now).TotalMilliseconds) }`,
    "ConvertTo-Json -InputObject @($out) -Compress",
  ].join("\n");
  const out = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8", env: windowsPowerShellEnv(process.env), windowsHide: true, timeout: 120_000,
  });
  assert.deepEqual(JSON.parse(out.trim()), FAILURES.map(consoleRetryDelayMs));
});

test("повторы по ключу: неудача откладывает, удача снимает счёт, ненужные ключи забываются", () => {
  const gate = createRetryGate();
  assert.equal(gate.ready("a", 0), true);
  assert.equal(gate.fail("a", 0), 1);
  assert.equal(gate.ready("a", 9_999), false);
  assert.equal(gate.ready("a", 10_000), true);
  assert.equal(gate.fail("a", 10_000), 2);
  assert.equal(gate.ready("a", 29_999), false, "вторая пауза — вдвое");
  assert.equal(gate.ready("b", 0), true, "у другого ключа своя пауза");
  gate.ok("a");
  assert.equal(gate.ready("a", 10_001), true);
  gate.fail("a", 0); gate.fail("b", 0);
  gate.retain((key) => key === "b");
  assert.equal(gate.size, 1);
});

test("журнал неполадок: тема и вид — одна строка; новый вид или снятая тема — снова", () => {
  const lines = [];
  const problems = createProblemLog((text) => lines.push(text));
  assert.equal(problems.report("t", "k1", "раз"), true);
  assert.equal(problems.report("t", "k1", "раз, другой текст"), false, "текст ошибки не сравнивается");
  assert.equal(problems.report("t", "k2", "другой вид"), true);
  problems.clear("t");
  assert.equal(problems.report("t", "k2", "после починки"), true);
  problems.report("u", "k", "u");
  problems.retain((topic) => topic === "u");
  assert.equal(problems.has("t"), false);
  assert.deepEqual(lines, ["раз", "другой вид", "после починки", "u"]);
});
