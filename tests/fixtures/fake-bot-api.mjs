// Поддельный Bot API на 127.0.0.1 для тестов роутера чатов. Ни одного настоящего токена.

import { createServer } from "node:http";

// me — добавка к ответу getMe (например, can_read_all_group_messages: false — режим приватности).
export async function startFakeBotApi({ username = "agent_one_bot", me = {} } = {}) {
  const updates = [];
  const calls = [];
  const files = new Map();
  const paths = new Map(); // file_id отправленного ботом файла → путь
  let nextUpdate = 1;
  let nextMessage = 1000;
  let waiters = [];
  let rejectAlbums = false;
  let fromHead = false; // смещение дальше всех номеров бота — отдать с начала очереди (renumbered)
  let heldFile = null; // { id, gate }: getFile этого файла ждёт
  let heldMethod = null; // { method, gate }: ответ на этот метод ждёт
  const failures = new Map(); // method → { how, after }: сбой на вызове этого метода после after удачных

  // Сообщение, каким его возвращает Telegram: по нему отправщики пишут переписку чата.
  function message(method, body, upload) {
    const id = nextMessage++;
    const result = { message_id: id, date: Math.floor(Date.now() / 1000), chat: { id: Number(body.chat_id) }, from: { id: 42, is_bot: true, username } };
    if (method === "sendMessage") return { ...result, text: body.text };
    const kind = { sendPhoto: "photo", sendDocument: "document", sendVideo: "video", sendVideoNote: "video_note", sendAnimation: "animation" }[method];
    const file = { file_id: `sent${id}`, file_unique_id: `s${id}`, file_size: upload?.bytes.length ?? 0 };
    const path = `sent/${id}.${upload?.name.split(".").pop() ?? "bin"}`;
    paths.set(file.file_id, path);
    files.set(path, upload?.bytes ?? Buffer.alloc(0));
    const media = kind === "photo" ? [{ ...file, width: 800, height: 600 }]
      : kind === "document" ? { ...file, file_name: upload?.name }
        : { ...file, duration: Number(body.duration) || 0, ...(kind === "video_note" ? { length: Number(body.length) } : { width: Number(body.width) || 0, height: Number(body.height) || 0 }) };
    // Как настоящий Telegram: у анимации в ответе есть и document.
    return { ...result, [kind]: media, ...(kind === "animation" ? { document: { ...file, file_name: upload?.name } } : {}), ...(body.caption ? { caption: body.caption } : {}) };
  }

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
    let uploads = [];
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
      // Байты файлов: боту потом отдаётся ровно то, что он прислал, как у настоящего Telegram.
      const boundary = `--${/boundary="?([^";]+)/.exec(type)[1]}`;
      uploads = text.split(boundary).filter((part) => /filename=/.test(part)).map((part) => ({ name: /filename="?([^"\r\n;]*)/.exec(part)[1], bytes: Buffer.from(part.slice(part.indexOf("\r\n\r\n") + 4, -2), "latin1") }));
    }
    const ok = (result) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, result })); };
    if (method === "getUpdates") {
      const offset = Number(body.offset ?? url.searchParams.get("offset")) || 0;
      const pick = () => {
        const got = updates.filter((u) => u.update_id >= offset);
        return got.length || !fromHead || !(offset > nextUpdate) ? got : [...updates];
      };
      let got = pick();
      if (!got.length) {
        await new Promise((r) => { const t = setTimeout(r, Math.min(Number(body.timeout) || 0, 1) * 300); waiters.push(() => { clearTimeout(t); r(); }); });
        got = pick();
      }
      calls.push({ method, body: { offset, allowed: body.allowed_updates } });
      return ok(got);
    }
    calls.push({ method, body });
    if (heldMethod?.method === method) await heldMethod.gate;
    const failure = failures.get(method);
    if (failure && failure.after-- <= 0) {
      if (failure.how === "drop") return req.socket.destroy();
      const status = { refuse: 400, gateway: 502 }[failure.how] ?? failure.how;
      res.writeHead(status, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error_code: status, description: { 400: "Bad Request: refused by test", 502: "Bad Gateway" }[status] ?? `HTTP ${status}` }));
    }
    switch (method) {
      case "getMe": return ok({ id: 42, is_bot: true, username, ...me });
      case "sendMessage": case "sendPhoto": case "sendDocument": case "sendVideo": case "sendVideoNote": case "sendAnimation": return ok(message(method, body, uploads[0]));
      case "sendMediaGroup":
        if (rejectAlbums) { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" })); }
        return ok((body.media ?? []).map((m, i) => ({ ...message("sendPhoto", { chat_id: body.chat_id, caption: m.caption }, uploads[i]), media_group_id: "g1" })));
      case "sendPoll": return ok({ ...message("sendMessage", body), text: undefined, poll: { id: "p1", question: body.question, options: (body.options ?? []).map((o) => ({ text: o.text, voter_count: 0 })), total_voter_count: 0, is_closed: false, is_anonymous: body.is_anonymous !== false, type: body.type ?? "regular", allows_multiple_answers: Boolean(body.allows_multiple_answers) } });
      case "stopPoll": return ok({ id: "p1", question: "?", options: [{ text: "да", voter_count: 2 }, { text: "нет", voter_count: 1 }], total_voter_count: 3, is_closed: true, is_anonymous: true, type: "regular", allows_multiple_answers: false });
      case "editMessageText": return ok({ message_id: Number(body.message_id), date: 1, edit_date: 2, chat: { id: Number(body.chat_id) }, text: body.text });
      case "getFile":
        if (heldFile?.id === body.file_id) await heldFile.gate;
        return ok({ file_id: body.file_id, file_unique_id: `u${body.file_id}`, file_path: paths.get(body.file_id) ?? (files.has(`f/${body.file_id}.txt`) ? `f/${body.file_id}.txt` : undefined) });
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
    /** Номер следующего обновления: у каждого бота они свои. */
    numberFrom(id) { nextUpdate = id; },
    /** Номера начались заново: смещение больше всех здешних — очередь отдаётся с начала. */
    renumbered() { fromHead = true; },
    rejectAlbums(on = true) { rejectAlbums = on; },
    /**
     * Сбой метода: "drop" — запрос принят, соединение рвётся без ответа; "refuse" — явный отказ 400;
     * "gateway" — 502; число — ответ с этим кодом. after — сколько вызовов ещё пройдёт; how = null — снова отвечает.
     */
    failMethod(method, how, after = 0) { if (how) failures.set(method, { how, after }); else failures.delete(method); },
    /** Задержать скачивание файла; возвращает функцию «отпустить». */
    holdFile(id) { let free; heldFile = { id, gate: new Promise((r) => { free = r; }) }; return free; },
    /** Задержать ответ на метод Bot API; возвращает функцию «отпустить». */
    holdMethod(method) { let free; heldMethod = { method, gate: new Promise((r) => { free = r; }) }; return () => { heldMethod = null; free(); }; },
    addFile(fileId, bytes) { files.set(`f/${fileId}.txt`, Buffer.from(bytes)); },
    sent(method = "sendMessage") { return calls.filter((c) => c.method === method).map((c) => c.body); },
    // Соединения fetch живут после ответа ещё несколько секунд (keep-alive), и close() ждал бы их
    // в каждом тесте: разговор окончен — рвём сами.
    close() {
      const w = waiters; waiters = []; for (const f of w) f();
      return new Promise((r) => { server.close(r); server.closeAllConnections(); });
    },
  };
}
