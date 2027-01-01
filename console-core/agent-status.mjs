// Состояние агентов для веб-панели — чтение того, что публикует супервизор.
//
// Состояние агента вычисляет ОДИН участник — супервизор (panel/launch-all.ps1,
// модуль panel/agent-status.ps1). Только он видит дерево процессов, автомат сна
// и счётчик будильника: «спит», «спит·сбой», «СБОЙ API 2/3» существуют лишь в
// его памяти. Второй вычислитель здесь был бы копией, которая разъедется с
// первой, поэтому веб читает снимок runtime\status.json, а действия отдаёт
// супервизору файлами-командами. Список состояний и действий — общие файлы
// agent-states.json и panel-actions.json рядом с этим модулем.

import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { agentStateDir, codexAgentStateDir, consoleHome, codexChannelsRoot, secretaryRoot } from "./paths.mjs";
import { ENGINES, engineOf, knownEngine } from "./engines.mjs";
import { readJsonRequired, writeFileAtomic } from "./fsutil.mjs";
import { linesFromEnd } from "./log-file.mjs";
import { pidAlive } from "./platform/processes.mjs";
import { TextError, translator } from "./i18n.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** Каталог состояний: [{ code, label, countFormat?, tone, consoleColor, hint }]. */
export const AGENT_STATES = Object.freeze(readJsonRequired(join(here, "agent-states.json")).states.map((s) => Object.freeze({ ...s })));
const ACTION_CATALOG = readJsonRequired(join(here, "panel-actions.json"));
/** Каталог действий пульта: [{ id, scope, label, consoleKeys }]. */
export const PANEL_ACTIONS = Object.freeze(ACTION_CATALOG.actions.map((a) => Object.freeze({ ...a })));
export const NAVIGATION_KEYS = Object.freeze([...ACTION_CATALOG.navigationKeys]);
// Виды строк флота: движки таблицы (engines.json) и секретарь.
export const AGENT_KINDS = Object.freeze([...ENGINES, "secretary"]);

/** Снимок старше этого — супервизор не пишет пульс, считаем его неживым. */
export const STATUS_STALE_MS = 45_000;
const KEY_RE = new RegExp(`^(${AGENT_KINDS.join("|")}):([^\\\\/:*?"<>|]{1,80})$`);
const CLAUDE_MODELS_RE = /^claude-[a-z0-9-]{3,40}$/;

export function runtimeDir(env = process.env) { return join(consoleHome(env), "runtime"); }
export function statusPath(env = process.env) { return join(runtimeDir(env), "status.json"); }
export function commandsDir(env = process.env) { return join(runtimeDir(env), "commands"); }
export function resultsDir(env = process.env) { return join(runtimeDir(env), "results"); }

// Между «запуск службы отдан» и её первым снимком проходят секунды: окно Liver
// открывается сразу после запуска (web-panel/open.mjs) и видело бы «служба не
// работает» и снимок прошлого запуска. Отметку о запуске ставит ensureSupervisor;
// пока она моложе этого срока и новее снимка, служба «запускается», а не «не работает».
export const SUPERVISOR_STARTING_MS = 60_000;
export function startingPath(env = process.env) { return join(runtimeDir(env), "supervisor-starting.json"); }
export function markSupervisorStarting(env = process.env, { now = Date.now() } = {}) {
  writeFileAtomic(startingPath(env), JSON.stringify({ at: new Date(now).toISOString() }));
}
function startingAfter(env, now, writtenAt) {
  let at;
  try { at = Date.parse(readJsonRequired(startingPath(env)).at); } catch { return false; }
  if (!Number.isFinite(at) || at > now + 5_000 || now - at > SUPERVISOR_STARTING_MS) return false;
  return !Number.isFinite(writtenAt) || at > writtenAt;
}

export function parseAgentKey(key) {
  const match = KEY_RE.exec(String(key ?? ""));
  if (!match || match[2] === "." || match[2] === "..") return null;
  return { kind: match[1], name: match[2] };
}

const isoOrNull = (value) => {
  const at = Date.parse(String(value ?? ""));
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
};

/** Счёт по состояниям — по ВСЕМ кодам каталога, с нулями: пустой счётчик тоже ответ. */
export function summarizeStates(agents) {
  const counts = Object.fromEntries(AGENT_STATES.map((s) => [s.code, 0]));
  for (const agent of agents) if (agent.state in counts) counts[agent.state] += 1;
  return counts;
}

/**
 * Снимок супервизора и вердикт о нём. Отказы различаются: «нет снимка»,
 * «снимок не читается», «супервизор не пишет пульс», «процесса нет» — каждый
 * значит своё, и одинаковый ответ на все спрятал бы, что именно сломалось.
 */
export function readFleetStatus(env = process.env, { now = Date.now(), isAlive = pidAlive } = {}) {
  const path = statusPath(env);
  const base = { running: false, reason: "", supervisor: null, writtenAt: null, sleepEnabled: null, notice: null, agents: [] };
  if (!existsSync(path)) return { ...base, reason: startingAfter(env, now, NaN) ? "starting" : "not-started" };
  let snapshot;
  try { snapshot = readJsonRequired(path); } catch { return { ...base, reason: "unreadable" }; }
  const known = new Set(AGENT_STATES.map((s) => s.code));
  const agents = (Array.isArray(snapshot.agents) ? snapshot.agents : []).filter((a) => parseAgentKey(a?.key)).map((a) => ({
    key: a.key, kind: a.kind, name: String(a.name ?? ""), role: String(a.role ?? ""), model: String(a.model ?? ""),
    project: a.project ?? null,
    state: known.has(a.state) ? a.state : "unknown",
    label: String(a.label ?? a.state ?? ""),
    since: a.since ?? null, sinceApprox: a.sinceApprox !== false, lastActivity: a.lastActivity ?? null,
    pid: Number.isInteger(a.pid) ? a.pid : null, memoryMb: Number(a.memoryMb) || 0,
    // Корни дерева процессов агента — память всего дерева (console-core/agent-memory.mjs).
    rootPids: Array.isArray(a.rootPids) ? a.rootPids.filter((p) => Number.isSafeInteger(p) && p > 0).slice(0, 16) : [],
    chats: Array.isArray(a.chats) ? a.chats.filter((c) => /^(dm|grp)-\d{1,20}$/.test(String(c?.key))).map((c) => ({
      key: c.key, label: String(c.label ?? ""), profile: c.profile === "full" ? "full" : "restricted",
      state: known.has(c.state) ? c.state : "unknown", stateLabel: AGENT_STATES.find((s) => s.code === c.state)?.label ?? String(c.state ?? ""),
      queue: Number(c.queue) || 0, lastActivity: c.lastActivity ?? null, blocked: c.blocked ? String(c.blocked) : null,
      limitUntil: isoOrNull(c.limitUntil),
    })) : null,
    disabled: Boolean(a.disabled), outsideTab: Boolean(a.outsideTab),
    // Лимит подписки (состояние limit): срок или null и чей (console-core/usage-limit.mjs).
    limit: a.state === "limit" ? { until: isoOrNull(a.limit?.until), engine: a.limit?.engine === "codex" || a.kind === "codex" ? "codex" : "claude" } : null,
  }));
  const writtenAt = Date.parse(snapshot.writtenAt ?? "");
  const pid = Number(snapshot.supervisor?.pid);
  const result = {
    ...base,
    supervisor: { pid: Number.isInteger(pid) ? pid : null, mode: snapshot.supervisor?.mode ?? null, startedAt: snapshot.supervisor?.startedAt ?? null },
    writtenAt: Number.isFinite(writtenAt) ? new Date(writtenAt).toISOString() : null,
    sleepEnabled: typeof snapshot.sleepEnabled === "boolean" ? snapshot.sleepEnabled : null,
    notice: snapshot.notice ?? null,
    agents,
  };
  const fresh = Number.isFinite(writtenAt) && now - writtenAt <= STATUS_STALE_MS;
  if (isAlive(pid) && fresh) return { ...result, running: true };
  // Снимок прошлого запуска — не то, что сейчас: пока служба запускается, агентов не показываем.
  if (startingAfter(env, now, writtenAt)) return { ...result, reason: "starting", agents: [], notice: null };
  return { ...result, reason: isAlive(pid) ? "stale" : "process-gone" };
}

/** Команда супервизору. Проверка здесь — первая линия; супервизор проверяет сам. */
export function validateCommand({ action, target, value } = {}) {
  const spec = PANEL_ACTIONS.find((a) => a.id === action);
  if (!spec) throw new TextError("registry.command.unknown_action", { action });
  if (spec.scope === "agent" && !parseAgentKey(target)) throw new TextError("registry.command.need_agent");
  // Действие чата: цель — агент движка с «сессией на чат» (Claude и движки под мостом Codex), значение — ключ чата (docs/ЧАТЫ.md).
  if (spec.scope === "chat") {
    if (!knownEngine(parseAgentKey(target)?.kind)?.perChat) throw new TextError("registry.command.need_claude_agent");
    if (!/^(dm|grp)-\d{1,20}$/.test(String(value ?? ""))) throw new TextError("registry.command.need_chat");
    return { action, target: String(target), value: String(value) };
  }
  if (spec.scope !== "agent" && target) throw new TextError("registry.command.no_target");
  if (action === "model" && !CLAUDE_MODELS_RE.test(String(value ?? ""))) throw new TextError("registry.command.bad_model");
  if (action === "sleep" && !["on", "off", ""].includes(String(value ?? ""))) throw new TextError("registry.command.sleep_value");
  // quit со значением agents — «Остановить → Всё»: служба гасит агентов и выходит одним
  // шагом, так что между остановкой и выходом никто не поднимет агента заново.
  if (action === "quit" && !["agents", ""].includes(String(value ?? ""))) throw new TextError("registry.command.quit_value");
  // Экран таймеров открывается только клавишей консоли: команда извне его не откроет.
  if (action === "timers" && !["sync", ""].includes(String(value ?? ""))) throw new TextError("registry.command.timers_value");
  // Пауза агентов: пусто — переключить, on, off, until:<ISO>, program:<имя> (разбор — agent-pause.mjs).
  if (action === "pause" && !/^(on|off|until:[0-9T:.+Z-]{10,40}|program:[\p{L}\p{N} ._()+-]{1,64}|)$/u.test(String(value ?? ""))) throw new TextError("registry.command.pause_value");
  return { action, target: spec.scope === "agent" ? String(target) : "", value: value == null ? "" : String(value) };
}

export function enqueueCommand(env, command, { now = new Date() } = {}) {
  const checked = validateCommand(command);
  const id = randomBytes(12).toString("base64url");
  const dir = commandsDir(env);
  mkdirSync(dir, { recursive: true });
  // Имя временного файла не кончается на .json: супервизор берёт только готовые.
  writeFileAtomic(join(dir, `${id}.json`), JSON.stringify({ id, ...checked, issuedAt: now.toISOString() }));
  return id;
}

export function readCommandResult(env, id) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(id))) return null;
  const path = join(resultsDir(env), `${id}.json`);
  if (!existsSync(path)) return null;
  try { return readJsonRequired(path); } catch { return null; }
}

export async function waitForCommandResult(env, id, { timeoutMs = 2500, stepMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = readCommandResult(env, id);
    if (result) return result;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

// --- Последние записи журнала агента -----------------------------------------
//
// Журнал — транскрипт сессии (Claude) или rollout потока (Codex). Наружу идут
// только короткие строки «время · кто · текст», обрезанные, с замаскированными
// токенами, — а не сам файл: в транскрипте лежат и результаты инструментов, и
// содержимое прочитанных агентом файлов.
const MAX_TAIL_BYTES = 256 * 1024;
const MAX_TEXT = 240;
const SECRET_PATTERNS = [
  // Токен Telegram-бота — и внутри адреса Bot API (…/bot123:AA…/sendMessage, …/file/bot…):
  // перед цифрами там буква, границы слова нет. Хвост не ограничен границей: токен,
  // кончающийся на «-», иначе маскировался бы без последних знаков.
  /(?<![0-9])\d{6,12}:[A-Za-z0-9_-]{30,}/g,
  /(?<=\bBearer\s+)[A-Za-z0-9._~+\/=-]{16,}/gi,    // заголовок Authorization: Bearer …
  /\b(sk|rk|pk)-[A-Za-z0-9_-]{16,}\b/g,           // ключи API
  /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g,            // токены GitHub
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
];

export function maskSecrets(text) {
  let out = String(text ?? "");
  for (const re of SECRET_PATTERNS) out = out.replace(re, "•••");
  return out;
}

function clip(text) {
  const flat = maskSecrets(String(text ?? "").replace(/<[^>]{0,400}>/g, " ").replace(/\s+/g, " ").trim());
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat;
}

function tailLines(path) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, MAX_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split(/\r?\n/);
    if (size > length) lines.shift();   // первая строка обрезана посередине
    return lines.filter(Boolean);
  } finally { closeSync(fd); }
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b && (b.type === "text" || b.type === "input_text" || b.type === "output_text")).map((b) => b.text).join(" ");
}

/** Строки launch.log секретаря: «[время] событие» лаунчера; без метки — stderr моста. */
export function secretaryLaunchEntries(lines) {
  const out = [];
  for (const raw of lines) {
    const line = String(raw).replace(/^﻿/, "");
    const m = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\]\s*(.*)$/.exec(line);
    if (m) out.push({ at: m[1], who: "service", text: clip(m[2]) });
    else if (line.trim()) out.push({ at: "", who: "error", text: clip(line) });
  }
  return out;
}

/** t — язык подписи «ошибка API» без текста (по умолчанию русский). */
export function claudeTranscriptEntries(lines, t = translator("ru")) {
  const out = [];
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const at = entry.timestamp ?? null;
    if (entry.type === "assistant") {
      if (entry.isApiErrorMessage) { out.push({ at, who: "error", text: clip(textOf(entry.message?.content)) || t("registry.log.api_error") }); continue; }
      for (const block of Array.isArray(entry.message?.content) ? entry.message.content : []) {
        if (block?.type === "text" && block.text?.trim()) out.push({ at, who: "agent", text: clip(block.text) });
        else if (block?.type === "tool_use") out.push({ at, who: "tool", text: clip(block.name) });
      }
    } else if (entry.type === "user") {
      const text = textOf(entry.message?.content);
      if (text.trim()) out.push({ at, who: "in", text: clip(text) });
    }
  }
  return out;
}

export function codexRolloutEntries(lines) {
  const out = [];
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type !== "response_item") continue;
    const p = entry.payload ?? {};
    const at = entry.timestamp ?? null;
    if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
      const text = textOf(p.content);
      if (text.trim()) out.push({ at, who: p.role === "user" ? "in" : "agent", text: clip(text) });
    } else if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") {
      out.push({ at, who: "tool", text: clip(p.name ?? p.type) });
    }
  }
  return out;
}

function userProfile(env) { return env.USERPROFILE || homedir(); }

function findClaudeTranscript(env, agentId) {
  const sessionFile = join(agentStateDir(agentId, env), "session.id");
  if (!existsSync(sessionFile)) return null;
  const sessionId = readFileSync(sessionFile, "utf8").trim().toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return null;
  const projects = join(userProfile(env), ".claude", "projects");
  if (!existsSync(projects)) return null;
  for (const dir of readdirSync(projects, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const candidate = join(projects, dir.name, `${sessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

// Каталог агентов Codex — общий с paths.mjs (папка Liver после переезда).
export { codexChannelsRoot };

function findCodexRollout(env, name) {
  return findCodexRolloutFile(codexAgentStateDir(name, env), env);
}

const rolloutCache = new Map();

/** Rollout нынешнего потока агента Codex по каталогу агента (state/state.json → threadId) или null. */
export function findCodexRolloutFile(agentDir, env = process.env) {
  const stateFile = join(agentDir, "state", "state.json");
  if (!existsSync(stateFile)) return null;
  let threadId;
  try { threadId = readJsonRequired(stateFile).threadId; } catch { return null; }
  return findCodexThreadRollout(threadId, codexSessionRoots(agentDir, env));
}

/**
 * Где Codex агента пишет rollout: ~/.codex/sessions, у движка со своим CODEX_HOME (модель этой
 * машины, DeepSeek) — <каталог агента>/codex-home/sessions (codex-bridge/local-model.mjs).
 */
export const codexSessionRoots = (agentDir, env = process.env) => [join(agentDir, "codex-home", "sessions"), join(userProfile(env), ".codex", "sessions")];

/** Rollout потока Codex по его номеру: …/sessions/<год>/<месяц>/<день>/rollout-…-<поток>.jsonl, или null. */
export function findCodexThreadRollout(threadId, roots) {
  if (typeof threadId !== "string" || !/^[0-9a-f-]{16,64}$/i.test(threadId)) return null;
  for (const sessions of roots) {
    // Лента панели спрашивает каждые несколько секунд, а поток бывает начат месяцы назад:
    // найденный файл помнится, пока он есть.
    const cacheKey = `${sessions}|${threadId}`;
    const known = rolloutCache.get(cacheKey);
    if (known && existsSync(known)) return known;
    const newestFirst = (dir) => (existsSync(dir) ? readdirSync(dir).sort().reverse() : []);
    for (const year of newestFirst(sessions)) {
      for (const month of newestFirst(join(sessions, year))) {
        for (const day of newestFirst(join(sessions, year, month))) {
          const dayDir = join(sessions, year, month, day);
          if (!statSync(dayDir).isDirectory()) continue;
          const file = readdirSync(dayDir).find((f) => f.endsWith(`-${threadId}.jsonl`));
          if (file) { rolloutCache.set(cacheKey, join(dayDir, file)); return join(dayDir, file); }
        }
      }
    }
  }
  return null;
}

/** Последние записи журнала: { available, reason?, entries }. */
export function agentLogTail(env, key, { limit = 40, t = translator("ru") } = {}) {
  const parsed = parseAgentKey(key);
  if (!parsed) throw new TextError("registry.log.bad_agent");
  if (parsed.kind === "secretary") {
    // Переписка секретаря — в Telegram, ход службы — в её окне. В файл лаунчер пишет
    // только запуски, коды завершения и stderr моста (причину аварии).
    const path = join(secretaryRoot(env), parsed.name, "launch.log");
    // Запись — одна строка; журнал, только что ушедший в .1, читается вместе с ней.
    const entries = [];
    let found = false;
    for (const line of linesFromEnd(path)) {
      found = true;
      entries.push(...secretaryLaunchEntries([line.replace(/\r$/, "")]));
      if (entries.length >= limit) break;
    }
    if (!found && !existsSync(path)) return { available: false, reason: t("registry.log.no_secretary_log"), entries: [] };
    return { available: true, entries: entries.reverse() };
  }
  const claudeLog = engineOf(parsed.kind).harness === "claude";
  const path = claudeLog ? findClaudeTranscript(env, parsed.name) : findCodexRollout(env, parsed.name);
  if (!path) return { available: false, reason: t("registry.log.no_session_log"), entries: [] };
  const lines = tailLines(path);
  const entries = claudeLog ? claudeTranscriptEntries(lines, t) : codexRolloutEntries(lines);
  return { available: true, entries: entries.slice(-limit) };
}
