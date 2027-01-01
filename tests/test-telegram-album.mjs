// Альбомы Codex-моста: несколько картинок одним сообщением (sendMediaGroup).
// Без них агент склеивал серию обложек в коллаж и слал архив (14.11.2026).
import { mkdtemp } from "node:fs/promises";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ALBUM_MAX_ITEMS,
  deliverPendingFiles,
  executeTelegramAlbumReply,
  isAlbumPhoto,
  TELEGRAM_ALBUM_REPLY_TOOL,
} from "../codex-bridge/telegram-file-reply.mjs";
import { TelegramFileReceiptStore } from "../codex-bridge/telegram-receipt-store.mjs";
// Что мост подключает (корень и модули) — проверки по тексту; поведение — исполнением ниже.
import { bridgeSource } from "./helpers/bridge-source.mjs";

let failed = 0;
let passed = 0;
function check(name, condition, details = "") {
  if (condition) { passed++; console.log(`  OK   ${name}`); } else { failed++; console.log(`  ПРОВАЛ ${name}${details ? `: ${details}` : ""}`); }
}
async function rejects(name, action, pattern) {
  try { await action(); check(name, false, "ожидался отказ"); } catch (error) { check(name, pattern.test(String(error?.message || error)), String(error?.message || error)); }
}

const file = (name, n) => ({ canonicalPath: resolve(`C:/outbox/${name}`), fileName: name, sha256: String(n).repeat(64).slice(0, 64), bytes: Buffer.from(name) });
const files = {
  a: file("a.png", 1), b: file("b.jpg", 2), c: file("c.webp", 3), d: file("d.pdf", 4), e: file("e.png", 5),
};
const validate = async (path) => Object.values(files).find((f) => f.canonicalPath === resolve(path)) ?? (() => { throw new Error("нет файла"); })();
const httpError = (status, text) => Object.assign(new Error(text), { telegramHttpStatus: status });

function freshContext() {
  return {
    id: "turn-1", threadId: "thread-1", chatId: "chat-1", replyTo: 41, suppressDelivery: false,
    deliveredFiles: new Set(), deliveryResults: new Map(), deliveryResultsByFile: new Map(),
    uncertainDeliveryFiles: new Map(), deliveryChain: Promise.resolve(), midTurnFileReplyUsed: false,
  };
}
const params = (args) => ({ threadId: "thread-1", turnId: "turn-1", callId: "c", namespace: null, tool: "TelegramAlbumReply", arguments: args });
const okAlbum = (calls) => async (chatId, prepared, replyTo, caption) => {
  calls.push({ chatId, names: prepared.map((f) => f.fileName), replyTo, caption });
  return { ok: true, result: prepared.map((_, i) => ({ message_id: 500 + calls.length * 10 + i })) };
};

console.log("Контракт инструмента:");
check("от 2 до 10 картинок", TELEGRAM_ALBUM_REPLY_TOOL.inputSchema.properties.filePaths.minItems === 2 && TELEGRAM_ALBUM_REPLY_TOOL.inputSchema.properties.filePaths.maxItems === ALBUM_MAX_ITEMS && ALBUM_MAX_ITEMS === 10);
check("набор полей ровно такой", JSON.stringify(Object.keys(TELEGRAM_ALBUM_REPLY_TOOL.inputSchema.properties).sort()) === JSON.stringify(["caption", "filePaths", "idempotencyKey"]));
check("картинки jpg/png/webp — да, pdf и gif (анимация) — нет", isAlbumPhoto("x.PNG") && isAlbumPhoto("x.jpeg") && isAlbumPhoto("x.webp") && !isAlbumPhoto("x.pdf") && !isAlbumPhoto("x.gif"));
check("мост регистрирует оба инструмента", /const panelTools = \[TELEGRAM_FILE_REPLY_TOOL, TELEGRAM_ALBUM_REPLY_TOOL,/.test(bridgeSource));
check("финальная доставка получает sendAlbum", /sendFile,\s*sendAlbum,\s*chatId,/.test(bridgeSource));
check("агенту сказано про альбомы", /TelegramAlbumReply, от 2 до 10 картинок/.test(bridgeSource));

console.log("TelegramAlbumReply:");
const root = await mkdtemp(join(tmpdir(), "codex-album-"));
try {
  {
    const store = await TelegramFileReceiptStore.open(join(root, "s1"));
    const context = freshContext();
    const calls = [];
    const args = { filePaths: [files.a.canonicalPath, files.b.canonicalPath, files.c.canonicalPath], caption: "Серия 4", idempotencyKey: "album-1" };
    const ack = await executeTelegramAlbumReply({ params: params(args), context, validateFile: validate, sendAlbum: okAlbum(calls), receiptStore: store });
    check("одно сообщение-альбом из трёх картинок", calls.length === 1 && calls[0].names.join() === "a.png,b.jpg,c.webp");
    check("подпись и ответ на сообщение переданы", calls[0].caption === "Серия 4" && calls[0].replyTo === 41);
    check("подтверждены все три id", ack.telegramMessageIds?.length === 3 && ack.delivered === true);
    check("каждая картинка помечена доставленной", context.deliveredFiles.size === 3);
    const again = await executeTelegramAlbumReply({ params: params(args), context, validateFile: validate, sendAlbum: okAlbum(calls), receiptStore: store });
    check("повтор с тем же ключом не шлёт второй раз", calls.length === 1 && again.replayed === true);

    // После перезапуска моста (новый контекст, тот же store) — тоже без дубля.
    const restarted = await TelegramFileReceiptStore.open(join(root, "s1"));
    const after = await executeTelegramAlbumReply({ params: params(args), context: freshContext(), validateFile: validate, sendAlbum: okAlbum(calls), receiptStore: restarted });
    check("после перезапуска повтор подавлен по receipt", calls.length === 1 && after.durable === true && after.replayed === true);

    const final = await deliverPendingFiles({
      requestedPaths: [files.a.canonicalPath], alreadyDelivered: context.deliveredFiles, validateFile: validate,
      sendFile: async () => { throw new Error("не должно уйти"); }, sendAlbum: okAlbum(calls), chatId: "chat-1", replyTo: 41, threadId: "thread-1",
    });
    check("финальный ответ не повторяет картинку из альбома", final.skipped === 1 && final.sent === 0);
  }
  await rejects("одна картинка — не альбом", () => executeTelegramAlbumReply({ params: params({ filePaths: [files.a.canonicalPath], caption: "x", idempotencyKey: "k" }), context: freshContext(), validateFile: validate, sendAlbum: okAlbum([]) }), /от 2 до 10/);
  await rejects("pdf в альбом не берётся", () => executeTelegramAlbumReply({ params: params({ filePaths: [files.a.canonicalPath, files.d.canonicalPath], caption: "x", idempotencyKey: "k2" }), context: freshContext(), validateFile: validate, sendAlbum: okAlbum([]) }), /только картинки/);
  await rejects("одна картинка дважды", () => executeTelegramAlbumReply({ params: params({ filePaths: [files.a.canonicalPath, files.a.canonicalPath], caption: "x", idempotencyKey: "k3" }), context: freshContext(), validateFile: validate, sendAlbum: okAlbum([]) }), /дважды/);
  {
    const store = await TelegramFileReceiptStore.open(join(root, "s2"));
    const context = freshContext();
    const args = { filePaths: [files.a.canonicalPath, files.b.canonicalPath], caption: "x", idempotencyKey: "net" };
    await rejects("обрыв сети — результат неизвестен, повтор подавлен", () => executeTelegramAlbumReply({ params: params(args), context, validateFile: validate, sendAlbum: async () => { throw new Error("fetch failed"); }, receiptStore: store }), /повтор подавлен/);
    check("обе картинки помечены неопределёнными", context.uncertainDeliveryFiles.size === 2);
    let sentAgain = false;
    await rejects("второй вызов не отправляет", () => executeTelegramAlbumReply({ params: params(args), context: freshContext(), validateFile: validate, sendAlbum: async () => { sentAgain = true; return { result: [] }; }, receiptStore: store }), /неопредел/);
    check("сеть не тронута при повторе", !sentAgain);
  }
  {
    const context = freshContext();
    await rejects("явный отказ Telegram — обычная ошибка", () => executeTelegramAlbumReply({ params: params({ filePaths: [files.a.canonicalPath, files.b.canonicalPath], caption: "x", idempotencyKey: "bad" }), context, validateFile: validate, sendAlbum: async () => { throw httpError(400, "Telegram sendMediaGroup failed: Bad Request"); } }), /Bad Request/);
    check("после явного отказа картинки не считаются неопределёнными", context.uncertainDeliveryFiles.size === 0);
  }

  console.log("Финальный ответ: картинки подряд — альбомом:");
  {
    const order = [];
    const result = await deliverPendingFiles({
      requestedPaths: [files.a.canonicalPath, files.b.canonicalPath, files.d.canonicalPath, files.c.canonicalPath],
      validateFile: validate,
      sendFile: async (_c, f, replyTo) => { order.push(`one:${f.fileName}:${replyTo}`); return { result: { message_id: 1 } }; },
      sendAlbum: async (_c, list, replyTo) => { order.push(`album:${list.map((f) => f.fileName).join("+")}:${replyTo}`); return { result: list.map((_, i) => ({ message_id: 10 + i })) }; },
      chatId: "chat-1", replyTo: 41, threadId: "thread-1",
    });
    check("порядок сохранён: альбом, документ, одиночное фото", order.join(" | ") === "album:a.png+b.jpg:41 | one:d.pdf:null | one:c.webp:null", order.join(" | "));
    check("засчитаны все четыре файла", result.sent === 4 && !result.errors.length);
  }
  {
    const many = Array.from({ length: 12 }, (_, i) => file(`p${i}.png`, (i % 9) + 1));
    many.forEach((f, i) => { f.sha256 = i.toString(16).padStart(64, "a"); });
    const albums = [];
    const singles = [];
    const result = await deliverPendingFiles({
      requestedPaths: many.map((f) => f.canonicalPath),
      validateFile: async (p) => many.find((f) => f.canonicalPath === resolve(p)),
      sendFile: async (_c, f) => { singles.push(f.fileName); return { result: { message_id: 1 } }; },
      sendAlbum: async (_c, list) => { albums.push(list.length); return { result: list.map((_, i) => ({ message_id: 100 + i })) }; },
      chatId: "chat-1", replyTo: 41, threadId: "thread-1",
    });
    check("12 картинок — альбом из 10 и альбом из 2", albums.join() === "10,2" && singles.length === 0 && result.sent === 12, `${albums} / ${singles}`);
  }
  {
    const singles = [];
    const result = await deliverPendingFiles({
      requestedPaths: [files.a.canonicalPath, files.e.canonicalPath],
      validateFile: validate,
      sendFile: async (_c, f) => { singles.push(f.fileName); return { result: { message_id: 7 } }; },
      sendAlbum: async () => { throw httpError(400, "Telegram sendMediaGroup failed: Bad Request: PHOTO_INVALID_DIMENSIONS"); },
      chatId: "chat-1", replyTo: 41, threadId: "thread-1",
    });
    check("явный отказ альбома — картинки уходят по одной", singles.join() === "a.png,e.png" && result.sent === 2 && !result.errors.length);
  }
  {
    let singles = 0;
    const result = await deliverPendingFiles({
      requestedPaths: [files.a.canonicalPath, files.e.canonicalPath],
      validateFile: validate,
      sendFile: async () => { singles++; return { result: { message_id: 7 } }; },
      sendAlbum: async () => { throw httpError(429, "Telegram sendMediaGroup failed: Too Many Requests: retry after 5"); },
      chatId: "chat-1", replyTo: 41, threadId: "thread-1",
    });
    check("429 на альбоме — по одной не уходит, и это не «неизвестно»", singles === 0 && result.uncertain === 0 && result.errors.length === 2 && /retry after 5/.test(result.errors[0]), JSON.stringify(result));
  }
  {
    const store = await TelegramFileReceiptStore.open(join(root, "s3"));
    let singles = 0;
    const result = await deliverPendingFiles({
      requestedPaths: [files.a.canonicalPath, files.e.canonicalPath],
      validateFile: validate,
      sendFile: async () => { singles++; return { result: { message_id: 7 } }; },
      sendAlbum: async () => { throw new Error("fetch failed"); },
      receiptStore: store, idempotencyKeyForFile: (f) => `final:t:${f.sha256}`, effectScope: "t",
      chatId: "chat-1", replyTo: 41, threadId: "thread-1",
    });
    check("обрыв сети на альбоме — без повторной отправки по одной", singles === 0 && result.uncertain === 2);
  }
  {
    const singles = [];
    const result = await deliverPendingFiles({
      requestedPaths: [files.a.canonicalPath, files.b.canonicalPath],
      validateFile: validate,
      sendFile: async (_c, f) => { singles.push(f.fileName); return { result: { message_id: 1 } }; },
      chatId: "chat-1", replyTo: 41, threadId: "thread-1",
    });
    check("без sendAlbum — прежняя доставка по одной", singles.join() === "a.png,b.jpg" && result.sent === 2);
  }
} finally {
  removeTestDir(root);
}

console.log("");
if (failed) { console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`); process.exit(1); }
console.log(`Все проверки пройдены: ${passed}`);
