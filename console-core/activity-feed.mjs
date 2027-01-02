// Лента «Что происходит» агента для панели (GET /api/agents/<id>/activity): ходы, шаги внутри
// хода, сообщения туда и обратно, сбои и лимит — короткими строками на языке панели.
//
// Источники — то, что агент и так пишет на диск, ничего нового не записывается:
//   - транскрипт сессии Claude Code (projects/<папка>/<id>.jsonl): ходы, инструменты, сбои API;
//     у агента «сессия на чат» — транскрипт сессии каждого чата (console-core/chat-transcript.mjs);
//   - rollout потока Codex (~/.codex/sessions/…/rollout-…-<поток>.jsonl): ходы и команды;
//   - launch.log агента Codex: ошибки моста и хода (лимит, разлогин), запуски;
//   - лента чатов chat-log/<чат>.jsonl (console-core/chat-log.mjs): что пришло от человека и что
//     ему ушло — ровно как он видит, у обоих движков.
// Читается только хвост каждого файла, дальше — то, что дописано после курсора. Курсор —
// непрозрачная строка: по каждому источнику байт, до которого лента уже отдана, и разбор хода
// (какой ход идёт, в каком чате). Файл источника сменился (новый поток, чат начат заново) или
// стал короче курсора — reset: true и свежий хвост.
//
// Текст модели и людей идёт как есть (обрезанный); всё, что пишет сама панель, — ключами
// activity.* в locales/<язык>/web.json.

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { codexSessionRoots, findCodexRolloutFile, findCodexThreadRollout } from "./agent-status.mjs";
import { chatSessionId, routerChats } from "./chat-transcript.mjs";
import { chatLogRoot, CHAT_LOG_DIR } from "./chat-log.mjs";
import { codexLoginRefusal } from "./codex-login.mjs";
import { engineOf } from "./engines.mjs";
import { stripBom } from "./fsutil.mjs";
import { isServiceText } from "./service-text.mjs";
import { findSessionTranscript } from "./transcript-activity.mjs";
import { limitText, parseUsageLimit } from "./usage-limit.mjs";

export const ACTIVITY_TAIL = 100;          // записей в первом ответе
export const ACTIVITY_MAX = 300;           // записей в одном ответе вообще
export const SOURCE_TAIL_BYTES = 256 * 1024;
export const CHATLOG_TAIL_BYTES = 64 * 1024;
export const SOURCE_STEP_BYTES = 2 * 1024 * 1024; // дописано больше — читаем снова хвост
const MAX_CHATLOG_FILES = 12;
const MAX_CHAT_SESSIONS = 8;
const MESSAGE_CHARS = 200;
const STEP_CHARS = 120;
const CURSOR_MAX = 8192;

const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
const clip = (text, max) => {
  const s = oneLine(text);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
// Имя файла из пути любой системы: на Linux и macOS basename не делит по обратной черте,
// а в шагах бывают и виндовые пути (Codex на Windows, команда Get-Content).
const fileName = (path) => String(path ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || String(path ?? "");
const isoOf = (value) => {
  const ms = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

/** Ключ чата по id Telegram: личка — dm-<id>, группа — grp-<id без минуса> (telegram-gate.mjs). */
export function chatKeyOfId(chatId) {
  const id = String(chatId ?? "");
  if (!/^-?\d{1,20}$/.test(id)) return null;
  return id.startsWith("-") ? `grp-${id.slice(1)}` : `dm-${id}`;
}

// --- чтение файла кусками ---------------------------------------------------------------

/**
 * Строки файла после байта after: [{text, offset}], next — байт после последней целой
 * строки. Без after — хвост tailBytes; after за концом файла или дальше stepBytes позади —
 * тоже хвост и reset: true.
 */
export function readLinesAfter(file, after = null, { tailBytes = SOURCE_TAIL_BYTES, stepBytes = SOURCE_STEP_BYTES } = {}) {
  let fd;
  try { fd = openSync(file, "r"); } catch { return { lines: [], next: 0, reset: after !== null, missing: true }; }
  try {
    const size = fstatSync(fd).size;
    let start = Number.isSafeInteger(after) && after >= 0 && after <= size ? after : null;
    let reset = after !== null && start === null;
    if (start === null || size - start > stepBytes) {
      if (start !== null) reset = true;
      start = Math.max(0, size - tailBytes);
    }
    const buffer = Buffer.alloc(size - start);
    if (buffer.length) readSync(fd, buffer, 0, buffer.length, start);
    let from = 0;
    // Хвост с середины файла: первая строка оборвана.
    if (start > 0 && (after === null || reset || start !== after)) from = buffer.indexOf(0x0a) + 1;
    const end = buffer.lastIndexOf(0x0a) + 1; // последняя строка может дописываться
    const lines = [];
    for (let pos = from; pos < end;) {
      let nl = buffer.indexOf(0x0a, pos);
      if (nl < 0 || nl >= end) nl = end - 1;
      const text = buffer.subarray(pos, nl).toString("utf8").replace(/\r$/, "");
      if (text.trim()) lines.push({ text: stripBom(text), offset: start + pos });
      pos = nl + 1;
    }
    return { lines, next: start + Math.max(end, from), reset };
  } finally { closeSync(fd); }
}

// --- кто начал ход ---------------------------------------------------------------------

// Тексты, которыми панель будит агента, всегда по-русски (timers.mjs, agent-mail.mjs) — по
// ним и узнаётся, что начало ход.
const TIMER_RE = /\[Таймер панели агентов\] Сработа(?:л таймер|ли таймеры:?) «([^»]{1,120})»/;
const MAIL_RE = /\[Сообщение от агента панели\] Пишет «([^»]{1,120})»/;
// Имя — в «» (с 27.12.2026, quotedName в telegram-gate.mjs) или, у потоков прежних версий, без них.
// Строка — с начала любой строки: в группе перед ней блок контекста. Подделку в тексте человека
// мост помечает «[цитата: …» (neutralizeHeaders), она сюда не подходит.
const CODEX_SENDER_RE = /^\s*\[пишет (?:(?:«([^«»]{1,64})»|(.{1,64}?)), )?id \d{1,20}(?:, (?:не )?владелец)?\]/m;
const CHANNEL_RE = /<channel\b([^>]*)>/;
const attr = (attrs, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? "";

/** Что начало ход: { text, chat } на языке t. */
export function turnTrigger(text, t) {
  const s = String(text ?? "");
  const channel = CHANNEL_RE.exec(s);
  if (channel) {
    const user = attr(channel[1], "user");
    return { text: user ? t("activity.turn.from", { name: clip(user, 64) }) : t("activity.turn.message"), chat: chatKeyOfId(attr(channel[1], "chat_id")) };
  }
  let m = TIMER_RE.exec(s);
  if (m) return { text: t("activity.turn.timer", { name: m[1] }), chat: null };
  m = MAIL_RE.exec(s);
  if (m) return { text: t("activity.turn.mail", { name: m[1] }), chat: null };
  m = CODEX_SENDER_RE.exec(s);
  if (m) return { text: m[1] ?? m[2] ? t("activity.turn.from", { name: m[1] ?? m[2] }) : t("activity.turn.message"), chat: null };
  const body = clip(s, 80);
  return { text: body ? t("activity.turn.task", { text: body }) : t("activity.turn.message"), chat: null };
}

// --- шаг: что делает инструмент --------------------------------------------------------

const shortTool = (name) => String(name ?? "").split("__").filter(Boolean).at(-1) ?? "";
// Ответ и реакция в Telegram — это «out» из ленты чата, а не шаг: дважды не показываем.
const TELEGRAM_TOOLS = new Set(["reply", "react", "edit_message", "send_poll", "stop_poll"]);
const READ_TOOLS = new Set(["Read", "NotebookRead", "view_image", "read_file"]);
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit", "apply_patch", "write_file"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell", "shell", "shell_command", "exec_command", "local_shell", "container.exec", "unified_exec"]);

/** Команда оболочки одной строкой: ["bash","-lc","ls"] → «ls». */
function shellCommand(command) {
  if (Array.isArray(command)) {
    const parts = command.map(String);
    const flag = parts.findIndex((p) => /^-(?:l?c|Command|EncodedCommand)$/i.test(p));
    return flag >= 0 && parts[flag + 1] ? parts.slice(flag + 1).join(" ") : parts.join(" ");
  }
  return String(command ?? "");
}

/** Команда, которая только читает файл (cat, Get-Content, sed -n …) — файл; иначе null. */
function readsFile(command) {
  const m = /^\s*(?:cat|type|Get-Content|gc|head|tail|less|more|nl|bat|sed\s+-n\s+\S+)\s+(?:-{1,2}[\w-]+(?:\s+\d+)?\s+)*["']?([^\s"'|;&<>]+)["']?\s*$/i.exec(command);
  return m ? m[1] : null;
}

/** Шаг инструмента одной строкой на языке t; null — не шаг (ответ в Telegram, пустое). */
export function stepText(name, input, t) {
  const tool = shortTool(name);
  const args = input && typeof input === "object" ? input : {};
  if (TELEGRAM_TOOLS.has(tool)) return null;
  if (READ_TOOLS.has(tool)) return t("activity.step.read", { file: fileName(args.file_path ?? args.path ?? args.notebook_path ?? "") });
  if (EDIT_TOOLS.has(tool)) {
    const patched = typeof input === "string" ? /\*\*\* (?:Update|Add|Delete) File: (.+)/.exec(input)?.[1] : null;
    const file = patched ?? args.file_path ?? args.path ?? args.notebook_path ?? "";
    return file ? t("activity.step.edit", { file: fileName(file.trim()) }) : t("activity.step.edit_some");
  }
  if (SHELL_TOOLS.has(tool)) {
    const command = oneLine(shellCommand(args.command ?? args.cmd ?? args.script ?? ""));
    const file = readsFile(command);
    if (file) return t("activity.step.read", { file: fileName(file) });
    return t("activity.step.command", { command: clip(command, STEP_CHARS) });
  }
  if (tool === "Grep" || tool === "Glob" || tool === "grep_files" || tool === "list_dir") return t("activity.step.search", { query: clip(args.pattern ?? args.query ?? args.path ?? "", STEP_CHARS) });
  if (tool === "WebFetch") return t("activity.step.web", { url: clip(args.url ?? "", STEP_CHARS) });
  if (tool === "WebSearch" || tool === "web_search") return t("activity.step.web_search", { query: clip(args.query ?? "", STEP_CHARS) });
  if (tool === "Task" || tool === "Agent") return t("activity.step.agent", { task: clip(args.description ?? args.prompt ?? "", STEP_CHARS) });
  if (tool === "TodoWrite" || tool === "update_plan") return t("activity.step.plan");
  if (!tool) return null;
  return t("activity.step.tool", { name: clip(tool, 60) });
}

function jsonArgs(raw) {
  if (raw && typeof raw === "object") return raw;
  try { return JSON.parse(String(raw ?? "")); } catch { return String(raw ?? ""); }
}

// --- разбор источников -------------------------------------------------------------------

/** Сбой отказа модели: лимит — kind limit со сроком, иначе — error с текстом как есть. */
function failureEntry(text, at, engine, t, lang) {
  const limit = parseUsageLimit(text, { at: Date.parse(at) || Date.now() });
  if (limit) return { kind: "limit", text: limitText(t, { engine, until: limit.until }, { lang }) };
  const body = clip(text, MESSAGE_CHARS);
  // engine здесь — формат разобранной записи (транскрипт Claude или rollout Codex), а не агент.
  return { kind: "error", text: body ? t(engine === "codex" ? "activity.error.codex" : "activity.error.api", { text: body }) : t("activity.error.unknown") };
}

const textBlocks = (content) => (typeof content === "string" ? content
  : Array.isArray(content) ? content.filter((b) => b && ["text", "input_text", "output_text"].includes(b.type)).map((b) => String(b.text ?? "")).join("\n") : "");

/**
 * Транскрипт Claude Code → записи. ctx — {t: id хода, c: чат хода}; fixedChat — чат сессии
 * у агента «сессия на чат» (все его записи — этого чата).
 */
export function claudeEntries(lines, ctx, { t, lang = "ru", id, fixedChat = null }) {
  const out = [];
  for (const { text, offset } of lines) {
    let rec;
    try { rec = JSON.parse(text); } catch { continue; }
    const time = isoOf(rec?.timestamp);
    if (!time) continue;
    const push = (entry, n = 0) => out.push({ id: `${id}-${offset}-${n}`, time, turn: ctx.t ?? null, ...entry, chat: fixedChat ?? entry.chat ?? ctx.c ?? null });
    const content = rec.message?.content;
    if (rec.type === "user") {
      if (rec.isMeta) continue;
      const body = textBlocks(content);
      if (!body.trim()) continue; // итог инструмента — не ход
      const trigger = turnTrigger(body, t);
      ctx.t = `${id}-${offset}`;
      ctx.c = fixedChat ?? trigger.chat ?? null;
      push({ kind: "turn", text: trigger.text, chat: ctx.c });
    } else if (rec.type === "assistant") {
      if (rec.isApiErrorMessage) { push(failureEntry(textBlocks(content), time, "claude", t, lang)); continue; }
      (Array.isArray(content) ? content : []).forEach((block, n) => {
        if (block?.type !== "tool_use") return;
        const step = stepText(block.name, block.input, t);
        if (step) push({ kind: "step", text: step }, n);
      });
    } else if (rec.type === "system" && rec.subtype === "compact_boundary") {
      push({ kind: "system", text: t("activity.system.compacted") });
    }
  }
  return out;
}

/**
 * Rollout потока Codex → записи. ctx — {t: id хода, e: 1 — ходы по event_msg user_message};
 * fixedChat — чат потока у агента «сессия на чат» (все его записи — этого чата).
 */
export function codexEntries(lines, ctx, { t, lang = "ru", id, fixedChat = null }) {
  const out = [];
  const records = [];
  for (const line of lines) {
    try { records.push({ rec: JSON.parse(line.text), offset: line.offset }); } catch { /* оборванная строка */ }
  }
  // Ввод человека rollout пишет дважды: response_item (с вставками обвязки) и event_msg
  // user_message (ровно сообщение). Есть второй — ход считается по нему.
  if (records.some(({ rec }) => rec?.type === "event_msg" && rec.payload?.type === "user_message")) ctx.e = 1;
  for (const { rec, offset } of records) {
    const time = isoOf(rec?.timestamp);
    if (!time) continue;
    const p = rec.payload ?? {};
    const push = (entry) => out.push({ id: `${id}-${offset}`, time, chat: fixedChat, turn: ctx.t ?? null, ...entry });
    const startTurn = (body) => {
      ctx.t = `${id}-${offset}`;
      push({ kind: "turn", text: turnTrigger(body, t).text });
    };
    if (rec.type === "event_msg") {
      if (p.type === "user_message") startTurn(p.message);
      else if (p.type === "error") push(failureEntry(p.message, time, "codex", t, lang));
      else if (p.type === "turn_aborted") push({ kind: "system", text: t("activity.system.aborted") });
    } else if (rec.type === "response_item") {
      if (p.type === "message" && p.role === "user" && !ctx.e) {
        const body = textBlocks(p.content);
        // Вставки обвязки (<environment_context>, <user_instructions>) — не ход.
        if (body.trim() && !body.trimStart().startsWith("<")) startTurn(body);
      } else if (p.type === "function_call" || p.type === "custom_tool_call") {
        const step = stepText(p.name, p.type === "custom_tool_call" ? p.input : jsonArgs(p.arguments), t);
        if (step) push({ kind: "step", text: step });
      } else if (p.type === "local_shell_call") {
        const step = stepText("local_shell", { command: p.action?.command }, t);
        if (step) push({ kind: "step", text: step });
      } else if (p.type === "web_search_call") {
        push({ kind: "step", text: t("activity.step.web_search", { query: clip(p.action?.query ?? "", STEP_CHARS) }) });
      }
    }
  }
  return out;
}

/** Локальное время строки лаунчера «[2026-12-27T13:58:00]» (без пояса — пояс машины). */
const launchTime = (stamp) => isoOf(/[zZ]|[+-]\d\d:\d\d$/.test(stamp) ? stamp : new Date(stamp).getTime());

/** launch.log агента Codex → сбои моста и запуски. Повтор того же сбоя подряд — одной строкой. */
export function codexLogEntries(lines, ctx, { t, lang = "ru", id }) {
  const out = [];
  for (const { text, offset } of lines) {
    const m = /^\[(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d\d:\d\d)?)\]\s*(?:(error|warn|info):\s*)?(.*)$/.exec(text);
    if (!m) continue;
    const time = launchTime(m[1]);
    if (!time) continue;
    const [, , level, body] = m;
    let entry = null;
    if (level === "error") {
      // Ход упал: «[Codex error] …», «[submit] …», «[delivery] …» — текст после метки.
      const tag = /^\[([^\]]{1,40})\]\s*(.*)$/.exec(body);
      const message = tag ? tag[2] : body;
      if (tag && ["auth", "state", "usage"].includes(tag[1])) continue; // свои пояснения моста
      const refusal = codexLoginRefusal(message);
      if (refusal) entry = { kind: "error", text: t(refusal === "restart" ? "activity.error.login_restart" : "activity.error.login", { service: "ChatGPT" }) };
      else if (tag?.[1] === "delivery") entry = { kind: "error", text: t("activity.error.delivery", { text: clip(message, MESSAGE_CHARS) }) };
      else entry = failureEntry(message, time, "codex", t, lang);
    } else if (!level) {
      if (/^launcher start\b/.test(body)) entry = { kind: "system", text: t("activity.system.started") };
      else if (/^bridge exited with code (-?\d+)/.test(body)) entry = { kind: "system", text: t("activity.system.exited", { code: /code (-?\d+)/.exec(body)[1] }) };
      else if (body.trim()) entry = { kind: "system", text: clip(body, MESSAGE_CHARS) };
    }
    if (!entry) continue;
    const sig = `${entry.kind}|${entry.text}`;
    if (ctx.s === sig && Date.parse(time) - (ctx.a ?? 0) < 120_000) continue;
    ctx.s = sig;
    ctx.a = Date.parse(time);
    out.push({ id: `${id}-${offset}`, time, chat: null, turn: null, ...entry });
  }
  return out;
}

const MEDIA_KINDS = new Set(["photo", "video", "video_note", "animation", "document", "voice", "audio", "sticker"]);

/** Лента чата (chat-log) → входящие и ответы. Служебное панели («⚙️ Панель:») — system. */
export function chatLogEntries(lines, ctx, { t, id, chat }) {
  const out = [];
  for (const { text, offset } of lines) {
    let rec;
    try { rec = JSON.parse(text); } catch { continue; }
    if (!Number.isFinite(rec?.id) || rec.event) continue; // правки, удаления, реакции — не сообщения
    const time = isoOf(rec.at);
    if (!time) continue;
    const media = MEDIA_KINDS.has(rec.media?.kind) ? t(`activity.media.${rec.media.kind}`) : "";
    const body = [media && `[${media}]`, clip(rec.text ?? rec.speech ?? "", MESSAGE_CHARS)].filter(Boolean).join(" ");
    const service = rec.mine && isServiceText(rec.text);
    out.push({ id: `${id}-${offset}`, time, kind: service ? "system" : rec.mine ? "out" : "in", text: body || t("activity.message.empty"), chat, turn: null });
  }
  return out;
}

// --- источники агента ----------------------------------------------------------------------

const sourceId = (type, file) => `${type}${createHash("sha1").update(String(file)).digest("hex").slice(0, 10)}`;

/** Ленты чатов агента: самые свежие файлы chat-log, или один чат. */
export function chatLogSources(dir, { chat = null } = {}) {
  if (!existsSync(dir)) return [];
  let files = readdirSync(dir).filter((f) => /^-?\d{1,20}\.jsonl$/.test(f)).map((f) => ({ file: join(dir, f), chat: chatKeyOfId(f.slice(0, -6)) }));
  if (chat) files = files.filter((f) => f.chat === chat);
  const mtime = (f) => { try { return statSync(f).mtimeMs; } catch { return 0; } };
  files.sort((a, b) => mtime(b.file) - mtime(a.file));
  return files.slice(0, MAX_CHATLOG_FILES).map(({ file, chat: key }) => ({ id: sourceId("m", file), type: "chatlog", file, chat: key }));
}

export const transcriptSource = (file, { fixedChat = null } = {}) => ({ id: sourceId("c", file), type: "claude", file, fixedChat });
export const rolloutSource = (file, { fixedChat = null } = {}) => ({ id: sourceId("x", file), type: "codex", file, fixedChat });
export const codexLogSource = (file) => ({ id: sourceId("l", file), type: "codexlog", file });
export { MAX_CHAT_SESSIONS };

// --- курсор и сборка --------------------------------------------------------------------

/** last — последняя отданная запись {kind, text}: «сейчас» знает её и в ответе без новых записей. */
export function encodeCursor(state, last = null) {
  return Buffer.from(JSON.stringify({ v: 1, s: state, ...(last ? { l: [last.kind, last.text] } : {}) }), "utf8").toString("base64url");
}

/** Последняя запись из курсора: {kind, text} или null. */
export function cursorLast(cursor) {
  try {
    const l = JSON.parse(Buffer.from(String(cursor ?? ""), "base64url").toString("utf8"))?.l;
    return Array.isArray(l) && typeof l[0] === "string" && typeof l[1] === "string" ? { kind: l[0], text: l[1].slice(0, 400) } : null;
  } catch { return null; }
}

/** Курсор → {id: [байт, разбор]}; чужой, битый или слишком длинный — null (значит, с конца). */
export function decodeCursor(cursor) {
  const raw = String(cursor ?? "");
  if (!raw || raw.length > CURSOR_MAX || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (parsed?.v !== 1 || !parsed.s || typeof parsed.s !== "object" || Array.isArray(parsed.s)) return null;
    const out = {};
    for (const [id, value] of Object.entries(parsed.s)) {
      if (!/^[a-z][0-9a-f]{10}$/.test(id) || !Array.isArray(value) || !Number.isSafeInteger(value[0]) || value[0] < 0) return null;
      out[id] = [value[0], value[1] && typeof value[1] === "object" && !Array.isArray(value[1]) ? value[1] : {}];
    }
    return out;
  } catch { return null; }
}

function parseSource(source, lines, ctx, opts) {
  if (source.type === "claude") return claudeEntries(lines, ctx, { ...opts, id: source.id, fixedChat: source.fixedChat });
  if (source.type === "codex") return codexEntries(lines, ctx, { ...opts, id: source.id, fixedChat: source.fixedChat ?? null });
  if (source.type === "codexlog") return codexLogEntries(lines, ctx, { ...opts, id: source.id });
  return chatLogEntries(lines, ctx, { ...opts, id: source.id, chat: source.chat });
}

/** Журналы, чья прежняя часть — рядом, в .1 (log-file.mjs): только что начатая — ещё не вся лента. */
const ROTATED = new Set(["codexlog", "chatlog"]);
const tailBytesOf = (source) => (source.type === "chatlog" ? CHATLOG_TAIL_BYTES : SOURCE_TAIL_BYTES);

/**
 * Лента по источникам: { cursor, reset, entries, last } (last — для activityNow, наружу не идёт). after — курсор прошлого ответа; chat —
 * только записи этого чата. Источник из курсора пропал или файл стал короче — reset и хвост.
 */
export function buildActivity({ sources, after = null, chat = null, t, lang = "ru", tail = ACTIVITY_TAIL }) {
  const prev = after ? decodeCursor(after) : null;
  const read = (fresh) => {
    const state = {};
    let entries = [];
    let reset = false;
    for (const source of sources) {
      const known = fresh ? null : prev?.[source.id] ?? null;
      const ctx = known ? { ...known[1] } : {};
      const chunk = readLinesAfter(source.file, known ? known[0] : null, { tailBytes: tailBytesOf(source) });
      if (chunk.missing) continue;
      if (chunk.reset) reset = true;
      const context = chunk.reset ? {} : ctx;
      const room = known && !chunk.reset ? 0 : tailBytesOf(source) - chunk.next;
      const before = room > 0 && ROTATED.has(source.type) ? readLinesAfter(`${source.file}.1`, null, { tailBytes: room }).lines : [];
      const parsed = [...parseSource({ ...source, id: `${source.id}p` }, before, context, { t, lang }), ...parseSource(source, chunk.lines, context, { t, lang })];
      entries = entries.concat(parsed.map((e, i) => ({ ...e, order: i })));
      state[source.id] = [chunk.next, context];
    }
    return { state, entries, reset };
  };
  // Пропал транскрипт или rollout (новый поток, чат начат заново) — лента с начала. Лента
  // чата просто могла уйти из дюжины свежих: это не повод сбрасывать.
  const vanished = prev && Object.keys(prev).some((id) => !id.startsWith("m") && !sources.some((s) => s.id === id && existsSync(s.file)));
  let result = read(!prev || vanished);
  let reset = !prev || vanished;
  if (!reset && result.reset) { result = read(true); reset = true; }
  let entries = result.entries;
  if (chat) entries = entries.filter((e) => e.chat === chat);
  entries.sort((a, b) => a.time.localeCompare(b.time) || a.order - b.order);
  entries = entries.slice(-(reset ? tail : ACTIVITY_MAX)).map(({ id, time, kind, text, chat: key, turn }) => ({ id, time, kind, text, chat: key ?? null, turn: turn ?? null }));
  const last = entries.at(-1) ?? (reset ? null : cursorLast(after));
  return { cursor: encodeCursor(result.state, last), reset: Boolean(reset && after), entries, last };
}

// --- «сейчас» ---------------------------------------------------------------------------

const SLEEPING = new Set(["sleeping", "sleep-probe-failed"]);

/**
 * Что агент делает сейчас — одной строкой. entry — его строка снимка супервизора
 * (agent-status.mjs, null — супервизор молчит), states — каталог с переводом, last — последняя
 * запись ленты. chat — у агента «сессия на чат» состояние этого чата. hint — что делать, когда
 * об этом агенте известно точнее, чем говорит каталог (сменили аккаунт ChatGPT).
 */
export function activityNow({ entry, states, last = null, chat = null, hint = "", t }) {
  if (!entry) return { kind: null, text: "", since: null };
  const chatRow = chat && Array.isArray(entry.chats) ? entry.chats.find((c) => c.key === chat) : null;
  const code = chatRow?.state ?? entry.state;
  const state = states.find((s) => s.code === code);
  const since = chatRow ? null : entry.since ?? null;
  const label = state?.label ?? String(code ?? "");
  if (code === "limit") return { kind: "limit", text: entry.limit?.message || state?.hint || label, since };
  if (code === "working") {
    const doing = last && ["turn", "step"].includes(last.kind) ? last.text : t("activity.now.working");
    return { kind: "working", text: doing, since };
  }
  if (code === "idle" || code === "online") return { kind: "idle", text: t("activity.now.idle"), since };
  if (SLEEPING.has(code) && !state?.fix) return { kind: "sleeping", text: t("activity.now.sleeping"), since };
  if (state?.fix) return { kind: "error", text: `${label}: ${hint || state.hint}`, since };
  return { kind: null, text: label, since };
}

/** Последний id сессии Claude агента общего режима (session.id каталога) или null. */
export function sharedSessionId(stateDir) {
  try {
    const id = readFileSync(join(stateDir, "session.id"), "utf8").trim().toLowerCase();
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : null;
  } catch { return null; }
}

/**
 * Источники ленты агента реестра. engine — claude или codex; perChat — режим «сессия на чат»;
 * stateDir — каталог агента (paths.mjs, stateDirOf); projectsRoot — projects Claude Code.
 */
export function agentActivitySources({ engine, stateDir, perChat = false, chat = null, projectsRoot, env = process.env }) {
  const sources = [];
  // Где лента: у агентов под мостом Codex — его rollout и launch.log, у Claude — транскрипты.
  if (engineOf(engine).harness === "codex") {
    if (perChat) {
      // «Сессия на чат» у моста Codex: rollout потока каждого чата (state/chats/<ключ>/thread.json).
      const keys = chat ? [chat] : routerChats(stateDir, { engine }).slice(0, MAX_CHAT_SESSIONS).map((c) => c.key);
      for (const key of keys) {
        const file = findCodexThreadRollout(chatSessionId(stateDir, key, { engine }), codexSessionRoots(stateDir, env));
        if (file) sources.push(rolloutSource(file, { fixedChat: key }));
      }
    } else {
      const rollout = findCodexRolloutFile(stateDir, env);
      if (rollout) sources.push(rolloutSource(rollout));
    }
    sources.push(codexLogSource(join(stateDir, "launch.log")));
  } else if (perChat) {
    const keys = chat ? [chat] : routerChats(stateDir, { engine }).slice(0, MAX_CHAT_SESSIONS).map((c) => c.key);
    for (const key of keys) {
      const session = chatSessionId(stateDir, key, { engine });
      const file = findSessionTranscript(projectsRoot, session);
      if (file) sources.push(transcriptSource(file, { fixedChat: key }));
    }
  } else {
    const file = findSessionTranscript(projectsRoot, sharedSessionId(stateDir));
    if (file) sources.push(transcriptSource(file));
  }
  sources.push(...chatLogSources(join(chatLogRoot(engine, stateDir), CHAT_LOG_DIR), { chat }));
  return sources;
}
