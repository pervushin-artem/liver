// Правило доступа роутера чатов = правило официального Telegram-плагина.
//
// Главная проверка — исполнением: функции gate/isMentioned/pruneExpired/dmCommandGate/chunk
// вырезаются из УСТАНОВЛЕННОГО server.ts плагина, с них снимаются типы, и одни и те же
// обновления (тысячи случайных и набор пограничных) прогоняются через плагин и через
// console-core/telegram-gate.mjs. Сравниваются и решение, и то, как изменился access.
// Плагин не установлен — проверка пропускается и называет причину; табличные случаи
// ниже работают всегда.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as mod from "node:module";

import {
  addressMessage, chatAllowed, chatKeyOf, chunkText, dmCommandGate, gateMessage, isChatKey, isMentioned, normalizeAccess,
  forwardSummary, replySummary, staticSnapshot,
} from "../console-core/telegram-gate.mjs";
import { describeMessage } from "../console-core/telegram-content.mjs";

function pluginServerPath() {
  const root = join(process.env.USERPROFILE || homedir(), ".claude", "plugins", "cache", "claude-plugins-official", "telegram");
  if (!existsSync(root)) return null;
  const versions = readdirSync(root).filter((v) => existsSync(join(root, v, "server.ts")))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return versions.length ? join(root, versions.at(-1), "server.ts") : null;
}

function cutFunction(src, name) {
  const start = src.indexOf(`\nfunction ${name}(`);
  if (start < 0) throw new Error(`в server.ts нет function ${name}`);
  const end = src.indexOf("\n}\n", start);
  return src.slice(start, end + 3);
}

function loadPluginGate(serverPath) {
  const src = readFileSync(serverPath, "utf8").replace(/\r\n/g, "\n");
  const ts = ["pruneExpired", "gate", "dmCommandGate", "isMentioned", "chunk"].map((n) => cutFunction(src, n)).join("\n");
  const js = mod.stripTypeScriptTypes(ts);
  // Окружение, которое у плагина даёт модуль: access из памяти, запись — в счётчик.
  const factory = new Function("state", "randomBytes", `
    let botUsername = state.botUsername;
    const loadAccess = () => state.access;
    const saveAccess = () => { state.saves++; };
    const Date = { now: () => state.now };
    ${js}
    return { gate, dmCommandGate, isMentioned, chunk };`);
  return (state) => factory(state, () => ({ toString: () => state.code }));
}

// --- генератор случайных обновлений ------------------------------------------------

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const BOT = "fleet_test_bot";
const USERS = ["111", "222", "333", "444"];
const GROUPS = ["-100500", "-100600", "-42"];

function randomAccess(r) {
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const some = (arr) => arr.filter(() => r() < 0.4);
  const groups = {};
  for (const g of GROUPS) if (r() < 0.6) {
    const pol = {};
    if (r() < 0.8) pol.requireMention = r() < 0.6;
    if (r() < 0.7) pol.allowFrom = some(USERS);
    groups[g] = pol;
  }
  const pending = {};
  const n = Math.floor(r() * 4);
  for (let i = 0; i < n; i++) {
    pending[`c0de0${i}`] = { senderId: pick(USERS), chatId: pick(USERS), createdAt: 0, expiresAt: r() < 0.3 ? 500 : 5_000_000, replies: pick([1, 2, undefined]) };
  }
  const a = { dmPolicy: pick(["pairing", "allowlist", "disabled", undefined]), allowFrom: some(USERS), groups, pending };
  if (r() < 0.5) a.mentionPatterns = some(["^агент", "hey\\s+bot", "([", "ПОМОГИ"]);
  return normalizeAccess(JSON.parse(JSON.stringify(a)));
}

function randomMessage(r) {
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const type = pick(["private", "private", "group", "supergroup", "channel"]);
  const from = r() < 0.05 ? undefined : { id: Number(pick(USERS)), is_bot: false, username: pick(["anna", "boris", undefined]) };
  const chatId = type === "private" ? (from ? from.id : 111) : Number(pick(GROUPS));
  const texts = [`@${BOT} привет`, `@${BOT.toUpperCase()} да`, "агент, сделай", "hey   bot", "просто текст", "помоги", "@other_bot hi", "ПОМОГИ!"];
  const text = pick(texts);
  const m = { message_id: 7, date: 1, chat: { id: chatId, type }, from };
  const asCaption = r() < 0.3;
  if (asCaption) { m.caption = text; m.photo = [{ file_id: "p1", file_unique_id: "u1" }]; } else m.text = text;
  const ents = [];
  const at = text.indexOf("@");
  if (at >= 0 && r() < 0.8) ents.push({ type: "mention", offset: at, length: text.slice(at).split(" ")[0].length });
  if (r() < 0.1) ents.push({ type: "text_mention", offset: 0, length: 3, user: { is_bot: r() < 0.7, username: pick([BOT, "x"]) } });
  if (ents.length) m[asCaption ? "caption_entities" : "entities"] = ents;
  if (r() < 0.2) m.reply_to_message = { from: { username: pick([BOT, "anna", undefined]) } };
  return m;
}

const pluginPath = pluginServerPath();

test("решения роутера совпадают с gate() установленного плагина (5000 случайных и пограничные)", { skip: pluginPath ? false : "Telegram-плагин не установлен: сверять не с чем" }, () => {
  const makePlugin = loadPluginGate(pluginPath);
  const r = rng(20261102);
  for (let i = 0; i < 5000; i++) {
    const access = randomAccess(r);
    const message = randomMessage(r);
    const now = 1000;
    const pState = { access: JSON.parse(JSON.stringify(access)), botUsername: BOT, saves: 0, now, code: "abc123" };
    const plugin = makePlugin(pState);
    const ctx = { from: message.from, chat: message.chat, message };
    const expected = plugin.gate(ctx);
    const mine = JSON.parse(JSON.stringify(access));
    const got = gateMessage(mine, message, BOT, { now, newCode: () => "abc123" });
    const view = (x) => (x.action === "pair" ? { action: x.action, code: x.code, isResend: x.isResend } : { action: x.action });
    assert.deepEqual(view(got), view(expected), `случай ${i}: ${JSON.stringify({ access, message })}`);
    assert.deepEqual(mine, pState.access, `случай ${i}: access изменён по-разному`);
    assert.equal(got.save, pState.saves > 0, `случай ${i}: признак записи access.json`);
    // Команды бота.
    const cState = { access: JSON.parse(JSON.stringify(access)), botUsername: BOT, saves: 0, now, code: "x" };
    const cmdExpected = makePlugin(cState).dmCommandGate(ctx);
    const cmdGot = dmCommandGate(JSON.parse(JSON.stringify(access)), message, now);
    assert.equal(Boolean(cmdGot), Boolean(cmdExpected), `случай ${i}: команда`);
  }
  // Деление текста.
  const long = Array.from({ length: 40 }, (_, i) => `абзац ${i} ` + "слово ".repeat(30)).join("\n\n");
  const plugin = makePlugin({ access: {}, botUsername: BOT, saves: 0, now: 0, code: "" });
  for (const limit of [50, 333, 4096]) for (const mode of ["length", "newline"]) {
    assert.deepEqual(chunkText(long, limit, mode), plugin.chunk(long, limit, mode));
  }
});

test("деление текста не режет эмодзи пополам", () => {
  const text = "😀".repeat(10);
  for (const limit of [3, 5, 7]) {
    const parts = chunkText(text, limit, "length");
    assert.equal(parts.join(""), text, `limit ${limit}`);
    for (const part of parts) assert.ok(!/[\ud800-\udbff]$/.test(part) && !/^[\udc00-\udfff]/.test(part), `limit ${limit}: пара суррогатов разрезана`);
  }
  // Негатив-контроль: прямой срез по пределу делит пару.
  assert.match("😀😀".slice(0, 3), /[\ud800-\udbff]$/);
  assert.deepEqual(chunkText("abc def", 4, "newline"), ["abc", " def"], "по пробелу, как у плагина");
});

test("сверка с плагином сама краснеет, если правило разошлось (негатив-контроль)", { skip: pluginPath ? false : "Telegram-плагин не установлен" }, () => {
  const makePlugin = loadPluginGate(pluginPath);
  // Сломанное правило: ответ на сообщение бота НЕ считается упоминанием.
  const broken = (access, message) => {
    const m = { ...message };
    delete m.reply_to_message;
    return gateMessage(access, m, BOT, { now: 1000, newCode: () => "abc123" }).action;
  };
  const access = normalizeAccess({ dmPolicy: "allowlist", allowFrom: ["111"], groups: { "-100500": { requireMention: true } } });
  const message = { message_id: 1, chat: { id: -100500, type: "supergroup" }, from: { id: 111 }, text: "ок", reply_to_message: { from: { username: BOT } } };
  const plugin = makePlugin({ access: JSON.parse(JSON.stringify(access)), botUsername: BOT, saves: 0, now: 1000, code: "abc123" });
  assert.equal(plugin.gate({ from: message.from, chat: message.chat, message }).action, "deliver");
  assert.equal(broken(JSON.parse(JSON.stringify(access)), message), "drop", "сломанное правило расходится с плагином");
});

test("табличные случаи: личка, группа, упоминание, статический режим", () => {
  const base = { dmPolicy: "allowlist", allowFrom: ["111"], groups: { "-100500": { requireMention: true, allowFrom: [] }, "-100600": { requireMention: false, allowFrom: ["222"] } } };
  const a = () => normalizeAccess(JSON.parse(JSON.stringify(base)));
  const dm = (id, text = "hi") => ({ chat: { id, type: "private" }, from: { id }, text });
  assert.equal(gateMessage(a(), dm(111), BOT).action, "deliver");
  assert.equal(gateMessage(a(), dm(999), BOT).action, "drop");
  const grp = (id, from, text, extra = {}) => ({ chat: { id, type: "supergroup" }, from: { id: from }, text, ...extra });
  assert.equal(gateMessage(a(), grp(-100500, 999, "привет"), BOT).action, "drop", "без упоминания");
  assert.equal(gateMessage(a(), grp(-100500, 999, `@${BOT} привет`, { entities: [{ type: "mention", offset: 0, length: BOT.length + 1 }] }), BOT).action, "deliver");
  assert.equal(gateMessage(a(), grp(-100500, 999, "да", { reply_to_message: { from: { username: BOT } } }), BOT).action, "deliver", "ответ боту — упоминание");
  assert.equal(gateMessage(a(), grp(-100600, 999, "x"), BOT).action, "drop", "не в allowFrom группы");
  assert.equal(gateMessage(a(), grp(-100600, 222, "x"), BOT).action, "deliver");
  assert.equal(gateMessage(a(), grp(-777, 111, "x"), BOT).action, "drop", "незнакомая группа");
  const pairing = normalizeAccess({ dmPolicy: "pairing" });
  assert.equal(gateMessage(pairing, dm(5), BOT, { newCode: () => "c0ffee" }).action, "pair");
  assert.equal(staticSnapshot(normalizeAccess({ dmPolicy: "pairing", pending: { x: {} } })).dmPolicy, "allowlist");
  assert.deepEqual(staticSnapshot(normalizeAccess({ dmPolicy: "pairing", pending: { x: {} } })).pending, {});
  assert.equal(isMentioned({ text: "агент!" }, BOT, ["([", "^агент"]), true, "битое выражение пропускается");
  assert.equal(chatAllowed(a(), "111"), true);
  assert.equal(chatAllowed(a(), "-100500"), true);
  assert.equal(chatAllowed(a(), "222"), false);
});

test("ключ чата: только личка и группы, только цифры", () => {
  assert.equal(chatKeyOf({ id: 123, type: "private" }), "dm-123");
  assert.equal(chatKeyOf({ id: -1001234567890, type: "supergroup" }), "grp-1001234567890");
  assert.equal(chatKeyOf({ id: -42, type: "group" }), "grp-42");
  assert.equal(chatKeyOf({ id: -5, type: "channel" }), null);
  assert.equal(chatKeyOf({ id: "1;rm", type: "private" }), null);
  assert.equal(chatKeyOf({ id: "123456789012345678901", type: "private" }), null);
  for (const k of ["dm-1", "grp-99999999999999999999"]) assert.ok(isChatKey(k), k);
  for (const k of ["dm-", "dm-1/..", "grp--1", "x-1", "dm-1 ", "DM-1", "dm-123456789012345678901"]) assert.ok(!isChatKey(k), k);
});

test("вид сообщения и подпись: как обработчики плагина", () => {
  assert.deepEqual(describeMessage({ text: "a" }), { text: "a" });
  assert.equal(describeMessage({ photo: [{ file_id: "s" }, { file_id: "big" }] }).photo.file_id, "big");
  assert.equal(describeMessage({ document: { file_id: "d", file_name: "a<b>;c.txt" } }).text, "(document: a_b__c.txt)");
  assert.equal(describeMessage({ new_chat_title: "x" }), null);
});

// --- адресат сообщения в группе (наблюдённый сбой: на реплай Агенту 1 ответили оба) ---------
// Решение оператора: видит агент ВСЁ, отвечать может только на адресованное ему.

const ME = "agent_one_bot";
const OTHER = "agent_two_bot";
const grpMsg = (extra) => ({ message_id: 50, chat: { id: -100500, type: "supergroup" }, from: { id: 111, is_bot: false }, text: "сделай отчёт", ...extra });
const mention = (name, text = `@${name} сделай`) => ({ text, entities: [{ type: "mention", offset: 0, length: name.length + 1 }] });

export const ROUTING_CASES = [
  { name: "реплай на сообщение другого бота — контекст", msg: grpMsg({ reply_to_message: { message_id: 7, from: { is_bot: true, username: OTHER }, text: "готово" } }), answerable: false, to: `other:${OTHER}` },
  { name: "упомянут только другой бот — контекст", msg: grpMsg(mention(OTHER)), answerable: false, to: `other:${OTHER}` },
  { name: "text_mention другого бота — контекст", msg: grpMsg({ text: "Два, глянь", entities: [{ type: "text_mention", offset: 0, length: 3, user: { id: 9, is_bot: true, username: OTHER } }] }), answerable: false, to: `other:${OTHER}` },
  { name: "реплай человеку — разговор людей, контекст", msg: grpMsg({ reply_to_message: { message_id: 3, from: { is_bot: false, id: 222 }, text: "привет" } }), answerable: false, to: "other:human" },
  { name: "упомянут человек — разговор людей, контекст", msg: grpMsg(mention("anna")), answerable: false, to: "other:human" },
  { name: "реплай на моё сообщение — мне", msg: grpMsg({ reply_to_message: { message_id: 8, from: { is_bot: true, username: ME }, text: "отчёт ниже" } }), answerable: true, to: "me" },
  { name: "упомянут я — мне", msg: grpMsg(mention(ME)), answerable: true, to: "me" },
  { name: "моё имя по mentionPatterns — мне", msg: grpMsg({ text: "Первый, сделай отчёт" }), patterns: ["^перв"], answerable: true, to: "me" },
  { name: "реплай другому боту, но упомянут я — мне", msg: grpMsg({ ...mention(ME), reply_to_message: { message_id: 7, from: { is_bot: true, username: OTHER } } }), answerable: true, to: "me" },
  { name: "без адресата, all — всем", msg: grpMsg({}), unaddressed: "all", answerable: true, to: "everyone" },
  { name: "без адресата, none — контекст", msg: grpMsg({}), unaddressed: "none", answerable: false, to: "everyone" },
  { name: "без адресата, first-responder — тому, кто взял первым", msg: grpMsg({}), unaddressed: "first-responder", answerable: true, to: "everyone", claim: true },
  { name: "личка — всегда мне", msg: { chat: { type: "private" }, from: { id: 1 }, text: "x" }, answerable: true, to: "me" },
];

function routingOutcomes(fn) {
  return ROUTING_CASES.map((c) => {
    const r = fn(c.msg, ME, { mentionPatterns: c.patterns ?? [], unaddressed: c.unaddressed ?? "all" });
    return { name: c.name, answerable: r.answerable, to: r.header.addressed_to, claim: r.needsClaim === true };
  });
}

test("адресат в группе решается кодом: другому боту и людям — контекст без права ответа, мне — с правом", () => {
  const expected = ROUTING_CASES.map((c) => ({ name: c.name, answerable: c.answerable, to: c.to, claim: c.claim === true }));
  assert.deepEqual(routingOutcomes(addressMessage), expected);
  // Негатив-контроль: «отвечать можно на всё» (как у плагина) — краснеет.
  const plugin = (m, me, o) => ({ ...addressMessage(m, me, o), answerable: true });
  assert.notDeepEqual(routingOutcomes(plugin), expected);
  // И без различения автора реплая — тоже.
  const noReply = (m, me, o) => addressMessage({ ...m, reply_to_message: undefined }, me, o);
  assert.notDeepEqual(routingOutcomes(noReply), expected);
});

test("заголовок несёт адресата явно: reply_to_message_id, автор, цитата, упоминания", () => {
  const r = addressMessage(grpMsg({ ...mention(ME, `@${ME} и @${OTHER} гляньте`), reply_to_message: { message_id: 8, from: { is_bot: true, username: OTHER }, text: "x".repeat(400) } }), ME);
  assert.equal(r.header.addressed_to, "me");
  assert.equal(r.header.reply_to_message_id, "8");
  assert.equal(r.header.reply_to_author, OTHER);
  assert.ok(r.header.reply_quote.length <= 161);
  assert.deepEqual(r.header.mentions, [ME]);
  assert.equal(addressMessage(grpMsg({ reply_to_message: { message_id: 3, from: { is_bot: false } } }), ME).header.reply_to_author, "human");
});

test("ничего от человека не пропадает молча: стикеры, GIF, кружки, опросы, контакты, места — хотя бы пометка вида", () => {
  const d = (extra) => describeMessage({ message_id: 1, date: 1, chat: { id: 1, type: "private" }, from: { id: 1 }, ...extra });
  // Статичный стикер — сам картинкой; анимированный и видео — превью; пометка с эмодзи всегда.
  assert.deepEqual(d({ sticker: { file_id: "st", emoji: "😺" } }), { text: "[стикер 😺]", attachment: { kind: "sticker", file_id: "st", size: undefined }, photo: { file_id: "st" } });
  const tgs = d({ sticker: { file_id: "st", emoji: "😺", is_animated: true, thumbnail: { file_id: "th" } } });
  assert.equal(tgs.photo.file_id, "th");
  assert.match(tgs.text, /^\[стикер 😺/);
  assert.equal(d({ sticker: { file_id: "st", is_video: true, thumb: { file_id: "old" } } }).photo.file_id, "old");
  assert.equal(d({ sticker: { file_id: "st", emoji: "😺", is_video: true } }).text, "[стикер 😺, анимированный]", "без превью — всё равно пометка");
  const gif = d({ animation: { file_id: "a", thumbnail: { file_id: "at" } }, document: { file_id: "a" }, caption: "смешно" });
  assert.equal(gif.attachment.kind, "animation", "у GIF есть и document — анимация важнее");
  assert.equal(gif.text, "[анимация]\nсмешно");
  assert.equal(d({ video_note: { file_id: "v", thumbnail: { file_id: "vt" } } }).photo.file_id, "vt");
  // Сам ролик — для листа кадров: у видео-стикера, GIF, кружка и видео; у лотти-стикера и статичного — нет.
  assert.deepEqual(d({ sticker: { file_id: "vs", is_video: true, file_size: 9 } }).motion, { file_id: "vs", size: 9 });
  assert.equal(d({ sticker: { file_id: "st", is_animated: true } }).motion, undefined, "лотти ffmpeg не читает");
  assert.equal(gif.motion.file_id, "a");
  assert.equal(d({ video_note: { file_id: "v" } }).motion.file_id, "v");
  assert.equal(d({ video: { file_id: "vid" } }).motion.file_id, "vid");
  assert.equal(d({ poll: { question: "Когда?", options: [{ text: "завтра" }, { text: "никогда" }] } }).text, "[опрос] Когда?\n1. завтра\n2. никогда");
  assert.match(d({ contact: { first_name: "Анна", phone_number: "+0" } }).text, /^\[контакт\] Анна/);
  assert.match(d({ venue: { title: "Кафе", address: "ул. 1", location: { latitude: 1, longitude: 2 } }, location: { latitude: 1, longitude: 2 } }).text, /^\[место\] Кафе/);
  assert.equal(d({ location: { latitude: 55.7, longitude: 37.6 } }).text, "[геолокация] 55.7, 37.6");
  assert.equal(d({ dice: { emoji: "🎲", value: 4 } }).text, "[🎲 4]");
  assert.equal(d({ story: { id: 1 } }).text, "[получено сообщение неподдерживаемого типа: story; message_id 1]", "незнакомый вид — пометка, а не тишина");
  // Служебное (вступления, закрепы) — не реплика человека, сессии не отдаётся.
  assert.equal(d({ new_chat_members: [{ id: 2 }] }), null);
  assert.equal(d({ pinned_message: { message_id: 1 } }), null);
});

test("адресат по имени и продолжение разговора (живые случаи 02.11.2026)", async () => {
  const { nameAliases } = await import("../console-core/telegram-gate.mjs");
  assert.deepEqual(nameAliases("Тестовый бот Тимур", "Агент 2"), ["тестовый бот тимур", "тимур", "агент 2"], "служебные слова и числа — не имя");
  const to = (text, o) => addressMessage({ message_id: 1, chat: { id: -1, type: "supergroup" }, from: { id: 5 }, text }, "zbot", o).header.addressed_to;
  const names = { me: nameAliases("Тестовый бот Тимур"), others: { kbot: nameAliases("Помощник Мария") } };
  // «Тимур, …» раньше уходило как everyone, и отвечали оба.
  assert.equal(to("Тимур, привет", { names }), "me");
  assert.equal(to("передай Тимуру", { names }), "me", "склонение");
  assert.equal(to("Тимуровка — село", { names }), "everyone", "другое слово с тем же началом — не имя");
  assert.equal(to("Мария, а ты?", { names }), "other:kbot");
  assert.equal(to("Мария, спроси у Тимура", { names }), "other:kbot", "названы оба — адресат тот, кого назвали первым");
  assert.equal(to("просто текст", { names }), "everyone");
  // Продолжение: без адресата — тому, кто говорил последним; «всем» не перехватывается.
  assert.equal(to("а дальше?", { names, recentBot: "kbot" }), "other:kbot");
  assert.equal(to("а дальше?", { names, recentBot: "zbot" }), "me");
  assert.equal(to("агенты, привет", { names, recentBot: "kbot" }), "everyone");
  assert.equal(to("Тимур, а ты?", { names, recentBot: "kbot" }), "me", "имя сильнее продолжения");
});

// Ответ на файл без подписи («этот давай» на присланный ботом звук): агент обязан
// получить, ЧТО это было, а не только номер сообщения (живой случай 06.11.2026).
test("ответ на файл без подписи: агент видит вид и имя файла", () => {
  const reply = { message_id: 7, from: { is_bot: true, username: "me_bot" }, audio: { file_id: "x", file_name: "3-boing.mp3" } };
  const r = addressMessage({ chat: { type: "private" }, from: { id: 1 }, text: "этот давай", reply_to_message: reply }, "me_bot");
  assert.equal(r.header.reply_quote, "[аудио 3-boing.mp3]");
  assert.equal(replySummary({ photo: [{}], caption: "обложка" }), "[фото] обложка");
  assert.equal(replySummary({ document: { file_name: "план.pdf" } }), "[файл план.pdf]");
  assert.equal(replySummary({ text: "просто текст" }), "просто текст");
});

test("пересланное: агент видит автора оригинала (бот, человек, канал)", () => {
  const bot = { forward_origin: { type: "user", sender_user: { is_bot: true, first_name: "Тестовка", username: "sample_bot" } } };
  assert.equal(forwardSummary(bot), "бот Тестовка @sample_bot");
  assert.equal(forwardSummary({ forward_origin: { type: "hidden_user", sender_user_name: "Ира" } }), "Ира");
  assert.equal(forwardSummary({ forward_origin: { type: "channel", chat: { title: "Новости" } } }), "канал Новости");
  assert.equal(forwardSummary({ text: "не пересланное" }), "");
  const r = addressMessage({ chat: { type: "private" }, from: { id: 1 }, text: "x", ...bot }, "me");
  assert.equal(r.header.forwarded_from, "бот Тестовка @sample_bot");
});

// Ответ на картинку (16.12.2026): Codex получает её картинкой, Claude — подсказку, как открыть.
test("ответ на фото: роутер и плагин подсказывают chat_history с номером, Codex — без подсказки", async () => {
  const { replySummary: summary, addressMessage: address } = await import("../console-core/telegram-gate.mjs");
  const reply = { message_id: 42, photo: [{ file_id: "p" }], from: { is_bot: true, username: "me_bot" } };
  assert.equal(summary(reply), "[фото]");
  const header = address({ message_id: 43, chat: { id: 1, type: "private" }, from: { id: 1 }, text: "переделай эту", reply_to_message: reply }, "me_bot").header;
  assert.match(JSON.stringify(header), /фото — посмотреть: chat_history с message_id 42/);
  const { readFileSync: read } = await import("node:fs");
  assert.match(read(new URL("../console-core/plugin-reply-patch.mjs", import.meta.url), "utf8"), /r\.photo \? 'фото — посмотреть: chat_history с message_id ' \+ r\.message_id/);
});
