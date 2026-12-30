// Золотые наборы долговечного расписания Claude: одна правда для обеих служб. Решения о копии
// расписания принимает ядро (console-core/durable-schedule.mjs): служба Linux и macOS зовёт его
// прямо, супервизор Windows — командой sweep (Invoke-ScheduleSweep). Набор —
// tests/fixtures/schedule-golden/<случай>/:
//   case.json        — «сейчас», часовой пояс, когда поднят живой процесс claude (null — не запущен);
//   transcript.jsonl — транскрипт общей сессии (переводы строк — LF, как пишет Claude Code);
//   files/           — файлы агента до обхода (panel-schedule.json, schedule-origin.json);
//   expected.json    — panel-schedule.json после обхода и задания к доставке (firable).
// Здесь набор идёт настоящей командой node; тот же expected.json сверяет
// tests/Test-AgentSchedule.ps1 через Invoke-ScheduleSweep супервизора Windows.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readJsonRequired } from "../console-core/fsutil.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = join(REPO, "tests", "fixtures", "schedule-golden");
const CLI = join(REPO, "console-core", "durable-schedule.mjs");
const cases = readdirSync(FIXTURES).filter((name) => statSync(join(FIXTURES, name)).isDirectory()).sort();

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "schedule-golden-"));
  try { return run(dir); } finally { removeTestDir(dir); }
}

/** Команда ядра так, как её зовёт супервизор Windows: вход и ответ — файлами. */
function command(dir, name, input) {
  const inFile = join(dir, `${name}-in.json`);
  const outFile = join(dir, `${name}-out.json`);
  writeFileSync(inFile, JSON.stringify(input));
  const run = spawnSync(process.execPath, [CLI, name, "--input", inFile, "--json-out", outFile], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  return { status: run.status, answer: existsSync(outFile) ? readJsonRequired(outFile) : null, stderr: run.stderr };
}

/** Агент набора во временной папке: файлы агента и транскрипт с LF, какими бы их ни сделала выгрузка. */
function prepare(root, name) {
  const source = join(FIXTURES, name);
  const dir = join(root, "agent");
  mkdirSync(dir, { recursive: true });
  const files = join(source, "files");
  if (existsSync(files)) for (const file of readdirSync(files)) copyFileSync(join(files, file), join(dir, file));
  const transcript = join(root, "transcript.jsonl");
  writeFileSync(transcript, readFileSync(join(source, "transcript.jsonl"), "utf8").replaceAll("\r\n", "\n"));
  return { dir, transcript, spec: readJsonRequired(join(source, "case.json")), expected: readJsonRequired(join(source, "expected.json")) };
}

test("наборы есть, и у каждого — вход и ожидание", () => {
  assert.ok(cases.length >= 2, "золотых наборов расписания нет");
  for (const name of cases) for (const file of ["case.json", "transcript.jsonl", "expected.json"]) assert.ok(existsSync(join(FIXTURES, name, file)), `${name}: нет ${file}`);
});

for (const name of cases) {
  test(`золотой набор расписания «${name}»: команда sweep — копия на диске и задания к доставке поле в поле`, () => withDir((root) => {
    const { dir, transcript, spec, expected } = prepare(root, name);
    const input = { now: spec.now, timeZone: spec.timeZone, agents: [{ dir, transcript, processStart: spec.processStart }] };
    const { status, answer, stderr } = command(root, "sweep", input);
    assert.equal(status, 0, stderr);
    assert.equal(answer.ok, true);
    assert.deepEqual(answer.agents, [{ dir, known: true, saved: true, firable: expected.firable, errors: expected.errors }]);
    assert.deepEqual(readJsonRequired(join(dir, "panel-schedule.json")), expected.store);

    // Повтор обхода с той же границы: транскрипт не рос — копия та же, выдача та же.
    const again = command(root, "sweep", input).answer;
    assert.deepEqual(again.agents[0].firable, expected.firable);
    assert.deepEqual(readJsonRequired(join(dir, "panel-schedule.json")), expected.store);
  }));
}

test("команда mark: отметка о выполнении по ключу из ответа sweep; выполненное разовое уходит из копии", () => withDir((root) => {
  const { dir, transcript, spec, expected } = prepare(root, "fresh-transcript");
  command(root, "sweep", { now: spec.now, timeZone: spec.timeZone, agents: [{ dir, transcript, processStart: null }] });
  const wakeup = expected.firable.find((job) => job.dueAt);
  const { status, answer } = command(root, "mark", { dir, key: wakeup.key, at: "2026-09-03T12:00:05.000Z" });
  assert.deepEqual([status, answer], [0, { ok: true, saved: true }]);
  const store = readJsonRequired(join(dir, "panel-schedule.json"));
  assert.equal(store.jobs.find((job) => job.Id === wakeup.id).LastRunAt, "2026-09-03T12:00:05.0000000Z");
  assert.equal(store.scanOffset, expected.store.scanOffset, "граница разбора цела");
  const next = command(root, "sweep", { now: spec.now, timeZone: spec.timeZone, agents: [{ dir, transcript, processStart: null }] }).answer;
  assert.deepEqual(next.agents[0].firable.map((job) => job.id), expected.firable.filter((job) => !job.dueAt).map((job) => job.id), "отложенное пробуждение после доставки не выдаётся снова");
}));

test("команда: испорченный вход и неизвестная команда — { ok: false } и код выхода 1, а не молчание", () => withDir((root) => {
  writeFileSync(join(root, "bad-in.json"), "не json");
  const bad = spawnSync(process.execPath, [CLI, "sweep", "--input", join(root, "bad-in.json"), "--json-out", join(root, "bad-out.json")], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  assert.equal(bad.status, 1);
  assert.equal(readJsonRequired(join(root, "bad-out.json")).ok, false);
  const unknown = command(root, "нет-такой", {});
  assert.deepEqual([unknown.status, unknown.answer.ok], [1, false]);
  assert.match(unknown.answer.error, /usage/);
}));
