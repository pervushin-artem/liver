// События таймеров: ящик агента (timers/inbox/<id>/), подпись событий ключом агента,
// запись события без дубля, история срабатываний. Часть таймеров панели
// (console-core/timers.mjs — корень, docs/ТАЙМЕРЫ.md).

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { historyFile, inboxDir, keyFile, timersDir } from "./timers-store.mjs";
import { localizeResult } from "./timers-text.mjs";

export const HISTORY_KEEP = 200;

/** Событие-сообщение от другого агента проекта (agent-mail.mjs): текст для агента в нём готов. */
export const MAIL_TIMER_ID = "mail";
export function isMailEvent(event) { return event?.timerId === MAIL_TIMER_ID; }

// --- подпись событий ---------------------------------------------------------------------
//
// Событие в inbox подписано ключом агента. Слушатель принимает только подписанное:
// подделать срабатывание (подсунуть агенту «задание от оператора») может лишь тот,
// кто читает ключ, а ключи лежат в каталоге консоли, закрытом агентам чужих проектов.

export function agentKey(agentId, env = process.env) {
  const path = keyFile(agentId, env);
  if (existsSync(path)) {
    const key = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(key)) return key;
  }
  mkdirSync(join(timersDir(env), "keys"), { recursive: true });
  const key = randomBytes(32).toString("hex");
  try {
    const fd = openSync(path, "wx");
    writeFileSync(fd, key);
    closeSync(fd);
    return key;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return readFileSync(path, "utf8").trim();   // создал соседний процесс — берём его
  }
}

function eventPayload(event) {
  return JSON.stringify([event.id, event.agent, event.timerId, event.scheduledFor, event.createdAt, event.title, event.prompt]);
}

export function signEvent(event, key) {
  return createHmac("sha256", Buffer.from(key, "hex")).update(eventPayload(event)).digest("hex");
}

export function verifyEvent(event, key) {
  if (!event || typeof event.sig !== "string" || !/^[0-9a-f]{64}$/.test(event.sig)) return false;
  const expected = Buffer.from(signEvent(event, key), "hex");
  return timingSafeEqual(expected, Buffer.from(event.sig, "hex"));
}

export function readInbox(agentId, env = process.env) {
  const dir = inboxDir(agentId, env);
  if (!existsSync(dir)) return [];
  const events = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    const event = readJsonOrDefault(path, null);
    if (event) events.push({ ...event, path });
  }
  return events.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

/** Создаёт событие; второе с тем же id не создаётся (O_EXCL) — защита от дубля. */
export function writeEvent(agentId, event, env) {
  const dir = inboxDir(agentId, env);
  mkdirSync(dir, { recursive: true });
  const signed = { ...event, sig: signEvent(event, agentKey(agentId, env)) };
  const path = join(dir, `${event.id}.json`);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(signed));
  try {
    if (existsSync(path)) return false;
    renameSync(tmp, path);
    return true;
  } finally { rmSync(tmp, { force: true }); }
}

// --- история и результат ------------------------------------------------------------------

export function record(timer, result, env, { keepLast = false } = {}) {
  if (!keepLast) timer.lastResult = result;
  try {
    const path = historyFile(timer.agent, env);
    mkdirSync(join(timersDir(env), "history"), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ timerId: timer.id, title: timer.title, ...result })}\n`);
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    if (lines.length > HISTORY_KEEP * 2) writeFileAtomic(path, `${lines.slice(-HISTORY_KEEP).join("\n")}\n`);
  } catch { /* история — удобство, не причина ронять доставку */ }
}

// t — переводчик веб-панели: detail строк — на его языке (resultText); без него — как записано.
export function readHistory(agentId, { env = process.env, limit = 20, t = null } = {}) {
  try {
    return readFileSync(historyFile(agentId, env), "utf8").split("\n").filter(Boolean).slice(-limit)
      .map((line) => JSON.parse(line)).map((line) => (t ? localizeResult(line, t) : line)).reverse();
  } catch { return []; }
}
