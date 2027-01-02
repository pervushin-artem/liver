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
import { readShadow } from "../console-core/shadow-report.mjs";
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

test("строки супервизора по ответу: процессы, роутер и помощники — только когда он просит; токен моста — с его слов", () => withWorld((w) => {
  const row = (extra) => w.row(createWindowsDecider({ env: w.env }).pass(w.request(extra)));
  const plain = row();
  assert.deepEqual([plain.pids, plain.router, plain.helpers], [undefined, undefined, undefined]);
  const { pids, router, helpers, ...same } = row({ forRows: true });
  assert.deepEqual([pids, router, helpers], [[101], false, false]);
  assert.deepEqual(same, plain, "остальное — то же");
  assert.equal(row({ processes: { all: [] }, agents: { [KEY]: { noToken: true } } }).state, "need-token");
}));

test("сон: срок — от последнего хода; новому решателю отсчёт передаёт супервизор; занятый на сроке — отсчёт заново", () => withWorld((w) => {
  const sleepAt = (extra) => w.row(createWindowsDecider({ env: w.env }).pass(w.request(extra))).sleepAt;
  assert.equal(sleepAt(), w.now - 10 * MINUTE + IDLE_MS);
  const since = w.now - 5 * MINUTE;
  assert.equal(sleepAt({ memory: { [KEY]: { idleSince: since, startedAt: w.started } } }), since + IDLE_MS, "отсчёт супервизора продолжен");

  const due = { memory: { [KEY]: { idleSince: w.now - IDLE_MS, startedAt: w.started } } };
  assert.equal(w.row(createWindowsDecider({ env: w.env }).pass(w.request(due))).sleepAt, w.now, "свободный на сроке");
  const busy = w.row(createWindowsDecider({ env: w.env }).pass(w.request({ ...due, processes: { all: [...w.live, [103, 101, w.now - 10 * MINUTE, "python.exe", "python job.py"]] } })));
  assert.equal(busy.sleepAt, w.now + IDLE_MS, "фоновая работа — отсчёт заново");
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

test("лежащий с принятой работой: остановленный человеком лежит; поднятый и снова лёгший — «упал» со сроком, после предела — «ПАДАЕТ»; решение человека счёт обнуляет", () => withWorld((w) => {
  const decider = createWindowsDecider({ env: w.env });
  const at = (minutes, extra) => w.row(decider.pass(w.request({ at: w.now + minutes * MINUTE, processes: { all: [] }, ...extra })));
  const raise = (minutes) => at(minutes, { done: [{ do: "restart", key: KEY, at: w.now + minutes * MINUTE }], agents: { [KEY]: { launching: true } } });
  w.put("home/timers/inbox/a/1.json", { id: "e1", agent: "a", prompt: "x" });
  assert.deepEqual([at(0).state, at(0).wake], ["sleeping", "work"]);
  w.put("claude/a/operator-stop.json", { stoppedAt: new Date(w.now).toISOString(), by: "operator" });
  assert.deepEqual([at(1).state, at(1).wake], ["sleeping", undefined]);
  rmSync(join(w.root, "claude", "a", "operator-stop.json"));
  assert.equal(raise(2).state, "starting");
  const fallen = at(5);
  assert.deepEqual([fallen.state, fallen.wake, fallen.restartAt], ["crashed", undefined, w.now + (5 + BACKOFF_MINUTES[1]) * MINUTE]);
  assert.equal(at(5 + BACKOFF_MINUTES[1]).wake, "work", "выдержка вышла");
  raise(11); at(14); raise(30);
  assert.equal(at(33).state, "crash-loop");
  assert.deepEqual([at(92).state, at(92).wake, at(92).restartAt], ["crash-loop", undefined, w.now + 93 * MINUTE], "редкая попытка — через час");
  assert.deepEqual([at(93).state, at(93).wake], ["crash-loop", "work"]);
  raise(93);
  assert.equal(at(95).restartAt, w.now + (95 + 120) * MINUTE, "не ожил — следующая через два");
  const reset = at(201, { done: [{ do: "reset", key: KEY, at: w.now + 201 * MINUTE }] });
  assert.deepEqual([reset.state, reset.wake], ["sleeping", "work"]);
}));

test("поднятый ради сообщения, без принятой работы: падения засчитаны, сам не поднимается; за час без подъёмов счёт забыт", () => withWorld((w) => {
  const decider = createWindowsDecider({ env: w.env });
  const at = (minutes, extra) => w.row(decider.pass(w.request({ at: w.now + minutes * MINUTE, processes: { all: [] }, ...extra })));
  const raise = (minutes) => at(minutes, { done: [{ do: "message", key: KEY, at: w.now + minutes * MINUTE }], agents: { [KEY]: { launching: true } } });
  assert.equal(raise(0).state, "starting");
  const fallen = at(3);
  assert.deepEqual([fallen.state, fallen.wake, fallen.restartAt], ["crashed", undefined, w.now + (3 + BACKOFF_MINUTES[1]) * MINUTE]);
  assert.deepEqual([at(59).state, at(59).wake], ["crashed", undefined]);
  assert.equal(at(61).state, "sleeping", "за час больше не поднимали");
  raise(100); at(103); raise(110); at(113); raise(130);
  assert.equal(at(133).state, "crash-loop");
  assert.deepEqual([at(300).state, at(300).wake], ["crash-loop", undefined], "сдавшийся не забыт, но сам не поднимается");
  assert.equal(at(301, { done: [{ do: "reset", key: KEY, at: w.now + 301 * MINUTE }] }).state, "sleeping");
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

test("усыплённый супервизором: верно ли — по проходу до остановки и с первого раза, хотя процесса уже нет", () => withWorld((w) => {
  /** Проход с отсчётом простоя since, потом супервизор усыпил агента, и в новом снимке его нет. */
  const slept = ({ since, processes = w.live, before = () => {}, after = () => {} }) => {
    before();
    const decider = createWindowsDecider({ env: w.env });
    decider.pass(w.request({ processes: { all: processes }, memory: { [KEY]: { idleSince: since, startedAt: w.started } } }));
    after();
    return decider.pass(w.request({ at: w.now + 4000, processes: { add: [], gone: processes.map(([pid]) => pid) }, done: [{ do: "sleep", key: KEY, at: w.now + 3000 }] })).slept;
  };
  const due = w.now + 3000 - IDLE_MS; // срок — между проходами
  assert.deepEqual(slept({ since: due }), [{ key: KEY, work: null }], "пора и свободен");
  assert.deepEqual(slept({ since: due, processes: [...w.live, [103, 101, w.now - 10 * MINUTE, "python.exe", "python job.py"]] }), [{ key: KEY, work: "background" }]);
  const letter = join(w.root, "home", "timers", "inbox", "a", "1.json");
  assert.deepEqual(slept({ since: due, before: () => w.put("home/timers/inbox/a/1.json", { id: "e1", agent: "a", prompt: "x" }), after: () => rmSync(letter) }), [{ key: KEY, work: "pending" }], "работа была до остановки");
  assert.deepEqual(slept({ since: due, after: () => w.put("home/timers/inbox/a/1.json", { id: "e1", agent: "a", prompt: "x" }) }), [{ key: KEY, work: null }], "пришла после — не ошибка");
  rmSync(letter);
  assert.deepEqual(slept({ since: w.now - 10 * MINUTE }), [{ key: KEY, work: "early" }], "ещё не пора");
}));

test("новая сессия: о транскрипте узнают на том же проходе, хотя прежде его не было", () => withWorld((w) => {
  const decider = createWindowsDecider({ env: w.env });
  const next = SESSION.replace(/1$/, "2");
  w.put("claude/a/session.id", next);
  assert.equal(w.row(decider.pass(w.request())).lastActivity, null);
  w.put(`.claude/projects/p/${next}.jsonl`, w.line("assistant", [{ type: "text", text: "готово" }], 3));
  assert.equal(w.row(decider.pass(w.request())).lastActivity, w.now - 3 * MINUTE);
}));

test("сбой прохода — ответ с видом ошибки, без её текста; следующая строка отвечает", () => withWorld((w) => {
  const decider = createWindowsDecider({ env: w.env });
  const bad = JSON.parse(answerLine(decider, JSON.stringify({ v: 1, id: 7, at: w.now })));
  assert.deepEqual([bad.v, bad.id, bad.error, typeof bad.ms], [1, 7, "TypeError", "number"]);
  const newer = JSON.parse(answerLine(decider, JSON.stringify(w.request({ v: 2, id: 9 }))));
  assert.deepEqual([newer.v, newer.id, newer.error, newer.rows], [1, 9, "PROTOCOL", undefined], "другая версия обмена — отказ, а не решения");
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

test("отчёт сверки: нет файла — null; незнакомый вид — other; негодные числа — нули; доля сверенных — с порогом", () => withWorld((w) => {
  assert.equal(readShadow(w.env), null);
  const saved = { version: 1, since: "2026-12-30T10:00:00Z", writtenAt: "нет", passes: 5, part: { running: true, passMs: 3.5, memoryMb: 50 },
    faults: [{ reason: "timeout", count: 2, lastAt: "2026-12-30T11:00:00Z" }, { reason: "x", count: 0 }],
    differences: [{ kind: "wake", count: 2, open: 1, lastAt: "2026-12-30T11:00:00Z", agent: KEY, supervisor: "sleeping", part: "work" }, { kind: "новый", count: 1 }, { kind: "pid", count: -1 }] };
  const read = (extra) => { w.put("home/runtime/shadow.json", { ...saved, ...extra }); return readShadow(w.env); };
  const report = read();
  assert.deepEqual([report.since, report.writtenAt, report.passes, report.part], ["2026-12-30T10:00:00.000Z", null, 5, { passMs: 3.5, memoryMb: 50 }]);
  assert.deepEqual(report.differences.map((d) => [d.kind, d.count, d.open]), [["wake", 2, 1], ["other", 1, 0]]);
  assert.deepEqual(report.faults, [{ reason: "timeout", count: 2, lastAt: "2026-12-30T11:00:00.000Z" }]);
  assert.deepEqual([read({ passes: 99, missed: 1 }), read({ passes: 98, missed: 2 }), read({ passes: 0 })].map((r) => [r.missed, r.trusted]), [[1, true], [2, false], [0, null]]);
}));

test("идёт ли сверка сейчас: о мёртвом супервизоре, выключенной сверке и старом отчёте сказано прямо", () => withWorld((w) => {
  const iso = (secondsAgo) => new Date(w.now - secondsAgo * 1000).toISOString();
  const state = ({ alive = true, ...shadow }) => {
    w.put("home/runtime/status.json", { version: 1, supervisor: { pid: 4242, mode: "headless", startedAt: iso(600) }, writtenAt: iso(1), agents: [] });
    w.put("home/runtime/shadow.json", { version: 1, enabled: true, writtenAt: iso(10), passes: 5, part: { running: true }, differences: [], ...shadow });
    return readShadow(w.env, { now: w.now, isAlive: () => alive }).state;
  };
  assert.deepEqual([state({}), state({ part: { running: false } }), state({ writtenAt: iso(600) }), state({ writtenAt: "нет" }), state({ alive: false }), state({ enabled: false, writtenAt: iso(86_400) }), state({ enabled: false, alive: false })],
    ["running", "paused", "stale", "stale", "stopped", "off", "stopped"]);
  rmSync(join(w.root, "home", "runtime", "status.json"));
  assert.equal(readShadow(w.env, { now: w.now }).state, "stopped", "снимка супервизора нет");
}));
