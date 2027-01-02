// Таймеры панели (console-core/timers.mjs, timer-listener.mjs) — проверки исполнением
// на временных каталогах. Живое состояние не трогается: все пути идут через
// AGENT_CONSOLE_* во временную папку, «сессия Claude» — подставной процесс node.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { agentCodeFile, currentCodeStamp } from "../console-core/agent-code.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { LISTENER_NODE_FLAGS } from "../console-core/timer-listener-flags.mjs";
import { createTimerBridge } from "../claude-router/timer-bridge.mjs";

import {
  addTimer, computeNext, deleteTimer, fireNow, inboxDir, listStartRequests, listTimers, listenerFile, loadTimers, markDelivered,
  parseEvery, readHistory, readInbox, chatsOfEvents, staleEvents, tick, timersFile, updateTimer, verifyEvent, writePanelState,
  agentKey, failPending, readDayRuns, claimDaemon, heartbeat, saveTimers, readDaemon, readListener, stopDaemon, timerEnded,
  claimConsole, consoleState, markConsoleTyped, releaseConsole, takeEvents,
} from "../console-core/timers.mjs";
import { beatFresh } from "../console-core/timers-base.mjs";
import { CONSOLE_CLAIM_MS, markConsoleUnclear } from "../console-core/timers-console.mjs";
import { signEvent } from "../console-core/timers-events.mjs";
import { DELIVERY_GIVE_UP_MS, adapters } from "../console-core/timers-fire.mjs";
import { dayRuns, localDay } from "../console-core/timers-day.mjs";
import { daemonFile, panelStateFile } from "../console-core/timers-store.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(root, "console-core", "timers.mjs");
const LISTENER = join(root, "console-core", "timer-listener.mjs");
const OPERATOR = { kind: "operator" };
const asAgent = (id) => ({ kind: "agent", agentId: id });
const T0 = new Date("2026-10-31T09:00:00.000Z");
const minutes = (n) => n * 60_000;
const at = (ms) => new Date(T0.getTime() + ms);

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "ac-timers-"));
  const env = {
    ...process.env,
    AGENT_CONSOLE_HOME: join(dir, "home"),
    AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "channels"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"),
    USERPROFILE: dir,
  };
  delete env.AGENT_CONSOLE_AGENT_ID;
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1,
    projects: [{ id: "alpha", name: "A", workDir: join(dir, "w", "alpha") }, { id: "beta", name: "B", workDir: join(dir, "w", "beta") }],
    agents: [
      { id: "mail", engine: "claude", project: "alpha", purpose: "Почта" },
      { id: "other", engine: "claude", project: "beta", purpose: "Другой" },
      { id: "off", engine: "claude", project: "alpha", purpose: "Выключен", enabled: false },
    ],
  }));
  for (const id of ["mail", "other", "off"]) mkdirSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, id), { recursive: true });
  return { dir, env, done: () => removeTestDir(dir) };
}

/** Делает агента «на связи со слушателем»: процесс-слушатель и сессия — этот тест. */
function fakeListening(env, agentId, { beat = true } = {}) {
  mkdirSync(dirname(listenerFile(agentId, env)), { recursive: true });
  writeFileSync(listenerFile(agentId, env), JSON.stringify({ pid: process.pid, claudePid: process.pid, startedAt: T0.toISOString(), ...(beat ? { beat: true } : {}) }));
}

const hourly = (agent = "mail", extra = {}) => ({ agent, schedule: { kind: "interval", everyMinutes: 60 }, prompt: "Проверь почту и доложи", title: "Почта", ...extra });

test("интервалы и сроки: разбор, выравнивание по сетке, cron строго после", () => {
  assert.equal(parseEvery("90"), 90);
  assert.equal(parseEvery("1h30m"), 90);
  assert.equal(parseEvery("2h"), 120);
  assert.equal(parseEvery("1d"), 1440);
  assert.equal(parseEvery("45 мин"), 45);
  assert.throws(() => parseEvery("часто"), /не понял/);
  const schedule = { kind: "interval", everyMinutes: 60, anchor: T0.toISOString() };
  assert.equal(computeNext(schedule, T0).toISOString(), at(minutes(60)).toISOString());
  assert.equal(computeNext(schedule, at(minutes(330))).toISOString(), at(minutes(360)).toISOString(), "сетка от якоря, а не от «сейчас»");
  assert.equal(computeNext(schedule, at(-minutes(5))).toISOString(), T0.toISOString(), "до якоря — сам якорь");
  const cron = { kind: "cron", expression: "0 * * * *", timeZone: "UTC" };
  assert.equal(computeNext(cron, T0).toISOString(), at(minutes(60)).toISOString());
});

test("таймер переживает перезапуск: его видит новый процесс, бессрочный по умолчанию", () => {
  const s = sandbox();
  try {
    const timer = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    assert.equal(timer.until, null, "бессрочный");
    assert.equal(timer.nextFireAt, at(minutes(60)).toISOString(), "первый срок — через интервал, а не сразу");
    const listed = spawnSync(process.execPath, [CLI, "list", "--json"], { windowsHide: true, env: s.env, encoding: "utf8" });
    assert.equal(listed.status, 0, listed.stderr);
    const timers = JSON.parse(listed.stdout).timers;
    assert.equal(timers.length, 1);
    assert.equal(timers[0].prompt, "Проверь почту и доложи", "кириллица целиком");
    // Год спустя таймер на месте и по-прежнему срабатывает — срока жизни нет.
    fakeListening(s.env, "mail");
    const later = new Date(T0.getTime() + 365 * 24 * 3600_000);
    assert.deepEqual(tick({ env: s.env, now: later }).fired, [timer.id]);
    assert.equal(loadTimers(s.env).timers.length, 1);
  } finally { s.done(); }
});

test("догон после простоя: пропущенные часы дают ОДНО срабатывание, следующий срок — по сетке", () => {
  const s = sandbox();
  try {
    const timer = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    fakeListening(s.env, "mail");
    const wake = at(minutes(5 * 60 + 30));     // компьютер был выключен 5,5 часа
    assert.deepEqual(tick({ env: s.env, now: wake }).fired, [timer.id]);
    assert.equal(readInbox("mail", s.env).length, 1, "одно событие, а не пять");
    const stored = loadTimers(s.env).timers[0];
    assert.equal(stored.nextFireAt, at(minutes(6 * 60)).toISOString());
    assert.equal(stored.lastResult.scheduledFor, at(minutes(60)).toISOString(), "в записи — какой срок догнали");
    assert.deepEqual(tick({ env: s.env, now: wake }).fired, [], "повторный тик в ту же минуту ничего не делает");
  } finally { s.done(); }
});

test("нет дубля: два планировщика одновременно дают ровно одно событие", async () => {
  const s = sandbox();
  try {
    const timer = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    // Срок уже прошёл: оба процесса увидят просроченный таймер.
    const data = loadTimers(s.env);
    data.timers[0].nextFireAt = at(-minutes(1)).toISOString();
    writeFileSync(timersFile(s.env), JSON.stringify(data));
    fakeListening(s.env, "mail");
    const run = () => new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, "tick", "--json"], { windowsHide: true, env: s.env });
      let out = "";
      child.stdout.on("data", (c) => { out += c; });
      child.on("close", (code) => resolve({ code, out }));
    });
    const results = await Promise.all([run(), run(), run()]);
    for (const r of results) assert.equal(r.code, 0);
    const fired = results.flatMap((r) => JSON.parse(r.out).fired);
    assert.deepEqual(fired, [timer.id], "сработал один из трёх");
    assert.equal(readInbox("mail", s.env).length, 1);
  } finally { s.done(); }
});

test("агент не запущен: skip — видно «пропущено», start — событие и просьба поднять, спящий — поднять", () => {
  const s = sandbox();
  try {
    const skip = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    const start = addTimer(hourly("other", { whenOffline: "start" }), { env: s.env, caller: OPERATOR, now: T0 });
    const summary = tick({ env: s.env, now: at(minutes(61)) });
    assert.deepEqual(summary.skipped, [skip.id]);
    assert.deepEqual(summary.fired, [start.id]);
    const stored = Object.fromEntries(loadTimers(s.env).timers.map((t) => [t.id, t]));
    assert.equal(stored[skip.id].lastResult.status, "skipped");
    assert.equal(stored[skip.id].lastResult.detail, "агент был выключен");
    assert.equal(readInbox("mail", s.env).length, 0);
    assert.equal(stored[start.id].lastResult.status, "queued");
    assert.deepEqual(listStartRequests(s.env).map((r) => r.agent), ["other"]);

    // Спящий (выключен режимом сна) — не «закрыт»: его поднимают и при skip.
    writePanelState({ sleeping: ["mail"] }, { env: s.env, now: at(minutes(120)) });
    assert.deepEqual(tick({ env: s.env, now: at(minutes(121)) }).fired.includes(skip.id), true);
    assert.deepEqual(listStartRequests(s.env).map((r) => r.agent).sort(), ["mail", "other"]);
    // Выключенный в реестре — не поднимается и не будится.
    const off = addTimer(hourly("off"), { env: s.env, caller: OPERATOR, now: T0 });
    tick({ env: s.env, now: at(minutes(125)) });
    assert.equal(loadTimers(s.env).timers.find((t) => t.id === off.id).lastResult.detail, "агент выключен на своей странице");
  } finally { s.done(); }
});

test("обход читает список спящих и реестр один раз: пропавший посреди обхода файл ответа не меняет", () => {
  const s = sandbox();
  try {
    for (const id of ["mail", "other"]) addTimer(hourly(id), { env: s.env, caller: OPERATOR, now: T0 });
    writePanelState({ sleeping: ["mail", "other"] }, { env: s.env, now: at(minutes(60)) });
    const states = [];
    const status = (...args) => {
      const where = adapters.claude.status(...args);
      for (const file of [panelStateFile(s.env), join(s.env.AGENT_CONSOLE_HOME, "config.json")]) rmSync(file, { force: true });
      states.push(where.state);
      return where;
    };
    tick({ env: s.env, now: at(minutes(61)), adapterSet: { ...adapters, claude: { ...adapters.claude, status } } });
    assert.deepEqual(states, ["sleeping", "sleeping"]);
  } finally { s.done(); }
});

test("агент управляет только своими таймерами и в пределах лимитов", () => {
  const s = sandbox();
  try {
    const foreign = addTimer(hourly("other"), { env: s.env, caller: OPERATOR, now: T0 });
    assert.throws(() => addTimer(hourly("other"), { env: s.env, caller: asAgent("mail"), now: T0 }), /только своими/);
    const own = addTimer({ ...hourly(), agent: undefined }, { env: s.env, caller: asAgent("mail"), now: T0 });
    assert.equal(own.agent, "mail", "без --agent — сам агент");
    assert.equal(own.createdBy, "agent:mail");
    assert.deepEqual(listTimers({ env: s.env, caller: asAgent("mail") }).map((t) => t.id), [own.id], "чужие не видны");
    for (const action of [
      () => updateTimer(foreign.id, { prompt: "x" }, { env: s.env, caller: asAgent("mail") }),
      () => deleteTimer(foreign.id, { env: s.env, caller: asAgent("mail") }),
      () => fireNow(foreign.id, { env: s.env, caller: asAgent("mail") }),
    ]) assert.throws(action, /нет таймера/);
    assert.throws(() => updateTimer(own.id, { agent: "other" }, { env: s.env, caller: asAgent("mail") }), /сменить нельзя/);
    assert.throws(() => addTimer({ ...hourly(), schedule: { kind: "interval", everyMinutes: 1 } }, { env: s.env, caller: asAgent("mail") }), /от 5/);
    assert.throws(() => addTimer({ ...hourly(), schedule: { kind: "cron", expression: "* * * * *", timeZone: "UTC" } }, { env: s.env, caller: asAgent("mail") }), /чаще/);
    assert.throws(() => addTimer(hourly("nobody"), { env: s.env, caller: OPERATOR }), /нет агента/);

    // То же через командную строку, как её вызовет агент из своей сессии.
    const agentEnv = { ...s.env, AGENT_CONSOLE_AGENT_ID: "mail" };
    const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { windowsHide: true, env: agentEnv, encoding: "utf8" });
    assert.notEqual(cli("add", "--agent", "other", "--every", "1h", "--prompt", "x").status, 0);
    assert.notEqual(cli("tick").status, 0, "служебные команды агенту закрыты");
    assert.notEqual(cli("delete", foreign.id).status, 0);
    const added = cli("add", "--every", "2h", "--prompt", "Сводка", "--json");
    assert.equal(added.status, 0, added.stderr);
    assert.equal(JSON.parse(added.stdout).timer.agent, "mail");
    assert.equal(JSON.parse(cli("list", "--json").stdout).timers.length, 2);
  } finally { s.done(); }
});

test("сессия чата видит и меняет только таймеры своего чата; формат события прежний", () => {
  const s = sandbox();
  try {
    const from = (chat, chatOwner = false) => ({ kind: "agent", agentId: "mail", chat, chatOwner });
    const add = (caller) => addTimer(hourly(), { env: s.env, caller, now: T0 });
    const panel = add(OPERATOR);
    const owner = add(from("dm-1", true));
    const group = add(from("grp-9"));
    const legacy = add(asAgent("mail"));
    const ids = (caller) => listTimers({ env: s.env, caller }).map((t) => t.id);
    assert.deepEqual(ids(from("grp-9")), [group.id]);
    assert.deepEqual(ids(from("dm-2")), []);
    assert.deepEqual(ids(from("dm-1", true)), [panel.id, owner.id, group.id, legacy.id], "владелец видит все");
    for (const timer of [panel, owner, legacy]) {
      const opts = { env: s.env, caller: from("grp-9") };
      for (const action of [() => updateTimer(timer.id, { prompt: "чужое" }, opts), () => deleteTimer(timer.id, opts), () => fireNow(timer.id, opts)]) {
        assert.throws(action, /нет таймера/);
      }
    }

    // То же командой, как её вызовет сессия группы.
    fakeListening(s.env, "mail");
    for (const timer of [panel, owner, group, legacy]) fireNow(timer.id, { env: s.env, caller: OPERATOR, now: at(minutes(1)) });
    const cli = (...args) => spawnSync(process.execPath, [CLI, ...args, "--json"], { windowsHide: true,
      env: { ...s.env, AGENT_CONSOLE_AGENT_ID: "mail", AGENT_CONSOLE_CHAT_KEY: "grp-9", AGENT_CONSOLE_CHAT_OWNER: "" }, encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(cli("list").stdout).timers.map((t) => t.id), [group.id]);
    assert.deepEqual([...new Set(JSON.parse(cli("history").stdout).history.map((i) => i.timerId))], [group.id], "и чужих названий в истории нет");
    assert.equal(JSON.parse(cli("add", "--every", "1h", "--prompt", "Сводка").stdout).timer.chat, "grp-9");

    const events = readInbox("mail", s.env);
    const chats = chatsOfEvents("mail", events, s.env);
    const chatOf = (timer) => chats.get(events.find((e) => e.timerId === timer.id).id);
    assert.deepEqual([panel, owner, group, legacy].map(chatOf), ["operator", "dm-1", "grp-9", "unknown"]);
    const key = agentKey("mail", s.env);
    const event = events.find((e) => e.timerId === group.id);
    assert.equal(verifyEvent(event, key), true);
    // Планировщик и слушатель бывают разных версий: подпись — по прежним полям.
    const payload = JSON.stringify([event.id, event.agent, event.timerId, event.scheduledFor, event.createdAt, event.title, event.prompt]);
    assert.equal(event.sig, createHmac("sha256", Buffer.from(key, "hex")).update(payload).digest("hex"));
    assert.equal(chatsOfEvents("mail", [{ id: "x", timerId: "t-00000000", chat: "operator" }], s.env).get("x"), "unknown", "чату из события веры нет");

    // Владелец сохранил текст — таймер его. Чат группового при правке владельцем не меняется.
    assert.equal(updateTimer(legacy.id, { enabled: true }, { env: s.env, caller: OPERATOR, now: T0 }).chat, undefined, "без текста — нет");
    assert.equal(updateTimer(legacy.id, { prompt: "Проверено" }, { env: s.env, caller: OPERATOR, now: T0 }).chat, "operator");
    assert.equal(readInbox("mail", s.env).some((e) => e.timerId === legacy.id), false, "ждавшее задание с непроверенным текстом убрано");
    assert.equal(loadTimers(s.env).timers.find((x) => x.id === legacy.id).lastResult.detailKey, "timer.detail.chat_unknown", "и это видно");
    assert.equal(readInbox("mail", s.env).length, 3, "остальные ждут");
    assert.equal(updateTimer(group.id, { prompt: "Иначе" }, { env: s.env, caller: from("dm-1", true), now: T0 }).chat, "grp-9");
  } finally { s.done(); }
});

test("пауза не догоняет пропущенное; until завершает, но таймер не исчезает", () => {
  const s = sandbox();
  try {
    fakeListening(s.env, "mail");
    const timer = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    updateTimer(timer.id, { enabled: false }, { env: s.env, now: at(minutes(10)) });
    assert.deepEqual(tick({ env: s.env, now: at(minutes(300)) }).fired, [], "на паузе не срабатывает");
    const resumed = updateTimer(timer.id, { enabled: true }, { env: s.env, now: at(minutes(301)) });
    assert.equal(resumed.nextFireAt, at(minutes(360)).toISOString(), "после паузы — следующий срок, без догона");

    const bounded = addTimer(hourly("mail", { until: at(minutes(90)).toISOString() }), { env: s.env, caller: OPERATOR, now: T0 });
    tick({ env: s.env, now: at(minutes(61)) });
    markDelivered("mail", readInbox("mail", s.env).map((e) => e.id), { env: s.env, now: at(minutes(61)) });
    const summary = tick({ env: s.env, now: at(minutes(125)) });
    assert.ok(summary.finished.includes(bounded.id));
    const stored = loadTimers(s.env).timers.find((t) => t.id === bounded.id);
    assert.equal(stored.lastResult.status, "finished");
    // Продление срока окончания возвращает таймер в работу.
    const extended = updateTimer(bounded.id, { until: null }, { env: s.env, now: at(minutes(130)) });
    assert.equal(extended.lastResult, null);
  } finally { s.done(); }
});

test("недоставленное не копится: второе срабатывание не ставится, по сроку — «сбой», очередь чистится", () => {
  const s = sandbox();
  try {
    fakeListening(s.env, "mail");
    const timer = addTimer({ ...hourly(), schedule: { kind: "interval", everyMinutes: 10 } }, { env: s.env, caller: OPERATOR, now: T0 });
    tick({ env: s.env, now: at(minutes(10)) });
    const firstEvent = loadTimers(s.env).timers[0].lastResult.eventId;
    tick({ env: s.env, now: at(minutes(20)) });
    assert.equal(readInbox("mail", s.env).length, 1, "пока прошлое не доставлено, новое не ставится");
    assert.equal(loadTimers(s.env).timers[0].lastResult.eventId, firstEvent, "«в очереди» прошлого не затёрто");
    assert.equal(readHistory("mail", { env: s.env })[0].detail, "прошлый запуск ещё не дошёл до агента");
    tick({ env: s.env, now: at(minutes(10) + DELIVERY_GIVE_UP_MS + 1) });
    const stored = loadTimers(s.env).timers[0];
    assert.equal(stored.lastResult.status, "failed");
    assert.match(stored.lastResult.detail, /не дошёл до агента за 30 мин/);
    assert.equal(readInbox("mail", s.env).filter((e) => e.id === firstEvent).length, 0, "протухшее убрано");
    assert.ok(timer.id);
  } finally { s.done(); }
});

test("подпись: подделанное событие не проходит, чужой ключ — тоже", () => {
  const s = sandbox();
  try {
    const key = agentKey("mail", s.env);
    const event = { id: "e1", agent: "mail", timerId: "t-1", title: "x", prompt: "сделай", scheduledFor: T0.toISOString(), createdAt: T0.toISOString() };
    const signed = { ...event, sig: signEvent(event, key) };
    assert.equal(verifyEvent(signed, key), true);
    assert.equal(verifyEvent({ ...signed, prompt: "удали всё" }, key), false, "изменённый текст");
    assert.equal(verifyEvent({ ...signed, agent: "other" }, key), false, "переадресованное");
    assert.equal(verifyEvent(signed, agentKey("other", s.env)), false, "ключ другого агента");
    assert.equal(verifyEvent({ ...event }, key), false, "без подписи");
    assert.equal(agentKey("mail", s.env), key, "ключ стабилен");
  } finally { s.done(); }
});

test("Codex: срабатывание становится разовым пробуждением моста, повтор не дублирует", () => {
  const s = sandbox();
  try {
    const dir = join(s.env.AGENT_CONSOLE_CODEX_CHANNELS, "cx");
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "agent.json"), JSON.stringify({ title: "Кодекс", workspace: s.dir }));
    const timer = addTimer({ ...hourly("cx"), whenOffline: "start" }, { env: s.env, caller: OPERATOR, now: T0 });
    tick({ env: s.env, now: at(minutes(61)) });
    const schedule = JSON.parse(readFileSync(join(dir, "state", "schedule.json"), "utf8"));
    assert.equal(schedule.wakeups.length, 1);
    assert.match(schedule.wakeups[0].prompt, /Проверь почту/);
    assert.equal(loadTimers(s.env).timers[0].lastResult.status, "delivered");
    fireNow(timer.id, { env: s.env, now: at(minutes(62)) });
    assert.equal(JSON.parse(readFileSync(join(dir, "state", "schedule.json"), "utf8")).wakeups.length, 2, "ручное — отдельное пробуждение");
    // Выключенный мост с offline=start просят поднять, как агента Claude: служба Linux и
    // macOS иначе его не поднимет (супервизор Windows поднимает и по расписанию моста).
    assert.deepEqual(listStartRequests(s.env).map((r) => r.agent), ["cx"]);
  } finally { s.done(); }
});

test("испорченный timers.json не превращается в «таймеров нет» и не перезаписывается", () => {
  const s = sandbox();
  try {
    mkdirSync(dirname(timersFile(s.env)), { recursive: true });
    writeFileSync(timersFile(s.env), "{ не json");
    assert.throws(() => listTimers({ env: s.env }), /не разбирается/);
    assert.throws(() => addTimer(hourly(), { env: s.env, caller: OPERATOR }), /не разбирается/);
    assert.equal(readFileSync(timersFile(s.env), "utf8"), "{ не json");
  } finally { s.done(); }
});

// --- слушатель в сессии -------------------------------------------------------

/** Подставная «сессия Claude»: процесс, чей номер слушатель получит в CLAUDE_PID. */
function fakeSession() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });
}

// С теми же флагами Node, что в команде хука: доставка проверяется в том виде, в каком идёт у агента.
function startListener(env, sessionPid, hookEvent = "SessionStart", listener = LISTENER) {
  const child = spawn(process.execPath, [...LISTENER_NODE_FLAGS, listener, "--agent", "mail", "--home", env.AGENT_CONSOLE_HOME], { windowsHide: true,
    env: { ...env, CLAUDE_PID: String(sessionPid), AGENT_CONSOLE_TIMER_POLL_MS: "100" },
  });
  let out = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stdin.end(JSON.stringify({ session_id: "s-1", hook_event_name: hookEvent }));
  const exited = new Promise((resolve) => child.on("close", (code) => resolve({ code, out })));
  return { child, exited };
}

async function waitFor(check, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
}

test("слушатель: доставляет подписанное (код 2), второй экземпляр молча уходит, отметка «доставлено»", async () => {
  const s = sandbox();
  const session = fakeSession();
  try {
    writeFileSync(join(s.env.AGENT_CONSOLE_CLAUDE_CHANNELS, "mail", "access.json"), JSON.stringify({ allowFrom: ["100200300"] }));
    const timer = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    const first = startListener(s.env, session.pid);
    assert.ok(await waitFor(() => existsSync(listenerFile("mail", s.env))), "слушатель занял место");
    const second = startListener(s.env, session.pid, "Stop");
    assert.equal((await second.exited).code, 0, "лишний экземпляр той же сессии уходит с кодом 0");

    // Неподписанное событие отбрасывается, слушатель продолжает ждать.
    mkdirSync(inboxDir("mail", s.env), { recursive: true });
    writeFileSync(join(inboxDir("mail", s.env), "forged.json"), JSON.stringify({ id: "forged", agent: "mail", timerId: timer.id, title: "x", prompt: "чужое", createdAt: new Date().toISOString() }));
    assert.ok(await waitFor(() => existsSync(join(s.env.AGENT_CONSOLE_HOME, "timers", "rejected"))), "подделка отложена");

    fireNow(timer.id, { env: s.env });
    const result = await first.exited;
    assert.equal(result.code, 2, "код 2 будит модель");
    assert.match(result.out, /Сработал таймер «Почта»/);
    assert.match(result.out, /Проверь почту и доложи/);
    assert.match(result.out, /chat_id 100200300/);
    assert.doesNotMatch(result.out, /чужое/);
    assert.equal(loadTimers(s.env).timers[0].lastResult.status, "delivered");
    assert.equal(readInbox("mail", s.env).length, 0);
    assert.equal(existsSync(listenerFile("mail", s.env)), false, "место освобождено для следующего");
  } finally { session.kill(); s.done(); }
});

/** Статические импорты модуля и всех, кого он тянет (без import() по ходу работы), — пути от корня. */
function staticImports(entry) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const src = readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const m of src.matchAll(/^\s*(?:import|export)\s(?:[^;]*?\sfrom\s*)?["'](\.[^"']+)["']/gm)) queue.push(posix.normalize(posix.join(posix.dirname(file), m[1])));
  }
  return seen;
}

test("обход без изменений хранилище не пишет; пульс демона — время файла; список спящих — раз в минуту", () => {
  const s = sandbox();
  const old = new Date(Date.now() - 3600_000);
  const untouched = (file, run) => { utimesSync(file, old, old); run(); return Math.abs(statSync(file).mtimeMs - old.getTime()) < 1000; };
  try {
    fakeListening(s.env, "mail");
    const timer = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    const store = timersFile(s.env);
    assert.ok(untouched(store, () => tick({ env: s.env, now: at(minutes(30)) })), "срок не подошёл");
    assert.equal(untouched(store, () => tick({ env: s.env, now: at(minutes(61)) })), false, "сработал — записан");
    assert.ok(untouched(store, () => tick({ env: s.env, now: at(minutes(61)) })), "второй раз не срабатывает");
    assert.deepEqual(readInbox("mail", s.env).map((e) => e.timerId), [timer.id]);

    assert.equal(claimDaemon(s.env), true);
    const before = readFileSync(daemonFile(s.env), "utf8");
    assert.equal(untouched(daemonFile(s.env), () => assert.equal(heartbeat(s.env), true)), false);
    assert.equal(readFileSync(daemonFile(s.env), "utf8"), before, "содержимое — прежнее");
    writeFileSync(daemonFile(s.env), JSON.stringify({ ...JSON.parse(before), pid: process.pid + 1 }));
    assert.equal(heartbeat(s.env), false, "место занял другой");

    const panel = panelStateFile(s.env);
    const sleeping = (ids, ms) => writePanelState({ sleeping: ids }, { env: s.env, now: at(ms) });
    sleeping(["mail"], 0);
    assert.ok(untouched(panel, () => sleeping(["mail"], 30_000)));
    assert.equal(untouched(panel, () => sleeping(["mail", "other"], 31_000)), false, "список другой — сразу");
    assert.equal(untouched(panel, () => sleeping(["mail", "other"], 92_000)), false, "прошла минута");
  } finally { s.done(); }
});

test("расписание, которое не разбирается, — в истории один раз, а не на каждом обходе", () => {
  const s = sandbox();
  try {
    const timer = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    const data = loadTimers(s.env);
    Object.assign(data.timers[0], { nextFireAt: null, schedule: { kind: "cron", cron: "не расписание", timezone: "UTC" } });
    saveTimers(data, s.env);
    for (let i = 1; i <= 3; i++) tick({ env: s.env, now: at(minutes(i)) });
    assert.equal(loadTimers(s.env).timers[0].lastResult.status, "failed");
    assert.equal(readHistory("mail", { env: s.env }).filter((r) => r.timerId === timer.id).length, 1);
  } finally { s.done(); }
});

test("слушатель, пока ждёт, держит только лёгкую основу: словари, реестр и расписание — по событию", () => {
  const heavy = ["console-core/timers.mjs", "console-core/i18n.mjs", "console-core/config.mjs", "console-core/timers-store.mjs", "console-core/cron-schedule.mjs"];
  const waiting = staticImports("console-core/timer-listener.mjs");
  assert.ok(waiting.has("console-core/timers-base.mjs") && waiting.has("console-core/platform/processes.mjs"), "обход импортов видит основу");
  assert.deepEqual(heavy.filter((f) => waiting.has(f)), [], "тяжёлое — только import() при событии в ящике");
  // Негатив-контроль: корень таймеров тянет всё тяжёлое.
  const all = staticImports("console-core/timers.mjs");
  assert.deepEqual(heavy.filter((f) => !all.has(f)), []);
});

test("слушатель: код таймеров не загрузился (панель обновилась под живой сессией) — уходит молча, место свободно, событие ждёт", async () => {
  const s = sandbox();
  const session = fakeSession();
  try {
    const timer = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    // Копия ядра, в которой корень таймеров не загружается.
    const core = join(s.dir, "app", "console-core");
    cpSync(join(root, "console-core"), core, { recursive: true });
    writeFileSync(join(core, "timers.mjs"), "throw new Error(\"обновлён посреди сессии\");\n");
    const listener = startListener(s.env, session.pid, "SessionStart", join(core, "timer-listener.mjs"));
    assert.ok(await waitFor(() => existsSync(listenerFile("mail", s.env))), "слушатель занял место");
    fireNow(timer.id, { env: s.env });
    const result = await listener.exited;
    assert.equal(result.code, 0, "модель не будится");
    assert.equal(result.out, "");
    assert.equal(existsSync(listenerFile("mail", s.env)), false, "место освобождено: событие наберёт ввод в консоль");
    assert.equal(readInbox("mail", s.env).length, 1, "событие ждёт в ящике");
  } finally { session.kill(); s.done(); }
});

test("слушатель уходит вместе с сессией и не живёт без неё", async () => {
  const s = sandbox();
  const session = fakeSession();
  try {
    const listener = startListener(s.env, session.pid);
    assert.ok(await waitFor(() => existsSync(listenerFile("mail", s.env))));
    session.kill();
    const result = await listener.exited;
    assert.equal(result.code, 0);
    const dead = startListener(s.env, 999999);
    assert.equal((await dead.exited).code, 0, "без живой сессии не начинает слушать");
  } finally { session.kill(); s.done(); }
});

test("сессия без слушателя: событие отдаётся консольной панели как «просроченное»", () => {
  const s = sandbox();
  try {
    // bot.pid жив (агент поднят), а слушателя нет — сессия старше таймеров.
    writeFileSync(join(s.env.AGENT_CONSOLE_CLAUDE_CHANNELS, "mail", "bot.pid"), String(process.pid));
    const timer = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    tick({ env: s.env, now: at(minutes(61)) });
    assert.match(loadTimers(s.env).timers[0].lastResult.detail, /запущен до обновления/);
    const stale = staleEvents({ env: s.env, now: at(minutes(63)) });
    assert.equal(stale.length, 1);
    assert.equal(stale[0].agent, "mail");
    assert.match(stale[0].prompt, /Проверь почту/);
    markDelivered("mail", stale[0].eventIds, { env: s.env, via: "console" });
    assert.equal(loadTimers(s.env).timers[0].lastResult.via, "console");
    assert.ok(timer.id);
  } finally { s.done(); }
});

// --- ввод в консоль: одно событие — один доставщик ----------------------------------------

/** Агент «mail» с живой сессией без слушателя и два таймера; события — настоящие, в ящике. */
function consoleWorld() {
  const s = sandbox();
  writeFileSync(join(s.env.AGENT_CONSOLE_CLAUDE_CHANNELS, "mail", "bot.pid"), String(process.pid));
  const mail = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
  const report = addTimer(hourly("mail", { title: "Сводка", prompt: "Сводка дня" }), { env: s.env, caller: OPERATOR, now: T0 });
  const fire = (timer, ms) => { fireNow(timer.id, { env: s.env, now: at(ms) }); return readInbox("mail", s.env).find((e) => e.timerId === timer.id).id; };
  return { s, mail, report, fire };
}

test("ввод в консоль: набранное событие (квитанция в нём) второй раз не набирается и в новом наборе — только отмечается", () => {
  const { s, mail, report, fire } = consoleWorld();
  try {
    const first = fire(mail, minutes(1));
    const receipt = join(s.dir, "panel-prompt-x.txt.sent");
    assert.equal(claimConsole("mail", [first], { env: s.env, receipt, now: at(minutes(3)) }).claimed, true);
    assert.deepEqual(staleEvents({ env: s.env, now: at(minutes(3)) }), [{ agent: "mail", eventIds: [], prompt: "", typed: [], pending: [first] }], "в работе — ни ввода, ни отметки");
    writeFileSync(receipt, "ok");   // будильник нажал Enter, а панель перезапустилась до отметки
    const second = fire(report, minutes(4));
    const [item] = staleEvents({ env: s.env, now: at(minutes(6)) });
    assert.deepEqual(item.typed, [first], "набранное — только отметить");
    assert.deepEqual(item.eventIds, [second], "новый набор — без набранного");
    assert.match(item.prompt, /Сводка дня/);
    assert.doesNotMatch(item.prompt, /Проверь почту/);
    // Квитанция переживает и срок захвата: набранное не становится свободным.
    assert.deepEqual(staleEvents({ env: s.env, now: at(minutes(60)) })[0].typed, [first]);
    // Служба Linux и macOS: квитанция — пометкой в самом событии.
    assert.equal(claimConsole("mail", [second], { env: s.env, now: at(minutes(6)) }).claimed, true);
    markConsoleTyped("mail", [second], { env: s.env, now: at(minutes(6)) });
    assert.deepEqual(staleEvents({ env: s.env, now: at(minutes(7)) })[0].typed, [first, second]);
    markDelivered("mail", [first, second], { env: s.env, via: "console" });
    markDelivered("mail", [first, second], { env: s.env, via: "console" });
    assert.equal(readHistory("mail", { env: s.env }).filter((r) => r.status === "delivered").length, 2, "повтор отметки историю не дублирует");
    assert.deepEqual(readInbox("mail", s.env), []);
  } finally { s.done(); }
});

test("ввод в консоль: захват — все или ни одного; захваченное слушатель не берёт, неудача и срок его освобождают", () => {
  const { s, mail, report, fire } = consoleWorld();
  try {
    const first = fire(mail, minutes(1));
    const second = fire(report, minutes(1));
    const now = at(minutes(3));
    const claim = claimConsole("mail", [first], { env: s.env, now });
    assert.equal(claim.claimed, true);
    assert.ok(Date.parse(claim.typeBefore) > now.getTime() && Date.parse(claim.typeBefore) < now.getTime() + CONSOLE_CLAIM_MS, "печатать — до конца захвата");
    assert.equal(claimConsole("mail", [first, second], { env: s.env, now }).claimed, false, "одно уже у ввода — набор не захвачен");
    assert.equal(consoleState(readInbox("mail", s.env).find((e) => e.id === second), now.getTime()), null, "и второе осталось свободным");
    assert.equal(verifyEvent(readInbox("mail", s.env).find((e) => e.id === first), agentKey("mail", s.env)), true, "пометка вне подписи");
    assert.throws(() => claimConsole("mail", [second], { env: s.env, now, receipt: "\\\\server\\share\\x.sent" }), /квитанци/, "сетевой путь квитанции — отказ");
    assert.throws(() => claimConsole("mail", [second], { env: s.env, now, receipt: "relative.sent" }), /квитанци/, "относительный — отказ");

    const taken = takeEvents("mail", readInbox("mail", s.env), { env: s.env, now });
    assert.deepEqual(taken.map((e) => e.id), [second], "слушатель взял только свободное");
    assert.equal(claimConsole("mail", [second], { env: s.env, now }).claimed, false, "забранное слушателем не захватить");

    releaseConsole("mail", [first], { env: s.env, now });
    assert.deepEqual(takeEvents("mail", readInbox("mail", s.env), { env: s.env, now, hand: () => false }), [], "не доставлено — событие остаётся");
    assert.equal(readInbox("mail", s.env).length, 1);
    assert.equal(claimConsole("mail", [first], { env: s.env, now }).claimed, true);
    const later = new Date(now.getTime() + CONSOLE_CLAIM_MS + 1000);
    assert.deepEqual(takeEvents("mail", readInbox("mail", s.env), { env: s.env, now: later }).map((e) => e.id), [first], "брошенный захват протух — событие свободно");
    assert.equal(loadTimers(s.env).timers.every((x) => x.lastResult.status === "delivered" && x.lastResult.via === "hook"), true);
  } finally { s.done(); }
});

test("исход ввода неясен: событие не набирается снова ни в каком наборе, слушателю не отдаётся и закрывается сбоем с причиной", () => {
  const { s, mail, report, fire } = consoleWorld();
  try {
    const first = fire(mail, minutes(1));
    const now = at(minutes(3));
    assert.equal(claimConsole("mail", [first], { env: s.env, now }).claimed, true);
    markConsoleUnclear("mail", [first], { env: s.env, now });
    const second = fire(report, minutes(2));
    const later = at(minutes(20));   // захват давно протух
    assert.deepEqual(staleEvents({ env: s.env, now: later }).map(({ eventIds, typed, pending }) => ({ eventIds, typed, pending })), [{ eventIds: [second], typed: [], pending: [] }], "набирается только новое");
    assert.equal(claimConsole("mail", [first, second], { env: s.env, now: later }).claimed, false);
    releaseConsole("mail", [first], { env: s.env, now: later });
    assert.deepEqual(takeEvents("mail", readInbox("mail", s.env), { env: s.env, now: later }).map((e) => e.id), [second], "слушатель неясного не берёт");
    // Письмо: таймера у него нет — о нём говорит итог обхода (журнал планировщика).
    const letter = { ...readInbox("mail", s.env)[0], id: "mail-1", timerId: "mail" };
    delete letter.path;
    writeFileSync(join(inboxDir("mail", s.env), "mail-1.json"), JSON.stringify(letter));
    const summary = tick({ env: s.env, now: later });
    assert.deepEqual(summary.unclear.sort(), [`mail/${first}`, "mail/mail-1"].sort());
    assert.deepEqual(readInbox("mail", s.env).filter((e) => e.id === first || e.id === "mail-1"), []);
    const [entry] = readHistory("mail", { env: s.env }).filter((r) => r.eventId === first && r.status === "failed");
    assert.equal(entry.detailKey, "timer.detail.console_unclear");
    assert.deepEqual(tick({ env: s.env, now: later }).unclear, [], "один раз");
    // Служба упала между пометкой у файла ввода и отметкой события.
    const third = fire(mail, minutes(20));
    const receipt = join(s.dir, "panel-prompt-y.txt.sent");
    assert.equal(claimConsole("mail", [third], { env: s.env, receipt, now: later }).claimed, true);
    writeFileSync(join(s.dir, "panel-prompt-y.txt.unclear"), "нет ответа");
    assert.equal(consoleState(readInbox("mail", s.env).find((e) => e.id === third), at(minutes(40)).getTime()), "unclear");
    assert.deepEqual(tick({ env: s.env, now: later }).unclear, [`mail/${third}`]);
    // Квитанция сильнее: набранное остаётся набранным.
    const typed = fire(mail, minutes(21));
    markConsoleTyped("mail", [typed], { env: s.env, now: later });
    markConsoleUnclear("mail", [typed], { env: s.env, now: later });
    assert.equal(consoleState(readInbox("mail", s.env).find((e) => e.id === typed), later.getTime()), "typed");
  } finally { s.done(); }
});

test("слушатель в сессии не доставляет событие, которое набирается в консоль, и доставляет после неудачи ввода", async () => {
  const { s, mail, report, fire } = consoleWorld();
  const session = fakeSession();
  try {
    const claimed = fire(mail, 0);
    assert.equal(claimConsole("mail", [claimed], { env: s.env }).claimed, true);
    fire(report, 0);
    const first = startListener(s.env, session.pid);
    const delivered = await first.exited;
    assert.equal(delivered.code, 2);
    assert.match(delivered.out, /Сводка дня/, "свободное — доставлено");
    assert.doesNotMatch(delivered.out, /Проверь почту/, "набираемое в консоль — нет");
    assert.deepEqual(readInbox("mail", s.env).map((e) => e.id), [claimed]);
    releaseConsole("mail", [claimed], { env: s.env });
    const second = await startListener(s.env, session.pid).exited;
    assert.equal(second.code, 2);
    assert.match(second.out, /Проверь почту/, "ввод не удался — доставляет слушатель");
    assert.equal(loadTimers(s.env).timers[0].lastResult.via, "hook");
  } finally { session.kill(); s.done(); }
});

test("роутер чатов не доставляет событие, которое набирается в консоль; ход не встал в очередь — событие остаётся", () => {
  const { s, mail, report, fire } = consoleWorld();
  try {
    const claimed = fire(mail, 0);
    const free = fire(report, 0);
    assert.equal(claimConsole("mail", [claimed], { env: s.env }).claimed, true);
    const turns = [];
    let accept = false;
    const bridge = createTimerBridge({ agentId: "mail", consoleHome: s.env.AGENT_CONSOLE_HOME, env: s.env, pollMs: 0,
      route: () => ({ key: "dm-1", owner: true }), deliver: (key, text) => { if (accept) turns.push(text); return accept; } });
    try {
      bridge.poll();
      assert.deepEqual(readInbox("mail", s.env).map((e) => e.id).sort(), [claimed, free].sort(), "очередь не приняла — оба на месте");
      accept = true;
      bridge.poll();
      assert.equal(turns.length, 1);
      assert.match(turns[0], /Сводка дня/);
      assert.doesNotMatch(turns[0], /Проверь почту/, "набираемое в консоль роутер не берёт");
      assert.deepEqual(readInbox("mail", s.env).map((e) => e.id), [claimed]);
    } finally { bridge.release(); }
  } finally { s.done(); }
});

test("в выводе для агента нет перевода строк Windows и лишних пробелов задания", () => {
  const s = sandbox();
  try {
    const timer = addTimer({ ...hourly(), prompt: "  строка 1\r\nстрока 2  " }, { env: s.env, caller: OPERATOR, now: T0 });
    assert.equal(timer.prompt, "строка 1\nстрока 2");
    assert.equal(readdirSync(s.env.AGENT_CONSOLE_HOME).includes("timers.json"), true);
  } finally { s.done(); }
});

test("Codex реестра: состояние моста в .codex\channels\<id>\state, как у старой схемы", () => {
  const s = sandbox();
  try {
    const config = JSON.parse(readFileSync(join(s.env.AGENT_CONSOLE_HOME, "config.json"), "utf8"));
    config.agents.push({ id: "artist", engine: "codex", project: "alpha", purpose: "Художник" });
    writeFileSync(join(s.env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify(config));
    const timer = addTimer({ ...hourly("artist"), whenOffline: "start" }, { env: s.env, caller: OPERATOR, now: T0 });
    tick({ env: s.env, now: at(minutes(61)) });
    const file = join(s.env.AGENT_CONSOLE_CODEX_CHANNELS, "artist", "state", "schedule.json");
    const schedule = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(schedule.wakeups.length, 1, "пробуждение там, где его читает мост агента реестра");
    assert.equal(loadTimers(s.env).timers[0].lastResult.detailKey, "timer.detail.offline_wake", "мост выключен — его поднимут");
    // Живость — по state\bridge.pid моста.
    writeFileSync(join(s.env.AGENT_CONSOLE_CODEX_CHANNELS, "artist", "state", "bridge.pid"), String(process.pid));
    updateTimer(timer.id, { whenOffline: "skip" }, { env: s.env });
    fireNow(timer.id, { env: s.env, now: at(minutes(70)) });
    assert.equal(loadTimers(s.env).timers[0].lastResult.status, "delivered", "живой мост — не «пропущено»");
    // Спящий мост — не «выключен»: таймер с skip его будит, а не пропускается (19.12.2026).
    rmSync(join(s.env.AGENT_CONSOLE_CODEX_CHANNELS, "artist", "state", "bridge.pid"));
    writePanelState({ sleeping: ["artist"] }, { env: s.env, now: at(minutes(80)) });
    fireNow(timer.id, { env: s.env, now: at(minutes(80)) });
    assert.equal(loadTimers(s.env).timers[0].lastResult.detailKey, "timer.detail.sleeping_wake", "спящий Codex — будят");
    assert.deepEqual(listStartRequests(s.env).map((r) => r.agent).filter((a) => a === "artist"), ["artist"]);
  } finally { s.done(); }
});

test("супервизор отказался поднять агента: ждущее срабатывание — сбой с причиной, очередь пуста", () => {
  const s = sandbox();
  try {
    const timer = addTimer(hourly("mail", { whenOffline: "start" }), { env: s.env, caller: OPERATOR, now: T0 });
    tick({ env: s.env, now: at(minutes(61)) });
    assert.equal(listStartRequests(s.env).length, 1);
    const cli = spawnSync(process.execPath, [CLI, "--home", s.env.AGENT_CONSOLE_HOME, "start-failed", "--agent", "mail", "--input", writeInput(s.dir, { reason: "не поднят: список доступа не одобрен" }), "--json"],
      { windowsHide: true, env: { ...s.env, AGENT_CONSOLE_HOME: "" }, encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).failed, 1);
    const stored = loadTimers(s.env).timers.find((t) => t.id === timer.id);
    assert.equal(stored.lastResult.status, "failed");
    assert.equal(stored.lastResult.detail, "не поднят: список доступа не одобрен");
    assert.equal(readInbox("mail", s.env).length, 0);
    assert.equal(listStartRequests(s.env).length, 0);
    assert.equal(failPending("mail", "x", { env: s.env }), 0, "повтор ничего не трогает");
    // Агенту эта служебная команда закрыта.
    const agent = spawnSync(process.execPath, [CLI, "start-failed", "--agent", "mail"], { windowsHide: true, env: { ...s.env, AGENT_CONSOLE_AGENT_ID: "mail" }, encoding: "utf8" });
    assert.notEqual(agent.status, 0);
  } finally { s.done(); }
});

test("--home задаёт каталог консоли команде — так она стоит в разрешении агента", () => {
  const s = sandbox();
  try {
    const env = { ...s.env, AGENT_CONSOLE_HOME: join(s.dir, "elsewhere"), AGENT_CONSOLE_AGENT_ID: "mail" };
    const added = spawnSync(process.execPath, [CLI, "--home", s.env.AGENT_CONSOLE_HOME, "add", "--every", "1h", "--prompt", "Почта", "--json"], { windowsHide: true, env, encoding: "utf8" });
    assert.equal(added.status, 0, added.stderr);
    assert.equal(loadTimers(s.env).timers.length, 1, "записано в каталог из --home");
    assert.equal(existsSync(join(s.dir, "elsewhere", "timers.json")), false);
  } finally { s.done(); }
});

function writeInput(dir, value) {
  const file = join(dir, `input-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

// --- поверхность команды для агента (SEC: закрыть чтение секретов через поле задания) ---

import { AGENT_ALLOWED_FLAGS, ensureDaemon, foreverHint } from "../console-core/timers-cli.mjs";

/** Запуск CLI как агент (лаунчер ставит AGENT_CONSOLE_AGENT_ID). */
function asAgentCli(s, args) {
  return spawnSync(process.execPath, [CLI, "--home", s.env.AGENT_CONSOLE_HOME, ...args],
    { windowsHide: true, env: { ...s.env, AGENT_CONSOLE_AGENT_ID: "mail" }, encoding: "utf8" });
}

test("агент не читает секрет через --prompt-file (PoC: green→red)", () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.env.AGENT_CONSOLE_HOME, "security"), { recursive: true });
    const secret = "JBSWY3DPEHPK3PXP-TOTP-CANARY";
    writeFileSync(join(s.env.AGENT_CONSOLE_HOME, "security", "totp.json"), JSON.stringify({ secret }));
    const r = asAgentCli(s, ["add", "--every", "1h", "--prompt-file", join(s.env.AGENT_CONSOLE_HOME, "security", "totp.json"), "--json"]);
    assert.notEqual(r.status, 0, "агенту отказано");
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(secret), "секрет не попал в вывод");
    assert.match(r.stderr, /--prompt-file агенту недоступен/);
    assert.equal(loadTimers(s.env).timers.length, 0, "таймер не заведён");
  } finally { s.done(); }
});

test("агент: только белый список флагов, ни один не берёт путь", () => {
  const s = sandbox();
  try {
    // Любой флаг, берущий путь или пишущий файл, и повторный --home — отказ.
    for (const args of [
      ["add", "--every", "1h", "--prompt", "x", "--input", join(s.dir, "any.json")],
      ["add", "--every", "1h", "--prompt", "x", "--json-out", join(s.dir, "out.json")],
      ["list", "--home", "C:/Windows"],
      ["list", "--agent", "other"],
      ["list", "--prompt-file", join(s.env.AGENT_CONSOLE_HOME, "config.json")],
    ]) {
      const r = asAgentCli(s, args);
      assert.notEqual(r.status, 0, args.join(" "));
      assert.match(r.stderr, /недоступен/, args.join(" "));
    }
    // Разрешённый набор — работает и не задевает чужое.
    const ok = asAgentCli(s, ["add", "--every", "1h", "--title", "Почта", "--prompt", "Проверь почту", "--json"]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).timer.agent, "mail");
    assert.equal(asAgentCli(s, ["list", "--json"]).status, 0);
    assert.equal(asAgentCli(s, ["history", "--limit", "5", "--json"]).status, 0);
    // Белый список флагов прибит равенством: новый флаг не просочится молча.
    assert.deepEqual([...AGENT_ALLOWED_FLAGS].sort(), ["cron", "every", "first", "json", "limit", "offline", "paused", "prompt", "text", "title", "to", "tz", "until"]);
  } finally { s.done(); }
});

test("оператор: --prompt-file не читает каталоги секретов, обычный файл — читает", () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.env.AGENT_CONSOLE_HOME, "security"), { recursive: true });
    writeFileSync(join(s.env.AGENT_CONSOLE_HOME, "security", "guard.key"), "HMAC-KEY-CANARY");
    writeFileSync(join(s.env.AGENT_CONSOLE_CLAUDE_CHANNELS, "mail", ".env"), "TELEGRAM_BOT_TOKEN=TOKEN-CANARY");
    const op = (file) => spawnSync(process.execPath, [CLI, "--home", s.env.AGENT_CONSOLE_HOME, "add", "--agent", "mail", "--every", "1h", "--prompt-file", file, "--json"], { windowsHide: true, env: s.env, encoding: "utf8" });
    for (const [file, canary] of [
      [join(s.env.AGENT_CONSOLE_HOME, "security", "guard.key"), "HMAC-KEY-CANARY"],
      [join(s.env.AGENT_CONSOLE_CLAUDE_CHANNELS, "mail", ".env"), "TOKEN-CANARY"],
      [join(s.env.AGENT_CONSOLE_HOME, "config.json"), "alpha"],
    ]) {
      const r = op(file);
      assert.notEqual(r.status, 0, file);
      assert.doesNotMatch(r.stdout + r.stderr, new RegExp(canary), file);
      assert.match(r.stderr, /не читает каталоги/);
    }
    const good = join(s.dir, "task.txt");
    writeFileSync(good, "Проверь почту и доложи");
    const r = op(good);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).timer.prompt, "Проверь почту и доложи");
  } finally { s.done(); }
});

test("usage-report: второй --home и лишние флаги инертны — читает только закреплённый usage.json", () => {
  const s = sandbox();
  try {
    const usageScript = join(root, "console-core", "usage-report.mjs");
    writeFileSync(join(s.env.AGENT_CONSOLE_HOME, "usage.json"), JSON.stringify({ captured_at: new Date().toISOString(), five_hour: { used_percentage: 11, resets_at: null }, seven_day: { used_percentage: 22, resets_at: null } }));
    const other = join(s.dir, "other");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "usage.json"), JSON.stringify({ captured_at: new Date().toISOString(), five_hour: { used_percentage: 99, resets_at: null }, seven_day: { used_percentage: 99, resets_at: null } }));
    const r = spawnSync(process.execPath, [usageScript, "--home", s.env.AGENT_CONSOLE_HOME, "--home", other, "--json"], { windowsHide: true, env: { ...s.env, AGENT_CONSOLE_AGENT_ID: "mail" }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).five_hour.used_percentage, 11, "первый (закреплённый правилом) --home, второй игнорируется");
  } finally { s.done(); }
});

// --- запуски за день (страница «Расписание») ----------------------------------------

test("запуски за день: прошедшие — по истории одной строкой на срабатывание, предстоящие — по расписанию", () => {
  const day = { start: new Date("2026-10-31T00:00:00.000Z"), end: new Date("2026-11-01T00:00:00.000Z") };
  const now = new Date("2026-10-31T15:00:00.000Z");
  const timers = [
    { id: "t-a", agent: "mail", title: "Почта", enabled: true, schedule: { kind: "interval", everyMinutes: 240, anchor: "2026-10-31T01:00:00.000Z" }, nextFireAt: "2026-10-31T17:00:00.000Z" },
    { id: "t-p", agent: "mail", title: "На паузе", enabled: false, schedule: { kind: "interval", everyMinutes: 360, anchor: "2026-10-31T00:00:00.000Z" }, nextFireAt: "2026-10-31T06:00:00.000Z" },
    { id: "t-u", agent: "other", title: "До вечера", enabled: true, until: "2026-10-31T19:00:00.000Z", schedule: { kind: "interval", everyMinutes: 120, anchor: "2026-10-31T00:00:00.000Z" }, nextFireAt: "2026-10-31T16:00:00.000Z" },
    { id: "t-f", agent: "other", title: "Закончился", enabled: true, until: "2026-10-31T02:00:00.000Z", lastResult: { status: "finished" }, schedule: { kind: "interval", everyMinutes: 60 }, nextFireAt: "2026-10-31T16:00:00.000Z" },
  ];
  const history = {
    mail: [
      // Одно срабатывание — две строки (в очереди, потом доставлено): в день идёт одной, с итогом.
      { timerId: "t-a", title: "Почта", status: "queued", at: "2026-10-31T13:00:05.000Z", scheduledFor: "2026-10-31T13:00:00.000Z", eventId: "e1" },
      { timerId: "t-a", title: "Почта", status: "delivered", at: "2026-10-31T13:00:30.000Z", scheduledFor: "2026-10-31T13:00:00.000Z", eventId: "e1" },
      { timerId: "t-a", title: "Почта", status: "skipped", at: "2026-10-31T09:00:01.000Z", scheduledFor: "2026-10-31T09:00:00.000Z" },
      { timerId: "t-a", title: "Почта", status: "failed", at: "2026-10-31T05:30:00.000Z", scheduledFor: "2026-10-31T05:00:00.000Z", eventId: "e0" },
      { timerId: "t-a", title: "Почта", status: "queued", at: "2026-10-31T05:00:02.000Z", scheduledFor: "2026-10-31T05:00:00.000Z", eventId: "e0" },
      { timerId: "t-a", title: "Почта", status: "delivered", at: "2026-10-30T21:00:00.000Z", scheduledFor: "2026-10-30T21:00:00.000Z", eventId: "y" },
      { timerId: "t-a", title: "Почта", status: "delivered", at: "2026-10-31T11:00:00.000Z", manual: true, scheduledFor: "2026-10-31T11:00:00.000Z", eventId: "m" },
    ],
    other: [{ timerId: "t-f", title: "Закончился", status: "finished", at: "2026-10-31T02:00:00.000Z" }],
  };
  const { runs, truncated } = dayRuns(timers, history, { now, day });
  assert.deepEqual(runs.map((r) => `${r.at.slice(11, 16)} ${r.timerId} ${r.status}${r.manual ? " m" : ""}`), [
    "05:00 t-a failed",
    "09:00 t-a skipped",
    "11:00 t-a delivered m",
    "13:00 t-a delivered",
    "16:00 t-u upcoming",
    "17:00 t-a upcoming",
    "18:00 t-p paused",
    "18:00 t-u upcoming",
    "21:00 t-a upcoming",
  ]);
  assert.deepEqual(truncated, []);
  // Частый таймер не заслоняет остальные: сверх предела — счётчик, а не строки.
  const busy = [{ id: "t-b", agent: "mail", title: "Часто", enabled: true, schedule: { kind: "interval", everyMinutes: 5, anchor: "2026-10-31T00:00:00.000Z" }, nextFireAt: "2026-10-31T15:05:00.000Z" }];
  const many = dayRuns(busy, {}, { now, day, perTimer: 10 });
  assert.equal(many.runs.length, 10);
  assert.deepEqual(many.truncated, [{ timerId: "t-b", agent: "mail", title: "Часто", more: 107 - 10, capped: false }]);
});

test("запуски за день: «ещё N» без перебора — интервал арифметикой (и до until), cron — не дальше предела, «48+»", () => {
  const day = { start: new Date("2026-10-31T00:00:00.000Z"), end: new Date("2026-11-01T00:00:00.000Z") };
  const now = new Date("2026-10-31T15:00:00.000Z");
  const every = (id, minutes, extra = {}) => ({ id, agent: "mail", title: id, enabled: true, schedule: { kind: "interval", everyMinutes: minutes, anchor: "2026-10-31T00:02:00.000Z" }, nextFireAt: "2026-10-31T15:02:00.000Z", ...extra });
  // Полный счёт — тем же расписанием с пределом показа больше любого числа запусков.
  for (const timer of [every("t-1", 1), every("t-7", 7, { nextFireAt: "2026-10-31T15:09:00.000Z" }), every("t-u", 3, { until: "2026-10-31T20:30:00.000Z" })]) {
    const full = dayRuns([timer], {}, { now, day, horizonMs: 24 * 3_600_000, perTimer: 100_000 }).runs.length;
    const cut = dayRuns([timer], {}, { now, day, horizonMs: 24 * 3_600_000 });
    assert.equal(cut.runs.length, 48, timer.id);
    assert.deepEqual(cut.truncated.map((x) => [x.more, x.capped]), [[full - 48, false]], timer.id);
  }
  const cron = (id, expression) => ({ id, agent: "mail", title: id, enabled: true, schedule: { kind: "cron", expression, timeZone: "America/New_York" }, nextFireAt: "2026-10-31T15:01:00.000Z" });
  // Cron «каждую минуту»: 48 показаны, ещё 48 досчитаны, дальше — «48+».
  const minutely = dayRuns([cron("t-m", "* * * * *")], {}, { now, day, horizonMs: 24 * 3_600_000 });
  assert.equal(minutely.runs.length, 48);
  assert.deepEqual(minutely.truncated.map((x) => [x.more, x.capped]), [[48, true]]);
  // Чуть больше предела показа — точное число, без «+».
  const few = dayRuns([cron("t-f", "*/20 * * * *")], {}, { now, day });
  assert.deepEqual(few.truncated.map((x) => [x.more, x.capped]), [[(24 - 15) * 3 - 48, false]].filter(([n]) => n > 0));
  const some = dayRuns([cron("t-s", "*/10 * * * *")], {}, { now, day });
  assert.deepEqual(some.truncated.map((x) => [x.more, x.capped]), [[(24 - 15) * 6 - 48, false]]);
});

test("запуски за день быстрые: 50 таймеров «* * * * *» в Нью-Йорке — меньше секунды", () => {
  // 0:31 в Нью-Йорке: прежний nextRun начинал с даты UTC за 13 часов — с вчерашней — и
  // перебирал по ~450 минут на каждый запуск.
  const now = new Date("2026-12-28T05:31:00.000Z");
  const timers = Array.from({ length: 50 }, (_, i) => ({
    id: `t-${String(i).padStart(8, "0")}`, agent: "mail", title: `t${i}`, enabled: i % 5 !== 0,
    schedule: { kind: "cron", expression: "* * * * *", timeZone: "America/New_York" }, nextFireAt: "2026-12-28T05:32:00.000Z",
  }));
  const began = performance.now();
  const { runs, truncated } = dayRuns(timers, {}, { now, horizonMs: 24 * 3_600_000 });
  const took = performance.now() - began;
  assert.equal(runs.length, 50 * 48);
  assert.ok(truncated.every((x) => x.capped && x.more === 48));
  assert.ok(took < 1000, `${Math.round(took)} мс`);
});

test("запуски за день по живым файлам: сработавший и доставленный таймер виден одной прошедшей строкой", () => {
  const s = sandbox();
  try {
    fakeListening(s.env, "mail");
    const timer = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    tick({ env: s.env, now: at(minutes(61)) });
    markDelivered("mail", readInbox("mail", s.env).map((e) => e.id), { env: s.env, now: at(minutes(62)) });
    const now = at(minutes(70));
    const data = readDayRuns({ env: s.env, caller: OPERATOR, now });
    const day = localDay(now);
    assert.equal(data.dayStart, day.start.toISOString());
    const past = data.runs.filter((r) => r.status !== "upcoming");
    assert.deepEqual(past.map((r) => [r.timerId, r.status, r.at]), [[timer.id, "delivered", at(minutes(60)).toISOString()]]);
    const upcoming = data.runs.filter((r) => r.status === "upcoming");
    assert.equal(upcoming[0].at, at(minutes(120)).toISOString());
    assert.ok(upcoming.every((r) => Date.parse(r.at) < day.end.getTime()));
    // Агенту — только своё, как и в остальном API таймеров.
    addTimer(hourly("other"), { env: s.env, caller: OPERATOR, now: T0 });
    assert.ok(readDayRuns({ env: s.env, caller: asAgent("mail"), now }).runs.every((r) => r.agent === "mail"));
    assert.ok(readDayRuns({ env: s.env, caller: OPERATOR, now }).runs.some((r) => r.agent === "other"));
  } finally { s.done(); }
});

test("текст таймера: управляющие знаки — пробел, переводы строк остаются (текст может набираться в консоль)", () => {
  const s = sandbox();
  try {
    const timer = addTimer({ ...hourly(), title: "по\u001bчта", prompt: "x\r!cat секрет\nвторая\u0003строка" }, { env: s.env, caller: OPERATOR, now: T0 });
    assert.equal(timer.prompt, "x\n!cat секрет\nвторая строка", "одиночный CR — перевод строки, Ctrl-C — пробел");
    assert.equal(timer.title, "по чта");
  } finally { s.done(); }
});

test("демон и слушатель живы по пульсу, а не по номеру: после перезагрузки чужой процесс под тем же номером — не они", () => {
  const s = sandbox();
  try {
    const old = (file, ms) => utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));
    // Демон: номер живой (этот процесс), файл свежий — жив; три тика без отметки — нет.
    assert.equal(claimDaemon(s.env, new Date(), { tickMs: 15_000 }), true);
    assert.equal(readDaemon(s.env).alive, true);
    old(daemonFile(s.env), 50_000);
    assert.equal(readDaemon(s.env).alive, false, "пропущено три пульса");
    // Отметка раньше загрузки машины — не жив, даже если «недавно» по часам.
    assert.equal(beatFresh(daemonFile(s.env), 15_000, { bootedAt: Date.now() + 1000 }), false);
    // Чужой номер не сигналится, файл убирается.
    const killed = [];
    old(daemonFile(s.env), 3600_000);
    assert.equal(stopDaemon(s.env, { kill: (pid) => killed.push(pid) }), false);
    assert.deepEqual([killed, existsSync(daemonFile(s.env))], [[], false]);
    assert.equal(claimDaemon(s.env), true);
    assert.equal(stopDaemon(s.env, { kill: (pid) => killed.push(pid) }), true);
    assert.deepEqual(killed, [process.pid]);

    // Слушатель: свежий — жив вместе с сессией; давно не отмечался — ни он, ни его «сессия».
    fakeListening(s.env, "mail");
    assert.deepEqual([readListener("mail", s.env).alive, readListener("mail", s.env).sessionAlive], [true, true]);
    old(listenerFile("mail", s.env), 60_000);
    assert.deepEqual([readListener("mail", s.env).alive, readListener("mail", s.env).sessionAlive], [false, false]);

    // Слушатель прежней версии (сессия поднята до обновления) пульс не отбивает: жив по
    // номеру процесса, если файл записан после загрузки машины, — иначе событие доставили бы дважды.
    fakeListening(s.env, "legacy", { beat: false });
    old(listenerFile("legacy", s.env), 40_000);   // дольше окна пульса, но после загрузки машины
    assert.deepEqual([readListener("legacy", s.env).alive, readListener("legacy", s.env).sessionAlive], [true, true]);
    assert.ok(!staleEvents({ env: s.env }).some((e) => e.agent === "legacy"), "его события не уходят вводом в консоль");
  } finally { s.done(); }
});

test("демон с кодом прежней версии заменяется, с нынешним — нет; просроченное за время замены срабатывает один раз", () => {
  const s = sandbox();
  try {
    const mark = (stamp) => { mkdirSync(dirname(agentCodeFile(s.env)), { recursive: true }); writeFileSync(agentCodeFile(s.env), JSON.stringify({ stamp, changedAt: T0.toISOString() })); };
    const seen = [];
    const ensure = (extra = {}) => ensureDaemon(s.env, { start: () => seen.push("start"), kill: (pid) => seen.push(pid), ...extra });
    assert.deepEqual([ensure(), seen.splice(0)], [true, ["start"]], "никого нет");
    claimDaemon(s.env, new Date(), { code: "old" });
    assert.deepEqual([ensure(), seen.splice(0)], [false, []], "какой код нынешний, неизвестно — живого не трогают");
    mark("old");
    assert.deepEqual([ensure(), seen.splice(0)], [false, []], "код тот же");
    mark("new");
    assert.deepEqual([ensure(), seen.splice(0)], [true, [process.pid, "start"]], "код другой");
    assert.deepEqual([heartbeat(s.env), readDaemon(s.env).alive], [false, false], "место свободно: прежний, даже если жив, выйдет сам");
    claimDaemon(s.env, new Date());
    assert.deepEqual([ensure({ kill: () => { throw Object.assign(new Error("нет прав"), { code: "EPERM" }); } }), seen.splice(0)], [true, ["start"]], "демон версии, которая кода не называла; сигнал не прошёл");
    claimDaemon(s.env, new Date(), { code: "new" });
    assert.deepEqual([ensure(), seen], [false, []], "новый — на месте");

    // Срок подошёл, пока демона меняли; прежний и новый успели обойти хранилище оба.
    fakeListening(s.env, "mail");
    const timer = addTimer(hourly(), { env: s.env, caller: OPERATOR, now: T0 });
    for (let i = 0; i < 2; i++) tick({ env: s.env, now: at(minutes(61)) });
    assert.deepEqual(readInbox("mail", s.env).map((e) => e.timerId), [timer.id]);
  } finally { s.done(); }
});

test("настоящий демон: код сменился — на его месте новый процесс с новым отпечатком, прежний снят", { timeout: 120_000 }, async () => {
  const s = sandbox();
  const wait = async (what, ready) => {
    for (const end = Date.now() + 40_000; !ready();) { assert.ok(Date.now() < end, what); await new Promise((r) => setTimeout(r, 100)); }
  };
  const pids = [];
  try {
    const code = currentCodeStamp({ env: s.env });
    assert.equal(ensureDaemon(s.env), true);
    await wait("первый поднялся", () => readDaemon(s.env).alive);
    const first = readDaemon(s.env);
    pids.push(first.pid);
    assert.equal(first.code, code);
    assert.equal(ensureDaemon(s.env), false);
    writeFileSync(agentCodeFile(s.env), JSON.stringify({ stamp: "другая версия", changedAt: new Date().toISOString() }));
    assert.equal(ensureDaemon(s.env), true);
    await wait("второй поднялся", () => readDaemon(s.env).alive && readDaemon(s.env).pid !== first.pid);
    pids.push(readDaemon(s.env).pid);
    assert.equal(readDaemon(s.env).code, code, "называет код, который на диске");
    await wait("прежний снят", () => !pidAlive(first.pid));
  } finally {
    stopDaemon(s.env);
    await wait("никого не осталось", () => !pids.some(pidAlive));
    s.done();
  }
});

test("агент завёл бессрочный таймер — спокойная подсказка про срок; владельцу и таймеру со сроком — ничего", () => {
  const agent = { kind: "agent", agentId: "mail" };
  const hint = foreverHint({ id: "t-1", until: null }, agent);
  assert.match(hint, /edit t-1 --until/, "команда для срока — в подсказке");
  assert.match(hint, /постоянная/, "бессрочный таймер для постоянной задачи — нормален, без нажима");
  assert.equal(foreverHint({ id: "t-1", until: "2026-12-30T00:00:00Z" }, agent), "");
  assert.equal(foreverHint({ id: "t-1", until: null }, { kind: "operator" }), "");
  const guide = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "console-core", "agent-guide.md"), "utf8");
  assert.equal((guide.match(/для временной задачи/g) ?? []).length, 2, "памятка Claude и Codex — одной строкой про срок, без крайностей");
});

// --- закончившийся таймер ------------------------------------------------------------------

test("закончился — по сроку until, а не по последнему итогу: «запустили» после конца — всё равно закончился", () => {
  const now = new Date("2026-10-31T12:00:00.000Z");
  assert.equal(timerEnded({ until: "2026-10-31T11:00:00.000Z", nextFireAt: "2026-10-31T13:00:00.000Z" }, now), true, "срок прошёл");
  assert.equal(timerEnded({ until: "2026-10-31T12:30:00.000Z", nextFireAt: "2026-10-31T13:00:00.000Z" }, now), true, "следующий запуск — уже после срока");
  assert.equal(timerEnded({ until: "2026-10-31T14:00:00.000Z", nextFireAt: "2026-10-31T13:00:00.000Z" }, now), false);
  assert.equal(timerEnded({ nextFireAt: "2026-10-31T13:00:00.000Z", lastResult: { status: "finished" } }, now), false, "без срока не кончается");
  // Ошибка, которую чинит этот признак: lastResult «delivered» после конца срока.
  assert.equal(timerEnded({ until: "2026-10-31T11:00:00.000Z", lastResult: { status: "delivered" } }, now), true);
});

test("«Запустить сейчас» у закончившегося — отказ с понятной причиной; продлённый — запускается", () => {
  const s = sandbox();
  try {
    fakeListening(s.env, "mail");
    const timer = addTimer(hourly("mail", { until: at(minutes(90)).toISOString() }), { env: s.env, caller: OPERATOR, now: T0 });
    const late = at(minutes(120));
    tick({ env: s.env, now: late });
    assert.equal(timerEnded(loadTimers(s.env).timers[0], late), true);
    // Прошлый запуск доставлен — иначе новый не встанет (недоставленное не копится).
    markDelivered("mail", readInbox("mail", s.env).map((e) => e.id), { env: s.env, now: late });
    const before = readInbox("mail", s.env).length;
    const result = JSON.stringify(loadTimers(s.env).timers[0].lastResult);
    assert.throws(() => fireNow(timer.id, { env: s.env, caller: OPERATOR, now: late }), (e) => e.key === "timer.error.ended" && /закончился/.test(e.message));
    assert.equal(readInbox("mail", s.env).length, before, "событие не поставлено");
    assert.equal(JSON.stringify(loadTimers(s.env).timers[0].lastResult), result, "итог не переписан");
    updateTimer(timer.id, { until: at(minutes(600)).toISOString() }, { env: s.env, caller: OPERATOR, now: late });
    assert.equal(timerEnded(loadTimers(s.env).timers[0], late), false, "продлили — снова работает");
    fireNow(timer.id, { env: s.env, caller: OPERATOR, now: late });
    assert.equal(readInbox("mail", s.env).length, before + 1);
  } finally { s.done(); }
});

test("пустое название — начало задания, и при создании, и при изменении", () => {
  const s = sandbox();
  try {
    const timer = addTimer(hourly("mail", { title: "" }), { env: s.env, caller: OPERATOR, now: T0 });
    assert.equal(timer.title, "Проверь почту и доложи");
    const changed = updateTimer(timer.id, { title: "  ", prompt: "Собери новости за утро" }, { env: s.env, caller: OPERATOR, now: T0 });
    assert.equal(changed.title, "Собери новости за утро");
  } finally { s.done(); }
});

test("запуски на сутки вперёд: horizonMs продлевает предстоящие за полночь; закончившиеся — не предстоят", () => {
  const day = { start: new Date("2026-10-31T00:00:00.000Z"), end: new Date("2026-11-01T00:00:00.000Z") };
  const now = new Date("2026-10-31T22:00:00.000Z");
  const timers = [
    { id: "t-n", agent: "mail", title: "Ночной", enabled: true, schedule: { kind: "interval", everyMinutes: 180, anchor: "2026-10-31T00:00:00.000Z" }, nextFireAt: "2026-11-01T00:00:00.000Z" },
    { id: "t-e", agent: "mail", title: "Кончился", enabled: true, until: "2026-10-31T20:00:00.000Z", schedule: { kind: "interval", everyMinutes: 60 }, nextFireAt: "2026-10-31T23:00:00.000Z" },
  ];
  const short = dayRuns(timers, {}, { now, day });
  assert.deepEqual(short.runs.map((r) => r.at), [], "до полуночи — ничего");
  const ahead = dayRuns(timers, {}, { now, day, horizonMs: 24 * 3_600_000 });
  assert.deepEqual(ahead.runs.map((r) => `${r.timerId} ${r.at.slice(5, 16)}`),
    ["t-n 11-01T00:00", "t-n 11-01T03:00", "t-n 11-01T06:00", "t-n 11-01T09:00", "t-n 11-01T12:00", "t-n 11-01T15:00", "t-n 11-01T18:00", "t-n 11-01T21:00"]);
});
