// Секретарь и сообщения без текста (решение владельца, 30.11.2026): не отвечать на то,
// чего он не видел, а сообщать владельцу. Настоящий класс Secretary, без сети и модели.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Secretary } from "../secretary-bridge/bridge.mjs";
import { buildPrompt } from "../secretary-bridge/compose.mjs";
import { readIncoming } from "../secretary-bridge/incoming.mjs";
import { DEFAULT_CONFIG } from "../secretary-bridge/schedule.mjs";

async function withSecretary(run) {
  const dir = mkdtempSync(join(tmpdir(), "secretary-in-"));
  const secretary = new Secretary(dir, {
    token: "111:TEST", knowledgeDir: dir, operatorChatId: "555", businessOwnerUsername: "owner",
    draftMode: false, maxParallel: 6, model: "x", schedule: { ...DEFAULT_CONFIG },
  }, () => {});
  const t = { secretary, toOperator: [], replanned: [], trusted: true };
  let id = 1000;
  secretary.sendToOperator = async (text) => { t.toOperator.push(text); return id++; };
  secretary.send = async () => assert.fail("собеседнику ничего не отправляется");
  secretary.replan = (chatId) => { secretary.cancelPending(chatId); t.replanned.push(chatId); };
  secretary.ensureTrusted = async () => t.trusted;
  t.receive = (message, { own = false } = {}) => secretary.handleBusinessMessage({
    business_message: { business_connection_id: "c", message_id: 5, chat: { id: 42 }, from: { id: own ? 555 : 123, first_name: "Иван" }, date: Math.floor(Date.now() / 1000), ...message },
  });
  t.chat = () => secretary.store.read("42");
  try { await run(t); } finally {
    secretary.cancelPending("42");
    removeTestDir(dir);
  }
}

const NO_TEXT = [
  [{ voice: { file_id: "v" } }, /голосовое сообщение; содержание недоступно/],
  [{ photo: [{ file_id: "p" }] }, /фото; содержание недоступно/],
  [{ sticker: { file_id: "s", emoji: "👍" } }, /стикер; содержание недоступно/],
  [{ poll: { question: "Как?", options: [{ text: "а" }] } }, /\[опрос\] Как\?\n1\. а/],
  [{ contact: { first_name: "Анна" } }, /\[контакт\] Анна/],
  [{ hologram: { title: "новое" } }, /неподдерживаемого типа: hologram/],
];

test("сообщение без текста: запись в историю, владельцу уведомление, ответа нет", async () => {
  for (const [message, expected] of NO_TEXT) {
    await withSecretary(async (t) => {
      await t.receive(message);
      assert.match(t.chat().messages.at(-1).text, expected);
      assert.equal(t.chat().handedToOperator, true);
      assert.deepEqual(t.replanned, []);
      assert.equal(t.toOperator.length, 1);
      assert.match(t.toOperator[0], /^№1 · Иван\n/);
      assert.match(t.toOperator[0], expected);
      assert.equal(t.secretary.pendingStore.getOffer("42").kind, "escalation", "владелец может ответить по номеру");
    });
  }
});

test("сообщение без текста отменяет запланированный ответ, подготовку, старый черновик и указание", async () => {
  await withSecretary(async (t) => {
    await t.receive({ text: "вопрос" });
    assert.deepEqual(t.replanned, ["42"]);
    let cancelled = false;
    t.secretary.timers.set("42", setTimeout(() => assert.fail("старый ответ не должен готовиться"), 50));
    t.secretary.running.set("42", { cancel: () => { cancelled = true; } });
    t.secretary.pendingStore.setOffer("42", { kind: "draft", text: "старый черновик", who: "Иван" });
    t.secretary.store.setOperatorNote("42", "ответь коротко");
    await t.receive({ voice: { file_id: "v" } });
    assert.equal(t.secretary.timers.has("42"), false);
    assert.equal(cancelled, true);
    assert.deepEqual([t.secretary.pendingStore.getOffer("42").kind, t.secretary.pendingStore.getOffer("42").text], ["escalation", ""]);
    assert.equal(t.chat().operatorNote, "");
    assert.equal(t.chat().lastIncomingSeq, 2, "ответ, который уже готовится, считается устаревшим");
    await new Promise((done) => setTimeout(done, 80));
  });
});

test("альбом — одно уведомление; подписанный альбом из-за остальных фото не передаётся", async () => {
  const photo = (extra) => ({ photo: [{ file_id: "p" }], media_group_id: "g1", ...extra });
  await withSecretary(async (t) => {
    for (let i = 0; i < 4; i++) await t.receive(photo());
    assert.equal(t.toOperator.length, 1);
    assert.equal(t.chat().messages.length, 4, "в истории каждое");
    await t.receive(photo({ media_group_id: "g2" }));
    assert.equal(t.toOperator.length, 2, "новый альбом — новое уведомление");
  });
  await withSecretary(async (t) => {
    await t.receive(photo({ caption: "что это?" }));
    await t.receive(photo());
    assert.equal(t.toOperator.length, 0);
    assert.equal(t.chat().handedToOperator, false);
    assert.deepEqual(t.replanned, ["42", "42"], "ответ считается от последнего фото");
  });
});

test("текст и подпись: адреса ссылок видны, прочая разметка не мешает, вложение отмечено", async () => {
  const entities = [{ type: "bold", offset: 0, length: 2 }, { type: "text_link", offset: 3, length: 3, url: "https://a.example" }];
  assert.deepEqual(readIncoming({ text: "он тут", entities }), { text: "он [тут](https://a.example)", answerable: true });
  assert.deepEqual(readIncoming({ photo: [{ file_id: "p" }], caption: "он тут", caption_entities: entities }),
    { text: "он [тут](https://a.example)\n[к сообщению приложено: фото; содержание вложения недоступно]", answerable: true });
  assert.equal(readIncoming({ message_id: 1, pinned_message: {} }), null);
  await withSecretary(async (t) => {
    await t.receive({ voice: { file_id: "v" } });
    await t.receive({ text: "ну что?" });
    assert.equal(t.chat().handedToOperator, false, "новый текст возвращает разговор секретарю");
    const prompt = buildPrompt("база", t.chat(), t.chat().messages);
    assert.match(prompt, /СОБЕСЕДНИК: \[голосовое сообщение; содержание недоступно\]\nСОБЕСЕДНИК: ну что\?/);
    assert.match(prompt, /содержание недоступно[^\n]*action=operator/, "правило для модели");
    assert.match(prompt, /адрес обычным текстом/);
  });
});

test("владелец ответил голосовым — секретарь не отвечает следом", async () => {
  await withSecretary(async (t) => {
    await t.receive({ text: "вопрос" });
    t.secretary.timers.set("42", setTimeout(() => assert.fail("ответ отменён"), 50));
    await t.receive({ voice: { file_id: "v" } }, { own: true });
    assert.equal(t.secretary.timers.has("42"), false);
    assert.equal(t.chat().messages.at(-1).role, "us");
    assert.equal(t.toOperator.length, 0);
    await new Promise((done) => setTimeout(done, 80));
  });
});

test("ответ владельца — не слова собеседника: черновик и поручение сняты, «+» ничего не отправит", async () => {
  // Ровно те поля, что есть в Bot API: ни outgoing, ни business_connection_user_id.
  await withSecretary(async (t) => {
    await t.receive({ text: "вопрос" });
    const seq = t.chat().lastIncomingSeq;
    await t.secretary.offerToOperator("42", "draft", "черновик", "черновик");
    t.secretary.store.setOperatorNote("42", "ответь коротко");
    t.replanned.length = 0;
    await t.receive({ text: "я ответил сам" }, { own: true });
    assert.deepEqual([t.chat().messages.at(-1).role, t.chat().lastIncomingSeq, t.chat().title], ["us", seq, "Иван"]);
    assert.deepEqual([t.secretary.pendingStore.getOffer("42"), t.chat().operatorNote, t.replanned], [null, "", []]);
    await t.secretary.handleOperatorMessage({ message_id: 9_000_000, chat: { id: 555 }, text: "1 +" }); // send() упал бы
  });
  // Владелец ответил, пока черновик показывался.
  await withSecretary(async (t) => {
    await t.receive({ text: "вопрос" });
    t.secretary.sendToOperator = async () => { await t.receive({ text: "сам" }, { own: true }); return 5; };
    await t.secretary.offerToOperator("42", "draft", "черновик", "черновик");
    assert.equal(t.secretary.pendingStore.getOffer("42"), null);
  });
});

test("отправленное этим же ботом второй раз не записывается, другим ботом — слова владельца", async () => {
  await withSecretary(async (t) => {
    await t.receive({ text: "вопрос" });
    const before = t.chat().messages.length;
    await t.receive({ text: "наш ответ", sender_business_bot: { id: 111, is_bot: true } }, { own: true });
    assert.equal(t.chat().messages.length, before);
    await t.receive({ text: "другой бот", sender_business_bot: { id: 222, is_bot: true } }, { own: true });
    assert.equal(t.chat().messages.at(-1).role, "us");
  });
});

test("служебное событие и чужое подключение — ничего", async () => {
  await withSecretary(async (t) => {
    await t.receive({ pinned_message: {} });
    t.trusted = false;
    for (const [message] of NO_TEXT) await t.receive(message);
    assert.deepEqual([t.chat().messages, t.toOperator, t.replanned], [[], [], []]);
  });
});
