import { mkdtemp } from "node:fs/promises";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deliverPendingFiles, executeTelegramFileReply } from "../codex-bridge/telegram-file-reply.mjs";
import { TelegramFileReceiptStore } from "../codex-bridge/telegram-receipt-store.mjs";

let passed = 0;
let failed = 0;
function check(name, condition, details = "") {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  ПРОВАЛ ${name}${details ? `: ${details}` : ""}`);
  }
}

async function rejects(name, action, pattern) {
  try {
    await action();
    check(name, false, "ожидался отказ");
  } catch (error) {
    const message = String(error?.message || error);
    check(name, pattern.test(message), message);
  }
}

function context() {
  return {
    id: "turn-1",
    threadId: "thread-1",
    chatId: "chat-1",
    replyTo: 41,
    suppressDelivery: false,
    deliveredFiles: new Set(),
    deliveryResults: new Map(),
    deliveryResultsByFile: new Map(),
    uncertainDeliveryFiles: new Map(),
    deliveryChain: Promise.resolve(),
  };
}

function params(idempotencyKey, caption = "Обложка для статьи «Тест»") {
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    arguments: {
      filePath: prepared.canonicalPath,
      caption,
      idempotencyKey,
    },
  };
}

const prepared = Object.freeze({
  canonicalPath: resolve("C:/bridge-outbox/article.png"),
  fileName: "article.png",
  sha256: "a".repeat(64),
  bytes: Buffer.from("immutable image bytes"),
});
const root = await mkdtemp(join(tmpdir(), "codex-file-reply-persistent-"));

try {
  console.log("Durable success и replay после нового context:");
  let store = await TelegramFileReceiptStore.open(root);
  let sends = 0;
  const first = await executeTelegramFileReply({
    params: params("cover:test:1"),
    context: context(),
    validateFile: async () => prepared,
    sendFile: async () => {
      sends++;
      return { result: { message_id: 901 } };
    },
    receiptStore: store,
  });
  check("первая доставка подтверждена и durable", first.delivered && first.durable && sends === 1);

  store = await TelegramFileReceiptStore.open(root);
  const replay = await executeTelegramFileReply({
    params: params("cover:test:1"),
    context: context(),
    validateFile: async () => prepared,
    sendFile: async () => {
      sends++;
      throw new Error("повторная сеть не должна вызываться");
    },
    receiptStore: store,
  });
  check("после restart receipt возвращает исходный message_id без сети",
    replay.replayed && replay.telegramMessageId === 901 && sends === 1);

  console.log("Cross-key effect alias переживает restart:");
  const aliasContext = context();
  let aliasSends = 0;
  const aliasCall = (idempotencyKey, callContext = aliasContext) => executeTelegramFileReply({
    params: params(idempotencyKey, "Cross-key durable effect"),
    context: callContext,
    validateFile: async () => prepared,
    sendFile: async () => {
      aliasSends++;
      return { result: { message_id: 905 } };
    },
    receiptStore: store,
  });
  const aliasSource = await aliasCall("cover:alias:a");
  const aliasReplay = await aliasCall("cover:alias:b");
  const durableAlias = await store.get({ chatId: "chat-1", idempotencyKey: "cover:alias:b" });
  check("новый key того же effect получает durable sent alias",
    aliasSource.telegramMessageId === 905
      && aliasReplay.replayed
      && aliasReplay.telegramMessageId === 905
      && durableAlias?.state === "sent"
      && durableAlias.telegramMessageId === 905
      && aliasSends === 1);
  store = await TelegramFileReceiptStore.open(root);
  const aliasAfterRestart = await aliasCall("cover:alias:b", context());
  check("restart + повтор key-alias не вызывает сеть",
    aliasAfterRestart.replayed && aliasAfterRestart.telegramMessageId === 905 && aliasSends === 1);

  console.log("Ambiguous delivery переживает новый context:");
  let ambiguousSends = 0;
  await rejects(
    "сетевой обрыв помечен неопределённым",
    () => executeTelegramFileReply({
      params: params("cover:test:ambiguous", "Ambiguous delivery effect"),
      context: context(),
      validateFile: async () => prepared,
      sendFile: async () => {
        ambiguousSends++;
        throw new Error("fetch failed");
      },
      receiptStore: store,
    }),
    /повтор подавлен/,
  );
  store = await TelegramFileReceiptStore.open(root);
  await rejects(
    "новый context не повторяет indeterminate upload",
    () => executeTelegramFileReply({
      params: params("cover:test:ambiguous", "Ambiguous delivery effect"),
      context: context(),
      validateFile: async () => prepared,
      sendFile: async () => {
        ambiguousSends++;
        return { result: { message_id: 999 } };
      },
      receiptStore: store,
    }),
    /неопределённый результат|повтор подавлен/,
  );
  check("ambiguous файл имел ровно одну сетевую попытку", ambiguousSends === 1);

  console.log("Явный Telegram 4xx допускает безопасный retry:");
  const retryContext = context();
  let attempts = 0;
  const action = () => executeTelegramFileReply({
    params: params("cover:test:rejected", "Explicit 4xx effect"),
    context: retryContext,
    validateFile: async () => prepared,
    sendFile: async () => {
      attempts++;
      if (attempts === 1) {
        const error = new Error("Telegram sendPhoto failed: Bad Request");
        error.telegramHttpStatus = 400;
        throw error;
      }
      return { result: { message_id: 902 } };
    },
    receiptStore: store,
  });
  await rejects("явный отказ возвращён вызывающему коду", action, /Bad Request/);
  const retried = await action();
  check("после доказанного 4xx второй attempt разрешён", retried.telegramMessageId === 902 && attempts === 2);

  console.log("Durable receipt применяется к final fallback:");
  let finalSends = 0;
  const finalOptions = (idempotencyKey = "final:turn-1:article") => ({
    requestedPaths: [prepared.canonicalPath],
    validateFile: async () => prepared,
    sendFile: async () => {
      finalSends++;
      return { result: { message_id: 903 } };
    },
    chatId: "chat-1",
    replyTo: 41,
    threadId: "thread-1",
    receiptStore: store,
    idempotencyKeyForFile: () => idempotencyKey,
  });
  const finalFirst = await deliverPendingFiles(finalOptions());
  check("первый final fallback отправлен", finalFirst.sent === 1 && finalSends === 1);
  store = await TelegramFileReceiptStore.open(root);
  const finalReplay = await deliverPendingFiles(finalOptions());
  check("после restart тот же final fallback не отправлен повторно",
    finalReplay.skipped === 1 && finalSends === 1);
  const finalCrossKeyReplay = await deliverPendingFiles(finalOptions("final:turn-other:article"));
  check("после restart другой final key того же effect тоже не вызывает сеть",
    finalCrossKeyReplay.skipped === 1 && finalSends === 1);

  console.log("Telegram ACK нельзя превратить в безопасный retry при сбое receipt:");
  const backingStore = store;
  let failedBeforeSendCalls = 0;
  let indeterminateCalls = 0;
  const failingReceiptStore = {
    reserve: (...args) => backingStore.reserve(...args),
    markSending: (...args) => backingStore.markSending(...args),
    markSent: async () => {
      const error = new Error("receipt disk denied");
      error.code = "EACCES";
      throw error;
    },
    markFailedBeforeSend: async (...args) => {
      failedBeforeSendCalls++;
      return backingStore.markFailedBeforeSend(...args);
    },
    markIndeterminate: async (...args) => {
      indeterminateCalls++;
      return backingStore.markIndeterminate(...args);
    },
  };
  const preparedAckFailure = Object.freeze({
    ...prepared,
    sha256: "b".repeat(64),
    bytes: Buffer.from("different immutable image bytes"),
  });
  const ackThenDiskFailure = await deliverPendingFiles({
    requestedPaths: [prepared.canonicalPath],
    validateFile: async () => preparedAckFailure,
    sendFile: async () => ({ result: { message_id: 904 } }),
    chatId: "chat-1",
    replyTo: 41,
    threadId: "thread-1",
    receiptStore: failingReceiptStore,
    idempotencyKeyForFile: () => "final:turn-ack-failure:article",
  });
  check("сбой markSent после Telegram ACK всегда становится uncertain",
    ackThenDiskFailure.uncertain === 1 && indeterminateCalls === 1);
  check("после Telegram ACK состояние failed_before_send запрещено", failedBeforeSendCalls === 0);

  console.log("Отметка квитанции не записалась — строка в журнале, а не тишина:");
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(" ")); };
  let silentResult;
  try {
    silentResult = await deliverPendingFiles({
      requestedPaths: [prepared.canonicalPath],
      validateFile: async () => Object.freeze({ ...prepared, sha256: "c".repeat(64), bytes: Buffer.from("third immutable bytes") }),
      sendFile: async () => ({ result: { message_id: 905 } }),
      chatId: "chat-1",
      replyTo: 41,
      threadId: "thread-1",
      receiptStore: { ...failingReceiptStore, markIndeterminate: async () => { throw new Error("receipt disk full"); } },
      idempotencyKeyForFile: () => "final:turn-mark-failure:article",
    });
  } finally {
    console.warn = realWarn;
  }
  check("сбой отметки не меняет исход: отправка неизвестна", silentResult.uncertain === 1);
  check("сбой отметки виден в журнале", warnings.some((line) => /отметка отправки не записана: receipt disk full/.test(line)));
} finally {
  removeTestDir(root);
}

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
