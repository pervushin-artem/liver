// Устаревший агент: отпечаток кода агентов и момент его смены (console-core/agent-code.mjs).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AGENT_CODE_DIRS, agentCodeStamp, codeChangedAt, currentCodeStamp, isOutdated, knownCodeStamp } from "../console-core/agent-code.mjs";

function world() {
  const dir = mkdtempSync(join(tmpdir(), "ac-code-"));
  const root = join(dir, "repo");
  for (const name of AGENT_CODE_DIRS) mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, "console-core", "agent-guide.md"), "памятка");
  writeFileSync(join(root, "panel", "launch.ps1"), "лаунчер");
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(dir, "home") };
  return { root, env, done: () => removeTestDir(dir) };
}

test("отпечаток: меняет его код, памятка и лаунчер; не меняют node_modules, скрытые и чужие файлы", () => {
  const w = world();
  try {
    const first = agentCodeStamp(w.root);
    writeFileSync(join(w.root, "console-core", "notes.txt"), "не код");
    mkdirSync(join(w.root, "console-host", "node_modules"), { recursive: true });
    writeFileSync(join(w.root, "console-host", "node_modules", "x.js"), "библиотека");
    writeFileSync(join(w.root, "panel", ".scratch.md"), "черновик");
    assert.equal(agentCodeStamp(w.root), first);
    writeFileSync(join(w.root, "console-core", "agent-guide.md"), "новая памятка");
    assert.notEqual(agentCodeStamp(w.root), first, "памятка");
    const second = agentCodeStamp(w.root);
    writeFileSync(join(w.root, "panel", "launch.ps1"), "новый лаунчер");
    assert.notEqual(agentCodeStamp(w.root), second, "лаунчер");
  } finally { w.done(); }
});

test("момент смены: держится, пока код тот же; новый код — новый момент; устарел, кто поднят раньше", () => {
  const w = world();
  try {
    const t0 = new Date("2026-12-19T10:00:00Z");
    assert.equal(knownCodeStamp(w.env), null, "отметки ещё нет");
    const first = codeChangedAt({ env: w.env, now: t0, root: w.root });
    assert.deepEqual([knownCodeStamp(w.env), currentCodeStamp({ env: w.env, root: w.root })], Array(2).fill(agentCodeStamp(w.root)));
    assert.equal(first, t0.toISOString(), "первый запуск: код агентов неизвестен — все поднятые устарели");
    assert.equal(codeChangedAt({ env: w.env, now: new Date("2026-12-19T11:00:00Z"), root: w.root }), first, "тот же код — тот же момент");
    writeFileSync(join(w.root, "console-core", "agent-guide.md"), "правка");
    assert.notEqual(knownCodeStamp(w.env), agentCodeStamp(w.root), "отметка без обхода файлов — прежняя");
    const later = new Date("2026-12-19T12:00:00Z");
    assert.equal(codeChangedAt({ env: w.env, now: later, root: w.root }), later.toISOString());
    assert.equal(isOutdated(Date.parse("2026-12-19T11:59:00Z"), later.toISOString()), true);
    assert.equal(isOutdated(Date.parse("2026-12-19T12:01:00Z"), later.toISOString()), false);
    assert.equal(isOutdated(null, later.toISOString()), false, "время запуска неизвестно — не трогаем");
    assert.equal(isOutdated(Date.now(), null), false);
  } finally { w.done(); }
});
