// Просьба агенту остановиться самому (console-core/stop-request.mjs): в какой каталог она ложится у
// каждого вида агента, что в ней написано, кто понимает interrupt, кому она дана (этому запуску или
// прежнему), ответ «сон отложен» и отзыв.
import test from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { STOP_DEFERRED_FILE, STOP_REQUEST_FILE, requestStop, stopModeFromRequest, stopRequestReader, takeStopDeferred, withdrawStop } from "../console-core/stop-request.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const AT = Date.parse("2026-12-30T10:20:30Z");

function withAgent(run) {
  const stateDir = mkdtempSync(join(tmpdir(), "liver-stop-"));
  for (const dir of ["state", "router", "shared"]) mkdirSync(join(stateDir, dir));
  const found = () => ["state", "router", "shared"].flatMap((dir) => readdirSync(join(stateDir, dir)).map((name) => `${dir}/${name}`));
  try { run(stateDir, found); } finally { removeTestDir(stateDir); }
}

test("просьба лежит там, где её читает этот агент, и называет режим и время", () => {
  for (const [agent, dir] of [
    [{ kind: "codex" }, "state"], [{ kind: "local", perChat: true }, "state"], [{ kind: "deepseek" }, "state"],
    [{ kind: "claude" }, "router"], [{ kind: "claude", shared: true }, "shared"],
  ]) withAgent((stateDir, found) => {
    requestStop({ stateDir, ...agent }, "drain", AT);
    assert.deepEqual(found(), [`${dir}/${STOP_REQUEST_FILE}`], JSON.stringify(agent));
    const text = readFileSync(join(stateDir, dir, STOP_REQUEST_FILE), "utf8");
    assert.equal(text, "drain 2026-12-30T10:20:30.000Z");
    assert.equal(stopModeFromRequest(text), "drain");
    withdrawStop({ stateDir, ...agent });
    withdrawStop({ stateDir, ...agent });
    assert.deepEqual(found(), []);
  });
});

test("interrupt понимает только мост Codex; секретаря просить некого", () => withAgent((stateDir, found) => {
  requestStop({ stateDir, kind: "codex" }, "interrupt", AT);
  assert.equal(stopModeFromRequest(readFileSync(join(stateDir, "state", STOP_REQUEST_FILE), "utf8")), "interrupt");
  withdrawStop({ stateDir, kind: "codex" });
  assert.throws(() => requestStop({ stateDir, kind: "claude" }, "interrupt", AT), /interrupt/);
  assert.throws(() => requestStop({ stateDir, kind: "codex" }, "now", AT), /now/);
  assert.throws(() => requestStop({ stateDir, kind: "secretary" }, "drain", AT), /secretary/);
  assert.deepEqual(found(), []);
}));

test("при первом взгляде: данная этому запуску — ему, прежняя и «из будущего» убираются", () => withAgent((stateDir, found) => {
  const agent = { stateDir, kind: "codex" };
  const file = join(stateDir, "state", STOP_REQUEST_FILE);
  const clock = { since: AT, now: () => AT + 5000 };
  const first = (options = clock) => stopRequestReader(file, options)();
  assert.equal(first(), null, "просьбы нет");
  for (const [mode, shift, taken] of [["drain", 0, "drain"], ["interrupt", 5000, "interrupt"], ["interrupt", -60_000, null], ["interrupt", 3_600_000, null]]) {
    requestStop(agent, mode, AT + shift);
    assert.equal(first(), taken, `${mode} ${shift}`);
    assert.deepEqual(found(), [], "убрана в любом случае");
  }
  // Так время пишет супервизор Windows: [DateTimeOffset]::Now.ToString('O').
  for (const [time, taken] of [["2026-12-30T13:20:31.1234567+03:00", "interrupt"], ["2026-12-30T10:20:31.1234567+03:00", null]]) {
    writeFileSync(file, `interrupt ${time}`);
    assert.equal(first(), taken, time);
  }
  // Без времени — по времени файла; срок по умолчанию — запуск этого процесса.
  writeFileSync(file, "interrupt");
  assert.equal(first({}), "interrupt");
  writeFileSync(file, "");
  assert.equal(first({ since: Date.now() + 60_000, now: () => Date.now() + 120_000 }), null);
  requestStop(agent, "drain");
  assert.equal(first({}), "drain");
  requestStop(agent, "drain", AT);
  assert.equal(first({}), null);
  assert.deepEqual(found(), []);
}));

test("после первого взгляда просьба — этому процессу, что бы ни показывали часы (перевод назад, сон машины)", () => withAgent((stateDir, found) => {
  const agent = { stateDir, kind: "codex" };
  let now = AT + 5000;
  const take = stopRequestReader(join(stateDir, "state", STOP_REQUEST_FILE), { since: AT, now: () => now });
  for (const [why, clock, asked] of [["часы назад", AT - 3_600_000, AT - 3_600_000], ["сон машины", AT + 8 * 3_600_000, AT + 8 * 3_600_000], ["просьба до сна, взгляд после", AT + 16 * 3_600_000, AT + 9 * 3_600_000], ["часы назад между просьбой и взглядом", AT, AT + 3_600_000]]) {
    now = clock;
    requestStop(agent, "drain", asked);
    assert.equal(take(), "drain", why);
    assert.equal(take(), null, `${why}: один раз`);
  }
  assert.deepEqual(found(), []);
}));

test("сон машины после запуска: срок по умолчанию считается один раз, а не при каждом взгляде", () => withAgent((stateDir) => {
  const { uptime } = process;
  requestStop({ stateDir, kind: "codex" }, "drain");
  // process.uptime() на Linux сон не считает: «сейчас минус uptime» после него — позже просьбы.
  process.uptime = () => -60;
  try { assert.equal(stopRequestReader(join(stateDir, "state", STOP_REQUEST_FILE))(), "drain"); } finally { process.uptime = uptime; }
}));

test("файл занят: остаётся лежать, и судит о нём повтор — тем же правилом", () => withAgent((stateDir, found) => {
  const file = join(stateDir, "state", STOP_REQUEST_FILE);
  const { renameSync } = fs;
  for (const [asked, taken] of [[AT + 1000, "interrupt"], [AT - 60_000, null]]) {
    requestStop({ stateDir, kind: "codex" }, "interrupt", asked);
    fs.renameSync = () => { throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }); };
    syncBuiltinESMExports();
    let take;
    try {
      take = stopRequestReader(file, { since: AT, now: () => AT + 5000 });
      assert.equal(take(), null);
      assert.deepEqual(found(), [`state/${STOP_REQUEST_FILE}`]);
    } finally { fs.renameSync = renameSync; syncBuiltinESMExports(); }
    assert.equal(take(), taken);
    assert.deepEqual(found(), []);
  }
}));

test("«сон отложен» — ответ общего режима: берётся один раз, а новая просьба прежний ответ снимает", () => withAgent((stateDir) => {
  const agent = { stateDir, kind: "claude", shared: true };
  const file = join(stateDir, "shared", STOP_DEFERRED_FILE);
  assert.equal(takeStopDeferred(agent), false);
  writeFileSync(file, "x");
  assert.equal(takeStopDeferred({ ...agent, shared: false }), false);
  assert.equal(takeStopDeferred(agent), true);
  assert.equal(takeStopDeferred(agent), false);
  writeFileSync(file, "x");
  requestStop(agent, "drain", AT);
  assert.equal(existsSync(file), false);
}));
