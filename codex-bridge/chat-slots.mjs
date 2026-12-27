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
// profile — профиль чата, с которым поток начат («сессия на чат»): сменился — поток новый.
export const THREAD_FIELDS = Object.freeze(["threadId", "initialized", "activeTurnId", "lastCompletedTurnId", "previousThreadId", "instructionsFingerprint", "carryOver", "profile"]);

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
    profile: text(source.profile),
  };
}

/**
 * Лимит подписки, в который упёрся чат ({ at, until }): в thread.json чата, чтобы после перезапуска
 * моста чат по-прежнему был «ЛИМИТ», пока срок не прошёл. Неверное — null. У общего слота поля нет:
 * там лимит — state.usageLimit, как было всегда.
 */
export function parseChatLimit(value) {
  if (!value || typeof value !== "object") return null;
  const at = typeof value.at === "string" && Number.isFinite(Date.parse(value.at)) ? value.at : null;
  const until = typeof value.until === "string" && Number.isFinite(Date.parse(value.until)) ? value.until : null;
  return at || until ? { at, until } : null;
}

/** Чей слот у сообщения чата chat ({ id, type }): в общем режиме — общий, иначе — ключ чата (или null). */
export function slotKeyOf(chat, { perChat = false } = {}) {
  return perChat ? chatKeyOf(chat) : SHARED_SLOT;
}

/** Каталог чата «сессии на чат»: state/chats/<ключ> (chatsDirOf таблицы движков). */
export const chatDirOf = (stateDir, key) => join(stateDir, "chats", key);

/** Файл потока слота чата. */
export const threadFileOf = (stateDir, key) => join(chatDirOf(stateDir, key), "thread.json");

/** Сколько отложенных навсегда потоков помнить (state.retiredThreadIds): их записи на диске — агенту. */
export const RETIRED_KEEP = 20;

/**
 * Потоки, к которым агент уже не вернётся (общий поток, который не вернуть; прежний поток чата
 * после «Начать заново» и /new), — в state.retiredThreadIds: их записи на диске остаются этого
 * агента (console-core/disk-usage.mjs), а не «прочим». Последние RETIRED_KEEP.
 */
export function retireThreads(state, ids) {
  const own = (Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string" && id);
  if (!own.length) return;
  state.retiredThreadIds = [...new Set([...(Array.isArray(state.retiredThreadIds) ? state.retiredThreadIds : []), ...own])].slice(-RETIRED_KEEP);
}

/**
 * Сколько ходов разных чатов идёт одновременно: в «сессии на чат» — min(maxLiveChats реестра,
 * maxConcurrency движка), у движка без предела (null) — maxLiveChats; в общем режиме ход один.
 * Модель этой машины (local, maxConcurrency 1) — по одному: очередь шлюза держит только его (B9).
 */
export function concurrencyLimit({ perChat = false, maxLiveChats = 3, maxConcurrency = null } = {}) {
  if (!perChat) return 1;
  const live = Number.isSafeInteger(maxLiveChats) && maxLiveChats > 0 ? maxLiveChats : 3;
  return Number.isSafeInteger(maxConcurrency) && maxConcurrency > 0 ? Math.min(live, maxConcurrency) : live;
}

/**
 * getState() — состояние моста (верхние поля — поток общего слота), saveState() — записать его.
 * strict — «сессия на чат»: уведомление без своего потока не достаётся никому (в общем режиме —
 * единственному слоту, как мост работал всегда). decorate(slot) — дополнить новый слот (профиль чата).
 * → слоты: ensure(key), get(key), all(), active(), slotByThread(id), slotFor(id, turnId), save(slot),
 *   unload(slot), switchMode(perChat).
 */
export function createChatSlots({ stateDir, getState, saveState, log = () => {}, strict = false, decorate = () => {} }) {
  const slots = new Map();

  function load(key) {
    try {
      const parsed = JSON.parse(stripBom(readFileSync(threadFileOf(stateDir, key), "utf8")));
      return { ...parseThreadRecord(parsed), limit: parseChatLimit(parsed?.limit) };
    } catch (error) {
      if (error?.code !== "ENOENT") log(`слот ${key}: thread.json не читается — поток с чистого листа (${error.message})`);
      return { ...parseThreadRecord(), limit: null };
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
    if (!slots.has(key)) {
      const slot = create(key);
      decorate(slot);
      slots.set(key, slot);
    }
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
     * Слот уведомления или вызова инструмента: по потоку, иначе по номеру идущего хода (turnId).
     * Без них — единственный слот, если он один и режим общий (так мост работал всегда); при
     * нескольких и в «сессии на чат» — ничей (null): чужое уведомление не достаётся другому чату.
     */
    slotFor(threadId, turnId = null) {
      const found = slotByThread(threadId);
      if (found) return found;
      const byTurn = turnId ? [...slots.values()].find((slot) => slot.activeTurn?.id === turnId) : null;
      if (byTurn) return byTurn;
      return !strict && slots.size === 1 ? [...slots.values()][0] : null;
    },
    /** Поток слота выгружен из app-server (простой, перезапуск app-server): следующий ход продолжит его (thread/resume). */
    unload(slot) {
      slot.threadId = null;
    },
    /** Записать поток слота. */
    save(slot) {
      if (slot.key === SHARED_SLOT) return saveState();
      writeFileAtomic(threadFileOf(stateDir, slot.key), `${JSON.stringify(slot.record, null, 2)}\n`);
      return Promise.resolve();
    },
    /**
     * Переход между режимами: в «сессию на чат» общий поток паркуется в state.shared, обратно —
     * возвращается, если общий за это время не начат заново. Идёт ход — режим не меняется
     * ("busy"): поток посреди хода не откладывают. Отложенный поток, который уже не вернуть
     * (общий начат заново или поверх него паркуется новый), уходит в state.retiredThreadIds —
     * его запись на диске остаётся агенту, а не «прочему». → "parked" | "restored" | "retired" |
     * "unchanged" | "busy".
     */
    switchMode(perChat) {
      if ([...slots.values()].some((slot) => slot.activeTurn)) return "busy";
      const state = getState();
      const fields = (from) => Object.fromEntries(THREAD_FIELDS.map((name) => [name, from[name] ?? null]));
      const retire = (record) => {
        retireThreads(state, [record?.threadId, record?.previousThreadId]);
        log(`отложенный общий поток ${record?.threadId ?? "—"} уже не вернуть: он остаётся на диске, агент продолжает нынешний`);
      };
      if (perChat && state.threadId) {
        if (state.shared?.threadId) retire(state.shared);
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
      if (!perChat && state.threadId && state.shared?.threadId) {
        retire(state.shared);
        state.shared = null;
        return "retired";
      }
      return "unchanged";
    },
  };
}
