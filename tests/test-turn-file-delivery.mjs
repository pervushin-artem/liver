// Настоящий конец хода (trackTurnFinalization → finalizeTurn из turn-finalization.mjs) с
// подставными эффектами Telegram. Закрепляет связь черновых генераций, подтверждений посреди хода
// и файлов финального ответа.
import { tr } from "../codex-bridge/bridge-texts.mjs";
import { createTurnFinalization } from "../codex-bridge/turn-finalization.mjs";

let deliveredArgs = null;
let nextDelivery = { sent: 0, skipped: 0, uncertain: 0, errors: [] };
const texts = [];
const bridge = {
  engineCaps: {},
  finalizationTasks: new Set(),
  slots: { get: () => null },
  state: { finalizingTurnIds: [] },
  async saveState() {},
  async deliverFiles(...args) { deliveredArgs = args; return nextDelivery; },
  async sendText(chatId, text, replyTo) { texts.push({ chatId, text, replyTo, kind: "text" }); },
  async sendLongText(chatId, text, replyTo) { texts.push({ chatId, text, replyTo, kind: "long" }); },
  // Ход — в личке: группы (test-codex-groups.mjs) здесь не участвуют.
  groupSendVerdict: () => ({ ok: true }),
  groupSent() {},
  noteDroppedFinal() {},
  reportTrouble(chatId, replyTo, detail) { return bridge.sendText(chatId, detail, replyTo); },
};
const { trackTurnFinalization } = createTurnFinalization(bridge);
const module = {
  texts,
  // Сбой конца хода моста ушёл бы человеку (reportTrouble) — здесь он виден отметкой, которая не снята.
  async finalizeTurn(context, turn) {
    await trackTurnFinalization(context, turn);
    if (bridge.state.finalizingTurnIds.includes(turn.id)) throw new Error(`ход ${turn.id}: доставка не завершена`);
  },
  configure(delivery) { deliveredArgs = null; texts.length = 0; nextDelivery = delivery; },
  getDeliveredArgs: () => deliveredArgs,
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
    // «отправил файл» без подтверждённой отправки дал бы предупреждение «не прикреплён».
    finalText: JSON.stringify({ message: "Итог: отправил файл с обложкой.", files: [selected] }),
    generatedFiles: new Set([draft]),
    deliveredFiles: new Set([selected]),
    midTurnFileReplyUsed: true,
  });
  await module.finalizeTurn(current, { id: "turn-1", status: "completed" });
  const args = module.getDeliveredArgs();
  check("финал видит только явно названный selected", args?.[1]?.length === 1 && args[1][0] === selected);
  check("черновой generated candidate не попал в финал", !args?.[1]?.includes(draft));
  check("множество delivered передано дедупликатору", args?.[4] === current.deliveredFiles);
  check("ложного предупреждения после mid-turn ack нет", module.texts.length === 1 && !module.texts.some((t) => t.text.includes(tr("codex.final.not_attached"))));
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
    !module.texts.some((t) => t.text.includes(tr("codex.final.file_sent"))),
  );
  check("точная ошибка осталась в ответе", module.texts.map((t) => t.text).join("\n").includes("Bad Request"));
}

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
