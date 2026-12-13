// Поддельный Bot API на 127.0.0.1 для тестов роутера чатов. Ни одного настоящего токена.

import { createServer } from "node:http";

export async function startFakeBotApi({ username = "agent_one_bot" } = {}) {
  const updates = [];
  const calls = [];
  const files = new Map();
  let nextUpdate = 1;
  let nextMessage = 1000;
  let waiters = [];
  let rejectAlbums = false;
  let heldFile = null; // { id, gate }: getFile этого файла ждёт

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, "http://127.0.0.1");
    const fileMatch = /^\/file\/bot[^/]+\/(.+)$/.exec(url.pathname);
    if (fileMatch) {
      const bytes = files.get(fileMatch[1]);
      res.writeHead(bytes ? 200 : 404);
      return res.end(bytes ?? "");
    }
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname);
    if (!m) { res.writeHead(404); return res.end(); }
    const method = m[2];
    let body = {};
    const type = String(req.headers["content-type"] ?? "");
    if (type.includes("application/json")) body = JSON.parse(raw.toString("utf8") || "{}");
    else if (type.includes("multipart/form-data")) {
      const text = raw.toString("latin1");
      const chat = /name="chat_id"\r\n\r\n([^\r]*)/.exec(text);
      const file = /filename="([^"]*)"/.exec(text);
      const caption = /name="caption"\r\n\r\n([^\r]*)/.exec(raw.toString("utf8"));
      const media = /name="media"\r\n\r\n([^\r]*)/.exec(raw.toString("utf8"));
      body = {
        ...Object.fromEntries([...text.matchAll(/name="(length|duration)"\r\n\r\n(\d+)/g)].map((x) => [x[1], x[2]])),
        chat_id: chat?.[1], fileName: file?.[1], bytes: raw.length, ...(caption ? { caption: caption[1] } : {}),
        fileNames: [...text.matchAll(/filename="([^"]*)"/g)].map((x) => x[1]),
        ...(media ? { media: JSON.parse(media[1]) } : {}),
      };
    }
    const ok = (result) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, result })); };
    if (method === "getUpdates") {
      const offset = Number(body.offset) || 0;
      const pick = () => updates.filter((u) => u.update_id >= offset);
      let got = pick();
      if (!got.length) {
        await new Promise((r) => { const t = setTimeout(r, Math.min(Number(body.timeout) || 0, 1) * 300); waiters.push(() => { clearTimeout(t); r(); }); });
        got = pick();
      }
      calls.push({ method, body: { offset } });
      return ok(got);
    }
    calls.push({ method, body });
    switch (method) {
      case "getMe": return ok({ id: 42, is_bot: true, username });
      case "sendMessage": case "sendPhoto": case "sendDocument": case "sendVideo": case "sendVideoNote": return ok({ message_id: nextMessage++, chat: { id: Number(body.chat_id) } });
      case "sendMediaGroup":
        if (rejectAlbums) { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" })); }
        return ok((body.media ?? []).map(() => ({ message_id: nextMessage++, chat: { id: Number(body.chat_id) } })));
      case "editMessageText": return ok({ message_id: Number(body.message_id) });
      case "getFile":
        if (heldFile?.id === body.file_id) await heldFile.gate;
        return ok({ file_id: body.file_id, file_unique_id: `u${body.file_id}`, file_path: files.has(`f/${body.file_id}.txt`) ? `f/${body.file_id}.txt` : undefined });
      default: return ok(true);
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    calls,
    username,
    push(update) {
      const u = { update_id: nextUpdate++, ...update };
      updates.push(u);
      const w = waiters; waiters = []; for (const f of w) f();
      return u;
    },
    rejectAlbums(on = true) { rejectAlbums = on; },
    /** Задержать скачивание файла; возвращает функцию «отпустить». */
    holdFile(id) { let free; heldFile = { id, gate: new Promise((r) => { free = r; }) }; return free; },
    addFile(fileId, bytes) { files.set(`f/${fileId}.txt`, Buffer.from(bytes)); },
    sent(method = "sendMessage") { return calls.filter((c) => c.method === method).map((c) => c.body); },
    close() { const w = waiters; waiters = []; for (const f of w) f(); return new Promise((r) => server.close(r)); },
  };
}
