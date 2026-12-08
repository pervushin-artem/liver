#!/usr/bin/env node
// Строка состояния сессии Claude Code агента + сбор расхода подписки.
//
// Подключается лаунчером через --settings (statusLine.command), глобальные
// настройки оператора не трогаются. Claude Code зовёт команду часто, поэтому
// здесь ничего тяжёлого: прочитать stdin, при наличии rate_limits записать
// снимок в usage.json, напечатать одну короткую строку.
//
// Сбой записи НЕ должен ломать строку состояния: она видна человеку в окне
// агента, а запись — вспомогательная.
//
// Аргументы: --agent <id> [--home <AGENT_CONSOLE_HOME>]

import { formatUsage, recordUsage, usageFromStatusInput } from "./usage.mjs";

function arg(name) {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] ?? "" : "";
}

const agentId = arg("--agent");
const env = { ...process.env };
if (arg("--home")) env.AGENT_CONSOLE_HOME = arg("--home");

const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  let input = null;
  try { input = JSON.parse(Buffer.concat(chunks).toString("utf8").replace(/^﻿/, "")); } catch { input = null; }

  const snapshot = usageFromStatusInput(input, agentId);
  try { recordUsage(snapshot, env); } catch { /* строка состояния важнее записи */ }

  const model = input?.model?.display_name ? String(input.model.display_name) : "";
  const usage = snapshot ? formatUsage(snapshot) : "";
  process.stdout.write([agentId, model, usage].filter(Boolean).join(" · "));
});
