// Поддельный `codex app-server` для тестов моста целиком: JSON-RPC по stdio, без модели, сети и
// подписки. Его запускает предзагрузка tests/fixtures/codex-redirect.mjs вместо настоящего Codex.
//
//   node fake-codex-app-server.mjs --script <script.json> --log <log.jsonl> app-server --stdio …
//
// Сценарий — JSON-массив правил: первое правило, чья строка match есть в тексте хода, задаёт шаги
// хода. Шаги по порядку:
//   { "tool": "TelegramReact", "args": {…} }   — вызов инструмента панели (item/tool/call), ответ моста
//                                              пишется в журнал;
//   { "say": "текст" }                         — промежуточное сообщение (commentary);
//   { "waitFile": "путь" }                     — ждать, пока тест создаст файл;
//   { "final": { "message": "…", "files": [] } } — финальный ответ (по схеме моста);
//   { "fail": "текст ошибки" }                 — ход кончается неудачей (status failed) с этой ошибкой.
// Без подходящего правила — финальный ответ «ok». Номера потоков и ходов свои у каждого потока.
// Журнал — по строке JSON на событие: запросы моста ({ request, params }), ответы инструментов
// ({ tool, reply }) и конец хода ({ completed, turnId }).

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import readline from "node:readline";

const arg = (name) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : ""; };
const script = (() => { try { return JSON.parse(readFileSync(arg("--script"), "utf8")); } catch { return []; } })();
const logFile = arg("--log");
const log = (entry) => { if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`); };

let nextThread = 1;
let nextTurn = 1;
let nextRequest = 1_000_000;
const pending = new Map();
const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => write({ method, params });
const ask = (method, params) => new Promise((resolve) => { const id = nextRequest++; pending.set(id, resolve); write({ id, method, params }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const textOf = (input) => (Array.isArray(input) ? input : []).filter((e) => e?.type === "text").map((e) => e.text).join("\n");

async function runTurn(threadId, turnId, input) {
  const text = textOf(input);
  const rule = script.find((r) => text.includes(r.match)) ?? { steps: [{ final: { message: "ok", format: "text", files: [] } }] };
  notify("turn/started", { threadId, turn: { id: turnId } });
  for (const step of rule.steps ?? []) {
    if (step.tool) {
      const reply = await ask("item/tool/call", { threadId, turnId, callId: `c${nextRequest}`, tool: step.tool, arguments: step.args ?? {} });
      log({ tool: step.tool, reply });
    } else if (step.say !== undefined) {
      notify("item/completed", { threadId, turnId, item: { id: `i${nextRequest++}`, type: "agentMessage", phase: "commentary", text: JSON.stringify({ message: step.say, format: "text", files: [] }) } });
    } else if (step.waitFile) {
      while (!existsSync(step.waitFile)) await sleep(50);
    } else if (step.final) {
      notify("item/completed", { threadId, turnId, item: { id: `i${nextRequest++}`, type: "agentMessage", phase: "final_answer", text: JSON.stringify({ format: "text", files: [], ...step.final }) } });
    } else if (step.fail) {
      notify("turn/completed", { threadId, turn: { id: turnId, status: "failed", error: { message: step.fail } } });
      log({ completed: true, threadId, turnId, match: rule.match ?? null, failed: true });
      return;
    }
  }
  notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
  log({ completed: true, threadId, turnId, match: rule.match ?? null });
}

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && !message.method) {
    const resolve = pending.get(message.id);
    pending.delete(message.id);
    resolve?.(message.result ?? message.error);
    return;
  }
  if (!message.method) return;
  log({ request: message.method, params: message.params });
  if (message.id === undefined) return; // уведомление (initialized)
  const reply = (result) => write({ id: message.id, result });
  switch (message.method) {
    case "initialize": return reply({ userAgent: "fake-codex" });
    case "thread/start": return reply({ thread: { id: `thread-${nextThread++}` } });
    case "thread/resume": case "thread/fork": return reply({ thread: { id: message.params.threadId } });
    case "turn/start": {
      const turnId = `turn-${nextTurn++}`;
      reply({ turn: { id: turnId } });
      void runTurn(message.params.threadId, turnId, message.params.input);
      return;
    }
    default: return reply({});
  }
});
lines.on("close", () => process.exit(0));
