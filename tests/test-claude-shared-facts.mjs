// Факты об агенте Claude общего режима (console-core/claude-shared-facts.mjs): разбор транскрипта на
// золотом наборе — тех же файлах, что у PowerShell (tests/Test-AgentActivity.ps1), — и сколько он
// читает: ничего, пока файл не менялся, и только хвост, когда вырос; канал, доверие, вход, занятый файл.
// Состояния строк целиком — наборы claude-shared* (tests/test-supervisor-parity.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CHANNEL_LOSS_MS, botPidStamp, createClaudeFacts, pluginAlive, transcriptFacts } from "../console-core/claude-shared-facts.mjs";
import { TAIL_BYTES } from "../console-core/transcript-activity.mjs";
import { parseArgs } from "../tools/measure-transcripts.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const GOLDEN = JSON.parse(readFileSync(join(REPO, "tests", "fixtures", "supervisor-parity", "transcript-activity.json"), "utf8")).cases;
const SESSION = "00000000-0000-4000-8000-000000000001";

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "ac-facts-"));
  try { return fn(dir); } finally { removeTestDir(dir); }
}
const pad = (text) => text.replace(/\{\{pad:(\d+)\}\}/g, (_, n) => "x".repeat(Number(n)));
const linesOf = ({ lines }) => lines.flatMap((item) => (typeof item === "string" ? [pad(item)] : Array(item.repeat).fill(pad(item.line))));
const record = (type, content, extra = {}) => `${JSON.stringify({ type, timestamp: "2026-12-01T10:00:00.000Z", message: { content }, ...extra })}\n`;
const TOOL = record("assistant", [{ type: "tool_use" }]);
const DONE = record("assistant", [{ type: "text", text: "готово" }]);

test("золотой набор: разбор транскрипта и время последнего сообщения", () => withDir((dir) => {
  assert.ok(GOLDEN.length >= 20);
  for (const item of GOLDEN) {
    const file = join(dir, "t.jsonl");
    writeFileSync(file, `${linesOf(item).join("\n")}\n`);
    const { mtimeMs } = statSync(file);
    const { activity, lastMessageAt } = transcriptFacts(file, { mtimeMs });
    const { busy, stall, kind, lastMessage } = item.expect;
    assert.deepEqual({ busy: activity.busy, stall: activity.stall, kind: activity.stallKind }, { busy, stall, kind }, item.name);
    assert.equal(lastMessageAt, lastMessage ? Date.parse(lastMessage) : mtimeMs, item.name);
  }
}));

/** Мир с одним транскриптом: look(), журнал чтений (сколько байт просили), часы. */
function world(dir, options = {}) {
  const w = { reads: [], now: 1_000_000, logins: 0, trusts: 0, file: join(dir, "projects", "p", `${SESSION}.jsonl`) };
  mkdirSync(dirname(w.file), { recursive: true });
  const facts = createClaudeFacts({
    env: {}, projectsRoot: join(dir, "projects"), now: () => w.now,
    trusted: () => { w.trusts++; return null; }, loginAt: () => { w.logins++; return null; }, ...options,
    read: (path, maxBytes) => {
      w.reads.push(maxBytes);
      if (w.busy) throw Object.assign(new Error("занят"), { code: "EBUSY" });
      const text = readFileSync(path, "utf8");
      return { lines: text.slice(-maxBytes).split("\n"), cut: text.length > maxBytes };
    },
  });
  w.look = (extra = {}) => facts.look({ agentId: "a", sessionId: SESSION, channel: true, ...extra });
  w.forget = () => facts.forget("a");
  return w;
}

test("файл не менялся — не читается; вырос — читается хвост; переписан или переехал — тоже виден", () => withDir((dir) => {
  const w = world(dir);
  assert.deepEqual([w.look().state, w.look().writtenAt, w.reads.length], ["idle", null, 0], "разговора ещё нет");
  writeFileSync(w.file, TOOL);
  assert.equal(w.look().state, "working");
  for (let i = 0; i < 5; i++) w.look();
  assert.deepEqual(w.reads, [TAIL_BYTES]);
  appendFileSync(w.file, DONE);
  assert.equal(w.look().state, "idle");
  assert.equal(w.reads.length, 2);
  writeFileSync(w.file, TOOL);
  assert.equal(w.look().state, "working", "стал короче");
  const moved = join(dir, "projects", "q", `${SESSION}.jsonl`);
  mkdirSync(dirname(moved));
  renameSync(w.file, moved);
  appendFileSync(moved, DONE);
  assert.equal(w.look().state, "idle", "другая папка проекта");
  rmSync(moved);
  assert.deepEqual([w.look().state, w.look().lastMessageAt], ["idle", null]);
  assert.equal(w.look({ sessionId: null }).state, "idle");
  assert.deepEqual([w.logins, w.trusts], [0, 0], "вход и доверие — только когда нужны");
}));

test("файл занят: прежний ответ, без него — «работает»; освободился — прочитан", () => withDir((dir) => {
  const w = world(dir);
  writeFileSync(w.file, DONE);
  w.busy = true;
  assert.equal(w.look().state, "working", "«простаивает» было бы догадкой");
  w.busy = false;
  assert.equal(w.look().state, "idle");
  appendFileSync(w.file, TOOL);
  w.busy = true;
  assert.equal(w.look().state, "idle");
  w.busy = false;
  assert.equal(w.look().state, "working");
}));

test("последнее сообщение дальше хвоста ищется в большом хвосте, и только тогда", () => withDir((dir) => {
  const w = world(dir);
  const at = "2026-12-01T09:00:00.000Z";
  writeFileSync(w.file, record("user", "x", { timestamp: at }) + `{"type":"cost-state","x":"${"y".repeat(TAIL_BYTES)}"}\n`);
  assert.equal(w.look().lastMessageAt, Date.parse(at));
  assert.equal(w.reads.length, 2);
  utimesSync(w.file, 1, 1);
  appendFileSync(w.file, DONE);
  w.look();
  assert.equal(w.reads.length, 3);
}));

test("канал: миг — не тревога, дольше выдержки — состояние; причина — доверие, не чаще раза в 30 с", () => withDir((dir) => {
  let trust = false;
  let asked = 0;
  const w = world(dir, { trusted: ({ agentId }) => { asked++; assert.equal(agentId, "a"); return trust; } });
  writeFileSync(w.file, TOOL);
  const lost = (extra) => w.look({ channel: false, ...extra }).state;
  assert.equal(lost(), "working");
  w.now += CHANNEL_LOSS_MS - 1;
  assert.equal(lost(), "working");
  assert.equal(w.look().state, "working", "вернулся — отсчёт заново");
  assert.equal(lost(), "working");
  w.now += CHANNEL_LOSS_MS;
  assert.equal(lost({ settling: true }), "working", "ещё поднимается");
  assert.equal(asked, 0);
  assert.equal(lost(), "trust-prompt");
  trust = null;
  w.now += 29_999;
  assert.equal(lost(), "trust-prompt");
  assert.equal(asked, 1);
  w.now += 1;
  assert.equal(lost(), "no-channel", "не узнать — просто без канала");
  w.forget();
  assert.equal(lost(), "working", "новая сессия — новый отсчёт");
}));

test("вход: время файла спрашивается только при обрыве входа и решает состояние", () => withDir((dir) => {
  let login = null;
  let asked = 0;
  const w = world(dir, { loginAt: () => { asked++; return login; } });
  writeFileSync(w.file, record("assistant", [], { isApiErrorMessage: true, error: "server_error" }));
  assert.deepEqual([w.look().state, asked], ["api-stall", 0]);
  appendFileSync(w.file, record("assistant", [], { isApiErrorMessage: true, error: "authentication_failed" }));
  assert.equal(w.look().state, "need-login");
  login = Date.parse("2026-12-01T10:00:01.000Z");
  assert.deepEqual([w.look().state, w.look().loginAt], ["api-stall", login], "человек вошёл — обычный обрыв");
}));

test("плагин Telegram: свой живой номер; файл прошлого запуска, чужой мусор и мёртвый — нет", () => withDir((dir) => {
  const alive = (pid) => pid === 4242;
  assert.equal(pluginAlive(dir, { alive }), false, "файла нет");
  writeFileSync(join(dir, "bot.pid"), "4242\n");
  assert.equal(pluginAlive(dir, { alive }), true);
  assert.equal(pluginAlive(dir, { alive, stale: botPidStamp(dir) }), false, "не тронут с прошлого запуска");
  for (const text of ["4243", "", "x", "-1"]) { writeFileSync(join(dir, "bot.pid"), text); assert.equal(pluginAlive(dir, { alive }), false, text); }
}));

test("замер прохода (tools/measure-transcripts.mjs) идёт и сам проверяет ответы", () => {
  assert.deepEqual(parseArgs(["--mb", "5", "--agents", "2", "--label", "L"]), { mb: 5, agents: 2, label: "L" });
  assert.throws(() => parseArgs(["--mb", "0"]), /> 0/);
  assert.throws(() => parseArgs(["--x", "1"]), /unknown option/);
  const out = execFileSync(process.execPath, [join(REPO, "tools", "measure-transcripts.mjs"), "--mb", "2", "--agents", "3", "--label", "test"], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  assert.match(out, /^transcripts test: 3 agents, 2 MB each: first pass [\d.]+ ms; unchanged pass [\d.]+ ms .*changed pass [\d.]+ ms/);
});

test("выдержка канала и хвост транскрипта — те же, что у PowerShell", () => {
  const ps = (name) => readFileSync(join(REPO, "panel", name), "utf8");
  assert.match(ps("agent-status.ps1"), new RegExp(`function Test-ChannelLossConfirmed\\(.*\\[int\\]\\$GraceSeconds = ${CHANNEL_LOSS_MS / 1000}\\)`));
  assert.match(ps("agent-activity.ps1"), new RegExp(`\\[int\\]\\$MaxBytes = ${TAIL_BYTES}, \\[int\\]\\$MaxLines = 15\\)`));
});
