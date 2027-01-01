// Факты об агенте Claude общего режима (console-core/claude-shared-facts.mjs): разбор транскрипта на
// золотом наборе — тех же файлах, что у PowerShell (tests/Test-AgentActivity.ps1), — и сколько он
// читает: ничего, пока файл не менялся, и только хвост, когда вырос; канал, доверие, вход, занятый файл.
// Состояния строк целиком — наборы claude-shared* (tests/test-supervisor-parity.mjs).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CHANNEL_LOSS_MS, botPidStamp, createClaudeFacts, pluginAlive } from "../console-core/claude-shared-facts.mjs";

import { sharedStatus } from "../console-core/launch-claude-shared.mjs";
import { createRouterStatus } from "../claude-router/router-status.mjs";
import { HELPER_QUIET_MS, takesInput } from "../console-core/session-helpers.mjs";
import { resolveClaudeSession } from "../console-core/session-state.mjs";
import { PRINT_BYTES, SEARCH_WINDOWS, createTranscriptFinder, findSessionTranscript, findTranscript, newestTranscript, openTranscript, readTranscript, tailLines, transcriptCopies } from "../console-core/transcript-activity.mjs";
import { parseArgs } from "../tools/measure-transcripts.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const GOLDEN = JSON.parse(readFileSync(join(REPO, "tests", "fixtures", "supervisor-parity", "transcript-activity.json"), "utf8"));
const SESSION = "00000000-0000-4000-8000-000000000001";

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "ac-facts-"));
  try { return fn(dir); } finally { removeTestDir(dir); }
}
const expand = (text) => text.replace(/\{\{pad:(\d+)\}\}/g, (_, n) => "x".repeat(Number(n))).replace(/\{\{deep:(\d+)\}\}/g, (_, n) => "[".repeat(Number(n)) + "]".repeat(Number(n)));
const textOf = (lines) => lines.map((item) => (typeof item === "string" ? `${expand(item)}\n` : `${expand(item.line)}\n`.repeat(item.repeat))).join("");
const record = (type, content, extra = {}) => `${JSON.stringify({ type, timestamp: "2026-12-01T10:00:00.000Z", message: { content }, ...extra })}\n`;
const TOOL = record("assistant", [{ type: "tool_use" }]);
const DONE = record("assistant", [{ type: "text", text: "готово" }]);

test("золотой набор: файл целиком и по шагам — занятость и время последнего сообщения", () => withDir((dir) => {
  assert.ok(GOLDEN.cases.length >= 25 && GOLDEN.growth.length >= 6);
  const check = (name, seen, { busy, stall, kind, lastMessage }) => assert.deepEqual(
    { busy: seen.activity.busy, stall: seen.activity.stall, kind: seen.activity.stallKind, at: seen.lastMessageAt },
    { busy, stall, kind, at: lastMessage ? Date.parse(lastMessage) : null }, name);
  const file = join(dir, "t.jsonl");
  for (const { name, lines, expect } of GOLDEN.cases) {
    writeFileSync(file, textOf(lines));
    check(name, readTranscript(file), expect);
  }
  for (const { name, steps } of GOLDEN.growth) {
    writeFileSync(file, "");
    let known = null;
    for (const [i, { write, append, raw, expect }] of steps.entries()) {
      if (write) writeFileSync(file, textOf(write)); else appendFileSync(file, append ? textOf(append) : expand(raw));
      known = readTranscript(file, known);
      check(`${name}, шаг ${i + 1}`, known, expect);
    }
  }
}));

/** Мир с одним транскриптом: look(), журнал чтений (сколько байтов), часы. */
function world(dir, options = {}) {
  const w = { reads: [], now: 1_000_000, logins: 0, trusts: 0, file: join(dir, "projects", "p", `${SESSION}.jsonl`) };
  mkdirSync(dirname(w.file), { recursive: true });
  const create = () => createClaudeFacts({
    env: {}, projectsRoot: join(dir, "projects"), now: () => w.now,
    trusted: () => { w.trusts++; return null; }, loginAt: () => { w.logins++; return null; }, ...options,
    open: (path) => {
      if (w.busy) throw Object.assign(new Error("занят"), { code: "EBUSY" });
      const file = openTranscript(path);
      return { ...file, read: (from, to) => { w.reads.push(to - from); return file.read(from, to); } };
    },
  });
  let facts = create();
  /** Новый процесс службы: о найденном он не помнит. */
  w.restart = () => { facts = create(); };
  w.taken = () => w.reads.splice(0).reduce((sum, bytes) => sum + bytes, 0);
  w.look = (extra = {}) => facts.look({ agentId: "a", sessionId: SESSION, channel: true, ...extra });
  w.forget = () => facts.forget("a");
  return w;
}

test("файл не менялся — не читается; вырос — читается дописанное; переписан или переехал — тоже виден", () => withDir((dir) => {
  const w = world(dir);
  assert.deepEqual([w.look().state, w.look().lastMessageAt, w.reads.length], ["idle", null, 0], "разговора ещё нет");
  writeFileSync(w.file, `{"type":"cost-state","x":"${"y".repeat(1000)}"}\n`.repeat(3000) + TOOL);
  assert.equal(w.look().state, "working");
  assert.ok(w.taken() <= SEARCH_WINDOWS[0] + PRINT_BYTES, "первый раз — хвост");
  for (let i = 0; i < 5; i++) w.look();
  assert.equal(w.reads.length, 0);
  appendFileSync(w.file, DONE);
  assert.equal(w.look().state, "idle");
  assert.ok(w.taken() <= DONE.length * 2 + PRINT_BYTES, "только дописанное");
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

test("поиск транскрипта помнит и найденное, и «нет»: папки обходят снова, когда в них появился файл, и не реже раза в минуту", () => withDir((dir) => {
  const projectsRoot = join(dir, "projects");
  const folder = join(projectsRoot, "p");
  const other = SESSION.replace(/.$/, "9");
  mkdirSync(folder, { recursive: true });
  let clock = Date.now(), searches = 0;
  const stampFolder = (minutesAgo) => { const at = (clock - minutesAgo * 60_000) / 1000; utimesSync(folder, at, at); };
  const find = createTranscriptFinder({ projectsRoot, clock: () => clock, search: (...args) => { searches++; return transcriptCopies(...args); } });
  const tick = (id = SESSION) => { clock += 4000; return find(id); };
  stampFolder(60);
  assert.deepEqual([tick(), tick(), tick(), searches], [null, null, null, 1], "нет — и обходить незачем");
  assert.deepEqual([tick(other), tick(other), searches], [null, null, 2], "у каждой сессии — один обход");
  const file = join(folder, `${SESSION}.jsonl`);
  writeFileSync(file, DONE);
  stampFolder(0);
  assert.equal(tick(), file, "появился — на ближайшем проходе");
  assert.deepEqual([tick(), tick(), searches], [file, file, 3], "найденный помнится");
  rmSync(file);
  stampFolder(0);
  assert.equal(tick(), null, "и забывается, когда файла нет");
  // Папка записана только что: второй файл мог лечь в тот же отсчёт времени — «нет» не запоминается.
  const fresh = createTranscriptFinder({ projectsRoot, clock: () => clock, search: (...args) => { searches++; return transcriptCopies(...args); } });
  stampFolder(0);
  searches = 0;
  fresh(SESSION); fresh(SESSION);
  assert.equal(searches, 2);
  assert.equal(fresh(null), null);
  assert.equal(createTranscriptFinder({ projectsRoot: join(dir, "нет") })(SESSION), null, "папки проектов ещё нет");
}));

/** Две папки проектов: «a-old» раньше по алфавиту; файл сессии пишет put(папка, текст, сколько минут назад). */
function twoFolders(dir, now) {
  const projectsRoot = join(dir, "projects");
  const fileIn = (name) => join(projectsRoot, name, `${SESSION}.jsonl`);
  const age = (path, minutes) => utimesSync(path, (now() - minutes * 60_000) / 1000, (now() - minutes * 60_000) / 1000);
  return {
    projectsRoot, fileIn, age,
    put(name, text, minutes) {
      mkdirSync(join(projectsRoot, name), { recursive: true });
      writeFileSync(fileIn(name), text);
      age(fileIn(name), minutes);
      age(join(projectsRoot, name), 60);
      return fileIn(name);
    },
  };
}

test("у сессии два файла: разговор — записанный последним, где бы он ни стоял по алфавиту; записаны в один миг — больший", () => withDir((dir) => {
  const { projectsRoot, put } = twoFolders(dir, Date.now);
  const old = put("a-old", DONE, 30 * 24 * 60);
  const current = put("b-new", DONE + TOOL, 1);
  const both = (expected, why) => assert.deepEqual([findTranscript(projectsRoot, SESSION), createTranscriptFinder({ projectsRoot })(SESSION)], [expected, expected], why);
  both(current, "старая копия раньше по алфавиту");
  put("b-new", DONE, 30 * 24 * 60);
  put("a-old", DONE + TOOL, 1);
  both(old, "и наоборот");
  const at = new Date("2026-12-01T10:00:00.000Z");
  put("b-new", DONE + TOOL + DONE, 5);
  for (const path of [old, current]) utimesSync(path, at, at);
  both(current, "копия с тем же временем");
}));

test("файл сессии недоступен — выбор из остальных; другой сбой не проглатывается", () => {
  const stat = (code) => (path) => { if (path === "closed") throw Object.assign(new Error(code), { code }); return { mtimeMs: 1, size: 1 }; };
  for (const code of ["EPERM", "EBUSY"]) {
    assert.equal(newestTranscript(["closed", "open"], { stat: stat(code) }), "open", code);
    assert.equal(newestTranscript(["closed"], { stat: stat(code) }), null, code);
  }
  assert.throws(() => newestTranscript(["closed", "open"], { stat: stat("EIO") }), { code: "EIO" });
});

test("папки разговоров не прочесть — сессия чата занята, а не свободна; прежний ответ остаётся", () => withDir((dir) => {
  mkdirSync(join(dir, ".claude"));
  const projects = join(dir, ".claude", "projects");
  writeFileSync(projects, ""); // файл на месте папки: чтение её списка — ошибка на любой системе
  const { sessionBusy } = createRouterStatus({ store: { routerDir: dir }, env: { USERPROFILE: dir, HOME: dir } });
  const chat = { proc: {}, inTurn: false, sessionId: SESSION, startedAt: null, transcript: null };
  assert.equal(sessionBusy(chat), true, "«свободна» было бы догадкой");
  const file = join(dir, "t.jsonl");
  writeFileSync(file, DONE);
  chat.transcript = readTranscript(file);
  assert.equal(sessionBusy(chat), false, "что знали");
}));

test("копия появилась при живом старом файле: её видно по времени папок, не чаще раза в десять секунд; между ними папки не трогают", () => withDir((dir) => {
  let clock = Date.now(), searches = 0;
  const { projectsRoot, put, age } = twoFolders(dir, () => clock);
  const old = put("a-old", DONE, 10);
  const find = createTranscriptFinder({ projectsRoot, clock: () => clock, search: (...args) => { searches++; return transcriptCopies(...args); } });
  assert.deepEqual([find(SESSION), searches], [old, 1]);
  const current = put("b-new", DONE + TOOL, 1);
  age(join(projectsRoot, "b-new"), 0);
  clock += 9_000;
  assert.deepEqual([find(SESSION), searches], [old, 1], "помнится");
  clock += 3_000;
  assert.deepEqual([find(SESSION), searches], [current, 2], "папка нового места записана — обход");
  // Оба файла известны: который пишут, видно сразу, без обхода.
  age(old, -1);
  assert.deepEqual([find(SESSION), searches], [old, 2]);
  age(old, 10);
  assert.deepEqual([find(SESSION), searches], [current, 2]);
}));

test("агент пишет в новую копию — он работает, а не «простаивает месяц»; новая занята — «работает», а не ответ старой", () => withDir((dir) => {
  const w = world(dir);
  writeFileSync(w.file, DONE);
  utimesSync(w.file, 1_700_000_000, 1_700_000_000);
  assert.equal(w.look().state, "idle");
  const copy = join(dir, "projects", "z", `${SESSION}.jsonl`);
  mkdirSync(dirname(copy));
  writeFileSync(copy, DONE + record("assistant", [{ type: "tool_use" }], { timestamp: "2026-12-31T10:00:00.000Z" }));
  w.restart();
  assert.deepEqual([w.look().state, w.look().lastMessageAt], ["working", Date.parse("2026-12-31T10:00:00.000Z")]);
  utimesSync(w.file, Date.now() / 1000 + 60, Date.now() / 1000 + 60);
  assert.equal(w.look().state, "idle", "пишут снова в прежний");
  utimesSync(w.file, 1_700_000_000, 1_700_000_000);
  w.busy = true;
  assert.equal(w.look().state, "working");
}));

test("файл, который время папки не сдвинул, находится не позже чем через минуту", () => withDir((dir) => {
  const projectsRoot = join(dir, "projects");
  const folder = join(projectsRoot, "p");
  const file = join(folder, `${SESSION}.jsonl`);
  mkdirSync(folder, { recursive: true });
  let clock = Date.now();
  const old = clock / 1000 - 3600;
  const find = createTranscriptFinder({ projectsRoot, clock: () => clock });
  utimesSync(folder, old, old);
  assert.equal(find(SESSION), null);
  writeFileSync(file, DONE);
  utimesSync(folder, old, old);
  clock += 56_000;
  assert.equal(find(SESSION), null);
  clock += 4_000;
  assert.equal(find(SESSION), file);
  // Часы перевели назад: «нет» из будущего не держится.
  rmSync(file);
  utimesSync(folder, old, old);
  clock += 4_000;
  assert.equal(find(SESSION), null);
  writeFileSync(file, DONE);
  utimesSync(folder, old, old);
  clock -= 600_000;
  assert.equal(find(SESSION), file);
}));

test("папка проекта по ссылке (junction) — такая же папка: разговор в ней находят все, кто его ищет", () => withDir((dir) => {
  const projectsRoot = join(dir, "projects");
  const target = join(dir, "elsewhere");
  for (const path of [projectsRoot, target, join(dir, "agent")]) mkdirSync(path);
  symlinkSync(target, join(projectsRoot, "p"), "junction");
  symlinkSync(join(dir, "gone"), join(projectsRoot, "broken"), "junction");
  writeFileSync(join(target, `${SESSION}.jsonl`), DONE);
  writeFileSync(join(dir, "agent", "session.id"), SESSION);
  const file = join(projectsRoot, "p", `${SESSION}.jsonl`);
  assert.equal(findTranscript(projectsRoot, SESSION), file);
  assert.equal(createTranscriptFinder({ projectsRoot })(SESSION), file);
  assert.equal(findSessionTranscript(projectsRoot, SESSION), file, "окно панели");
  assert.equal(resolveClaudeSession(join(dir, "agent"), { projectsRoot }).resume, true, "лаунчер продолжает разговор, а не начинает новый");
}));

test("сообщений в разговоре нет — время файла; служебные записи время сообщения не сдвигают", () => withDir((dir) => {
  const w = world(dir);
  writeFileSync(w.file, '{"type":"cost-state"}\n');
  assert.equal(w.look().lastMessageAt, statSync(w.file).mtimeMs);
  appendFileSync(w.file, DONE);
  const at = Date.parse("2026-12-01T10:00:00.000Z");
  assert.equal(w.look().lastMessageAt, at);
  appendFileSync(w.file, '{"type":"bridge-session"}\n');
  assert.equal(w.look().lastMessageAt, at);
  const status = sharedStatus(w.look(), { channel: true, now: w.now, sessionId: SESSION });
  assert.equal(status.lastActivity, new Date(at).toISOString(), "и это же лаунчер отдаёт службе");
}));

test("процесс запущен позже записи: ход прежнего процесса — не работа, обрыв — обрыв; смена процесса видна без чтения", () => withDir((dir) => {
  const w = world(dir);
  const at = Date.parse("2026-12-01T10:00:00.000Z");
  const state = (startedAt) => w.look({ startedAt }).state;
  writeFileSync(w.file, TOOL);
  assert.deepEqual([state(at - 1), state(at), state(null), state(undefined), state(0)], Array(5).fill("working"));
  w.taken();
  assert.deepEqual([state(at + 1), w.look({ startedAt: at + 1 }).lastMessageAt, state(at - 1), w.reads.length], ["idle", at, "working", 0]);
  appendFileSync(w.file, '{"type":"cost-state"}\n');
  assert.equal(state(at + 1), "idle", "служебная запись нового процесса ответа не меняет");
  appendFileSync(w.file, `${JSON.stringify({ type: "user", message: { content: "x" } })}\n`);
  assert.equal(state(at + 1), "working", "время записи неизвестно — ответ по ней");
  appendFileSync(w.file, record("assistant", [], { isApiErrorMessage: true, error: "server_error" }));
  assert.equal(state(at + 1), "api-stall", "обрыв будят и после перезапуска");
}));

test("транскрипт не открылся — исключение, а не «пусто»; команда limit отвечает кодом 1", () => withDir((dir) => {
  const cli = (path) => spawnSync(process.execPath, [join(REPO, "console-core", "transcript-activity.mjs"), "limit", path], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  const file = join(dir, "t.jsonl");
  assert.throws(() => tailLines(file, { maxBytes: 100, maxLines: 5 }));
  writeFileSync(file, DONE);
  // Занятый файл на Windows — в tests/Test-SupervisorParity.ps1: держать его закрытым для чтения Node не умеет.
  if (process.platform !== "win32" && process.getuid() !== 0) {
    chmodSync(file, 0);
    assert.throws(() => readTranscript(file), (error) => Boolean(error.code));
    assert.deepEqual([cli(file).status, cli(file).stdout], [1, ""]);
    chmodSync(file, 0o600);
  }
  assert.deepEqual([cli(file).status, cli(file).stdout], [0, "null\n"]);
  writeFileSync(file, record("assistant", [{ type: "text", text: "You've hit your limit" }], { isApiErrorMessage: true }) + '{"type":"cost-state"}\n'.repeat(40));
  assert.ok(JSON.parse(cli(file).stdout).at, "за служебными записями лимит виден");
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

test("помощники: пока работают — агент занят, хотя свой ход закончен; итог сдан и взят, завис, прежнего процесса — свободен", () => withDir((dir) => {
  const w = world(dir);
  const start = Date.now();
  w.now = start;
  const at = (type, content, ms, extra = {}) => record(type, content, { timestamp: new Date(ms).toISOString(), ...extra });
  const TOOL_USE = [{ type: "tool_use" }], TEXT = [{ type: "text", text: "x" }];
  const look = (after = 5000, startedAt = start - 3600_000) => { w.now += after; const { state, helpers } = w.look({ startedAt }); return helpers ? `${state} helpers` : state; };
  writeFileSync(w.file, at("assistant", TEXT, start - 600_000));
  assert.equal(look(0), "idle", "помощников не было");

  const folder = join(w.file.replace(/\.jsonl$/, ""), "subagents");
  const helper = join(folder, "agent-a1.jsonl");
  mkdirSync(folder, { recursive: true });
  writeFileSync(helper, at("assistant", TOOL_USE, start));
  assert.equal(look(), "working helpers", "появился — на ближайшем взгляде");
  assert.equal(w.look({ startedAt: start - 3600_000 }).lastMessageAt, start - 600_000, "время последнего сообщения — самого разговора");
  assert.equal(sharedStatus(w.look({ startedAt: start - 3600_000 }), { pid: 1, channel: true, now: w.now, sessionId: SESSION }).helpers, true);
  w.taken();
  for (let i = 0; i < 5; i++) look();
  assert.equal(w.reads.length, 0, "ничего не менялось — ничего не читается");
  assert.equal(look(0, start + 1), "idle", "помощник прежнего процесса кончился вместе с ним");

  appendFileSync(helper, at("user", [{ type: "tool_result", content: "ok" }], w.now, { toolEndsTurn: true }));
  assert.equal(look(), "working helpers", "сдал работу — сессия ещё не записала его итог");
  appendFileSync(w.file, at("user", "итог помощника", w.now));
  assert.equal(look(), "working", "свой ход");
  appendFileSync(w.file, at("assistant", TEXT, w.now));
  assert.equal(look(), "idle", "ответила — ждать нечего");

  const nested = join(folder, "workflows", "wf_1", "agent-b1.jsonl");
  mkdirSync(dirname(nested), { recursive: true });
  writeFileSync(nested, at("assistant", TOOL_USE, w.now));
  assert.equal(look(), "working helpers", "помощник сценария — в папке запуска");
  assert.equal(look(HELPER_QUIET_MS), "idle", "молчит дольше срока — завис");
  appendFileSync(nested, at("assistant", TOOL_USE, w.now));
  utimesSync(nested, w.now / 1000, w.now / 1000);
  assert.equal(look(60_000), "working helpers", "снова пишет — видно не позже чем через минуту");
  appendFileSync(nested, at("assistant", TEXT, w.now, { isApiErrorMessage: true, error: "server_error" }));
  utimesSync(nested, w.now / 1000, w.now / 1000);
  assert.equal(look(60_000), "idle", "оборван ошибкой API — не работает");
}));

test("журнал помощника занят и прежде не читан — агент занят; ввод принимает простаивающий и ждущий помощников", () => withDir((dir) => {
  const w = world(dir);
  w.now = Date.now();
  writeFileSync(w.file, record("assistant", [{ type: "text", text: "x" }]));
  assert.equal(w.look().state, "idle");
  const folder = join(w.file.replace(/\.jsonl$/, ""), "subagents");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "agent-a1.jsonl"), DONE);
  w.busy = true;
  w.now += 5000;
  assert.equal(w.look().state, "working");
  w.busy = false;
  w.now += 5000;
  assert.equal(w.look().state, "idle", "прочитан: давно закончил");
  assert.deepEqual([{ state: "idle" }, { state: "working", helpers: true }, { state: "working" }, { state: "limit", helpers: false }].map(takesInput), [true, true, false, false]);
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

test("выдержка канала и окна поиска в транскрипте — те же, что у PowerShell", () => {
  const ps = (name) => readFileSync(join(REPO, "panel", name), "utf8");
  assert.match(ps("agent-status.ps1"), new RegExp(`function Test-ChannelLossConfirmed\\(.*\\[int\\]\\$GraceSeconds = ${CHANNEL_LOSS_MS / 1000}\\)`));
  assert.match(ps("agent-activity.ps1"), new RegExp(`\\$transcriptWindows = @\\(${SEARCH_WINDOWS.join(", ")}\\)`));
  assert.match(ps("agent-activity.ps1"), new RegExp(`\\$transcriptPrintBytes = ${PRINT_BYTES}\\b`));
});
