// Память агентов на странице (web-panel/public/memory.js — тем же файлом через vm, как
// tests/test-web-dash.mjs) и на сервере (web-panel/server-memory.mjs): подписи «1,2 ГБ» на
// обоих языках, итог над таблицей, какая перемена памяти — новость, сбой снимка. Опрос и один
// снимок на все окна — tests/test-web-live.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";

import { translator } from "../console-core/i18n.mjs";
import { createMemory, settledMemory } from "../web-panel/server-memory.mjs";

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
  assert.equal(ru.totalLine(REPORT, "ru"), "Агенты: 5,4 ГБ · свободно 3,1 ГБ из 16,0 ГБ · сервер моделей: 3,0 ГБ");
  assert.equal(ru.totalLine({ ...REPORT, machine: null, shared: [] }, "ru"), "Агенты: 5,4 ГБ");
  assert.equal(ru.totalLine({ unavailable: true }, "ru"), null);
  assert.equal(ru.totalLine(null, "ru"), null);
  assert.equal(loadMemory("en").totalLine(REPORT, "en"), "Agents: 5.4 GB · 3.1 GB free of 16.0 GB · model server: 3.0 GB");
  assert.equal(ru.agentMemory(REPORT, "claude:a").mb, 1228.8);
  assert.equal(ru.agentMemory(REPORT, "claude:nope"), null);
  assert.match(ru.metricHint(REPORT), /Приватный рабочий набор/);
  assert.equal(ru.metricHint({ metric: "что-то" }), "");
});

test("сервер: отчёт по корням из статуса флота, токен в командной строке скрыт", async () => {
  const snapshots = { take: async () => ({ metric: "rss", costMs: 5, rows: [{ pid: 7, ppid: 1, created: null, name: "claude", bytes: 300 * MB }],
    measure: (pids) => new Map(pids.map((p) => [p, { bytes: 300 * MB, command: "claude --token 123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }])) }) };
  const { live } = createMemory({ env: {}, clock: () => 0, failed: () => {} }, {
    snapshots, fleet: () => ({ writtenAt: null, agents: [{ key: "claude:a", pid: 7, rootPids: [7] }] }),
    serverStatus: () => ({ pid: null }), machine: () => ({ totalBytes: 8192 * MB, freeBytes: 1024 * MB }),
  });
  const report = await live.read();
  assert.equal(report.agents[0].mb, 300);
  assert.ok(!JSON.stringify(report).includes("AAAAAAAA"), "токен в командной строке скрыт");
  assert.deepEqual(report.machine, { totalMb: 8192, freeMb: 1024 });
  assert.equal(live.everyMs, 1000 * Number(/const MEMORY_SECONDS = (\d+);/.exec(readFileSync(join(root, "web-panel/public/app-state.js"), "utf8"))[1]), "срок в подписях страницы — тот же");
});

test("перемена памяти: дрожание — не новость, заметное, новый процесс и сбой снимка — новость; малые сдвиги копятся", () => {
  const report = ({ total = 1000, agent = 600, process = 500, pid = 1, free = 4000 } = {}) => ({ metric: "rss", totalMb: total, machine: { totalMb: 16_000, freeMb: free },
    agents: [{ key: "claude:a", mb: agent, processes: [{ pid, name: "x", mb: process }] }], shared: [] });
  const before = report();
  const same = (after) => assert.equal(settledMemory(before, after), before);
  const news = (after) => assert.equal(settledMemory(before, after), after);
  same(report({ total: 1019, agent: 611, process: 491, free: 4150 }));
  news(report({ total: 1021 }));
  news(report({ process: 489 }));
  news(report({ free: 4170 }));
  news(report({ pid: 2 }));
  const failed = { unavailable: true, agents: [], shared: [], totalMb: null, machine: null };
  news(failed);
  assert.equal(settledMemory(failed, before), before);
  assert.equal(settledMemory(failed, { ...failed }), failed);
  // Сравнивается с показанным, а не с прошлым снимком: медленный рост не теряется.
  let shown = before;
  for (let mb = 600; mb <= 660; mb += 2) shown = settledMemory(shown, report({ agent: mb }));
  assert.ok(Math.abs(shown.agents[0].mb - 660) <= 660 * 0.02, String(shown.agents[0].mb));
});

test("сервер: снимок не удался — прочерк на странице и строка в журнале, а не 500 на каждый опрос", async () => {
  const failed = [];
  const { live } = createMemory({ env: {}, clock: () => 0, failed: (...a) => failed.push(a) }, {
    snapshots: { take: async () => { throw new Error("helper exited"); } },
    fleet: () => ({ agents: [] }), serverStatus: () => { throw new Error("нет настроек"); },
  });
  const report = await live.read();
  assert.equal(report.unavailable, true);
  assert.equal(loadMemory("ru").totalLine(report, "ru"), null);
  assert.equal(failed.length, 1);
  assert.match(String(failed[0][1]), /helper exited/);
});
