// Память агентов на странице (web-panel/public/memory.js — тем же файлом через vm, как
// tests/test-web-dash.mjs) и на сервере (web-panel/server-memory.mjs): подписи «1,2 ГБ» на
// обоих языках, итог над таблицей, опрос без наслоения и без запросов из скрытой вкладки,
// один снимок на все вкладки.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";

import { translator } from "../console-core/i18n.mjs";
import { FRESH_MS, createMemory } from "../web-panel/server-memory.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const MB = 1024 * 1024;

function loadMemory(lang) {
  const sandbox = { Intl };
  sandbox.globalThis = sandbox;
  runInNewContext(readFileSync(join(root, "web-panel/public/memory.js"), "utf8"), sandbox, { filename: "memory.js" });
  sandbox.AgentMemory.setTranslator(translator(lang));
  return sandbox.AgentMemory;
}

const REPORT = {
  at: "2026-12-29T10:00:00.000Z", metric: "private", totalMb: 5530.4, machine: { totalMb: 16384, freeMb: 3174 },
  agents: [{ key: "claude:a", mb: 1228.8, processes: [{ pid: 101, name: "claude.exe", mb: 900, command: "claude" }] }, { key: "codex:b", mb: 0, processes: [] }],
  shared: [{ id: "model-server", mb: 3100, processes: [] }],
};

test("объём коротко: мегабайты целыми, гигабайты с одной цифрой, по-русски и по-английски", () => {
  const ru = loadMemory("ru");
  assert.equal(ru.memoryText(640.4, "ru"), "640 МБ");
  assert.equal(ru.memoryText(0.3, "ru"), "1 МБ", "маленький процесс — не «0 МБ»");
  assert.equal(ru.memoryText(1228.8, "ru"), "1,2 ГБ");
  for (const none of [0, -1, null, undefined, NaN]) assert.equal(ru.memoryText(none, "ru"), null, String(none));
  const en = loadMemory("en");
  assert.equal(en.memoryText(1228.8, "en"), "1.2 GB");
  assert.equal(en.memoryText(2048, "en"), "2.0 GB");
});

test("итог над таблицей: агенты, свободная память машины и общий сервер моделей", () => {
  const ru = loadMemory("ru");
  assert.equal(ru.totalLine(REPORT, "ru"), "Агенты: 5,4 ГБ · свободно 3,1 ГБ из 16,0 ГБ · модель на компьютере: 3,0 ГБ");
  assert.equal(ru.totalLine({ ...REPORT, machine: null, shared: [] }, "ru"), "Агенты: 5,4 ГБ");
  assert.equal(ru.totalLine({ unavailable: true }, "ru"), null);
  assert.equal(ru.totalLine(null, "ru"), null);
  assert.equal(loadMemory("en").totalLine(REPORT, "en"), "Agents: 5.4 GB · 3.1 GB free of 16.0 GB · model on this computer: 3.0 GB");
  assert.equal(ru.agentMemory(REPORT, "claude:a").mb, 1228.8);
  assert.equal(ru.agentMemory(REPORT, "claude:nope"), null);
  assert.match(ru.metricHint(REPORT), /Приватный рабочий набор/);
  assert.equal(ru.metricHint({ metric: "что-то" }), "");
});

test("опрос: следующий запрос — после ответа, скрытое окно не спрашивает, возврат — сразу запрос", async () => {
  const mem = loadMemory("ru");
  // Настоящий опрос страницы (polls.js) с подставными часами и таймерами.
  const sandbox = {};
  sandbox.globalThis = sandbox;
  runInNewContext(readFileSync(join(root, "web-panel/public/polls.js"), "utf8"), sandbox, { filename: "polls.js" });
  let clock = 0;
  let visible = true;
  const timers = new Map();
  let nextId = 1;
  const polls = sandbox.LiverPolls.createPolls({ visible: () => visible, now: () => clock,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; }, clearTimer: (id) => timers.delete(id) });
  let calls = 0;
  let release;
  const seen = [];
  const poll = mem.createMemoryPoll({
    load: () => { calls += 1; return new Promise((ok) => { release = () => ok({ ...REPORT, at: String(calls) }); }); },
    onData: (r) => seen.push(r), every: polls.every, everyMs: 5000,
  });
  assert.deepEqual([...timers.values()].map((t) => t.ms), [5000], "заведён раз в 5 с");
  const first = poll.wake();
  poll.wake(); // запрос уже идёт — второй не начинается
  assert.equal(calls, 1, "запросы не наслаиваются");
  release();
  await first;
  assert.equal(seen.length, 1);
  assert.deepEqual([...timers.values()].map((t) => t.ms), [5000], "следующий — через 5 с после ответа");
  clock += 5000;
  const [[id, next]] = [...timers];
  timers.delete(id);
  const second = next.fn();
  release();
  await second;
  assert.equal(seen.length, 1, "тот же отчёт с новым временем — без перерисовки");
  visible = false;
  polls.changed();
  assert.equal(timers.size, 0, "скрытое окно — таймер снят");
  poll.wake();
  assert.equal(calls, 2, "скрытое окно не спрашивает и по просьбе");
  clock += 60_000;
  visible = true;
  polls.changed();
  assert.deepEqual([...timers.values()].map((t) => t.ms), [0], "окно вернулось, срок прошёл — сразу");
  const [[backId, back]] = [...timers];
  timers.delete(backId);
  const done = back.fn();
  assert.equal(calls, 3, "вкладку открыли — сразу запрос");
  release();
  await done;
});

test("сервер: один снимок на все вкладки, пока он свежий; снимок, который уже снимается, ждут", async () => {
  let now = 1_000_000;
  let takes = 0;
  const failed = [];
  const snapshots = {
    take: async () => {
      takes += 1;
      await new Promise((r) => setTimeout(r, 5));
      return { metric: "rss", costMs: 5, rows: [{ pid: 7, ppid: 1, created: null, name: "claude", bytes: 300 * MB }],
        measure: (pids) => new Map(pids.map((p) => [p, { bytes: 300 * MB, command: "claude --token 123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }])) };
    },
    close() {},
  };
  const memory = createMemory({ env: {}, clock: () => now, failed: (...a) => failed.push(a) }, {
    snapshots, fleet: () => ({ writtenAt: null, agents: [{ key: "claude:a", pid: 7, rootPids: [7] }] }),
    serverStatus: () => ({ pid: null }), machine: () => ({ totalBytes: 8192 * MB, freeBytes: 1024 * MB }),
  });
  const [a, b] = await Promise.all([memory.memory(), memory.memory()]);
  assert.equal(takes, 1, "две вкладки разом — один снимок");
  assert.equal(a, b);
  assert.equal(a.agents[0].mb, 300);
  assert.ok(!JSON.stringify(a).includes("AAAAAAAA"), "токен в командной строке скрыт");
  assert.deepEqual(a.machine, { totalMb: 8192, freeMb: 1024 });
  now += FRESH_MS - 1;
  await memory.memory();
  assert.equal(takes, 1, "свежий снимок — без нового");
  now += 2;
  await memory.memory();
  assert.equal(takes, 2, "устарел — новый");
  assert.equal(memory.routes[0][1].test("/api/memory"), true);
});

test("сервер: снимок не удался — прочерк на странице и строка в журнале, а не 500 на каждый опрос", async () => {
  const failed = [];
  const memory = createMemory({ env: {}, clock: () => 0, failed: (...a) => failed.push(a) }, {
    snapshots: { take: async () => { throw new Error("helper exited"); }, close() {} },
    fleet: () => ({ agents: [] }), serverStatus: () => { throw new Error("нет настроек"); },
  });
  const report = await memory.memory();
  assert.equal(report.unavailable, true);
  assert.equal(loadMemory("ru").totalLine(report, "ru"), null);
  assert.equal(failed.length, 1);
  assert.match(String(failed[0][1]), /helper exited/);
});
