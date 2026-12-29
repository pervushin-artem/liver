// Снимок процессов по системам (console-core/platform/process-memory.mjs): разбор вывода
// Windows, macOS и Linux на поддельных данных, помощник Windows, и настоящий снимок дерева
// самого прогона на этой системе (дерево и сумма — console-core/agent-memory.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { memoryReport } from "../console-core/agent-memory.mjs";
import {
  createProcessSnapshots, createWindowsHelper, forTests, parseLinuxMemory, parseLinuxStat, parsePsSnapshot, parseWindowsSnapshot,
} from "../console-core/platform/process-memory.mjs";

const MB = 1024 * 1024;

test("Windows: строки помощника, метрика, отказ и обрыв", () => {
  const text = "4\t0\t\t\tSystem\t\n101\t100\t1798520000000\t419430400\tclaude.exe\t\"C:\\x\\claude.exe\" --channels a\tb\nEND private\n";
  const { metric, rows } = parseWindowsSnapshot(text);
  assert.equal(metric, "private");
  assert.deepEqual(rows[0], { pid: 4, ppid: 0, created: null, bytes: null, name: "System", command: "" });
  assert.deepEqual(rows[1], { pid: 101, ppid: 100, created: 1798520000000, bytes: 419430400, name: "claude.exe", command: "\"C:\\x\\claude.exe\" --channels a b" });
  assert.equal(parseWindowsSnapshot("END workingSet\n").metric, "workingSet");
  assert.throws(() => parseWindowsSnapshot("FAIL доступ запрещён\n"), /доступ запрещён/);
  assert.throws(() => parseWindowsSnapshot("101\t100\t1\t2\tx\t\n"), /no END/, "обрыв посередине — не «процессов нет»");
});

test("Windows: помощник один на много снимков, упал — следующий снимок поднимает новый", async () => {
  const started = [];
  const run = () => {
    const listeners = {};
    const child = {
      stdout: { setEncoding() {}, on: (e, fn) => { listeners.data = fn; }, ref() {}, unref() {} },
      stdin: { write: () => queueMicrotask(() => listeners.data(`7\t1\t5\t${MB}\tclaude.exe\tclaude\nEND private\n`)), on() {}, end() {}, ref() {}, unref() {} },
      once: (e, fn) => { listeners[e] = fn; }, kill() {}, ref() {}, unref() {},
    };
    started.push(listeners);
    return child;
  };
  const helper = createWindowsHelper({ run, idleMs: 60_000 });
  assert.equal((await helper.take()).rows[0].name, "claude.exe");
  await helper.take();
  assert.equal(started.length, 1, "второй снимок — тем же помощником");
  started[0].exit();
  await helper.take();
  assert.equal(started.length, 2, "помощник вышел — поднят новый");
  helper.close();
});

test("macOS: ps с временем старта и пробелами в команде", () => {
  const rows = parsePsSnapshot("  101   100  409600 Tue Dec 29 10:00:05 2026 /Applications/Claude Helper.app/x --y z\n junk\n");
  assert.deepEqual(rows, [{ pid: 101, ppid: 100, created: Date.UTC(2026, 11, 29, 10, 0, 5), bytes: 409600 * 1024, name: "Claude", command: "/Applications/Claude Helper.app/x --y z" }]);
});

test("Linux: /proc — stat со скобками в имени, Pss, запасной VmRSS, процесс, вышедший посреди снимка", () => {
  assert.deepEqual(parseLinuxStat("42 (we (ird) name) S 7 42 42 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0"), { ppid: 7, ticks: 12345, name: "we (ird) name" });
  assert.equal(parseLinuxStat("garbage"), null);
  assert.deepEqual(parseLinuxMemory("Rss: 900 kB\nPss: 300 kB\n", ""), { bytes: 300 * 1024, metric: "pss" });
  assert.deepEqual(parseLinuxMemory("", "VmRSS:\t  800 kB\n"), { bytes: 800 * 1024, metric: "rss" });
  assert.equal(parseLinuxMemory("", ""), null);
  const files = {
    "/proc/stat": "cpu 1 2\nbtime 1798520000\n",
    "/proc/10/stat": "10 (claude) S 1 0 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 500 0 0",
    "/proc/11/stat": "11 (bun) S 10 0 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 600 0 0",
    "/proc/10/smaps_rollup": "Pss: 1024 kB\n", "/proc/10/cmdline": "claude\0--x\0",
    "/proc/11/status": "VmRSS: 2048 kB\n", "/proc/11/cmdline": "bun\0",
  };
  const read = (p) => { if (!(p in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); return files[p]; };
  const snap = forTests.linuxSnapshot(read, () => ["10", "11", "12", "self", "stat"]);
  assert.deepEqual(snap.rows.map((r) => [r.pid, r.ppid, r.created]), [[10, 1, 1798520000000 + 5000], [11, 10, 1798520000000 + 6000]], "вышедший 12 пропущен");
  const measured = snap.measure([10, 11]);
  assert.deepEqual(measured.get(10), { bytes: MB, command: "claude --x" });
  assert.equal(measured.get(11).bytes, 2 * MB);
  assert.equal(snap.metric, "rss", "хоть один без Pss — метрика честно «rss»");
});

// --- настоящий снимок -------------------------------------------------------------------

test("настоящий снимок этой системы: дерево прогона вместе с ребёнком, память больше нуля", { timeout: 60_000 }, async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  await new Promise((done, fail) => { child.once("spawn", done); child.once("error", fail); });
  const snapshots = createProcessSnapshots();
  try {
    const snapshot = await snapshots.take();
    assert.ok(snapshot.rows.length > 2, "в снимке процессы машины");
    const report = await memoryReport({ snapshot, agents: [{ key: "claude:self", pid: process.pid, rootPids: [process.pid] }], writtenAt: new Date().toISOString() });
    const mine = report.agents[0];
    assert.ok(mine.processes.some((p) => p.pid === process.pid), "сам прогон");
    assert.ok(mine.processes.some((p) => p.pid === child.pid), "и его ребёнок");
    assert.ok(mine.mb > 5, `память прогона ${mine.mb} МБ`);
    assert.ok(["private", "workingSet", "pss", "rss"].includes(report.metric), report.metric);
    assert.ok(snapshot.costMs < 30_000);
  } finally {
    snapshots.close();
    child.kill("SIGKILL");
  }
});
