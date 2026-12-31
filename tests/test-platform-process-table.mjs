// Таблица процессов на проход службы (console-core/platform/process-table.mjs): на Windows —
// из одного снимка помощника (подставного и настоящего), на Linux и macOS — те же имена над
// прежними функциями; при сбое — прежний снимок и одна неполадка на серию; список работы и
// служб — тот же, что у супервизора Windows (panel/agent-sleep.ps1). Настоящие процессы —
// только свои: «агент» node с рабочей оболочкой под ним.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { programMatches } from "../console-core/agent-pause.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { createProcessTable } from "../console-core/platform/process-table.mjs";
import { isServiceCommand, isWorkProgram, processIdentity } from "../console-core/platform/processes.mjs";
import { killTree } from "../console-core/platform/process-tree.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const MB = 1024 * 1024;
const T0 = 1_798_520_000_000;

// Агент 10 (лаунчер) → claude 11 → bash 12 (работа) и node 13 слушателя таймеров с bash 14
// под ним (служба — ветка не в счёт); 20 — сирота: его ppid 10 указывает на прежний процесс
// с этим номером (он старше лаунчера). 30 — программа владельца.
const ROWS = [
  { pid: 10, ppid: 1, created: T0, bytes: 10 * MB, name: "powershell.exe", command: "powershell.exe -File launch.ps1 -AgentId a" },
  { pid: 11, ppid: 10, created: T0 + 1000, bytes: 300 * MB, name: "claude.exe", command: "claude.exe --channels x" },
  { pid: 12, ppid: 11, created: T0 + 2000, bytes: 4 * MB, name: "bash.exe", command: "bash.exe -c ffmpeg -i in.mp4 out.mp4" },
  { pid: 13, ppid: 11, created: T0 + 2000, bytes: 30 * MB, name: "node.exe", command: "node.exe C:\\app\\console-core\\Timer-Listener.mjs --agent a" },
  { pid: 14, ppid: 13, created: T0 + 3000, bytes: 2 * MB, name: "bash.exe", command: "bash.exe" },
  { pid: 20, ppid: 10, created: T0 - 5000, bytes: 50 * MB, name: "cmd.exe", command: "cmd.exe /c old" },
  { pid: 30, ppid: 1, created: null, bytes: null, name: "Photoshop.exe", command: "" },
];

function fakeHelper() {
  const h = { next: () => ({ metric: "private", rows: ROWS }), closed: false };
  h.take = async () => h.next();
  h.close = () => { h.closed = true; };
  return h;
}

function table(extra = {}) {
  const helper = fakeHelper();
  const events = [];
  let time = T0 + 10_000;
  const t = createProcessTable({ platform: "win32", helper, alive: (pid) => pid !== 99, now: () => time,
    onFailure: (error) => events.push(`fail ${error.message}`), onRecover: () => events.push("recover"), ...extra });
  return { t, helper, events, tick: (ms) => { time += ms; } };
}

test("Windows: до первого снимка — «не узнать» у каждой функции", () => {
  const { t } = table();
  assert.equal(t.processIdentity(10), null);
  assert.equal(t.isProgramRunning(() => true), null);
  assert.equal(t.hasBackgroundWork(10), true, "не узнать — «работает»: усыпить значило бы оборвать");
  assert.deepEqual(t.backgroundCommands(10), []);
  assert.deepEqual([...t.processMemoryMb([10])], []);
  assert.equal(t.rows, null);
});

test("Windows: всё из одного снимка — опознание, программа, фоновая работа, память дерева", async () => {
  const { t, helper } = table();
  assert.equal(await t.refresh(), true);
  assert.deepEqual(t.processIdentity(11), { commandLine: "claude.exe --channels x", created: T0 + 1000, stamp: String(T0 + 1000) });
  assert.deepEqual(t.processIdentity("11"), t.processIdentity(11), "номер строкой — тот же");
  assert.equal(t.processIdentity(99), null, "в снимке нет — значит, не узнать");
  assert.equal(t.processIdentity(30), null, "без времени старта (чужой процесс) — не опознать");
  for (const bad of [0, -1, "1; ls", null, undefined, 1.5]) assert.equal(t.processIdentity(bad), null, String(bad));

  assert.equal(t.isProgramRunning((name) => programMatches(name, "photoshop")), true);
  assert.equal(t.isProgramRunning((name) => programMatches(name, "blender")), false);

  assert.equal(t.hasBackgroundWork(10), true);
  assert.deepEqual(t.backgroundCommands(10), ["bash.exe -c ffmpeg -i in.mp4 out.mp4"], "служба и сирота не в счёт");
  assert.equal(t.hasBackgroundWork(12), false, "в снимке, но без рабочих потомков — работы нет");
  assert.equal(t.hasBackgroundWork(77), true, "корня нет в снимке (поднят после него) — не узнать, значит «работает»");
  assert.deepEqual(t.backgroundCommands(77), []);

  // 10 + 11 + 12 + 13 + 14 = 346 МБ; сирота 20 не в дереве агента.
  assert.deepEqual([...t.processMemoryMb([10, 11, 77])], [[10, 346], [11, 336], [77, 0]]);
  assert.deepEqual([...t.processMemoryMb([])], []);
  assert.equal(t.rows.length, ROWS.length);
  t.close();
  assert.equal(helper.closed, false, "переданный помощник (в нём могут быть мьютексы) закрывает его хозяин");
});

test("Windows: сбой снимка — прежний снимок и одна неполадка на серию; давний прежний — «не узнать»", async () => {
  const { t, helper, events, tick } = table({ staleMs: 60_000 });
  helper.next = () => { throw new Error("helper exited"); };
  assert.equal(await t.refresh(), false);
  assert.equal(await t.refresh(), false);
  assert.deepEqual(events, ["fail helper exited"], "серия сбоев — одна строка");
  assert.equal(t.processIdentity(11), null, "прежнего снимка нет — не узнать, а не «процессов нет»");

  helper.next = () => ({ metric: "private", rows: ROWS });
  assert.equal(await t.refresh(), true);
  assert.deepEqual(events, ["fail helper exited", "recover"]);

  helper.next = () => ({ metric: "private", rows: [] });
  tick(30_000);
  assert.equal(await t.refresh(), false, "пустой снимок — сбой, а не «все вышли»");
  assert.deepEqual(events, ["fail helper exited", "recover", "fail process snapshot: empty"]);
  assert.equal(t.processIdentity(11), null, "после неудачного снимка опознания нет: номер мог достаться другому");
  assert.equal(t.isProgramRunning((name) => programMatches(name, "photoshop")), true, "прежний снимок в силе");
  assert.deepEqual(t.backgroundCommands(10), ["bash.exe -c ffmpeg -i in.mp4 out.mp4"]);
  helper.next = () => ({ metric: "private", rows: ROWS });
  assert.equal(await t.refresh(), true);
  assert.equal(t.processIdentity(11).created, T0 + 1000, "снимок удался — опознание снова есть");
  helper.next = () => { throw new Error("again"); };
  assert.equal(await t.refresh(), false);
  tick(61_000);
  assert.equal(t.isProgramRunning(() => true), null, "прежний старше staleMs — не узнать");
  assert.equal(t.hasBackgroundWork(10), true);
  assert.deepEqual(t.backgroundCommands(10), []);
});

test("Linux и macOS: те же имена над прежними функциями, refresh ничего не снимает", async () => {
  for (const platform of ["linux", "darwin"]) {
    const t = createProcessTable({ platform, helper: { take: () => assert.fail("снимок не нужен") } });
    assert.equal(await t.refresh(), true);
    for (const name of ["processIdentity", "isProgramRunning", "hasBackgroundWork", "backgroundCommands", "processMemoryMb"]) assert.equal(typeof t[name], "function", name);
    assert.equal(t.rows, null);
    t.close();
  }
});

test("список работы и служб — тот же, что у супервизора Windows (panel/agent-sleep.ps1)", () => {
  const ps = readFileSync(join(root, "panel", "agent-sleep.ps1"), "utf8");
  const names = [.../\$script:BackgroundWorkProcessNames = @\(([^)]*)\)/.exec(ps)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(names.length >= 5, names.join(","));
  for (const name of names) assert.equal(isWorkProgram(name), true, name);
  for (const name of ["node.exe", "bun.exe", "claude.exe", "conhost.exe", "codex.exe", "node", "claude"]) assert.equal(isWorkProgram(name), false, name);
  for (const name of ["/bin/bash", "-zsh", "python3.12", "C:\\Python\\pythonw.exe", "FFMPEG.EXE"]) assert.equal(isWorkProgram(name), true, name);
  const pattern = new RegExp(/\$script:BackgroundServicePattern = '([^']+)'/.exec(ps)[1], "i");
  for (const command of ["node timer-listener.mjs --agent a", "node C:\\x\\Computer-MCP.mjs", "node chat-mcp.mjs", "bash -c sleep 1", ""]) {
    assert.equal(isServiceCommand(command), pattern.test(command), command);
  }
});

// --- настоящие процессы этой системы ------------------------------------------------------

/** «Агент» — node с рабочей оболочкой под ним (на Windows cmd, иначе sh; «; true» — чтобы sh не заменил себя на sleep). */
function startAgent(marker) {
  const shell = process.platform === "win32" ? [windowsProgram("cmd.exe"), ["/d", "/c", "ping", "-n", "120", "127.0.0.1"]] : ["/bin/sh", ["-c", "sleep 120; true"]];
  const script = `require("node:child_process").spawn(${JSON.stringify(shell[0])}, ${JSON.stringify(shell[1])}, { stdio: "ignore", windowsHide: true }); setInterval(() => {}, 1000);`;
  return spawn(process.execPath, ["-e", script, marker], { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
}

test("настоящие процессы: опознание, фоновая работа, память и программа — у своего «агента»", { timeout: 180_000 }, async () => {
  const marker = randomUUID();
  const agent = startAgent(marker);
  const exited = new Promise((done) => agent.once("exit", done));
  const t = createProcessTable({ onFailure: (error) => assert.fail(`снимок: ${error.message}`) });
  try {
    await new Promise((done, fail) => { agent.once("spawn", done); agent.once("error", fail); });
    const deadline = Date.now() + 60_000;
    for (;;) {
      await t.refresh();
      if (t.backgroundCommands(agent.pid).length && t.processIdentity(agent.pid)) break;
      assert.ok(Date.now() < deadline, "оболочка под «агентом» не появилась за 60 с");
      await new Promise((r) => setTimeout(r, 300));
    }
    const info = t.processIdentity(agent.pid);
    assert.ok(info.commandLine.includes(marker), info.commandLine);
    assert.ok(Math.abs(info.created - Date.now()) < 120_000, new Date(info.created).toISOString());
    if (process.platform === "win32") {
      // Отметка старта — та же, что у прежнего опознания по номеру (Win32_Process): служба
      // сверяет сохранённую отметку, и обе дороги должны давать одну.
      assert.equal(info.stamp, processIdentity(agent.pid)?.stamp, "отметка снимка = отметка Win32_Process");
      assert.ok(t.rows.some((row) => row.pid === process.pid), "в снимке сам прогон");
    }
    assert.ok(t.backgroundCommands(agent.pid).some((command) => command.includes("127.0.0.1") || command.includes("sleep 120")), t.backgroundCommands(agent.pid).join(" | "));
    assert.ok(t.processMemoryMb([agent.pid]).get(agent.pid) > 5, `память «агента»: ${t.processMemoryMb([agent.pid]).get(agent.pid)} МБ`);
    const node = process.execPath.split(/[\\/]/).at(-1);
    assert.equal(t.isProgramRunning((name) => programMatches(name, node)), true, node);
    assert.equal(t.isProgramRunning((name) => programMatches(name, `no-such-${marker}`)), false);
    killTree(agent);
    await exited;
    await t.refresh();
    // Номер мог сразу достаться другому процессу — тогда это уже не наш «агент».
    assert.ok(!t.processIdentity(agent.pid)?.commandLine.includes(marker), "вышел — не опознаётся");
  } finally {
    killTree(agent);
    t.close();
  }
});
