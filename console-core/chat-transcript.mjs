// Разговоры чатов агента в режиме «сессия на чат» — для окна панели (docs/ЧАТЫ.md,
// «Что видно в панели»). У такого агента в консоли только строка роутера: сами сессии —
// скрытые `claude -p` по одной на чат (claude-router/session-runner.mjs) или потоки Codex
// одного app-server (codex-bridge/bridge.mjs). Панель показывает список чатов
// (router/status.json) и разговор выбранного — тем, что движок сам пишет на диск: Claude Code —
// projects/<папка проекта>/<id сессии>.jsonl, Codex — rollout потока
// (sessions/<дата>/rollout-…-<поток>.jsonl). Роутер и мост для этого ничего не пишут: новых
// файлов с содержимым чатов нет.
//
// Только чтение. Ключ чата — шаблоном isChatKey и только из списка чатов агента; id
// сессии — шаблоном UUID: ни то, ни другое не выводит путь за пределы своих каталогов.

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { isChatKey } from "./telegram-gate.mjs";
import { chatsDirOf, knownEngine, routerStatusPath } from "./engines.mjs";
import { codexSessionRoots, findCodexThreadRollout } from "./agent-status.mjs";
import { claudeProjectKey } from "./isolation.mjs";
import { stripBom } from "./fsutil.mjs";

export const MAX_ENTRIES = 300;            // записей в одном ответе
export const TAIL_BYTES = 1024 * 1024;     // первый показ — конец разговора
export const STEP_BYTES = 2 * 1024 * 1024; // больше за один опрос не читается: дальше — снова конец
const TEXT_CHARS = 4000;
const SHORT_CHARS = 300;
const THINK_CHARS = 1500;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isCodex = (engine) => knownEngine(engine)?.harness === "codex";

const readJson = (file) => { try { return JSON.parse(stripBom(readFileSync(file, "utf8"))); } catch { return null; } };
const clip = (text, max) => {
  const s = String(text ?? "").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
};
const oneLine = (text, max) => clip(String(text ?? "").replace(/\s+/g, " "), max);

/**
 * Чаты агента: из status.json роутера и каталога chats (роутер остановлен — список тот же).
 * Личка владельца — первой, остальные — по последней активности. ownerUserId — id из 2FA:
 * им отмечается личка владельца, если работающий роутер ещё старый и поля owner не пишет.
 * engine — движок агента: где лежат роутер и чаты (console-core/engines.mjs).
 */
export function routerChats(stateDir, { ownerUserId = "", engine } = {}) {
  const status = readJson(routerStatusPath(stateDir, engine));
  const byKey = new Map();
  for (const c of Array.isArray(status?.chats) ? status.chats : []) {
    if (isChatKey(c?.key)) byKey.set(c.key, c);
  }
  const chatsDir = chatsDirOf(stateDir, engine);
  if (existsSync(chatsDir)) {
    for (const name of readdirSync(chatsDir)) if (isChatKey(name) && !byKey.has(name)) byKey.set(name, { key: name, state: "sleeping" });
  }
  const ownerKey = /^\d{1,20}$/.test(String(ownerUserId)) ? `dm-${ownerUserId}` : "";
  const rows = [...byKey.values()].map((c) => ({
    key: c.key,
    kind: c.key.startsWith("grp-") ? "group" : "dm",
    label: typeof c.label === "string" ? c.label.slice(0, 120) : "",
    state: typeof c.state === "string" ? c.state : "sleeping",
    queue: Number.isSafeInteger(c.queue) ? c.queue : 0,
    lastActivity: typeof c.lastActivity === "string" ? c.lastActivity : null,
    owner: c.owner === true || (ownerKey !== "" && c.key === ownerKey),
  }));
  rows.sort((a, b) => (b.owner - a.owner) || String(b.lastActivity ?? "").localeCompare(String(a.lastActivity ?? "")) || a.key.localeCompare(b.key));
  return rows;
}

/** id сессии чата: chats/<ключ>/session.id (у Codex — поток из thread.json), иначе — из status.json. */
export function chatSessionId(stateDir, key, { engine } = {}) {
  if (!isChatKey(key)) return null;
  if (isCodex(engine)) {
    const id = readJson(join(chatsDirOf(stateDir, engine, key), "thread.json"))?.threadId;
    if (SESSION_ID.test(String(id ?? ""))) return String(id).toLowerCase();
  }
  try {
    const id = readFileSync(join(chatsDirOf(stateDir, engine, key), "session.id"), "utf8").trim();
    if (SESSION_ID.test(id)) return id.toLowerCase();
  } catch { /* нет файла — смотрим статус */ }
  const status = readJson(routerStatusPath(stateDir, engine));
  const id = (Array.isArray(status?.chats) ? status.chats : []).find((c) => c?.key === key)?.sessionId;
  return SESSION_ID.test(String(id ?? "")) ? String(id).toLowerCase() : null;
}

/**
 * Файл разговора сессии. Сначала — папка проекта агента (ключ Claude Code по пути
 * cwd сессии), потом — любая папка projects: путь мог быть записан в другом виде
 * (регистр, ссылка), а Claude Code держит папки по-своему на каждой системе.
 */
export function findSessionTranscript(projectsRoot, sessionId, { workDirs = [] } = {}) {
  if (!SESSION_ID.test(String(sessionId ?? "")) || !existsSync(projectsRoot)) return null;
  const name = `${sessionId}.jsonl`;
  for (const dir of workDirs.filter(Boolean)) {
    const file = join(projectsRoot, claudeProjectKey(dir), name);
    if (existsSync(file)) return file;
  }
  for (const entry of readdirSync(projectsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(projectsRoot, entry.name, name);
    if (existsSync(file)) return file;
  }
  return null;
}

/**
 * Кусок разговора после байта after: только целые строки. Без after, с after за концом
 * файла (разговор начат заново) или слишком далеко позади — конец разговора и reset: true.
 */
export function readTranscriptChunk(file, after = null) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    let start = Number.isSafeInteger(after) && after >= 0 && after <= size ? after : null;
    let reset = false;
    if (start === null || size - start > STEP_BYTES) { start = Math.max(0, size - TAIL_BYTES); reset = true; }
    const buffer = Buffer.alloc(size - start);
    if (buffer.length) readSync(fd, buffer, 0, buffer.length, start);
    let from = 0;
    if (reset && start > 0) from = buffer.indexOf(0x0a) + 1; // первая строка куска оборвана
    const end = buffer.lastIndexOf(0x0a) + 1;                  // последняя может быть дописана позже
    const lines = end > from ? buffer.subarray(from, end).toString("utf8").split(/\r?\n/).filter(Boolean) : [];
    return { lines, cursor: start + Math.max(end, from), reset, size };
  } finally { closeSync(fd); }
}

/** Входящее сообщение роутера: <channel … user="имя" …>текст</channel> → «имя: текст». */
function inboundText(text) {
  return String(text ?? "")
    .replace(/<channel\b[^>]*?\buser="([^"]*)"[^>]*>/g, (_, user) => `${user}: `)
    .replace(/<\/?channel\b[^>]*>/g, "")
    .trim();
}

const shortName = (name) => String(name ?? "").split("__").filter(Boolean).at(-1) ?? "";

/** Что делает вызов инструмента — одной строкой: команда, файл, адрес или ввод целиком. */
function toolSummary(input) {
  if (!input || typeof input !== "object") return "";
  for (const field of ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt"]) {
    if (typeof input[field] === "string" && input[field].trim()) return oneLine(input[field], SHORT_CHARS);
  }
  try { return oneLine(JSON.stringify(input), SHORT_CHARS); } catch { return ""; }
}

function resultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b?.type === "text" ? b.text : b?.type === "image" ? "[image]" : "")).filter(Boolean).join(" ");
}

/**
 * Записи разговора для окна: { at, role, kind, text, name?, error? }.
 *   role — user (что получила сессия), assistant (что она делала), system;
 *   kind — text, reply (ответ в Telegram), tool (вызов инструмента), result (его итог,
 *          коротко), thinking, image, system, error.
 * Текст — данные, а не разметка: окно вставляет его как текст.
 */
export function transcriptEntries(lines) {
  const out = [];
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const at = typeof entry?.timestamp === "string" ? entry.timestamp : null;
    const content = entry?.message?.content;
    if (entry?.type === "user") {
      if (entry.isMeta) continue; // служебные вставки Claude Code, не сообщения
      const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
      for (const block of blocks) {
        if (block?.type === "text") {
          const text = inboundText(block.text);
          if (text) out.push({ at, role: "user", kind: "text", text: clip(text, TEXT_CHARS) });
        } else if (block?.type === "image") {
          out.push({ at, role: "user", kind: "image", text: "" });
        } else if (block?.type === "tool_result") {
          out.push({ at, role: "user", kind: "result", text: clip(resultText(block.content), SHORT_CHARS), ...(block.is_error ? { error: true } : {}) });
        }
      }
    } else if (entry?.type === "assistant" && Array.isArray(content)) {
      if (entry.isApiErrorMessage) {
        out.push({ at, role: "assistant", kind: "error", text: clip(resultText(content), SHORT_CHARS) });
        continue;
      }
      for (const block of content) {
        if (block?.type === "text" && String(block.text ?? "").trim()) {
          out.push({ at, role: "assistant", kind: "text", text: clip(block.text, TEXT_CHARS) });
        } else if (block?.type === "thinking" && String(block.thinking ?? "").trim()) {
          out.push({ at, role: "assistant", kind: "thinking", text: clip(block.thinking, THINK_CHARS) });
        } else if (block?.type === "tool_use") {
          const name = shortName(block.name);
          // Ответ в Telegram — главное, что сделал агент: текст целиком, а не «вызов reply».
          if (name === "reply" && typeof block.input?.text === "string") out.push({ at, role: "assistant", kind: "reply", name, text: clip(block.input.text, TEXT_CHARS) });
          else out.push({ at, role: "assistant", kind: "tool", name: oneLine(name, 80), text: toolSummary(block.input) });
        }
      }
    } else if (entry?.type === "system" && typeof entry.content === "string" && entry.content.trim()) {
      out.push({ at, role: "system", kind: "system", text: oneLine(entry.content, SHORT_CHARS) });
    }
  }
  return out;
}

/**
 * Разговор чата для окна: { available, sessionId, cursor, reset, entries }.
 * available: false — у чата ещё нет сессии или её файла на этом компьютере. session — id
 * сессии, к которой относится after: чат начали заново — after чужого файла не действует.
 */
export function chatTranscript({ stateDir, engine, key, projectsRoot, workDirs = [], after = null, session = null, find = findSessionTranscript, env = process.env }) {
  const sessionId = chatSessionId(stateDir, key, { engine });
  if (!sessionId) return { available: false, sessionId: null, cursor: 0, reset: true, entries: [] };
  const codex = isCodex(engine);
  const file = codex ? findCodexThreadRollout(sessionId, codexSessionRoots(stateDir, env)) : find(projectsRoot, sessionId, { workDirs });
  if (!file) return { available: false, sessionId, cursor: 0, reset: true, entries: [] };
  const chunk = readTranscriptChunk(file, session && session !== sessionId ? null : after);
  return { available: true, sessionId, cursor: chunk.cursor, reset: chunk.reset, entries: (codex ? codexTranscriptEntries : transcriptEntries)(chunk.lines).slice(-MAX_ENTRIES) };
}

const codexText = (content) => (Array.isArray(content) ? content : [])
  .filter((b) => ["input_text", "output_text", "text"].includes(b?.type)).map((b) => String(b.text ?? "")).join("\n");

/** Ответ агента Codex — JSON моста {message, files}: в Telegram ушёл message. Не JSON — сам текст. */
function codexReply(text) {
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.message === "string") return parsed.message;
  } catch { /* не JSON */ }
  return null;
}

/**
 * Rollout потока Codex → те же записи, что у транскрипта Claude ({ at, role, kind, text, name?, error? }).
 * Ввод человека rollout пишет дважды (response_item с вставками обвязки и event_msg user_message):
 * есть второй — берётся он. Ответ в Telegram — финальный и промежуточный JSON моста, kind reply.
 */
export function codexTranscriptEntries(lines) {
  const records = [];
  for (const line of lines) { try { records.push(JSON.parse(line)); } catch { /* оборванная строка */ } }
  const userEvents = records.some((r) => r?.type === "event_msg" && r.payload?.type === "user_message");
  const out = [];
  for (const rec of records) {
    const at = typeof rec?.timestamp === "string" ? rec.timestamp : null;
    const p = rec?.payload ?? {};
    if (rec?.type === "event_msg") {
      if (p.type === "user_message" && String(p.message ?? "").trim()) out.push({ at, role: "user", kind: "text", text: clip(p.message, TEXT_CHARS) });
      else if (p.type === "error") out.push({ at, role: "assistant", kind: "error", text: clip(p.message, SHORT_CHARS) });
      continue;
    }
    if (rec?.type !== "response_item") continue;
    if (p.type === "message" && p.role === "user") {
      const text = codexText(p.content);
      // Вставки обвязки (<environment_context>, <user_instructions>) — не сообщения.
      if (!userEvents && text.trim() && !text.trimStart().startsWith("<")) out.push({ at, role: "user", kind: "text", text: clip(text, TEXT_CHARS) });
    } else if (p.type === "message" && p.role === "assistant") {
      const text = codexText(p.content);
      if (!text.trim()) continue;
      const reply = codexReply(text);
      if (reply !== null) { if (reply.trim()) out.push({ at, role: "assistant", kind: "reply", name: "reply", text: clip(reply, TEXT_CHARS) }); }
      else out.push({ at, role: "assistant", kind: "text", text: clip(text, TEXT_CHARS) });
    } else if (p.type === "reasoning") {
      const text = (Array.isArray(p.summary) ? p.summary : []).map((b) => String(b?.text ?? "")).join("\n");
      if (text.trim()) out.push({ at, role: "assistant", kind: "thinking", text: clip(text, THINK_CHARS) });
    } else if (p.type === "function_call" || p.type === "custom_tool_call") {
      let input = p.type === "custom_tool_call" ? { input: p.input } : p.arguments;
      if (typeof input === "string") { try { input = JSON.parse(input); } catch { input = { input }; } }
      out.push({ at, role: "assistant", kind: "tool", name: oneLine(shortName(p.name), 80), text: toolSummary(input) });
    } else if (p.type === "local_shell_call") {
      out.push({ at, role: "assistant", kind: "tool", name: "shell", text: oneLine([].concat(p.action?.command ?? []).join(" "), SHORT_CHARS) });
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const output = typeof p.output === "string" ? p.output : resultText(p.output?.content ?? p.output);
      out.push({ at, role: "user", kind: "result", text: clip(output, SHORT_CHARS), ...(p.output?.success === false ? { error: true } : {}) });
    }
  }
  return out;
}
