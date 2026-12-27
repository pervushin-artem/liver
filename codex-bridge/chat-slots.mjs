// Слоты чатов моста Codex (docs/CODEX.md, «Несколько потоков»): у каждого слота свой поток
// Codex и свой идущий ход. Один app-server ведёт несколько потоков сразу — проверено
// исполнением (tests/test-codex-multithread-live.mjs, B1–B9).
//
// Ключ слота — "shared" (общий режим: все чаты агента в одном потоке, как было всегда) или
// ключ чата dm-<id> | grp-<id> («сессия на чат»). Где лежит поток слота:
// - общий слот — верхние поля state.json (threadId, activeTurnId…): у прежних агентов это их
//   нынешняя беседа, переносить ничего не нужно;
// - слот чата — state/chats/<ключ>/thread.json, те же поля.
// При переходе в «сессию на чат» общий поток паркуется в state.shared и возвращается при
// обратном переходе — как session.shared.id у агентов Claude (console-core/session-state.mjs).
//
// Живое (идущий ход, номер потока в этом запуске) — в объекте слота, на диске его нет.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { stripBom, writeFileAtomic } from "../console-core/fsutil.mjs";
import { chatKeyOf, isChatKey } from "../console-core/telegram-gate.mjs";

export const SHARED_SLOT = "shared";

/** Поля потока слота: у общего — верхние поля state.json, у чата — thread.json. */
export const THREAD_FIELDS = Object.freeze(["threadId", "initialized", "activeTurnId", "lastCompletedTurnId", "previousThreadId", "instructionsFingerprint", "carryOver"]);

const text = (value) => (typeof value === "string" && value ? value : null);

/** Поля потока из прочитанного JSON; неверные — пусто. */
export function parseThreadRecord(parsed = {}) {
  const source = parsed && typeof parsed === "object" ? parsed : {};
  return {
    threadId: text(source.threadId),
    initialized: Boolean(source.initialized),
    activeTurnId: text(source.activeTurnId),
    lastCompletedTurnId: text(source.lastCompletedTurnId),
    previousThreadId: text(source.previousThreadId),
    instructionsFingerprint: text(source.instructionsFingerprint),
    carryOver: text(source.carryOver),
  };
}

/** Чей слот у сообщения чата chat ({ id, type }): в общем режиме — общий, иначе — ключ чата (или null). */
export function slotKeyOf(chat, { perChat = false } = {}) {
  return perChat ? chatKeyOf(chat) : SHARED_SLOT;
}

/** Файл потока слота чата. */
export const threadFileOf = (stateDir, key) => join(stateDir, "chats", key, "thread.json");

/**
 * getState() — состояние моста (верхние поля — поток общего слота), saveState() — записать его.
 * → слоты: ensure(key), get(key), all(), active(), slotByThread(id), slotFor(id), save(slot), switchMode(perChat).
 */
export function createChatSlots({ stateDir, getState, saveState, log = () => {} }) {
  const slots = new Map();

  function load(key) {
    try { return parseThreadRecord(JSON.parse(stripBom(readFileSync(threadFileOf(stateDir, key), "utf8")))); }
    catch (error) {
      if (error?.code !== "ENOENT") log(`слот ${key}: thread.json не читается — поток с чистого листа (${error.message})`);
      return parseThreadRecord();
    }
  }

  function create(key) {
    if (key === SHARED_SLOT) {
      // record — сам state: поля общего потока остаются там, где лежали всегда.
      return { key, threadId: null, activeTurn: null, get record() { return getState(); } };
    }
    if (!isChatKey(key)) throw new Error(`неверный ключ слота: ${key}`);
    return { key, threadId: null, activeTurn: null, record: load(key) };
  }

  const ensure = (key) => {
    if (!slots.has(key)) slots.set(key, create(key));
    return slots.get(key);
  };

  /** Слот, которому принадлежит поток: по нынешнему потоку или по потоку идущего хода (/new сменил поток, а ход прежний ещё заканчивается). */
  const slotByThread = (threadId) => (threadId
    ? [...slots.values()].find((slot) => slot.threadId === threadId || slot.activeTurn?.threadId === threadId) ?? null
    : null);

  return {
    ensure,
    get: (key) => slots.get(key) ?? null,
    all: () => [...slots.values()],
    /** Слоты с идущим ходом. */
    active: () => [...slots.values()].filter((slot) => slot.activeTurn),
    slotByThread,
    /**
     * Слот уведомления или вызова инструмента. Без номера потока или с чужим номером — единственный
     * слот, если он один (так мост работал всегда); при нескольких — ничей (null).
     */
    slotFor(threadId) {
      const found = slotByThread(threadId);
      if (found) return found;
      return slots.size === 1 ? [...slots.values()][0] : null;
    },
    /** Записать поток слота. */
    save(slot) {
      if (slot.key === SHARED_SLOT) return saveState();
      writeFileAtomic(threadFileOf(stateDir, slot.key), `${JSON.stringify(slot.record, null, 2)}\n`);
      return Promise.resolve();
    },
    /**
     * Переход между режимами: в «сессию на чат» общий поток паркуется в state.shared, обратно —
     * возвращается, если общий за это время не начат заново. → "parked" | "restored" | "unchanged".
     */
    switchMode(perChat) {
      const state = getState();
      const fields = (from) => Object.fromEntries(THREAD_FIELDS.map((name) => [name, from[name] ?? null]));
      if (perChat && state.threadId) {
        state.shared = fields(state);
        Object.assign(state, parseThreadRecord());
        slots.delete(SHARED_SLOT);
        return "parked";
      }
      if (!perChat && !state.threadId && state.shared?.threadId) {
        Object.assign(state, parseThreadRecord(state.shared));
        state.shared = null;
        slots.delete(SHARED_SLOT);
        return "restored";
      }
      return "unchanged";
    },
  };
}
