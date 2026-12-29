// Текст, который увидит агент при срабатывании: задание таймера с пометкой происхождения и
// письма коллег. Часть таймеров панели (console-core/timers.mjs — корень, docs/ТАЙМЕРЫ.md).

import { provenanceLine, splitProvenance } from "./foreign-log.mjs";
import { isMailEvent } from "./timers-events.mjs";
import { ru } from "./timers-text.mjs";

// --- текст, который увидит агент ------------------------------------------------------------

// Всегда по-русски, на каком бы языке ни была панель: на префикс
// «[Таймер панели агентов]» опираются заготовки ролей агентов и тесты.
// foreignChat — задание завели в этом чате, а он не личка владельца: выдать его за
// поручение владельца нельзя.
/** Текст задания события: таймер с пометкой происхождения начинается её строкой. */
export function withProvenance(timer) {
  const line = provenanceLine(timer.origin, "timer");
  return line ? `${line}\n${timer.prompt}` : timer.prompt;
}

export function formatPrompt(events, { operatorChat = "", foreignChat = false } = {}) {
  const mail = events.filter(isMailEvent).map((e) => e.prompt);
  const timed = events.filter((e) => !isMailEvent(e));
  if (!timed.length) return mail.join("\n\n");
  const text = formatTimerPrompt(timed, { operatorChat, foreignChat });
  return mail.length ? [text, ...mail].join("\n\n") : text;
}

function formatTimerPrompt(events, { operatorChat, foreignChat }) {
  const t = ru();
  const head = events.length === 1
    ? t("timer.agent_prompt.head_one", { title: events[0].title, id: events[0].timerId })
    : t("timer.agent_prompt.head_many", { list: events.map((e) => t("timer.agent_prompt.list_item", { title: e.title, id: e.timerId })).join(", ") });
  // Таймер, заведённый агентом, когда рядом писали не владельцы: строка происхождения — сразу
  // за заголовком (у нескольких — у своего задания), и такое задание не выдаётся за поручение
  // владельца. Остальные задания той же пачки — со своим прежним вступлением.
  const parts = events.map((e) => ({ ...e, ...splitProvenance(e.prompt) }));
  const marked = parts.some((p) => p.provenance);
  const report = operatorChat ? t("timer.agent_prompt.report_chat", { chat: operatorChat }) : t("timer.agent_prompt.report");
  const perTask = marked && parts.length > 1 && !foreignChat;
  const lines = [head];
  if (parts.length === 1 && parts[0].provenance) lines.push(parts[0].provenance);
  if (foreignChat) lines.push(t("timer.agent_prompt.foreign_chat"));
  else if (perTask) lines.push(report);
  else lines.push(marked ? t("timer.agent_prompt.origin_intro") : t("timer.agent_prompt.intro"), report);
  for (const part of parts) {
    lines.push("", parts.length > 1 ? t("timer.agent_prompt.task_named", { title: part.title }) : t("timer.agent_prompt.task"));
    if (parts.length > 1 && part.provenance) lines.push(part.provenance);
    if (perTask) lines.push(part.provenance ? t("timer.agent_prompt.origin_intro") : t("timer.agent_prompt.intro"));
    lines.push(part.text);
  }
  return lines.join("\n");
}
