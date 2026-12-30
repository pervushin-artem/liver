// С какого момента агент в состоянии и с какого простаивает при первом взгляде супервизора
// (console-core/state-since.mjs). Случаи — общие с PowerShell (tests/fixtures/state-since-cases.json,
// их же проверяет tests/Test-AgentStatus.ps1): одна таблица на двух языках.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { lastStateEntry, recordEvent } from "../console-core/agent-history.mjs";
import { readJsonRequired } from "../console-core/fsutil.mjs";
import { firstSightSince, idleStartOf, nextSince } from "../console-core/state-since.mjs";

const table = readJsonRequired(new URL("./fixtures/state-since-cases.json", import.meta.url));

test("общие случаи: начало при первом взгляде", () => {
  const now = Date.parse(table.now);
  assert.ok(table.cases.length >= 10);
  for (const c of table.cases) {
    const got = firstSightSince({ state: c.state, now, lastActivity: c.lastActivity, processStart: c.processStart, history: c.history });
    assert.deepEqual({ at: got.at === null ? null : new Date(got.at).toISOString(), approx: got.approx }, { at: c.at, approx: c.approx }, c.name);
  }
});

test("общие случаи: следующий взгляд при известной прежней записи (смена кода и тот же код)", () => {
  const now = Date.parse(table.now);
  assert.ok(table.transitions.length >= 5);
  for (const c of table.transitions) {
    const known = { ...c.known, at: c.known.at === null ? null : Date.parse(c.known.at) };
    const got = nextSince(known, { state: c.state, now, lastActivity: c.lastActivity, processStart: c.processStart });
    assert.deepEqual({ state: got.state, at: got.at === null ? null : new Date(got.at).toISOString(), approx: got.approx }, { state: c.state, at: c.at, approx: c.approx }, c.name);
  }
});

test("начало простоя: числа, строки и Date; негодное время — неизвестно", () => {
  const now = Date.parse(table.now);
  assert.equal(idleStartOf({ now, lastActivity: now - 60_000, processStart: new Date(now - 3600_000) }), now - 60_000);
  assert.equal(idleStartOf({ now, lastActivity: "не время", processStart: now - 1 }), null);
  assert.equal(idleStartOf({ now, lastActivity: "", processStart: now - 1 }), null);
});

test("смена состояния: сейчас; «простаивает» — с последнего хода, если не раньше прежнего начала; журнал — только где он скажет", () => {
  const now = Date.parse(table.now);
  const facts = { lastActivity: now - 2 * 3600_000, processStart: now - 86_400_000 };
  let asked = 0;
  const history = () => { asked++; return { state: "sleeping", time: new Date(now - 3600_000).toISOString() }; };
  const first = nextSince(null, { state: "starting", now, ...facts, history });
  assert.deepEqual([first.at, asked], [null, 0], "переходное: начало неизвестно, журнал не читан");
  assert.equal(nextSince(first, { state: "starting", now: now + 5000, history }), first, "тот же код — та же запись");
  assert.deepEqual(nextSince(first, { state: "idle", now: now + 5000, ...facts, history }), { state: "idle", at: now - 2 * 3600_000, approx: false }, "«запускается» на первом тике не сдвинул простой");
  const working = { state: "working", at: now - 60_000, approx: false };
  assert.deepEqual(nextSince(working, { state: "idle", now, ...facts }), { state: "idle", at: now, approx: false }, "давний ход раньше начала работы — с этого момента");
  assert.deepEqual(nextSince(working, { state: "no-channel", now, ...facts }), { state: "no-channel", at: now, approx: false });
  assert.deepEqual(nextSince(null, { state: "sleeping", now, history }), { state: "sleeping", at: now - 3600_000, approx: true });
  assert.equal(asked, 1);
});

test("история: последняя запись класса — с временем; нет журнала — null", () => {
  const home = mkdtempSync(join(tmpdir(), "state-since-"));
  try {
    const env = { AGENT_CONSOLE_HOME: home };
    assert.equal(lastStateEntry("bot", env), null);
    recordEvent("bot", "state", { state: "running" }, { env, now: new Date("2026-12-29T05:00:00Z") });
    recordEvent("bot", "action", { action: "stop" }, { env, now: new Date("2026-12-29T05:30:00Z") });
    recordEvent("bot", "state", { state: "sleeping", from: "running" }, { env, now: new Date("2026-12-29T06:00:00Z") });
    recordEvent("bot", "timer", { change: "added" }, { env, now: new Date("2026-12-29T06:10:00Z") });
    assert.deepEqual(lastStateEntry("bot", env), { state: "sleeping", time: "2026-12-29T06:00:00.000Z" });
  } finally { removeTestDir(home); }
});
