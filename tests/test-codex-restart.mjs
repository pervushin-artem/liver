// Команды владельца в Telegram у агента под мостом Codex (console-core/telegram-commands.mjs,
// docs/ЧАТЫ.md, «Команды владельца в Telegram»): настоящий bridge.mjs, поддельный Telegram
// (fixtures/fake-bot-api.mjs) и поддельный app-server. /restart и /effort до Codex не доходят;
// кнопка владельца — команда супервизору или правка реестра; итог перезапуска пишет уже новый мост.
import "./fixtures/clean-agent-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { translator } from "../console-core/i18n.mjs";
import { isServiceText, serviceText } from "../console-core/service-text.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const BRIDGE = join(ROOT, "codex-bridge", "bridge.mjs");
const TELEGRAM_REDIRECT = pathToFileURL(join(ROOT, "tests", "fixtures", "telegram-redirect.mjs")).href;
const CODEX_REDIRECT = pathToFileURL(join(ROOT, "tests", "fixtures", "codex-redirect.mjs")).href;
const TOKEN = "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "111";
const GUEST = "222";
const GROUP = -100;
const ME = "agent_one_bot";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { timeoutMs = 30_000, what = "условие" } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`не дождались: ${typeof what === "function" ? what() : what}`);
    await sleep(50);
  }
}
const texts = (key) => ["ru", "en"].map((lang) => { const tr = translator(lang); return serviceText(tr(key, { name: "cx" }), tr); });

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "codex-restart-"));
  const s = { root, home: join(root, "home"), stateDir: join(root, "agent", "state"), work: join(root, "work"), log: join(root, "codex.jsonl"), accessFile: join(root, "agent", "access.json"), stops: [] };
  // Уборка — после остановки моста: app-server держит рабочую папку своей текущей.
  t.after(async () => { for (const stop of s.stops) await stop(); rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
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

function startBridge(s, bot) {
  const scriptFile = join(s.root, "script.json");
  writeFileSync(scriptFile, JSON.stringify([{ match: "", steps: [{ final: { message: "ответ агента" } }] }]));
  const env = {
    ...process.env, USERPROFILE: s.root, HOME: s.root, AGENT_CONSOLE_HOME: s.home,
    TELEGRAM_BOT_TOKEN: TOKEN, FAKE_TELEGRAM_URL: bot.url, CODEX_CLI_PATH: "fake-codex", FAKE_CODEX_SCRIPT: scriptFile, FAKE_CODEX_LOG: s.log,
    CODEX_TELEGRAM_ENGINE: "codex", CODEX_TELEGRAM_STATE_DIR: s.stateDir, CODEX_TELEGRAM_WORKSPACE: s.work,
    CODEX_TELEGRAM_ACCESS_FILE: s.accessFile, CODEX_TELEGRAM_AGENT_NAME: "Помощник", CODEX_AGENT_OWNER: "cx", AGENT_CONSOLE_AGENT_ID: "cx",
    CODEX_TELEGRAM_CHAT_ROUTING: JSON.stringify({ mode: "shared", unaddressed: "all" }),
  };
  const child = spawn(process.execPath, ["--import", TELEGRAM_REDIRECT, "--import", CODEX_REDIRECT, BRIDGE], { cwd: s.work, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  const exited = new Promise((r) => child.once("exit", r));
  // Остановка, как у панели: stop.request — мост сам закрывает app-server и выходит.
  const stop = async () => {
    if (child.exitCode === null) {
      writeFileSync(join(s.stateDir, "stop.request"), "interrupt");
      const done = await Promise.race([exited.then(() => true), sleep(15_000).then(() => false)]);
      if (!done) { child.kill(); await exited; }
    }
  };
  s.stops.push(stop);
  return { child, stop, output: () => output };
}

const turnInputs = (s) => (existsSync(s.log) ? readFileSync(s.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
  .filter((e) => e.request === "turn/start").map((e) => e.params.input.filter((i) => i.type === "text").map((i) => i.text).join("\n"));
const sentTo = (bot, chat) => bot.sent("sendMessage").filter((b) => String(b.chat_id) === String(chat));
let nextMessage = 100;
const message = (chat, from, text, type = "private") => ({ message: {
  message_id: ++nextMessage, date: Math.floor(Date.now() / 1000), chat: { id: Number(chat), type, ...(type === "private" ? {} : { title: "Team" }) },
  from: { id: Number(from), username: `u${from}` }, text, entities: [{ type: "bot_command", offset: 0, length: text.length }],
} });

test("мост Codex: /restart — меню у владельца, отказы, кнопка владельца — команда супервизору, итог — от нового моста", { timeout: 180_000 }, async (t) => {
  const s = setup(t);
  const bot = await startFakeBotApi({ username: ME });
  t.after(() => bot.close());
  const first = startBridge(s, bot);
  await until(() => existsSync(join(s.stateDir, "bridge.pid")) || first.child.exitCode !== null, { what: "мост поднялся" });
  assert.equal(first.child.exitCode, null, first.output());

  const menu = await until(() => bot.calls.find((c) => c.method === "setMyCommands"), { what: () => `меню бота\n${first.output()}` });
  assert.deepEqual(menu.body.scope, { type: "chat", chat_id: OWNER });
  assert.deepEqual(menu.body.commands.map((c) => c.command), ["status", "new", "help", "restart", "model", "effort"]);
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

test("мост Codex: /effort владельца — шкала Codex кнопками, выбор — реестр, предложение перезапуска; Codex команды не видел", { timeout: 180_000 }, async (t) => {
  const s = setup(t);
  writeFileSync(join(s.home, "config.json"), JSON.stringify({
    version: 1, projects: [{ id: "p", name: "P", workDir: s.work }], agents: [{ id: "cx", engine: "codex", project: "p", purpose: "Помощник" }],
  }));
  const bot = await startFakeBotApi({ username: ME });
  t.after(() => bot.close());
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
