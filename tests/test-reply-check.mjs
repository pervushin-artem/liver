// Ход агента Claude общего режима кончился без ответа в Telegram — одно напоминание, как у
// роутера чатов (console-core/reply-check.mjs, 16.12.2026).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { POLL_TOOL, REMINDER, REPLY_TOOL, missedReply, stopDecision } from "../console-core/reply-check.mjs";

const channel = (text = "привет") => JSON.stringify({ type: "user", message: { role: "user", content: `<channel source="plugin:telegram:telegram" chat_id="1" message_id="5">\n${text}\n</channel>` } });
const tool = (name) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input: {} }] } });
const said = (text) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });
const timer = JSON.stringify({ type: "user", message: { role: "user", content: "[Таймер панели агентов] проверь почту" } });

test("напоминание нужно, только если после сообщения из Telegram не было reply", () => {
  assert.equal(missedReply([channel(), said("отвечу текстом")]), true, "ответил текстом хода — человек его не видит");
  assert.equal(missedReply([channel(), tool("Read"), tool(REPLY_TOOL), said("готово")]), false);
  assert.equal(missedReply([channel(), tool(POLL_TOOL), said("готово")]), false, "опрос — тоже ответ");
  const failed = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "Telegram не подтвердил" }] } });
  assert.equal(missedReply([channel(), tool(REPLY_TOOL), failed, said("не вышло")]), false, "неподтверждённый ответ мог дойти — второй раз не просим");
  assert.equal(missedReply([channel(), tool(REPLY_TOOL), channel("ещё"), said("ок")]), true, "на новое сообщение ответа нет");
  assert.equal(missedReply([channel(), tool(REPLY_TOOL), timer, said("сделал")]), false, "таймер — не сообщение из Telegram");
  assert.equal(missedReply([timer, said("сделал")]), false);
  const midTurn = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "<system-reminder>A message arrived: <channel source=\"plugin:telegram:telegram\" chat_id=\"1\">стоп</channel></system-reminder>" }] } });
  assert.equal(missedReply([channel(), tool("Bash"), midTurn, said("остановился")]), true, "сообщение посреди хода тоже ждёт ответа");
  assert.equal(missedReply([channel(), JSON.stringify({ type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", name: REPLY_TOOL }] } })]), true, "reply помощника — не ответ агента");
});

test("второй раз не напоминает; нет транскрипта — молчит; хук печатает решение", () => {
  const lines = [channel(), said("текст")];
  assert.deepEqual(stopDecision({ transcript_path: "x" }, () => lines), { decision: "block", reason: REMINDER });
  assert.equal(stopDecision({ transcript_path: "x", stop_hook_active: true }, () => lines), null);
  assert.equal(stopDecision({}, () => lines), null);
  const dir = mkdtempSync(join(tmpdir(), "reply-check-"));
  try {
    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, lines.join("\n") + "\n");
    const script = new URL("../console-core/reply-check.mjs", import.meta.url);
    const out = execFileSync(process.execPath, [script.pathname.replace(/^\/([A-Za-z]:)/, "$1"), "--home", dir], { windowsHide: true, input: JSON.stringify({ transcript_path: transcript }), encoding: "utf8" });
    assert.deepEqual(JSON.parse(out), { decision: "block", reason: REMINDER });
    assert.equal(execFileSync(process.execPath, [script.pathname.replace(/^\/([A-Za-z]:)/, "$1")], { windowsHide: true, input: "не json", encoding: "utf8" }), "");
  } finally { removeTestDir(dir); }
});
