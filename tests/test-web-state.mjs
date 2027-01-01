// Снимок панели (GET /api/state, web-panel/server-state.mjs): цена на агента и замер
// tools/measure-state.mjs.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseArgs } from "../tools/measure-state.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

test("замер снимка панели (tools/measure-state.mjs): параметры; короткий прогон идёт и сам сверяет ответ", () => {
  assert.deepEqual(parseArgs(["--agents", "2,5", "--label", "x"]), { root: parseArgs([]).root, agents: [2, 5], label: "x" });
  assert.deepEqual(parseArgs([]).agents, [20, 60]);
  for (const bad of [["--agents", "0"], ["--agents", "two"], ["--agents"], ["--other", "1"]]) assert.throws(() => parseArgs(bad));
  const out = execFileSync(process.execPath, [join(REPO, "tools", "measure-state.mjs"), "--agents", "2,4", "--label", "test"], { encoding: "utf8", windowsHide: true, timeout: 150_000 });
  for (const count of [2, 4]) assert.match(out, new RegExp(`^panel state test: ${count} agents: response [\\d.]+ ms \\(worst [\\d.]+ ms\\), \\d+ file reads, \\d+ stat/readdir$`, "m"));
  assert.match(out, /^panel code check test: thread blocked [\d.]+ ms at most, \d+ file reads, \d+ stat\/readdir$/m);
});
