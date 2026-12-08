// Каталоги чатов роутера: очередь на диске, состояние, id сессии, «свои» номера.
//
// Раскладка (docs/ЧАТЫ.md, «Где что лежит»):
//   <stateDir>\router\                 offset, журнал, status.json
//   <stateDir>\chats\<ключ>\            чат.json, session.id, state.json, queue\, inbox\, outbox\, memory\, control\
//   <consoleHome>\agents\<агент>\chats\<ключ>\   settings.json и mcp.json сессии — вне её досягаемости
//
// Ключ чата проверяется шаблоном на КАЖДОМ входе (isChatKey): он становится частью
// пути, и «dm-1\..\..» вывел бы запись за пределы каталога чатов.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { writeFileAtomic, stripBom } from "../console-core/fsutil.mjs";
import { isChatKey } from "../console-core/telegram-gate.mjs";

const OWNED_KEEP = 2000;

export function readJson(path, fallback = null) {
  try { return JSON.parse(stripBom(readFileSync(path, "utf8"))); } catch { return fallback; }
}

export function writeJson(path, value) {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

function assertKey(key) {
  if (!isChatKey(key)) throw new Error(`недопустимый ключ чата: ${String(key).slice(0, 40)}`);
  return key;
}

const QUEUE_NAME = /^\d{14}\.json$/;

export function createChatStore({ stateDir, consoleHome, agentId }) {
  const routerDir = join(stateDir, "router");
  const chatsDir = join(stateDir, "chats");
  const configRoot = join(consoleHome, "agents", agentId, "chats");
  mkdirSync(routerDir, { recursive: true });
  mkdirSync(chatsDir, { recursive: true });

  const dirOf = (key) => join(chatsDir, assertKey(key));
  const paths = (key) => {
    const dir = dirOf(key);
    return {
      dir,
      chat: join(dir, "chat.json"),
      session: join(dir, "session.id"),
      state: join(dir, "state.json"),
      owned: join(dir, "owned.json"),
      queue: join(dir, "queue"),
      inbox: join(dir, "inbox"),
      outbox: join(dir, "outbox"),
      memory: join(dir, "memory"),
      history: join(dir, "history.jsonl"),
      control: join(dir, "control"),
      configDir: join(configRoot, key),
      settings: join(configRoot, key, "settings.json"),
      prompt: join(configRoot, key, "prompt.md"),
      mcp: join(configRoot, key, "mcp.json"),
    };
  };

  function ensure(key, chat) {
    const p = paths(key);
    for (const d of [p.dir, p.queue, p.inbox, p.outbox, p.memory, p.control, p.configDir]) mkdirSync(d, { recursive: true });
    if (chat && !existsSync(p.chat)) writeJson(p.chat, { key, kind: chat.kind, chatId: String(chat.chatId), createdAt: new Date().toISOString() });
    return p;
  }

  function listKeys() {
    if (!existsSync(chatsDir)) return [];
    return readdirSync(chatsDir).filter(isChatKey).sort();
  }

  // --- очередь ---------------------------------------------------------------------
  // Одно сообщение — один файл. Имя — номер обновления Telegram с нулями: порядок
  // файлов = порядок прихода, а повторное получение того же обновления (роутер упал
  // между записью и сдвигом offset) не создаёт дубля.
  function enqueue(key, item) {
    const p = ensure(key, item.chat);
    const name = `${String(item.updateId).padStart(14, "0")}.json`;
    // Имя, которое очередь не прочитает, — ошибка, а не молчаливая потеря: до 01.12.2026
    // номера таймеров были длиннее, и задания «доставлялись» в никуда. Читать и такие
    // имена нельзя: старые потерянные задания выполнились бы все разом.
    if (!QUEUE_NAME.test(name)) throw new Error(`номер сообщения не годится для очереди: ${item.updateId}`);
    const path = join(p.queue, name);
    if (existsSync(path)) return false;
    writeJson(path, item);
    return true;
  }

  function queued(key) {
    const p = paths(key);
    if (!existsSync(p.queue)) return [];
    return readdirSync(p.queue).filter((n) => QUEUE_NAME.test(n)).sort()
      .map((n) => ({ ...readJson(join(p.queue, n), {}), file: join(p.queue, n) }))
      .filter((item) => item.updateId !== undefined);
  }

  function dequeue(items) {
    for (const item of items) rmSync(item.file, { force: true });
  }

  // --- запасная папка -------------------------------------------------------------
  // Сообщение, которое не легло в очередь СВОЕГО чата: offset общий, и держать его из-за
  // одного чата нельзя, а потерять сообщение — тоже.
  const unsavedDir = join(routerDir, "unsaved");
  function saveAside(key, item) {
    mkdirSync(unsavedDir, { recursive: true });
    writeJson(join(unsavedDir, `${String(item.updateId).padStart(14, "0")}.json`), { key: assertKey(key), item });
  }
  function listAside() {
    if (!existsSync(unsavedDir)) return [];
    return readdirSync(unsavedDir).filter((n) => QUEUE_NAME.test(n)).sort()
      .map((n) => ({ ...readJson(join(unsavedDir, n), {}), file: join(unsavedDir, n) }))
      .filter((x) => isChatKey(x.key) && x.item);
  }

  // --- сессия и состояние ----------------------------------------------------------
  function sessionId(key) {
    try {
      const id = readFileSync(paths(key).session, "utf8").trim();
      return /^[0-9a-f-]{36}$/i.test(id) ? id : null;
    } catch { return null; }
  }

  function newSessionId(key) {
    const id = randomUUID();
    ensure(key);
    writeFileAtomic(paths(key).session, `${id}\n`);
    return id;
  }

  function resetSession(key) {
    rmSync(paths(key).session, { force: true });
  }

  const readState = (key) => readJson(paths(key).state, {}) ?? {};
  function patchState(key, patch) {
    ensure(key);
    const next = { ...readState(key), ...patch, updatedAt: new Date().toISOString() };
    writeJson(paths(key).state, next);
    return next;
  }

  const readChat = (key) => readJson(paths(key).chat, null);

  // --- «свои» номера ---------------------------------------------------------------
  // Инструменты принимают message_id и file_id только из этого списка: номер чужого
  // чата модель могла бы прочитать в тексте или угадать, и правка/реакция ушла бы мимо.
  function owned(key) {
    const data = readJson(paths(key).owned, null);
    return { messages: Array.isArray(data?.messages) ? data.messages.map(String) : [], files: Array.isArray(data?.files) ? data.files : [] };
  }

  function addOwned(key, { messages = [], files = [] }) {
    const cur = owned(key);
    const m = [...cur.messages, ...messages.map(String)];
    const fileIds = new Set(cur.files.map((f) => f.file_id));
    const f = [...cur.files, ...files.filter((x) => x?.file_id && !fileIds.has(x.file_id))];
    writeJson(paths(key).owned, { messages: [...new Set(m)].slice(-OWNED_KEEP), files: f.slice(-OWNED_KEEP) });
  }

  // --- команды панели ---------------------------------------------------------------
  function takeControls(key) {
    const p = paths(key);
    if (!existsSync(p.control)) return [];
    const out = [];
    for (const n of readdirSync(p.control).filter((x) => x.endsWith(".json")).sort()) {
      const path = join(p.control, n);
      const cmd = readJson(path, null);
      rmSync(path, { force: true });
      if (cmd && typeof cmd.action === "string") out.push(cmd);
    }
    return out;
  }

  // --- лента чата ------------------------------------------------------------------
  // Telegram не отдаёт боту историю, а новая сессия чата (первая или после сброса) иначе
  // начинала бы с пустого места посреди разговора. Роутер пишет короткую ленту каждого
  // чата в его же папку (другим чатам она закрыта, как и вся папка) и отдаёт новой сессии
  // последние сообщения. Хранится до HISTORY_KEEP строк.
  const HISTORY_KEEP = 200;
  function appendHistory(key, entry) {
    const p = paths(key);
    mkdirSync(p.dir, { recursive: true });
    appendFileSync(p.history, `${JSON.stringify(entry)}\n`, "utf8");
    const lines = readFileSync(p.history, "utf8").split("\n").filter(Boolean);
    if (lines.length > HISTORY_KEEP * 1.5) writeFileAtomic(p.history, `${lines.slice(-HISTORY_KEEP).join("\n")}\n`);
  }
  function readHistory(key, n) {
    const p = paths(key);
    if (!existsSync(p.history)) return [];
    return readFileSync(p.history, "utf8").split("\n").filter(Boolean).slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  }

  return {
    routerDir, chatsDir, configRoot, paths, ensure, listKeys, enqueue, queued, dequeue, sessionId, newSessionId, resetSession,
    saveAside, listAside, readState, patchState, readChat, owned, addOwned, takeControls, appendHistory, readHistory,
  };
}
