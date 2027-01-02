// Память агентов: деревья процессов и суммы (console-core/agent-memory.mjs) на поддельных
// снимках. Разбор снимков систем и настоящий снимок — tests/test-platform-process-memory.mjs.
import test from "node:test";
import assert from "node:assert/strict";

import { indexSnapshot } from "../console-core/platform/processes.mjs";
import { memoryReport, ownerTrees, redactCommand } from "../console-core/agent-memory.mjs";

const MB = 1024 * 1024;
const T0 = Date.UTC(2026, 11, 29, 10, 0, 0);
const WRITTEN = new Date(T0 + 60_000).toISOString();

/** Снимок из строк [pid, ppid, старт-смещение с, МБ, имя]; measure — память из тех же строк. */
function fakeSnapshot(rows, metric = "private") {
  const list = rows.map(([pid, ppid, at, mb, name, command = `${name} --x`]) => ({ pid, ppid, created: at == null ? null : T0 + at * 1000, bytes: mb * MB, name, command }));
  const first = new Map();
  for (const r of list) if (!first.has(r.pid)) first.set(r.pid, r);
  return { metric, costMs: 3, rows: list, measure: (pids) => new Map(pids.map((p) => [p, { bytes: first.get(p)?.bytes ?? null, command: first.get(p)?.command }])) };
}

// Флот: лаунчер 100 → claude 101 → bun 102 (плагин) → bash 103; Codex: мост 200 → app-server 201.
// Общий терминал 50 — родитель обоих лаунчеров, но ничей.
const FLEET = [
  [50, 1, 0, 300, "WindowsTerminal.exe"],
  [100, 50, 1, 70, "powershell.exe"], [101, 100, 2, 400, "claude.exe"], [102, 101, 3, 60, "bun.exe"], [103, 102, 4, 5, "bash.exe"],
  [200, 50, 1, 80, "node.exe"], [201, 200, 2, 120, "codex.exe"],
];

test("дерево агента: все потомки корней; общий родитель и чужое дерево — нет", async () => {
  const report = await memoryReport({ snapshot: fakeSnapshot(FLEET), writtenAt: WRITTEN,
    agents: [{ key: "claude:a", pid: 101, rootPids: [100, 101] }, { key: "codex:b", pid: 200, rootPids: [200] }] });
  const a = report.agents.find((x) => x.key === "claude:a");
  assert.equal(a.mb, 535);
  assert.deepEqual(a.processes.map((p) => p.name), ["claude.exe", "powershell.exe", "bun.exe", "bash.exe"], "по убыванию памяти");
  assert.equal(report.agents.find((x) => x.key === "codex:b").mb, 200);
  assert.equal(report.totalMb, 735, "итог — сумма агентов, без общего терминала");
  assert.equal(report.metric, "private");
});

test("номер, выданный заново: корень моложе статуса и сирота с чужим «родителем» — не в дереве", async () => {
  const rows = [
    // Корень 100 поднят ПОСЛЕ записи статуса — это уже не лаунчер агента.
    [100, 1, 600, 50, "notepad.exe"],
    // Корень 300 — настоящий; 301 — его ребёнок; 302 стартовал раньше 300: его родитель умер, номер достался 300.
    [300, 1, 10, 100, "claude.exe"], [301, 300, 20, 30, "bun.exe"], [302, 300, 5, 900, "chrome.exe"],
  ];
  const report = await memoryReport({ snapshot: fakeSnapshot(rows), writtenAt: WRITTEN,
    agents: [{ key: "claude:old", pid: 100, rootPids: [100] }, { key: "claude:new", pid: 300, rootPids: [300] }] });
  assert.equal(report.agents[0].mb, 0, "корень с чужим номером не считается");
  assert.deepEqual(report.agents[0].processes, []);
  assert.deepEqual(report.agents[1].processes.map((p) => p.pid), [300, 301], "сирота 302 не приписана");
});

test("агент без pid, процесс, указанный дважды, петля родителей и сирота без родителя", async () => {
  const rows = [
    [10, 1, 1, 100, "claude.exe"], [10, 1, 1, 999, "claude.exe"], // повтор номера: берётся первый
    [11, 10, 2, 20, "bun.exe"], [12, 13, 3, 7, "a.exe"], [13, 12, 3, 7, "b.exe"], // 12 и 13 — петля
    [14, 77, 4, 50, "orphan.exe"], // родителя 77 нет в снимке
  ];
  const report = await memoryReport({ snapshot: fakeSnapshot(rows), writtenAt: WRITTEN,
    agents: [{ key: "claude:a", pid: 10, rootPids: [10, 10] }, { key: "claude:sleep", pid: null, rootPids: [] }, { key: "claude:loop", pid: 12 }] });
  assert.equal(report.agents[0].mb, 120, "повтор не удвоил ни корень, ни сумму");
  assert.deepEqual(report.agents[1], { key: "claude:sleep", mb: 0, processes: [] });
  assert.deepEqual(report.agents[2].processes.map((p) => p.pid).sort(), [12, 13], "петля не зациклила обход");
  assert.ok(!JSON.stringify(report).includes("orphan"), "сирота ничья");
});

test("корень другого агента — граница; общий сервер моделей — отдельно, но свой у агента — его", async () => {
  // Служба 1 держит обоих агентов (tmux); агент b — потомок дерева a, но считается сам по себе.
  const rows = [[1, 0, 0, 10, "tmux"], [20, 1, 1, 100, "claude"], [21, 20, 2, 10, "bun"], [30, 21, 3, 200, "claude"], [31, 30, 4, 5, "bash"],
    [40, 1, 1, 3000, "llama-server"], [50, 21, 5, 700, "llama-server"]];
  const report = await memoryReport({ snapshot: fakeSnapshot(rows), writtenAt: WRITTEN,
    agents: [{ key: "claude:a", pid: 20, rootPids: [20] }, { key: "claude:b", pid: 30, rootPids: [30] }],
    shared: [{ id: "model-server", pid: 40 }, { id: "inside", pid: 50 }], machine: { totalBytes: 16384 * MB, freeBytes: 3000 * MB } });
  assert.deepEqual(report.agents.map((a) => a.mb), [810, 205], "сервер моделей, которого поднял агент, — в его дереве");
  assert.deepEqual(report.shared, [{ id: "model-server", mb: 3000, processes: [{ pid: 40, name: "llama-server", mb: 3000, command: "llama-server --x" }] }]);
  assert.deepEqual(report.machine, { totalMb: 16384, freeMb: 3000 });
});

test("деревья — один проход по снимку: индекс детей строится один раз", () => {
  const rows = Array.from({ length: 2000 }, (_, i) => ({ pid: i + 2, ppid: i + 1, created: T0 + i, name: "p" }));
  const index = indexSnapshot(rows);
  const trees = ownerTrees(index, [{ id: "x", pid: 2 }], { writtenAt: new Date(T0 + 10).toISOString() });
  assert.equal(trees.get("x").length, 2000, "глубокая цепочка без рекурсии");
});

test("командная строка — без секретов и не бесконечная", () => {
  assert.equal(redactCommand("bun server.ts --token 123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA x"), "bun server.ts --token ••• x");
  assert.equal(redactCommand("node a.mjs --api-key=sk-abcdefghijklmnopqrstu"), "node a.mjs --api-key=•••");
  assert.equal(redactCommand("x /password \"a b\" y"), "x /password ••• y");
  assert.equal(redactCommand("claude --model opus"), "claude --model opus");
  assert.equal(redactCommand("env OPENAI_API_KEY=abc123 node x --auth 'a b' https://u:p4ss@host/x"), "env OPENAI_API_KEY=••• node x --auth ••• https://u:•••@host/x");
  const t0 = Date.now();
  redactCommand("-a".repeat(16_000));
  assert.ok(Date.now() - t0 < 500, "команда агента не держит сервер: длинная обрезается до проверок");
  assert.ok(redactCommand("a".repeat(5000)).length <= 601);
});
