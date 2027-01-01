// «Сессия на чат» (docs/CODEX.md): профиль и папки слота чата, статус чатов для панели, выгрузка потока по простою, команды панели чату.
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { profileFor, readProfiles } from "../claude-router/chat-profiles.mjs";
import { createChatControls } from "../console-core/chat-controls.mjs";
import { consoleHome } from "../console-core/paths.mjs";
import { isChatKey } from "../console-core/telegram-gate.mjs";
import { limitActive, limitUntil } from "../console-core/usage-limit.mjs";
import { late } from "../console-core/wiring.mjs";
import { formatError } from "./bridge-util.mjs";
import { CHAT_HISTORY_TOOL } from "./chat-history-tool.mjs";
import { chatKeysOnDisk, chatState } from "./chat-router-status.mjs";
import { SHARED_SLOT, chatDirOf, parseThreadRecord, retireThreads } from "./chat-slots.mjs";
import { CHAT_TOOLS } from "./telegram-chat-tools.mjs";
import { TELEGRAM_ALBUM_REPLY_TOOL, TELEGRAM_FILE_REPLY_TOOL } from "./telegram-file-reply.mjs";

const DISK_RECHECK_MS = 30_000;

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createChatSessions(bridge) {
  const {
    approvedChats, chatRouting, chatStatus, imagesDir, inboxDir, localAgentId, loopGuard,
    outboxDir, ownerKey, ownerUserId, panelTools, perChat, restrictedFingerprint,
    restrictedInstructions, runtime, scheduleOwner, slots, state, stateDir, turnLimit,
  } = bridge;
  const { helpersWorking, runLifecycleTransition, saveState, slotKeyFor } = late(bridge, "мост Codex");

  // --- «сессия на чат» (docs/CODEX.md, «Сессия на чат») ----------------------------------------
  // Профиль чата — как у роутера Claude (claude-router/chat-profiles.mjs): личка владельца (id из
  // 2FA) — full, остальные — restricted; расширить можно chats.json под 2FA (снимок от лаунчера).
  // Без 2FA владельца нет — все чаты ограничены.
  const chatProfiles = (() => {
    if (!perChat || !ownerUserId) return {};
    const out = Object.fromEntries(Object.entries(readProfiles(consoleHome(), localAgentId || scheduleOwner)).filter(([, profile]) => profile === "restricted"));
    let full = [];
    try { full = JSON.parse(approvedChats || "{}")?.full ?? []; } catch { full = []; }
    for (const key of Array.isArray(full) ? full : []) if (isChatKey(key)) out[key] = "full";
    return out;
  })();
  /** Профиль слота: общий режим и общий слот — full. */
  const profileOf = (key) => (!perChat || key === SHARED_SLOT ? "full" : profileFor(key, { ownerId: ownerUserId, profiles: chatProfiles }));
  // Ограниченный профиль: инструменты только своего чата — без AgentMessage, таймеров и компьютера.
  const RESTRICTED_TOOL_NAMES = [TELEGRAM_FILE_REPLY_TOOL, TELEGRAM_ALBUM_REPLY_TOOL, CHAT_HISTORY_TOOL, ...CHAT_TOOLS].map((tool) => tool.name);
  /** Имена инструментов панели профиля. */
  const toolNamesOf = (profile) => panelTools.map((tool) => tool.name).filter((name) => profile === "full" || RESTRICTED_TOOL_NAMES.includes(name));

  /**
   * Новый слот: профиль, подпись и время для панели, команда панели, ждущая конца хода. У чата с
   * ограниченным профилем — свои inbox, outbox и images в state/chats/<ключ>: вложения и файлы
   * одного чата другому не отправить, а песочница его хода — только на чтение.
   */
  function decorateSlot(slot) {
    // limit — лимит подписки, в который упёрся чат (thread.json: переживает перезапуск моста);
    // blocked — самопроверка потока гостя не прошла (checkGuestThread): ходов нет до «Перезапустить».
    Object.assign(slot, { profile: profileOf(slot.key), label: "", lastActivity: null, idleTimer: null, after: null, limit: slot.key === SHARED_SLOT ? null : slot.record.limit ?? null, blocked: null, limited: null });
    if (!perChat || slot.key === SHARED_SLOT) return;
    const dir = chatDirOf(stateDir, slot.key);
    mkdirSync(dir, { recursive: true });
    if (slot.profile !== "restricted") return;
    const dirs = { inbox: join(dir, "inbox"), outbox: join(dir, "outbox"), images: join(dir, "images") };
    for (const path of Object.values(dirs)) mkdirSync(path, { recursive: true });
    slot.limited = { dirs, instructions: restrictedInstructions, fingerprint: restrictedFingerprint };
  }

  /** Настройка потока ограниченного профиля: свой канал инструментов; команды и просмотр картинок выключены (B8). */
  function restrictedThreadConfig() {
    return { ...runtime.panelServer.configFor("restricted"), "features.shell_tool": false, "features.unified_exec": false, "features.view_image": false };
  }

  /** Папки слота: у ограниченного чата — свои, иначе — папки агента. */
  const slotDirs = (slot) => slot?.limited?.dirs ?? { inbox: inboxDir, outbox: outboxDir, images: imagesDir };

  // Чаты обходят раз в секунду, а папки чатов заводит сам мост: с диска — при запуске и раз в 30 с.
  const disk = { at: 0, keys: [], activity: new Map() };
  function chatKeys() {
    if (Date.now() - disk.at >= DISK_RECHECK_MS) Object.assign(disk, { at: Date.now(), keys: chatKeysOnDisk(stateDir), activity: new Map() });
    return [...new Set([...disk.keys, ...slots.all().map((slot) => slot.key).filter(isChatKey)])];
  }

  /** Время последнего изменения потока чата на диске — подпись «когда» у спящего чата после перезапуска. */
  function lastActivityOnDisk(key) {
    if (!disk.activity.has(key)) {
      let at = null;
      try { at = statSync(join(chatDirOf(stateDir, key), "thread.json")).mtime.toISOString(); } catch { /* потока ещё не было */ }
      disk.activity.set(key, at);
    }
    return disk.activity.get(key);
  }

  /** Что писать в state/router/status.json (chat-router-status.mjs): чаты и их состояния. */
  function chatStatusSnapshot() {
    const queued = new Map();
    for (const item of state.queuedInputs) {
      const key = slotKeyFor(item.chatId, item.chatType);
      if (key) queued.set(key, (queued.get(key) ?? 0) + 1);
    }
    const keys = [...new Set([...chatKeys(), ...queued.keys()])];
    const chats = keys.map((key) => {
      const slot = slots.get(key);
      const queue = queued.get(key) ?? 0;
      const view = chatState({ slot, queued: queue, paused: key.startsWith("grp-") && loopGuard.paused(key), limitOn: Boolean(slot?.limit) && limitActive(state.usageLimit), helpers: helpersWorking(slot?.threadId) });
      return {
        key, label: slot?.label ?? "", profile: profileOf(key), state: view, pid: null, queue,
        lastActivity: slot?.lastActivity ?? lastActivityOnDisk(key), blocked: slot?.blocked ?? null,
        sessionId: slot?.threadId ?? slot?.record?.threadId ?? null, owner: key === ownerKey,
        limitUntil: view === "limit" ? limitUntil(state.usageLimit) : null,
      };
    });
    return { live: slots.active().length, maxLiveChats: turnLimit, chats };
  }


  /** Выгрузить поток слота из app-server (B5): следующий ход сначала продолжит его (thread/resume). */
  async function unloadSlot(slot) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
    const threadId = slot.threadId;
    if (!threadId || slot.activeTurn) return;
    slots.unload(slot);
    try { await runtime.appServer?.request("thread/unsubscribe", { threadId }); } catch (error) { console.warn(`[чаты] ${slot.key}: отписка от потока не удалась: ${formatError(error)}`); }
    console.log(`[чаты] ${slot.key}: поток ${threadId} выгружен`);
  }

  /** Простой чата: поток выгружается через idleMinutes после конца хода; посреди хода и при работающих помощниках — никогда. */
  function scheduleIdleUnload(slot) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      if (slot.activeTurn || runtime.stopping) return;
      if (helpersWorking(slot.threadId)) { scheduleIdleUnload(slot); return; }
      void runLifecycleTransition(() => unloadSlot(slot)).then(() => chatStatus?.write());
    }, chatRouting.idleMinutes * 60_000);
    slot.idleTimer.unref?.();
  }

  /**
   * Команда панели чату (stop, restart, reset-context, resume-loop), как у роутера Claude: посреди
   * хода поток не обрывается — команда ждёт конца хода (slot.after). stop и restart выгружают поток
   * (следующее сообщение продолжит тот же разговор), reset-context начинает чат с чистого листа.
   */
  async function applyChatAction(slot, action) {
    if (slot.activeTurn) { slot.after = action; return; }
    await unloadSlot(slot);
    if (action === "reset-context") {
      // thread.json не читается — номер прежнего потока неизвестен: он не ушёл бы в
      // retiredThreadIds, а его запись на диске стала бы «прочей». Команда ждёт прочтения файла.
      if (!slots.ready(slot)) { console.warn(`[чаты] ${slot.key}: thread.json не читается — «Начать заново» не выполнена, нажмите позже`); return; }
      // Прежний поток чата — агенту и дальше (место на диске), а не «прочему».
      retireThreads(state, [slot.record.threadId, slot.record.previousThreadId]);
      await saveState();
      Object.assign(slot.record, parseThreadRecord());
      await slots.save(slot);
      console.log(`[чаты] ${slot.key}: разговор начнётся заново`);
    }
  }

  const controls = createChatControls({ dirOf: (key) => join(chatDirOf(stateDir, key), "control"), log: (message) => console.warn(`[чаты] ${message}`) });
  function handleChatControls() {
    for (const { key, action } of controls.take(chatKeys())) {
      console.log(`[чаты] ${key}: команда панели ${action}`);
      const slot = slots.ensure(key);
      if (action === "resume-loop") { if (key.startsWith("grp-")) loopGuard.resume(key); continue; }
      if (action === "restart") slot.blocked = null;
      if (slot.activeTurn) { slot.after = slot.after === "reset-context" ? slot.after : action; continue; }
      void runLifecycleTransition(() => applyChatAction(slot, action)).then(() => chatStatus?.write(), chatActionFailed);
    }
  }

  /** Команда панели чату не выполнилась (например, не записалось состояние): строка, а не падение моста. */
  function chatActionFailed(error) {
    if (!error?.noted) console.warn(`[чаты] команда панели не выполнена: ${formatError(error)}`);
    chatStatus?.write();
  }

  /** Конец хода чата: время для панели, команда, ждавшая конца хода, иначе — отсчёт простоя. */
  function afterChatTurn(slot) {
    slot.lastActivity = new Date().toISOString();
    const action = slot.after;
    slot.after = null;
    if (action) void runLifecycleTransition(() => applyChatAction(slot, action)).then(() => chatStatus?.write(), chatActionFailed);
    else scheduleIdleUnload(slot);
    chatStatus?.write();
  }

  return {
    afterChatTurn, chatStatusSnapshot, decorateSlot, handleChatControls, profileOf,
    restrictedThreadConfig, slotDirs, toolNamesOf, unloadSlot,
  };
}
