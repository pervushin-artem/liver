// Решатель службы Windows (console-core/service/windows-decide.mjs, windows-part.mjs): память между
// запросами, разница снимка, решения (сон, подъём, расписание, таймеры), обмен строками и доказательство,
// что он ничего не меняет. Равенство строк с супервизором — tests/Test-SupervisorParity.ps1 (настоящий
// решатель на золотых наборах), обмен со стороны супервизора — tests/Test-SupervisorShadow.ps1.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { launcherScript } from "../console-core/agent-launchers.mjs";
import { readShadow, shadowPath } from "../console-core/shadow-report.mjs";
import { BACKOFF_MINUTES } from "../console-core/service/restart-policy.mjs";
import { IDLE_MS } from "../console-core/service/sleep.mjs";
import { createWindowsDecider } from "../console-core/service/windows-decide.mjs";
import { answerLine } from "../console-core/service/windows-part.mjs";
import { exited, removeTestDir } from "./helpers/cleanup.mjs";

const TESTS = dirname(fileURLToPath(import.meta.url));
const PART = join(TESTS, "..", "console-core", "service", "windows-part.mjs");
const GUARD = pathToFileURL(join(TESTS, "fixtures", "no-network.mjs")).href;
const MINUTE = 60_000;
const SESSION = "00000000-0000-4000-8000-000000000001";
const KEY = "claude:a";

/** Мир с агентом Claude общего режима «a» (снимок — его живые процессы) и лежащим секретарём «s». */
function withWorld(run) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "windows-part-")));
  const now = Date.now();
  const env = {
    USERPROFILE: root, HOME: root, AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(root, "secretary"),
  };
  const put = (path, content) => { const file = join(root, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content)); return file; };
  const line = (type, content, minutesAgo) => `${JSON.stringify({ type, timestamp: new Date(now - minutesAgo * MINUTE).toISOString(), message: { content } })}\n`;
  const started = now - 600 * MINUTE;
  const w = {
    root, env, now, started, put, line,
    transcript: join(root, ".claude", "projects", "p", `${SESSION}.jsonl`),
    live: [
      [100, 1, started, "powershell.exe", `"powershell.exe" -NoProfile -File "${launcherScript("claude")}" -AgentId a`],
      [101, 100, started, "claude.exe", '"claude.exe"'],
      [102, 101, started, "bun.exe", '"bun.exe" run'],
    ],
    request: (extra = {}) => ({ v: 1, id: 1, at: now, sleepEnabled: true, processes: { all: w.live }, agents: {}, ...extra }),
    row: (answer, key = KEY) => answer.rows.find((row) => row.key === key),
  };
  for (const dir of ["home", "claude", "codex", "secretary"]) mkdirSync(join(root, dir), { recursive: true });
  put("home/config.json", { version: 1, projects: [{ id: "p", workDir: root }], agents: [{ id: "a", engine: "claude", project: "p", purpose: "t" }] });
  put("claude/a/.env", "TELEGRAM_BOT_TOKEN=123456:part\n");
  put("claude/a/session.id", SESSION);
  put("claude/a/bot.pid", "102");
  put(`.claude/projects/p/${SESSION}.jsonl`, line("assistant", [{ type: "text", text: "готово" }], 10));
  put("secretary/s/secretary.json", { token: "123456:part", draftMode: true });
  return Promise.resolve(run(w)).finally(() => removeTestDir(root));
}

/** Файлы мира: содержимое и время записи каждого, папки — тоже. */
function tree(dir, prefix = "") {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((entry) => {
    const path = join(dir, entry.name);
    const name = `${prefix}${entry.name}`;
    return [[name, statSync(path).mtimeMs, entry.isDirectory() ? "" : readFileSync(path, "utf8")], ...(entry.isDirectory() ? tree(path, `${name}/`) : [])];
  });
}

const cron = (w) => w.line("assistant", [{ type: "tool_use", id: "toolu_C", name: "CronCreate", input: { cron: "* * * * *", prompt: "Проверка", recurring: true } }], 700)
  + w.line("user", [{ type: "tool_result", tool_use_id: "toolu_C", content: "Scheduled recurring task 9f01ab22 (* * * * *)." }], 700);

test("снимок — разницей: живой агент остаётся живым без новых строк и ложится, когда его процессы ушли", () => withWorld((w) => {
  const decider = createWindowsDecider({ env: w.env });
  const first = w.row(decider.pass(w.request()));
  assert.deepEqual([first.state, first.pid, first.copies, first.channel], ["idle", 101, 1, true]);
  assert.equal(w.row(decider.pass(w.request({ processes: { add: [], gone: [] } }))).pid, 101);
  const down = w.row(decider.pass(w.request({ processes: { add: [], gone: [100, 101, 102] } })));
  assert.deepEqual([down.state, down.pid, down.sleepAt], ["sleeping", 0, undefined]);
  assert.equal(w.row(decider.pass(w.request({ processes: { add: w.live, gone: [] } }))).pid, 101, "поднят снова");
}));

test("факты супервизора: ручной запуск, свой недавний запуск, сбой пробы, выключенный сон", () => withWorld((w) => {
  const state = (facts, extra) => w.row(createWindowsDecider({ env: w.env }).pass(w.request({ processes: { all: [] }, agents: { [KEY]: facts }, ...extra }))).state;
  assert.deepEqual([state({ manual: true }), state({ launching: true }), state({ probeFailed: true }), state({}), state({}, { sleepEnabled: false })],
    ["manual", "starting", "sleep-probe-failed", "sleeping", "closed"]);
}));

test("сон: срок — от последнего хода; новому решателю отсчёт передаёт супервизор; занятый на сроке — отсчёт заново", () => withWorld((w) => {
  const sleepAt = (extra) => w.row(createWindowsDecider({ env: w.env }).pass(w.request(extra))).sleepAt;
  assert.equal(sleepAt(), w.now - 10 * MINUTE + IDLE_MS);
  const since = w.now - 5 * MINUTE;
  assert.equal(sleepAt({ memory: { [KEY]: { idleSince: since, startedAt: w.started } } }), since + IDLE_MS, "отсчёт супервизора продолжен");

  const due = { memory: { [KEY]: { idleSince: w.now - IDLE_MS, startedAt: w.started } } };
  assert.equal(w.row(createWindowsDecider({ env: w.env }).pass(w.request(due))).work, undefined, "свободный на сроке");
  const busy = w.row(createWindowsDecider({ env: w.env }).pass(w.request({ ...due, processes: { all: [...w.live, [103, 101, w.now - 10 * MINUTE, "python.exe", "python job.py"]] } })));
  assert.deepEqual([busy.work, busy.sleepAt], ["background", w.now + IDLE_MS], "фоновая работа — отсчёт заново");
}));

test("молчание канала: отсчёт супервизора продолжается, а без него начинается", () => withWorld((w) => {
  const lost = { processes: { all: w.live.slice(0, 2) } };
  assert.equal(w.row(createWindowsDecider({ env: w.env }).pass(w.request(lost))).state, "idle", "пропал только что");
  const known = w.row(createWindowsDecider({ env: w.env }).pass(w.request({ ...lost, memory: { [KEY]: { lostSince: w.now - 5 * MINUTE } } })));
  assert.ok(["no-channel", "trust-prompt"].includes(known.state), known.state);
}));

test("упавший секретарь: срок подъёма растёт с попытками супервизора; остановленный человеком — в резерве", () => withWorld((w) => {
  const decider = createWindowsDecider({ env: w.env });
  const at = (minutes, extra) => w.row(decider.pass(w.request({ at: w.now + minutes * MINUTE, ...extra })), "secretary:s");
  const first = at(0);
  assert.deepEqual([first.state, first.restartAt], ["crashed", w.now + BACKOFF_MINUTES[0] * MINUTE]);
  const tried = at(2, { done: [{ do: "restart", key: "secretary:s", at: w.now + 2 * MINUTE }] });
  assert.equal(tried.restartAt, w.now + (2 + BACKOFF_MINUTES[1]) * MINUTE, "не ожил — следующая выдержка");
  w.put("secretary/s/operator-stop.json", { by: "operator" });
  assert.deepEqual([at(3).state, at(3).restartAt], ["reserve", undefined]);
}));

test("расписание: подошедшее задание — по строкам прошлого прохода; уже отправленное — в ran", () => withWorld((w) => {
  writeFileSync(w.transcript, cron(w) + w.line("assistant", [{ type: "text", text: "готово" }], 10));
  const decider = createWindowsDecider({ env: w.env });
  const schedule = { at: w.now, timeZone: "UTC" };
  assert.equal(decider.pass(w.request({ schedule })).schedule, undefined, "прошлого прохода не было — и решать не по чему");
  assert.deepEqual(decider.pass(w.request({ schedule })).schedule, [{ key: KEY, due: ["toolu_C"], ran: [] }]);
  assert.equal(decider.pass(w.request()).schedule, null, "не спрашивали");
  w.put("claude/a/panel-schedule.json", { version: 1, jobs: [{ Id: "toolu_C", Cron: "* * * * *", Recurring: true, Prompt: "Проверка", CreatedAt: new Date(w.now - 700 * MINUTE).toISOString(), LastRunAt: new Date(w.now + 1000).toISOString(), DueAt: "", Kind: "", Origin: "" }] });
  assert.deepEqual(decider.pass(w.request({ schedule })).schedule?.[0]?.ran, ["toolu_C"]);
}));

test("таймеры: просьбу живого снять, лежащего поднять; набранное отметить; набрать — только простаивающему", () => withWorld((w) => {
  const timers = { requests: ["a", "нет-такого"], stale: [{ agent: "a", typed: true, waiting: true }] };
  const decider = createWindowsDecider({ env: w.env });
  decider.pass(w.request());
  assert.deepEqual(decider.pass(w.request({ timers })).timers,
    [{ agent: "a", do: "clear" }, { agent: "нет-такого", do: "clear" }, { agent: "a", do: "mark" }, { agent: "a", do: "inject" }]);
  decider.pass(w.request({ processes: { all: [] } }));
  assert.deepEqual(decider.pass(w.request({ timers })).timers, [{ agent: "a", do: "start" }, { agent: "нет-такого", do: "clear" }, { agent: "a", do: "mark" }]);
}));

test("усыплённый супервизором: занят ли был — сказано", () => withWorld((w) => {
  const decider = createWindowsDecider({ env: w.env });
  decider.pass(w.request());
  const done = [{ do: "sleep", key: KEY, at: w.now }];
  assert.deepEqual(decider.pass(w.request({ done })).slept, [{ key: KEY, work: null }]);
  const busy = { all: [...w.live, [103, 101, w.now - 10 * MINUTE, "python.exe", "python job.py"]] };
  decider.pass(w.request({ processes: busy }));
  assert.deepEqual(decider.pass(w.request({ processes: busy, done })).slept, [{ key: KEY, work: "background" }]);
}));

test("сбой прохода — ответ с видом ошибки, без её текста; следующая строка отвечает", () => withWorld((w) => {
  const decider = createWindowsDecider({ env: w.env });
  const bad = JSON.parse(answerLine(decider, JSON.stringify({ v: 1, id: 7, at: w.now })));
  assert.deepEqual([bad.id, bad.error, typeof bad.ms], [7, "TypeError", "number"]);
  assert.equal(w.row(JSON.parse(answerLine(decider, `\uFEFF${JSON.stringify(w.request({ id: 8 }))}`))).pid, 101);
}));

/** Решатель процессом — с тем же запретом, что ставит супервизор, и со сторожем сети. */
function startPart(w) {
  const child = spawn(process.execPath, ["--no-warnings", "--permission", "--allow-fs-read=*", "--import", GUARD, PART], { env: { ...process.env, ...w.env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const errors = [];
  child.stderr.setEncoding("utf8").on("data", (text) => errors.push(text));
  child.stdout.setEncoding("utf8");
  let buffer = "";
  const waiting = [];
  child.stdout.on("data", (text) => {
    buffer += text;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) { waiting.shift()?.resolve(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1); }
  });
  child.on("exit", (code) => { for (const { reject } of waiting.splice(0)) reject(new Error(`exit ${code}: ${errors.join("")}`)); });
  const ask = (request) => new Promise((resolve, reject) => { waiting.push({ resolve, reject }); child.stdin.write(`${JSON.stringify(request)}\n`); });
  return { child, ask, errors };
}

test("ничего не меняет: под запретом записи, запуска программ и сети отвечает на всё, и файлы те же до байта", { timeout: 120_000 }, () => withWorld(async (w) => {
  writeFileSync(w.transcript, cron(w) + w.line("assistant", [{ type: "text", text: "готово" }], 40));
  w.put("home/timers/inbox/a/1.json", { id: "e1", agent: "a", prompt: "x" });
  w.put("claude/a/chats/dm-1/queue/1.json", {});
  const old = (w.now - 60 * MINUTE) / 1000;
  for (const [name] of tree(w.root)) utimesSync(join(w.root, name), old, old);
  const before = tree(w.root);
  const part = startPart(w);
  const extra = { schedule: { at: w.now, timeZone: "UTC" }, timers: { requests: ["a"], stale: [{ agent: "a", typed: true, waiting: true }] }, done: [{ do: "sleep", key: KEY, at: w.now }, { do: "restart", key: "secretary:s", at: w.now }] };
  await part.ask(w.request());
  const answer = await part.ask(w.request({ id: 2, ...extra }));
  await part.ask(w.request({ id: 3, processes: { add: [], gone: [100, 101, 102] }, ...extra }));
  assert.deepEqual([answer.id, answer.error, answer.rows.map((row) => row.error)], [2, undefined, [undefined, undefined]]);
  assert.deepEqual(answer.schedule[0].due, ["toolu_C"], "расписание посчитано, а копии на диске нет");
  assert.equal(answer.timers.length, 3);
  part.child.stdin.end();
  assert.equal((await exited(part.child)).code, 0, "stdin закрыт — вышел сам");
  assert.equal(part.errors.join(""), "");
  assert.deepEqual(tree(w.root), before);
}));

test("запрет настоящий: запись, запуск программы и сеть под теми же ключами не проходят", () => withWorld((w) => {
  const attempt = (code) => spawnSync(process.execPath, ["--no-warnings", "--permission", "--allow-fs-read=*", "--import", GUARD, "--input-type=module", "-e", code], { cwd: w.root, encoding: "utf8", windowsHide: true, env: { ...process.env, ...w.env } });
  assert.match(attempt('import { writeFileSync } from "node:fs"; writeFileSync("x", "x");').stderr, /ERR_ACCESS_DENIED/);
  assert.match(attempt('import { spawnSync } from "node:child_process"; spawnSync("node");').stderr, /ERR_ACCESS_DENIED/);
  assert.equal(attempt('import net from "node:net"; net.connect(1, "127.0.0.1");').status, 3);
  assert.equal(attempt('fetch("http://127.0.0.1:1");').status, 3);
}));

test("отчёт сверки: нет файла — null; незнакомый вид — other; негодные числа — нули", () => withWorld((w) => {
  assert.equal(readShadow(w.env), null);
  mkdirSync(dirname(shadowPath(w.env)), { recursive: true });
  writeFileSync(shadowPath(w.env), JSON.stringify({ version: 1, since: "2026-12-30T10:00:00Z", writtenAt: "нет", passes: 5, part: { running: true, passMs: 3.5, memoryMb: 50 },
    differences: [{ kind: "wake", count: 2, open: 1, lastAt: "2026-12-30T11:00:00Z", agent: KEY, supervisor: "sleeping", part: "work" }, { kind: "новый", count: 1 }, { kind: "pid", count: -1 }] }));
  const report = readShadow(w.env);
  assert.deepEqual([report.since, report.writtenAt, report.passes, report.part], ["2026-12-30T10:00:00.000Z", null, 5, { running: true, passMs: 3.5, memoryMb: 50 }]);
  assert.deepEqual(report.differences.map((d) => [d.kind, d.count, d.open]), [["wake", 2, 1], ["other", 1, 0]]);
  rmSync(shadowPath(w.env));
}));
