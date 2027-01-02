// Команды владельца в Telegram у агента под мостом Codex (console-core/telegram-commands.mjs,
// docs/ЧАТЫ.md, «Команды владельца в Telegram»): настоящий bridge.mjs, поддельный Telegram
// (fixtures/fake-bot-api.mjs) и поддельный app-server. /restart и /effort до Codex не доходят;
// кнопка владельца — команда супервизору или правка реестра; итог перезапуска пишет уже новый мост.
import "./fixtures/clean-agent-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { translator } from "../console-core/i18n.mjs";
import { isServiceText, serviceText } from "../console-core/service-text.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";
import { killAndWait } from "./helpers/cleanup.mjs";
import { bridgeUp, closeBridges, requests, startBridge as launchBridge, turnText, until } from "./helpers/codex-bridge.mjs";

const OWNER = "111";
const GUEST = "222";
const GROUP = -100;
const ME = "agent_one_bot";

const texts = (key) => ["ru", "en"].map((lang) => { const tr = translator(lang); return serviceText(tr(key, { name: "cx" }), tr); });

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "codex-restart-"));
  const s = { root, home: join(root, "home"), stateDir: join(root, "agent", "state"), work: join(root, "work"), log: join(root, "codex.jsonl"), accessFile: join(root, "agent", "access.json") };
  // Уборка — после остановки моста: app-server держит рабочую папку своей текущей.
  t.after(() => closeBridges(s));
  for (const dir of [s.home, s.stateDir, s.work, join(s.home, "security"), join(s.home, "runtime")]) mkdirSync(dir, { recursive: true });
  // Владелец — из включённой 2FA (секрет и ключ подписи).
  writeFileSync(join(s.home, "security", "totp.json"), JSON.stringify({ secret: "JBSWY3DPEHPK3PXP", ownerUserId: OWNER }));
  writeFileSync(join(s.home, "security", "guard.key"), "k".repeat(32));
  writeFileSync(s.accessFile, JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER, GUEST], groups: { [String(GROUP)]: { requireMention: false, allowFrom: [] } } }));
  utimesSync(s.accessFile, new Date(), new Date(Date.now() + 1000));
  // Служба панели работает: свежий снимок с живым процессом.
  writeFileSync(join(s.home, "runtime", "status.json"), JSON.stringify({ writtenAt: new Date().toISOString(), supervisor: { pid: process.pid, mode: "test" }, agents: [] }));
  return s;
}

function startBridge(s, bot, rules = []) {
  return launchBridge(s, bot, [...rules, { match: "", steps: [{ final: { message: "ответ агента" } }] }], { routing: { mode: "shared", unaddressed: "all" } });
}

const turnInputs = (s) => requests(s, "turn/start").map(turnText);
const sentTo = (bot, chat) => bot.sent("sendMessage").filter((b) => String(b.chat_id) === String(chat));
let nextMessage = 100;
const message = (chat, from, text, type = "private") => ({ message: {
  message_id: ++nextMessage, date: Math.floor(Date.now() / 1000), chat: { id: Number(chat), type, ...(type === "private" ? {} : { title: "Team" }) },
  from: { id: Number(from), username: `u${from}` }, text, entities: [{ type: "bot_command", offset: 0, length: text.length }],
} });

test("мост Codex: /restart — меню у владельца, отказы, кнопка владельца — команда супервизору, итог — от нового моста", { timeout: 180_000 }, async (t) => {
  const s = setup(t);
  const bot = await startFakeBotApi({ username: ME });
  const first = startBridge(s, bot);
  await bridgeUp(first);

  const menu = await until(() => bot.calls.find((c) => c.method === "setMyCommands"), { what: () => `меню бота\n${first.output()}` });
  assert.deepEqual(menu.body.scope, { type: "chat", chat_id: OWNER });
  assert.deepEqual(menu.body.commands.map((c) => c.command), ["status", "new", "help", "restart", "model", "effort", "liver"]);
  // Меню пишется до первого опроса: опрос ждём, а не проверяем сразу.
  const poll = await until(() => bot.calls.find((c) => c.method === "getUpdates"), { what: "первый опрос" });
  assert.ok(poll.body.allowed?.includes("callback_query"), "мост просит нажатия кнопок");

  bot.push(message(GROUP, OWNER, "/restart", "supergroup"));
  bot.push(message(GUEST, GUEST, "/restart"));
  bot.push(message(OWNER, OWNER, "/restart"));
  const asked = await until(() => sentTo(bot, OWNER).find((b) => b.reply_markup), { what: () => `вопрос с кнопками\n${first.output()}` });
  assert.ok(isServiceText(asked.text), asked.text);
  await until(() => sentTo(bot, GROUP).length && sentTo(bot, GUEST).length, { what: "отказы" });
  for (const chat of [GROUP, GUEST]) assert.ok(texts("restart.telegram.owner_only").includes(sentTo(bot, chat)[0].text), `отказ ${chat}`);

  // Запрос записывается, когда Telegram вернул номер сообщения с кнопками, — чуть позже отправки.
  const request = await until(() => { try { return JSON.parse(readFileSync(join(s.stateDir, "panel-restart.json"), "utf8")); } catch { return null; } }, { what: "запрос перезапуска" });
  const yes = asked.reply_markup.inline_keyboard[0][0].callback_data;
  bot.push({ callback_query: { id: "c0", from: { id: Number(GUEST) }, data: yes, message: { message_id: request.messageId, date: 1, chat: { id: Number(GUEST), type: "private" } } } });
  bot.push({ callback_query: { id: "c1", from: { id: Number(OWNER) }, data: yes, message: { message_id: request.messageId, date: 1, chat: { id: Number(OWNER), type: "private" } } } });
  const commandsDir = join(s.home, "runtime", "commands");
  const commands = () => (existsSync(commandsDir) ? readdirSync(commandsDir).filter((n) => n.endsWith(".json")).map((n) => JSON.parse(readFileSync(join(commandsDir, n), "utf8"))) : []);
  const [command] = await until(() => (commands().length ? commands() : null), { what: () => `команда супервизору\n${first.output()}` });
  assert.deepEqual([command.action, command.target], ["restart", "codex:cx"]);
  await until(() => bot.sent("answerCallbackQuery").length >= 2, { what: "ответы на нажатия" });
  assert.equal(bot.sent("answerCallbackQuery").length, 2, "на оба нажатия — ответ");
  assert.ok(!turnInputs(s).some((text) => text.includes("/restart")), "Codex команды не видел");

  // Супервизор перезапустил: ответ в results, мост — новый.
  mkdirSync(join(s.home, "runtime", "results"), { recursive: true });
  writeFileSync(join(s.home, "runtime", "results", `${command.id}.json`), JSON.stringify({ id: command.id, ok: true, message: "restarting", at: new Date().toISOString() }));
  await first.stop();
  const second = startBridge(s, bot);
  const done = await until(() => sentTo(bot, OWNER).find((b) => b.reply_parameters?.message_id === request.messageId), { what: () => `итог перезапуска\n${second.output()}` });
  assert.ok(texts("restart.telegram.done").includes(done.text), done.text);
  assert.equal(commands().length, 1, "второй команды нет");
});

test("мост Codex: ход завис — /restart и кнопка работают; после перезапуска ждавшее сообщение исполнено, вопрос не повторён", { timeout: 180_000 }, async (t) => {
  const s = setup(t);
  const bot = await startFakeBotApi({ username: ME });
  const first = startBridge(s, bot, [{ match: "завис", hangTurnStart: true }]);
  await bridgeUp(first);
  bot.push(message(OWNER, OWNER, "завис"));
  await until(() => turnInputs(s).some((text) => text.includes("завис")), { what: () => `ход без ответа\n${first.output()}` });
  bot.push(message(OWNER, OWNER, "ждавшее"));
  bot.push(message(OWNER, OWNER, "/restart"));
  // Справка разговора не меняет — и её зависший ход не держит.
  bot.push(message(OWNER, OWNER, "/status"));
  const busyWords = ["ru", "en"].flatMap((lang) => ["busy", "idle"].map((key) => translator(lang)(`codex.status.${key}`)));
  await until(() => sentTo(bot, OWNER).some((b) => busyWords.some((word) => String(b.text).includes(word))), { what: () => `ответ на /status\n${first.output()}` });
  const questions = () => sentTo(bot, OWNER).filter((b) => b.reply_markup);
  const asked = await until(() => questions()[0], { what: () => `вопрос с кнопками\n${first.output()}` });
  const request = await until(() => { try { return JSON.parse(readFileSync(join(s.stateDir, "panel-restart.json"), "utf8")); } catch { return null; } }, { what: "запрос перезапуска" });
  bot.push({ callback_query: { id: "h1", from: { id: Number(OWNER) }, data: asked.reply_markup.inline_keyboard[0][0].callback_data, message: { message_id: request.messageId, date: 1, chat: { id: Number(OWNER), type: "private" } } } });
  const commandsDir = join(s.home, "runtime", "commands");
  const commands = () => (existsSync(commandsDir) ? readdirSync(commandsDir).filter((n) => n.endsWith(".json")) : []);
  await until(() => commands().length, { what: () => `команда супервизору\n${first.output()}` });
  assert.ok(!turnInputs(s).some((text) => text.includes("ждавшее")), "сообщение за зависшим ходом ещё ждёт");

  // Зависший мост сам не выходит — супервизор его снимает.
  await killAndWait(first.child, { signal: "SIGKILL", what: "зависший мост" });
  const second = startBridge(s, bot);
  await until(() => turnInputs(s).some((text) => text.includes("ждавшее")), { what: () => `ждавшее исполнено\n${second.output()}` });
  const last = bot.push(message(OWNER, OWNER, "после"));
  await until(() => bot.calls.some((c) => c.method === "getUpdates" && c.body.offset > last.update_id), { what: () => `всё принято\n${second.output()}` });
  assert.equal(questions().length, 1, "второго вопроса нет");
  assert.equal(commands().length, 1, "второй команды нет");
});

test("мост Codex: /effort владельца — шкала Codex кнопками, выбор — реестр, предложение перезапуска; Codex команды не видел", { timeout: 180_000 }, async (t) => {
  const s = setup(t);
  writeFileSync(join(s.home, "config.json"), JSON.stringify({
    version: 1, projects: [{ id: "p", name: "P", workDir: s.work }], agents: [{ id: "cx", engine: "codex", project: "p", purpose: "Помощник" }],
  }));
  const bot = await startFakeBotApi({ username: ME });
  const bridge = startBridge(s, bot);
  await until(() => bot.calls.find((c) => c.method === "getUpdates"), { what: () => `первый опрос\n${bridge.output()}` });
  bot.push(message(OWNER, OWNER, "/effort"));
  const asked = await until(() => sentTo(bot, OWNER).find((b) => b.reply_markup), { what: () => `варианты ступени\n${bridge.output()}` });
  assert.ok(isServiceText(asked.text), asked.text);
  const buttons = asked.reply_markup.inline_keyboard.flat();
  assert.equal(buttons.length, 8, "семь ступеней Codex и «Отмена»");
  const request = await until(() => { try { return JSON.parse(readFileSync(join(s.stateDir, "panel-effort.json"), "utf8")); } catch { return null; } }, { what: "запрос ступени" });
  bot.push({ callback_query: { id: "e1", from: { id: Number(OWNER) }, data: buttons[1].callback_data, message: { message_id: request.messageId, date: 1, chat: { id: Number(OWNER), type: "private" } } } });
  const effort = () => JSON.parse(readFileSync(join(s.home, "config.json"), "utf8")).agents[0].effort;
  await until(() => effort() === "low", { what: () => `ступень в реестре\n${bridge.output()}` });
  const offer = await until(() => bot.calls.find((c) => c.method === "editMessageText" && c.body.reply_markup), { what: "предложение перезапуска" });
  assert.match(offer.body.reply_markup.inline_keyboard[0][0].callback_data, /^lvr-restart:yes:/);
  assert.ok(!turnInputs(s).some((text) => text.includes("/effort")), "Codex команды не видел");
});
