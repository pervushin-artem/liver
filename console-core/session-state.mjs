// Модель и сессия агента Claude перед запуском (docs/ПЕРЕНОС.md). Для лаунчера на
// Node; на Windows пока работает panel/agent-runtime.ps1. Список моделей с ним сверяет
// tests/test-session-state.mjs.
//
// dryRun — пробный запуск: ничего не пишет и не переносит. Раньше он заводил новый
// session.id, и следующий настоящий запуск не возвращал агенту его разговор (06.11.2026).

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { isClaudeModel } from "./claude-models.mjs";
import { DEFAULT_CLAUDE_MODEL } from "./config.mjs";
import { stripBom, writeFileAtomic } from "./fsutil.mjs";

const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Текст файла; нет файла — пусто. Другая ошибка чтения — наружу: это не «файла нет». */
function readText(file) {
  try { return stripBom(readFileSync(file, "utf8")).trim(); } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

/** Модель — из реестра; model.txt — копия для показа и запас, если в реестре её нет. */
export function chooseClaudeModel(stateDir, defaultModel, { dryRun = false } = {}) {
  const file = join(stateDir, "model.txt");
  const saved = readText(file);
  // Прошлая модель (claude-models.json, legacy) — тоже своя: модель агента панель сама не меняет.
  const model = [defaultModel, saved].map((m) => String(m ?? "").trim().toLowerCase()).find(isClaudeModel) ?? DEFAULT_CLAUDE_MODEL;
  if (saved !== model && !dryRun) writeFileAtomic(file, model);
  return model;
}

export function claudeProjectsRoot(env = process.env) {
  return join(env.USERPROFILE || homedir(), ".claude", "projects");
}

/** Есть ли разговор на диске: Claude Code хранит его в projects/<папка>/<id>.jsonl. */
function hasTranscript(root, sessionId) {
  if (!existsSync(root)) return false;
  return readdirSync(root, { withFileTypes: true })
    .some((entry) => entry.isDirectory() && existsSync(join(root, entry.name, `${sessionId}.jsonl`)));
}

/**
 * Общая сессия агента: прежняя, если её разговор на месте, иначе новая.
 * Не прочиталось session.id или папка разговоров — ошибка, а не новая сессия:
 * новый session.id затёр бы прежний, и разговор потерялся бы.
 */
export function resolveClaudeSession(stateDir, { projectsRoot = claudeProjectsRoot(), dryRun = false } = {}) {
  const file = join(stateDir, "session.id");
  const saved = readText(file);
  if (SESSION_ID.test(saved) && hasTranscript(projectsRoot, saved)) return { sessionId: saved, resume: true, args: ["--resume", saved] };
  const sessionId = randomUUID();
  if (!dryRun) writeFileAtomic(file, sessionId);
  return { sessionId, resume: false, args: ["--session-id", sessionId] };
}

/**
 * Переключение режима чатов (docs/ЧАТЫ.md): в «сессии на чат» общая сессия ждёт в
 * session.shared.id и возвращается при обратном переключении.
 * @returns {"parked"|"restored"|"unchanged"}
 */
export function switchSessionMode(stateDir, perChat, { dryRun = false } = {}) {
  const active = join(stateDir, "session.id");
  const parked = join(stateDir, "session.shared.id");
  const move = (from, to) => { if (!dryRun) renameSync(from, to); };
  if (perChat && existsSync(active)) { move(active, parked); return "parked"; }
  if (!perChat && !existsSync(active) && existsSync(parked)) { move(parked, active); return "restored"; }
  return "unchanged";
}
