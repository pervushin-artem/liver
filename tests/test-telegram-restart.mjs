// Перезапуск агента из Telegram (console-core/telegram-restart.mjs) и общая основа команд владельца
// (console-core/telegram-commands.mjs, telegram-command-base.mjs; docs/ЧАТЫ.md, «Команды владельца в
// Telegram»): кто может, подтверждение кнопками, команда в очередь супервизора, итог из нового
// процесса — ровно один; подключение у трёх приёмников и вставка плагина. Bot API — поддельный
// вызов, супервизор — снимок status.json и файлы ответов.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { validateCommand } from "../console-core/agent-status.mjs";
import { translator } from "../console-core/i18n.mjs";
import { isServiceText, serviceText } from "../console-core/service-text.mjs";
import { RESTART_FILE } from "../console-core/telegram-restart.mjs";
import { PANEL_COMMANDS, createPanelCommands, isPanelCommand } from "../console-core/telegram-commands.mjs";
import { commandOwnerOf, commandTargetOf, commandVerdict, createButtonStore, newToken } from "../console-core/telegram-command-base.mjs";
import { RESTART_MARK, applyRestartPatch } from "../console-core/plugin-patch-panel-modules.mjs";
import { hasNewerMark, patchPluginServer } from "../console-core/plugin-reply-patch.mjs";
import { BUN, PLUGIN_SERVER, bunSkip, pluginSkip } from "./helpers/plugin.mjs";
import { bridgeSource } from "./helpers/bridge-source.mjs";
import { routerSource } from "./helpers/router-source.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const MODULE = join(root, "console-core", "telegram-commands.mjs");
const SETTING_MODULE = join(root, "console-core", "telegram-agent-setting.mjs");
const LIVER_MODULE = join(root, "console-core", "telegram-liver.mjs");

const OWNER = "7001";
const GUEST = "7002";
const GROUP = "-1009001";
const T = translator("en");
const say = (key, params = {}) => serviceText(T(key, { name: "cook", ...params }), T);

async function waitFor(fn, what, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function sandbox(t, { running = true, people = [OWNER] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tg-restart-"));
  t.after(() => removeTestDir(dir));
  const env = {
    ...process.env, AGENT_CONSOLE_HOME: join(dir, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "channels"), AGENT_CONSOLE_CODEX_CHANNELS: join(dir, "codex"),
    LIVER_DATA_DIR: join(dir, "data"), USERPROFILE: dir, HOME: dir, AGENT_CONSOLE_LANG: "en", AGENT_CONSOLE_TEST: "1",
  };
  const home = env.AGENT_CONSOLE_HOME;
  const stateDir = join(dir, "channels", "cook");
  for (const d of [join(home, "runtime"), stateDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    version: 1, language: "en", projects: [{ id: "life", name: "Home", workDir: join(dir, "w") }],
    agents: [{ id: "cook", engine: "claude", project: "life", purpose: "Cook" }],
  }));
  writeFileSync(join(stateDir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: people, groups: {} }));
  const supervisor = () => writeFileSync(join(home, "runtime", "status.json"), JSON.stringify({ writtenAt: new Date().toISOString(), supervisor: { pid: process.pid, mode: "test" }, agents: [] }));
  if (running) supervisor();
  const commandsDir = join(home, "runtime", "commands");
  const commands = () => (existsSync(commandsDir) ? readdirSync(commandsDir).filter((n) => n.endsWith(".json")).map((n) => JSON.parse(readFileSync(join(commandsDir, n), "utf8"))) : []);
  const answer = (id, ok, message = "") => {
    mkdirSync(join(home, "runtime", "results"), { recursive: true });
    writeFileSync(join(home, "runtime", "results", `${id}.json`), JSON.stringify({ id, ok, message, at: new Date().toISOString() }));
  };
  return { dir, env, home, stateDir, supervisor, commands, answer };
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
const CMD = [{ type: "bot_command", offset: 0, length: 8 }];
const dm = (from, text = "/restart") => ({ message_id: nextId++, date: 1, chat: { id: Number(from), type: "private" }, from: { id: Number(from), is_bot: false }, text, entities: CMD });
const inGroup = (from, text = "/restart") => ({ message_id: nextId++, date: 1, chat: { id: Number(GROUP), type: "supergroup", title: "G" }, from: { id: Number(from), is_bot: false }, text, entities: CMD });
const press = (data, { from = OWNER, chat = OWNER, type = "private", messageId } = {}) => ({
  id: `cq${nextId++}`, from: { id: Number(from), is_bot: false }, data, message: { message_id: messageId, date: 1, chat: { id: Number(chat), type } },
});

function make(s, api, extra = {}) {
  return createPanelCommands({ stateDir: s.stateDir, call: api.call, env: s.env, agent: { engine: "claude", id: "cook" }, stepMs: 10, ...extra });
}

/** Спросить владельца: сообщение с кнопками и их данные. */
async function ask(restart, api) {
  await restart.command(dm(OWNER), { known: true });
  const asked = api.of("sendMessage").at(-1);
  const buttons = asked.reply_markup.inline_keyboard.flat();
  const messageId = 500 + api.of("sendMessage").length;
  return { asked, yes: buttons[0].callback_data, no: buttons[1].callback_data, messageId };
}

test("команда: /restart, /model, /effort и с именем своего бота — да; чужой бот, другое слово, середина текста, подпись к файлу — нет", () => {
  const msg = (text, extra = {}) => ({ text, entities: [{ type: "bot_command", offset: 0, length: String(text).split(" ")[0].length }], ...extra });
  assert.deepEqual(PANEL_COMMANDS.map((c) => c.name), ["restart", "model", "effort", "liver"]);
  for (const text of ["/restart", "/restart now", "/restart@Agent_One_Bot", "/restart@agent_one_bot x", "/model", "/effort@agent_one_bot", "/liver"]) assert.ok(isPanelCommand(msg(text), "agent_one_bot"), text);
  for (const text of ["/restart@other_bot", "/restarted", "please /restart", "restart", "/Restart", "", "/models", "/start", "/effort@other_bot"]) assert.ok(!isPanelCommand(msg(text), "agent_one_bot"), text);
  assert.ok(!isPanelCommand(msg("/restart@agent_one_bot"), ""), "имя бота неизвестно — с именем не наша");
  assert.ok(!isPanelCommand({ text: "/restart" }, "agent_one_bot"), "без отметки команды Telegram — не команда");
  assert.ok(!isPanelCommand({ caption: "/restart", caption_entities: [{ type: "bot_command", offset: 0, length: 8 }] }, "agent_one_bot"), "подпись к файлу — не команда");
  assert.ok(!isPanelCommand(null));
});

test("кто может: только владелец в своей личке; группа и другие — отказ, закрытый чат — тишина", () => {
  const base = { ownerId: OWNER, known: true };

  assert.equal(commandVerdict({ ...base, chatType: "private", chatId: OWNER, senderId: OWNER }), "ask");
  assert.equal(commandVerdict({ ...base, chatType: "private", chatId: GUEST, senderId: GUEST }), "not-owner");
  assert.equal(commandVerdict({ ...base, chatType: "supergroup", chatId: GROUP, senderId: OWNER }), "group", "владелец в группе — отказ");
  assert.equal(commandVerdict({ ...base, chatType: "private", chatId: OWNER, senderId: GUEST }), "not-owner", "чужой в чате владельца");
  assert.equal(commandVerdict({ ...base, known: false, chatType: "private", chatId: GUEST, senderId: GUEST }), "drop");
  assert.equal(commandVerdict({ ...base, known: false, chatType: "group", chatId: GROUP, senderId: GUEST }), "drop");
  assert.equal(commandVerdict({ ...base, ownerId: "", chatType: "private", chatId: OWNER, senderId: OWNER }), "not-owner", "владелец не известен — никому");
  assert.equal(commandVerdict({ ...base, ownerId: "abc", chatType: "private", chatId: "abc", senderId: "abc" }), "not-owner", "не номер — не владелец");
});

test("цель команды — агент реестра: движок таблицы и id; секретарь, пусто и негодный id — нет", () => {
  assert.equal(commandTargetOf({ engine: "codex", id: "artist" }), "codex:artist");
  assert.equal(commandTargetOf({ engine: "claude", id: "cook" }), "claude:cook");
  for (const agent of [{ engine: "secretary", id: "s" }, { engine: "claude", id: "" }, { engine: "", id: "cook" }, { engine: "claude", id: "a/b" }, { engine: "nope", id: "x" }, {}]) {
    assert.equal(commandTargetOf(agent), "", JSON.stringify(agent));
  }
  assert.equal(createPanelCommands({ stateDir: "x", call: async () => {}, agent: { engine: "secretary", id: "s" } }), null, "не агент реестра — команд нет");
});

test("владелец: без 2FA — единственный человек списка, двое — никто; с 2FA — id из неё", (t) => {
  const s = sandbox(t);
  const agent = { engine: "claude", id: "cook" };
  assert.equal(commandOwnerOf(agent, s.env), OWNER);
  writeFileSync(join(s.stateDir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER, GUEST], groups: {} }));
  assert.equal(commandOwnerOf(agent, s.env), "");
  mkdirSync(join(s.home, "security"), { recursive: true });
  writeFileSync(join(s.home, "security", "totp.json"), JSON.stringify({ secret: "JBSWY3DPEHPK3PXP", ownerUserId: GUEST }));
  writeFileSync(join(s.home, "security", "guard.key"), "k".repeat(32));
  assert.equal(commandOwnerOf(agent, s.env), GUEST, "2FA включена — владелец из неё");
});

test("владелец: спрос с кнопками и сроком, с пометкой панели; «Перезапустить» — команда restart супервизору", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  const restart = make(s, api);
  const { asked, yes, no, messageId } = await ask(restart, api);
  assert.equal(asked.chat_id, OWNER);
  assert.ok(isServiceText(asked.text), asked.text);
  assert.equal(asked.text, say("restart.telegram.ask", { minutes: 2 }));
  assert.deepEqual(asked.reply_markup.inline_keyboard.flat().map((b) => b.text), [T("restart.telegram.yes"), T("restart.telegram.no")]);
  assert.match(yes, /^lvr-restart:yes:[A-Za-z0-9_-]{16}$/);
  assert.equal(no, yes.replace(":yes:", ":no:"));
  assert.ok(Buffer.byteLength(yes) <= 64, "callback_data Telegram — до 64 байт");
  assert.deepEqual(s.commands(), [], "до нажатия — ничего");

  await restart.callback(press(yes, { messageId }));
  const [command] = s.commands();
  assert.deepEqual([command.action, command.target], ["restart", "claude:cook"]);
  assert.doesNotThrow(() => validateCommand(command), "команда — того же вида, что у веб-панели");
  assert.equal(api.of("answerCallbackQuery").length, 1);
  assert.equal(api.of("editMessageText").at(-1).text, say("restart.telegram.queued"));
  assert.equal(JSON.parse(readFileSync(join(s.stateDir, RESTART_FILE), "utf8")).state, "queued");

  // Повтор нажатия и «Отмена» после него — ничего не делают.
  await restart.callback(press(yes, { messageId }));
  await restart.callback(press(no, { messageId }));
  assert.equal(s.commands().length, 1, "повтор не перезапускает второй раз");
  assert.equal(api.of("answerCallbackQuery").at(-1).text, T("telegram.command.stale"));
});

test("подделки: чужой, группа, чужое сообщение, неверный ключ, старый запрос, истёкший срок — без команды", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  let clock = Date.now();
  const restart = make(s, api, { now: () => clock });
  const first = await ask(restart, api);
  const { yes, messageId } = await ask(restart, api);
  const token = yes.split(":")[2];
  const forged = [
    press(yes, { from: GUEST, chat: GUEST, messageId }),
    press(yes, { from: GUEST, messageId }),
    press(yes, { chat: GROUP, type: "supergroup", messageId }),
    press(yes, { messageId: messageId + 1 }),
    press(`lvr-restart:yes:${"A".repeat(16)}`, { messageId }),
    press(`lvr-restart:yes:${token}x`, { messageId }),
    press(first.yes, { messageId: first.messageId }),
  ];
  for (const query of forged) await restart.callback(query);
  assert.deepEqual(s.commands(), [], "ни одна подделка не дала команды");
  assert.equal(api.of("answerCallbackQuery").length, forged.length, "на каждое нажатие — ответ, кнопка не крутится");
  assert.equal(api.of("editMessageText").filter((e) => e.message_id === first.messageId).at(-1)?.text, say("restart.telegram.expired"), "новый /restart закрыл прежний запрос");

  clock += 3 * 60_000;
  await restart.callback(press(yes, { messageId }));
  assert.deepEqual(s.commands(), [], "срок вышел — нет");
  assert.equal(api.of("editMessageText").at(-1).text, say("restart.telegram.expired"));
  assert.ok(!existsSync(join(s.stateDir, RESTART_FILE)), "запрос закрыт");
});

test("запрос забирается только своим ключом; чужой возвращается на место, но новый, записанный посреди, не затирается", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tg-store-"));
  t.after(() => removeTestDir(dir));
  const file = join(dir, "panel-x.json");
  const record = (token) => ({ version: 1, token, chatId: OWNER, messageId: 7, state: "asked", askedAt: 1, expiresAt: 2 });
  const [a, b, c] = [newToken(), newToken(), newToken()];
  const store = createButtonStore({ file, log: () => {}, now: Date.now, onExpire: () => {} });
  store.write(record(a));
  assert.equal(store.take(b), null, "чужой ключ — ничего");
  assert.equal(store.read().token, a, "запрос на месте");
  assert.equal(store.take(a).token, a);
  assert.equal(store.read(), null, "забран");
  // Посреди take другой процесс записал новый запрос: старый на его место не возвращается.
  const racing = createButtonStore({ file, log: () => {}, now: Date.now, onExpire: () => {}, readTaken: (path) => {
    const old = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(file, JSON.stringify(record(c)));
    return old;
  } });
  racing.write(record(a));
  assert.equal(racing.take(b), null);
  assert.equal(racing.read().token, c, "новый запрос цел");
  assert.deepEqual(readdirSync(dir).sort(), ["panel-x.json"], "забранных копий не осталось");
});

test("отмена — без команды; срок вышел сам — сообщение говорит об этом", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  const restart = make(s, api, { confirmMs: 150 });
  const { no, messageId } = await ask(restart, api);
  await restart.callback(press(no, { messageId }));
  assert.equal(api.of("editMessageText").at(-1).text, say("restart.telegram.cancelled"));
  assert.deepEqual(s.commands(), []);

  const second = await ask(restart, api);
  await waitFor(() => api.of("editMessageText").some((e) => e.message_id === second.messageId && e.text === say("restart.telegram.expired")), "срок кнопок");
  await restart.callback(press(second.yes, { messageId: second.messageId }));
  assert.deepEqual(s.commands(), [], "после срока кнопка ничего не делает");
});

test("отказы: другой человек, группа — коротко; чат, которому бот не открыт, — тишина; служба не запущена — сразу", async (t) => {
  const s = sandbox(t, { running: false });
  const api = fakeApi();
  const restart = make(s, api);
  await restart.command(dm(GUEST), { known: true });
  await restart.command(inGroup(OWNER), { known: true });
  await restart.command(inGroup(GUEST), { known: true });
  assert.deepEqual(api.of("sendMessage").map((m) => [m.chat_id, m.text]), [[GUEST, say("restart.telegram.owner_only")], [GROUP, say("restart.telegram.owner_only")]]);
  await restart.command(dm(GUEST), { known: false });
  await restart.command(inGroup(GUEST), { known: false });
  assert.equal(api.of("sendMessage").length, 2, "посторонним — ничего; в группе — один отказ на срок, а не на каждое сообщение");

  await restart.command(dm(OWNER), { known: true });
  assert.equal(api.of("sendMessage").at(-1).text, say("restart.telegram.failed", { reason: T("restart.telegram.service_down") }));
  assert.equal(api.of("sendMessage").at(-1).reply_markup, undefined, "кнопок нет");
  assert.deepEqual(s.commands(), []);
});

test("итог: сообщает новый процесс и ровно один; уходящий — только отказ супервизора", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  const old = make(s, api);
  const { yes, messageId } = await ask(old, api);
  await old.callback(press(yes, { messageId }));
  const [command] = s.commands();
  s.answer(command.id, true, "restarting");
  // Два новых процесса (например, сирота прежнего и новый) — итог один.
  await Promise.all([make(s, api).resume(), make(s, api).resume()]);
  const results = api.of("sendMessage").filter((m) => m.reply_parameters?.message_id === messageId);
  assert.deepEqual(results.map((m) => m.text), [say("restart.telegram.done")]);
  // Прежний процесс могли снять до правки «перезапускаю»: новый снимает кнопки сам.
  assert.equal(api.of("editMessageText").filter((e) => e.message_id === messageId).at(-1).text, say("restart.telegram.queued"));
  assert.ok(!existsSync(join(s.stateDir, RESTART_FILE)));

  // Супервизор отказал — процесс жив и сам говорит причину.
  const second = await ask(old, api);
  await old.callback(press(second.yes, { messageId: second.messageId }));
  const failed = s.commands().find((c) => c.id !== command.id);
  s.answer(failed.id, false, "no token");
  await waitFor(() => api.of("sendMessage").some((m) => m.reply_parameters?.message_id === second.messageId), "отказ");
  assert.equal(api.of("sendMessage").at(-1).text, say("restart.telegram.failed", { reason: "no token" }));
});

test("служба молчит — «не ответила»; перезапуск ещё идёт — второй не начинается", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  const restart = make(s, api, { resultMs: 300 });
  const { yes, messageId } = await ask(restart, api);
  await restart.callback(press(yes, { messageId }));
  await restart.command(dm(OWNER), { known: true });
  assert.equal(api.of("sendMessage").at(-1).text, say("restart.telegram.busy"));
  await waitFor(() => api.of("sendMessage").some((m) => m.reply_parameters?.message_id === messageId && m.text === say("restart.telegram.failed", { reason: T("restart.telegram.no_answer") })), "нет ответа");
  assert.equal(s.commands().length, 1);
});

test("давний отданный перезапуск без итога убирается молча: не «перезапуск не удался» под старым сообщением", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  const old = (token) => writeFileSync(join(s.stateDir, RESTART_FILE), JSON.stringify({
    version: 1, token, chatId: OWNER, messageId: 42, state: "queued", askedAt: 1, expiresAt: 2, queuedAt: Date.now() - 60 * 60_000, commandId: "c-old",
  }));
  old(newToken());
  await make(s, api).resume();
  assert.deepEqual(api.calls, [], "новый процесс — без сообщений");
  assert.ok(!existsSync(join(s.stateDir, RESTART_FILE)), "запрос убран");
  old(newToken());
  const { asked } = await ask(make(s, api), api);
  assert.equal(asked.text, say("restart.telegram.ask", { minutes: 2 }), "новый /restart спрашивает как обычно");
  assert.ok(!api.calls.some((c) => c.payload.reply_parameters?.message_id === 42 || c.payload.message_id === 42), "под старым сообщением — ничего");
});

test("двойное нажатие «Перезапустить» разом (обновления не по одному) — одна команда", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  const restart = make(s, api);
  const { yes, messageId } = await ask(restart, api);
  await Promise.all([restart.callback(press(yes, { messageId })), restart.callback(press(yes, { messageId }))]);
  assert.equal(s.commands().length, 1);
});

test("меню: только в личке владельца, свои команды приёмника и команды панели; ступень — у движка со шкалой; владельца нет — меню не трогаем", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  assert.equal(await make(s, api).menu(["start", "help", "status"]), true);
  const [set] = api.of("setMyCommands");
  assert.deepEqual(set.scope, { type: "chat", chat_id: OWNER });
  assert.deepEqual(set.commands.map((c) => c.command), ["start", "help", "status", "restart", "model", "effort", "liver"]);
  assert.deepEqual(set.commands.slice(3).map((c) => c.description), ["restart", "model", "effort", "liver"].map((name) => T(`telegram.menu.${name}`)));
  for (const lang of ["ru", "en"]) {
    const tr = translator(lang);
    for (const name of ["start", "help", "status", "new", "restart", "model", "effort", "liver"]) assert.notEqual(tr(`telegram.menu.${name}`), `telegram.menu.${name}`, `${lang}: ${name}`);
  }
  // У движка без шкалы ступеней пункта «Насколько тщательно думать» в меню нет.
  const local = fakeApi();
  await make(s, local, { agent: { engine: "local", id: "cook" }, ownerOf: () => OWNER }).menu(["status"]);
  assert.deepEqual(local.of("setMyCommands")[0].commands.map((c) => c.command), ["status", "restart", "model", "liver"]);
  const lonely = fakeApi();
  writeFileSync(join(s.stateDir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER, GUEST], groups: {} }));
  assert.equal(await make(s, lonely).menu(["start"]), false);
  assert.deepEqual(lonely.calls, []);
});


test("подключено у каждого приёмника: роутер, мост Codex, плагин и лаунчеры Claude — один модуль команд, без своих списков", () => {
  assert.match(routerSource, /if \(panelCommands\?\.isCallback\(update\.callback_query\)\) await panelCommands\.callback\(update\.callback_query\);\s*else await relay\.handleCallback/);
  assert.match(routerSource, /if \(panelCommands\?\.isCommand\(message, botUsername\)\) \{/);
  assert.ok(routerSource.indexOf("isCommand(message, botUsername)") > 0 && routerSource.indexOf("isCommand(message, botUsername)") < routerSource.indexOf("const described = describeMessage(message);"), "до очереди чата");
  assert.match(routerSource, /panelCommands\.menu\(\["start", "help", "status"\]\)/);
  assert.match(routerSource, /panelCommands\.resume\(\)/);
  assert.match(bridgeSource, /if \(panelCommands\?\.isCallback\(update\.callback_query\)\) return \(\) => panelCommands\.callback\(update\.callback_query\);/);
  assert.ok(bridgeSource.indexOf("isCommand(message, runtime.botUsername)") > 0 && bridgeSource.indexOf("isCommand(message, runtime.botUsername)") < bridgeSource.indexOf("if (accessGate.gate(message, runtime.botUsername) !== \"deliver\")"), "до проверки доступа и хода Codex");
  assert.match(bridgeSource, /allowed_updates: \[\.\.\.CHAT_UPDATES, "callback_query"\]/);
  assert.match(bridgeSource, /panelCommands\.menu\(\["status", "new", "help"\]\)/);
  assert.match(bridgeSource, /panelCommands\.resume\(\)/);
  // Перечень команд — только у модуля: приёмники не называют /model и /effort сами.
  for (const [who, source] of [["роутер", routerSource], ["мост", bridgeSource]]) assert.doesNotMatch(source, /["']restart["'],\s*["']model["']|isRestartCommand|createPanelRestart/, `${who}: своего списка команд нет`);
  assert.match(read("agents/claude/launch.ps1"), /\$env:AGENT_CONSOLE_COMMANDS_MODULE = Join-Path \$repoRoot 'console-core\\telegram-commands\.mjs'/);
  assert.match(read("console-core/launch-claude-shared.mjs"), /out\.AGENT_CONSOLE_COMMANDS_MODULE = join\(REPO, "console-core", "telegram-commands\.mjs"\)/);
  // И прежняя переменная — для плагина, где осталась вставка v1 (createPanelRestart в telegram-restart.mjs).
  assert.match(read("agents/claude/launch.ps1"), /\$env:AGENT_CONSOLE_RESTART_MODULE = Join-Path \$repoRoot 'console-core\\telegram-restart\.mjs'/);
  assert.match(read("console-core/launch-claude-shared.mjs"), /out\.AGENT_CONSOLE_RESTART_MODULE = join\(REPO, "console-core", "telegram-restart\.mjs"\)/);
  // Плагин Claude грузит модуль команд при запуске; настройки агента (реестр, каталоги моделей) — только при первой /model или /effort.
  assert.doesNotMatch(read("console-core/telegram-commands.mjs"), /^import[^\n]*(telegram-agent-setting|provision|config|engine-models)\.mjs/m);
});

const SYNTHETIC = [
  "const bot = new Bot(TOKEN)",
  "function dmCommandGate(ctx) { return null }",
  "bot.command('start', async ctx => {",
  "  await ctx.reply('hi')",
  "})",
  "bot.on('callback_query:data', async ctx => {",
  "})",
  "bot.on('message:text', async ctx => {",
  "})",
  "",
].join("\n");

test("вставка restart v2: один раз, перед командами и кнопками плагина; без якоря — не ставится", () => {
  assert.equal(RESTART_MARK, "agent-console: restart v2");
  for (const eol of ["\n", "\r\n"]) {
    const source = SYNTHETIC.replaceAll("\n", eol);
    const first = applyRestartPatch(source);
    assert.equal(first.state, "patched");
    assert.ok(first.text.includes(RESTART_MARK));
    assert.match(first.text, /process\.env\.AGENT_CONSOLE_COMMANDS_MODULE/);
    assert.match(first.text, /mod\.createPanelCommands\(/);
    for (const handler of ["bot.command([...agentConsoleCommands.names]", "bot.callbackQuery(/^lvr-/"]) {
      assert.ok(first.text.indexOf(handler) < first.text.indexOf("bot.command('start'"), `${handler} — раньше команд плагина`);
      assert.ok(first.text.indexOf(handler) < first.text.indexOf("bot.on('callback_query:data'"), `${handler} — раньше разбора кнопок плагина`);
    }
    assert.deepEqual(applyRestartPatch(first.text), { text: first.text, state: "already" });
    if (eol === "\r\n") assert.doesNotMatch(first.text.replaceAll("\r\n", ""), /\n/, "переводы строк — как в файле");
  }
  for (const source of ["", SYNTHETIC.replace("bot.command('start'", "bot.command('begin'"), SYNTHETIC + SYNTHETIC]) assert.equal(applyRestartPatch(source).state, "no-anchor");
});

test("вставка restart v1 (только /restart) заменяется v2 на месте; прежняя панель v2 не трогает", () => {
  // Файл с v1 — дословно то, что ставила прежняя версия панели на SYNTHETIC.
  const v1 = readFileSync(join(root, "tests", "fixtures", "plugin-restart-v1.ts.txt"), "utf8").replace(/\r\n/g, "\n");
  assert.match(v1, /agent-console: restart v1/);
  for (const eol of ["\n", "\r\n"]) {
    const upgraded = applyRestartPatch(v1.replaceAll("\n", eol));
    assert.equal(upgraded.state, "upgraded");
    assert.equal(upgraded.text, applyRestartPatch(SYNTHETIC.replaceAll("\n", eol)).text, "как свежая v2 на том же файле");
    assert.doesNotMatch(upgraded.text, /restart v1|agentConsoleRestart|createPanelRestart/, "от v1 ничего не осталось");
    assert.ok(hasNewerMark(upgraded.text, "agent-console: restart v1"), "панель прежней версии увидит вставку новее и файл не тронет");
  }
  assert.equal(applyRestartPatch(v1.replace("bot.callbackQuery(/^lvr-restart:/", "bot.callbackQuery(/^lvr-other:/")).state, "no-anchor", "v1 изменена руками — файл не трогаем");
});

// server.ts один на всех агентов Claude, окружение — у каждого claude своё. Вставка исполняется под
// bun с заглушками grammy: какие команды плагин отдал панели при каком окружении.
test("вставки под bun в обе стороны: v2 у claude прежнего лаунчера (только AGENT_CONSOLE_RESTART_MODULE) и v1 у нового", { skip: bunSkip(), timeout: 120_000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "restart-env-"));
  t.after(() => removeTestDir(dir));
  const stubs = [
    "class Bot { api = { raw: {} }; command(n: any) { ((globalThis as any).registered ??= []).push(n) } callbackQuery(re: any) { ((globalThis as any).registered ??= []).push(String(re)) } on() {} }",
    "const TOKEN = ''",
    `const STATE_DIR = ${JSON.stringify(dir)}`,
    "function loadAccess() { return { groups: {} } }",
  ].join("\n");
  const run = (text, env) => {
    const file = join(dir, `probe-${Math.random().toString(36).slice(2)}.ts`);
    writeFileSync(file, `${stubs}\n${text}\nconsole.log(JSON.stringify((globalThis as any).registered))\n`);
    const out = execFileSync(BUN, ["run", file], {
      windowsHide: true, encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, TMPDIR: dir, HOME: dir, USERPROFILE: dir, AGENT_CONSOLE_HOME: join(dir, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(dir, "ch"),
        AGENT_CONSOLE_ENGINE: "claude", AGENT_CONSOLE_AGENT_ID: "cook", AGENT_CONSOLE_LANG: "en", ...env },
    });
    return JSON.parse(out.trim().split("\n").at(-1));
  };
  const v2 = applyRestartPatch(SYNTHETIC).text;
  const v1 = readFileSync(join(root, "tests", "fixtures", "plugin-restart-v1.ts.txt"), "utf8");
  const restartModule = join(root, "console-core", "telegram-restart.mjs");
  const commands = [["restart", "model", "effort", "liver"], "/^lvr-/", "start"];
  assert.deepEqual(run(v2, { AGENT_CONSOLE_COMMANDS_MODULE: MODULE }), commands, "новый лаунчер");
  assert.deepEqual(run(v2, { AGENT_CONSOLE_RESTART_MODULE: restartModule }), commands, "claude прежнего лаунчера: модуль команд — рядом с модулем v1");
  assert.deepEqual(run(v2, {}), ["start"], "без переменных — плагин как прежде");
  assert.deepEqual(run(v1, { AGENT_CONSOLE_COMMANDS_MODULE: MODULE, AGENT_CONSOLE_RESTART_MODULE: restartModule }), ["restart", "/^lvr-restart:/", "start"], "v1 осталась — /restart работает");
});

test("v1 по прежнему имени получает команды v2, а в меню — только /restart", async (t) => {
  const s = sandbox(t);
  const api = fakeApi();
  const { createPanelRestart } = await import("../console-core/telegram-restart.mjs");
  const legacy = await createPanelRestart({ stateDir: s.stateDir, call: api.call, env: s.env, agent: { engine: "claude", id: "cook" } });
  assert.equal(await legacy.menu(["start", "help", "status"]), true);
  assert.deepEqual(api.of("setMyCommands")[0].commands.map((c) => c.command), ["start", "help", "status", "restart"]);
  await legacy.command(dm(OWNER), { known: true });
  assert.equal(api.of("sendMessage").at(-1).text, say("restart.telegram.ask", { minutes: 2 }));
});

test("настоящий плагин: цепочка правок ставит restart v2, файл разбирается bun, модули команд грузятся под bun", { skip: pluginSkip({ bun: true }), timeout: 120_000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "restart-bun-"));
  t.after(() => removeTestDir(dir));
  const plugin = join(dir, ".claude", "plugins", "marketplaces", "claude-plugins-official", "external_plugins", "telegram");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "server.ts"), readFileSync(PLUGIN_SERVER, "utf8"));
  const [result] = patchPluginServer(dir);
  assert.match(result.state, /restart patched$/, result.state);
  assert.doesNotMatch(result.state, /no-anchor/, result.state);
  execFileSync(BUN, ["build", "--no-bundle", join(plugin, "server.ts")], { windowsHide: true, stdio: "ignore" });
  const probe = join(dir, "probe.mjs");
  // Модули настроек агента и самой панели плагин грузит лениво, при первой своей команде, — тоже под bun.
  writeFileSync(probe, `const mod = await import(${JSON.stringify(pathToFileURL(MODULE).href)});\nconst r = mod.createPanelCommands({ stateDir: ${JSON.stringify(dir)}, call: async () => {}, agent: { engine: "claude", id: "cook" } });\nconst setting = await import(${JSON.stringify(pathToFileURL(SETTING_MODULE).href)});\nconst liver = await import(${JSON.stringify(pathToFileURL(LIVER_MODULE).href)});\nconsole.log(typeof r.command, typeof r.callback, typeof r.resume, typeof r.menu, r.names.join(","), typeof setting.createSettingCommand, typeof liver.createLiverCommand);\n`);
  assert.equal(execFileSync(BUN, ["run", probe], { windowsHide: true, encoding: "utf8" }).trim(), "function function function function restart,model,effort,liver function function");
});
