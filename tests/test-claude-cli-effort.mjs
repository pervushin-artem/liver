// Шкала ступеней рассуждения Claude в console-core/engines.json (efforts) — та же, что принимает
// настоящий Claude Code (`claude --effort <ступень>`): по его `claude --help`. Ступень не из
// шкалы CLI не дала бы агенту подняться — лаунчер тогда запускает без флага
// (effortRejected, console-core/claude-models.mjs), но шкала панели должна совпадать.
//
// Настоящий CLI ставит шаг CI «Claude Code CLI» (.github/workflows/checks.yml) и передаёт путь
// в LIVER_TEST_CLAUDE; без него — родной установщик (~/.local/bin/claude). Нет CLI — тест пропущен.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { removeTestDir } from "./helpers/cleanup.mjs";
import { ENGINE_TABLE } from "../console-core/engines.mjs";
import { claudeProgram } from "../console-core/platform/programs.mjs";

const fromEnv = process.env.LIVER_TEST_CLAUDE;
const local = claudeProgram({ home: homedir() });
const CLI = fromEnv && existsSync(fromEnv) ? fromEnv : (local !== "claude" ? local : null);

/** Ступени из справки: блок опции --effort до следующей опции; «(choices: "a", "b")» или «(a, b)». */
export function effortChoices(help) {
  const lines = String(help).replace(/\r/g, "").split("\n");
  const at = lines.findIndex((l) => /^\s*--effort\b/.test(l));
  if (at < 0) return null;
  let block = lines[at];
  for (const l of lines.slice(at + 1)) { if (/^\s*-/.test(l) || !l.trim()) break; block += ` ${l.trim()}`; }
  const choices = /choices:\s*([^)]*)\)/i.exec(block)?.[1] ?? /\(([^)]*)\)/.exec(block)?.[1] ?? "";
  const ids = choices.split(/[\s,"'|/]+/).filter((w) => /^[a-z]+$/.test(w) && w !== "or" && w !== "and");
  return ids.length ? ids : null;
}

test("разбор справки: варианты commander и перечень в скобках", () => {
  assert.deepEqual(effortChoices('  --model <model>  Model\n  --effort <level>  Effort level (choices: "low", "medium", "high")\n  --x'), ["low", "medium", "high"]);
  assert.deepEqual(effortChoices("  --effort <level>    Effort level for the session\n                       (low, medium, high, max)\n  -h, --help"), ["low", "medium", "high", "max"]);
  assert.equal(effortChoices("  --model <m>  Model"), null);
});

test("шкала Claude в engines.json — та же, что у настоящего claude --help", { skip: CLI ? false : "Claude Code не установлен" }, () => {
  const home = mkdtempSync(join(tmpdir(), "claude-help-"));
  try {
    const help = execFileSync(CLI, ["--help"], {
      encoding: "utf8", timeout: 60_000, windowsHide: true,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), DISABLE_AUTOUPDATER: "1" },
    });
    const choices = effortChoices(help);
    assert.ok(choices, `в справке claude нет опции --effort со списком ступеней:\n${help}`);
    assert.deepEqual([...ENGINE_TABLE.claude.efforts], choices, "шкала панели = шкала CLI");
  } finally { removeTestDir(home); }
});
