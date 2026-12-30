// Адресат в группе с памятью о группе (console-core/group-addressing.mjs) — общий модуль роутера
// чатов Claude и моста Codex. Правила самого адресата проверяет test-telegram-gate.mjs; здесь —
// то, что модуль помнит между сообщениями: свои и чужие имена, кто говорил последним, отметки
// «первого откликнувшегося» и сторож петли ботов.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { claimsDirOf, createGroupAddressing } from "../console-core/group-addressing.mjs";

const GROUP = { id: -100500, type: "supergroup" };
const KEY = "grp-100500";
const human = { id: 7, is_bot: false, first_name: "Человек" };
const otherBot = { id: 9, is_bot: true, username: "OtherHelperBot", first_name: "Вася" };
let nextId = 1;
const msg = (text, extra = {}) => ({ message_id: nextId++, date: 1_000_000, chat: GROUP, from: human, text, ...extra });

function setup(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), "group-addressing-"));
  t.after(() => removeTestDir(home));
  const addressing = createGroupAddressing({
    botUsername: "MyHelperBot", names: ["Хелпер", "Помощник"], consoleHome: home, agentId: "helper", now: () => 1_000_000_000, ...options,
  });
  return { home, addressing };
}

test("своё имя в тексте и упоминание — мне; без адресата при all — всем", (t) => {
  const { addressing } = setup(t);
  assert.equal(addressing.address(KEY, msg("Помощник, глянь")).addr.header.addressed_to, "me");
  assert.equal(addressing.address(KEY, msg("@MyHelperBot привет", { entities: [{ type: "mention", offset: 0, length: 12 }] })).answerable, true);
  const plain = addressing.address(KEY, msg("всем доброе утро"));
  assert.deepEqual([plain.answerable, plain.addr.header.addressed_to, plain.fromBot], [true, "everyone", false]);
});

test("имя другого бота узнаётся из его сообщения и из реплая на него — отдельно по группе", (t) => {
  const { addressing } = setup(t);
  const before = addressing.address(KEY, msg("Вася, как дела?"));
  assert.equal(before.addr.header.addressed_to, "everyone", "имени Васи ещё никто не знает");
  const spoken = addressing.address(KEY, msg("я здесь", { from: otherBot, date: 1 }));
  assert.equal(spoken.fromBot, true);
  const after = addressing.address(KEY, msg("Вася, как дела?"));
  assert.deepEqual([after.answerable, after.addr.header.addressed_to], [false, "other:otherhelperbot"]);
  // В другой группе имя Васи не известно.
  const other = addressing.address("grp-1", msg("Вася, как дела?", { chat: { id: -1, type: "group" } }));
  assert.equal(other.addr.header.addressed_to, "everyone");
  // Реплай на сообщение бота тоже учит его имя.
  const fresh = setup(t).addressing;
  fresh.address(KEY, msg("ответ", { reply_to_message: { message_id: 1, from: otherBot } }));
  assert.equal(fresh.address(KEY, msg("Вася, ау")).addr.header.addressed_to, "other:otherhelperbot");
});

test("продолжение разговора: свой ответ — короткая реплика человека моя в окне, после окна — всем", (t) => {
  const { addressing } = setup(t, { continuationMinutes: 5 });
  addressing.noteOwnReply(KEY, 1_000_000 * 1000);
  const soon = addressing.address(KEY, msg("а ещё?", { date: 1_000_000 + 60 }));
  assert.deepEqual([soon.answerable, soon.addr.reason], [true, "продолжение разговора со мной"]);
  assert.equal(addressing.recentBotOf(KEY, (1_000_000 + 6 * 60) * 1000), null, "окно закончилось");
  const late = addressing.address(KEY, msg("а ещё?", { date: 1_000_000 + 6 * 60 }));
  assert.equal(late.addr.header.addressed_to, "everyone");
  // Последним говорил другой бот — реплика его.
  addressing.address(KEY, msg("готово", { from: otherBot, date: 1_000_000 + 400 }));
  const theirs = addressing.address(KEY, msg("спасибо", { date: 1_000_000 + 410 }));
  assert.deepEqual([theirs.answerable, theirs.addr.header.addressed_to], [false, "other:otherhelperbot"]);
  // Без окна (0 минут) продолжения нет.
  const none = setup(t, { continuationMinutes: 0 }).addressing;
  none.noteOwnReply(KEY, 1_000_000 * 1000);
  assert.equal(none.address(KEY, msg("а ещё?", { date: 1_000_000 + 1 })).addr.header.addressed_to, "everyone");
});

test("первый откликнувшийся: отметка общая для агентов консоли, повторный разбор своего — снова мой", (t) => {
  const { home, addressing } = setup(t);
  const rival = createGroupAddressing({ botUsername: "OtherHelperBot", names: ["Вася"], consoleHome: home, agentId: "other" });
  const message = msg("кто-нибудь тут?");
  const mine = addressing.address(KEY, message, { unaddressed: "first-responder" });
  assert.deepEqual([mine.answerable, mine.addr.needsClaim], [true, true]);
  assert.equal(rival.address(KEY, message, { unaddressed: "first-responder" }).answerable, false, "второй агент не отвечает");
  assert.equal(addressing.address(KEY, message, { unaddressed: "first-responder" }).answerable, true, "своя отметка — не чужой ответ");
  assert.deepEqual(readdirSync(claimsDirOf(home)), ["100500-" + message.message_id + ".claim"]);
  assert.ok(existsSync(join(home, "runtime", "chat-claims")));
  // none — без адресата не отвечает вовсе, отметки не заводит.
  const quiet = addressing.address(KEY, msg("эй"), { unaddressed: "none" });
  assert.equal(quiet.answerable, false);
  assert.equal(readdirSync(claimsDirOf(home)).length, 1);
});

test("сторож петли: адресованное боту сообщение бота может быть не пущено; человек сбрасывает петлю", (t) => {
  const calls = [];
  let allow = true;
  const loop = { admit(key, { fromBot }) { calls.push([key, fromBot]); return allow; } };
  const { addressing } = setup(t, { loop });
  allow = false;
  const blocked = addressing.address(KEY, msg("@MyHelperBot ещё", { from: otherBot, entities: [{ type: "mention", offset: 0, length: 12 }] }));
  assert.deepEqual([blocked.answerable, blocked.addr.answerable, blocked.fromBot], [false, true, true]);
  // Человек пишет другому боту: не отвечаю, но сторож узнаёт, что человек в чате.
  addressing.address(KEY, msg("@OtherHelperBot привет", { entities: [{ type: "mention", offset: 0, length: 15 }] }));
  assert.deepEqual(calls, [[KEY, true], [KEY, false]]);
  // Личка — всегда мне.
  allow = true;
  assert.equal(addressing.address("dm-7", msg("привет", { chat: { id: 7, type: "private" } })).answerable, true);
});
