// Входящие роутера: опрос getUpdates, команды лички, доступ и адресат, очередь чата на диске
// до сдвига offset, отложенные сообщения (router.mjs — корень сборки).
import { join } from "node:path";

import { readJsonOrDefault } from "../console-core/fsutil.mjs";
import { chatKeyOf, dmCommandGate, gateMessage } from "../console-core/telegram-gate.mjs";
import { describeMessage } from "../console-core/telegram-content.mjs";
import { noteSeenGroup } from "../console-core/seen-groups.mjs";
import { CHAT_UPDATES } from "../console-core/chat-log.mjs";
import { numberingRestarted, offsetForBot } from "../console-core/telegram-offset.mjs";
import { late } from "../console-core/wiring.mjs";
import { writeJson } from "./chat-store.mjs";

/** Сообщение не записано никуда: подтверждать его Telegram нельзя. */
class NotStored extends Error {}

/** Зависимости — из объекта роутера: значения сразу, функции других модулей — при вызове (late). */
export function createInbound(router) {
  const { spec, stateDir, store, log, token, tg, chatLog, relay, addressing, busy, labels, botUsername, ownerId, chatRouting, loadAccess, saveAccess, panelCommands, retryMs: RETRY_MS } = router;
  const { dispatch, sendService } = late(router, "роутер чатов");

  const COMMAND_RE = /^\/(start|help|status)(?:@([A-Za-z0-9_]+))?(?:\s|$)/;
  async function handleCommand(message, name) {
    const access = loadAccess();
    const gated = dmCommandGate(access, message);
    if (gated?.save) saveAccess(access);
    if (!gated) return;
    const chatId = message.chat.id;
    let text;
    if (name === "start") text = "This bot bridges Telegram to a Claude Code session.\n\nTo pair:\n1. DM me anything — you'll get a 6-char code\n2. In Claude Code: /telegram:access pair <code>\n\nAfter that, DMs here reach that session.";
    else if (name === "help") text = "Messages you send here route to a paired Claude Code session. Text and photos are forwarded; replies and reactions come back.\n\n/start — pairing instructions\n/status — check your pairing state";
    else if (access.allowFrom.includes(gated.senderId)) text = `Paired as ${message.from.username ? `@${message.from.username}` : gated.senderId}.`;
    else {
      const pend = Object.entries(access.pending).find(([, p]) => p.senderId === gated.senderId);
      text = pend ? `Pending pairing — run in Claude Code:\n\n/telegram:access pair ${pend[0]}` : "Not paired. Send me a message to get a pairing code.";
    }
    await sendService(chatId, text).catch(() => {});
  }

  // Группа, где бот есть, но её нет в списке доступа: сообщение отбрасывается, как всегда, а
  // группа отмечается для карточки доступа веб-панели (console-core/seen-groups.mjs).
  function noteUnallowedGroup(message) {
    const chat = message.chat;
    if (chat?.type !== "group" && chat?.type !== "supergroup") return;
    try { if (loadAccess().groups[String(chat.id)]) return; } catch { return; }
    noteSeenGroup(stateDir, { chatId: chat.id, title: chat.title }, { log: log.error });
  }

  async function handleUpdate(update) {
    if (update.callback_query) {
      if (panelCommands?.isCallback(update.callback_query)) await panelCommands.callback(update.callback_query);
      else await relay.handleCallback(update.callback_query);
      return;
    }
    // Правка человека хода не начинает: лента просто показывает то, что теперь в чате.
    if (update.edited_message) { chatLog.edited(update.edited_message); return; }
    if (update.message_reaction) { chatLog.reacted(update.message_reaction); return; }
    const message = update.message;
    if (!message) return;
    noteUnallowedGroup(message);
    // Команды владельца (/restart, /model, /effort, /liver) исполняет панель, а не сессия: до очереди чата
    // они не доходят (console-core/telegram-commands.mjs).
    if (panelCommands?.isCommand(message, botUsername)) {
      const access = loadAccess();
      const known = message.chat?.type === "private" ? Boolean(dmCommandGate(access, message)) : Boolean(access.groups[String(message.chat?.id)]);
      await panelCommands.command(message, { known });
      return;
    }
    const cmd = COMMAND_RE.exec(message.text ?? "");
    const firstEntity = message.entities?.[0];
    if (cmd && firstEntity?.type === "bot_command" && firstEntity.offset === 0 && (!cmd[2] || cmd[2].toLowerCase() === botUsername.toLowerCase())) {
      await handleCommand(message, cmd[1]);
      return;
    }
    const described = describeMessage(message);
    if (!described) return;
    const access = loadAccess();
    const verdict = gateMessage(access, message, botUsername);
    if (verdict.save) saveAccess(access);
    if (verdict.action === "drop") return;
    if (verdict.action === "pair") {
      await sendService(message.chat.id, `${verdict.isResend ? "Still pending" : "Pairing required"} — run in Claude Code:\n\n/telegram:access pair ${verdict.code}`).catch(() => {});
      return;
    }
    const key = chatKeyOf(message.chat);
    if (!key) return;
    // Кому адресовано (docs/ЧАТЫ.md, «Адресат в группе»). Видит сессия всё, но отвечать
    // может только на адресованное ей: остальное ложится в очередь как контекст, хода не
    // начинает, и номер такого сообщения в «свои» не попадает (reply_to/react отвергнут).
    const policy = chatRouting.groups?.[String(message.chat.id)]?.unaddressed ?? chatRouting.unaddressed ?? "all";
    const { addr, answerable, fromBot } = addressing.address(key, message, { mentionPatterns: access.mentionPatterns ?? [], unaddressed: policy });
    if (!answerable) log(`чат ${key}: сообщение ${message.message_id} — только контекст (${addr.reason})`);
    const reactions = chatLog.received(message);
    labels.set(key, message.chat.title || message.from?.username || "");
    const item = {
      updateId: update.update_id, chat: { kind: key.startsWith("dm-") ? "dm" : "grp", chatId: String(message.chat.id) },
      messageId: String(message.message_id), user: message.from?.username ?? String(message.from?.id ?? ""), userId: String(message.from?.id ?? ""),
      ts: new Date((message.date ?? 0) * 1000).toISOString(), text: described.text, fromBot, addressing: addr.header, contextOnly: !answerable,
      ...(ownerId && String(message.from?.id ?? "") === ownerId ? { fromOwner: true } : {}),
      ...(described.attachment ? { attachment: described.attachment } : {}), ...(described.photo ? { photo: { file_id: described.photo.file_id } } : {}),
      ...(described.motion ? { motion: described.motion } : {}), ...(reactions ? { reactions } : {}),
      receivedAt: Date.now(),
    };
    const files = [described.attachment, described.photo, described.motion].filter(Boolean).map((a) => ({ file_id: a.file_id }));
    const owned = { messages: answerable ? [item.messageId] : [], files };
    try {
      storeInbound(key, item, owned);
    }
    catch (e) {
      log.error(`чат ${key}: сообщение ${item.messageId} не легло в очередь (${e.message}) — отложено`);
      try { store.saveAside(key, { ...item, owned }); }
      catch (e2) { throw new NotStored(e2.message); }
    }
    // Лента — только подсказка новой сессии: её сбой сообщение не задерживает.
    try { store.appendHistory(key, { id: item.messageId, ts: item.ts, user: item.user || item.userId, ...(fromBot ? { bot: true } : {}), text: String(item.text ?? "").slice(0, 600) }); }
    catch (e) { log.error(`чат ${key}: лента не записана: ${e.message}`); }
    if (!answerable) return;
    if (!fromBot) busy.received(message);
    void tg.call("sendChatAction", { chat_id: message.chat.id, action: "typing" }).catch(() => {});
    if (access.ackReaction) void tg.call("setMessageReaction", { chat_id: message.chat.id, message_id: message.message_id, reaction: [{ type: "emoji", emoji: access.ackReaction }] }).catch(() => {});
  }

  // Номера — до очереди: ответить на сообщение можно, только если его номер записан.
  // Повтор безопасен: оба шага не дублируют записанное.
  function storeInbound(key, item, owned) {
    store.ensure(key, item.chat);
    store.addOwned(key, owned);
    store.enqueue(key, item);
  }

  // Отложенные сообщения возвращаются в очередь своего чата. Файл не удалился — второй раз
  // в очередь это сообщение не ставим.
  const restored = new Set();
  let asideAt = 0;
  function restoreAside() {
    if (Date.now() < asideAt) return;
    asideAt = Date.now() + RETRY_MS;
    for (const { key, item, file } of store.listAside()) {
      try {
        if (!restored.has(file)) {
          const { owned, ...rest } = item;
          storeInbound(key, rest, owned ?? {});
          restored.add(file);
          log(`чат ${key}: отложенное сообщение ${item.messageId} вернулось в очередь`);
        }
        store.dropAside(file);
        restored.delete(file);
      } catch { /* чат ещё сломан или файл занят — в следующий раз */ }
    }
  }

  // offset живёт рядом со статусом. Сдвигается ТОЛЬКО после того, как все обновления
  // пачки разобраны и сообщения лежат в очередях на диске. Рядом с ним — id бота: токен сменили на
  // другого бота — его номера с нуля (console-core/telegram-offset.mjs).
  const offsetFile = join(store.routerDir, "offset.json");
  const savedOffset = readJsonOrDefault(offsetFile, {});
  const { botId, otherBot, offset: startOffset } = offsetForBot(savedOffset, token);
  let offset = startOffset;
  const saveOffset = () => writeJson(offsetFile, { offset, botId });
  if (otherBot) log.warn(`токен — другого бота (прежний ждал с ${savedOffset.offset}) — принимаю с начала`);
  if (savedOffset?.botId !== botId) {
    try { saveOffset(); } catch (error) { log.error(`смещение опроса не записано: ${error.message} — запишется с первым сообщением`); }
  }
  async function pollOnce(signal) {
    const updates = await tg.call("getUpdates", { offset, timeout: Number(spec.pollTimeoutSeconds ?? 25), allowed_updates: [...CHAT_UPDATES, "callback_query"] }, { signal, timeoutMs: 60_000 });
    if (numberingRestarted(updates, offset)) {
      log.warn(`номера обновлений Telegram начались заново (ждали с ${offset}) — принимаю с начала`);
      offset = 0;
    }
    for (const update of updates) {
      try { await handleUpdate(update); }
      catch (e) {
        if (e instanceof NotStored) {
          // Записать некуда (например, кончилось место): это и следующие обновления не
          // подтверждаем, Telegram отдаст их снова. Разобранные до него — подтверждаем.
          try { saveOffset(); } catch (error) { log.error(`смещение опроса не записано: ${error.message} — после перезапуска Telegram повторит уже разобранное`); }
          throw e;
        }
        log.error(`обновление ${update.update_id} не разобрано: ${e.message}`);
      }
      offset = Math.max(offset, Number(update.update_id) + 1);
    }
    if (updates.length) saveOffset();
    if (updates.length) void dispatch();
  }

  return { pollOnce, restoreAside, currentOffset: () => offset };
}
