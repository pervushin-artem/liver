// Строки JSON из локального сокета (канал держателя консоли, канал инструментов роутера
// чатов). Подключиться к такому каналу может любой процесс этого компьютера, поэтому строка
// длиннее MAX_LINE, не JSON или не объект — разрыв, а не рост памяти без предела.

export const MAX_LINE = 4 * 1024 * 1024;

/** Читать строки JSON из сокета: onMessage(объект) на каждую; плохая строка — socket.destroy(). */
export function lineReader(socket, onMessage, { maxLine = MAX_LINE } = {}) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    if (socket.destroyed) return;
    buffer += chunk;
    if (buffer.length > maxLine) { socket.destroy(); return; }
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!message || typeof message !== "object") { socket.destroy(); return; }
      onMessage(message);
      if (socket.destroyed) return;
    }
  });
}
