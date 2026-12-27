// Кому в группе адресовано сообщение — с памятью о группе (docs/ЧАТЫ.md, «Адресат в группе»).
//
// Правила адресата — чистые функции console-core/telegram-gate.mjs (addressMessage). Здесь —
// то, что им нужно помнить между сообщениями, общее для роутера чатов Claude и моста Codex:
// - свои имена (имя бота в Telegram и имя агента в панели) и имена других ботов группы,
//   узнанные из их сообщений;
// - кто из ботов говорил последним — по каждой группе отдельно: короткий ответ человека
//   сразу после бота продолжает разговор с ним (continuationMinutes);
// - «первый откликнувшийся»: сообщение без адресата берёт тот агент машины, кто первым
//   создал отметку в <consoleHome>/runtime/chat-claims (O_EXCL). Отметки общие для всех
//   агентов консоли;
// - сторож петли ботов (claude-router/loop-guard.mjs): адресованное сообщение бота может
//   быть не пущено, а человек в чате — конец переписки ботов без человека.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { addressMessage, nameAliases } from "./telegram-gate.mjs";

/** Каталог отметок «первого откликнувшегося» — общий для всех агентов консоли. */
export const claimsDirOf = (consoleHome) => join(consoleHome, "runtime", "chat-claims");

/**
 * botUsername — имя своего бота; names — свои имена (имя бота, имя агента в панели);
 * continuationMinutes — сколько минут ответ человека продолжает разговор с ботом;
 * loop — сторож петли ({ admit(key, { fromBot }) }) или null.
 */
export function createGroupAddressing({ botUsername, names = [], continuationMinutes = 5, consoleHome, agentId, loop = null, now = () => Date.now() }) {
  const me = String(botUsername ?? "").toLowerCase();
  const myAliases = nameAliases(...names);
  const otherBots = new Map(); // ключ группы → Map(username → псевдонимы)
  const lastBot = new Map();   // ключ группы → { bot, at }
  const continuationMs = Math.max(0, Number(continuationMinutes ?? 5)) * 60_000;
  const claimsDir = claimsDirOf(consoleHome);

  /** Бот в группе: запомнить его имена; atMs — он только что говорил. */
  function noteBot(key, from, atMs) {
    if (!from?.is_bot || !from.username) return;
    const name = String(from.username).toLowerCase();
    if (name !== me) {
      if (!otherBots.has(key)) otherBots.set(key, new Map());
      otherBots.get(key).set(name, nameAliases(from.first_name));
    }
    if (atMs) lastBot.set(key, { bot: name, at: atMs });
  }

  /** Свой бот только что ответил в группе. */
  function noteOwnReply(key, atMs = now()) {
    lastBot.set(key, { bot: me, at: atMs });
  }

  /** Бот, с которым разговор ещё идёт (говорил последним и недавно), или null. */
  function recentBotOf(key, nowMs) {
    const last = lastBot.get(key);
    return last && continuationMs > 0 && nowMs - last.at <= continuationMs ? last.bot : null;
  }

  /** Отметка «отвечаю я» на сообщение без адресата; false — её уже взял другой агент. */
  function claimFirst(chatId, messageId) {
    mkdirSync(claimsDir, { recursive: true });
    const file = join(claimsDir, `${String(chatId).replace(/^-/, "")}-${Number(messageId)}.claim`);
    try { writeFileSync(file, agentId, { flag: "wx" }); return true; }
    catch (e) {
      if (e.code !== "EEXIST") return true;
      // Своя отметка — это повторный разбор того же сообщения, а не чужой ответ.
      try { return readFileSync(file, "utf8") === agentId; } catch { return false; }
    }
  }

  /**
   * Разобрать входящее сообщение чата key. access — снимок access.json (mentionPatterns),
   * unaddressed — правило для сообщений без адресата ("all" и т. п.).
   * → { addr — ответ addressMessage, answerable — отвечать ли на него, fromBot }.
   */
  function address(key, message, { mentionPatterns = [], unaddressed = "all" } = {}) {
    const atMs = (message.date ?? 0) * 1000 || now();
    if (message.reply_to_message?.from) noteBot(key, message.reply_to_message.from, 0);
    const known = { me: myAliases, others: Object.fromEntries(otherBots.get(key) ?? []) };
    const fromBot = message.from?.is_bot === true;
    const addr = addressMessage(message, botUsername, { mentionPatterns, unaddressed, names: known, recentBot: fromBot ? null : recentBotOf(key, atMs) });
    if (fromBot) noteBot(key, message.from, atMs);
    let answerable = addr.answerable;
    if (answerable && addr.needsClaim && !claimFirst(message.chat.id, message.message_id)) answerable = false;
    if (loop) {
      if (answerable && !loop.admit(key, { fromBot })) answerable = false;
      // Человек в чате — конец переписки ботов без человека, даже если писал он не этому боту.
      else if (!answerable && !fromBot) loop.admit(key, { fromBot: false });
    }
    return { addr, answerable, fromBot };
  }

  return { myAliases, noteBot, noteOwnReply, recentBotOf, claimFirst, address };
}
