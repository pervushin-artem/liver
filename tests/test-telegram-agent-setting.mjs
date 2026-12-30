// Модель и ступень рассуждения из Telegram: /model и /effort (console-core/telegram-agent-setting.mjs,
// docs/ЧАТЫ.md, «Команды владельца в Telegram»). Варианты — из данных движка (Claude, Codex, модель
// этой машины, DeepSeek), выбор — та же правка реестра, что у веб-панели, с историей агента и
// предложением перезапуска тем же /restart. Bot API — поддельный вызов, всё — во временных каталогах.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readEvents } from "../console-core/agent-history.mjs";
import { translator } from "../console-core/i18n.mjs";
import { agentStateDir } from "../console-core/paths.mjs";
import { isServiceText, serviceText } from "../console-core/service-text.mjs";
import { createPanelCommands } from "../console-core/telegram-commands.mjs";

const OWNER = "7001";
const GUEST = "7002";
const GROUP = "-1009001";
const T = translator("en");
const say = (key, params = {}, name = "cook") => serviceText(T(key, { name, ...params }), T);

function sandbox(t, { running = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tg-setting-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const env = {
    ...process.env, AGENT_CONSOLE_HOME: join(dir, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "channels"), AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"),
    LIVER_DATA_DIR: join(dir, "data"), CODEX_HOME: join(dir, "codex-home"), USERPROFILE: dir, HOME: dir, AGENT_CONSOLE_LANG: "en", AGENT_CONSOLE_TEST: "1",
  };
  const home = env.AGENT_CONSOLE_HOME;
  const stateDir = join(dir, "bot-state");
  for (const d of [join(home, "runtime"), stateDir, env.CODEX_HOME]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    version: 1, language: "en", projects: [{ id: "life", name: "Home", workDir: join(dir, "w") }],
    agents: [
      { id: "cook", engine: "claude", project: "life", purpose: "Cook", defaultModel: "claude-opus-5-6" },
      { id: "cx", engine: "codex", project: "life", purpose: "Coder" },
      { id: "lm", engine: "local", project: "life", purpose: "Local" },
      { id: "ds", engine: "deepseek", project: "life", purpose: "Cloud" },
    ],
  }));
  if (running) writeFileSync(join(home, "runtime", "status.json"), JSON.stringify({ writtenAt: new Date().toISOString(), supervisor: { pid: process.pid, mode: "test" }, agents: [] }));
  const commandsDir = join(home, "runtime", "commands");
  const commands = () => (existsSync(commandsDir) ? readdirSync(commandsDir).filter((n) => n.endsWith(".json")).map((n) => JSON.parse(readFileSync(join(commandsDir, n), "utf8"))) : []);
  const agent = (id) => JSON.parse(readFileSync(join(home, "config.json"), "utf8")).agents.find((a) => a.id === id);
  return { dir, env, home, stateDir, commands, agent };
}

function fakeApi() {
  const calls = [];
  let next = 500;
  const call = async (method, payload) => {
    calls.push({ method, payload });
    if (method === "sendMessage") return { message_id: ++next, date: 1, chat: { id: Number(payload.chat_id) }, text: payload.text };
    return true;
  };
  return { calls, call, of: (method) => calls.filter((c) => c.method === method).map((c) => c.payload) };
}

let nextId = 1;
const entities = (text) => [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }];
const dm = (from, text) => ({ message_id: nextId++, date: 1, chat: { id: Number(from), type: "private" }, from: { id: Number(from), is_bot: false }, text, entities: entities(text) });
const inGroup = (from, text) => ({ message_id: nextId++, date: 1, chat: { id: Number(GROUP), type: "supergroup", title: "G" }, from: { id: Number(from), is_bot: false }, text, entities: entities(text) });
const press = (data, messageId, { from = OWNER, chat = OWNER, type = "private" } = {}) => ({
  id: `cq${nextId++}`, from: { id: Number(from), is_bot: false }, data, message: { message_id: messageId, date: Math.floor(Date.now() / 1000), chat: { id: Number(chat), type } },
});

const make = (s, api, id = "cook", engine = "claude", extra = {}) => createPanelCommands({
  stateDir: s.stateDir, call: api.call, env: s.env, agent: { engine, id }, ownerOf: () => OWNER, stepMs: 10, ...extra,
});

/** Команда владельца: последнее сообщение с кнопками, его номер и кнопки по порядку. */
async function ask(commands, api, text) {
  await commands.command(dm(OWNER, text), { known: true });
  const asked = api.of("sendMessage").at(-1);
  const messageId = 500 + api.of("sendMessage").length;
  return { asked, messageId, buttons: asked.reply_markup?.inline_keyboard.flat() ?? [] };
}

test("/model у Claude: модели каталога с отметкой нынешней; выбор — реестр, model.txt и история; «Перезапустить сейчас» — тот же restart", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  const commands = make(s, api);
  const { asked, messageId, buttons } = await ask(commands, api, "/model");
  assert.ok(isServiceText(asked.text), asked.text);
  assert.equal(asked.text, say("agent_setting.telegram.model_ask", { current: "Opus 5.6", minutes: 2 }));
  assert.deepEqual(buttons.map((b) => b.text), ["Fable 5.2", "✓ Opus 5.6", "Sonnet 5.6", "Haiku 5.5", T("agent_setting.telegram.cancel")]);
  assert.deepEqual(asked.reply_markup.inline_keyboard.map((row) => row.length), [2, 2, 1], "по две в ряд, «Отмена» отдельно");
  for (const b of buttons) assert.match(b.callback_data, /^lvr-model:(\d|x):[A-Za-z0-9_-]{16}$/);
  assert.ok(buttons.every((b) => Buffer.byteLength(b.callback_data) <= 64), "callback_data Telegram — до 64 байт");
  assert.deepEqual(s.commands(), [], "до выбора — ничего");

  await commands.callback(press(buttons[2].callback_data, messageId));
  assert.equal(s.agent("cook").defaultModel, "claude-sonnet-5-6");
  assert.equal(readFileSync(join(agentStateDir("cook", s.env), "model.txt"), "utf8"), "claude-sonnet-5-6", "лаунчер Claude читает model.txt — как у веб-панели");
  assert.deepEqual(readEvents("cook", { env: s.env }).entries.map((e) => [e.kind, e.params?.from, e.params?.to]), [["model", "claude-opus-5-6", "claude-sonnet-5-6"]]);
  const offer = api.of("editMessageText").at(-1);
  const prefix = say("agent_setting.telegram.model_set", { from: "Opus 5.6", to: "Sonnet 5.6" });
  assert.equal(offer.text, serviceText(`${prefix}\n\n${T("restart.telegram.offer", { minutes: 2 })}`, T));
  const [now, later] = offer.reply_markup.inline_keyboard.flat();
  assert.deepEqual([now.text, later.text], [T("restart.telegram.now"), T("restart.telegram.later_button")]);
  assert.match(now.callback_data, /^lvr-restart:yes:/);

  // Повтор нажатия на модель (двойное касание) — ничего: запрос забран, а кнопки перезапуска на том же сообщении остаются.
  await commands.callback(press(buttons[0].callback_data, messageId));
  assert.equal(s.agent("cook").defaultModel, "claude-sonnet-5-6", "повтор не меняет модель второй раз");
  assert.deepEqual(api.of("editMessageReplyMarkup"), [], "предложение перезапуска не снято");
  assert.equal(api.of("answerCallbackQuery").at(-1).text, T("telegram.command.stale"));

  await commands.callback(press(now.callback_data, messageId));
  assert.deepEqual(s.commands().map((c) => [c.action, c.target]), [["restart", "claude:cook"]]);
  assert.ok(api.of("editMessageText").at(-1).text.startsWith(prefix), "итог смены остаётся в сообщении");
});

test("/effort у Claude: «По умолчанию» и пять ступеней; «Позже» — без перезапуска; «По умолчанию» снимает поле", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  const commands = make(s, api);
  const first = await ask(commands, api, "/effort");
  assert.equal(first.asked.text, say("agent_setting.telegram.effort_ask", { current: T("agent.effort_default"), minutes: 2 }));
  assert.deepEqual(first.buttons.map((b) => b.text), [`✓ ${T("agent.effort_default")}`, ...["low", "medium", "high", "xhigh", "max"].map((e) => T(`agent.effort_level.${e}`)), T("agent_setting.telegram.cancel")]);

  await commands.callback(press(first.buttons[5].callback_data, first.messageId));
  assert.equal(s.agent("cook").effort, "max");
  assert.deepEqual(readEvents("cook", { env: s.env }).entries.map((e) => [e.kind, e.params?.fields]), [["settings", ["effort"]]]);
  const offer = api.of("editMessageText").at(-1);
  const later = offer.reply_markup.inline_keyboard.flat()[1];
  await commands.callback(press(later.callback_data, first.messageId));
  const prefix = say("agent_setting.telegram.effort_set", { from: T("agent.effort_default"), to: T("agent.effort_level.max") });
  assert.equal(api.of("editMessageText").at(-1).text, serviceText(`${prefix}\n\n${T("restart.telegram.later")}`, T));
  assert.deepEqual(s.commands(), [], "«Позже» — без перезапуска");

  const second = await ask(commands, api, "/effort");
  assert.equal(second.buttons[5].text, `✓ ${T("agent.effort_level.max")}`);
  await commands.callback(press(second.buttons[0].callback_data, second.messageId));
  assert.ok(!("effort" in s.agent("cook")), "«По умолчанию» — поля нет, флага --effort нет");

  // Тот же вариант, что сейчас, — ничего не меняет.
  const third = await ask(commands, api, "/effort");
  await commands.callback(press(third.buttons[0].callback_data, third.messageId));
  assert.equal(api.of("editMessageText").at(-1).text, say("agent_setting.telegram.same", { value: T("agent.effort_default") }));
});

test("другие движки: Codex — своя шкала и модели из кэша Codex; DeepSeek — каталог; модель этой машины — без шкалы и с одной моделью", async (t) => {
  const s = sandbox(t);
  writeFileSync(join(s.env.CODEX_HOME, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-6.2-sol", display_name: "GPT Sol", visibility: "list" }, { slug: "gpt-6.2-mini", display_name: "GPT Mini", visibility: "list" },
  ] }));
  const api = fakeApi();
  const codex = make(s, api, "cx", "codex");
  const effort = await ask(codex, api, "/effort");
  assert.deepEqual(effort.buttons.map((b) => b.text).slice(0, -1), ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"].map((e) => (e === "high" ? "✓ " : "") + T(`agent.effort_level.${e}`)), "без «По умолчанию»: у Codex своё умолчание");
  await codex.callback(press(effort.buttons[1].callback_data, effort.messageId));
  assert.equal(s.agent("cx").effort, "low");
  const model = await ask(codex, api, "/model");
  assert.deepEqual(model.buttons.map((b) => b.text).slice(0, -1), ["✓ GPT Sol", "GPT Mini"]);
  await codex.callback(press(model.buttons[1].callback_data, model.messageId));
  assert.equal(s.agent("cx").defaultModel, "gpt-6.2-mini");

  const cloud = make(s, api, "ds", "deepseek");
  const ds = await ask(cloud, api, "/model");
  assert.deepEqual(ds.buttons.map((b) => b.text).slice(0, -1), ["✓ DeepSeek Flash", "DeepSeek V4 Pro"]);
  await cloud.callback(press(ds.buttons[1].callback_data, ds.messageId));
  assert.equal(s.agent("ds").defaultModel, "deepseek-v4-pro");
  await cloud.command(dm(OWNER, "/effort"), { known: true });
  assert.equal(api.of("sendMessage").at(-1).text, say("agent_setting.telegram.effort_none", { engine: "DeepSeek" }, "ds"));
  assert.equal(api.of("sendMessage").at(-1).reply_markup, undefined);

  const local = make(s, api, "lm", "local");
  await local.command(dm(OWNER, "/effort"), { known: true });
  assert.equal(api.of("sendMessage").at(-1).text, say("agent_setting.telegram.effort_none", { engine: "Local" }, "lm"));
  await local.command(dm(OWNER, "/model"), { known: true });
  assert.equal(api.of("sendMessage").at(-1).text, say("agent_setting.telegram.model_only", { current: "qwen3.5-9b", engine: "Local" }, "lm"), "модель одна — без кнопок");
  assert.equal(api.of("sendMessage").at(-1).reply_markup, undefined);
});

test("отказы и подделки: другой человек, группа, чужая кнопка, вариант вне списка, срок; агента нет в реестре; служба не запущена — без кнопок перезапуска", async (t) => {
  const s = sandbox(t, { running: false });
  const api = fakeApi();
  let clock = Date.now();
  const commands = make(s, api, "cook", "claude", { now: () => clock });
  await commands.command(dm(GUEST, "/model"), { known: true });
  await commands.command(inGroup(OWNER, "/effort"), { known: true });
  await commands.command(inGroup(GUEST, "/model"), { known: true });
  assert.deepEqual(api.of("sendMessage").map((m) => [m.chat_id, m.text]), [[GUEST, say("agent_setting.telegram.owner_only")], [GROUP, say("agent_setting.telegram.owner_only")]], "в группе — один отказ на срок");
  await commands.command(dm(GUEST, "/model"), { known: false });
  assert.equal(api.of("sendMessage").length, 2, "чат, которому бот не открыт, — тишина");

  const { buttons, messageId } = await ask(commands, api, "/model");
  const token = buttons[0].callback_data.split(":")[2];
  for (const query of [
    press(buttons[2].callback_data, messageId, { from: GUEST, chat: GUEST }),
    press(buttons[2].callback_data, messageId, { chat: GROUP, type: "supergroup" }),
    press(buttons[2].callback_data, messageId + 1),
    press(`lvr-model:2:${"A".repeat(16)}`, messageId),
    press(`lvr-nope:2:${token}`, messageId),
  ]) await commands.callback(query);
  assert.equal(s.agent("cook").defaultModel, "claude-opus-5-6", "ни одна подделка ничего не поменяла");
  assert.equal(api.of("answerCallbackQuery").length, 5, "на каждое нажатие — ответ");

  await commands.callback(press(`lvr-model:9:${token}`, messageId));
  assert.equal(api.of("editMessageText").at(-1).text, say("agent_setting.telegram.gone", { command: "/model" }));
  assert.equal(s.agent("cook").defaultModel, "claude-opus-5-6");

  const late = await ask(commands, api, "/model");
  clock += 3 * 60_000;
  await commands.callback(press(late.buttons[2].callback_data, late.messageId));
  assert.equal(s.agent("cook").defaultModel, "claude-opus-5-6", "срок вышел — нет");
  assert.equal(api.of("editMessageText").at(-1).text, say("agent_setting.telegram.expired", { command: "/model" }));

  const cancel = await ask(commands, api, "/model");
  await commands.callback(press(cancel.buttons.at(-1).callback_data, cancel.messageId));
  assert.equal(api.of("editMessageText").at(-1).text, say("agent_setting.telegram.cancelled"));

  // Служба не запущена: модель меняется, перезапуск — «при следующем запуске», без кнопок.
  const offline = await ask(commands, api, "/model");
  await commands.callback(press(offline.buttons[3].callback_data, offline.messageId));
  assert.equal(s.agent("cook").defaultModel, "claude-haiku-5-5");
  const result = api.of("editMessageText").at(-1);
  assert.equal(result.text, say("agent_setting.telegram.model_set", { from: "Opus 5.6", to: "Haiku 5.5" }));
  assert.equal(result.reply_markup, undefined);
  assert.deepEqual(s.commands(), []);

  const ghost = make(s, api, "ghost");
  await ghost.command(dm(OWNER, "/model"), { known: true });
  assert.equal(api.of("sendMessage").at(-1).text, say("agent_setting.telegram.no_agent", {}, "ghost"));
});

test("новый процесс закрывает истёкшие кнопки /model и /effort сам; неистёкшие ждут срока", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  let clock = Date.now();
  const old = make(s, api, "cook", "claude", { now: () => clock });
  const model = await ask(old, api, "/model");
  const effort = await ask(old, api, "/effort");
  clock += 3 * 60_000;
  await make(s, api, "cook", "claude", { now: () => clock }).resume();
  const edited = api.of("editMessageText");
  assert.equal(edited.find((e) => e.message_id === model.messageId)?.text, say("agent_setting.telegram.expired", { command: "/model" }));
  assert.equal(edited.find((e) => e.message_id === effort.messageId)?.text, say("agent_setting.telegram.expired", { command: "/effort" }));
  for (const file of ["panel-model.json", "panel-effort.json"]) assert.ok(!existsSync(join(s.stateDir, file)), file);
});
