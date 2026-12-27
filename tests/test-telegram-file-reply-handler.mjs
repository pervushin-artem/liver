// Execute the real AppServerClient request dispatcher with injected effects.
// This proves the item/tool/call response shape without Telegram or a model turn.
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = await readFile(join(here, "..", "codex-bridge", "bridge.mjs"), "utf8");
const start = source.indexOf("class AppServerClient");
const end = source.indexOf("function streamConsole", start);
if (start < 0 || end < 0) throw new Error("AppServerClient block not found");

const harness = `
import { basename } from "node:path";
const approvalPolicy = "never";
const sandbox = "danger-full-access";
const TELEGRAM_FILE_REPLY_TOOL = { name: "TelegramFileReply" };
const TELEGRAM_ALBUM_REPLY_TOOL = { name: "TelegramAlbumReply" };
const CHAT_HISTORY_TOOL = { name: "TelegramChatHistory" };
const AGENT_MESSAGE_TOOL = { name: "AgentMessage" };
const panelTools = [TELEGRAM_FILE_REPLY_TOOL, TELEGRAM_ALBUM_REPLY_TOOL, CHAT_HISTORY_TOOL];
const computerTools = { has: () => false };
// Группы (codex-bridge/group-chat.mjs) здесь не участвуют: ход — в личке.
const isGroupChatId = () => false, chatKeyOfId = String, ownedMessages = { has: () => false };
const loopGuard = { allowReply: () => ({ ok: true }) };
const groupSendVerdict = () => ({ ok: true }), groupReserve = () => {}, groupRelease = () => {}, groupSent = () => {};
const CHAT_TOOLS = [], PANEL_TIMERS_TOOL = { name: "PanelTimers" };
const chatLog = {}, inboxDir = "inbox";
function fetchTelegramFile() {}
function withReceipt(ack, chatId, ids) { return JSON.stringify({ ...ack, inChat: chatId + ":" + ids.join("+") }); }
async function executeChatHistory(args, { context, threadId }) { return { success: true, text: [args.query, context.chatId, threadId].join("|") }; }
let albumCaptured = null;
function executeTelegramAlbumReply(args) {
  albumCaptured = args;
  return Promise.resolve({ delivered: true, filePaths: args.params.arguments.filePaths, telegramMessageId: 950, telegramMessageIds: [950, 951] });
}
function sendAlbum() { throw new Error("sendAlbum должен вызываться только внутри effect"); }
export function getAlbumCaptured() { return albumCaptured; }
let activeTurn = { id: "turn-1", threadId: "thread-1", chatId: "chat-1" };
// Слоты моста (codex-bridge/chat-slots.mjs): один общий слот с этим ходом.
const slots = { slotFor: () => ({ key: "shared", activeTurn }) };
// Общий режим: проверки «сессии на чат» — в test-codex-per-chat.mjs.
const perChat = false;
let telegramReceiptStore = { kind: "durable-test-store" };
let effect = async (args) => ({
  delivered: true,
  filePath: "C:/outbox/cover.png",
  telegramMessageId: 901,
  idempotencyKey: args.params.arguments.idempotencyKey,
  replayed: false,
});
let captured = null;
function executeTelegramFileReply(args) { captured = args; return effect(args); }
function validateOutboundFile(path, threadId) { return Promise.resolve({ path, threadId }); }
function videoNoteFromSnapshot() { throw new Error("videoNoteFromSnapshot должен вызываться только внутри effect"); }
function sendFile() { throw new Error("sendFile должен вызываться только внутри effect"); }
function safeErrorForTelegram(error) { return error instanceof Error ? error.message : String(error); }
function formatError(error) { return error instanceof Error ? error.message : String(error); }
function delay() { return Promise.resolve(); }
export { AppServerClient };
export function setEffect(next) { effect = next; captured = null; }
export function getCaptured() { return captured; }
`;
const module = await import(`data:text/javascript,${encodeURIComponent(harness + source.slice(start, end))}`);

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
  const client = new module.AppServerClient("unused", "unused", () => {});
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
      arguments: { filePath: "C:/outbox/cover.png", caption: "Подпись", idempotencyKey: "cover-1" },
    },
  });
  await waitForWrite(writes);
  check("ровно один ответ app-server", writes.length === 1, JSON.stringify(writes));
  check("ответ помечен success=true", writes[0]?.id === 71 && writes[0]?.result?.success === true);
  const text = writes[0]?.result?.contentItems?.[0]?.text;
  const ack = JSON.parse(text || "{}");
  check("ack содержит реальный Telegram message id", ack.delivered === true && ack.telegramMessageId === 901);
  check("ack говорит, чем файл стал в чате", ack.inChat === "chat-1:901");
  check("в handler передан activeTurn", module.getCaptured()?.context?.id === "turn-1");
  check("в handler передан durable receipt store", module.getCaptured()?.receiptStore?.kind === "durable-test-store");
  const validated = await module.getCaptured()?.validateFile("C:/outbox/cover.png", "thread-1");
  check("handler принудительно отключает generated_images для mid-turn", validated?.threadId === null);
}

console.log("Альбом:");
{
  const { client, writes } = clientWithWrites();
  client.handleServerRequest({
    id: 74,
    method: "item/tool/call",
    params: {
      threadId: "thread-1", turnId: "turn-1", callId: "call-4", namespace: null, tool: "TelegramAlbumReply",
      arguments: { filePaths: ["C:/outbox/a.png", "C:/outbox/b.png"], caption: "Серия", idempotencyKey: "album-1" },
    },
  });
  await waitForWrite(writes);
  check("альбом исполняется и отвечает success=true", writes.length === 1 && writes[0]?.result?.success === true);
  check("ack альбома содержит id сообщений", JSON.parse(writes[0]?.result?.contentItems?.[0]?.text || "{}").telegramMessageIds?.length === 2);
  check("альбому передан durable store и activeTurn", module.getAlbumCaptured()?.receiptStore?.kind === "durable-test-store" && module.getAlbumCaptured()?.context?.id === "turn-1");
  const validated = await module.getAlbumCaptured()?.validateFile("C:/outbox/a.png", "thread-1");
  check("альбом тоже только из outbox", validated?.threadId === null);
}

console.log("Переписка чата:");
{
  const { client, writes } = clientWithWrites();
  client.handleServerRequest({ id: 75, method: "item/tool/call", params: { threadId: "thread-1", turnId: "turn-1", callId: "call-5", namespace: null, tool: "TelegramChatHistory", arguments: { query: "обложка" } } });
  await waitForWrite(writes);
  check("переписка отдаётся по чату нынешнего хода", writes[0]?.result?.success === true && writes[0].result.contentItems[0].text === "обложка|chat-1|thread-1", JSON.stringify(writes));
}

console.log("Ошибка и неизвестный инструмент:");
{
  module.setEffect(async () => {
    throw new Error("delivery failed");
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
      arguments: { filePath: "C:/outbox/cover.png", caption: "Подпись", idempotencyKey: "cover-2" },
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

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
