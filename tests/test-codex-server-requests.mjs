// Запросы Codex к мосту и скрытые модерацией ответы — настоящим кодом bridge.mjs
// с подставленными эффектами, без Telegram и без хода модели.
//
// 30.11.2026: на item/permissions/requestApproval мост выдавал ВСЁ, что просили
// (файлы и сеть, на всю сессию), мимо изоляции проекта, хотя docs/CODEX.md обещает
// отказ на каждый запрос. Подтвердить в Telegram некому — ответ всегда «ничего».
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../codex-bridge/bridge.mjs", import.meta.url), "utf8");

function block(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `в bridge.mjs нет блока «${from}»`);
  return source.slice(start, end);
}

const load = (code) => import(`data:text/javascript,${encodeURIComponent(code)}`);

const ASKED = {
  network: { enabled: true },
  fileSystem: { read: ["C:/чужое"], write: ["C:/чужое"], entries: [{ path: "C:/чужое", access: "write" }] },
};

async function answer(method, params, { policy, sandbox }) {
  const { AppServerClient } = await load(`
    const approvalPolicy = ${JSON.stringify(policy)};
    const sandbox = ${JSON.stringify(sandbox)};
    ${block("class AppServerClient", "function streamConsole")}
    export { AppServerClient };`);
  const client = new AppServerClient("unused", "unused", () => {});
  const writes = [];
  client.write = (message) => writes.push(message);
  client.handleServerRequest({ id: 7, method, params });
  assert.equal(writes.length, 1, "ровно один ответ — иначе ход повиснет");
  assert.equal(writes[0].id, 7);
  return writes[0].result;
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
  assert.doesNotMatch(source, /requiredHumanApproval/, "возможность «подтвердит человек» мост не заявляет");
});

async function complete(items) {
  const code = `
    let activeTurn = { chatId: "1", files: new Set(), finalText: "" };
    const sent = [];
    const logs = [];
    const console = { log: (line) => logs.push(line), warn: (line) => logs.push(line), error: (line) => logs.push(line) };
    const sendLongText = async (_chat, text) => { sent.push(text); };
    const formatError = String;
    // Личка: сторож петли групп не мешает (у группы он проверен в test-codex-groups.mjs).
    const groupSendVerdict = () => ({ ok: true }), groupReserve = () => {}, groupRelease = () => {}, groupSent = () => {};
    ${block("function handleCompletedItem", "function trackTurnFinalization")}
    ${block("function parseCodexResponse", "function matchesCommand")}
    export function run(items) {
      for (const item of items) handleCompletedItem(item, activeTurn);
      return { sent, logs, files: [...activeTurn.files], final: parseCodexResponse(activeTurn.finalText) };
    }
    // ${Math.random()}`;
  return (await load(code)).run(items);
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
