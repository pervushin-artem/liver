// MCP-сервер управления компьютером для общего режима (одна сессия агента на всех): те же
// инструменты, что у лички владельца в режиме «сессия на чат» (computer.mjs).
//
// Лаунчер (agents/claude/launch.ps1) подключает его, только если агенту может писать один
// владелец (console-core/computer-access.mjs): тогда любая просьба в сессии — его.
//
// Владелец забрал управление (Ctrl+Esc на Windows, движение мыши на Linux и macOS) — компьютер закрыт для агента до нового сообщения
// владельца. Здесь роутера нет, поэтому новое сообщение отмечает плагин Telegram (вставка
// панели, console-core/plugin-reply-patch.mjs): номер в файле owner-seq растёт с каждым
// сообщением владельца. Остановка запоминает номер, при котором случилась; номер вырос —
// можно снова. Файлы лежат в каталоге состояния агента, в папке computer: инструменты
// чтения и правки агенту туда закрыты. ПРЕДЕЛ: командой оболочки агент их переписать может —
// в общем режиме остановку держат запрет и памятка, а не отдельный процесс, как роутер.
//
// Сообщения владельца, пришедшие посреди работы за компьютером, Claude Code отдаст только после
// хода. Поэтому ответ каждого инструмента несёт новое из ленты его лички (chat-log.mjs; пишет
// её плагин после проверки доступа), ничего не забирая (console-core/chat-news.mjs). Чей чат —
// AGENT_CONSOLE_COMPUTER_OWNER от лаунчера: инструменты есть, только когда пишет один владелец.
//
// Протокол MCP — вручную, как у chat-mcp.mjs. STDOUT — только протокол.

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { COMPUTER_TOOL_DEFS, COMPUTER_TOOLS, LEASE_TOOLS, STOPPED_TEXT, computerInstructions, createComputer, platformDriver } from "./computer.mjs";
import { computerLease } from "../console-core/computer-lease.mjs";
import { chatLogFile } from "../console-core/chat-log.mjs";
import { chatNewsText, createChatLogNews, sessionDelivery, writeNewsShown } from "../console-core/chat-news.mjs";

const STATE = String(process.env.COMPUTER_STATE_DIR ?? "").trim();
if (!STATE) {
  console.error("[computer-mcp] нет COMPUTER_STATE_DIR — поднимается только лаунчером агента");
  process.exit(1);
}
const DIR = join(STATE, "computer");
const SEQ = join(DIR, "owner-seq");
const STOP = join(DIR, "stopped");
mkdirSync(DIR, { recursive: true });

const readNumber = (path) => { try { const n = Number(readFileSync(path, "utf8").trim()); return Number.isFinite(n) ? n : null; } catch { return null; } };
const ownerSeq = () => readNumber(SEQ) ?? 0;
// Когда владелец последний раз написал: плагин переписывает owner-seq с каждым его сообщением.
const ownerWroteAt = () => { try { return statSync(SEQ).mtimeMs; } catch { return null; } };

const fake = process.env.AGENT_CONSOLE_TEST === "1" && process.env.COMPUTER_DRIVER ? JSON.parse(process.env.COMPUTER_DRIVER) : null;
// Аренда — общая с другими агентами панели: компьютер один (console-core/computer-lease.mjs).
const computer = createComputer({ driver: platformDriver(fake ? { command: fake } : {}), lease: computerLease(), ownerAt: ownerWroteAt,
  // Владелец забрал управление во время резерва (computer_reserve), без вызова агента.
  onStopped: () => writeFileSync(STOP, String(ownerSeq())) });
// Конец сессии — зажатые агентом клавиши отпустить (close); сигнал — тоже конец, а не обрыв.
process.on("exit", () => computer.close());
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, () => process.exit(0));

let resumedAt = null;

// Лента лички владельца: нет владельца — вставок нет.
const OWNER = String(process.env.AGENT_CONSOLE_COMPUTER_OWNER ?? "").trim();
// В начале работы — и пришедшее посреди хода до первого вызова: чего нет в транскрипте сессии.
const delivered = sessionDelivery(STATE);
const news = createChatLogNews({ file: () => (OWNER ? chatLogFile(STATE, OWNER) : null), delivered: (id) => delivered(OWNER, id) });
/** Текст ответа инструмента name с новыми сообщениями чата (и отметка «прочитано» для плагина). */
function withNews(text, name) {
  let fresh = [];
  try { fresh = news.take(); } catch (error) { console.error(`[computer-mcp] лента чата не прочитана: ${error.message}`); }
  // computer_done — работа кончилась: пришедшее после него — вход следующего хода.
  if (name === "computer_done") news.end();
  if (!fresh.length) return text;
  try { writeNewsShown(STATE, OWNER, Math.max(...fresh.map((m) => m.id))); } catch (error) { console.error(`[computer-mcp] отметка прочитанного не записана: ${error.message}`); }
  return `${text}\n\n${chatNewsText(fresh)}`;
}

const INSTRUCTIONS = computerInstructions();

/** null — можно; иначе причина отказа. Новое сообщение владельца после остановки снимает её. */
async function gate() {
  const seq = ownerSeq();
  const stoppedAt = readNumber(STOP);
  if (stoppedAt !== null && seq <= stoppedAt) return STOPPED_TEXT;
  if (stoppedAt !== null) rmSync(STOP, { force: true });
  if (seq !== resumedAt) {
    resumedAt = seq;
    await computer.resume({ after: ownerWroteAt() });
  }
  return null;
}

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const fail = (id, text) => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } });

createInterface({ input: process.stdin }).on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "computer", version: "1.0.0" }, instructions: INSTRUCTIONS } });
  }
  if (msg.method === "tools/list") return send({ jsonrpc: "2.0", id: msg.id, result: { tools: COMPUTER_TOOL_DEFS } });
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    if (!COMPUTER_TOOLS.includes(name)) return fail(msg.id, `неизвестный инструмент ${name}`);
    let result;
    try {
      const refused = name === "computer_done" || LEASE_TOOLS.includes(name) ? null : await gate();
      if (refused) return fail(msg.id, `${name}: ${refused}`);
      result = await computer.call(name, msg.params?.arguments ?? {});
    } catch (error) {
      if (error.stopped) writeFileSync(STOP, String(ownerSeq()));
      return fail(msg.id, withNews(`${name}: ${error.message}`, name));
    }
    const content = [...(result.image ? [{ type: "image", data: result.image.toString("base64"), mimeType: "image/png" }] : []), { type: "text", text: withNews(result.text, name) }];
    return send({ jsonrpc: "2.0", id: msg.id, result: { content } });
  }
  if (msg.id !== undefined && msg.method) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});

process.stdin.on("end", () => process.exit(0));
