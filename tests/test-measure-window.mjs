// Замер окна (tools/measure-window.mjs) и снимок процессов с памятью и процессором
// (console-core/platform/process-usage.mjs): разбор вывода каждой системы, дерево окна, итог по
// двум снимкам, окружение без живых данных, строка итога. Сам замер — шаг release.yml.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { exitedChildrenCpuMs, ownMemory, parseLinuxUsage, parsePsTime, parsePsUsage, parseTopMemory, parseWebKitServices, parseWindowsUsage, processUsage, treeOf } from "../console-core/platform/process-usage.mjs";
import { SUMMARY_HEADER, eachLine, helperCpuMs, idleUsage, measureEnv, parseArgs, serverLine, sizeOf, summaryLine, summaryRow } from "../tools/measure-window.mjs";

test("снимок Windows: номер, родитель, рабочий набор, процессор (сотни нс → мс); мусор — мимо", () => {
  assert.deepEqual(parseWindowsUsage("4\t0\t1048576\t25000000\tSystem\t13400000000000\t\r\n7\t4\t1\t10000\tw.exe\t5\t--type=utility --utility-sub-type=network.mojom.NetworkService\n812\t4\t\t\tx.exe\r\nчушь\n\t\t\t\n"), [
    { pid: 4, ppid: 0, bytes: 1048576, cpuMs: 2500, name: "System", created: 13400000000000, role: "" },
    { pid: 7, ppid: 4, bytes: 1, cpuMs: 1, name: "w.exe", created: 5, role: "network.mojom.NetworkService" },
    { pid: 812, ppid: 4, bytes: null, cpuMs: null, name: "x.exe", created: null, role: "" },
  ]);
});

test("снимок Linux: родитель, utime + stime в тактах, VmRSS; имя со скобками и пробелами", () => {
  const stat = "1234 (Web Content (x)) S 1200 1234 1234 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 30 0 5000 1000000 2000";
  assert.deepEqual(parseLinuxUsage(stat, "Name:\tx\nVmRSS:\t  20480 kB\n"), { ppid: 1200, bytes: 20480 * 1024, cpuMs: 3000 });
  assert.deepEqual(parseLinuxUsage(stat, ""), { ppid: 1200, bytes: null, cpuMs: 3000 }, "без status — память неизвестна");
  assert.equal(parseLinuxUsage("испорчено", ""), null);
  assert.equal(exitedChildrenCpuMs({ platform: "linux", stat: () => stat.replace("250 50 0 0", "250 50 7 5") }), 120, "вышедшие дети — cutime + cstime");
  assert.deepEqual(["win32", "darwin"].map((platform) => exitedChildrenCpuMs({ platform })), [0, null]);
});

test("снимок macOS: rss в КБ, время ps в любом виде", () => {
  assert.equal(parsePsTime("0:00.01"), 10);
  assert.equal(parsePsTime("12:34.56"), 754_560);
  assert.equal(parsePsTime("1:02:03.50"), 3_723_500);
  assert.equal(parsePsTime("2-01:00:00"), (2 * 24 + 1) * 3600 * 1000);
  assert.equal(parsePsTime("-"), null);
  assert.deepEqual(parsePsUsage("  501   1  10240   0:01.50\n  777 501   2048 0:00.00\nзаголовок\n"), [
    { pid: 501, ppid: 1, bytes: 10240 * 1024, cpuMs: 1500 },
    { pid: 777, ppid: 501, bytes: 2048 * 1024, cpuMs: 0 },
  ]);
});

test("macOS: службы WebKit по полному пути, память из top в единицах", () => {
  const path = "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit";
  assert.deepEqual([...parseWebKitServices(`  301 ${path}.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent\n  302 ${path}.GPU.xpc/Contents/MacOS/com.apple.WebKit.GPU\n  303 /tmp/not-com.apple.WebKit.GPU\n  304 /bin/zsh\n`)], [301, 302]);
  const MB = 1024 * 1024;
  assert.deepEqual([...parseTopMemory("Processes: 2 total\nPID    MEM    COMMAND\n301    12M    com.apple.WebKit\n302    1536K+ liver-shell\n303    1.5G-  Google Chrome He\n304    N/A    x\n")], [[301, { bytes: 12 * MB, name: "com.apple.WebKit" }], [302, { bytes: 1.5 * MB, name: "liver-shell" }], [303, { bytes: 1536 * MB, name: "Google Chrome He" }]]);
});

test("дерево окна: корень и все потомки, чужие и петли — мимо; корня нет — пусто", () => {
  const rows = [{ pid: 10, ppid: 1 }, { pid: 11, ppid: 10 }, { pid: 12, ppid: 11 }, { pid: 20, ppid: 1 }, { pid: 30, ppid: 30 }];
  assert.deepEqual([...treeOf(rows, 10)].sort(), [10, 11, 12]);
  assert.deepEqual([...treeOf(rows, 99)], []);
  // Номер вышедшего родителя достался нашему процессу 11: 40 старше его — чужой, вместе со своим 41.
  const reused = [{ pid: 10, ppid: 1, created: 100 }, { pid: 11, ppid: 10, created: 200 }, { pid: 12, ppid: 11, created: 200 }, { pid: 40, ppid: 11, created: 150 }, { pid: 41, ppid: 40, created: 300 }];
  assert.deepEqual([...treeOf(reused, 10)], [10, 11, 12], "сирота с чужим номером родителя — не потомок");
  assert.deepEqual([...treeOf([{ pid: 10, ppid: 1, created: 100 }, { pid: 11, ppid: 10, created: null }], 10)], [10, 11], "время неизвестно — по номеру родителя");
});

test("итог замера: память дерева в конце, процессор — прирост; новый процесс — всё его время", () => {
  const before = [{ pid: 10, ppid: 1, bytes: 100, cpuMs: 1000 }, { pid: 11, ppid: 10, bytes: 50, cpuMs: 500 }, { pid: 20, ppid: 1, bytes: 9999, cpuMs: 0 }];
  const after = [{ pid: 10, ppid: 1, bytes: 120, cpuMs: 1300 }, { pid: 11, ppid: 10, bytes: 60, cpuMs: 500 }, { pid: 12, ppid: 10, bytes: 30, cpuMs: 200 },
    { pid: 13, ppid: 10, bytes: null, cpuMs: null }, { pid: 20, ppid: 1, bytes: 9999, cpuMs: 99_999 }];
  assert.deepEqual(idleUsage(before, after, 10), { processes: 4, bytes: 210, cpuMs: 500, unknown: 1 });
  assert.equal(idleUsage(before, after, 10, 10).processes, 3, "обёртка самого замера — не в счёт, её дети — в счёт");
  assert.deepEqual(idleUsage(before, after, 10, null, [20, 77]), { processes: 5, bytes: 210 + 9999, cpuMs: 500 + 99_999, unknown: 1 }, "служба движка вне дерева — в счёт, уже вышедшая — нет");
});

test("строка итога и строка таблицы", () => {
  const result = { label: "windows-latest", idleS: 60, own: 200 * 1024 * 1024, usage: { processes: 5, bytes: 300 * 1024 * 1024, cpuMs: 1234, unknown: 0 }, packages: [{ path: join("package", "Liver-Setup-Windows.exe"), bytes: 150 * 1024 * 1024 }] };
  assert.equal(summaryLine(result), "window windows-latest: memory 300.0 MB in 5 processes, 200.0 MB without shared pages, idle CPU 1.23 s over 60 s, Liver-Setup-Windows.exe 150.0 MB");
  assert.equal(summaryRow(result), "| windows-latest | 300.0 MB (5) | 200.0 MB | 1.23 s / 60 s | Liver-Setup-Windows.exe 150.0 MB |");
  assert.equal(SUMMARY_HEADER.split("\n")[0].split("|").length, summaryRow(result).split("|").length, "столбцов столько же, сколько в заголовке");
  const rows = (cpu) => [{ pid: 1, cpuMs: cpu, role: "" }, { pid: 2, cpuMs: 2 * cpu, role: "renderer" }];
  const memory = new Map([[1, { bytes: 1024 * 1024, name: "Liver.exe" }], [2, { bytes: 2 * 1024 * 1024, name: "web.exe" }], [3, { bytes: 1, name: "late" }]]);
  assert.equal(eachLine("x", memory, rows(100), rows(200)), "window x, by process: web.exe renderer 2.0 MB 0.20 s, Liver.exe 1.0 MB 0.10 s, late 0.0 MB 0.00 s");
  assert.match(summaryLine({ ...result, packages: [], usage: { ...result.usage, unknown: 2 } }), /, 2 processes not readable$/);
});

test("сервер панели: его процессор, программы и запросы — своей строкой", () => {
  const before = [{ pid: 1, ppid: 0, cpuMs: 5 }, { pid: 2, ppid: 1, cpuMs: 100 }, { pid: 3, ppid: 1, cpuMs: 0 }, { pid: 4, ppid: 3, cpuMs: 0 }];
  const after = [{ pid: 1, ppid: 0, cpuMs: 900 }, { pid: 2, ppid: 1, cpuMs: 160 }, { pid: 3, ppid: 1, cpuMs: 500 }, { pid: 4, ppid: 3, cpuMs: 500 }, { pid: 5, ppid: 1, cpuMs: 300 }];
  assert.equal(helperCpuMs(before, after, 1, [3]), 60, "без самого сервера, без дерева окна и без программы самого снимка");
  assert.equal(serverLine({ label: "x", idleS: 60, server: { cpuMs: 1234, programs: 3, programsMs: 50, requests: 7 } }), "server x: CPU 1.23 s, programs it started 3 (0.05 s), 7 requests over 60 s");
  assert.match(serverLine({ label: "x", idleS: 60, server: { cpuMs: 0, programs: 3, programsMs: null, requests: 7 } }), /started 3 \(CPU unknown\)/);
});

test("параметры: папка, срок, пакеты, своя команда окна после «--»; ошибки — словами", () => {
  const args = parseArgs(["--root", "app", "--idle", "30", "--label", "x", "--package", "a.exe", "--package", "b", "--", "shell.exe", "--flag"]);
  assert.equal(args.idleS, 30);
  assert.equal(args.label, "x");
  assert.equal(args.packages.length, 2);
  assert.deepEqual(args.command, ["shell.exe", "--flag"], "аргументы окна — как есть");
  assert.equal(parseArgs([]).command, null, "без команды — Electron из <root>/desktop");
  assert.equal(parseArgs([]).idleS, 60);
  assert.deepEqual([parseArgs([]).shell, parseArgs(["--shell", "--idle", "5"]).shell, parseArgs(["--shell", "--idle", "5"]).idleS], [false, true, 5]);
  assert.deepEqual([parseArgs([]).tray, parseArgs(["--tray", "--", "x"]).tray], [false, true]);
  assert.throws(() => parseArgs(["--shell", "--", "x"]), /not both/);
  assert.throws(() => parseArgs(["--idle", "0"]), /--idle/);
  assert.throws(() => parseArgs(["--what", "1"]), /unknown option/);
  assert.throws(() => parseArgs(["--root"]), /no value/);
  assert.throws(() => parseArgs(["--"]), /without a program/);
});

test("окружение замера: живое снято, профиль и данные панели — во временной папке", () => {
  const home = join(tmpdir(), "m");
  const env = measureEnv(home, { PATH: "/bin", HOME: "/home/real", USERPROFILE: "C:\\real", AGENT_ID: "a", TELEGRAM_BOT_TOKEN: "t", CODEX_HOME: "c", CLAUDE_CONFIG_DIR: "d", AGENT_CONSOLE_HOME: "/live", ELECTRON_RUN_AS_NODE: "1" });
  assert.equal(env.PATH, "/bin");
  for (const name of ["AGENT_ID", "TELEGRAM_BOT_TOKEN", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "ELECTRON_RUN_AS_NODE"]) assert.equal(env[name], undefined, name);
  for (const name of ["HOME", "USERPROFILE", "AGENT_CONSOLE_HOME", "LIVER_TEST_REPORT", "APPDATA", "XDG_CONFIG_HOME"]) assert.ok(env[name].startsWith(home), name);
  assert.equal(env.LIVER_NODE, process.execPath);
});

test("вес пакета: файл или папка целиком", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-measure-"));
  try {
    writeFileSync(join(dir, "a"), Buffer.alloc(100));
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "b"), Buffer.alloc(50));
    assert.equal(sizeOf(join(dir, "a")), 100);
    assert.equal(sizeOf(dir), 150);
  } finally { removeTestDir(dir); }
});

test("настоящий снимок этой машины: свой процесс — с родителем, памятью и процессором", async () => {
  const rows = await processUsage();
  const self = rows.find((r) => r.pid === process.pid);
  assert.ok(self, "свой процесс в снимке");
  assert.equal(self.ppid, process.ppid);
  assert.ok(self.bytes > 1024 * 1024, `память: ${self.bytes}`);
  assert.ok(self.cpuMs >= 0, `процессор: ${self.cpuMs}`);
  if (process.platform === "win32") {
    assert.match(self.name, /^node\.exe$/i);
    assert.ok(self.created > 0, "время запуска — для опознания сирот");
  }
  assert.ok(treeOf(rows, process.pid).has(process.pid));
  const own = await ownMemory([process.pid]);
  assert.ok(own.get(process.pid)?.bytes > 1024 * 1024, `без общих страниц: ${JSON.stringify(own.get(process.pid))}`);
});
