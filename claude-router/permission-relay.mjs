// Подтверждения действий сессий чатов — только владельцу, только кнопками.
//
// Сессия с профилем full (личка владельца или чат, которому владелец расширил профиль
// под 2FA) спрашивает разрешение через --permission-prompt-tool. Вопрос уходит в личку
// ВЛАДЕЛЬЦА с кнопками; нажатие принимается только от id владельца. Ответа нет за
// timeoutMs — отказ. Ограниченный профиль не спрашивает никого: у него режим dontAsk, а
// если вопрос всё же пришёл, ответ — отказ. Текстовое «yes abcde», которое принимает
// плагин, здесь не действует: в группе его мог бы написать кто угодно.

import { randomInt } from "node:crypto";

import { translator } from "../console-core/i18n.mjs";
import { serviceText } from "../console-core/service-text.mjs";
import { describePermission } from "../console-core/permission-summary.mjs";

const ALPHABET = "abcdefghijkmnopqrstuvwxyz"; // без «l», как у плагина
const newId = () => Array.from({ length: 5 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
const deny = (message) => ({ text: JSON.stringify({ behavior: "deny", message }) });

const PART_CHARS = 3500; // предел Telegram — 4096 знаков вместе с заголовком части
/** Длиннее человек не прочитает — такое действие отклоняется, а не показывается обрезанным. */
export const MAX_PARTS = 5;

/**
 * Невидимые знаки — кодами. Управляющие, форматирующие (смена направления, нулевая
 * ширина), разделители строк, вариации, теги и «пустые» буквы меняют вид команды, а не
 * её действие. Перевод строки остаётся: он виден.
 */
export function visibleText(text) {
  return String(text).replace(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Default_Ignorable_Code_Point}]/gu,
    (char) => `\\u{${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}}`);
}

/** Части не больше PART_CHARS; пара суррогатов (эмодзи) не разрывается. */
function splitParts(text) {
  const parts = [];
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + PART_CHARS, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    parts.push(text.slice(at, end));
    at = end;
  }
  return parts;
}

// Тексты для владельца — на языке панели: t (ключи permission.* в locales/). Роутер
// передаёт переводчик, который берёт язык при каждом вопросе. Ответ агенту при отказе —
// по-русски: на него опирается памятка агента.
// onDecision({ tool, decision }) — решение владельца (allow, deny, timeout) для истории агента:
// только имя инструмента, без самого действия.
export function createPermissionRelay({ tg, ownerId, timeoutMs = 10 * 60_000, log = () => {}, onChange = () => {}, onDecision = () => {}, t = translator("ru"), dirs = [] }) {
  const pending = new Map();

  function settle(id, behavior, why, decision = behavior) {
    const p = pending.get(id);
    if (!p) return false;
    pending.delete(id);
    clearTimeout(p.timer);
    p.resolve(behavior === "allow" ? { text: JSON.stringify({ behavior: "allow", updatedInput: JSON.parse(p.input) }) } : deny(why));
    onChange();
    try { onDecision({ tool: p.tool, decision }); } catch { /* история — не повод сорвать ответ */ }
    return true;
  }

  return {
    waiting(key) { return [...pending.values()].some((p) => p.key === key); },
    async request({ key, label, profile, args }) {
      if (profile !== "full") return deny("у этого чата ограниченный профиль: подтверждать действия некому");
      if (!ownerId) return deny("владелец не задан (нужна 2FA): подтверждать действия некому");
      const id = newId();
      // Вход замораживается строкой: показывается и при согласии исполняется именно она.
      // Раньше показывались первые 600 знаков без пометки, а исполнялось всё.
      let frozen;
      let parts;
      try {
        frozen = JSON.stringify(args?.input ?? {});
        parts = splitParts(visibleText(JSON.stringify({ tool_name: String(args?.tool_name ?? "?"), input: JSON.parse(frozen) }, null, 1)));
      } catch {
        return deny("действие не удалось показать владельцу целиком");
      }
      if (parts.length > MAX_PARTS) return deny("действие слишком длинное, чтобы показать его владельцу целиком: разбейте его на части");
      const name = visibleText(String(label ?? "").replace(/\s+/g, " ")).slice(0, 60);
      const where = name ? `«${name}» (${key})` : key;
      // Что и почему — человеческими словами (как у плагина); само действие — в частях выше.
      const { action, reason } = describePermission(String(args?.tool_name ?? "?"), frozen, dirs, (k, params) => t(`permission.${k}`, params));
      // Вопрос и части пишет роутер, а не сессия: с пометкой панели (console-core/service-text.mjs).
      const text = serviceText(t("permission.chat_asks", { where, parts: parts.length, action: visibleText(action), reason: visibleText(reason) }), t);
      let sent;
      try {
        // Кнопки — последними: не дошла любая часть — кнопок нет и разрешить нельзя.
        for (const [i, part] of parts.entries()) {
          await tg.call("sendMessage", { chat_id: ownerId, text: serviceText(`${t("permission.part", { id, n: i + 1, total: parts.length })}\n${part}`, t) });
        }
        sent = await tg.call("sendMessage", { chat_id: ownerId, text, reply_markup: { inline_keyboard: [[{ text: t("permission.allow"), callback_data: `perm:allow:${id}` }, { text: t("permission.deny"), callback_data: `perm:deny:${id}` }]] } });
      } catch (e) {
        log(`запрос разрешения не отправлен владельцу: ${e.message}`);
        return deny("запрос разрешения не дошёл до владельца");
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (settle(id, "deny", "нет ответа оператора за отведённое время: это не «нет» — продолжай другие задачи, а вопрос задай владельцу сообщением", "timeout")) {
            void tg.call("editMessageText", { chat_id: ownerId, message_id: sent.message_id, text: `${text}\n\n${t("permission.timeout_note", { minutes: Math.max(1, Math.round(timeoutMs / 60_000)) })}` }).catch(() => {});
          }
        }, timeoutMs);
        pending.set(id, { key, tool: String(args?.tool_name ?? "?"), input: frozen, resolve, timer, messageId: sent.message_id, text });
        onChange();
      });
    },
    async handleCallback(cq) {
      const m = /^perm:(allow|deny):([a-km-z]{5})$/.exec(String(cq?.data ?? ""));
      const answer = (t) => tg.call("answerCallbackQuery", { callback_query_id: cq.id, ...(t ? { text: t } : {}) }).catch(() => {});
      if (!m) return answer();
      if (!ownerId || String(cq.from?.id) !== ownerId) return answer(t("permission.not_owner"));
      const [, behavior, id] = m;
      const p = pending.get(id);
      if (!p) return answer(t("permission.closed"));
      settle(id, behavior, "отказано владельцем");
      const label = behavior === "allow" ? t("permission.allowed") : t("permission.denied");
      await answer(label);
      await tg.call("editMessageText", { chat_id: ownerId, message_id: p.messageId, text: `${p.text}\n\n${label}` }).catch(() => {});
    },
    pendingCount() { return pending.size; },
  };
}
