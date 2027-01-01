// Ход агента Claude общего режима кончился, а ответ в Telegram не ушёл (16.12.2026, аудит
// движков). Человек видит только Telegram: обычный текст хода до него не доходит. Роутер чатов
// в таком случае напоминает агенту один раз (REMINDER в claude-router/router-sessions.mjs), мост Codex
// всегда отправляет финальный текст. Здесь то же для общего режима — хук Stop Claude Code.
//
// Хук получает на stdin JSON с transcript_path и stop_hook_active. Последнее сообщение из
// Telegram в транскрипте, после него нет вызова reply или send_poll — хук печатает {"decision":"block"} с
// напоминанием, и агент продолжает ход. stop_hook_active — это уже продолжение после
// напоминания: второй раз не напоминаем, иначе агент, которому отвечать нечего, не закончит.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { tailLines } from "./transcript-activity.mjs";

import { isMain } from "./platform/is-main.mjs";
export const REPLY_TOOL = "mcp__plugin_telegram_telegram__reply";
export const POLL_TOOL = "mcp__plugin_telegram_telegram__send_poll";
const CHANNEL = 'channel source="plugin:telegram';
export const REMINDER = "Ход закончился, а в Telegram ничего не отправлено: обычный текст хода собеседник не видит. Если на сообщение нужен ответ, отправь его инструментом reply. Если отвечать нечего, просто закончи.";

/** Вызов, после которого напоминать нечего: и неудачный — исход агент прочитал в его ответе, а сообщение могло дойти. */
const SENDING = [REPLY_TOOL, POLL_TOOL];

/** true — после последнего сообщения из Telegram агент не вызвал ни reply, ни send_poll. */
export function missedReply(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let record;
    try { record = JSON.parse(lines[i]); } catch { continue; }
    if (record?.isSidechain) continue;
    if (record?.type === "assistant") {
      const content = record.message?.content;
      if (Array.isArray(content) && content.some((b) => b?.type === "tool_use" && SENDING.includes(b.name))) return false;
      continue;
    }
    if (record?.type === "user" && JSON.stringify(record.message?.content ?? "").includes(CHANNEL.replaceAll('"', '\\"'))) return true;
  }
  return false;
}

/** Ответ хука по его входу; null — ничего не делать. */
export function stopDecision(input, readTail = (path) => tailLines(path, { maxBytes: 2_000_000, maxLines: 400 })) {
  if (!input || input.stop_hook_active || typeof input.transcript_path !== "string") return null;
  return missedReply(readTail(input.transcript_path)) ? { decision: "block", reason: REMINDER } : null;
}

if (isMain(import.meta.url)) {
  let input = null;
  try { input = JSON.parse(readFileSync(0, "utf8")); } catch { /* нет входа — нечего проверять */ }
  let decision = null;
  try { decision = stopDecision(input); } catch { /* сбой проверки не мешает агенту закончить */ }
  if (decision) process.stdout.write(JSON.stringify(decision));
  process.exit(0);
}
