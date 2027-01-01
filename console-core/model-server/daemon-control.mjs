// Канал управления демона моделей: HTTP на именованной трубе (Windows) или на 127.0.0.1, ключ —
// Bearer из control.key (docs/АРХИТЕКТУРА.md, «Сервер моделей»). Что делают команды — handlers
// (daemon.mjs, daemon-commands.mjs).
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";

import { fromBrowser } from "../model-gateway/http-io.mjs";
import { CONTROL_COMMANDS, CONTROL_PIPE_HOST, ModelServerError, newControlPipe } from "./index.mjs";

const MAX_CONTROL_BODY = 64 * 1024;
const digest = (value) => createHash("sha256").update(String(value)).digest();

/** token — ключ канала; pipe — слушать трубу, а не порт; handlers — команда → async (тело) → ответ. */
export function createControl({ token, pipe, handlers }) {
  const tokenDigest = digest(token);
  const pipeName = pipe ? newControlPipe() : null;
  let port = null;

  const answer = (res, code, body) => {
    const text = JSON.stringify(body);
    res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), "cache-control": "no-store" });
    res.end(text);
  };
  const fail = (res, code, kind) => answer(res, code, { error: { kind } });
  const expectedHost = () => (pipeName ? CONTROL_PIPE_HOST : `127.0.0.1:${port}`);
  function authorized(req) {
    const m = /^Bearer[ ]+(\S+)$/i.exec(String(req.headers.authorization ?? ""));
    return timingSafeEqual(digest(m ? m[1] : ""), tokenDigest) && Boolean(m);
  }

  const server = http.createServer((req, res) => {
    if (String(req.headers.host ?? "").toLowerCase() !== expectedHost() || fromBrowser(req.headers)) return fail(res, 403, "forbidden");
    const m = /^\/control\/([a-z-]+)$/.exec(String(req.url ?? "").split("?")[0]);
    if (req.method !== "POST" || !m || !CONTROL_COMMANDS.includes(m[1])) return fail(res, 404, "not_found");
    if (!authorized(req)) return fail(res, 401, "unauthorized");
    let size = 0;
    const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_CONTROL_BODY) req.destroy(); else chunks.push(c); });
    req.on("end", async () => {
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; } catch { return fail(res, 400, "bad_request"); }
      try { answer(res, 200, await handlers[m[1]](body)); } catch (error) { fail(res, error instanceof ModelServerError ? 400 : 500, error?.kind ?? "control_failed"); }
    });
  });
  server.requestTimeout = 30_000;

  return {
    get port() { return port; },
    pipeName,
    listen: () => new Promise((ok, no) => {
      server.once("error", no);
      if (pipeName) server.listen(pipeName, ok);
      else server.listen(0, "127.0.0.1", () => { port = server.address().port; ok(); });
    }),
    close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.(); }),
  };
}
