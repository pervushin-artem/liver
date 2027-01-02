// Долговечное расписание Claude-агентов в node (console-core/durable-schedule.mjs) — служба
// Linux и macOS и решения супервизора Windows. Формы записей транскрипта — дословные, сняты с
// живого транскрипта; файл расписания — записанный самим PowerShell
// (tests/fixtures/durable-schedule-powershell.json). Обход и отметку для супервизора Windows
// (команды sweep и mark) сверяют ещё и золотые наборы tests/test-schedule-golden.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONSOLE_READY_MS, GIVE_UP_MS, PENDING_CAP_BYTES, RELAUNCH_MS, SWEEP_MS, createDurableSchedule, dueVerdicts, handledInSession, isoRoundTrip, jobKey, markJobRun,
  jobPrompt, mergeDurableSchedule, readStore, readTranscriptCronJobs, refreshAgentSchedule, runScheduleCommand, selectFirableJobs, sharedTranscriptPath,
  storePath, sweepSchedules, writeStore,
} from "../console-core/durable-schedule.mjs";
import { translator } from "../console-core/i18n.mjs";
import { SUPERVISOR_POLICY } from "../console-core/supervisor-policy.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(REPO, "tests", "fixtures", "durable-schedule-powershell.json");

// Дословные формы с живого транскрипта.
const useCreate = '{"type":"assistant","timestamp":"2026-09-03T00:20:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_AAA","name":"CronCreate","input":{"cron":"17 4 29 2 *","prompt":"Пробник","recurring":false}}]}}';
const resCreate = '{"type":"user","timestamp":"2026-09-03T00:20:01.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_AAA","content":"Scheduled one-shot task 2c6ed0f3 (17 4 29 2 *). Session-only (not written to disk, dies when Claude exits). It will fire once then auto-delete."}]}}';
const useDelete = '{"type":"assistant","timestamp":"2026-09-03T00:21:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_BBB","name":"CronDelete","input":{"id":"2c6ed0f3"}}]}}';
const useHourly = '{"type":"assistant","timestamp":"2026-09-03T00:10:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_CCC","name":"CronCreate","input":{"cron":"7 * * * *","prompt":"Часовая проверка","recurring":true}}]}}';
const resHourly = '{"type":"user","timestamp":"2026-09-03T00:10:01.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_CCC","content":"Scheduled recurring task 9f01ab22 (7 * * * *)."}]}}';
const mention = '{"type":"assistant","timestamp":"2026-09-03T00:05:00.000Z","message":{"content":[{"type":"text","text":"Могу поставить CronCreate раз в час."}]}}';
const wakeup = '{"type":"assistant","timestamp":"2026-09-03T04:00:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_W1","name":"ScheduleWakeup","input":{"delaySeconds":1800,"noop":true,"prompt":"/loop 30m проверь почту","reason":"обычный тик"}}]}}';
const wakeupLater = '{"type":"assistant","timestamp":"2026-09-03T04:30:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_W2","name":"ScheduleWakeup","input":{"delaySeconds":1800,"noop":false,"prompt":"/loop 30m проверь почту — есть новое письмо","reason":"следующий тик"}}]}}';
const wakeupStop = '{"type":"assistant","timestamp":"2026-09-03T05:00:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_W3","name":"ScheduleWakeup","input":{"stop":true}}]}}';

const NOW = Date.parse("2026-09-03T12:00:00Z");
/** Докуда транскрипт разобран — поле файла расписания; PowerShell пишет его с меткой BOM. */
const readScanOffset = (dir) => (existsSync(storePath(dir)) ? JSON.parse(readFileSync(storePath(dir), "utf8").replace(/^\uFEFF/, "")).scanOffset : 0);

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "durable-schedule-"));
  return Promise.resolve(run(dir)).finally(() => removeTestDir(dir));
}
const transcript = (dir, lines, name = "t.jsonl") => {
  const file = join(dir, name);
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
};
const job = (extra = {}) => ({ Id: "j1", Cron: "7 * * * *", DueAt: "", Prompt: "п", Recurring: true, CreatedAt: "2026-09-03T00:10:00.000Z", ResultText: "r", LastRunAt: "", Origin: "", ...extra });

test("разбор: только tool_use, упоминание словами — не задание; без транскрипта — незнание", () => withDir((dir) => {
  const found = readTranscriptCronJobs(transcript(dir, [mention, useHourly, resHourly]));
  assert.equal(found.known, true);
  assert.equal(found.jobs.length, 1);
  assert.deepEqual([found.jobs[0].Cron, found.jobs[0].Prompt, found.jobs[0].Recurring], ["7 * * * *", "Часовая проверка", true]);
  assert.equal(readTranscriptCronJobs(transcript(dir, [mention], "m.jsonl")).jobs.length, 0);
  assert.equal(readTranscriptCronJobs(join(dir, "нет-такого.jsonl")).known, false);
}));

test("разбор: снятие по идентификатору из текста ответа, соседнее уцелело", () => withDir((dir) => {
  assert.equal(readTranscriptCronJobs(transcript(dir, [useCreate, resCreate, useDelete])).jobs.length, 0);
  const rest = readTranscriptCronJobs(transcript(dir, [useCreate, resCreate, useHourly, resHourly, useDelete], "b.jsonl")).jobs;
  assert.deepEqual(rest.map((j) => j.Cron), ["7 * * * *"]);
}));

test("разбор: вызов без ответа — граница откатывается к нему; повисший дольше мегабайта принимается", () => withDir((dir) => {
  const partial = readTranscriptCronJobs(transcript(dir, [useHourly]));
  assert.equal(partial.jobs.length, 0);
  assert.equal(partial.offset, 0);
  const filler = Array.from({ length: 900 }, () => `{"type":"assistant","message":{"content":[{"type":"text","text":"${"x".repeat(1200)}"}]}}`);
  const capped = readTranscriptCronJobs(transcript(dir, [useHourly, ...filler], "c.jsonl"));
  assert.ok(capped.offset > PENDING_CAP_BYTES);
  assert.equal(capped.jobs.length, 1);
}));

test("разбор приращением: граница в байтах, пустое приращение, позднее снятие, укоротившийся файл, недописанная строка", () => withDir((dir) => {
  const file = transcript(dir, [useHourly, resHourly]);
  const first = readTranscriptCronJobs(file);
  assert.equal(first.offset, Buffer.byteLength(`${useHourly}\n${resHourly}\n`), "байты, а не знаки: кириллица");
  const again = readTranscriptCronJobs(file, first.offset);
  assert.deepEqual([again.jobs.length, again.offset], [0, first.offset]);
  assert.equal(mergeDurableSchedule(first.jobs, again.jobs, NOW, { deletes: again.deletes }).length, 1, "сохранённое переживает пустое приращение");

  const later = transcript(dir, [useCreate, resCreate], "d.jsonl");
  const created = readTranscriptCronJobs(later);
  const stored = mergeDurableSchedule([], created.jobs, NOW);
  appendFileSync(later, `${useDelete}\n`);
  const delta = readTranscriptCronJobs(later, created.offset);
  assert.deepEqual(delta.deletes, ["2c6ed0f3"]);
  assert.equal(mergeDurableSchedule(stored, delta.jobs, NOW, { deletes: delta.deletes }).length, 0, "снятие из приращения убирает сохранённое");

  assert.equal(readTranscriptCronJobs(file, 999_999).jobs.length, 1, "слишком большая граница — файл другой, сначала");

  // Claude ещё пишет строку: её дочитает следующий обход, а не потеряет.
  const growing = join(dir, "g.jsonl");
  writeFileSync(growing, `${useHourly}\n${resHourly.slice(0, 40)}`);
  const half = readTranscriptCronJobs(growing);
  assert.equal(half.jobs.length, 0);
  assert.equal(half.offset, 0, "вызов ждёт ответа — граница до него");
  appendFileSync(growing, `${resHourly.slice(40)}\n`);
  assert.equal(readTranscriptCronJobs(growing, half.offset).jobs.length, 1);
}));

test("отложенное пробуждение: срок = постановка + задержка, одна цепочка на агента, «стоп» снимает и сохранённое", () => withDir((dir) => {
  const found = readTranscriptCronJobs(transcript(dir, [wakeup]));
  assert.deepEqual([found.jobs[0].DueAt, found.jobs[0].Cron, found.jobs[0].Prompt], ["2026-09-03T04:30:00.0000000Z", "", "/loop 30m проверь почту"]);
  const chain = mergeDurableSchedule([], readTranscriptCronJobs(transcript(dir, [wakeup, wakeupLater], "b.jsonl")).jobs, NOW);
  assert.deepEqual(chain.map((j) => j.DueAt), ["2026-09-03T05:00:00.0000000Z"]);
  assert.equal(readTranscriptCronJobs(transcript(dir, [wakeup, wakeupLater, wakeupStop], "c.jsonl")).jobs.length, 0);
  const delta = readTranscriptCronJobs(transcript(dir, [wakeupStop], "d.jsonl"));
  assert.equal(mergeDurableSchedule([job({ Id: "toolu_W1", Cron: "", DueAt: "2026-09-03T04:30:00.0000000Z", Recurring: false })], delta.jobs, NOW, { deletes: delta.deletes }).length, 0);
  const noDelay = '{"type":"assistant","timestamp":"2026-09-03T04:00:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_W9","name":"ScheduleWakeup","input":{"noop":true}}]}}';
  assert.equal(readTranscriptCronJobs(transcript(dir, [noDelay], "e.jsonl")).jobs.length, 0);
}));

test("слияние: отметка о запуске живёт, 7 дней срок, разовое после запуска уходит, копии схлопываются", () => {
  const stored = [job({ Id: "toolu_CCC", LastRunAt: "2026-09-03T11:07:00.000Z" })];
  assert.equal(mergeDurableSchedule(stored, [job({ Id: "toolu_CCC" })], NOW)[0].LastRunAt, "2026-09-03T11:07:00.000Z");
  assert.equal(mergeDurableSchedule([], [job()], NOW)[0].LastRunAt, "");
  assert.equal(mergeDurableSchedule([], [job({ CreatedAt: "2026-08-20T00:00:00.000Z" })], NOW).length, 0);
  assert.equal(mergeDurableSchedule([], [job({ CreatedAt: "2026-08-30T00:00:00.000Z" })], NOW).length, 1);
  const once = job({ Id: "z", Cron: "30 14 3 9 *", Recurring: false, CreatedAt: "2026-09-03T00:00:00.000Z" });
  assert.equal(mergeDurableSchedule([], [once], NOW).length, 1);
  assert.equal(mergeDurableSchedule([{ ...once, LastRunAt: "2026-09-03T11:30:00.000Z" }], [once], NOW).length, 0);

  const triple = ["2026-08-31T03:20:14.204Z", "2026-09-02T17:13:30.787Z", "2026-09-03T00:29:19.095Z"].map((CreatedAt, i) => job({ Id: "abc"[i], Prompt: "Проверь очередь", CreatedAt }));
  const collapsed = mergeDurableSchedule([], triple, NOW);
  assert.deepEqual(collapsed.map((j) => j.Id), ["c"], "осталось самое свежее");
  assert.equal(mergeDurableSchedule([], [job({ Id: "a", Prompt: "Первое" }), job({ Id: "b", Prompt: "Второе" })], NOW).length, 2);
  const kept = mergeDurableSchedule([{ ...triple[0], LastRunAt: "2026-09-03T11:07:00.000Z" }], triple, NOW);
  assert.equal(kept[0].LastRunAt, "2026-09-03T11:07:00.000Z", "время запуска пережило схлопывание");
  assert.equal(jobKey({ Id: "a", Cron: "7 * * * *", Prompt: "п" }), jobKey({ Id: "b", Cron: "7 * * * *", Prompt: "п" }));
  assert.notEqual(jobKey({ Cron: "7 * * * *", Prompt: "первое" }), jobKey({ Cron: "7 * * * *", Prompt: "второе" }));
});

test("срок: вердикт cron тем же разбором, без вердикта и с ошибкой — не выполняем, живое в сессии не дублируем", () => {
  const [ok, bad, none] = dueVerdicts([
    { id: "a", cron: "7 * * * *", after: "2026-09-03T10:00:00.000Z" },
    { id: "b", cron: "кривой", after: "2026-09-03T10:00:00.000Z" },
    { id: "c", cron: "7 * * * *" },
  ], { now: NOW, timeZone: "UTC" });
  assert.deepEqual([ok.due, ok.nextRun], [true, "2026-09-03T10:07:00.000Z"]);
  assert.equal(bad.due, false);
  assert.ok(bad.error);
  assert.ok(none.error);
  assert.equal(dueVerdicts([{ id: "a", cron: "7 * * * *", after: "2026-09-03T11:07:00.000Z" }], { now: NOW, timeZone: "UTC" })[0].due, false);

  const due = new Map([["j1", { due: true }]]);
  assert.equal(selectFirableJobs([job()], due, null, NOW).length, 1);
  assert.equal(selectFirableJobs([job()], new Map([["j1", { due: false }]]), null, NOW).length, 0);
  assert.equal(selectFirableJobs([job()], new Map(), null, NOW).length, 0);
  assert.equal(selectFirableJobs([job()], new Map([["j1", { due: false, error: "кривой" }]]), null, NOW).length, 0);
  assert.equal(selectFirableJobs([job()], due, Date.parse("2026-09-03T00:00:00Z"), NOW).length, 0, "живое в сессии");
  assert.equal(selectFirableJobs([job()], due, Date.parse("2026-09-03T06:00:00Z"), NOW).length, 1);
  assert.equal(handledInSession(job(), null), false);

  const past = job({ Id: "w", Cron: "", DueAt: "2026-09-03T11:00:00.0000000Z", Recurring: false, CreatedAt: "2026-09-03T10:30:00.000Z" });
  const soon = { ...past, DueAt: "2026-09-03T12:30:00.0000000Z" };
  assert.equal(selectFirableJobs([past], new Map(), null, NOW).length, 1, "пробуждению вердикт cron не нужен");
  assert.equal(selectFirableJobs([soon], new Map(), null, NOW).length, 0);
  assert.equal(selectFirableJobs([past], new Map(), Date.parse("2026-09-03T09:00:00Z"), NOW).length, 0);
});

test("файл расписания: пусто без файла, туда и обратно, битый не роняет, граница рядом с заданиями", () => withDir((dir) => {
  assert.deepEqual(readStore(dir), []);
  assert.equal(readScanOffset(dir), 0);
  assert.equal(writeStore(dir, [job()], 4242), true);
  assert.deepEqual(readStore(dir), [job()]);
  assert.equal(readScanOffset(dir), 4242);
  writeFileSync(storePath(dir), "не json");
  assert.deepEqual(readStore(dir), []);

  // Отметка ставится по сути задания (номер вызова сменился, пока агент поднимался), граница уцелела.
  writeStore(dir, [job({ Id: "toolu_НОВЫЙ", Prompt: "Проверь очередь", CreatedAt: "2026-09-03T03:07:36.621Z" })], 10484278);
  markJobRun(dir, jobKey(job({ Id: "toolu_СТАРЫЙ", Prompt: "Проверь очередь" })), Date.parse("2026-09-03T03:07:22Z"));
  assert.equal(readStore(dir)[0].LastRunAt, "2026-09-03T03:07:22.0000000Z");
  assert.equal(readScanOffset(dir), 10484278);
}));

test("совместимость с PowerShell: файл, записанный Windows PowerShell 5.1, читается; тот же транскрипт даёт ту же границу и задания", () => withDir((dir) => {
  copyFileSync(FIXTURE, storePath(dir));
  assert.equal(readFileSync(FIXTURE)[0], 0xef, "в образце — метка порядка байт, как пишет Set-Content -Encoding UTF8");
  const fromPs = readStore(dir);
  assert.equal(readScanOffset(dir), 638);
  assert.deepEqual(fromPs.map((j) => [j.Id, j.Cron, j.DueAt, j.Prompt, j.Recurring, j.LastRunAt]), [
    ["toolu_CCC", "7 * * * *", "", "Часовая проверка", true, "2026-09-03T11:07:00.0000000Z"],
    ["toolu_W1", "", "2026-09-03T04:30:00.0000000Z", "/loop 30m проверь почту", false, ""],
  ]);

  // Тот же транскрипт, из которого образец собран (PowerShell отметил часовое задание в 11:07).
  const wake = '{"type":"assistant","timestamp":"2026-09-03T04:00:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_W1","name":"ScheduleWakeup","input":{"delaySeconds":1800,"prompt":"/loop 30m проверь почту"}}]}}';
  const found = readTranscriptCronJobs(transcript(dir, [useHourly, resHourly, wake]));
  assert.equal(found.offset, 638, "граница в байтах та же, что у PowerShell");
  const merged = mergeDurableSchedule([], found.jobs, NOW, { deletes: found.deletes });
  assert.deepEqual(merged, fromPs.map((j) => ({ ...j, LastRunAt: "" })), "задания поле в поле");

  // Обход node поверх файла PowerShell: отметка о запуске сохраняется, граница не сбрасывается.
  const jobs = refreshAgentSchedule(dir, join(dir, "t.jsonl"), NOW);
  assert.equal(jobs.find((j) => j.Cron).LastRunAt, "2026-09-03T11:07:00.0000000Z");
  assert.equal(readScanOffset(dir), 638);
  assert.equal(isoRoundTrip(Date.parse("2026-09-03T11:07:00Z")), "2026-09-03T11:07:00.0000000Z");
}));

test("пометка происхождения: самой свежей копии, даже пустая; старшая без пометки её не снимает; набирается с заданием", () => {
  const copy = (Id, CreatedAt, Origin) => job({ Id, Cron: "5 * * * *", Prompt: "Копия", CreatedAt, Origin });
  const at = Date.parse("2026-09-03T08:00:00Z");
  assert.equal(mergeDurableSchedule([copy("toolu_O", "2026-09-03T06:00:00Z", "пометка")], [copy("toolu_N", "2026-09-03T07:30:00Z", "")], at)[0].Origin, "");
  assert.equal(mergeDurableSchedule([copy("toolu_O", "2026-09-03T06:00:00Z", "пометка")], [copy("toolu_N", "2026-09-03T05:00:00Z", "")], at)[0].Origin, "пометка");
  const origins = new Map([["toolu_Y", "(пометка)"]]);
  const merged = mergeDurableSchedule([], [job({ Id: "toolu_Y", Cron: "9 * * * *", Prompt: "Новое", CreatedAt: "2026-09-03T07:00:00Z" })], at, { origins });
  assert.equal(merged[0].Origin, "(пометка)");
  assert.equal(jobPrompt(merged[0]), "(пометка) Новое");
  assert.equal(jobPrompt(job({ Prompt: "/loop" })), "/loop");
});

test("обход для супервизора Windows (sweepSchedules): подошедшие с ключом и текстом; живой с неизвестным стартом — копия обновлена, выдачи нет; без транскрипта — незнание", () => withDir((dir) => {
  const path = transcript(dir, [useHourly, resHourly, wakeup]);
  const [fired] = sweepSchedules([{ dir, transcript: path, processStart: null }], { now: NOW, timeZone: "UTC" });
  assert.deepEqual([fired.known, fired.saved, fired.errors], [true, true, []]);
  assert.deepEqual(fired.firable.map((j) => [j.id, j.key, j.text, j.recurring, j.dueAt]), [
    ["toolu_CCC", "7 * * * *||Часовая проверка", "Часовая проверка", true, ""],
    ["toolu_W1", "отложенное-пробуждение", "/loop 30m проверь почту", false, "2026-09-03T04:30:00.0000000Z"],
  ]);
  assert.equal(readStore(dir).length, 2, "копия записана");

  // Заведённое до старта живого процесса выдаётся, после — нет (агент держит его сам).
  const [after] = sweepSchedules([{ dir, transcript: path, processStart: "2026-09-03T00:00:00.000Z" }], { now: NOW, timeZone: "UTC" });
  assert.deepEqual(after.firable, []);
  const [before] = sweepSchedules([{ dir, transcript: path, processStart: "2026-09-03T06:00:00.000Z" }], { now: NOW, timeZone: "UTC" });
  assert.deepEqual(before.firable.map((j) => j.id), ["toolu_CCC", "toolu_W1"]);

  appendFileSync(path, `${useCreate}\n${resCreate}\n`);
  const [unknownStart] = sweepSchedules([{ dir, transcript: path, processStart: null, startUnknown: true }], { now: NOW, timeZone: "UTC" });
  assert.deepEqual([unknownStart.known, unknownStart.firable], [true, []]);
  assert.equal(readStore(dir).length, 3, "копия обновлена и без выдачи");

  const [absent] = sweepSchedules([{ dir: join(dir, "b"), transcript: join(dir, "нет.jsonl"), processStart: null }], { now: NOW });
  assert.deepEqual([absent.known, absent.firable], [false, []]);
  assert.equal(existsSync(join(dir, "b", "panel-schedule.json")), false, "незнание копию не пишет");

  const [bad] = sweepSchedules([{ dir: join(dir, "c"), transcript: transcript(dir, [useHourly.replace("7 * * * *", "кривой"), resHourly.replace("7 * * * *", "кривой")], "bad.jsonl"), processStart: null }], { now: NOW });
  assert.deepEqual([bad.firable, bad.errors.map((e) => e.id)], [[], ["toolu_CCC"]], "кривой cron — ошибка задания, не выдача");
}));

test("обход без изменений копию не переписывает, новое задание и отметка — пишутся", () => withDir((dir) => {
  const file = transcript(dir, [useHourly, resHourly]);
  const sweep = (options = {}) => sweepSchedules([{ dir, transcript: file, processStart: null }], { now: NOW, ...options })[0];
  const old = new Date(Date.now() - 3600_000);
  const quiet = (run) => { utimesSync(storePath(dir), old, old); run(); return Math.abs(statSync(storePath(dir)).mtimeMs - old.getTime()) < 1000; };
  assert.equal(sweep().saved, true);
  assert.ok(quiet(() => { assert.equal(sweep().saved, true, "на диске уже нужное"); }), "не переписан");
  assert.equal(quiet(() => appendFileSync(file, `${useCreate}\n${resCreate}\n`) ?? sweep()), false);
  assert.equal(readStore(dir).length, 2);
  const key = jobKey(readStore(dir)[0]);
  assert.equal(quiet(() => assert.equal(markJobRun(dir, key, NOW), true)), false);
  assert.ok(quiet(() => assert.equal(markJobRun(dir, key, NOW), true)), "та же отметка");
}));

test("испорченная копия откладывается рядом, обход сообщает куда; просмотр её не трогает", () => withDir((dir) => {
  const file = transcript(dir, [useHourly, resHourly]);
  writeFileSync(storePath(dir), "{ это не json");
  const aside = () => readdirSync(dir).filter((name) => name.startsWith("panel-schedule.json.corrupt-"));
  const agents = [{ dir, transcript: file, processStart: null }];
  assert.deepEqual([sweepSchedules(agents, { now: NOW, save: false })[0].corrupt, aside()], [undefined, []]);
  assert.equal(readFileSync(storePath(dir), "utf8"), "{ это не json");
  const [answer] = sweepSchedules(agents, { now: NOW });
  assert.deepEqual([answer.saved, aside().map((name) => join(dir, name))], [true, [answer.corrupt]]);
  assert.equal(readFileSync(answer.corrupt, "utf8"), "{ это не json");
  assert.deepEqual(readStore(dir).map((j) => j.Id), ["toolu_CCC"], "задание — из транскрипта");
  assert.equal("corrupt" in sweepSchedules(agents, { now: NOW })[0], false, "дальше — обычный обход");

  const t = runner(join(dir, "r"), [useHourly, resHourly]);
  writeFileSync(storePath(t.agent.stateDir), "[");
  t.schedule.sweep([t.row]);
  const [left] = readdirSync(t.agent.stateDir).filter((name) => name.includes(".corrupt-"));
  assert.deepEqual(t.logs, [translator("ru")("ps.log.schedule_store_corrupt", { bot: "sh", path: join(t.agent.stateDir, left) })]);
}));

test("копия есть, но не читается (не файл, занята) — обход и отметка её не перезаписывают, сбой виден", () => withDir((dir) => {
  mkdirSync(storePath(dir));
  writeFileSync(join(storePath(dir), "внутри"), "x");
  const saved = [];
  const jobs = refreshAgentSchedule(dir, transcript(dir, [useHourly, resHourly]), NOW, { onSaved: (ok) => saved.push(ok) });
  assert.deepEqual([jobs.map((j) => j.Id), saved], [["toolu_CCC"], [false]], "задания из транскрипта в памяти, запись — сбой");
  assert.equal(markJobRun(dir, jobKey(job()), NOW), false);
  const [answer] = sweepSchedules([{ dir, transcript: join(dir, "t.jsonl"), processStart: null }], { now: NOW });
  assert.deepEqual([answer.known, answer.saved], [true, false]);
  assert.ok(statSync(storePath(dir)).isDirectory() && existsSync(join(storePath(dir), "внутри")), "занятое не тронуто");
}));

// Копия пропала вместе с отметками: что уже выполнено, видно по самому транскрипту.
const said = (text, at) => JSON.stringify({ type: "user", timestamp: at, message: { role: "user", content: text } });
const useSoon = useCreate.replace("17 4 29 2 *", "0 6 3 9 *");
const resSoon = resCreate.replace("17 4 29 2 *", "0 6 3 9 *");

test("копия испорчена между обходами: выполненное разовое не повторяется, невыполненное — к сроку, у повторяющегося — последний запуск", () => withDir((dir) => {
  const sweep = (name, lines) => {
    const state = join(dir, name);
    mkdirSync(state);
    writeFileSync(storePath(state), "{ не json");
    return sweepSchedules([{ dir: state, transcript: transcript(dir, lines, `${name}.jsonl`), processStart: null }], { now: NOW, timeZone: "UTC" })[0].firable.map((j) => j.id);
  };
  assert.deepEqual(sweep("waiting", [useSoon, resSoon]), ["toolu_AAA"], "текста в транскрипте нет — ещё не выполнено");
  assert.deepEqual(sweep("done", [useSoon, resSoon, said("Пробник", "2026-09-03T06:00:20.000Z")]), []);
  assert.deepEqual(sweep("early", [useSoon, resSoon, said("Пробник", "2026-09-03T05:00:00.000Z")]), ["toolu_AAA"], "тот же текст задолго до срока — не выполнение");
  assert.deepEqual(sweep("before", [said("Пробник", "2026-09-03T00:19:00.000Z"), useSoon, resSoon]), ["toolu_AAA"], "и до заведения");
  const command = "<command-name>/loop</command-name>\n<command-message>loop</command-message>\n<command-args>30m проверь почту</command-args>";
  assert.deepEqual([sweep("wake", [wakeup]), sweep("woken", [wakeup, said(command, "2026-09-03T04:30:30.000Z")])], [["toolu_W1"], []]);
  assert.deepEqual(sweep("hourly", [useHourly, resHourly, said("Часовая проверка", "2026-09-03T11:30:00.000Z")]), [], "в 11:07 уже выполнено");
  assert.equal(readStore(join(dir, "hourly"))[0].LastRunAt, "2026-09-03T11:30:00.0000000Z");
}));

test("копия испорчена к моменту отметки: «не записано» и путь отложенной; отметка ждёт в памяти, задание второй раз не уходит", async () => withDir(async (dir) => {
  const state = join(dir, "s");
  mkdirSync(state);
  const key = jobKey(job());
  assert.deepEqual(runScheduleCommand("mark", { dir: state, key, at: "2026-09-03T03:07:22.000Z" }), { ok: true, saved: false }, "копии нет — отмечать негде");
  assert.equal(existsSync(storePath(state)), false);
  writeFileSync(storePath(state), "{");
  const answer = runScheduleCommand("mark", { dir: state, key, at: "2026-09-03T03:07:22.000Z" });
  assert.deepEqual([answer.saved, readFileSync(answer.corrupt, "utf8"), existsSync(storePath(state))], [false, "{", false]);

  const t = runner(join(dir, "r"), [useSoon, resSoon]);
  const step = async () => { t.schedule.sweep([t.row], { force: true }); await t.deliver(); };
  await step();
  Object.assign(t.row, { pid: 7, state: "idle" });
  t.consoleStart = NOW;
  t.time += 10 * 60_000;
  writeFileSync(storePath(t.agent.stateDir), "{");
  await t.deliver();
  await step();
  assert.deepEqual(readStore(t.agent.stateDir).map((j) => [j.Id, Boolean(j.LastRunAt)]), [["toolu_AAA", true]], "отметка записана, как только копия заведена заново");
  await step();
  assert.equal(t.typed.length, 1, JSON.stringify([t.typed, t.logs]));
  assert.ok(t.logs.some((line) => line.includes(".corrupt-")), "в журнале — куда отложена");
}));

test("команда mark: отметка по сути задания, граница уцелела; неразбираемый момент — отказ", () => withDir((dir) => {
  writeStore(dir, [job({ Id: "toolu_НОВЫЙ", Prompt: "Проверь очередь" })], 4242);
  assert.deepEqual(runScheduleCommand("mark", { dir, key: jobKey(job({ Id: "toolu_СТАРЫЙ", Prompt: "Проверь очередь" })), at: "2026-09-03T03:07:22.000Z" }), { ok: true, saved: true });
  assert.equal(readStore(dir)[0].LastRunAt, "2026-09-03T03:07:22.0000000Z");
  assert.equal(readScanOffset(dir), 4242);
  assert.throws(() => runScheduleCommand("mark", { dir, key: "k", at: "не время" }), /неразбираемый момент/);
  assert.throws(() => runScheduleCommand("нет-такой", {}), /usage/);
}));

test("транскрипт общей сессии: по session.id; нет сессии — null", () => withDir((dir) => {
  const state = join(dir, "state");
  const projects = join(dir, "projects");
  mkdirSync(join(projects, "-work"), { recursive: true });
  mkdirSync(state);
  assert.equal(sharedTranscriptPath(state, projects), null);
  const id = "0b0b0b0b-1111-2222-3333-444444444444";
  writeFileSync(join(state, "session.id"), id);
  assert.equal(sharedTranscriptPath(state, projects), null);
  writeFileSync(join(projects, "-work", `${id}.jsonl`), "");
  assert.equal(sharedTranscriptPath(state, projects), join(projects, "-work", `${id}.jsonl`));
  // Папку перенесли: копия разговора — в новом месте, пишут в неё. Место чтения прежнего файла годится и ей.
  const lines = `${useHourly}\n${resHourly}\n`;
  const [before, after] = ["-work", "-zone"].map((name) => join(projects, name, `${id}.jsonl`));
  writeFileSync(before, lines);
  refreshAgentSchedule(state, sharedTranscriptPath(state, projects), NOW);
  mkdirSync(join(projects, "-zone"));
  writeFileSync(after, `${lines}${useCreate}\n${resCreate}\n`);
  utimesSync(before, 1_700_000_000, 1_700_000_000);
  assert.equal(sharedTranscriptPath(state, projects), after);
  assert.deepEqual(refreshAgentSchedule(state, after, NOW).map((j) => j.Prompt).sort(), ["Пробник", "Часовая проверка"]);
  writeFileSync(join(state, "session.id"), "../чужое");
  assert.equal(sharedTranscriptPath(state, projects), null);
}));

/** Исполнитель на подменённых часах и консоли. */
function runner(dir, lines, extra = {}) {
  const t = { time: NOW, typed: [], started: [], notices: [], logs: [], startResult: { ok: true }, consoleStart: Date.parse("2026-09-03T06:00:00Z") };
  mkdirSync(dir, { recursive: true });
  const file = transcript(dir, lines);
  const stateDir = join(dir, "agent");
  mkdirSync(stateDir, { recursive: true });
  t.agent = { key: "claude:sh", kind: "claude", name: "sh", shared: true, enabled: true, unsupported: false, stateDir };
  t.row = { agent: t.agent, pid: 0, state: "sleeping" };
  t.schedule = createDurableSchedule({
    now: () => t.time, log: (text) => t.logs.push(text), notify: (key) => t.notices.push(key), timeZone: "UTC",
    transcriptOf: () => file, processStart: () => t.consoleStart, ...extra,
  });
  t.deliver = () => t.schedule.deliver([t.row], {
    start: async (agent) => { t.started.push(agent.key); return t.startResult; },
    type: (agent, prompt) => t.typed.push([agent.name, prompt]),
  });
  return t;
}

test("исполнитель: спящего поднимает, живому простаивающему набирает, отмечает запуск, второй раз не шлёт", () => withDir(async (dir) => {
  const t = runner(dir, [useHourly, resHourly]);
  t.schedule.sweep([t.row]);
  assert.equal(t.schedule.pending, 1, "часовое задание с 00:10 к полудню просрочено");
  assert.deepEqual(t.notices, ["ps.notice.schedule.due"]);
  await t.deliver();
  assert.deepEqual(t.started, ["claude:sh"]);
  await t.deliver();
  assert.deepEqual(t.started, ["claude:sh"], "повтор подъёма — не раньше чем через 90 с");

  // Поднялся: пока занят своим ходом — ждём; простаивает или только ждёт помощников — набираем текст задания.
  t.row = { ...t.row, pid: 4242, state: "working" };
  t.consoleStart = t.time;
  t.time += CONSOLE_READY_MS;
  await t.deliver();
  assert.deepEqual(t.typed, []);
  t.row.helpers = true;
  await t.deliver();
  assert.deepEqual(t.typed, [["sh", "Часовая проверка"]]);
  t.row.helpers = false;
  t.row.state = "idle";
  assert.equal(t.schedule.pending, 0);
  assert.ok(readStore(t.agent.stateDir)[0].LastRunAt, "отметка о запуске на диске");

  // Следующий обход: срок пересчитан от отметки — до 13:07 ничего.
  t.time += SWEEP_MS;
  t.schedule.sweep([t.row]);
  assert.equal(t.schedule.pending, 0);
  t.time = Date.parse("2026-09-03T13:08:00Z");
  t.schedule.sweep([t.row]);
  assert.equal(t.schedule.pending, 1, "через час — снова");
}));

test("исполнитель: поднимает не он (правила перезапуска, пауза) — «запускаю» не говорит, причина — в журнале", () => withDir(async (dir) => {
  const t = runner(dir, [useHourly, resHourly]);
  t.startResult = { ok: true, started: false, message: "поднимут правила" };
  t.schedule.sweep([t.row]);
  await t.deliver();
  assert.deepEqual([t.started, t.notices], [["claude:sh"], ["ps.notice.schedule.due"]]);
  assert.ok(t.logs.some((line) => line.includes("поднимут правила")), t.logs.join("\n"));
}));

// Копия расписания или отметка о выполнении не записались — не молча: строка журнала один раз
// на тему, задание в памяти помнится отправленным и не набирается второй раз, отметка
// повторяется обходом и ложится на диск, когда запись снова проходит (как у Windows).
test("исполнитель: сбой записи расписания и отметки — в журнал один раз, второй раз не шлёт, отметка дописывается потом", () => withDir(async (dir) => {
  const t = runner(dir, [useHourly, resHourly]);
  const blocked = storePath(t.agent.stateDir);
  mkdirSync(blocked);   // на месте файла — каталог: записать его нельзя ни на одной системе
  t.row = { ...t.row, pid: 4242, state: "idle" };
  t.schedule.sweep([t.row]);
  assert.equal(t.schedule.pending, 1);
  const storeFailed = translator("ru")("ps.log.schedule_store_failed", { bot: "sh", path: blocked });
  assert.deepEqual(t.logs, [storeFailed], "копия не сохранилась — сказано");
  t.time += SWEEP_MS;
  t.schedule.sweep([t.row]);
  assert.equal(t.logs.length, 1, "тот же сбой — не на каждом обходе");

  await t.deliver();
  assert.equal(t.typed.length, 1);
  assert.equal(t.schedule.unmarked, 1, "набрано, отметка не записалась");
  const runFailed = translator("ru")("ps.log.schedule_run_failed", { bot: "sh", path: blocked });
  assert.equal(t.logs.filter((line) => line === runFailed).length, 1, "отметка не записалась — сказано");
  const logged = t.logs.length;
  t.time += SWEEP_MS;
  t.schedule.sweep([t.row]);
  await t.deliver();
  assert.equal(t.typed.length, 1, "второй раз не набирается");
  assert.equal(t.logs.length, logged, "и не повторяется в журнале");

  rmSync(blocked, { recursive: true });
  t.time += SWEEP_MS;
  t.schedule.sweep([t.row]);
  assert.equal(t.schedule.unmarked, 0, "отметка дописана");
  assert.ok(readStore(t.agent.stateDir)[0].LastRunAt, "и лежит на диске");
  assert.equal(t.schedule.pending, 0, "задание с отметкой не ставится снова");
  await t.deliver();
  assert.equal(t.typed.length, 1);
}));

test("исполнитель: отметка отложенного пробуждения не записалась — второй раз не шлёт, следующее звено цепочки не трогает", () => withDir(async (dir) => {
  const t = runner(dir, [wakeup]);
  const blocked = storePath(t.agent.stateDir);
  mkdirSync(blocked);
  t.schedule.sweep([t.row]);
  assert.equal(t.schedule.pending, 1, "спящему — подъём к пробуждению");
  await t.deliver();
  t.row = { ...t.row, pid: 4242, state: "idle" };
  t.consoleStart = t.time - CONSOLE_READY_MS;
  await t.deliver();
  assert.equal(t.typed.length, 1);
  assert.equal(t.schedule.unmarked, 1);
  // Агент снова уснул, отметки на диске нет: разовое пробуждение помнится отправленным.
  t.row = { ...t.row, pid: 0, state: "sleeping" };
  t.time += SWEEP_MS;
  t.schedule.sweep([t.row]);
  assert.equal(t.schedule.pending, 0, "разовое не ставится второй раз");
  assert.equal(t.schedule.unmarked, 1, "диск по-прежнему не пишет");

  rmSync(blocked, { recursive: true });
  t.time += SWEEP_MS;
  t.schedule.sweep([t.row]);
  assert.equal(t.schedule.unmarked, 0, "отметка дописана");
  assert.equal(t.schedule.pending, 0);
}));

test("исполнитель: заведённое после старта claude не дублирует; живой с неизвестным стартом — ждёт; экран первую минуту не трогает", () => withDir(async (dir) => {
  const t = runner(dir, [useHourly, resHourly]);
  t.row = { ...t.row, pid: 4242, state: "idle" };
  t.consoleStart = Date.parse("2026-09-03T00:00:00Z");
  t.schedule.sweep([t.row]);
  assert.equal(t.schedule.pending, 0, "агент держит задание в памяти сам");

  const u = runner(join(dir, "u"), [useHourly, resHourly]);
  u.row = { ...u.row, pid: 4242, state: "idle" };
  u.consoleStart = null;
  u.schedule.sweep([u.row]);
  assert.equal(u.schedule.pending, 0);

  const v = runner(join(dir, "v"), [useHourly, resHourly]);
  v.row = { ...v.row, pid: 4242, state: "idle" };
  v.consoleStart = Date.parse("2026-09-03T06:00:00Z");
  v.schedule.sweep([v.row]);
  v.consoleStart = v.time - 1000; // перезапущен только что
  await v.deliver();
  assert.deepEqual(v.typed, []);
  v.time += CONSOLE_READY_MS;
  await v.deliver();
  assert.equal(v.typed.length, 1);
}));

test("исполнитель: задание не набирается в консоль — в журнал один раз, повтор с растущей паузой (как у Windows)", () => withDir(async (dir) => {
  const t = runner(dir, [useHourly, resHourly]);
  t.row = { ...t.row, pid: 4242, state: "idle" };
  t.consoleStart = Date.parse("2026-09-03T06:00:00Z");
  t.schedule.sweep([t.row]);
  const attempts = [];
  let broken = true;
  const deliver = () => t.schedule.deliver([t.row], { start: async () => ({ ok: true }), type: () => { attempts.push(t.time); if (broken) throw new Error("tmux занят"); } });
  const first = t.time;
  await deliver();
  for (let i = 0; i < 12; i++) { t.time += 5_000; await deliver(); }
  assert.deepEqual(attempts.map((at) => at - first), [0, 10_000, 30_000], "пауза 10 с, затем 20 с, а не каждый проход");
  assert.equal(t.logs.filter((line) => line.includes("не набрано")).length, 1, t.logs.join(" | "));
  broken = false;
  t.time += 40_000;
  await deliver();
  assert.equal(t.schedule.pending, 0, "после паузы набрано");
}));

test("исполнитель: подъём упал ошибкой ключом словаря — причина в строке уведомлений ключом, а не текстом ядра", () => withDir(async (dir) => {
  const seen = [];
  const t = runner(dir, [useHourly, resHourly], { notify: (key, params) => seen.push([key, params]) });
  t.schedule.sweep([t.row]);
  await t.schedule.deliver([t.row], {
    start: async () => { throw Object.assign(new Error("bad agent id"), { key: "registry.agent.bad_id", params: { name: "\"x\"" } }); },
    type: () => {},
  });
  const failed = seen.find(([key]) => key === "ps.notice.schedule.start_failed");
  assert.deepEqual(failed?.[1].reason, { key: "registry.agent.bad_id", params: { name: "\"x\"" }, text: "bad agent id" });
  const text = translator("en")(failed[0], failed[1]);
  assert.ok(!/[\u0400-\u04FF]/.test(text) && !text.includes("registry.agent") && !text.includes("bad agent id"), text);

  // Негатив-контроль: ошибка без ключа — её текст как есть.
  const plain = [];
  const u = runner(join(dir, "plain"), [useHourly, resHourly], { notify: (key, params) => plain.push([key, params]) });
  u.schedule.sweep([u.row]);
  await u.schedule.deliver([u.row], { start: async () => { throw new Error("boom"); }, type: () => {} });
  assert.equal(plain.find(([key]) => key === "ps.notice.schedule.start_failed")?.[1].reason, "boom");
}));

test("исполнитель: отказ подъёма сказан один раз, лежащего ждут, 15 минут — на ввод живому, потом сдаётся вслух; агент «по чатам» и Codex не трогаются", () => withDir(async (dir) => {
  const t = runner(dir, [useHourly, resHourly]);
  t.startResult = { ok: false, message: "нет доступа" };
  t.schedule.sweep([t.row]);
  await t.deliver();
  t.time += RELAUNCH_MS;
  await t.deliver();
  assert.equal(t.started.length, 2);
  assert.equal(t.notices.filter((k) => k === "ps.notice.schedule.start_failed").length, 1);
  t.time = NOW + 5 * GIVE_UP_MS;
  await t.deliver();
  assert.deepEqual([t.schedule.pending, t.notices.includes("ps.notice.schedule.gave_up")], [1, false], "агент не поднят — срок не идёт");
  t.row = { ...t.row, pid: 4242, state: "working" };
  t.time += GIVE_UP_MS - 1;
  await t.deliver();
  assert.equal(t.schedule.pending, 1);
  t.time += 1;
  await t.deliver();
  assert.equal(t.schedule.pending, 0);
  assert.equal(t.notices.at(-1), "ps.notice.schedule.gave_up");

  for (const agent of [{ ...t.agent, key: "claude:chat", shared: false }, { ...t.agent, key: "codex:cx", kind: "codex", shared: false }]) {
    const other = runner(join(dir, agent.key.replace(":", "-")), [useHourly, resHourly]);
    other.schedule.sweep([{ agent: { ...agent, stateDir: other.agent.stateDir }, pid: 0, state: "sleeping" }], { force: true });
    assert.equal(other.schedule.pending, 0, agent.key);
  }
}));

test("исполнитель: агента часами поднимают правила перезапуска — задание дождалось, выполнено один раз, причина в журнале одна", () => withDir(async (dir) => {
  const t = runner(dir, [useHourly, resHourly]);
  t.startResult = { ok: true, started: false, message: "поднимут правила" };
  const until = NOW + 3 * 3_600_000;
  for (; t.time < until; t.time += RELAUNCH_MS) {
    t.schedule.sweep([t.row]);
    await t.deliver();
  }
  assert.ok(t.started.length > 10, "спрашивать не перестали");
  assert.deepEqual([t.schedule.pending, t.notices, t.logs.filter((line) => line.includes("поднимут правила")).length], [1, ["ps.notice.schedule.due"], 1]);
  t.row = { ...t.row, pid: 4242, state: "idle" };
  t.consoleStart = t.time;
  t.time += CONSOLE_READY_MS;
  for (let i = 0; i < 3; i++) {
    t.schedule.sweep([t.row], { force: true });
    await t.deliver();
    t.time += 1000;
  }
  assert.deepEqual([t.typed.length, t.schedule.pending], [1, 0]);
}));

test("исполнитель: агент не поднялся, пока задание хранилось, — снято вслух и обходом не возвращается", () => withDir(async (dir) => {
  const t = runner(dir, [useHourly, resHourly]);
  t.startResult = { ok: false, message: "нет доступа" };
  t.schedule.sweep([t.row]);
  t.time = Date.parse("2026-09-10T00:09:00Z");
  await t.deliver();
  assert.equal(t.schedule.pending, 1);
  t.time += 60_000;
  await t.deliver();
  assert.deepEqual([t.schedule.pending, t.notices.at(-1)], [0, "ps.notice.schedule.expired"]);
  t.schedule.sweep([t.row], { force: true });
  assert.equal(t.schedule.pending, 0);
}));

test("супервизор Windows ждёт подъёма экрана столько же, сколько служба (CONSOLE_READY_MS)", () => {
  const ps = readFileSync(join(REPO, "panel", "launch-all.ps1"), "utf8");
  // Число у обеих — из console-core/supervisor-policy.json (schedule.consoleReadySeconds).
  assert.match(ps, /^\$consoleReadySeconds = \[int\]\$schedulePolicy\.consoleReadySeconds\b/m, "в panel/launch-all.ps1 $consoleReadySeconds — не из общей таблицы");
  assert.match(ps, /^\$schedulePolicy = \(Get-SupervisorPolicy\)\.schedule\b/m);
  assert.equal(SUPERVISOR_POLICY.schedule.consoleReadySeconds * 1000, CONSOLE_READY_MS);
});
