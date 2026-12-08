// Новый поток Codex не теряет разговор (codex-bridge/thread-carryover.mjs): после правки
// инструкций или инструментов, а также когда прежний поток не продолжить, мост читает конец
// прежней переписки у app-server и отдаёт агенту с первым сообщением нового потока.
// Команда /new — явная просьба забыть: её это не касается.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { CARRYOVER_LIMITS, carryOverText, dialogueFromTurns, readPreviousDialogue } from "../codex-bridge/thread-carryover.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const user = (text) => ({ type: "userMessage", id: "u", content: [{ type: "text", text }] });
const agent = (text) => ({ type: "agentMessage", id: "a", text });
const turns = [
  { id: "t1", items: [user("Сделай обложку 1"), { type: "reasoning", id: "r" }, agent(JSON.stringify({ message: "Готово", files: ["C:/w/cover-1.png"] }))] },
  { id: "t2", items: [user("Теперь вторую"), { type: "commandExecution", id: "c" }, agent("Делаю"), agent(JSON.stringify({ message: "Вторая готова", files: [] }))] },
];

test("переписка из ходов: сообщения и ответы по порядку, ответ моста — текстом с файлами, служебное — мимо", () => {
  assert.deepEqual(dialogueFromTurns(turns), [
    { role: "user", text: "Сделай обложку 1" },
    { role: "agent", text: "Готово\n[файл] C:/w/cover-1.png" },
    { role: "user", text: "Теперь вторую" },
    { role: "agent", text: "Делаю" },
    { role: "agent", text: "Вторая готова" },
  ]);
});

test("чтение прежнего потока: постранично (новые первыми → по порядку), запасной путь thread/read, ошибка — пусто", async () => {
  const quiet = { warn() {} };
  const calls = [];
  const paged = await readPreviousDialogue(async (method, params) => {
    calls.push([method, params]);
    return { data: [...turns].reverse() };
  }, "old-thread", { log: quiet });
  assert.equal(paged[0].text, "Сделай обложку 1");
  assert.deepEqual(calls[0], ["thread/turns/list", { threadId: "old-thread", limit: CARRYOVER_LIMITS.turns, itemsView: "full", sortDirection: "desc" }]);

  const fallback = await readPreviousDialogue(async (method) => {
    if (method === "thread/turns/list") throw new Error("unknown method");
    return { thread: { turns } };
  }, "old-thread", { log: quiet });
  assert.equal(fallback.length, 5);

  assert.deepEqual(await readPreviousDialogue(async () => { throw new Error("нет rollout"); }, "old-thread", { log: quiet }), []);
  assert.deepEqual(await readPreviousDialogue(async () => ({}), null, { log: quiet }), []);
});

test("текст для агента: причина, конец переписки в пределах размера, длинная реплика обрезана, пусто — null", () => {
  const text = carryOverText(dialogueFromTurns(turns));
  assert.match(text, /^\[Панель агентов\] Инструкции или инструменты агента обновились/);
  assert.match(text, /Сообщение: Сделай обложку 1[^]*Твой ответ: Вторая готова[^]*\[Конец прежней переписки/);
  assert.match(carryOverText(dialogueFromTurns(turns), { reason: "lost" }), /продолжить не удалось/);
  assert.equal(carryOverText([]), null);

  const limits = { turns: 40, maxChars: 300, maxEntryChars: 50 };
  const many = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "agent" : "user", text: `реплика ${i} ${"х".repeat(80)}` }));
  const cut = carryOverText(many, { limits });
  assert.match(cut, /реплика 29/, "последняя реплика на месте");
  assert.doesNotMatch(cut, /реплика 0 /, "начало не влезло");
  assert.match(cut, /не поместил/);
  assert.ok(!cut.includes("х".repeat(60)), "реплика обрезана до maxEntryChars");
});

test("мост: перенос при смене инструкций и потере потока, перед первым сообщением нового потока; /new — без переноса", () => {
  const bridge = readFileSync(join(root, "codex-bridge", "bridge.mjs"), "utf8").replaceAll("\r\n", "\n");
  const init = bridge.slice(bridge.indexOf("async function initializeCodexThread"), bridge.indexOf("async function handleUpdate"));
  assert.match(init, /carryFrom = \{ threadId: state\.threadId, reason: "instructions" \}/);
  assert.equal(init.match(/reason: "lost"/g)?.length, 2, "оборванный ход без ветки и неудачное продолжение");
  assert.match(init, /readPreviousDialogue\([^]*state\.carryOver = carryOverText/);
  assert.match(bridge, /input: carried \? \[textInput\(carried\), \.\.\.input\] : input/);
  assert.match(bridge, /if \(carried && state\.carryOver === carried\) state\.carryOver = null;/);
  const newCommand = bridge.slice(bridge.indexOf('matchesCommand(text, "/new")'), bridge.indexOf("await initializeCodexThread();", bridge.indexOf('matchesCommand(text, "/new")')));
  assert.match(newCommand, /state\.threadId = null;[^]*state\.carryOver = null;/);
  assert.match(bridge, /carryOver: typeof parsed\.carryOver === "string"/, "переживает перезапуск моста");
});
