// Консоли агентов в окне Liver — сторона сервера панели. Сервер консолей не держит: на
// Windows их держат держатели (console-host), сервер подключается к ним по каналу со
// взаимной проверкой и передаёт окну снимок экрана, поток вывода и ввод с клавиатуры.
//
// Поток в окно — строки JSON в ответе на GET (fetch + ReadableStream: нужен заголовок CSRF,
// которого EventSource не шлёт). Ввод — POST по одному куску, окно шлёт их по очереди.
// Экран и ввод не пишутся ни на диск, ни в журнал: там бывают коды входа.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { runtimeDir } from "../console-core/agent-status.mjs";
import { connectHolder, holderFresh, readHolderStatus } from "../console-host/client.mjs";
import { STATUS_FILE } from "../console-host/holder.mjs";

export const TERMINAL_ID = /^[a-z0-9][a-z0-9-]{0,80}$/;
const MAX_INPUT = 16 * 1024;
const HEARTBEAT_MS = 15_000;
const MAX_STREAMS = 16;

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };

export function consolesRoot(env) { return join(runtimeDir(env), "consoles"); }

/** Держатели консолей: {id, kind, agentId, title, pid, statusFile}. Мёртвые и брошенные — пропускаются. */
export function listHolders(env, { isAlive = alive } = {}) {
  const root = consolesRoot(env);
  if (!existsSync(root)) return [];
  const result = [];
  for (const id of readdirSync(root)) {
    if (!TERMINAL_ID.test(id)) continue;
    const file = join(root, id, STATUS_FILE);
    const status = readHolderStatus(file);
    if (!status || !holderFresh(file, status, { isAlive })) continue;
    result.push({ id, kind: id.slice(0, id.indexOf("-")), agentId: String(status.agentId ?? ""), title: String(status.title ?? status.agentId ?? id), pid: status.pid, statusFile: file, startedAt: status.startedAt ?? null });
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * connect(status) — подключение к держателю (в тестах подменяется).
 * Возвращает {list, stream(id, res, onEnd), input(id, data), resize(id, cols, rows), close}.
 * Поток: info, snapshot (экран, его размер и таблица ширин знаков), out, size (размер сменился — задало любое окно), exit, ping.
 */
export function createTerminals({ env = process.env, connect = connectHolder, isAlive = alive, heartbeatMs = HEARTBEAT_MS } = {}) {
  const writers = new Map();   // id → Promise<client>: одно подключение на консоль для ввода и размера
  let streams = 0;

  function statusOf(id) {
    if (!TERMINAL_ID.test(String(id))) return null;
    const file = join(consolesRoot(env), id, STATUS_FILE);
    const status = readHolderStatus(file);
    return status && holderFresh(file, status, { isAlive }) ? status : null;
  }

  function writer(id) {
    if (!writers.has(id)) {
      const status = statusOf(id);
      if (!status) throw Object.assign(new Error("no terminal"), { code: "ENOTERM" });
      const pending = connect(status).then((client) => {
        client.on("close", () => writers.delete(id));
        return client;
      }, (error) => { writers.delete(id); throw error; });
      writers.set(id, pending);
    }
    return writers.get(id);
  }

  return {
    supported: true,
    list: () => listHolders(env, { isAlive }),

    /** Поток в ответ res: снимок, вывод, выход, пульс. Возвращает false, если консоли нет. */
    async stream(id, res) {
      const status = statusOf(id);
      if (!status) return false;
      if (streams >= MAX_STREAMS) throw Object.assign(new Error("too many streams"), { code: "EBUSYTERM" });
      // Место занимается до подключения (иначе одновременные запросы обошли бы предел), а
      // окно, закрывшее запрос, пока шло подключение, не оставляет висящую подписку.
      streams++;
      let client;
      try { client = await connect(status); } catch (error) { streams--; throw error; }
      if (res.destroyed || res.socket?.destroyed) { streams--; client.close(); return true; }
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      const line = (message) => { if (!res.writableEnded) res.write(`${JSON.stringify(message)}\n`); };
      const beat = setInterval(() => line({ type: "ping" }), heartbeatMs);
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        streams--;
        clearInterval(beat);
        client.close();
        if (!res.writableEnded) res.end();
      };
      // unicode — таблица ширин знаков держателя (console-core/console-width.mjs): окно считает по ней.
      client.on("snapshot", (m) => line({ type: "snapshot", data: m.data, cols: m.cols, rows: m.rows, title: m.title, unicode: m.unicode }))
        .on("out", (m) => line({ type: "out", data: m.data }))
        .on("size", (m) => line({ type: "size", cols: m.cols, rows: m.rows }))
        .on("exit", (m) => { line({ type: "exit", code: m.code }); end(); })
        .on("close", end);
      res.on("close", end);
      line({ type: "info", title: client.info.title, cols: client.info.cols, rows: client.info.rows });
      client.subscribe();
      return true;
    },

    async input(id, data) {
      const text = String(data ?? "");
      if (!text) return;
      if (text.length > MAX_INPUT) throw Object.assign(new Error("input too long"), { code: "ETOOLONG" });
      (await writer(id)).write(text);
    },

    async resize(id, cols, rows) {
      (await writer(id)).resize(Math.trunc(Number(cols)), Math.trunc(Number(rows)));
    },

    close() {
      for (const pending of writers.values()) pending.then((c) => c.close(), () => {});
      writers.clear();
    },
  };
}
