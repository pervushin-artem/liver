// Настоящий разбор запроса app-server (AppServerClient из app-server-client.mjs) и настоящий вызов
// инструментов панели (runPanelTool из panel-tool-calls.mjs, executeTelegramFileReply и
// executeTelegramAlbumReply): подставные — только проверка файла, отправка в Telegram и хранилище
// квитанций. Так проверяется форма ответа item/tool/call без Telegram и без хода модели.
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { defineAppServerClient } from "../codex-bridge/app-server-client.mjs";
import { CHAT_HISTORY_TOOL } from "../codex-bridge/chat-history-tool.mjs";
import { createPanelToolCalls } from "../codex-bridge/panel-tool-calls.mjs";
import { TELEGRAM_ALBUM_REPLY_TOOL, TELEGRAM_FILE_REPLY_TOOL } from "../codex-bridge/telegram-file-reply.mjs";
import { TelegramFileReceiptStore } from "../codex-bridge/telegram-receipt-store.mjs";

const root = mkdtempSync(join(tmpdir(), "codex-tool-call-"));
// Путь файла — абсолютный на любой ОС; самого файла нет: проверка файла подставная.
const outbox = (name) => join(root, "outbox", name);
// Хранилище квитанций — настоящее, во временной папке; обёртка помнит, что его звали.
const realStore = await TelegramFileReceiptStore.open(join(root, "state"));
const storeCalls = [];
const receiptStore = new Proxy(realStore, {
  get(target, name) {
    const value = target[name];
    if (typeof value !== "function") return value;
    return (...args) => { storeCalls.push(String(name)); return value.apply(target, args); };
  },
});
const validated = [];
let sendFileEffect = async () => ({ ok: true, result: { message_id: 901 } });
const activeTurn = { id: "turn-1", threadId: "thread-1", chatId: "chat-1" };
const bridge = {
  approvalPolicy: "never",
  requestTimeoutMs: 2_000,
  runtime: { telegramReceiptStore: receiptStore },
  panelTools: [TELEGRAM_FILE_REPLY_TOOL, TELEGRAM_ALBUM_REPLY_TOOL, CHAT_HISTORY_TOOL],
  computerTools: { has: () => false },
  // Слоты моста (codex-bridge/chat-slots.mjs): один общий слот с этим ходом.
  slots: { slotFor: () => ({ key: "shared", activeTurn }) },
  // Общий режим: проверки «сессии на чат» — в test-codex-per-chat.mjs.
  perChat: false,
  // Группы (codex-bridge/group-chat.mjs) здесь не участвуют: ход — в личке.
  ownedMessages: { has: () => false },
  groupSent() {},
  groupRelease() {},
  chatLog: { page: (chatId, args) => [args.query, chatId].join("|") },
  inboxDir: join(root, "inbox"),
  imagesDir: join(root, "images"),
  stateDir: join(root, "state"),
  withReceipt(ack, chatId, ids) { return JSON.stringify({ ...ack, inChat: `${chatId}:${ids.join("+")}` }); },
  async validateOutboundFile(path, threadId) {
    validated.push({ path, threadId });
    return { canonicalPath: resolve(path), fileName: basename(path), sha256: createHash("sha256").update(path).digest("hex"), bytes: Buffer.from(path) };
  },
  sendFile: (...args) => sendFileEffect(...args),
  async sendAlbum(_chatId, prepared) { return { ok: true, result: prepared.map((_, i) => ({ message_id: 950 + i })) }; },
};
Object.assign(bridge, createPanelToolCalls(bridge));
const AppServerClient = defineAppServerClient(bridge);
// Доставленный файл записан в сам ход (его отметка — [путь, sha256]): значит, обработчику передан он.
const delivered = (name) => [...(activeTurn.deliveredFiles ?? [])].some((identity) => JSON.parse(identity)[0] === resolve(outbox(name)));
const module = {
  setEffect(next) { sendFileEffect = next; },
};

let failed = 0;
let passed = 0;
function check(name, condition, details = "") {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  ПРОВАЛ ${name}${details ? `: ${details}` : ""}`);
  }
}
async function waitForWrite(writes, count = 1) {
  const deadline = Date.now() + 2_000;
  while (writes.length < count && Date.now() < deadline) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1));
  }
}

function clientWithWrites() {
  const client = new AppServerClient("unused", "unused", () => {});
  const writes = [];
  client.write = (message) => writes.push(message);
  return { client, writes };
}

console.log("Успешный item/tool/call:");
{
  const { client, writes } = clientWithWrites();
  client.handleServerRequest({
    id: 71,
    method: "item/tool/call",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      callId: "call-1",
      namespace: null,
      tool: "TelegramFileReply",
      arguments: { filePath: outbox("cover.png"), caption: "Подпись", idempotencyKey: "cover-1" },
    },
  });
  await waitForWrite(writes);
  check("ровно один ответ app-server", writes.length === 1, JSON.stringify(writes));
  check("ответ помечен success=true", writes[0]?.id === 71 && writes[0]?.result?.success === true);
  const text = writes[0]?.result?.contentItems?.[0]?.text;
  const ack = JSON.parse(text || "{}");
  check("ack содержит реальный Telegram message id", ack.delivered === true && ack.telegramMessageId === 901);
  check("ack говорит, чем файл стал в чате", ack.inChat === "chat-1:901");
  check("в handler передан activeTurn", delivered("cover.png"));
  check("в handler передан durable receipt store", storeCalls.includes("reserve"), storeCalls.join());
  check("handler принудительно отключает generated_images для mid-turn", validated.length === 1 && validated[0].threadId === null, JSON.stringify(validated));
}

console.log("Альбом:");
{
  const { client, writes } = clientWithWrites();
  client.handleServerRequest({
    id: 74,
    method: "item/tool/call",
    params: {
      threadId: "thread-1", turnId: "turn-1", callId: "call-4", namespace: null, tool: "TelegramAlbumReply",
      arguments: { filePaths: [outbox("a.png"), outbox("b.png")], caption: "Серия", idempotencyKey: "album-1" },
    },
  });
  await waitForWrite(writes);
  check("альбом исполняется и отвечает success=true", writes.length === 1 && writes[0]?.result?.success === true);
  check("ack альбома содержит id сообщений", JSON.parse(writes[0]?.result?.contentItems?.[0]?.text || "{}").telegramMessageIds?.length === 2);
  const storeCallsBefore = storeCalls.length;
  check("альбому передан durable store и активный ход", delivered("a.png") && delivered("b.png"));
  check("альбом записан в durable store", storeCallsBefore > 0 && storeCalls.filter((name) => name === "reserve").length >= 2, storeCalls.join());
  const albumValidated = validated.filter((entry) => /[ab]\.png$/.test(entry.path));
  check("альбом тоже только из outbox", albumValidated.length === 2 && albumValidated.every((entry) => entry.threadId === null), JSON.stringify(albumValidated));
}

console.log("Переписка чата:");
{
  const { client, writes } = clientWithWrites();
  client.handleServerRequest({ id: 75, method: "item/tool/call", params: { threadId: "thread-1", turnId: "turn-1", callId: "call-5", namespace: null, tool: "TelegramChatHistory", arguments: { query: "обложка" } } });
  await waitForWrite(writes);
  check("переписка отдаётся по чату нынешнего хода", writes[0]?.result?.success === true && writes[0].result.contentItems[0].text === "обложка|chat-1", JSON.stringify(writes));
}

console.log("Ошибка и неизвестный инструмент:");
{
  // Явный отказ Telegram (HTTP 400): ошибка доходит модели как есть.
  module.setEffect(async () => {
    throw Object.assign(new Error("delivery failed"), { telegramHttpStatus: 400 });
  });
  const { client, writes } = clientWithWrites();
  client.handleServerRequest({
    id: 72,
    method: "item/tool/call",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      callId: "call-2",
      namespace: null,
      tool: "TelegramFileReply",
      arguments: { filePath: outbox("other.png"), caption: "Подпись", idempotencyKey: "cover-2" },
    },
  });
  await waitForWrite(writes);
  check("ошибка даёт ровно один ответ", writes.length === 1);
  check(
    "ошибка возвращается как success=false",
    writes[0]?.result?.success === false && writes[0]?.result?.contentItems?.[0]?.text === "delivery failed",
  );
}

{
  const { client, writes } = clientWithWrites();
  client.handleServerRequest({
    id: 73,
    method: "item/tool/call",
    params: { namespace: "foreign", tool: "TelegramFileReply", arguments: {} },
  });
  await waitForWrite(writes);
  check("чужой namespace не исполняется", writes.length === 1 && writes[0]?.result?.success === false);
}

removeTestDir(root);

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
