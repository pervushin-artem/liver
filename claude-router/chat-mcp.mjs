// MCP-сервер инструментов сессии чата: reply, react, edit_message, download_attachment,
// chat_history, make_pdf, send_poll, stop_poll и скрытый permission (--permission-prompt-tool).
//
// У инструментов НЕТ параметра chat_id. Чат определяется не тем, что напишет модель, а
// каналом: этот процесс поднят сессией одного чата, получает от роутера секрет этой сессии
// (переменная окружения из mcp.json чата) и каждым вызовом идёт в named pipe роутера.
// Роутер по секрету знает чат и выполняет вызов только в нём. Лишние поля аргументов
// (в том числе подставленный chat_id) роутер не читает вовсе.
//
// Сам процесс ничего не решает и токена не знает: он только переносит вызов.
// Протокол MCP — вручную, как у codex-bridge/schedule-mcp.mjs. STDOUT — только протокол.

import { createConnection } from "node:net";
import { createInterface } from "node:readline";

import { CHAT_HISTORY_DESCRIPTION, CHAT_HISTORY_PROPERTIES } from "../console-core/chat-log.mjs";
import { ALWAYS_LOAD_TOOLS } from "../console-core/plugin-reply-patch.mjs";
import { POLL_DESCRIPTION, POLL_PROPERTIES, STOP_POLL_DESCRIPTION } from "../console-core/telegram-poll.mjs";
import { OWNER_TOOL_DEFS } from "./owner-history.mjs";
import { COMPUTER_TOOL_DEFS, COMPUTER_TOOLS, LEASE_TOOLS, createComputer, platformDriver } from "./computer.mjs";
import { computerLease } from "../console-core/computer-lease.mjs";

const PIPE = process.env.CHAT_ROUTER_PIPE;
const SECRET = process.env.CHAT_SESSION_SECRET;
if (!PIPE || !SECRET) {
  console.error("[chat-mcp] нет CHAT_ROUTER_PIPE/CHAT_SESSION_SECRET — поднимается только роутером чатов");
  process.exit(1);
}

// Продолженный разговор видит описания инструментов такими, какими они были при его начале;
// указания сервера приходят заново при каждом подключении — новое говорится и здесь.
const INSTRUCTIONS = 'Кружок (видеосообщение): reply с video: "note" и роликом в files — панель обрежет его до квадрата и перекодирует; до 60 секунд, text можно пустой. Работает, даже если в описании reply значения note не видно.';
const FORMAT = { type: "string", enum: ["text", "markdownv2"], description: "text (по умолчанию) или markdownv2 — тогда спецсимволы экранирует вызывающий" };
const TOOLS = [
  {
    name: "reply",
    description: "Ответить в этот чат Telegram. Только так собеседник видит ответ: обычный текст хода в чат не уходит. reply_to — message_id из входящего <chat-message>, если нужно ответить на конкретное сообщение. files — абсолютные пути файлов (картинки уходят фото, .gif — анимацией, видео — как выберешь в video, остальное документами, до 50 МБ). С файлами текст до 1024 знаков уходит подписью к первому файлу — одним сообщением. Несколько картинок, у каждой своё пояснение: по reply на картинку, общий вывод потом. Серию картинок с общим пояснением (варианты, обложки) клади в files одним reply: картинки подряд уходят альбомом, до 10 в одном сообщении, — не склеивай их в коллаж.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        reply_to: { type: "string", description: "message_id сообщения этого чата" },
        files: { type: "array", items: { type: "string" } },
        video: { type: "string", enum: ["video", "file", "both", "note"], description: "Как слать .mp4/.m4v/.mov — выбирай каждый раз по тому, что нужно человеку: video — видео с плеером прямо в чате (ролик посмотреть, превью, результат); file — документ для скачивания (исходник для работы, файл передать); both — видео и следом тот же файл в исходном качестве (посмотреть сейчас и сохранить оригинал); note — кружок (видеосообщение): панель сама обрежет ролик до квадрата по центру и перекодирует, годится и ролик, который прислал человек. Кружок — до 60 секунд; длиннее — вырежи кусок или раздели на части. Подписи у кружка нет, text уйдёт отдельным сообщением; можно пустой." },
        format: FORMAT,
      },
      required: ["text"],
    },
  },
  {
    name: "react",
    description: "Поставить реакцию на сообщение этого чата. Telegram принимает только свой набор эмодзи (👍 👎 ❤ 🔥 👀 🎉 и т. п.).",
    inputSchema: { type: "object", properties: { message_id: { type: "string" }, emoji: { type: "string" } }, required: ["message_id", "emoji"] },
  },
  {
    name: "edit_message",
    description: "Изменить сообщение, которое бот уже отправил в этот чат. Правка не даёт уведомления: когда долгая работа закончена, отправьте новый reply.",
    inputSchema: { type: "object", properties: { message_id: { type: "string" }, text: { type: "string" }, format: FORMAT }, required: ["message_id", "text"] },
  },
  {
    name: "download_attachment",
    description: "Скачать вложение сообщения этого чата (attachment_file_id из <chat-message>) в папку вложений чата. Возвращает путь для Read. Предел Telegram — 20 МБ.",
    inputSchema: { type: "object", properties: { file_id: { type: "string" } }, required: ["file_id"] },
  },
  { name: "chat_history", description: CHAT_HISTORY_DESCRIPTION, inputSchema: { type: "object", properties: CHAT_HISTORY_PROPERTIES } },
  {
    name: "make_pdf",
    description: "Собрать PDF из HTML-файла, который ты написал в папку файлов этого чата. Возвращает путь PDF — отправь его через reply(files). Печатает браузер: CSS работает, скрипты — нет; картинки и шрифты — только встроенные (data:), внешние и локальные ссылки не загрузятся.",
    inputSchema: { type: "object", properties: { html_file: { type: "string", description: "абсолютный путь .html в папке файлов чата" }, name: { type: "string", description: "имя PDF без пути, например otchet.pdf" } }, required: ["html_file"] },
  },
  { name: "send_poll", description: POLL_DESCRIPTION.replace("в чат или канал", "в этот чат"), inputSchema: { type: "object", properties: POLL_PROPERTIES, required: ["question", "options"] } },
  { name: "stop_poll", description: STOP_POLL_DESCRIPTION, inputSchema: { type: "object", properties: { message_id: { type: "string", description: "id опроса из ответа send_poll" } }, required: ["message_id"] } },
  {
    name: "run",
    description: "Запуск программ в чатах сейчас выключен: вызов вернёт отказ с объяснением.",
    inputSchema: { type: "object", properties: { command: { type: "string", description: "скрипт PowerShell; можно несколько строк" }, timeout_seconds: { type: "number", description: "по умолчанию 120" } }, required: ["command"] },
  },
  {
    name: "permission",
    description: "Запрос разрешения на действие. Вызывает Claude Code, не модель.",
    inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } }, required: ["tool_name", "input"] },
  },
];

// Инструменты владельца — только в его личке. Показывает их роутер переменной в mcp.json
// сессии; решает же, выполнять ли вызов, всё равно роутер по каналу, а не этот список.
if (process.env.CHAT_OWNER_TOOLS === "1") {
  TOOLS.push(...OWNER_TOOL_DEFS);
}

// Управление компьютером — только в личке владельца (CHAT_COMPUTER_TOOLS ставит роутер).
// Перед каждым действием роутер ещё раз подтверждает по каналу (computer_gate), а само
// действие выполняется здесь: снимки экрана не гоняются через канал.
let computer = null;
// Когда агент получил последнее сообщение владельца (по ответу роутера на computer_gate).
let ownerAt = null;
let stoppedNow = () => ask("computer_stopped", {});
if (process.env.CHAT_COMPUTER_TOOLS === "1") {
  TOOLS.push(...COMPUTER_TOOL_DEFS);
  const fake = process.env.AGENT_CONSOLE_TEST === "1" && process.env.CHAT_COMPUTER_DRIVER ? JSON.parse(process.env.CHAT_COMPUTER_DRIVER) : null;
  // Аренда — общая с другими агентами панели: компьютер один (console-core/computer-lease.mjs).
  const lease = computerLease();
  // Роутеру — настоящее время остановки (метка аренды), а не время вызова.
  stoppedNow = () => ask("computer_stopped", { at: (() => { try { return lease?.stoppedSince?.() ?? undefined; } catch { return undefined; } })() });
  computer = createComputer({ driver: platformDriver(fake ? { command: fake } : {}), lease, ownerAt: () => ownerAt,
    // Владелец забрал управление во время резерва (computer_reserve): роутер закрывает компьютер.
    onStopped: () => stoppedNow() });
  // Конец сессии — зажатые агентом клавиши отпустить (close); сигнал — тоже конец, а не обрыв.
  process.on("exit", () => computer.close());
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, () => process.exit(0));
}

// Сообщения владельца, пришедшие посреди хода, ждут в очереди роутера до его конца. Ответ
// каждого инструмента компьютера несёт их (computer_news, console-core/chat-news.mjs):
// агент читает их между действиями. Роутер не ответил — ответ без вставки.
async function withNews(text) {
  const news = await ask("computer_news", {});
  return news?.text ? `${text}\n\n${news.text}` : text;
}

// Инструменты чата — с полным описанием в каждом запросе, а не одним именем: иначе агент в
// длинном разговоре живёт с описанием, прочитанным когда-то (plugin-reply-patch.mjs).
// Остальные, тяжёлые (компьютер) и редкие, Claude Code подгружает по надобности.
for (const tool of TOOLS) if ([...ALWAYS_LOAD_TOOLS, "make_pdf", "send_poll", "stop_poll"].includes(tool.name)) tool._meta = { "anthropic/alwaysLoad": true };

// --- канал к роутеру ---------------------------------------------------------------
let socket = null;
let buffer = "";
let nextId = 1;
const waiting = new Map();

function connect() {
  return new Promise((resolveConnect, rejectConnect) => {
    const s = createConnection(PIPE);
    s.setEncoding("utf8");
    s.once("connect", () => {
      s.write(`${JSON.stringify({ hello: SECRET, pid: process.pid })}\n`);
      socket = s;
      resolveConnect();
    });
    s.once("error", rejectConnect);
    s.on("data", (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const w = waiting.get(msg.id);
        if (w) { waiting.delete(msg.id); w(msg); }
      }
    });
    s.on("close", () => {
      socket = null;
      for (const w of waiting.values()) w({ error: "роутер чатов недоступен" });
      waiting.clear();
    });
  });
}

async function ask(tool, args) {
  if (!socket) {
    try { await connect(); } catch { return { error: "роутер чатов недоступен" }; }
  }
  const id = nextId++;
  return new Promise((resolveAsk) => {
    waiting.set(id, resolveAsk);
    socket.write(`${JSON.stringify({ id, tool, args })}\n`);
  });
}

// --- MCP по stdio --------------------------------------------------------------------
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);

createInterface({ input: process.stdin }).on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "chat", version: "1.0.0" }, instructions: INSTRUCTIONS } });
  }
  if (msg.method === "tools/list") return send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    if (!TOOLS.some((t) => t.name === name)) return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `неизвестный инструмент ${name}` }], isError: true } });
    if (COMPUTER_TOOLS.includes(name)) {
      // Кто за компьютером и очередь — экрана не трогают: без подтверждения роутера, и
      // «новое сообщение владельца» (fresh) остаётся первому настоящему действию.
      const gate = LEASE_TOOLS.includes(name) ? {} : await ask("computer_gate", { tool: name });
      let result;
      try {
        if (gate.error) throw new Error(gate.error);
        if (Number.isFinite(gate.ownerAt)) ownerAt = gate.ownerAt;
        if (gate.text === "fresh") await computer.resume({ after: Number.isFinite(gate.ownerAt) ? gate.ownerAt : null });
        result = await computer.call(name, msg.params?.arguments ?? {});
      } catch (error) {
        if (error.stopped) await stoppedNow();
        return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: await withNews(`${name}: ${error.message}`) }], isError: true } });
      }
      const content = [...(result.image ? [{ type: "image", data: result.image.toString("base64"), mimeType: "image/png" }] : []), { type: "text", text: await withNews(result.text) }];
      return send({ jsonrpc: "2.0", id: msg.id, result: { content } });
    }
    const answer = await ask(name, msg.params?.arguments ?? {});
    // Без роутера разрешение не выдаётся никогда: молчание — это отказ, а не «да».
    if (name === "permission" && answer.error) {
      return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ behavior: "deny", message: answer.error }) }] } });
    }
    const text = answer.error ? `${name}: ${answer.error}` : String(answer.text ?? "");
    return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }], ...(answer.error ? { isError: true } : {}) } });
  }
  if (msg.id !== undefined && msg.method) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});

process.stdin.on("end", () => process.exit(0));
connect().catch(() => { /* роутер мог ещё не слушать; первый вызов переподключится */ });
