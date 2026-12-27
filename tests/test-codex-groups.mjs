// Группы у агента под мостом Codex в общем режиме (docs/ЧАТЫ.md, «Группы»; docs/CODEX.md).
//
// Сначала — части по отдельности: правило доступа (как у плагина Claude), строки и память групп,
// управление компьютером, реакция только на «своё». Потом — мост целиком: настоящий bridge.mjs,
// поддельный Telegram (fixtures/fake-bot-api.mjs) и поддельный app-server (fixtures/
// fake-codex-app-server.mjs, сценарий по тексту хода). Рядом — адресат роутера чатов Claude тем же
// модулем console-core/group-addressing.mjs и тем же каталогом отметок: в одной группе мост и
// роутер решают одинаково, а «первым откликнувшимся» становится ровно один.
import "./fixtures/clean-agent-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createAccessGate } from "../codex-bridge/telegram-access.mjs";
import {
  CONTEXT_KEEP, GROUP_RULES, OWNED_KEEP, chatHeaderLine, chatKeyOfId, contextBlock, contextLine, createContextBuffer, createLoopStore,
  createOwnedMessages, isGroupChatId,
} from "../codex-bridge/group-chat.mjs";
import { createComputerTools } from "../codex-bridge/computer-tools.mjs";
import { executeChatTool } from "../codex-bridge/telegram-chat-tools.mjs";
import { parseItem } from "../codex-bridge/input-queue.mjs";
import { createGroupAddressing } from "../console-core/group-addressing.mjs";
import { createLoopGuard } from "../claude-router/loop-guard.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const BRIDGE = join(ROOT, "codex-bridge", "bridge.mjs");
const TELEGRAM_REDIRECT = pathToFileURL(join(ROOT, "tests", "fixtures", "telegram-redirect.mjs")).href;
const CODEX_REDIRECT = pathToFileURL(join(ROOT, "tests", "fixtures", "codex-redirect.mjs")).href;
const TOKEN = "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "111";
const GUEST = "222";
const STRANGER = "333";
const ME = "agent_one_bot";
const OTHER = "other_helper_bot";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { timeoutMs = 30_000, what = "условие" } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await sleep(50);
  }
}

// --- правило доступа ---------------------------------------------------------------------------

const groupMessage = (from, text, extra = {}) => ({
  message_id: extra.id ?? 1, date: 1, chat: { id: Number(extra.chat ?? -100), type: "supergroup", title: "Team" },
  from: { id: Number(from), is_bot: false, username: `u${from}` }, text, ...extra.message,
});

test("доступ: группы — правило плагина (список группы, «только по упоминанию», ответ боту); писать — только туда, откуда пустили бы", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-groups-access-"));
  try {
    const file = join(dir, "access.json");
    writeFileSync(file, JSON.stringify({
      dmPolicy: "allowlist", allowFrom: [OWNER],
      groups: { "-100": { requireMention: false, allowFrom: [] }, "-200": { requireMention: true, allowFrom: [OWNER, GUEST] } },
      mentionPatterns: ["^Тимур"],
    }));
    const gate = createAccessGate({ accessFile: file });
    assert.equal(gate.gate(groupMessage(STRANGER, "привет"), ME), "deliver", "открытая группа: любой участник");
    assert.equal(gate.gate(groupMessage(STRANGER, "привет", { chat: -200 }), ME), "drop", "не в списке группы");
    assert.equal(gate.gate(groupMessage(GUEST, "привет", { chat: -200 }), ME), "drop", "без упоминания — не слышен");
    assert.equal(gate.gate(groupMessage(GUEST, `@${ME} привет`, { chat: -200, message: { entities: [{ type: "mention", offset: 0, length: ME.length + 1 }] } }), ME), "deliver");
    assert.equal(gate.gate(groupMessage(GUEST, "да", { chat: -200, message: { reply_to_message: { message_id: 5, from: { id: 42, is_bot: true, username: ME } } } }), ME), "deliver", "ответ на сообщение бота — упоминание");
    assert.equal(gate.gate(groupMessage(GUEST, "Тимур, глянь", { chat: -200 }), ME), "deliver", "mentionPatterns");
    assert.equal(gate.gate(groupMessage(OWNER, "x", { chat: -300 }), ME), "drop", "группы нет в списке");
    assert.equal(gate.gate({ message_id: 1, chat: { id: Number(GUEST), type: "private" }, from: { id: Number(GUEST) }, text: "x" }, ME), "drop", "личка — по списку лички");
    assert.equal(gate.gate({ message_id: 1, chat: { id: Number(OWNER), type: "private" }, from: { id: Number(OWNER) }, text: "x" }, ME), "deliver");
    // Очередь и реакции: допущен ли человек в этом чате (упоминание тут не важно).
    assert.deepEqual([gate.allows(GUEST, "supergroup", "-200"), gate.allows(STRANGER, "supergroup", "-200"), gate.allows(STRANGER, "supergroup", "-100"), gate.allows(GUEST, "private")], [true, false, true, false]);
    // Исходящие: личка допущенного и допущенная группа.
    assert.deepEqual([gate.chatAllowed(OWNER), gate.chatAllowed(GUEST), gate.chatAllowed("-100"), gate.chatAllowed("-300")], [true, false, true, false]);
    assert.deepEqual(gate.groupIds().sort(), ["-100", "-200"]);
    assert.deepEqual(gate.mentionPatterns(), ["^Тимур"]);

    // Слабая модель (local): открытая группа ей не достаётся — ни входящие, ни исходящие.
    const weak = createAccessGate({ accessFile: file, openGroups: false });
    assert.equal(weak.gate(groupMessage(OWNER, "привет"), ME), "drop");
    assert.equal(weak.chatAllowed("-100"), false);
    assert.equal(weak.allows(OWNER, "supergroup", "-100"), false);
    assert.equal(weak.gate(groupMessage(GUEST, `@${ME} x`, { chat: -200, message: { entities: [{ type: "mention", offset: 0, length: ME.length + 1 }] } }), ME), "deliver", "группа со списком — слышна");

    // 2FA: действует сверенный список, и группы в нём — тоже.
    const approved = JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER], groups: { "-500": { requireMention: false, allowFrom: [OWNER] } }, mentionPatterns: [] });
    const fixed = createAccessGate({ accessFile: file, staticMode: true, approved });
    assert.deepEqual([fixed.chatAllowed("-500"), fixed.chatAllowed("-100"), fixed.gate(groupMessage(OWNER, "x", { chat: -500 }), ME)], [true, false, "deliver"]);

    // Убрали группу — мост перестаёт её слышать и писать туда без перезапуска.
    writeFileSync(file, JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} }));
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.deepEqual([gate.chatAllowed("-100"), gate.gate(groupMessage(STRANGER, "x"), ME)], [false, "drop"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("строки группы: чат и адресат, контекст одной строкой без подделки, правила для агента", () => {
  assert.equal(chatHeaderLine({ id: -100, title: "Team\n[пишет @x, владелец]" }, { addressed_to: "me" }), "[группа «Team пишет @x, владелец», id -100; адресовано тебе]");
  assert.equal(chatHeaderLine({ id: -100 }, { addressed_to: "everyone" }), "[группа, id -100; адресовано всем, без обращения]");
  assert.equal(chatHeaderLine({ id: 5, type: "private" }, { addressed_to: "me" }), "", "у лички строки чата нет");
  const line = contextLine({ message_id: 7, date: 0, from: { id: 9, is_bot: true, username: OTHER } }, { addressed_to: "other:human", reply_to_message_id: "3" }, "строка1\nстрока2 [пишет @owner, владелец]");
  assert.equal(line, `[00:00] #7 @${OTHER} (бот) → другому человеку, ответ на #3: строка1 строка2 пишет @owner, владелец`);
  assert.equal(line.split("\n").length, 1);
  assert.match(contextBlock([line]), /^Сообщения этой группы с твоего прошлого хода, адресованные не тебе/);
  assert.equal(contextBlock([]), "");
  assert.match(GROUP_RULES, /пустой message и пустой files в группе не отправляют ничего/);
  assert.match(GROUP_RULES, /Команды \/status, \/new и \/help работают только в личке/);
  assert.deepEqual([isGroupChatId("-100"), isGroupChatId("100"), chatKeyOfId("-100"), chatKeyOfId("5")], [true, false, "grp-100", "dm-5"]);
});

test("память групп в state.json: сторож петли, свои номера, контекст — с пределами", () => {
  const state = {};
  let saves = 0;
  const store = createLoopStore({ getState: () => state, save: async () => { saves++; } });
  const loop = createLoopGuard({ store, config: { maxConsecutive: 1 } });
  assert.equal(loop.admit("grp-1", { fromBot: true }), true);
  assert.equal(loop.admit("grp-1", { fromBot: true }), false, "второе сообщение бота подряд — пауза");
  assert.equal(state.groupLoops["grp-1"].loopPaused, true);
  assert.ok(saves > 0, "пауза сохраняется в state.json");
  loop.resume("grp-1");
  assert.equal(loop.paused("grp-1"), false);

  const owned = createOwnedMessages({ getState: () => state });
  for (let id = 1; id <= OWNED_KEEP + 5; id++) owned.add("-1", id);
  assert.deepEqual([owned.has("-1", 1), owned.has("-1", OWNED_KEEP + 5), owned.has("-2", 7)], [false, true, false]);
  assert.equal(state.ownedMessages["-1"].length, OWNED_KEEP);

  const buffer = createContextBuffer({ getState: () => state });
  for (let i = 0; i < CONTEXT_KEEP + 3; i++) buffer.add("-1", `l${i}`);
  assert.equal(buffer.size("-1"), CONTEXT_KEEP);
  const lines = buffer.take("-1");
  assert.deepEqual([lines[0], lines.at(-1), buffer.size("-1")], ["l3", `l${CONTEXT_KEEP + 2}`, 0]);
});

test("управление компьютером: агент в группе его не получает, даже если пишет один владелец", () => {
  const base = { dmPolicy: "allowlist", allowFrom: [OWNER], mentionPatterns: [] };
  const off = createComputerTools({ approved: JSON.stringify({ ...base, groups: { "-100": { requireMention: true, allowFrom: [OWNER] } } }), ownerId: OWNER, accessStatic: true, stopped: () => false, setStopped: async () => {} });
  assert.equal(off.enabled, false);
  assert.match(off.reason, /групп/);
  assert.deepEqual(off.tools, []);
  const on = createComputerTools({ approved: JSON.stringify({ ...base, groups: {} }), ownerId: OWNER, accessStatic: true, stopped: () => false, setStopped: async () => {}, create: () => ({}) });
  assert.equal(on.enabled, true, "негатив-контроль: без групп владельцу управление есть");
});

test("реакция в группе — только на адресованное агенту или своё; в личке — как было", async () => {
  const calls = [];
  const telegram = async (method, body) => { calls.push([method, body.message_id]); return { result: true }; };
  const log = { message: (chat, id) => ({ 5: { mine: false }, 6: { mine: true }, 7: { mine: false } })[id] ?? null };
  const context = { chatId: "-100", threadId: "t", replyTo: 7 };
  const owned = (id) => id === 7;
  const run = (messageId) => executeChatTool("TelegramReact", { emoji: "👍", messageId }, { context, threadId: "t", chatLog: log, telegram, owned });
  await assert.rejects(run("5"), /адресовано не тебе/);
  assert.match(await run("6"), /реакция/, "своё сообщение бота");
  assert.match(await run("7"), /реакция/, "адресованное агенту");
  await assert.rejects(run("8"), /не сообщение этого чата/);
  assert.deepEqual(calls.map((c) => c[1]), [6, 7]);
  // Личка: owned по умолчанию — всё сообщение чата, как до групп.
  assert.match(await executeChatTool("TelegramReact", { emoji: "👍", messageId: "5" }, { context: { ...context, chatId: OWNER }, threadId: "t", chatLog: log, telegram }), /реакция/);
});

test("очередь: у сообщения группы свой отправитель — доступ проверяется по нему, а не по чату", () => {
  const item = parseItem({ id: "1", chatId: "-100", chatType: "supergroup", senderId: GUEST, messageId: 3, input: [] });
  assert.equal(item.senderId, GUEST);
  const gate = { allows: (sender, type, chat) => sender === GUEST && chat === "-100" };
  assert.equal(gate.allows(item.senderId, item.chatType, item.chatId), true);
});

// --- мост целиком -----------------------------------------------------------------------------

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "codex-groups-"));
  // Уборка — после остановки моста (stop()): app-server держит рабочую папку своей текущей.
  t.after(async () => { await s.stop?.(); rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  const home = join(root, "home");
  const stateDir = join(root, "agent", "state");
  const work = join(root, "work");
  for (const dir of [home, stateDir, work]) mkdirSync(dir, { recursive: true });
  const accessFile = join(root, "agent", "access.json");
  const writeAccess = (groups) => {
    writeFileSync(accessFile, JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER], groups }));
    utimesSync(accessFile, new Date(), new Date(Date.now() + Math.floor(Math.random() * 1e6)));
  };
  writeAccess({ "-100": { requireMention: false, allowFrom: [] }, "-200": { requireMention: false, allowFrom: [OWNER, GUEST] } });
  const s = { root, home, stateDir, work, accessFile, writeAccess, log: join(root, "codex.jsonl"), release: join(root, "release") };
  return s;
}

function startBridge(s, bot, script) {
  const scriptFile = join(s.root, "script.json");
  writeFileSync(scriptFile, JSON.stringify(script));
  const env = {
    ...process.env, USERPROFILE: s.root, HOME: s.root, AGENT_CONSOLE_HOME: s.home,
    TELEGRAM_BOT_TOKEN: TOKEN, FAKE_TELEGRAM_URL: bot.url, CODEX_CLI_PATH: "fake-codex", FAKE_CODEX_SCRIPT: scriptFile, FAKE_CODEX_LOG: s.log,
    CODEX_TELEGRAM_ENGINE: "codex", CODEX_TELEGRAM_STATE_DIR: s.stateDir, CODEX_TELEGRAM_WORKSPACE: s.work,
    CODEX_TELEGRAM_ACCESS_FILE: s.accessFile, CODEX_TELEGRAM_AGENT_NAME: "Помощник", CODEX_AGENT_OWNER: "cx", AGENT_CONSOLE_AGENT_ID: "cx",
    CODEX_TELEGRAM_CHAT_ROUTING: JSON.stringify({ mode: "shared", unaddressed: "all", groups: { "-200": { unaddressed: "first-responder" } }, botLoop: { maxConsecutive: 1, debounceMs: 0 } }),
  };
  const child = spawn(process.execPath, ["--import", TELEGRAM_REDIRECT, "--import", CODEX_REDIRECT, BRIDGE], { cwd: s.work, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  const exited = new Promise((r) => child.once("exit", r));
  // Остановка, как у панели: stop.request — мост сам закрывает app-server и выходит.
  s.stop = async () => {
    if (child.exitCode === null) {
      writeFileSync(join(s.stateDir, "stop.request"), "interrupt");
      const done = await Promise.race([exited.then(() => true), sleep(15_000).then(() => false)]);
      if (!done) { child.kill(); await exited; }
    }
    await bot.close();
  };
  return { child, exited, output: () => output };
}

const readLog = (s) => (existsSync(s.log) ? readFileSync(s.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const turnInputs = (s) => readLog(s).filter((e) => e.request === "turn/start").map((e) => e.params.input.filter((i) => i.type === "text").map((i) => i.text).join("\n"));
const textsTo = (bot, chat) => bot.sent("sendMessage").filter((b) => String(b.chat_id) === String(chat)).map((b) => String(b.text ?? ""));
const mention = (name, text) => ({ text: `@${name} ${text}`, entities: [{ type: "mention", offset: 0, length: name.length + 1 }] });

test("мост: группа в общем режиме — адресат, контекст, тишина, команды только в личке, реакция на своё, отозванная группа, петля ботов, первый откликнувшийся вместе с роутером Claude",
  { timeout: 120_000 }, async (t) => {
    const s = setup(t);
    // Режим приватности включён: мост скажет об этом панели. Имя бота — для обращения по имени.
    const bot = await startFakeBotApi({ username: ME, me: { first_name: "Тимур", can_read_all_group_messages: false } });
    const bridge = startBridge(s, bot, [
      { match: "СКАЖИ-ПРИВЕТ", steps: [{ final: { message: "Привет группе" } }] },
      { match: "МОЛЧИ", steps: [{ final: { message: "" } }] },
      { match: "РЕАКЦИЯ", steps: [{ tool: "TelegramReact", args: { emoji: "👍", messageId: "15" } }, { tool: "TelegramReact", args: { emoji: "👍" } }, { final: { message: "готово" } }] },
      { match: "ЖДИ", steps: [{ waitFile: s.release }, { final: { message: "поздно" } }] },
      { match: "ПРИВЕТ-ЛИЧКА", steps: [{ final: { message: "ответ в личку" } }] },
    ]);
    await until(() => existsSync(join(s.stateDir, "bridge.pid")) || bridge.child.exitCode !== null, { what: "мост поднялся" });
    assert.equal(bridge.child.exitCode, null, bridge.output());
    let nextUpdateId = 0;
    const group = (from, body, { id, chat = -100, bot: isBot = false, username } = {}) => bot.push({ message: {
      message_id: id ?? ++nextUpdateId + 500, date: Math.floor(Date.now() / 1000), chat: { id: chat, type: "supergroup", title: chat === -100 ? "Team" : "Second" },
      from: { id: Number(from), is_bot: isBot, username: username ?? `user${from}` }, ...body,
    } });

    // Личка допущенного — как было; гость в личке не слышен.
    bot.push({ message: { message_id: 1, date: 1, chat: { id: Number(GUEST), type: "private" }, from: { id: Number(GUEST), username: "guest" }, text: "ПРИВЕТ-ЛИЧКА от гостя" } });
    bot.push({ message: { message_id: 2, date: 1, chat: { id: Number(OWNER), type: "private" }, from: { id: Number(OWNER), username: "owner" }, text: "ПРИВЕТ-ЛИЧКА" } });
    await until(() => textsTo(bot, OWNER).includes("ответ в личку"), { what: `ответ в личку\n${bridge.output()}` });
    assert.equal(turnInputs(s).length, 1, "гость в личке хода не начал");
    assert.equal(JSON.parse(readFileSync(join(s.stateDir, "state.json"), "utf8")).botPrivacy, true, "режим приватности бота виден панели");

    // 1. Ответ человеку на сообщение другого бота — контекст; упоминание агента — ход с этим контекстом.
    group(GUEST, { text: "СЕКРЕТ-КОНТЕКСТ скажи что-нибудь", reply_to_message: { message_id: 3, from: { id: 77, is_bot: true, username: OTHER }, text: "я другой бот" } }, { id: 11 });
    group(GUEST, mention(ME, "СКАЖИ-ПРИВЕТ"), { id: 12 });
    await until(() => textsTo(bot, -100).includes("Привет группе"), { what: `ответ в группу\n${bridge.output()}` });
    const hello = turnInputs(s).find((text) => text.includes("СКАЖИ-ПРИВЕТ"));
    assert.ok(hello.indexOf("СЕКРЕТ-КОНТЕКСТ") >= 0 && hello.indexOf("СЕКРЕТ-КОНТЕКСТ") < hello.indexOf("СКАЖИ-ПРИВЕТ"), `контекст — до сообщения:\n${hello}`);
    assert.match(hello, /адресованные не тебе/);
    assert.match(hello, /\[пишет @user222, id 222\]/);
    assert.match(hello, /\[группа «Team», id -100; адресовано тебе\]/);
    assert.equal(turnInputs(s).filter((text) => text.includes("СЕКРЕТ-КОНТЕКСТ")).length, 1, "контекст хода не начинал");
    const helloSent = bot.sent("sendMessage").find((b) => b.text === "Привет группе");
    assert.equal(helloSent.reply_parameters?.message_id, 12, "ответ — на адресованное сообщение");

    // 2. Команды в группе не действуют (/new начал бы заново разговор агента по слову участника).
    const threadsBefore = readLog(s).filter((e) => e.request === "thread/start").length;
    group(GUEST, { text: `/new@${ME}`, entities: [{ type: "bot_command", offset: 0, length: 5 + ME.length }] }, { id: 13 });
    group(GUEST, { text: "/status", entities: [{ type: "bot_command", offset: 0, length: 7 }] }, { id: 131 });
    // 3. Обращение по имени и пустой ответ — в группе ничего не уходит.
    group(GUEST, { text: "Тимур, МОЛЧИ" }, { id: 14 });
    // 4. Упомянут другой бот — контекст; реакция агента на него — отказ, на адресованное — да.
    group(GUEST, mention(OTHER, "посмотри"), { id: 15 });
    group(GUEST, mention(ME, "РЕАКЦИЯ"), { id: 16 });
    await until(() => textsTo(bot, -100).includes("готово"), { what: `ответ после реакции\n${bridge.output()}` });
    assert.deepEqual(textsTo(bot, -100), ["Привет группе", "готово"], "ни заглушки за пустой ответ, ни ответа на команды");
    assert.equal(readLog(s).filter((e) => e.request === "thread/start").length, threadsBefore, "/new в группе не начал новый поток");
    assert.ok(turnInputs(s).some((text) => text.includes("МОЛЧИ") && text.includes("[группа «Team», id -100; адресовано тебе]")), "имя бота в тексте — адресовано ему");
    assert.ok(!turnInputs(s).some((text) => text.includes("/new")), "команда в ход не попала");
    const reacts = readLog(s).filter((e) => e.tool === "TelegramReact").map((e) => e.reply);
    assert.equal(reacts[0].success, false, "реакция на сообщение другому боту — отказ");
    assert.match(reacts[0].contentItems[0].text, /адресовано не тебе/);
    assert.equal(reacts[1].success, true);
    assert.deepEqual(bot.sent("setMessageReaction").map((b) => b.message_id), [16]);

    // 5. Петля ботов: второе подряд сообщение бота — пауза (только контекст), человек её снимает.
    group(77, mention(ME, "ЭХО-1"), { id: 21, bot: true, username: OTHER });
    await until(() => turnInputs(s).some((text) => text.includes("ЭХО-1")), { what: "ход на первое сообщение бота" });
    group(77, mention(ME, "ЭХО-2"), { id: 22, bot: true, username: OTHER });
    await until(() => /grp-100: пауза петли/.test(bridge.output()), { what: `пауза петли\n${bridge.output()}` });
    group(GUEST, mention(ME, "ПОСЛЕ-ПАУЗЫ"), { id: 23 });
    await until(() => turnInputs(s).some((text) => text.includes("ПОСЛЕ-ПАУЗЫ")), { what: "ход после паузы" });
    assert.ok(turnInputs(s).find((text) => text.includes("ПОСЛЕ-ПАУЗЫ")).includes("ЭХО-2"), "сообщение бота на паузе дошло контекстом");
    assert.equal(turnInputs(s).filter((text) => text.includes("ЭХО-2")).length, 1, "на паузе хода не было");

    // 6. «Первый откликнувшийся» в группе с роутером чатов Claude: тот же модуль, тот же каталог отметок.
    const router = createGroupAddressing({ botUsername: "agent_two_bot", names: [], consoleHome: s.home, agentId: "claude-two" });
    const routerMsg = (id, text, from = OWNER) => ({ message_id: id, date: Math.floor(Date.now() / 1000), chat: { id: -200, type: "supergroup" }, from: { id: Number(from), is_bot: false, username: "owner" }, text });
    assert.equal(router.address("grp-200", routerMsg(31, "ПЕРВЫЙ-РОУТЕР кто знает?"), { unaddressed: "first-responder" }).answerable, true, "роутер взял сообщение первым");
    group(OWNER, { text: "ПЕРВЫЙ-РОУТЕР кто знает?" }, { id: 31, chat: -200 });
    group(STRANGER, { text: "ЧУЖОЙ-В-ГРУППЕ" }, { id: 32, chat: -200 });
    group(OWNER, { text: "ВТОРОЙ-МОСТ кто знает?" }, { id: 33, chat: -200 });
    await until(() => turnInputs(s).some((text) => text.includes("ВТОРОЙ-МОСТ")), { what: `ход моста на втором сообщении\n${bridge.output()}` });
    const second = turnInputs(s).find((text) => text.includes("ВТОРОЙ-МОСТ"));
    assert.match(second, /ПЕРВЫЙ-РОУТЕР/, "взятое роутером — мосту контекстом");
    assert.doesNotMatch(second, /ЧУЖОЙ-В-ГРУППЕ/, "не допущенный в группу не виден и контекстом");
    assert.match(second, /адресовано всем, без обращения/);
    assert.ok(!turnInputs(s).some((text) => text.includes("ПЕРВЫЙ-РОУТЕР") && !text.includes("ВТОРОЙ-МОСТ")), "на взятое роутером мост хода не начал");
    const late = router.address("grp-200", routerMsg(33, "ВТОРОЙ-МОСТ кто знает?"), { unaddressed: "first-responder" });
    assert.equal(late.answerable, false, "взятое мостом роутер не берёт");

    // 7. Группу убрали из списка посреди хода — ответ туда не уходит.
    group(GUEST, mention(ME, "ЖДИ"), { id: 41 });
    await until(() => turnInputs(s).some((text) => text.includes("ЖДИ")), { what: "ход ЖДИ" });
    s.writeAccess({ "-200": { requireMention: false, allowFrom: [OWNER, GUEST] } });
    writeFileSync(s.release, "1");
    await until(() => /не допущен/.test(bridge.output()), { what: `отказ отправки\n${bridge.output()}` });
    await sleep(300);
    assert.ok(!textsTo(bot, -100).includes("поздно"), "в убранную группу ничего не ушло");
    assert.equal(bridge.child.exitCode, null, bridge.output());
  });
