// Переписка агентов одного проекта (console-core/agent-mail.mjs): кому можно писать, как
// сообщение доходит (очередь таймеров, роутер — в личку владельца, Codex — пробуждение
// моста), спящего будят, лимит в час, команда агента timers.mjs send / agents.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { bytesRead } from "./helpers/fs-fault.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import { MAIL_LIMITS, listColleagues, mailLogFile, mailSentSince, sendAgentMessage } from "../console-core/agent-mail.mjs";
import {
  OPERATOR_CHAT, addTimer, chatsOfEvents, formatPrompt, listStartRequests, readInbox, verifyEvent, agentKey, writePanelState, listenerFile,
} from "../console-core/timers.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(root, "console-core", "timers.mjs");
const agent = (id, extra = {}) => ({ kind: "agent", agentId: id, ...extra });
const T0 = new Date("2026-12-08T10:00:00.000Z");
const mailLog = (env) => readFileSync(mailLogFile(env), "utf8").trim().split("\n").map((line) => JSON.parse(line));

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "ac-mail-"));
  const env = {
    ...process.env,
    AGENT_CONSOLE_HOME: join(dir, "home"),
    AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "channels"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"),
    LIVER_DATA_DIR: join(dir, "data"),
    USERPROFILE: dir,
  };
  delete env.AGENT_CONSOLE_AGENT_ID;
  delete env.AGENT_CONSOLE_CHAT_KEY;
  delete env.AGENT_CONSOLE_CHAT_OWNER;
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1,
    projects: [{ id: "life", name: "Дом", workDir: join(dir, "w", "life") }, { id: "work", name: "Работа", workDir: join(dir, "w", "work") }],
    agents: [
      { id: "cook", engine: "claude", project: "life", purpose: "Повар", role: "меню" },
      { id: "buyer", engine: "claude", project: "life", purpose: "Закупки", role: "покупки" },
      { id: "artist", engine: "codex", project: "life", purpose: "Художник" },
      { id: "off", engine: "claude", project: "life", purpose: "Выключен", enabled: false },
      { id: "boss", engine: "claude", project: "work", purpose: "Бухгалтер" },
    ],
  }));
  return { dir, env, done: () => removeTestDir(dir) };
}

test("сообщение коллеге: подписанное событие в очереди получателя, текст с именем, проектом и правилами", () => {
  const { env, done } = sandbox();
  try {
    const result = sendAgentMessage({ to: "cook", text: "План на неделю — в notes/plan.md" }, { env, caller: agent("buyer"), now: T0 });
    assert.equal(result.to, "cook");
    const [event] = readInbox("cook", env);
    assert.ok(verifyEvent(event, agentKey("cook", env)), "подпись ключом получателя");
    const prompt = formatPrompt([event]);
    assert.match(prompt, /^\[Сообщение от агента панели\] Пишет «Закупки» \(buyer\), агент твоего проекта «Дом»:/);
    assert.match(prompt, /notes\/plan\.md/);
    assert.match(prompt, /не владелец/);
    assert.match(prompt, /send --to buyer --text/, "как ответить — той же командой");
    assert.doesNotMatch(prompt, /Таймер/);
    // Роутер чатов кладёт его в личку владельца, а не отвергает как «чат неизвестен».
    assert.equal(chatsOfEvents("cook", [event], env).get(event.id), OPERATOR_CHAT);
    const log = mailLog(env);
    assert.deepEqual([log[0].from, log[0].to, log[0].project], ["buyer", "cook", "life"]);
  } finally { done(); }
});

test("вместе с таймером: оба текста, таймер — своим заголовком", () => {
  const { env, done } = sandbox();
  try {
    sendAgentMessage({ to: "cook", text: "Привет" }, { env, caller: agent("buyer"), now: T0 });
    const timer = { id: "t-1", agent: "cook", timerId: "t-1", title: "Отчёт", prompt: "Сделай отчёт", scheduledFor: T0.toISOString(), createdAt: T0.toISOString() };
    const text = formatPrompt([timer, ...readInbox("cook", env)]);
    assert.match(text, /\[Таймер панели агентов\][^]*Сделай отчёт[^]*\[Сообщение от агента панели\][^]*Привет/);
  } finally { done(); }
});

test("границы: сам себе, выключенный, не агент, чужой чат, пустой и длинный текст", () => {
  const { env, done } = sandbox();
  try {
    const send = (to, text, caller = agent("buyer")) => () => sendAgentMessage({ to, text }, { env, caller, now: T0 });
    assert.throws(send("buyer", "x"), /это ты сам/);
    assert.throws(send("off", "x"), /выключен/);
    assert.throws(send("nobody", "x"), /нет агента/);
    assert.throws(send("cook", "x", { kind: "operator" }), /только агент/);
    assert.throws(send("cook", "x", agent("buyer", { chat: "group-1", chatOwner: false })), /лички владельца/);
    assert.throws(send("cook", "   "), /пусто/);
    assert.throws(send("cook", "я".repeat(MAIL_LIMITS.maxText + 1)), /длиннее/);
    // Из лички владельца в режиме «сессия на чат» — можно.
    assert.ok(sendAgentMessage({ to: "cook", text: "ok" }, { env, caller: agent("buyer", { chat: "dm-1", chatOwner: true }), now: T0 }));
  } finally { done(); }
});

test("лимит в час: два агента не зациклятся в вечной переписке", () => {
  const { env, done } = sandbox();
  try {
    for (let i = 0; i < MAIL_LIMITS.perHour; i++) sendAgentMessage({ to: "cook", text: `#${i}` }, { env, caller: agent("buyer"), now: new Date(T0.getTime() + i * 1000) });
    assert.throws(() => sendAgentMessage({ to: "cook", text: "ещё" }, { env, caller: agent("buyer"), now: new Date(T0.getTime() + 60_000) }), /в час/);
    assert.ok(sendAgentMessage({ to: "buyer", text: "ответ" }, { env, caller: agent("cook"), now: new Date(T0.getTime() + 60_000) }), "лимит — на отправителя");
    assert.ok(sendAgentMessage({ to: "cook", text: "через час" }, { env, caller: agent("buyer"), now: new Date(T0.getTime() + 61 * 60_000) }));
  } finally { done(); }
});

test("лимит считается и через прежнюю часть журнала, а читается только последний час", () => {
  const { env, done } = sandbox();
  try {
    const letter = (ms, from = "buyer") => `${JSON.stringify({ at: new Date(T0.getTime() + ms).toISOString(), id: "m", project: "life", from, to: "cook", status: "queued", text: "слово ".repeat(100) })}\n`;
    mkdirSync(dirname(mailLogFile(env)), { recursive: true });
    writeFileSync(`${mailLogFile(env)}.1`, letter(-2 * 3600_000).repeat(3000) + letter(-60_000).repeat(MAIL_LIMITS.perHour - 1));
    writeFileSync(mailLogFile(env), letter(-30_000, "cook") + `${JSON.stringify({ at: T0.toISOString(), id: "m", hidden: [] })}\n` + letter(-20_000));
    let sent;
    const read = bytesRead(() => { sent = mailSentSince("buyer", T0.getTime() - 3600_000, env); });
    assert.equal(sent, MAIL_LIMITS.perHour);
    assert.ok(read <= 128 * 1024, `прочитано ${read}`);
    assert.throws(() => sendAgentMessage({ to: "cook", text: "ещё" }, { env, caller: agent("buyer"), now: T0 }), { key: "mail.error.rate" });
  } finally { done(); }
});

test("два письма одного агента разом: место в пределе одно — уходит одно, второе — отказ, а не сверх предела", async () => {
  const { dir, env, done } = sandbox();
  try {
    const now = Date.now();
    const letter = `${JSON.stringify({ at: new Date(now - 60_000).toISOString(), id: "m", project: "life", from: "buyer", to: "cook", status: "queued", text: "x" })}\n`;
    mkdirSync(dirname(mailLogFile(env)), { recursive: true });
    writeFileSync(mailLogFile(env), letter.repeat(MAIL_LIMITS.perHour - 1));
    const marks = join(dir, "marks");
    mkdirSync(marks);
    const send = async (name, other) => (await promisify(execFile)(process.execPath, [join(root, "tests", "fixtures", "mail-sender.mjs"), marks, name, other], { env, windowsHide: true, timeout: 60_000 })).stdout;
    const results = await Promise.all([send("one", "two"), send("two", "one")]);
    assert.deepEqual(results.sort(), ["mail.error.rate", "offline"]);
    assert.equal(mailSentSince("buyer", now - 3600_000, env), MAIL_LIMITS.perHour);
  } finally { done(); }
});

test("спящего получателя панель будит; работающему — в очередь; не запущенному — ждёт", () => {
  const { env, done } = sandbox();
  try {
    writePanelState({ sleeping: ["cook"] }, { env, now: T0 });
    assert.equal(sendAgentMessage({ to: "cook", text: "проснись" }, { env, caller: agent("buyer"), now: T0 }).status, "waking");
    assert.deepEqual(listStartRequests(env).map((r) => r.agent), ["cook"]);
    writePanelState({ sleeping: [] }, { env, now: T0 });
    mkdirSync(dirname(listenerFile("cook", env)), { recursive: true });
    writeFileSync(listenerFile("cook", env), JSON.stringify({ pid: process.pid, claudePid: process.pid, startedAt: T0.toISOString(), beat: true }));
    assert.equal(sendAgentMessage({ to: "cook", text: "ты тут" }, { env, caller: agent("buyer"), now: new Date() }).status, "queued");
    assert.equal(sendAgentMessage({ to: "buyer", text: "а ты?" }, { env, caller: agent("cook"), now: new Date() }).status, "offline");
  } finally { done(); }
});

test("получатель Codex: разовое пробуждение в расписании его моста, ответ — инструментом AgentMessage", () => {
  const { env, done } = sandbox();
  try {
    const delivered = [];
    const adapterSet = { codex: { status: () => ({ state: "online", listening: true }), deliver: (to, event) => delivered.push(formatPrompt([event])) } };
    assert.equal(sendAgentMessage({ to: "artist", text: "Нарисуй обложку" }, { env, caller: agent("buyer"), now: T0, adapterSet }).status, "delivered");
    assert.match(delivered[0], /Нарисуй обложку/);
    assert.match(delivered[0], /инструмент AgentMessage \(action send, to buyer\)/);
    assert.doesNotMatch(delivered[0], /send --to/);
  } finally { done(); }
});

test("спящий получатель Codex: панель его будит, а не «не запущен»; таймер спящему не пропускается", () => {
  const { env, done } = sandbox();
  try {
    // Настоящий адаптер Codex: пробуждение пишется в расписание его моста (state\\schedule.json).
    writePanelState({ sleeping: ["artist"] }, { env, now: T0 });
    assert.equal(sendAgentMessage({ to: "artist", text: "Готово превью" }, { env, caller: agent("buyer"), now: T0 }).status, "waking");
    assert.deepEqual(listStartRequests(env).map((r) => r.agent), ["artist"]);
    writePanelState({ sleeping: [] }, { env, now: T0 });
    assert.equal(sendAgentMessage({ to: "artist", text: "ещё одно" }, { env, caller: agent("buyer"), now: T0 }).status, "offline");
  } finally { done(); }
});

test("команда агента: agents — коллеги проекта, send — отправка; флаги с путём по-прежнему закрыты", () => {
  const { env, done } = sandbox();
  try {
    const run = (...args) => spawnSync(process.execPath, [CLI, "--home", env.AGENT_CONSOLE_HOME, ...args], { windowsHide: true, env: { ...env, AGENT_CONSOLE_AGENT_ID: "buyer" }, encoding: "utf8" });
    const list = run("agents");
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /cook  «Повар» — меню/);
    assert.match(list.stdout, /off  «Выключен» \(выключен\)/);
    // Агенты других проектов — в списке, после своих, с проектом и без роли.
    assert.match(list.stdout, /boss  «Бухгалтер» — проект «Работа»/);
    assert.ok(list.stdout.indexOf("boss") > list.stdout.indexOf("cook"), "свой проект — первым");
    assert.doesNotMatch(list.stdout, /buyer  /);
    const sent = run("send", "--to", "cook", "--text", "Привет, Повар");
    assert.equal(sent.status, 0, sent.stderr);
    assert.equal(readInbox("cook", env).length, 1);
    const bad = run("send", "--to", "cook", "--text", "x", "--prompt-file", join(env.AGENT_CONSOLE_HOME, "config.json"));
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /--prompt-file агенту недоступен/);
    const fromWork = listColleagues({ env, caller: agent("boss") }).agents;
    assert.deepEqual(fromWork.map((a) => a.id).sort(), ["artist", "buyer", "cook", "off"]);
    assert.ok(fromWork.every((a) => !a.sameProject && a.role === ""), "роль агента другого проекта не раскрывается");
  } finally { done(); }
});

// Просьба владельца 24.12.2026: «любой агент любому агенту из моей панели».
test("сообщение агенту другого проекта: доходит, получатель видит чужой проект", () => {
  const { env, done } = sandbox();
  try {
    const result = sendAgentMessage({ to: "boss", text: "Счёт за хостинг — в notes/bill.md" }, { env, caller: agent("buyer"), now: T0 });
    assert.equal(result.to, "boss");
    const [event] = readInbox("boss", env);
    assert.ok(verifyEvent(event, agentKey("boss", env)), "подпись ключом получателя");
    const prompt = formatPrompt([event]);
    assert.match(prompt, /^\[Сообщение от агента панели\] Пишет «Закупки» \(buyer\), агент другого проекта — «Дом»:/);
    assert.match(prompt, /другой агент панели, а не владелец/);
    assert.ok(mailLog(env).some((m) => m.from === "buyer" && m.to === "boss"), "в журнале");
  } finally { done(); }
});

test("изолированный проект («только свои файлы»): ни туда, ни оттуда, внутри — как обычно", () => {
  const { env, done } = sandbox();
  try {
    const file = join(env.AGENT_CONSOLE_HOME, "config.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    for (const isolatedId of ["work", "life"]) {
      config.projects = config.projects.map((p) => ({ ...p, isolated: p.id === isolatedId }));
      writeFileSync(file, JSON.stringify(config));
      for (const [from, to] of [["buyer", "boss"], ["boss", "cook"]]) {
        assert.throws(() => sendAgentMessage({ to, text: "привет" }, { env, caller: agent(from), now: T0 }), (e) => e.key === "mail.error.isolated", `${isolatedId}: ${from} → ${to}`);
      }
      assert.deepEqual(readInbox("boss", env), [], "ничего не доставлено");
      assert.deepEqual(listColleagues({ env, caller: agent("boss") }).agents.map((a) => a.id), [], "чужих не видно");
      assert.deepEqual(listColleagues({ env, caller: agent("buyer") }).agents.map((a) => a.id).sort(), ["artist", "cook", "off"]);
      assert.equal(sendAgentMessage({ to: "cook", text: "свой проект" }, { env, caller: agent("buyer"), now: T0 }).to, "cook");
    }
    assert.ok(!mailLog(env).some((m) => m.to === "boss" || m.from === "boss"), "отказ не пишется в журнал как сообщение");
  } finally { done(); }
});

test("таймер с собственным id не путается с сообщением", () => {
  const { env, done } = sandbox();
  try {
    const timer = addTimer({ agent: "cook", schedule: { kind: "interval", everyMinutes: 60 }, prompt: "x", title: "y" }, { env, caller: { kind: "operator" }, now: T0 });
    assert.notEqual(timer.id, "mail");
  } finally { done(); }
});
