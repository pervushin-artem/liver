// Сколько панель читает и пишет на диск в покое и на обычном сообщении: лента чата, обход таймеров,
// пульс демона, копия расписания агента. Шаг checks.yml «Measure storage»; только отчёт — валит лишь
// неверный ответ (код 1).
//
//   node tools/measure-storage.mjs [--core <каталог console-core>] [--mb <лента чата>] [--label <имя>]
//
// Считаются байты и вызовы самой fs (подмена функций модуля), а не время: числа одинаковы на любой
// машине. Файл-замок (запись по дескриптору) — отдельным числом: он живёт миллисекунды, а данные не меняет. --core — другая копия ядра: сравнить две версии кода.

import fs, { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMain } from "../console-core/platform/is-main.mjs";

const MB = 1024 * 1024;
const PASSES = 20;

/** Параметры командной строки → { core, mb, label }. */
export function parseArgs(argv) {
  const out = { core: fileURLToPath(new URL("../console-core/", import.meta.url)), mb: 15, label: `${process.platform}-${process.arch}` };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, "");
    if (!Object.hasOwn(out, name) || argv[i + 1] === undefined) throw new Error(`unknown option ${argv[i]}`);
    out[name] = name === "mb" ? Number(argv[i + 1]) : argv[i + 1];
  }
  if (!(out.mb > 0)) throw new Error("--mb: a number > 0");
  return out;
}

/** Счётчик чтений и записей fs; stop() возвращает настоящие функции. */
function countFs() {
  const count = { read: 0, written: 0, writes: 0, locks: 0 };
  const original = {};
  let depth = 0; // appendFileSync сама зовёт writeFileSync: считается только внешний вызов
  const patch = (name, note) => {
    original[name] = fs[name];
    fs[name] = (...args) => {
      depth++;
      try {
        const result = original[name](...args);
        if (depth === 1) note(result, args);
        return result;
      } finally { depth--; }
    };
  };
  const wrote = (_result, [target, data]) => {
    if (typeof target === "number") { count.locks++; return; }
    count.writes++;
    count.written += Buffer.byteLength(data);
  };
  patch("readFileSync", (result) => { count.read += Buffer.byteLength(result); });
  patch("readSync", (bytes) => { count.read += bytes; });
  patch("writeFileSync", wrote);
  patch("appendFileSync", wrote);
  syncBuiltinESMExports();
  return { count, stop: () => { Object.assign(fs, original); syncBuiltinESMExports(); } };
}

export async function measure({ core, mb }) {
  const dir = mkdtempSync(join(tmpdir(), "liver-storage-"));
  const counter = countFs();
  const load = (name) => import(pathToFileURL(join(resolve(core), name)).href);
  const spent = (fn) => {
    const before = { ...counter.count };
    fn();
    return Object.fromEntries(Object.entries(counter.count).map(([k, v]) => [k, v - before[k]]));
  };
  const passes = (fn) => spent(() => { for (let i = 0; i < PASSES; i++) fn(); });
  try {
    const { chatLogFile, createChatLog } = await load("chat-log.mjs");
    const timers = await load("timers.mjs");
    const { refreshAgentSchedule } = await load("durable-schedule.mjs");
    const env = { ...process.env, AGENT_CONSOLE_HOME: join(dir, "home") };

    const chat = 7001;
    const file = chatLogFile(dir, chat);
    mkdirSync(join(dir, "chat-log"));
    const line = (id) => `${JSON.stringify({ id, at: "2026-11-03T12:00:00.000Z", ...(id % 2 ? { from: "person" } : { mine: true }), text: "слово ".repeat(15) })}\n`;
    const total = Math.ceil((mb * MB) / Buffer.byteLength(line(100_000)));
    fs.writeFileSync(file, Array.from({ length: total }, (_, i) => line(i + 1)).join(""));
    const log = createChatLog({ fileFor: () => file });
    const received = spent(() => log.received({ message_id: total + 1, date: 1, chat: { id: chat }, from: { id: 1, username: "person" }, text: "привет" }));
    const found = spent(() => { if (log.message(chat, total + 1)?.text !== "привет") throw new Error("the message is not in the chat log"); });

    const later = new Date(Date.now() + 3600_000).toISOString();
    timers.saveTimers({ ...timers.emptyTimers(), timers: [{ id: "t1", agent: "helper", title: "t", prompt: "p", enabled: true, schedule: { kind: "interval", everyMinutes: 60 }, nextFireAt: later }] }, env);
    const tick = passes(() => timers.tick({ env }));
    timers.claimDaemon(env);
    const beat = passes(() => { if (!timers.heartbeat(env)) throw new Error("the daemon lost its place"); });

    const transcript = join(dir, "t.jsonl");
    fs.writeFileSync(transcript, "{}\n");
    refreshAgentSchedule(dir, transcript, Date.now());
    const sweep = passes(() => refreshAgentSchedule(dir, transcript, Date.now(), { onSaved: (ok) => { if (!ok) throw new Error("the schedule copy is not saved"); } }));
    return { received, found, tick, beat, sweep };
  } finally {
    counter.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

if (isMain(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = await measure(options);
    const names = { received: "chat message", found: "find a message", tick: `${PASSES} idle timer passes`, beat: `${PASSES} daemon beats`, sweep: `${PASSES} unchanged schedule sweeps` };
    const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
    console.log(`storage ${options.label}: chat log ${options.mb} MB; ${Object.entries(result).map(([key, { read, written, writes, locks }]) => `${names[key]}: read ${kb(read)}, ${writes} writes (${kb(written)})${locks ? `, ${locks} locks` : ""}`).join("; ")}`);
  } catch (error) {
    console.error(`storage measure failed: ${error.stack}`);
    process.exitCode = 1;
  }
}
