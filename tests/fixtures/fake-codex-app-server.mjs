// Поддельный `codex app-server` для тестов моста целиком: JSON-RPC по stdio, без модели, сети и
// подписки. Его запускает предзагрузка tests/fixtures/codex-redirect.mjs вместо настоящего Codex.
//
//   node fake-codex-app-server.mjs --script <script.json> --log <log.jsonl> app-server --stdio …
//
// Сценарий — JSON-массив правил: первое правило, чья строка match есть в тексте хода, задаёт шаги
// хода. Шаги по порядку:
//   { "tool": "TelegramReact", "args": {…} }   — вызов инструмента панели (item/tool/call), ответ моста
//                                              пишется в журнал; "threadId" — вызвать от чужого потока;
//                                              "noWait": true — не ждать ответа, сразу следующий шаг;
//   { "say": "текст" }                         — промежуточное сообщение (commentary);
//   { "waitFile": "путь" }                     — ждать, пока тест создаст файл;
//   { "final": { "message": "…", "files": [] } } — финальный ответ (по схеме моста);
//   { "fail": "текст ошибки" }                 — ход кончается неудачей (status failed) с этой ошибкой;
//   { "exit": 1 }                              — app-server завершается посреди хода (код выхода; чуть
//                                              погодя: ответ turn/start успевает уйти мосту).
// Правило { "threadSandbox": { "type": … } } (без match) — такую песочницу называют ответы
// thread/start, resume и fork потоку «только чтение» (самопроверка потока гостя у моста);
// без него ответ называет песочницу по параметру sandbox, как Codex.
// Правило { "threadTurns": { "<поток>": [ходы thread/turns/list] } } (без match) — что отвечает
// thread/turns/list этому потоку (прежняя переписка); без него — пустой ответ.
// Правило { "exitOnStart": "путь" } (без match) — пока тест держит этот файл, app-server
// завершается сам на initialize, не ответив (сбой при каждом подъёме).
// Правило { "exitOnFork": "путь" } (без match) — есть этот файл: app-server удаляет его и
// завершается сам на thread/fork, не ответив (сбой посреди продолжения потока, один раз).
// Правила { "exitOnThreadStart": "путь" } и { "exitOnTurnStart": "путь" } (без match) — так же, на
// thread/start и на turn/start (ход без номера: ответа на turn/start нет).
// Правило { "hangAll": "путь" } (без match) — увидев этот файл, app-server больше не отвечает ни на
// один запрос до конца своей жизни (завис целиком), а идущие ходы продолжаются; следующий процесс
// без файла отвечает.
// Правило { "failResume": true } (без match) — thread/resume отвечает ошибкой (поток не продолжить).
// Правило с "hangTurnStart": true — на turn/start хода с этим match app-server не отвечает
// никогда (запрос без ответа; предел ожидания моста).
// command/exec (проверка записи моста у local и deepseek, state-safety.mjs): проба в outbox
// пишется, в остальные папки — нет, как под песочницей хода.
// Без подходящего правила — финальный ответ «ok». Номера потоков — вида UUID, как у Codex.
// Журнал — по строке JSON на событие: запросы моста ({ request, params }), ответы инструментов
// ({ tool, reply }), начало хода ({ turnStart, threadId, live } — live: сколько ходов идёт
// одновременно, с этим) и конец хода ({ completed, turnId }).
// --rollouts <каталог> — писать rollout потоков, как Codex (<каталог>/2026/12/27/rollout-…-<поток>.jsonl):
// сообщение человека и ответ модели.

import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import readline from "node:readline";

const arg = (name) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : ""; };
const script = (() => { try { return JSON.parse(readFileSync(arg("--script"), "utf8")); } catch { return []; } })();
const logFile = arg("--log");
const rollouts = arg("--rollouts");
const log = (entry) => { if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`); };

// Номера потоков — сквозные между запусками с одним журналом: перезапущенный мост не получит
// номер прежнего потока за новый.
let nextThread = 1 + (logFile && existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter((l) => /"request":"thread\/(start|fork)"/.test(l)).length : 0);
let live = 0;
const threadIdOf = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
// Rollout потока, как пишет Codex: по строке JSON на запись, с timestamp.
function rollout(threadId, type, payload) {
  if (!rollouts) return;
  const dir = join(rollouts, "2026", "12", "27");
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, `rollout-2026-12-27T00-00-00-${threadId}.jsonl`), `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`);
}
let nextTurn = 1;
let hung = false;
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
  live++;
  log({ turnStart: turnId, threadId, live });
  rollout(threadId, "event_msg", { type: "user_message", message: text });
  const finish = () => { live--; };
  for (const step of rule.steps ?? []) {
    if (step.tool && step.noWait) {
      void ask("item/tool/call", { threadId: step.threadId ?? threadId, turnId, callId: `c${nextRequest}`, tool: step.tool, arguments: step.args ?? {} }).then((reply) => log({ tool: step.tool, reply }));
    } else if (step.tool) {
      const reply = await ask("item/tool/call", { threadId: step.threadId ?? threadId, turnId, callId: `c${nextRequest}`, tool: step.tool, arguments: step.args ?? {} });
      log({ tool: step.tool, reply });
    } else if (step.say !== undefined) {
      notify("item/completed", { threadId, turnId, item: { id: `i${nextRequest++}`, type: "agentMessage", phase: "commentary", text: JSON.stringify({ message: step.say, format: "text", files: [] }) } });
    } else if (step.waitFile) {
      while (!existsSync(step.waitFile)) await sleep(50);
    } else if (step.final) {
      const text = JSON.stringify({ format: "text", files: [], ...step.final });
      rollout(threadId, "response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
      notify("item/completed", { threadId, turnId, item: { id: `i${nextRequest++}`, type: "agentMessage", phase: "final_answer", text } });
    } else if (step.exit !== undefined) {
      setTimeout(() => process.exit(Number(step.exit) || 0), 200);
      return;
    } else if (step.fail) {
      finish();
      notify("turn/completed", { threadId, turn: { id: turnId, status: "failed", error: { message: step.fail } } });
      log({ completed: true, threadId, turnId, match: rule.match ?? null, failed: true });
      return;
    }
  }
  finish();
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
  const hang = script.find((rule) => rule.hangAll)?.hangAll;
  if (hung || (hang && existsSync(hang))) { hung = true; return; }
  const reply = (result) => write({ id: message.id, result });
  const exitOn = (name, code) => {
    const file = script.find((rule) => rule[name])?.[name];
    if (file && existsSync(file)) { unlinkSync(file); process.exit(code); }
  };
  const sandbox = () => {
    const mode = message.params?.sandbox;
    if (mode === "read-only") return script.find((rule) => rule.threadSandbox)?.threadSandbox ?? { type: "readOnly", networkAccess: false };
    return mode === "workspace-write" ? { type: "workspaceWrite" } : mode === "danger-full-access" ? { type: "dangerFullAccess" } : null;
  };
  switch (message.method) {
    case "initialize": {
      const crash = script.find((rule) => rule.exitOnStart)?.exitOnStart;
      if (crash && existsSync(crash)) process.exit(3);
      return reply({ userAgent: "fake-codex" });
    }
    case "thread/start": exitOn("exitOnThreadStart", 5); return reply({ thread: { id: threadIdOf(nextThread++) }, sandbox: sandbox() });
    case "thread/unsubscribe": return reply({ status: "unsubscribed" });
    case "thread/turns/list": {
      const turns = script.find((rule) => rule.threadTurns)?.threadTurns?.[message.params?.threadId];
      return reply(turns ? { data: [...turns].reverse() } : {});
    }
    case "command/exec": {
      const probe = (message.params?.command ?? []).find((part) => String(part).includes(".write-check-"));
      if (probe && basename(dirname(probe)) === "outbox") { mkdirSync(probe, { recursive: true }); return reply({ exitCode: 0, stdout: "", stderr: "" }); }
      return reply({ exitCode: 1, stdout: "", stderr: "access denied" });
    }
    case "thread/resume":
      if (script.some((rule) => rule.failResume)) return write({ id: message.id, error: { message: "thread not found" } });
      return reply({ thread: { id: message.params.threadId }, sandbox: sandbox() });
    // Ветка — новый поток, как у Codex.
    case "thread/fork": {
      const crash = script.find((rule) => rule.exitOnFork)?.exitOnFork;
      if (crash && existsSync(crash)) { unlinkSync(crash); process.exit(4); }
      return reply({ thread: { id: threadIdOf(nextThread++) }, sandbox: sandbox() });
    }
    case "turn/start": {
      exitOn("exitOnTurnStart", 6);
      if (script.some((rule) => rule.hangTurnStart && textOf(message.params?.input).includes(rule.match))) return;
      const turnId = `turn-${nextTurn++}`;
      reply({ turn: { id: turnId } });
      void runTurn(message.params.threadId, turnId, message.params.input);
      return;
    }
    default: return reply({});
  }
});
lines.on("close", () => process.exit(0));
