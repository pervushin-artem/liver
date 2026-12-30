// Модели Claude: одна таблица console-core/claude-models.json на ядро, консольную панель
// (panel/claude-models.ps1) и страницу (каталог приходит через API, web-panel/server-state.mjs).
// Новая модель — одна правка JSON.
//
// models — что предлагается для нового выбора, по порядку показа; note — ключ словаря с
// пояснением в мастере. legacy — прошлые модели: агент на такой модели работает дальше и
// показан своей подписью, но для нового выбора она не предлагается. Модель агента панель
// сама не меняет: перевести агента на новую модель — решение владельца.
// Модель нового агента — defaultModel движка в console-core/engines.json.
// Равенство ответов Node, PowerShell и страницы держит tests/test-claude-models.mjs.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { knownEngine } from "./engines.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(readFileSync(join(here, "claude-models.json"), "utf8").replace(/^\uFEFF/, ""));

const freezeAll = (list) => Object.freeze(list.map((m) => Object.freeze({ ...m })));

/** Модели для выбора: [{ id, label, note }] по порядку показа. */
export const CLAUDE_MODELS = freezeAll(raw.models);
/** Прошлые модели: [{ id, label }] — работают и подписаны, но не предлагаются. */
export const CLAUDE_LEGACY_MODELS = freezeAll(raw.legacy);

const LABELS = new Map([...CLAUDE_MODELS, ...CLAUDE_LEGACY_MODELS].map((m) => [m.id, m.label]));

/** Знает ли панель модель Claude — нынешнюю или прошлую. */
export function isClaudeModel(id) {
  return LABELS.has(String(id ?? ""));
}

/** Подпись модели для людей («Opus 5.6»); неизвестная — сам id. */
export function claudeModelLabel(id) {
  return LABELS.get(String(id ?? "")) ?? String(id ?? "");
}

/**
 * Флаг ступени рассуждения Claude Code (`claude --effort <ступень>`) — общий для лаунчеров общего
 * режима и сессий чатов. Ступень — из шкалы движка (engines.json, efforts); не задана или не из
 * шкалы — флага нет, и Claude Code думает со своим умолчанием.
 */
export function claudeEffortArgs(engine, effort) {
  return knownEngine(engine)?.efforts.includes(effort) ? ["--effort", effort] : [];
}

/**
 * Сколько после запуска выход claude ещё считается отказом в аргументах. Та же граница — у
 * лаунчера Windows (agents/claude/launch.ps1, $effortRejectSeconds).
 */
export const EFFORT_REJECT_MS = 60_000;

/**
 * Claude Code отверг ступень (--effort): вышел с ошибкой сразу после запуска, и в его stderr —
 * этот флаг. Новая версия CLI могла сменить шкалу; лаунчер тогда запускает claude без флага,
 * чтобы владелец не остался без агента в Telegram.
 */
export function effortRejected({ argv, code, elapsedMs, stderr }) {
  return argv.includes("--effort") && Number.isInteger(code) && code !== 0 && elapsedMs < EFFORT_REJECT_MS && /--effort\b/.test(String(stderr ?? ""));
}

/** Те же аргументы без --effort и его значения. */
export function withoutEffort(argv) {
  const at = argv.indexOf("--effort");
  return at < 0 ? argv : [...argv.slice(0, at), ...argv.slice(at + 2)];
}
