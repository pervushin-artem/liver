// Запросы Codex к мосту и скрытые модерацией ответы — настоящими модулями моста
// (app-server-client.mjs, turn-events.mjs, turn-items.mjs) с подставленными эффектами, без Telegram и без хода модели.
//
// 30.11.2026: на item/permissions/requestApproval мост выдавал ВСЁ, что просили
// (файлы и сеть, на всю сессию), мимо изоляции проекта, хотя docs/CODEX.md обещает
// отказ на каждый запрос. Подтвердить в Telegram некому — ответ всегда «ничего».
import { test } from "node:test";
import assert from "node:assert/strict";

import { defineAppServerClient } from "../codex-bridge/app-server-client.mjs";
import { createStreamedItems } from "../codex-bridge/streamed-items.mjs";
import { parseCodexResponse } from "../codex-bridge/final-reply.mjs";
import { createTurnConsole } from "../codex-bridge/turn-console.mjs";
import { createTurnEvents } from "../codex-bridge/turn-events.mjs";
import { createTurnItems } from "../codex-bridge/turn-items.mjs";
import { bridgeSource } from "./helpers/bridge-source.mjs";

const ASKED = {
  network: { enabled: true },
  fileSystem: { read: ["C:/чужое"], write: ["C:/чужое"], entries: [{ path: "C:/чужое", access: "write" }] },
};

async function answer(method, params, { policy, sandbox }) {
  // Песочница клиенту не нужна: ответ не должен зависеть от неё и при её наличии в мосте.
  const AppServerClient = defineAppServerClient({ approvalPolicy: policy, sandbox, requestTimeoutMs: 1000, runtime: { stopping: false } });
  const client = new AppServerClient("unused", "unused", () => {});
  const writes = [];
  client.write = (message) => writes.push(message);
  const quiet = silence();
  try { client.handleServerRequest({ id: 7, method, params }); } finally { quiet.restore(); }
  assert.equal(writes.length, 1, "ровно один ответ — иначе ход повиснет");
  assert.equal(writes[0].id, 7);
  return writes[0].result;
}

/** Консоль на время вызова — в список: журнал проверяется так же, как Telegram. */
function silence() {
  const logs = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  for (const name of Object.keys(saved)) console[name] = (line) => logs.push(String(line));
  return { logs, restore: () => Object.assign(console, saved) };
}

test("дополнительные права не выдаются ни при какой политике и песочнице", async () => {
  for (const policy of ["never", "on-request", "untrusted"]) {
    for (const sandbox of ["read-only", "workspace-write", "danger-full-access"]) {
      const result = await answer("item/permissions/requestApproval", { permissions: ASKED }, { policy, sandbox });
      assert.deepEqual(result, { permissions: {}, scope: "turn" }, `${policy}, ${sandbox}`);
    }
  }
});

test("команды (в том числе для человека), правки файлов и вопросы MCP отклоняются", async () => {
  const mode = { policy: "on-request", sandbox: "workspace-write" };
  for (const approvalKind of ["command", "writeStdin", "humanCommand"]) {
    assert.deepEqual(await answer("item/commandExecution/requestApproval", { approvalKind }, mode), { decision: "decline" });
  }
  assert.deepEqual(await answer("item/fileChange/requestApproval", {}, mode), { decision: "decline" });
  assert.equal((await answer("mcpServer/elicitation/request", {}, mode)).action, "decline");
  assert.doesNotMatch(bridgeSource, /requiredHumanApproval/, "возможность «подтвердит человек» мост не заявляет");
});

async function complete(items) {
  const sent = [];
  const activeTurn = { id: "turn", chatId: "1", files: new Set(), generatedFiles: new Set(), attachmentTasks: [], finalText: "", limits: null, spoke: false };
  const slot = { key: "shared", activeTurn };
  // Настоящие события хода (turn-events.mjs) и разбор элемента (turn-items.mjs): готовый элемент — уведомлением item/completed.
  const bridge = {
    slots: { slotFor: () => slot }, streamedItemsEver: createStreamedItems(), runtime: {}, localModel: null,
    sendLongText: async (_chat, text) => { sent.push(text); },
    // Личка: сторож петли групп не мешает (у группы он проверен в test-codex-groups.mjs).
    groupSendVerdict: () => ({ ok: true }), groupReserve: () => {}, groupRelease: () => {}, groupSent: () => {},
  };
  for (const create of [createTurnEvents, createTurnItems, createTurnConsole]) Object.assign(bridge, create(bridge));
  const quiet = silence();
  try {
    for (const item of items) bridge.handleCodexNotification({ method: "item/completed", params: { threadId: "th", item } });
    await new Promise((resolve) => setImmediate(resolve));
  } finally { quiet.restore(); }
  return { sent, logs: quiet.logs, files: [...activeTurn.files], final: parseCodexResponse(activeTurn.finalText) };
}

const SECRET = JSON.stringify({ message: "СКРЫТЫЙ ТЕКСТ", files: ["C:/outbox/скрытый.png"] });
const agentMessage = (moderation, extra = {}) => ({ type: "agentMessage", id: "a", text: SECRET, ...(moderation === undefined ? {} : { moderation }), ...extra });

test("обычный ответ, в том числе с явным показом, доходит как прежде", async () => {
  const shown = [undefined, null, { moderated: false }, { moderated: false, display: null },
    { moderated: true, display: { mode: "show", version: 1, trustedContacts: "skip" } }];
  for (const moderation of shown) {
    const result = await complete([agentMessage(moderation)]);
    assert.equal(result.final.message, "СКРЫТЫЙ ТЕКСТ", JSON.stringify(moderation));
    assert.deepEqual(result.final.files, ["C:/outbox/скрытый.png"]);
    const note = await complete([agentMessage(moderation, { phase: "commentary" })]);
    assert.deepEqual(note.sent, ["СКРЫТЫЙ ТЕКСТ"]);
  }
});

test("скрытый ответ: ни текста, ни файлов — ни в Telegram, ни в журнале; человек видит причину", async () => {
  const hidden = [
    { moderated: true, display: { mode: "hide", version: 1, replacement: { kind: "wellbeingPromptHelpline" } } },
    { moderated: true, display: { mode: "block", version: 1, reason: { kind: "cyber" } } },
    { moderated: false, display: { mode: "block", version: 1, reason: { kind: "cyber" } } },
    { moderated: true, display: { mode: "появится-позже", version: 2 } },
    { moderated: true, display: null },
    { moderated: true },
  ];
  for (const moderation of hidden) {
    const label = JSON.stringify(moderation);
    const result = await complete([
      { type: "agentMessage", id: "b", text: "ранний черновик" },
      agentMessage(moderation),
      agentMessage(moderation, { phase: "commentary" }),
    ]);
    assert.deepEqual(result.sent, [], label);
    assert.deepEqual(result.files, [], label);
    assert.deepEqual(result.final.files, [], label);
    assert.match(result.final.message, /скрыт/, label);
    assert.doesNotMatch(JSON.stringify(result), /СКРЫТЫЙ ТЕКСТ|черновик/, label);
  }
});
