// Перенос разговора в новый поток Codex — запасной путь. Обновления роли, памятки и
// инструментов разговор не прерывают (bridge.mjs applyInstructions, panel-tools.mjs): новый
// поток появляется, только если прежний не продолжить (оборвался посреди хода без ветки,
// thread/resume отказал). Переписка и тогда не должна пропадать: конец прежнего потока мост
// читает у app-server (thread/turns/list, запасной путь — thread/read) и отдаёт агенту вместе
// с первым сообщением нового. Команда /new — явная просьба забыть, её это не касается.
import { translator } from "../console-core/i18n.mjs";

export const CARRYOVER_LIMITS = Object.freeze({ turns: 40, maxChars: 12000, maxEntryChars: 1500 });

function userText(item) {
  return (item.content ?? [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

// Финальный ответ моста — JSON по telegramResponseSchema ({ message, files }); в переписку
// идёт его текст. Промежуточные реплики агента — обычный текст.
function agentText(item) {
  const raw = typeof item.text === "string" ? item.text.trim() : "";
  if (!raw.startsWith("{")) return raw;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.message === "string") {
      const files = Array.isArray(parsed.files) ? parsed.files.filter((f) => typeof f === "string") : [];
      return [parsed.message.trim(), ...files.map((f) => `[файл] ${f}`)].filter(Boolean).join("\n");
    }
  } catch {}
  return raw;
}

/** Реплики ходов по порядку: [{ role: "user" | "agent", text }]. */
export function dialogueFromTurns(turns) {
  const entries = [];
  for (const turn of turns ?? []) {
    for (const item of turn?.items ?? []) {
      if (item?.type === "userMessage") {
        const text = userText(item);
        if (text) entries.push({ role: "user", text });
      } else if (item?.type === "agentMessage") {
        const text = agentText(item);
        if (text) entries.push({ role: "agent", text });
      }
    }
  }
  return entries;
}

/**
 * Переписка без последнего сообщения человека, если им она кончается: ход оборвался, не успев
 * получить номер, и это сообщение уйдёт агенту снова из очереди (docs/CODEX.md, «app-server
 * завершился сам»). Кончается ответом агента — ничего не убирается.
 */
export function withoutCutMessage(entries) {
  return entries.length && entries.at(-1).role === "user" ? entries.slice(0, -1) : entries;
}

/** Конец переписки прежнего потока; [] — если прочитать её не вышло. */
export async function readPreviousDialogue(request, threadId, { limits = CARRYOVER_LIMITS, log = console } = {}) {
  if (!threadId) return [];
  try {
    const page = await request("thread/turns/list", { threadId, limit: limits.turns, itemsView: "full", sortDirection: "desc" });
    const turns = Array.isArray(page?.data) ? [...page.data].reverse() : [];
    const entries = dialogueFromTurns(turns);
    if (entries.length) return entries;
  } catch (error) {
    log.warn?.(`[Codex] Переписку прежнего потока не прочитать постранично: ${error?.message ?? error}`);
  }
  try {
    const read = await request("thread/read", { threadId, includeTurns: true });
    return dialogueFromTurns((read?.thread?.turns ?? []).slice(-limits.turns));
  } catch (error) {
    log.warn?.(`[Codex] Переписку прежнего потока прочитать не удалось: ${error?.message ?? error}`);
    return [];
  }
}

/**
 * Текст для агента: конец переписки (с конца, пока влезает в maxChars), каждая реплика не
 * длиннее maxEntryChars. null — переносить нечего. Текст агенту всегда по-русски, как и
 * остальные служебные вставки панели.
 */
export function carryOverText(entries, { limits = CARRYOVER_LIMITS, t = translator("ru") } = {}) {
  if (!entries?.length) return null;
  const clip = (text) => (text.length > limits.maxEntryChars ? `${text.slice(0, limits.maxEntryChars)}…` : text);
  const lines = [];
  let size = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const { role, text } = entries[i];
    const line = `${t(role === "user" ? "codex.carryover.user" : "codex.carryover.agent")}: ${clip(text)}`;
    if (lines.length && size + line.length > limits.maxChars) break;
    lines.unshift(line);
    size += line.length + 2;
  }
  const omitted = entries.length - lines.length;
  return [
    t("codex.carryover.head_lost"),
    ...(omitted > 0 ? [t("codex.carryover.omitted", { count: omitted })] : []),
    "",
    lines.join("\n\n"),
    "",
    t("codex.carryover.tail"),
  ].join("\n");
}
