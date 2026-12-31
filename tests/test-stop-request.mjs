// Просьба агенту остановиться самому (console-core/stop-request.mjs): в какой каталог она ложится у
// каждого вида агента, что в ней написано, кто понимает interrupt, ответ «сон отложен» и отзыв.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stopModeFromRequest } from "../codex-bridge/bridge-shutdown.mjs";
import { STOP_DEFERRED_FILE, STOP_REQUEST_FILE, requestStop, takeStopDeferred, withdrawStop } from "../console-core/stop-request.mjs";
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
