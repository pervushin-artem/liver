// Канал «сервер панели ↔ держатель консоли»: локальный канал (named pipe на Windows, сокет
// на остальных), сообщения — строки JSON, байты консоли — base64.
//
// Взаимная проверка, секрет по проводу не идёт. Канал на Windows Node создаёт с правами по
// умолчанию, а они дают чтение и чужим учётным записям (песочнице Codex, другому
// пользователю); имя канала случайное и лежит в файле состояния 0600, но рассчитывать только
// на это нельзя. Поэтому:
// - держатель до проверки не шлёт ничего, кроме своего nonce;
// - клиент доказывает знание ключа подписью над nonce держателя, держатель — подписью над
//   nonce клиента; назначение («holder»/«client») входит в подпись, так что ответ одной
//   стороны не годится за другую (та же схема, что web-panel/auth.mjs);
// - клиент не принимает от держателя ничего, пока тот не докажет ключ; подпись клиента
//   годится только для «client» и только к одному nonce, а занять имя канала, пока держатель
//   жив, нельзя (первый экземпляр канала — exclusive).

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const PROTOCOL = 1;
export const MAX_LINE = 4 * 1024 * 1024;

// Высота консоли агента — не меньше CONSOLE_MIN_ROWS строк, как бы низко ни стоял ящик в окне.
// Claude Code (Ink) перерисовывает нижнюю часть экрана (очередь сообщений, «⎿ Waiting…»,
// счётчик, поле ввода), стирая строки вверх. Выше экрана стереть нельзя: строки, уже ушедшие
// в прокрутку, остаются, и каждая перерисовка оставляла там ещё одну копию (опыт —
// tests/test-console-host.mjs, «перерисовка в духе Ink»). Низкий ящик показывает нижнюю часть
// экрана с прокруткой (web-panel/public/terminals.js). Ширина — по окну.
export const CONSOLE_MIN_ROWS = 40;
export const CONSOLE_MAX_ROWS = 200;
export const CONSOLE_MIN_COLS = 20;
export const CONSOLE_MAX_COLS = 500;

/** Размер, который получит консоль: null — просьба вне пределов; ниже CONSOLE_MIN_ROWS — до него. */
export function consoleSize(cols, rows) {
  const c = Math.trunc(Number(cols)), r = Math.trunc(Number(rows));
  if (!Number.isFinite(c) || !Number.isFinite(r) || c < CONSOLE_MIN_COLS || c > CONSOLE_MAX_COLS || r < 5 || r > CONSOLE_MAX_ROWS) return null;
  return { cols: c, rows: Math.max(CONSOLE_MIN_ROWS, r) };
}

export const newNonce = () => randomBytes(18).toString("base64url");
export const newKey = () => randomBytes(32).toString("base64url");

export function sign(key, purpose, ...parts) {
  return createHmac("sha256", String(key)).update([purpose, ...parts.map(String)].join("\n")).digest("base64url");
}

export function matches(expected, actual) {
  const x = Buffer.from(String(expected ?? ""));
  const y = Buffer.from(String(actual ?? ""));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** Чтение строк JSON из сокета. Слишком длинная строка или не JSON — разрыв. */
export function lineReader(socket, onMessage) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_LINE) { socket.destroy(); return; }
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!message || typeof message !== "object") { socket.destroy(); return; }
      onMessage(message);
    }
  });
}

export const send = (socket, message) => { if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`); };
