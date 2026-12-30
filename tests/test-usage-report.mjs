// Расход подписки для агента: команда, которую агент исполняет на вопрос
// «сколько израсходовано лимитов» (как ему об этом сказано — console-core/agent-guide.md).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { localStamp, usageReport } from "../console-core/usage-report.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function withHome(snapshot, fn) {
  const home = mkdtempSync(join(tmpdir(), "ac-usage-"));
  try {
    if (snapshot) writeFileSync(join(home, "usage.json"), JSON.stringify(snapshot));
    return fn(home);
  } finally { removeTestDir(home); }
}

const NOW = new Date("2026-10-31T10:00:00Z");
const epoch = (iso) => Date.parse(iso) / 1000;

test("свежий снимок: проценты, сброс в местном времени и через сколько", () => {
  withHome({
    five_hour: { used_percentage: 34.4, resets_at: epoch("2026-10-31T11:20:00Z") },
    seven_day: { used_percentage: 12, resets_at: epoch("2026-11-04T07:00:00Z") },
    captured_at: "2026-10-31T09:57:00Z",
  }, (home) => {
    const text = usageReport({ AGENT_CONSOLE_HOME: home }, NOW);
    assert.match(text, /5 часов: использовано 34%/);
    assert.ok(text.includes(`сброс ${localStamp(new Date("2026-10-31T11:20:00Z"))}`), "время сброса — местное, а не UTC-число");
    assert.match(text, /через 1 ч 20 мин/);
    assert.match(text, /Неделя: использовано 12%/);
    assert.match(text, /через 3 дн 21 ч/);
    assert.match(text, /3 мин назад/);
    assert.doesNotMatch(text, /устар|старше/);
  });
});

test("старый снимок и прошедшее окно названы прямо", () => {
  withHome({
    five_hour: { used_percentage: 90, resets_at: epoch("2026-10-31T08:00:00Z") },
    seven_day: { used_percentage: 40, resets_at: epoch("2026-11-02T08:00:00Z") },
    captured_at: "2026-10-31T07:00:00Z",
  }, (home) => {
    const text = usageReport({ AGENT_CONSOLE_HOME: home }, NOW);
    assert.match(text, /окно уже сброшено/);
    assert.match(text, /прежние 90% относятся к прошлому окну/);
    assert.match(text, /Снимок старше 15 мин/);
  });
});

test("снимка нет — не «не вижу», а объяснение", () => {
  withHome(null, (home) => {
    assert.match(usageReport({ AGENT_CONSOLE_HOME: home }, NOW), /Снимка расхода подписки ещё нет/);
  });
});

test("команда исполняется настоящим node и печатает отчёт", () => {
  withHome({ five_hour: { used_percentage: 5, resets_at: Date.now() / 1000 + 3600 }, captured_at: new Date().toISOString() }, (home) => {
    const run = spawnSync(process.execPath, [join(ROOT, "console-core", "usage-report.mjs"), "--home", home], { windowsHide: true, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /5 часов: использовано 5%/);
    const json = spawnSync(process.execPath, [join(ROOT, "console-core", "usage-report.mjs"), "--home", home, "--json"], { windowsHide: true, encoding: "utf8" });
    assert.equal(JSON.parse(json.stdout).five_hour.used_percentage, 5);
  });
});

