// Роутер чатов сквозным прогоном (стенд — tests/helpers/chat-router.mjs): группы — адресат,
// контекст, сообщение без адресата, петля ботов, группа не из списка.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readSeenGroups } from "../console-core/seen-groups.mjs";
import { DO, GROUP, ME, OTHER, STRANGER, grp, sentTo, setup, waitFor } from "./helpers/chat-router.mjs";

test("группа: реплай другому боту виден как контекст, хода не начинает и ответить на него нельзя; реплай мне — можно", async () => {
  const t = await setup();
  try {
    const ctx = t.api.push(grp("это тебе, второй", { reply_to_message: { message_id: 5, from: { is_bot: true, username: OTHER }, text: "отчёт" } }));
    t.api.push(grp(`@${OTHER} глянь`, { entities: [{ type: "mention", offset: 0, length: OTHER.length + 1 }] }));
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(t.turns().filter((e) => e.ev === "turn").length, 0, "контекст сам хода не начинает");
    const mine = t.api.push(grp(["а это первому", DO({ call: "reply", args: { text: "на чужое", reply_to: String(ctx.message.message_id) } }),
      DO({ call: "react", args: { message_id: String(ctx.message.message_id), emoji: "👍" } }), "REPLYTOMINE"].join("\n"),
    { reply_to_message: { message_id: 6, from: { is_bot: true, username: ME }, text: "мой отчёт" } }));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn"), 15_000, "ход группы");
    assert.equal(t.turns().filter((e) => e.ev === "turn").length, 1, "один ход на всё");
    assert.ok(turn.text.indexOf("это тебе, второй") < turn.text.indexOf("а это первому"), "контекст — раньше, в порядке прихода");
    assert.match(turn.text, /addressed_to="other:agent_two_bot" context_only="true" reply_to_message_id="5" reply_to_author="agent_two_bot" reply_quote="отчёт"/);
    assert.match(turn.text, /addressed_to="me" reply_to_message_id="6" reply_to_author="agent_one_bot" reply_quote="мой отчёт"/);
    assert.equal(turn.results[0].isError, true, "reply_to на чужое сообщение отвергнут");
    assert.equal(turn.results[1].isError, true, "реакция на чужое сообщение отвергнута");
    assert.ok(!t.api.sent().some((b) => b.text === "на чужое"));
    t.api.push(grp(DO({ call: "reply", args: { text: "моё", reply_to: String(mine.message.message_id) } }), { reply_to_message: { message_id: 6, from: { is_bot: true, username: ME } } }));
    await waitFor(() => sentTo(t.api, GROUP).some((b) => b.text === "моё"), 15_000, "ответ на адресованное мне");
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!t.turns().some((e) => e.ev === "turn" && e.text.includes("Роутер чатов")), "в группе молчание законно: напоминаний нет");
  } finally { await t.close(); }
});

test("группа: сообщение без адресата — по настройке (none — только контекст, all — ход с everyone, first-responder — у кого отметка)", async () => {
  const none = await setup({ spec: { chatRouting: { unaddressed: "none", botLoop: { debounceMs: 0 } } } });
  try {
    none.api.push(grp("кто-нибудь?"));
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(none.turns().filter((e) => e.ev === "turn").length, 0, "none: хода нет");
    none.api.push(grp(`@${ME} а ты?`, { entities: [{ type: "mention", offset: 0, length: ME.length + 1 }] }));
    const turn = await waitFor(() => none.turns().find((e) => e.ev === "turn"), 15_000, "ход");
    assert.match(turn.text, /addressed_to="everyone" context_only="true"[^>]*>\nкто-нибудь\?/, "none: без адресата — контекстом");
  } finally { await none.close(); }
  const all = await setup();
  try {
    all.api.push(grp("кто-нибудь?"));
    const turn = await waitFor(() => all.turns().find((e) => e.ev === "turn"), 15_000, "ход");
    assert.match(turn.text, /addressed_to="everyone" mentions/, "all: ход, без context_only");
  } finally { await all.close(); }
  const first = await setup({ spec: { chatRouting: { unaddressed: "first-responder", botLoop: { debounceMs: 0 } } } });
  try {
    const taken = grp("занято другим");
    // Отметку уже поставил другой агент машины.
    mkdirSync(join(first.consoleHome, "runtime", "chat-claims"), { recursive: true });
    writeFileSync(join(first.consoleHome, "runtime", "chat-claims", `${String(GROUP).slice(1)}-${taken.message.message_id}.claim`), "agent-b");
    first.api.push(taken);
    first.api.push(grp("ничьё"));
    const turn = await waitFor(() => first.turns().find((e) => e.ev === "turn"), 15_000, "ход");
    assert.match(turn.text, /context_only="true"[^>]*>\nзанято другим/, "взятое другим — контекстом");
    assert.match(turn.text, /addressed_to="everyone" mentions="\[\]">\nничьё/, "своё — с правом ответа");
    // Отметку оставил он сам: после сбоя записи сообщение разбирается повторно.
    const own = grp("своя отметка");
    writeFileSync(join(first.consoleHome, "runtime", "chat-claims", `${String(GROUP).slice(1)}-${own.message.message_id}.claim`), "agent-a");
    first.api.push(own);
    const ownTurn = await waitFor(() => first.turns().find((e) => e.ev === "turn" && e.text.includes("своя отметка")), 5_000, "ход по своей отметке");
    assert.match(ownTurn.text, /addressed_to="everyone" mentions="\[\]">\nсвоя отметка/);
  } finally { await first.close(); }
});

test("петля ботов: на maxConsecutive сообщений ботов подряд чат встаёт на паузу; человек сбрасывает счёт", async () => {
  const t = await setup({ spec: { chatRouting: { botLoop: { maxConsecutive: 3, debounceMs: 0 } } } });
  try {
    const bot = (text) => grp(text, { from: { id: 9, is_bot: true, username: OTHER } });
    t.api.push(bot("б1")); t.api.push(bot("б2")); t.api.push(grp("человек")); t.api.push(bot("б3")); t.api.push(bot("б4")); t.api.push(bot("б5"));
    await waitFor(() => t.turns().some((e) => e.ev === "turn" && e.text.includes("б5")), 15_000, "до предела");
    t.api.push(bot("б6"));
    await waitFor(() => { try { return JSON.parse(readFileSync(t.router.statusFile, "utf8")).chats.find((c) => c.state === "loop-paused"); } catch { return null; } }, 15_000, "пауза петли");
    assert.ok(!t.turns().some((e) => e.ev === "turn" && e.text.includes("б6")), "сообщение сверх предела не доставлено");
  } finally { await t.close(); }
});

test("группа: продолжение разговора с другим ботом и его имя — контекст; «агенты» — всем", async () => {
  const t = await setup();
  try {
    t.api.push(grp("отчёт готов", { from: { id: 9, is_bot: true, username: OTHER, first_name: "Тестовый бот Мария" } }));
    await waitFor(() => t.turns().some((e) => e.ev === "turn" && e.text.includes("отчёт готов")), 15_000, "сообщение бота");
    t.api.push(grp("а подробнее?"));
    t.api.push(grp("Мария, ещё вопрос"));
    t.api.push(grp("агенты, итог?"));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.text.includes("итог?")), 15_000, "ход «агенты»");
    assert.match(turn.text, /addressed_to="other:agent_two_bot" context_only="true"[^>]*>\nа подробнее\?/, "продолжение разговора с другим ботом");
    assert.match(turn.text, /addressed_to="other:agent_two_bot" context_only="true"[^>]*>\nМария, ещё вопрос/, "имя другого бота");
    assert.match(turn.text, /addressed_to="everyone"[^>]*>\nагенты, итог\?/);
  } finally { await t.close(); }
});

// Группы, где бот есть, но не разрешены (docs/ЧАТЫ.md): роутер отмечает их тем же модулем и в
// том же виде, что плагин общего режима и мост Codex; сообщение группы сессии не достаётся.
test("группа без записи в списке: отметка для панели, сессии не поднимается; разрешённая группа не отмечается", async () => {
  const t = await setup();
  try {
    const other = -1009002;
    t.api.push({ message: { message_id: 51, date: 1, chat: { id: other, type: "supergroup", title: "Чужая группа" }, from: { id: STRANGER, is_bot: false }, new_chat_members: [{ id: 1, is_bot: true, username: ME }] } });
    t.api.push({ message: { message_id: 52, date: 1, chat: { id: other, type: "supergroup", title: "Чужая группа" }, from: { id: STRANGER, is_bot: false }, text: `@${ME} НЕ-ДОЙДЁТ`, entities: [{ type: "mention", offset: 0, length: ME.length + 1 }] } });
    t.api.push(grp("своя группа"));
    await waitFor(() => t.turns().some((e) => e.ev === "turn" && e.text.includes("своя группа")), 15_000, "ход разрешённой группы");
    const seen = readSeenGroups(t.stateDir);
    assert.deepEqual(seen.map((g) => [g.id, g.title]), [[String(other), "Чужая группа"]]);
    assert.ok(!t.turns().some((e) => e.ev === "turn" && e.text.includes("НЕ-ДОЙДЁТ")));
  } finally { await t.close(); }
});
