// Клиент держателя консоли (console-host/holder.mjs) — для сервера панели, ввода в консоль агента
// (platform/consoles-win.mjs) и нового держателя, который ждёт ухода прежнего. Обе стороны доказывают
// знание ключа подписью над nonce другой стороны (holder-protocol.mjs); пока держатель не доказал
// своё, клиент не шлёт ему ничего, кроме собственной подписи.

import { readFileSync, statSync } from "node:fs";
import { connect } from "node:net";

import { failed, refusalOf, unknown } from "./console-line.mjs";
import { PROTOCOL, lineReader, send } from "./holder-protocol.mjs";
import { newNonce, sameSecret, sign } from "./signature.mjs";

/**
 * Жив ли держатель по файлу состояния: pid есть и файл обновлялся недавно (пульс держателя,
 * holder.mjs). Одного pid мало: файл убитого держателя остаётся, а pid на Windows быстро
 * достаётся другому процессу — его бы показали вкладкой и закрыли кнопкой «Остановить».
 */
export function holderFresh(file, status, { isAlive, now = Date.now(), maxAgeMs = 35_000 } = {}) {
  try { return isAlive(status.pid) && now - statSync(file).mtimeMs < maxAgeMs; } catch { return false; }
}

export function readHolderStatus(file) {
  try {
    const status = JSON.parse(readFileSync(file, "utf8"));
    return status?.protocol === PROTOCOL && typeof status.pipe === "string" && typeof status.key === "string" ? status : null;
  } catch { return null; }
}

/**
 * Подключиться к держателю. Возвращает {info, on(type, fn), subscribe(), write(data),
 * resize(cols, rows), type(ввод), close()}; бросает при неверной подписи, чужом протоколе или тишине.
 * info.typing — умеет ли держатель type: прежней версии неизвестное сообщение рвёт канал.
 */
export function connectHolder(status, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(status.pipe);
    const listeners = new Map();
    const clientNonce = newNonce();
    let ready = false;
    let inputs = 0;
    const fail = (error) => { socket.destroy(); if (!ready) reject(error); };
    const timer = setTimeout(() => fail(new Error("держатель консоли не ответил")), timeoutMs);
    socket.on("error", (error) => fail(error));
    socket.on("close", () => { clearTimeout(timer); if (!ready) reject(new Error("держатель консоли закрыл канал")); for (const fn of listeners.get("close") ?? []) fn(); });
    lineReader(socket, (message) => {
      if (!ready) {
        if (message.type === "hello") {
          if (message.protocol !== PROTOCOL || typeof message.nonce !== "string") { fail(new Error("другая версия держателя консоли")); return; }
          send(socket, { type: "auth", nonce: clientNonce, proof: sign(status.key, "client", message.nonce) });
          return;
        }
        if (message.type === "ready" && sameSecret(sign(status.key, "holder", clientNonce), message.proof)) {
          ready = true;
          clearTimeout(timer);
          const api = {
            info: { agentId: message.agentId, title: message.title, cols: message.cols, rows: message.rows, exited: message.exited, typing: message.typing === true },
            on(type, fn) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); return api; },
            subscribe() { send(socket, { type: "subscribe" }); },
            write(data) { send(socket, { type: "write", data: String(data) }); },
            resize(cols, rows) { send(socket, { type: "resize", cols, rows }); },
            /**
             * Набрать строку: { pid, startedAt, text, receipt, notAfter } — ответ держателя { result, problem }
             * (console-line.mjs). ready — простаивает ли ещё агент: держатель спросит (ask), когда дойдёт
             * очередь, прямо перед печатью. Канал закрылся или срок вышел без ответа — unknown.
             */
            type(input, { timeoutMs, ready = null }) {
              const id = ++inputs;
              return new Promise((done) => {
                const finish = (answer) => { clearTimeout(limit); done(answer); };
                const limit = setTimeout(() => finish(unknown("the console holder did not answer")), timeoutMs);
                api.on("typed", (reply) => { if (reply.id === id) finish({ result: reply.result, problem: reply.problem }); });
                api.on("close", () => finish(unknown("the console closed before the answer")));
                api.on("ask", async (question) => {
                  if (question.id !== id) return;
                  const refusal = await refusalOf(ready).catch((error) => error.message);
                  send(socket, { type: "answer", id, refusal });
                });
                if (!send(socket, { ...input, type: "type", id, ask: Boolean(ready) })) finish(failed("the console has closed"));
              });
            },
            close() { socket.end(); },
          };
          resolve(api);
          return;
        }
        fail(new Error("держатель консоли не подтвердил ключ"));
        return;
      }
      for (const fn of listeners.get(message.type) ?? []) fn(message);
    });
  });
}
