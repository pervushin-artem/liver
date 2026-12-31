// Опознание процесса (console-core/platform/processes.mjs) — на настоящих процессах
// текущей системы — и снятие сессий, оставшихся от прошлого запуска роутера.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import { parsePsIdentity, processIdentity } from "../console-core/platform/processes.mjs";
import { sweepOrphans } from "../claude-router/router.mjs";

async function withChild(marker, run) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker], { stdio: "ignore", windowsHide: true });
  const exited = new Promise((done) => child.once("exit", done));
  await new Promise((done, fail) => { child.once("spawn", done); child.once("error", fail); });
  try { await run(child, exited); } finally { child.kill("SIGKILL"); await exited; }
}

test("командная строка и время старта — настоящего процесса; его уже нет — null", async () => {
  const marker = randomUUID();
  let pid;
  await withChild(marker, async (child) => {
    pid = child.pid;
    const info = processIdentity(pid);
    assert.ok(info.commandLine.includes(marker), info.commandLine);
    assert.ok(Math.abs(info.created - Date.now()) < 60_000, new Date(info.created).toISOString());
  });
  assert.equal(processIdentity(pid), null);
  for (const bad of [0, -1, "1; ls", null, undefined, 1.5]) assert.equal(processIdentity(bad), null);
});

test("разбор ps: однозначное число дня, пробелы в команде; непонятное — null", () => {
  assert.deepEqual(parsePsIdentity("Tue Dec  1 09:05:07 2026 /usr/bin/node a b  c\n"), { commandLine: "/usr/bin/node a b  c", created: Date.UTC(2026, 11, 1, 9, 5, 7) });
  for (const bad of ["", null, "node", "вт дек  1 09:05:07 2026 node"]) assert.equal(parsePsIdentity(bad), null);
});

const storeWith = (state) => ({
  listKeys: () => ["dm-1"], readState: () => state, patchState: (_key, patch) => Object.assign(state, patch),
});

test("сирота снимается, только если это точно она: номер сессии и время старта совпали", async () => {
  const sessionId = randomUUID();
  await withChild(sessionId, async (child, exited) => {
    const alive = () => child.exitCode === null && child.signalCode === null;
    const base = { pid: child.pid, sessionId, startedAt: new Date().toISOString(), live: true };
    // Чужая сессия и процесс, начатый намного позже записанного (pid выдан заново).
    for (const other of [{ sessionId: randomUUID() }, { sessionId: "" }, { startedAt: new Date(Date.now() - 3_600_000).toISOString() }]) {
      const state = { ...base, ...other };
      sweepOrphans(storeWith(state));
      await new Promise((done) => setTimeout(done, 200));
      assert.ok(alive(), JSON.stringify(other));
      assert.equal(state.pid, null, "запись о сессии очищена");
    }
    sweepOrphans(storeWith({ ...base }));
    await exited;
    assert.equal(alive(), false);
  });
});

test("killTree снимает процесс вместе с потомками (как сессию claude с её MCP-серверами)", async () => {
  const { killTree, prepareTree, spawnTree } = await import("../console-core/platform/process-tree.mjs");
  await prepareTree();
  // Родитель поднимает потомка (как claude — MCP-сервер) и печатает его pid.
  const parentCode = "const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000);";
  const parent = spawnTree(process.execPath, ["-e", parentCode], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const grandchild = await new Promise((resolve, reject) => {
    parent.stdout.once("data", (d) => resolve(Number(String(d).trim())));
    parent.once("error", reject);
  });
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };
  assert.ok(alive(grandchild), "потомок запущен");
  killTree(parent);
  for (let i = 0; i < 50 && (alive(grandchild) || alive(parent.pid)); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(parent.pid), false, "процесс снят");
  assert.equal(alive(grandchild), false, "и его потомок — не сирота");
});

test("killTree без pid ничего не делает (kill(-0) снял бы свою же группу)", async () => {
  const { killTree } = await import("../console-core/platform/process-tree.mjs");
  const calls = [];
  killTree({ pid: undefined, kill: () => calls.push("kill") }, { platform: "win32", snapshot: () => calls.push("snapshot"), kill: () => calls.push("kill") });
  killTree(null);
  assert.deepEqual(calls, []);
});

test("killTree на Windows: чужая программа с номером умершей запускалки — не потомок (Discord, 30.12.2026)", async () => {
  const { killTree } = await import("../console-core/platform/process-tree.mjs");
  const t = 1_800_000_000_000;
  const rows = [
    { pid: 100, ppid: 1, created: t + 10 },    // снимаемый процесс
    { pid: 101, ppid: 100, created: t + 11 },  // его ребёнок
    { pid: 102, ppid: 101, created: t + 12 },  // внук
    { pid: 200, ppid: 101, created: t },       // чужая программа: её запускалка умерла, номер 101 достался ребёнку
    { pid: 201, ppid: 200, created: t + 1 },   // её ребёнок
    { pid: 103, ppid: 100, created: null },    // время неизвестно — верим номеру
  ];
  const killed = [];
  killTree({ pid: 100 }, { platform: "win32", snapshot: () => rows, kill: (pid) => killed.push(pid) });
  assert.deepEqual(killed.slice(-1), [100], "сам процесс — последним");
  assert.deepEqual([...killed].sort(), [100, 101, 102, 103], "свои потомки сняты, чужая программа и её дети — нет");
  assert.ok(killed.indexOf(102) < killed.indexOf(101), "сначала глубокие");

  const only = [];
  killTree({ pid: 100 }, { platform: "win32", snapshot: () => { throw new Error("нет снимка"); }, kill: (pid) => only.push(pid) });
  assert.deepEqual(only, [100], "снимка нет — снят только сам процесс, а не дерево наугад");
});
