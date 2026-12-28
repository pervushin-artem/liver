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
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";

import { readJsonOptional, readJsonOrDefault, readJsonState, writeFileAtomic } from "../console-core/fsutil.mjs";
import { isChatKey } from "../console-core/telegram-gate.mjs";

const OWNED_KEEP = 2000;

export function writeJson(path, value) {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

function assertKey(key) {
  if (!isChatKey(key)) throw new Error(`недопустимый ключ чата: ${String(key).slice(0, 40)}`);
  return key;
}

const QUEUE_NAME = /^\d{14}\.json$/;

/**
 * onProblem(text) — строка в журнал роутера: файл состояния чата испорчен (отложен рядом) или
 * не читается и не пишется (запись пропущена, правка ждёт в памяти). Сказано один раз на серию.
 * retryMs — как часто, пока файл в беде, пробовать записать его снова (между попытками правки
 * копятся в памяти без ожидания на диске).
 */
export function createChatStore({ stateDir, consoleHome, agentId, onProblem = () => {}, retryMs = 10_000 }) {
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
      .map((n) => ({ ...readJsonOrDefault(join(p.queue, n), {}), file: join(p.queue, n) }))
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
      .map((n) => ({ ...readJsonOrDefault(join(unsavedDir, n), {}), file: join(unsavedDir, n) }))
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

  // --- файлы состояния: прочитать, поправить, записать ---------------------------------
  // state.json и owned.json пишутся поверх прочитанного. Испорченный — откладывается рядом
  // (<имя>.corrupt-<время>), строка в журнал, начало с чистого. Не читается (антивирус держит
  // файл дольше короткого повтора) или не пишется — записи нет: пустое поверх живого стёрло бы
  // его. Правка ждёт в памяти (pending) и ляжет следующей удачной записью. Читающие видят
  // последнее прочитанное или записанное (known) с правками из памяти, а не пустое: иначе на
  // время беды сторож петли забыл бы паузу, а инструменты — «свои» номера. Горячий путь
  // роутера: ни исключения, ни долгого ожидания — файл в беде пробуется не чаще раза в retryMs.
  const pending = { state: new Map(), owned: new Map() };
  const known = new Map();      // путь → последнее прочитанное или записанное
  const troubled = new Map();   // путь → когда пробовать снова
  const says = (text) => { try { onProblem(text); } catch { /* журнал не важнее хода */ } };
  function trouble(path, text) {
    if (!troubled.has(path)) says(text);
    troubled.set(path, Date.now() + retryMs);
  }
  const why = (error) => error?.code ?? error?.message ?? String(error);
  /** Прочитать для показа: не читается или испорчен — последнее известное, иначе fallback. */
  function readKnown(path, fallback) {
    try {
      const value = readJsonOptional(path);
      known.set(path, value);
      return value ?? fallback;
    } catch { return known.get(path) ?? fallback; }
  }
  /** Записать поверх прочитанного: merge(прочитанное или null) → новое. false — записи не было. */
  function rewrite(key, path, merge) {
    if ((troubled.get(path) ?? 0) > Date.now()) return false;
    let current;
    try {
      current = readJsonState(path, {
        onCorrupt: ({ aside, error }) => says(`чат ${key}: ${basename(path)} испорчен (${error.message}) — отложен в ${basename(aside)}, начат заново`),
      });
    } catch (error) {
      trouble(path, `чат ${key}: ${basename(path)} не читается (${why(error)}) — запись пропущена, правка ждёт в памяти до следующей`);
      return false;
    }
    const next = merge(current);
    try { writeJson(path, next); } catch (error) {
      trouble(path, `чат ${key}: ${basename(path)} не записан (${why(error)}) — правка ждёт в памяти до следующей`);
      return false;
    }
    known.set(path, next);
    if (troubled.delete(path)) says(`чат ${key}: ${basename(path)} снова записывается`);
    return true;
  }

  const readState = (key) => ({ ...readKnown(paths(key).state, {}), ...pending.state.get(key) });
  function patchState(key, patch) {
    const path = paths(key).state;
    const change = { ...pending.state.get(key), ...patch, updatedAt: new Date().toISOString() };
    let next = null;
    try {
      ensure(key);
      if (rewrite(key, path, (current) => (next = { ...current, ...change }))) {
        pending.state.delete(key);
        return next;
      }
    } catch (error) { trouble(path, `чат ${key}: папка чата не создана (${why(error)}) — правка ждёт в памяти до следующей`); }
    pending.state.set(key, change);
    return { ...known.get(path), ...change };
  }

  const readChat = (key) => readJsonOrDefault(paths(key).chat, null);

  // --- «свои» номера ---------------------------------------------------------------
  // Инструменты принимают message_id и file_id только из этого списка: номер чужого
  // чата модель могла бы прочитать в тексте или угадать, и правка/реакция ушла бы мимо.
  const ownedOf = (data) => ({
    messages: Array.isArray(data?.messages) ? data.messages.map(String) : [],
    files: Array.isArray(data?.files) ? data.files : [],
  });
  function mergeOwned(cur, { messages = [], files = [] }) {
    const m = [...cur.messages, ...messages.map(String)];
    const fileIds = new Set(cur.files.map((f) => f.file_id));
    const f = [...cur.files, ...files.filter((x) => x?.file_id && !fileIds.has(x.file_id))];
    return { messages: [...new Set(m)].slice(-OWNED_KEEP), files: f.slice(-OWNED_KEEP) };
  }
  function owned(key) {
    const disk = ownedOf(readKnown(paths(key).owned, null));
    const wait = pending.owned.get(key);
    return wait ? mergeOwned(disk, wait) : disk;
  }

  function addOwned(key, { messages = [], files = [] }) {
    // Не записалось — номера ждут в памяти: иначе правка и реакция на только что отправленное
    // сообщение получили бы отказ «не своё».
    const add = mergeOwned(pending.owned.get(key) ?? ownedOf(null), { messages, files });
    if (rewrite(key, paths(key).owned, (current) => mergeOwned(ownedOf(current), add))) pending.owned.delete(key);
    else pending.owned.set(key, add);
  }

  // --- команды панели ---------------------------------------------------------------
  function takeControls(key) {
    const p = paths(key);
    if (!existsSync(p.control)) return [];
    const out = [];
    for (const n of readdirSync(p.control).filter((x) => x.endsWith(".json")).sort()) {
      const path = join(p.control, n);
      const cmd = readJsonOrDefault(path, null);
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
