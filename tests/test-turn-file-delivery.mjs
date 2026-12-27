// Execute finalizeTurn itself with mocked Telegram effects. This pins the
// interaction between generated candidates, mid-turn receipts and final files.
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { translator } from "../console-core/i18n.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const source = await readFile(join(here, "..", "codex-bridge", "bridge.mjs"), "utf8");
const start = source.indexOf("async function finalizeTurn");
const end = source.indexOf("async function buildCodexInput", start);
if (start < 0 || end < 0) throw new Error("finalizeTurn block not found");

const i18nUrl = new URL("../console-core/i18n.mjs", import.meta.url).href;
const serviceUrl = new URL("../console-core/service-text.mjs", import.meta.url).href;
const finalUrl = new URL("../codex-bridge/final-reply.mjs", import.meta.url).href;
const harness = `
const { translator } = await import(${JSON.stringify(i18nUrl)});
const { serviceText } = await import(${JSON.stringify(serviceUrl)});
const { finalFallbackKey, finalReplyText } = await import(${JSON.stringify(finalUrl)});
const tr = (key, params) => translator("ru")(key, params);
const say = (key, params) => serviceText(tr(key, params), tr);
let deliveredArgs = null;
let nextDelivery = { sent: 0, skipped: 0, uncertain: 0, errors: [] };
const texts = [];
function parseCodexResponse(raw) { return JSON.parse(raw); }
async function deliverFiles(...args) { deliveredArgs = args; return nextDelivery; }
async function sendText(chatId, text, replyTo) { texts.push({ chatId, text, replyTo, kind: "text" }); }
async function sendLongText(chatId, text, replyTo) { texts.push({ chatId, text, replyTo, kind: "long" }); }
// Ход — в личке: группы (test-codex-groups.mjs) здесь не участвуют.
const isGroupChatId = () => false;
const groupSendVerdict = () => ({ ok: true }), groupSent = () => {}, noteDroppedFinal = () => {};
const reportTrouble = (chatId, replyTo, detail) => sendText(chatId, detail, replyTo);
function claimsAttachment(text) { return /отправлен|прикрепл/i.test(text); }
function configure(delivery) { deliveredArgs = null; texts.length = 0; nextDelivery = delivery; }
export { finalizeTurn, configure, texts };
export function getDeliveredArgs() { return deliveredArgs; }
${source.slice(start, end)}
`;
const module = await import(`data:text/javascript,${encodeURIComponent(harness)}`);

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

function context(extra = {}) {
  return {
    chatId: "chat-1",
    replyTo: 42,
    threadId: "thread-1",
    finalText: JSON.stringify({ message: "Итог: обложка отправлена.", files: [] }),
    files: new Set(),
    generatedFiles: new Set(),
    deliveredFiles: new Set(),
    uncertainDeliveryFiles: new Map(),
    deliveryChain: Promise.resolve(),
    attachmentTasks: [],
    suppressDelivery: false,
    midTurnFileReplyUsed: false,
    ...extra,
  };
}

console.log("Mid-turn selected file и черновые генерации:");
{
  module.configure({ sent: 0, skipped: 1, uncertain: 0, errors: [] });
  const selected = "C:/outbox/selected.png";
  const draft = "C:/generated/draft.png";
  const current = context({
    finalText: JSON.stringify({ message: "Итог: обложка отправлена.", files: [selected] }),
    generatedFiles: new Set([draft]),
    deliveredFiles: new Set([selected]),
    midTurnFileReplyUsed: true,
  });
  await module.finalizeTurn(current, { id: "turn-1", status: "completed" });
  const args = module.getDeliveredArgs();
  check("финал видит только явно названный selected", args?.[1]?.length === 1 && args[1][0] === selected);
  check("черновой generated candidate не попал в финал", !args?.[1]?.includes(draft));
  check("множество delivered передано дедупликатору", args?.[4] === current.deliveredFiles);
  check("ложного предупреждения после mid-turn ack нет", !module.texts[0]?.text?.includes("фактически не отправлено"));
}

console.log("Legacy final fallback без mid-turn:");
{
  module.configure({ sent: 1, skipped: 0, uncertain: 0, errors: [] });
  const generated = "C:/generated/final.png";
  const current = context({ generatedFiles: new Set([generated]) });
  await module.finalizeTurn(current, { id: "turn-2", status: "completed" });
  check("без mid-turn auto-generated файл остаётся fallback", module.getDeliveredArgs()?.[1]?.includes(generated));
}

console.log("Неопределённая доставка:");
{
  module.configure({
    sent: 0,
    skipped: 0,
    uncertain: 1,
    errors: ["selected.png — предыдущая отправка не подтверждена; автоматический повтор подавлен"],
  });
  const selected = "C:/outbox/selected.png";
  const uncertain = new Map([[selected, { reason: "fetch failed" }]]);
  const current = context({
    finalText: JSON.stringify({ message: "Доставка не подтверждена.", files: [selected] }),
    uncertainDeliveryFiles: uncertain,
    midTurnFileReplyUsed: true,
  });
  await module.finalizeTurn(current, { id: "turn-3", status: "completed" });
  check("карта uncertain передана финальному дедупликатору", module.getDeliveredArgs()?.[5] === uncertain);
  check("оператор получает точную причину suppression", module.texts.map((t) => t.text).join("\n").includes("автоматический повтор подавлен"));
}

console.log("Skipped не является ACK при ошибке:");
{
  module.configure({
    sent: 0,
    skipped: 1,
    uncertain: 0,
    errors: ["same.png — Telegram sendPhoto failed: Bad Request"],
  });
  const current = context({
    finalText: JSON.stringify({ message: "", files: ["C:/outbox/a.png", "C:/outbox/alias.png"] }),
  });
  await module.finalizeTurn(current, { id: "turn-4", status: "completed" });
  check(
    "dedupe-skip после ошибки не порождает ложное «Файл отправлен»",
    !module.texts.some((t) => t.text.includes(translator("ru")("codex.final.file_sent"))),
  );
  check("точная ошибка осталась в ответе", module.texts.map((t) => t.text).join("\n").includes("Bad Request"));
}

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
