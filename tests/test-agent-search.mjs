// Поиск процессов агентов по снимку Windows (console-core/agent-search.mjs): золотые наборы
// tests/fixtures/supervisor-parity/agent-search.json — те же, что у PowerShell
// (tests/Test-AgentSearch.ps1), — и один проход по снимку на всех агентов. Только данные.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAgentSearch, readHolder, readPidFile } from "../console-core/agent-search.mjs";
import { indexSnapshot } from "../console-core/platform/processes.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/supervisor-parity/agent-search.json", import.meta.url), "utf8"));
const ROOT = "C:\\panel";
const NOW = 1_800_000_000_000;
const place = (text) => text.replaceAll("{root}", ROOT).replaceAll("{home}", "C:\\home");
const ago = (minutes) => NOW - minutes * 60_000;
const written = (file) => (file ? { pid: file.pid, writtenAt: ago(file.minutesAgo) } : null);
const holds = (holder) => (holder ? { pid: holder.pid, created: ago(holder.minutesAgo) } : null);
const pid = (found) => found?.process.pid ?? 0;

for (const spec of golden.cases) {
  test(`золотой набор: ${spec.name}`, () => {
    // Порядок строк снимка на ответ не влияет.
    for (const processes of [spec.processes, [...spec.processes].reverse()]) {
      const search = createAgentSearch(indexSnapshot(processes.map((p) => ({ pid: p.pid, ppid: p.ppid, created: ago(p.minutesAgo), name: p.name, command: place(p.command) }))), { root: ROOT });
      for (const agent of spec.agents) {
        const facts = { id: agent.id, dir: place(agent.dir), plugin: written(agent.plugin), bridge: written(agent.bridge), routerPid: agent.routerPid, holder: holds(agent.holder) };
        const label = `${agent.kind} ${agent.id ?? agent.dir}`;
        if (agent.kind === "codex") assert.equal(pid(search.codex(facts)), agent.want, label);
        else if (agent.kind === "secretary") {
          const { primary, copies } = search.secretary(facts);
          assert.deepEqual({ primary: pid(primary), copies: copies.map(pid) }, agent.want, label);
        } else {
          const { primary, sessions, channel, duplicates } = search.claude(facts);
          const { place: where, ...want } = agent.want;
          assert.deepEqual({ primary: pid(primary), sessions: sessions.map(pid), channel }, want, label);
          assert.equal(duplicates, Math.max(0, want.sessions.length - 1), label);
          if (primary) {
            assert.deepEqual([primary.inTab, primary.inLiver], [where !== "window", where === "liver"], label);
            assert.equal(primary.launcher.pid, primary.process.ppid, label);
          }
        }
      }
    }
  });
}

test("номер из файла: номер и время записи; нет файла и мусор — ничего", () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-search-"));
  try {
    const file = join(dir, "bot.pid");
    assert.equal(readPidFile(file), null);
    writeFileSync(file, " 42\r\n");
    utimesSync(file, new Date(NOW), new Date(NOW));
    assert.deepEqual(readPidFile(file), { pid: 42, writtenAt: NOW });
    for (const text of ["", "0", "12x", "-5"]) { writeFileSync(file, text); assert.equal(readPidFile(file), null, text); }
  } finally { removeTestDir(dir); }
});

test("держатель замка из instance.json: номер и время запуска; нет файла, мусор и прежний вид — ничего", () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-holder-"));
  try {
    assert.equal(readHolder(dir), null);
    const file = join(dir, "instance.json");
    writeFileSync(file, JSON.stringify({ pid: 42, started: "2026-12-30T15:00:00.1234567+03:00", launcher: "" }));
    const holder = readHolder(dir);
    assert.deepEqual(holder, { pid: 42, created: Date.parse("2026-12-30T12:00:00.123Z") });
    for (const text of ["", "{", "{}", '{"pid":42}', '{"pid":0,"started":"2026-12-30T12:00:00Z"}']) { writeFileSync(file, text); assert.equal(readHolder(dir), null, text); }
    const row = { pid: 42, ppid: 4, created: holder.created + 400, name: "powershell.exe", command: "powershell.exe -NoExit" };
    assert.equal(createAgentSearch(indexSnapshot([row])).holder(holder), row, "время — до секунды");
    assert.equal(createAgentSearch(indexSnapshot([{ ...row, created: holder.created + 5_000 }])).holder(holder), null, "номер достался другому");
  } finally { removeTestDir(dir); }
});

test("большой снимок: один проход на всех агентов, сколько бы их ни было", (t) => {
  const AGENTS = 300;
  const rows = [];
  let next = 1000;
  const add = (ppid, name, command) => { rows.push({ pid: next, ppid, created: NOW + next, name, command }); return next++; };
  const role = `--append-system-prompt "${"текст роли ".repeat(700)}"`;
  for (let i = 0; i < AGENTS; i++) {
    const kind = ["claude", "codex", "secretary"][i % 3];
    const launcher = add(4, "powershell.exe", `powershell.exe -NoProfile -File ${ROOT}\\agents\\${kind}\\launch.ps1 ${kind === "secretary" ? `-AgentDir C:\\home\\a${i}` : `-AgentId a${i}`}`);
    const main = kind === "claude" ? add(launcher, "claude.exe", `claude.exe ${role}`) : add(launcher, "node.exe", `node ${ROOT}\\${kind}-bridge\\bridge.mjs${kind === "secretary" ? ` C:\\home\\a${i}` : ""}`);
    for (let child = 0; child < 15; child++) add(main, child % 2 ? "node.exe" : "bash.exe", `node C:\\work\\tool-${child}.mjs ${role.slice(0, 200)}`);
  }
  const index = indexSnapshot(rows);
  let passes = 0;
  const values = index.byPid.values.bind(index.byPid);
  index.byPid.values = () => { passes++; return values(); };
  const started = performance.now();
  const search = createAgentSearch(index, { root: ROOT });
  const built = performance.now();
  for (let i = 0; i < AGENTS; i++) {
    const facts = { id: `a${i}`, dir: `C:\\home\\a${i}` };
    assert.equal(pid([search.claude(facts).primary, search.codex(facts), search.secretary(facts).primary][i % 3]), 1001 + i * 17, `a${i}`);
  }
  const done = performance.now();
  assert.equal(passes, 1);
  t.diagnostic(`agent search: ${rows.length} processes, ${AGENTS} agents: pass ${(built - started).toFixed(1)} ms, answers ${(done - built).toFixed(1)} ms`);
});
