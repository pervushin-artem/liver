// Замер постоянных процессов панели (tools/measure-overhead.mjs): параметры, команды вариантов
// на каждой системе, самый большой процесс дерева, строки итога; короткий настоящий замер этой
// машины — слушатель занял место, измерен и ушёл вместе с «сессией»; таблица процессов службы
// измерена вместе со своим помощником, с замками экземпляров — без второго. Сам замер — шаг checks.yml.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { LISTENER_NODE_FLAGS } from "../console-core/timer-listener-flags.mjs";
import { SUMMARY_HEADER, VARIANTS, helperCount, largest, parseArgs, summaryLine, summaryRow, variantCommand } from "../tools/measure-overhead.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("параметры: по умолчанию минута ожидания; --only — только известные варианты", () => {
  assert.equal(parseArgs([]).idleS, 60);
  assert.equal(parseArgs([]).only, null);
  const o = parseArgs(["--idle", "5", "--label", "Linux", "--only", "node idle, listener as hook"]);
  assert.deepEqual([o.idleS, o.label, o.only], [5, "Linux", ["node idle", "listener as hook"]]);
  assert.throws(() => parseArgs(["--only", "нет такого"]), /unknown variant/);
  assert.throws(() => parseArgs(["--idle", "0"]), /seconds/);
  assert.throws(() => parseArgs(["--idle"]), /no value/);
  assert.throws(() => parseArgs(["--x", "1"]), /unknown option/);
});

test("варианты: голый node, слушатель без флагов и с флагами хука, команда хука через оболочку, таблица процессов", () => {
  const byName = Object.fromEntries(VARIANTS.map((v) => [v.name, v]));
  assert.deepEqual(byName["listener as hook"].flags, LISTENER_NODE_FLAGS, "флаги — те же, что в хуке");
  assert.deepEqual(byName["listener without flags"].flags, []);
  assert.deepEqual(byName["hook command"].flags, LISTENER_NODE_FLAGS);
  assert.equal(byName["process table every 1 s"].kind, "table");
  assert.equal(byName["process table and locks every 1 s"].kind, "locks");
  assert.equal(new Set(VARIANTS.map((v) => v.name)).size, VARIANTS.length, "имена различны");
  assert.deepEqual(VARIANTS.filter((v) => v.name.includes(",")), [], "без запятых: --only делит по ним");
});

test("команда варианта на каждой системе — как у сессии Claude", () => {
  const at = { agent: "probe-1", home: "/h", node: "/n/node", listener: "/c/timer-listener.mjs" };
  const hook = VARIANTS.find((v) => v.name === "hook command");
  assert.deepEqual(variantCommand({ kind: "node", flags: ["--lite-mode"] }, at), ["/n/node", "--lite-mode", "-e", "setInterval(() => {}, 1000)"]);
  assert.deepEqual(variantCommand({ kind: "listener", flags: ["--lite-mode"] }, at), ["/n/node", "--lite-mode", "/c/timer-listener.mjs", "--agent", "probe-1", "--home", "/h"]);
  const table = variantCommand({ kind: "table", flags: [] }, { ...at, table: "file:///c/process-table.mjs", ready: "/h/ready" });
  assert.deepEqual(table.slice(0, 2), ["/n/node", "-e"]);
  assert.match(table[2], /^import\("file:\/\/\/c\/process-table\.mjs"\)\.then.*createProcessTable\(\).*setInterval\(async \(\) => \{ const ok = await t\.refresh\(\);.*\}, 1000\)/, "раз в секунду — снимок и вопросы, как тик службы");
  assert.match(table[2], /if \(ok && !told\) \{ told = true; .*writeFileSync\("\/h\/ready", ""\)/, "готов — после первого удавшегося снимка, а не по часам");
  const locks = variantCommand({ kind: "locks", flags: [] }, { ...at, table: "file:///c/t.mjs", memory: "file:///c/m.mjs", locks: "file:///c/l.mjs", runDir: "/r" });
  assert.match(locks[2], /const runDir = "\/r";/, "каталог сокетов — от замера");
  assert.match(locks[2], /createWindowsHelper\(\); const t = createProcessTable\(\{ helper \}\); const l = createInstanceLocks\(\{ helper, runDir \}\);/, "один помощник на таблицу и замки");
  assert.match(locks[2], /holdSupervisor\(process\.env\)\)\) process\.exit\(3\).*await l\.agentHeld\(/, "замок держится весь замер, проба — на каждом тике");
  for (const platform of ["linux", "darwin"]) {
    assert.deepEqual(variantCommand(hook, { ...at, platform }), ["/bin/sh", "-c", ["'/n/node'", ...LISTENER_NODE_FLAGS, "'/c/timer-listener.mjs'", "--agent", "probe-1", "--home", "'/h'"].join(" ")]);
  }
  const win = { ...at, node: "C:\\n\\node.exe", home: "C:\\h", listener: "C:\\c\\timer-listener.mjs", platform: "win32", env: { ProgramFiles: "C:\\P" }, exists: () => true };
  assert.deepEqual(variantCommand(hook, win), ["C:\\P\\Git\\bin\\bash.exe", "-c", ['"C:/n/node.exe"', ...LISTENER_NODE_FLAGS, '"C:/c/timer-listener.mjs"', "--agent", "probe-1", "--home", '"C:/h"'].join(" ")]);
  assert.equal(variantCommand(hook, { ...win, exists: () => false }), null, "нет Git Bash — вариант пропускается");
});

test("самый большой процесс дерева и строки итога", () => {
  const rows = [{ pid: 1, ppid: 0, bytes: 5 }, { pid: 2, ppid: 1, bytes: 30 }, { pid: 3, ppid: 2, bytes: null }, { pid: 9, ppid: 0, bytes: 99 }];
  assert.equal(largest(rows, 1), 30, "чужой процесс не в счёт");
  const r = { name: "listener as hook", idleS: 60, usage: { processes: 2, bytes: 40 * 1024 * 1024, cpuMs: 30 }, largest: 32 * 1024 * 1024, left: true };
  assert.equal(summaryLine("Linux", r), "overhead Linux: listener as hook: memory 40.0 MB in 2 processes (largest 32.0 MB), idle CPU 0.03 s over 60 s, left with session: yes");
  assert.equal(summaryRow("Linux", r), "| Linux | listener as hook | 40.0 MB (2) | 32.0 MB | 0.03 s / 60 s | yes |");
  assert.equal(summaryRow("Linux", { ...r, left: false }).endsWith("| NO |"), true, "не ушёл с сессией — видно");
  assert.equal(summaryRow("Windows", { name: "hook command", skipped: "no hook shell" }), "| Windows | hook command | skipped: no hook shell | — | — | — |");
  assert.equal(SUMMARY_HEADER.split("\n")[0].split("|").length, summaryRow("Linux", r).split("|").length, "столбцов столько же, сколько в заголовке");
});

test("помощников снимков в дереве: один; второй рядом и сменивший первого — видны; чужой и не Windows — нет", () => {
  const helper = (pid, ppid = 1, name = "powershell.exe") => ({ pid, ppid, name });
  const base = [{ pid: 1, ppid: 0, name: "node.exe" }, { pid: 5, ppid: 2, name: "conhost.exe" }, helper(9, 8)];
  assert.equal(helperCount([[...base, helper(2)], [...base, helper(2), helper(6, 2, "csc.exe")]], 1, "win32"), 1, "компилятор и консоль — не помощник");
  assert.equal(helperCount([[...base, helper(2)], [...base, helper(2), helper(3, 1, "PowerShell.exe")]], 1, "win32"), 2, "второй рядом");
  assert.equal(helperCount([[...base, helper(2)], [...base, helper(3)]], 1, "win32"), 2, "сменил упавшего");
  assert.equal(helperCount([base], 1, "win32"), 0);
  assert.equal(helperCount([base], 1, "linux"), null);
  const r = { name: "t", idleS: 3, usage: { processes: 4, bytes: 0, cpuMs: 0 }, largest: 0, left: null };
  assert.ok(summaryLine("W", { ...r, helpers: 1 }).endsWith("left with session: —, snapshot helpers: 1"));
  assert.ok(summaryLine("L", { ...r, helpers: null }).endsWith("left with session: —"));
});

test("настоящий замер: слушатель с флагами хука занял место, измерен и ушёл вместе с сессией", () => {
  const out = execFileSync(process.execPath, [join(root, "tools", "measure-overhead.mjs"), "--idle", "2", "--label", "test", "--only", "listener as hook"], {
    encoding: "utf8", windowsHide: true, timeout: 120_000, env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
  });
  assert.match(out, /^overhead test: listener as hook: memory \d+\.\d MB in [1-9]\d* processes .* left with session: yes$/m);
});

test("настоящий замер: таблица процессов на тике в секунду измерена вместе со своим помощником", () => {
  const out = execFileSync(process.execPath, [join(root, "tools", "measure-overhead.mjs"), "--idle", "3", "--label", "test", "--only", "process table every 1 s"], {
    encoding: "utf8", windowsHide: true, timeout: 120_000, env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
  });
  // На Windows у таблицы — один помощник снимков (powershell.exe), на Linux и macOS его нет.
  const found = /^overhead test: process table every 1 s: memory \d+\.\d MB in [1-9]\d* processes .* left with session: —(?:, snapshot helpers: (\d+))?$/m.exec(out);
  assert.ok(found, out);
  assert.equal(found[1], process.platform === "win32" ? "1" : undefined, out);
});

test("настоящий замер: замки экземпляров — на том же помощнике, что у таблицы, второго нет", () => {
  const out = execFileSync(process.execPath, [join(root, "tools", "measure-overhead.mjs"), "--idle", "3", "--label", "test", "--only", "process table and locks every 1 s"], {
    encoding: "utf8", windowsHide: true, timeout: 180_000, env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
  });
  const found = /^overhead test: process table and locks every 1 s: memory \d+\.\d MB in [1-9]\d* processes .* left with session: —(?:, snapshot helpers: (\d+))?$/m.exec(out);
  assert.ok(found, out);
  assert.equal(found[1], process.platform === "win32" ? "1" : undefined, `второго помощника нет:\n${out}`);
});
