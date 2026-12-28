// Расход подписки: скрипт строки состояния исполняется настоящим node с
// образцами stdin, а не вызовом функций в обход — проверяется ровно то, что
// запустит Claude Code.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { formatUsage, readUsage, usagePath } from "../console-core/usage.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "console-core", "usage-statusline.mjs");

function run(home, input, agent = "alpha-seo") {
  const result = spawnSync(process.execPath, [script, "--agent", agent, "--home", home], { windowsHide: true,
    input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const sample = {
  model: { display_name: "Opus 5.5" },
  rate_limits: {
    five_hour: { used_percentage: 34.4, resets_at: 4102444800 },
    seven_day: { used_percentage: 12, resets_at: 4102444800 },
  },
};

test("с rate_limits: строка «5ч · нед» и снимок в usage.json", () => {
  const home = mkdtempSync(join(tmpdir(), "ac-usage-"));
  try {
    assert.equal(run(home, sample), "alpha-seo · Opus 5.5 · 5ч 34% · нед 12%");
    const saved = JSON.parse(readFileSync(join(home, "usage.json"), "utf8"));
    assert.deepEqual(Object.keys(saved).sort(), ["agent_id", "captured_at", "five_hour", "seven_day"]);
    assert.equal(saved.agent_id, "alpha-seo");
    assert.equal(saved.five_hour.used_percentage, 34.4);
    const usage = readUsage({ AGENT_CONSOLE_HOME: home });
    assert.equal(usage.stale, false);
    assert.equal(usage.five_hour.expired, false);
    assert.equal(formatUsage(usage), "5ч 34% · нед 12%");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("без rate_limits (API ключ, до первого ответа): строка есть, файла нет", () => {
  const home = mkdtempSync(join(tmpdir(), "ac-usage-"));
  try {
    assert.equal(run(home, { model: { display_name: "Sonnet 5.5" } }), "alpha-seo · Sonnet 5.5");
    assert.equal(existsSync(join(home, "usage.json")), false);
    assert.equal(run(home, "не json"), "alpha-seo", "мусор на входе не роняет строку");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("только одно окно: второе отсутствует, а не нулевое", () => {
  const home = mkdtempSync(join(tmpdir(), "ac-usage-"));
  try {
    assert.equal(run(home, { rate_limits: { seven_day: { used_percentage: 80, resets_at: 4102444800 } } }), "alpha-seo · нед 80%");
    assert.equal(readUsage({ AGENT_CONSOLE_HOME: home }).five_hour, null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("более свежий снимок не затирается старым; истёкшее окно и давность видны", () => {
  const home = mkdtempSync(join(tmpdir(), "ac-usage-"));
  try {
    const env = { AGENT_CONSOLE_HOME: home };
    const future = new Date(Date.now() + 3600_000).toISOString();
    writeFileSync(usagePath(env), JSON.stringify({ five_hour: { used_percentage: 99, resets_at: 1 }, seven_day: null, captured_at: future, agent_id: "b" }));
    run(home, sample);
    assert.equal(JSON.parse(readFileSync(usagePath(env), "utf8")).agent_id, "b", "старый снимок не победил свежий");

    const later = new Date(Date.parse(future) + 20 * 60000);
    const usage = readUsage(env, later);
    assert.equal(usage.five_hour.expired, true, "срок сброса прошёл — процент относится к прошлому окну");
    assert.equal(usage.stale, true);
    assert.equal(usage.age_minutes, 20);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
