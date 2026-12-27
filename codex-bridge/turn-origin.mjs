// Чей идущий ход: владельца или нет (docs/ЧАТЫ.md, «Группы у агентов под мостом Codex»).
//
// Будильник, заведённый по просьбе участника группы, сработал бы ходом без отправителя — как
// поручение владельца: просьбу чужого человека отмыло бы расписание. Поэтому завести, поменять
// или снять расписание можно только в ходе владельца: таймеры панели и письма коллегам
// проверяет сам мост (runPanelTool), а MCP-сервер расписаний (schedule-mcp.mjs) — отдельный
// процесс, и ему мост оставляет отметку в своём state: «идёт ход не владельца».
// Песочница агента в state не пишет (state-safety.mjs), подделать отметку агент не может.
// Ход в общем режиме один, поэтому отметка одна на мост.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const TURN_ORIGIN_FILE = "turn-origin.json";

/** Текст отказа модели (по-русски, как остальные ответы инструментов). */
export const FOREIGN_SCHEDULE_REFUSAL = "Расписания и таймеры заводит, меняет и снимает только владелец: этот ход начал не он (группа или другой человек). Попроси владельца сделать это в личке.";

/** Отметить ход: foreign — в нём есть сообщение не владельца; false — отметку снять. */
export function writeTurnOrigin(stateDir, foreign, { chat = "" } = {}) {
  const file = join(stateDir, TURN_ORIGIN_FILE);
  if (!foreign) { rmSync(file, { force: true }); return; }
  writeFileSync(file, JSON.stringify({ foreign: true, chat: String(chat), at: new Date().toISOString() }));
}

/** Идёт ли сейчас ход не владельца. Отметки нет — нет; не читается — да (лучше отказать). */
export function foreignTurn(stateDir) {
  let text;
  try { text = readFileSync(join(stateDir, TURN_ORIGIN_FILE), "utf8"); }
  catch (error) { return error?.code !== "ENOENT"; }
  try { return JSON.parse(text)?.foreign !== false; } catch { return true; }
}
