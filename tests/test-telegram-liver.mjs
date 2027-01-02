// Управление самой панелью из Telegram (docs/ЧАТЫ.md, «Управление панелью: /liver»): меню и подтверждение
// (console-core/telegram-liver.mjs), что вообще можно сделать (liver-actions.mjs), просьба агента
// (liver-ask.mjs), /liver на «Паузе агентов» (liver-paused.mjs). Bot API — поддельный, служба — снимок
// status.json и файлы ответов; команда агента и планировщик таймеров — настоящие процессы.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { beginPause, markStopped, writePause } from "../console-core/agent-pause.mjs";
import { validateCommand } from "../console-core/agent-status.mjs";
import { chatReason } from "../console-core/chat-reason.mjs";
import { createForeignLog } from "../console-core/foreign-log.mjs";
import { availableLanguages, translator } from "../console-core/i18n.mjs";
import { ID_MAX_LENGTH } from "../console-core/id-rules.mjs";
import { LIVER_ACTIONS, askText, liverAction, liverFacts, liverStatusText } from "../console-core/liver-actions.mjs";
import { askLiver } from "../console-core/liver-ask.mjs";
import { claimLiverJob, liverJobValue, parseLiverJob, readLiverJob, updateLiverJob } from "../console-core/liver-jobs.mjs";
import { createPausedListener } from "../console-core/liver-paused.mjs";
import { serviceText } from "../console-core/service-text.mjs";
import { LIVER_FILE, newToken } from "../console-core/telegram-command-base.mjs";
import { createPanelCommands } from "../console-core/telegram-commands.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";
import { killAndWait } from "./helpers/cleanup.mjs";
import { until } from "./helpers/codex-bridge.mjs";
import { AGENT, GROUP, GUEST, OWNER, buttons, command, fakeApi, liverWorld, press } from "./helpers/liver-world.mjs";

const TIMERS = fileURLToPath(new URL("../console-core/timers.mjs", import.meta.url));
const T = translator("en");
const say = (text) => serviceText(text, T);
const SHA = "ab12cd3".padEnd(40, "0");
const label = (id) => T(`liver.action.${id}.button`);
const make = (w, api, extra = {}) => createPanelCommands({ stateDir: w.stateDir, call: api.call, env: w.env, agent: AGENT, stepMs: 10, ...extra });
const pauseAll = (w, keys = ["claude:cook"]) => writePause(markStopped(beginPause(null, keys.map((key) => ({
  key, kind: key.split(":")[0], id: key.split(":")[1], name: key, state: "idle", alive: true, background: [], chats: [],
}))), () => false), w.env);
const record = (w) => JSON.parse(readFileSync(join(w.stateDir, LIVER_FILE), "utf8"));
const edits = (api) => api.of("editMessageText");

/** Меню: данные кнопки действия id. */
async function menu(commands, api) {
  await commands.command(command(OWNER), { known: true });
  const sent = api.of("sendMessage").at(-1);
  const messageId = api.lastId;
  return { sent, messageId, data: (id) => buttons(sent).find((b) => b.text === label(id))?.callback_data };
}
/** Служба ответила на проверку, которой ещё никто не взял. */
async function answerCheck(w, data) {
  const job = await until(() => w.checks().map(({ value }) => parseLiverJob(value)).find(({ id }) => !readLiverJob(w.env, id)), { what: "просьба проверить" });
  claimLiverJob(w.env, job);
  updateLiverJob(w.env, job.id, { state: "done", ok: true, data });
}
/** Меню и выбор действия: вопрос и его кнопки. */
async function choose(commands, api, id) {
  const { messageId, data } = await menu(commands, api);
  await commands.callback(press(data(id), { messageId }));
  const asked = edits(api).at(-1);
  const [yes, no] = buttons(asked).map((b) => b.callback_data);
  return { messageId, asked, yes, no };
}

test("два шага: меню с состоянием, вопрос о выбранном, и только второе нажатие отдаёт команду службе", async (t) => {
  const w = liverWorld(t);
  w.service({ "claude:cook": "idle", "claude:baker": "sleeping", "codex:artist": "crashed" });
  const api = fakeApi();
  const commands = make(w, api);
  const { sent, messageId, data } = await menu(commands, api);
  assert.ok(sent.text.startsWith(say(liverStatusText(liverFacts(w.env), T))), sent.text);
  assert.ok(sent.text.includes("artist"), "кто требует внимания — назван");
  assert.deepEqual(buttons(sent).map((b) => b.text), [label("restart"), label("pause"), label("sleepoff"), T("liver.telegram.close")], "что уже так — не предлагается");

  await commands.callback(press(data("restart"), { messageId }));
  assert.deepEqual(w.commands(), [], "первое нажатие — только вопрос");
  const asked = edits(api).at(-1);
  assert.deepEqual([asked.message_id, asked.text], [messageId, say(`${T("liver.action.restart.ask")}\n\n${T("liver.telegram.hint", { minutes: 2 })}`)]);
  await commands.callback(press(data("restart"), { messageId }));
  assert.deepEqual(w.commands(), [], "та же кнопка меню ещё раз — не подтверждение");

  const yes = buttons(asked)[0].callback_data;
  assert.ok(Buffer.byteLength(yes) <= 64, "callback_data Telegram — до 64 байт");
  await Promise.all([commands.callback(press(yes, { messageId })), commands.callback(press(yes, { messageId }))]);
  const [sentToService, ...more] = w.commands();
  assert.deepEqual(more, [], "двойное нажатие — одна команда");
  const job = parseLiverJob(sentToService.value);
  assert.deepEqual([sentToService.action, job.kind, job.agent], ["liver", "restart", { engine: "claude", id: "cook" }]);
  assert.equal(edits(api).at(-1).text, say(T("liver.action.restart.doing")));
  assert.equal(record(w).state, "queued");
  await commands.command(command(OWNER), { known: true });
  assert.ok(api.of("sendMessage").at(-1).text.endsWith(T("liver.telegram.busy")), "пока идёт — второго не начать");
});

test("без подтверждения владельца — ничего: чужие, группа, подделки, другое действие, истёкший срок, отмена", async (t) => {
  const w = liverWorld(t);
  w.service();
  const api = fakeApi();
  let clock = Date.now();
  const commands = make(w, api, { now: () => clock });
  await commands.command(command(GUEST), { known: true });
  await commands.command(command(OWNER, "/liver", { id: Number(GROUP), type: "supergroup" }), { known: true });
  assert.deepEqual(api.of("sendMessage").map((m) => [m.chat_id, m.text, buttons(m).length]), [GUEST, GROUP].map((chat) => [chat, say(T("liver.telegram.owner_only")), 0]));

  const { messageId, yes, no } = await choose(commands, api, "restart");
  const token = yes.split(":")[2];
  for (const query of [
    press(yes, { from: GUEST, chat: GUEST, messageId }), press(yes, { from: GUEST, messageId }), press(yes, { chat: GROUP, type: "supergroup", messageId }),
    press(yes, { messageId: messageId + 1 }), press(`lvr-liver:restart:${"A".repeat(16)}`, { messageId }),
    press(`lvr-liver:pause:${token}`, { messageId }), press(`lvr-liver:nope:${token}`, { messageId }),
  ]) await commands.callback(query);
  assert.deepEqual(w.commands(), [], "ни одно из этих нажатий не дало команды");
  await commands.callback(press(no, { messageId }));
  await commands.callback(press(yes, { messageId }));
  assert.deepEqual(w.commands(), [], "после отмены кнопка мертва");

  const late = await choose(commands, api, "restart");
  clock += 3 * 60_000;
  await commands.callback(press(late.yes, { messageId: late.messageId }));
  assert.deepEqual(w.commands(), [], "срок вышел");
  assert.equal(edits(api).at(-1).text, say(T("liver.telegram.expired")));
  // Негатив-контроль: верная кнопка в срок.
  const good = await choose(commands, api, "restart");
  await commands.callback(press(good.yes, { messageId: good.messageId }));
  assert.equal(w.commands().length, 1);
});

test("подделка на диске и чужой текст над кнопкой: одно нажатие даёт только вопрос бота своими словами", async (t) => {
  const w = liverWorld(t);
  w.service();
  const api = fakeApi();
  const commands = make(w, api);
  // Агент с оболочкой: сам прислал «посмотреть фото» с такой кнопкой и сам записал запрос вторым шагом.
  const token = newToken();
  writeFileSync(join(w.stateDir, LIVER_FILE), JSON.stringify({ version: 1, token, chatId: OWNER, messageId: 77, state: "asked", step: "confirm", action: "restart", askedAt: Date.now(), expiresAt: Date.now() + 60_000 }));
  await commands.callback(press(`lvr-liver:restart:${token}`, { messageId: 77 }));
  assert.deepEqual(w.commands(), [], "поддельное подтверждение не исполнено");
  const asked = edits(api).at(-1);
  assert.deepEqual([asked.message_id, asked.text], [77, say(`${T("liver.action.restart.ask")}\n\n${T("liver.telegram.hint", { minutes: 2 })}`)]);
  // Процесс сменился между вопросом и нажатием: новый вопроса не задавал — спрашивает сам.
  const other = make(w, api);
  await other.callback(press(buttons(asked)[0].callback_data, { messageId: 77 }));
  assert.deepEqual(w.commands(), []);
  await other.callback(press(buttons(edits(api).at(-1))[0].callback_data, { messageId: 77 }));
  assert.equal(parseLiverJob(w.commands()[0].value).kind, "restart", "второе нажатие под вопросом самого бота");
});

test("вопрос бота не показан (сообщение не правится) — подтверждать нечего", async (t) => {
  const w = liverWorld(t);
  w.service();
  const api = fakeApi();
  const commands = make(w, { call: async (method, payload) => { if (method === "editMessageText") throw new Error("no text in the message"); return api.call(method, payload); } });
  const { messageId, data } = await menu(commands, api);
  await assert.rejects(commands.callback(press(data("restart"), { messageId })));
  assert.ok(!existsSync(join(w.stateDir, LIVER_FILE)), "ключ вопроса не остался под чужими словами");
});

test("процесс сняли между «начинаю» и командой: новый говорит «не начато», а запоздавший прежний не начинает", async (t) => {
  const w = liverWorld(t);
  w.service();
  const api = fakeApi();
  let release;
  const hung = new Promise((done) => { release = done; });
  const slow = { call: async (method, payload) => { const sent = await api.call(method, payload); if (payload.text === say(T("liver.action.sleepoff.doing"))) await hung; return sent; } };
  const first = make(w, slow);
  const { yes, messageId } = await choose(first, api, "sleepoff");
  const going = first.callback(press(yes, { messageId }));
  await until(() => record(w).state === "starting", { what: "отметка «начинаю»" });
  await make(w, api).resume();
  assert.equal(api.of("sendMessage").at(-1).text, say(T("liver.telegram.failed", { reason: T("liver.telegram.not_begun") })));
  release();
  await going;
  assert.deepEqual(w.commands(), [], "сказано «не начато» — значит, и не начнётся");
});

test("причина для чата: одна строка без путей и ключей", () => {
  assert.deepEqual(["no luck", "sleep is off/on", "open '/home/x/y' failed\nstack", "at C:\\a b\\c", "see /home/x", "file:///c", "\n", null].map(chatReason),
    ["no luck", "sleep is off/on", "open … failed", "", "", "", "", ""]);
});

test("пока владелец думал, всё переменилось: служба пропала или делать уже нечего — отказ словами", async (t) => {
  const w = liverWorld(t);
  w.service();
  const api = fakeApi();
  const commands = make(w, api);
  const pause = await choose(commands, api, "pause");
  pauseAll(w);
  await commands.callback(press(pause.yes, { messageId: pause.messageId }));
  assert.equal(edits(api).at(-1).text, say(T("liver.telegram.failed", { reason: T("liver.telegram.nothing") })));
  const resume = await choose(commands, api, "resume");
  w.service({}, { pid: 2 ** 22 + 1 });
  await commands.callback(press(resume.yes, { messageId: resume.messageId }));
  assert.equal(edits(api).at(-1).text, say(T("liver.telegram.failed", { reason: T("liver.status.service.down") })));
  assert.deepEqual(w.commands(), []);
  await commands.command(command(OWNER), { known: true });
  const down = api.of("sendMessage").at(-1);
  assert.deepEqual([down.text, buttons(down)], [say(liverStatusText(liverFacts(w.env), T)), []], "служба не работает — состояние без кнопок");
});

test("новая версия и новое окно — кнопками, когда служба проверила; до ответа их нет", async (t) => {
  const w = liverWorld(t);
  w.service();
  const api = fakeApi();
  const commands = make(w, api);
  const { sent, messageId, data } = await menu(commands, api);
  assert.ok(sent.text.includes(T("liver.status.update.checking")) && !data("update") && !data("winnew"));
  await answerCheck(w, { update: { available: true, latest: "99.1.0", target: SHA }, window: { on: false, ready: true } });
  const redrawn = await until(() => edits(api).at(-1), { what: "меню после проверки" });
  assert.equal(redrawn.message_id, messageId);
  assert.ok(redrawn.text.includes("99.1"), redrawn.text);
  const update = buttons(redrawn).find((b) => b.text === label("update"));
  assert.ok(update && buttons(redrawn).some((b) => b.text === label("winnew")) && !buttons(redrawn).some((b) => b.text === label("winold")));
  await commands.callback(press(update.callback_data, { messageId }));
  const asked = edits(api).at(-1);
  assert.ok(asked.text.includes("99.1") && !asked.text.includes(T("update.rewritten_note")), asked.text);
  await commands.callback(press(buttons(asked)[0].callback_data, { messageId }));
  const sent2 = parseLiverJob(w.commands()[0].value);
  assert.deepEqual([sent2.kind, sent2.commit], ["update", SHA], "ставится названное");
});

test("окно: предлагается другое, чем выбрано; пока новое не готово — ни одного: откроется прежнее", () => {
  const offered = (window) => ["winnew", "winold"].filter((id) => liverAction(id).available({ window, checked: true }));
  assert.deepEqual([{ on: true, ready: true }, { on: false, ready: true }, { on: true, ready: false }, { on: false, ready: false }].map(offered), [["winold"], ["winnew"], [], []]);
});

test("вопрос об обновлении: номер не известен — начало правки; историю переписали — сказано до согласия", (t) => {
  const ask = (update) => askText(liverAction("update"), { update, checked: true }, T);
  assert.ok(ask({ available: true, latest: null, target: SHA }).includes("ab12cd3"));
  const status = liverStatusText({ ...liverFacts(liverWorld(t).env), running: true, sleep: true, checked: true, update: { available: true, latest: null, target: SHA } }, T);
  assert.ok(status.includes("ab12cd3") && !status.includes("?"), status);
  assert.ok(ask({ available: true, latest: "99.1.0", target: SHA, rewritten: true }).endsWith(T("update.rewritten_note")));
});

test("агент просит обновить: номера ещё никто не знает — бот проверяет сам и спрашивает уже с ним", async (t) => {
  const w = liverWorld(t);
  w.service();
  const api = fakeApi();
  const commands = make(w, api);
  const pressRequest = async (update) => {
    await askLiver("update", { env: w.env, caller, send: async () => 901 });
    await commands.callback(press(`lvr-liver:update:${record(w).token}`, { messageId: 901 }));
    assert.equal(edits(api).at(-1).text, say(T("liver.telegram.checking")));
    const seen = edits(api).length;
    await answerCheck(w, { update });
    return until(() => edits(api)[seen], { what: "вопрос после проверки" });
  };
  const none = await pressRequest({ available: false });
  assert.equal(none.text, say(T("liver.telegram.failed", { reason: T("liver.telegram.nothing") })));
  const asked = await pressRequest({ available: true, latest: "99.1.0", target: SHA, rewritten: true });
  assert.ok(asked.text.includes("99.1") && asked.text.includes(T("update.rewritten_note")), asked.text);
  assert.deepEqual(w.commands(), []);
  await until(() => existsSync(join(w.stateDir, LIVER_FILE)), { what: "запрос" });
  await commands.callback(press(buttons(asked)[0].callback_data, { messageId: 901 }));
  assert.equal(parseLiverJob(w.commands()[0].value).commit, SHA);
});

test("действие службы: её ответ — владельцу; пауза — без своего «готово», об отказе говорит", async (t) => {
  const w = liverWorld(t);
  w.service();
  const api = fakeApi();
  const commands = make(w, api);
  const replies = (messageId) => api.of("sendMessage").filter((m) => m.reply_parameters?.message_id === messageId).map((m) => m.text);
  const sleep = await choose(commands, api, "sleepoff");
  await commands.callback(press(sleep.yes, { messageId: sleep.messageId }));
  const [first] = w.commands();
  assert.deepEqual([first.action, first.value], ["sleep", "off"]);
  w.answer(first.id, true, "sleep is off");
  await until(() => replies(sleep.messageId).length, { what: "итог сна" });
  assert.deepEqual(replies(sleep.messageId), [say("sleep is off")]);
  await until(() => !existsSync(join(w.stateDir, LIVER_FILE)), { what: "запрос закрыт" });

  const pause = await choose(commands, api, "pause");
  await commands.callback(press(pause.yes, { messageId: pause.messageId }));
  const second = w.commands().find((c) => c.action === "pause");
  assert.equal(second.value, "on");
  assert.ok(!existsSync(join(w.stateDir, LIVER_FILE)), "агента снимет сама пауза: новому процессу досказывать нечего");
  w.answer(second.id, false, "already paused");
  await until(() => replies(pause.messageId).length, { what: "отказ паузы" });
  assert.deepEqual(replies(pause.messageId), [say(T("liver.telegram.failed", { reason: "already paused" }))]);
});

test("итог дела панели: сказал исполнитель — второго нет; пропал или не начал — говорит новый процесс агента", async (t) => {
  const { stdout } = await promisify(execFile)(process.execPath, ["-p", "process.pid"], { windowsHide: true });
  const gonePid = Number(stdout);
  const awake = setInterval(() => {}, 1000); // ожидания команды процесс не держат: у приёмника его держит опрос Telegram
  t.after(() => clearInterval(awake));
  const cases = [
    ["сказано исполнителем", { state: "done", ok: true, text: "done", reported: true }, null],
    ["сделано, но не сказано", { state: "done", ok: true, text: "done", pid: gonePid }, "done"],
    ["не вышло, и не сказано", { state: "done", ok: false, text: "no luck", pid: gonePid }, "no luck"],
    ["исполнитель пропал", { pid: gonePid }, T("liver.telegram.failed", { reason: T("liver.job.lost") })],
    ["не начал", null, T("liver.telegram.failed", { reason: T("liver.job.not_started") })],
  ];
  for (const [name, state, text] of cases) {
    const w = liverWorld(t);
    w.service();
    const api = fakeApi();
    const before = make(w, api, { stepMs: 60_000 }); // прежний процесс итога не дождётся
    const { yes, messageId } = await choose(before, api, "restart");
    await before.callback(press(yes, { messageId }));
    const [sent] = w.commands();
    w.answer(sent.id, true, "started");
    const job = parseLiverJob(sent.value);
    if (state) { claimLiverJob(w.env, job); updateLiverJob(w.env, job.id, state); }
    const said = api.of("sendMessage").length;
    await make(w, api, { resultMs: 50 }).resume();
    assert.deepEqual(api.of("sendMessage").slice(said).map((m) => m.text), text === null ? [] : [say(text)], name);
    assert.ok(!existsSync(join(w.stateDir, LIVER_FILE)), `${name}: запрос закрыт`);
  }
});

/** Чего владелец из Telegram менять не может: доступ, токены, роли, код 2FA. Каталог — только это. */
const foreignActions = (actions) => actions.filter(({ id, job, command: own }) => !/^[a-z0-9]{1,8}$/.test(id)
  || (job ? !parseLiverJob(liverJobValue(id, newToken(), "claude:cook", id === "update" ? SHA : "")) : !["pause", "sleep"].includes(own?.action) || !["on", "off"].includes(own.value))).map(({ id }) => id);

test("каталог: только перезапуск, обновление, пауза, сон и окно; у каждого действия — тексты на всех языках", () => {
  assert.deepEqual(foreignActions(LIVER_ACTIONS), []);
  assert.deepEqual(foreignActions([{ id: "model", command: { action: "model", value: "x" } }, { id: "access", job: true }, { id: "token", command: { action: "start" } }]), ["model", "access", "token"], "негатив-контроль");
  for (const { id: lang } of availableLanguages()) {
    for (const { id } of LIVER_ACTIONS) for (const part of ["button", "ask", "doing"]) assert.notEqual(translator(lang)(`liver.action.${id}.${part}`), `liver.action.${id}.${part}`, `${lang}: ${id}.${part}`);
  }
});

test("очередь службы: действие liver — только дело, номер и агент известного вида", () => {
  const id = newToken();
  const valid = (value) => { try { validateCommand({ action: "liver", value }); return true; } catch { return false; } };
  for (const kind of ["check", "restart", "update", "winnew", "winold"]) assert.ok(valid(liverJobValue(kind, id, "codex:artist", kind === "update" ? SHA : "")), kind);
  assert.ok(!valid(liverJobValue("update", id, "codex:artist")) && !valid(liverJobValue("restart", id, "codex:artist", SHA)), "правка — у обновления, и только у него");
  // Самый длинный id годится; длиннее — нет. Предел самой очереди — один для служб всех систем (Test-AgentStatus.ps1).
  assert.ok(valid(liverJobValue("update", id, `claude:${"b".repeat(ID_MAX_LENGTH)}`, SHA)));
  assert.ok(!valid(liverJobValue("restart", id, `claude:${"b".repeat(ID_MAX_LENGTH + 1)}`)));
  assert.ok(validateCommand({ action: "pause", value: `program:${"я".repeat(64)}` }));
  for (const value of ["", "restart", `quit:${id}:claude:cook`, `restart:${id}:secretary:x`, `restart:short:claude:cook`, `restart:../../../../ab:claude:cook`, `restart:${id}:claude:../x`, `restart:${id}:claude:cook --x`, `restart:${id}:claude:cook\n`]) {
    assert.ok(!valid(value), JSON.stringify(value));
  }
});

// --- просьба агента ------------------------------------------------------------------------------

const caller = { kind: "agent", agentId: "cook" };
const refusal = async (promise) => { try { await promise; return ""; } catch (error) { return error.key ?? String(error); } };

test("просьба агента: владельцу — вопрос с кнопкой, службе — ничего; нажал — команда", async (t) => {
  const bot = await startFakeBotApi();
  t.after(() => bot.close());
  const w = liverWorld(t, { apiUrl: bot.url });
  w.service();
  const env = { ...w.env, AGENT_CONSOLE_AGENT_ID: "cook", AGENT_CONSOLE_ENGINE: "claude" };
  const { stdout } = await promisify(execFile)(process.execPath, [TIMERS, "--home", w.home, "liver", "restart"], { env, windowsHide: true });
  assert.ok(stdout.includes(translator("ru")("liver.action.restart.button")), stdout);
  const [asked] = bot.sent();
  assert.equal(asked.chat_id, OWNER);
  assert.equal(asked.text, say([T("liver.ask.head", { name: "Cook" }), T("liver.action.restart.ask"), T("liver.ask.next", { minutes: 10 })].join("\n\n")));
  assert.deepEqual(w.commands(), [], "сам агент не включает ничего");

  const api = fakeApi();
  const commands = make(w, api);
  const { messageId } = record(w);
  const yes = buttons(asked)[0].callback_data;
  await commands.callback(press(yes, { from: GUEST, messageId }));
  assert.deepEqual(w.commands(), [], "чужое нажатие");
  await commands.callback(press(yes, { messageId }));
  assert.deepEqual(w.commands(), [], "кнопка под словами агента — ещё не подтверждение");
  const own = edits(api).at(-1);
  assert.equal(own.text, say(`${T("liver.action.restart.ask")}\n\n${T("liver.telegram.hint", { minutes: 2 })}`));
  await commands.callback(press(buttons(own)[0].callback_data, { messageId }));
  assert.equal(parseLiverJob(w.commands()[0].value).kind, "restart");
});

test("просьба, пока прошлая ещё отправляется, — отказ; владелец тем временем открыл /liver — его меню цело", async (t) => {
  const w = liverWorld(t);
  w.service();
  const api = fakeApi();
  const commands = make(w, api);
  let sent = 0;
  let second = "";
  const ask = (send) => askLiver("restart", { env: w.env, caller, send });
  await ask(async () => { sent++; second = await refusal(ask(async () => { sent++; return 902; })); return 901; });
  assert.deepEqual([second, sent, record(w).messageId, record(w).step], ["liver.ask.waiting", 1, 901, "request"]);
  await commands.callback(press(`lvr-liver:no:${record(w).token}`, { messageId: 901 }));

  let menuId = 0;
  const replaced = await refusal(ask(async () => { menuId = (await menu(commands, api)).messageId; return 903; }));
  assert.equal(replaced, "liver.ask.replaced");
  assert.deepEqual([record(w).messageId, record(w).step], [menuId, "menu"]);
});

test("просьба агента: кому и когда отказано", async (t) => {
  const tiny = { id: "tiny", engine: "local", project: "life", purpose: "Tiny" };
  const w = liverWorld(t, { agents: [AGENT, tiny] });
  const sent = [];
  let clock = Date.now();
  const ask = (action = "restart", extra = {}) => askLiver(action, { env: w.env, caller, now: () => clock, send: async (target) => { sent.push(target.chat); return 900 + sent.length; }, ...extra });
  assert.equal(await refusal(ask()), "liver.status.service.down");
  w.service();
  assert.equal(await refusal(ask("restart", { caller: { kind: "operator" } })), "liver.ask.not_agent");
  assert.equal(await refusal(ask("restart", { caller: { ...caller, chat: "grp-1", chatOwner: false } })), "liver.ask.foreign_chat");
  assert.equal(await refusal(ask("restart", { caller: { kind: "agent", agentId: "tiny" } })), "liver.ask.weak");
  for (const action of ["", "quit", "access", "check"]) assert.equal(await refusal(ask(action)), "liver.ask.unknown", action);
  assert.equal(await refusal(ask("resume")), "liver.telegram.nothing");
  w.allow(AGENT, [OWNER, GUEST]);
  assert.equal(await refusal(ask()), "liver.ask.no_owner");
  w.allow(AGENT, [OWNER]);
  assert.equal(await refusal(ask("restart", { send: async () => null })), "liver.ask.not_sent");
  assert.deepEqual(sent, [], "до владельца не дошёл ни один отказ");

  // Неотправленная тоже сочтена: осталось две в этом часе.
  assert.equal(await refusal(ask("restart", { caller: { ...caller, chat: "dm-1", chatOwner: true } })), "", "личка владельца — можно");
  assert.equal(await refusal(ask()), "liver.ask.waiting");
  clock += 11 * 60_000;
  assert.equal(await refusal(ask()), "");
  clock += 11 * 60_000;
  assert.equal(await refusal(ask()), "liver.ask.rate");
  assert.deepEqual(sent, [OWNER, OWNER]);
  clock += 60 * 60_000;
  assert.equal(await refusal(ask()), "", "через час — снова можно");
  assert.deepEqual(w.commands(), []);
});

test("просьба агента, которому недавно писали чужие: вопрос называет их", async (t) => {
  const w = liverWorld(t);
  w.service();
  const texts = [];
  let id = 900;
  const ask = (now) => askLiver("restart", { env: w.env, caller, now: () => now, send: async (target, text) => { texts.push(text); return ++id; } });
  const start = Date.now();
  await ask(start);
  createForeignLog({ stateDir: w.stateDir, agentId: "cook", env: w.env, now: () => new Date(start + 11 * 60_000) })
    .inbound({ chatId: GROUP, chatType: "supergroup", chatTitle: "Club", senderId: GUEST, senderName: "Mallory" });
  await ask(start + 12 * 60_000);
  assert.ok(!texts[0].includes("Mallory") && texts[1].includes("Mallory"), texts.join("\n---\n"));
});

// --- пауза ------------------------------------------------------------------------------------------

test("пауза: планировщик отвечает на /liver за остановленного агента, очередь агенту оставляет, «Продолжить» снимает паузу", { timeout: 90_000 }, async (t) => {
  const bot = await startFakeBotApi();
  t.after(() => bot.close());
  const w = liverWorld(t, { apiUrl: bot.url });
  const alive = () => w.service({ "claude:cook": "closed" });
  alive();
  pauseAll(w);
  const asked = command(OWNER);
  bot.push({ message: command(GUEST) });
  bot.push({ message: { ...command(OWNER), text: "hello", entities: [] } });
  bot.push({ message: asked });
  const daemon = spawn(process.execPath, [TIMERS, "--home", w.home, "daemon"], { env: { ...w.env, AGENT_CONSOLE_PAUSED_LOOK_MS: "200" }, stdio: "ignore", windowsHide: true });
  w.closing(() => killAndWait(daemon));
  const beat = setInterval(alive, 5000);
  w.closing(() => clearInterval(beat));

  const shown = await until(() => bot.sent()[0], { what: "меню на паузе" });
  const resume = buttons(shown).find((b) => b.text === label("resume"));
  assert.ok(resume, JSON.stringify(shown));
  const { messageId } = await until(() => existsSync(join(w.stateDir, LIVER_FILE)) && record(w), { what: "запрос" });
  bot.push({ callback_query: press(resume.callback_data, { messageId }) });
  const confirm = await until(() => bot.sent("editMessageText").map(buttons).find((list) => list[0]?.text === label("resume") && list.length === 2), { what: "вопрос" });
  assert.deepEqual(w.commands(), []);
  bot.push({ callback_query: press(confirm[0].callback_data, { messageId }) });
  const [lifted] = await until(() => w.commands().length && w.commands(), { what: "команда снять паузу" });
  assert.deepEqual([lifted.action, lifted.value], ["pause", "off"]);
  assert.deepEqual(bot.sent().map((m) => String(m.chat_id)), [OWNER], "постороннему и на обычное сообщение — ничего");
  assert.ok(bot.calls.filter((c) => c.method === "getUpdates").every((c) => c.body.offset === 0), "очередь агента не подтверждена");

  // Агент поднялся и получил ту же /liver: второго ответа нет, на новую — есть.
  const api = fakeApi();
  const commands = make(w, api);
  await commands.command(asked, { known: true });
  assert.deepEqual(api.calls, []);
  await commands.command(command(OWNER), { known: true });
  assert.equal(api.of("sendMessage").length, 1);
});

test("пауза: бот работающего агента не спрашивается, а без паузы — ничей", async (t) => {
  const baker = { ...AGENT, id: "baker" };
  const w = liverWorld(t, { agents: [AGENT, baker] });
  w.service({ "claude:cook": "working", "claude:baker": "closed" });
  const asked = [];
  const listener = createPausedListener({ env: w.env, tokenOf: (agent) => { asked.push(agent.id); return ""; } });
  await listener.look();
  assert.deepEqual(asked, [], "паузы нет");
  pauseAll(w, ["claude:cook", "claude:baker"]);
  await listener.look();
  assert.deepEqual(asked, ["baker"]);
});

test("пауза: прошлое действие уже кончилось — планировщик не считает его идущим и даёт снять паузу", async (t) => {
  const bot = await startFakeBotApi();
  t.after(() => bot.close());
  const w = liverWorld(t, { apiUrl: bot.url });
  w.service({ "claude:cook": "closed" });
  pauseAll(w);
  const jobId = newToken();
  const job = parseLiverJob(liverJobValue("update", jobId, "claude:cook", SHA));
  const left = (state) => {
    writeFileSync(join(w.stateDir, LIVER_FILE), JSON.stringify({ version: 1, token: newToken(), chatId: OWNER, messageId: 77, state: "queued", step: "confirm", action: "update", queuedAt: Date.now(), jobId, commandId: newToken() }));
    updateLiverJob(w.env, jobId, state);
  };
  claimLiverJob(w.env, job);
  left({ state: "running", pid: process.pid });
  // Негатив-контроль: дело идёт — второго не начать.
  bot.push({ message: command(OWNER) });
  const listener = createPausedListener({ env: w.env });
  await listener.look();
  assert.ok(bot.sent().at(-1).text.endsWith(T("liver.telegram.busy")), bot.sent().at(-1).text);
  left({ state: "done", ok: true, text: "done", reported: true });
  bot.push({ message: command(OWNER) });
  await createPausedListener({ env: w.env }).look();
  const shown = bot.sent().at(-1);
  assert.ok(buttons(shown).some((b) => b.text === label("resume")), JSON.stringify(shown));
  assert.ok(!bot.sent().some((m) => m.text === say("done")), "сказанное исполнителем не повторяется");
});

test("пауза: спящего, которого служба могла ещё спрашивать, сразу не спрашивают", async (t) => {
  const w = liverWorld(t);
  w.service({ "claude:cook": "sleeping" });
  pauseAll(w);
  const asked = [];
  let ahead = 0;
  const listener = createPausedListener({ env: w.env, now: () => Date.now() + ahead, tokenOf: (agent) => { asked.push(agent.id); return ""; } });
  await listener.look();
  assert.deepEqual(asked, [], "проба службы ещё могла идти");
  ahead = 31_000;
  await listener.look();
  assert.deepEqual(asked, ["cook"]);
});

test("уборка дел: только свои старые записи; папка — ссылка — не обходится", (t) => {
  const old = new Date(Date.now() - 48 * 3600_000);
  const fill = (dir) => {
    mkdirSync(dir, { recursive: true });
    for (const name of [`${"a".repeat(16)}.json`, "notes.json", "readme.txt"]) { writeFileSync(join(dir, name), "{}"); utimesSync(join(dir, name), old, old); }
    return dir;
  };
  const claim = (w) => assert.equal(claimLiverJob(w.env, parseLiverJob(liverJobValue("check", "b".repeat(16), "claude:cook"))), true);
  const w = liverWorld(t);
  const dir = fill(join(w.home, "runtime", "liver-jobs"));
  claim(w);
  assert.deepEqual(readdirSync(dir).sort(), [`${"b".repeat(16)}.json`, "notes.json", "readme.txt"]);
  const linked = liverWorld(t);
  const outside = fill(join(linked.dir, "outside"));
  symlinkSync(outside, join(linked.home, "runtime", "liver-jobs"), "junction");
  claim(linked);
  assert.ok(existsSync(join(outside, `${"a".repeat(16)}.json`)), "за ссылкой ничего не удалено");
});

test("дело панели берётся один раз", (t) => {
  const w = liverWorld(t);
  const job = parseLiverJob(liverJobValue("restart", newToken(), "claude:cook"));
  assert.equal(claimLiverJob(w.env, job), true);
  assert.equal(claimLiverJob(w.env, job), false);
  assert.equal(readLiverJob(w.env, job.id).pid, process.pid);
});
