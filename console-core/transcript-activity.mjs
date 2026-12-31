// Чем занят агент Claude в общем режиме — по хвосту транскрипта сессии (.jsonl).
// Те же правила у супервизора Windows — Get-TranscriptActivity в panel/agent-activity.ps1, там же их
// причины: разбор идёт на каждую новую запись работающего агента, и звать ради него node супервизору
// PowerShell дорого. Одни ответы держит tests/fixtures/supervisor-parity/transcript-activity.json.
// Коротко:
// - содержательные записи — белый список (assistant, user, queue-operation): служебные
//   записи обвязки появляются с каждым обновлением Claude Code и выдавали бы
//   простаивающего за работающего;
// - assistant с isApiErrorMessage — сессию оборвало: разлогин (auth) будить бесполезно,
//   исчерпанный лимит подписки (limit, console-core/usage-limit.mjs) — до его срока,
//   остальное (transient) — можно;
// - assistant с tool_use — инструмент идёт → работает; только текст — ход закончен;
// - user и queue-operation — мяч у модели → работает.

import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { limitActive, parseUsageLimit } from "./usage-limit.mjs";

import { isMain } from "./platform/is-main.mjs";
const MEANINGFUL = new Set(["assistant", "user", "queue-operation"]);
const AUTH_ERRORS = new Set(["authentication_failed", "oauth_org_not_allowed"]);

const textOf = (content) => (typeof content === "string" ? content
  : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join(" ") : "");

/** Состояние по строкам хвоста: {busy, stall, stallKind, limit?}; limit — {at, until}. */
export function transcriptActivity(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let record;
    try { record = JSON.parse(lines[i]); } catch { continue; }
    const type = String(record?.type ?? "");
    if (!MEANINGFUL.has(type)) continue;
    if (type === "assistant" && record.isApiErrorMessage) {
      const stall = String(record.timestamp ?? "unknown");
      if (AUTH_ERRORS.has(String(record.error ?? ""))) return { busy: false, stall, stallKind: "auth" };
      // Лимит подписки — по тексту отказа: error = rate_limit бывает и у разового 429.
      const limit = parseUsageLimit(textOf(record.message?.content), { at: Date.parse(stall) || Date.now() });
      if (limit) return { busy: false, stall, stallKind: "limit", limit };
      // Неизвестный код — transient: не разбудить настоящий обрыв дороже, чем разбудить зря.
      return { busy: false, stall, stallKind: "transient" };
    }
    if (type === "assistant") {
      const content = record.message?.content;
      const blocks = Array.isArray(content) ? content.map((b) => String(b?.type ?? "")) : [];
      return { busy: blocks.includes("tool_use"), stall: null, stallKind: null };
    }
    return { busy: true, stall: null, stallKind: null };
  }
  return { busy: false, stall: null, stallKind: null };
}

/** Сколько с конца файла смотрит разбор: байт и непустых строк. */
export const TAIL_BYTES = 262_144;
const TAIL_LINES = 15;

/** Последние непустые строки хвоста; cut — хвост начат посреди записи, она отбрасывается. */
export function meaningfulTail({ lines, cut }, maxLines = TAIL_LINES) {
  return (cut && lines.length > 1 ? lines.slice(1) : lines).filter((line) => line.trim()).slice(-maxLines);
}

/** Последние строки файла: читается только хвост. Не открылся — пусто. */
export function tailLines(path, { maxBytes = TAIL_BYTES, maxLines = TAIL_LINES } = {}) {
  let fd;
  try { fd = openSync(path, "r"); } catch { return []; }
  try {
    const { size } = fstatSync(fd);
    const take = Math.min(maxBytes, size);
    if (take <= 0) return [];
    const buffer = Buffer.alloc(take);
    const read = readSync(fd, buffer, 0, take, size - take);
    return meaningfulTail({ lines: buffer.toString("utf8", 0, read).split("\n"), cut: take < size }, maxLines);
  } finally { closeSync(fd); }
}

/** Транскрипт сессии: projects/<папка проекта>/<id>.jsonl; имя папки не вычисляем — ищем. */
export function findTranscript(projectsRoot, sessionId) {
  if (!sessionId || !existsSync(projectsRoot)) return null;
  for (const entry of readdirSync(projectsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(projectsRoot, entry.name, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

/**
 * Вход восстановлен после разлогина: файл входа Claude (~/.claude/.credentials.json)
 * записан позже, чем сессию оборвала ошибка входа. loginAt — время записи файла (мс или
 * Date), stall — метка ошибки из транскрипта (ISO). Неизвестное время — «не восстановлен».
 */
export function loginRenewedAfter(stall, loginAt) {
  const at = Date.parse(String(stall ?? ""));
  const login = loginAt instanceof Date ? loginAt.getTime() : Number(loginAt);
  return Number.isFinite(at) && Number.isFinite(login) && login > at;
}

/** Время записи файла входа Claude (мс) или null. Папка — CLAUDE_CONFIG_DIR или ~/.claude. */
export function claudeLoginAt(env = process.env) {
  const dir = String(env.CLAUDE_CONFIG_DIR ?? "").trim() || join(env.USERPROFILE || env.HOME || homedir(), ".claude");
  try { return statSync(join(dir, ".credentials.json")).mtimeMs; } catch { return null; }
}

/**
 * Будильник одного агента: перенос Resolve-AgentWakePlan (panel/agent-wake.ps1). Эпизод —
 * непрерывная полоса сбоя: счётчик сбрасывается только когда агент ожил, иначе каждая
 * новая ошибка обнуляла бы лимит и будильник крутился бы без конца (инцидент 08.2026).
 * Разлогин не будится, пока вход не восстановлен, лимит подписки — до своего срока: будить
 * бесполезно, сессия упрётся в ту же стену. Вход восстановлен (loginAt позже ошибки) — будится как обычный обрыв, теми же
 * попытками и паузой: иначе после нового входа агент так и стоял бы, забыв задачу.
 */
export function createWakePlan({ maxAttempts = 3, cooldownMs = 90_000 } = {}) {
  let attempts = 0;
  let last = null;
  return {
    /** "wake" — будить; иначе причина не будить: null (сбоя нет), auth, limit, cooldown, exhausted. */
    decide(activity, now, { loginAt = null } = {}) {
      if (!activity?.stall) { attempts = 0; last = null; return null; }
      if (activity.stallKind === "auth" && !loginRenewedAfter(activity.stall, loginAt)) return "auth";
      // Лимит подписки: до срока будить бесполезно, попытки не тратятся. Срок прошёл — это
      // обычный обрыв: агент просыпается и продолжает прерванное.
      if (activity.stallKind === "limit" && limitActive(activity.limit, now)) return "limit";
      if (attempts >= maxAttempts) return "exhausted";
      if (last !== null && now - last < cooldownMs) return "cooldown";
      return "wake";
    },
    /** Попытка засчитывается по факту, даже если ввод не удался: иначе крутилась бы вечно. */
    attempted(now) { attempts++; last = now; return attempts; },
    /** Ручной будильник: попыток не тратит, но пауза отсчитывается заново — иначе авто следом. */
    touched(now) { last = now; },
  };
}

// Супервизор Windows (panel/launch-all.ps1) разбирает транскрипт сам, а лимит и его срок
// спрашивает здесь — один разбор на обе панели: node transcript-activity.mjs limit <файл>
// печатает {"at","until"} или null.
const invokedDirectly = isMain(import.meta.url);
if (invokedDirectly && process.argv[2] === "limit") {
  const activity = transcriptActivity(process.argv[3] ? tailLines(process.argv[3]) : []);
  process.stdout.write(`${JSON.stringify(activity.stallKind === "limit" ? activity.limit : null)}\n`);
}
