// Поддельный DeepSeek для тестов облачного шлюза (tests/test-deepseek.mjs): без сети и без ключа,
// на 127.0.0.1. Повторяет то, что описано в документации DeepSeek (api-docs.deepseek.com,
// 27.12.2026):
// - POST /chat/completions: JSON или поток SSE из chat.completion.chunk (у вызова инструмента в
//   потоке — index; первый кусок несёт id, type и имя, дальше — куски arguments; usage — в
//   последнем куске с finish_reason при stream_options.include_usage), конец — data: [DONE];
// - GET /user/balance: { is_available, balance_infos: [{ currency, total_balance, … }] };
// - 401 без верного ключа; ошибки — { error: { message, type, code } } с кодами 400/401/402/422/
//   429/500/503 по script.
// Что ответит модель, задаёт script(body, n) → { text } | { calls: [{ name, arguments }] } |
// { status, message } | { finish } (свой finish_reason) | { hang: true } (не отвечать) |
// { cut: true } (часть текста потоком и обрыв соединения, без usage) | { streamError: {…} }
// (часть текста, потом data: {"error": …} посреди потока, как при перегрузке) |
// { partial: true } (без потока: заголовки и половина JSON, дальше тишина); delayMs — пауза
// перед ответом.

import http from "node:http";

export function startFakeDeepseek({ apiKey, script = () => ({ text: "ok" }), balance = { is_available: true, balance_infos: [{ currency: "USD", total_balance: "4.20", granted_balance: "0.00", topped_up_balance: "4.20" }] } } = {}) {
  const requests = [];
  const headers = [];
  const sockets = new Set();
  const state = { script, balance };
  const json = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  };
  const server = http.createServer(async (req, res) => {
    const path = req.url.split("?")[0];
    headers.push({ ...req.headers, path });
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.headers.authorization !== `Bearer ${apiKey}`) return json(res, 401, { error: { message: "Authentication Fails, Your api key is invalid", type: "authentication_error", code: "invalid_request_error" } });
    if (req.method === "GET" && path === "/user/balance") return json(res, 200, state.balance);
    if (!(req.method === "POST" && path === "/chat/completions")) return json(res, 404, { error: { message: "Not Found", type: "invalid_request_error" } });
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return json(res, 400, { error: { message: "Invalid JSON", type: "invalid_request_error" } }); }
    requests.push(body);
    if (body.stream_options && body.stream !== true) return json(res, 400, { error: { message: "stream_options requires stream", type: "invalid_request_error" } });
    const plan = { text: "ok", ...(await state.script(body, requests.length)) };
    if (plan.delayMs) await new Promise((r) => setTimeout(r, plan.delayMs));
    if (plan.status) return json(res, plan.status, { error: { message: plan.message ?? "error", type: "error", code: plan.status } });
    if (plan.hang) return;
    if (plan.partial) {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(`{"id":"chatcmpl-${requests.length}","choices":[{"index":0,"message":{"role":"assistant","content":"`);
      return;
    }
    const id = `chatcmpl-${requests.length}`;
    const usage = { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240, prompt_cache_hit_tokens: 1000, prompt_cache_miss_tokens: 200, prompt_tokens_details: { cached_tokens: 1000 } };
    const calls = plan.calls ?? null;
    const finish = plan.finish ?? (calls ? "tool_calls" : "stop");
    if (!body.stream) {
      return json(res, 200, {
        id, object: "chat.completion", created: 1, model: body.model,
        choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content: calls ? null : plan.text, ...(calls ? { tool_calls: calls.map((c, i) => ({ id: `call_${i}`, type: "function", function: { name: c.name, arguments: c.arguments } })) } : {}) } }],
        usage,
      });
    }
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    const send = (chunk) => {
      // Блоки режутся посреди байтов: шлюз должен склеивать их через границы кусков.
      const block = Buffer.from(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: body.model, usage: null, ...chunk })}\n\n`, "utf8");
      const cut = Math.floor(block.length / 2);
      res.write(block.subarray(0, cut));
      res.write(block.subarray(cut));
    };
    res.write(": keep-alive\n\n");
    send({ choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
    if (calls) {
      calls.forEach((c, i) => {
        send({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `call_${i}`, type: "function", function: { name: c.name, arguments: "" } }] }, finish_reason: null }] });
        for (const piece of c.arguments.match(/.{1,5}/gs) ?? []) send({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: piece } }] }, finish_reason: null }] });
      });
    } else {
      for (const piece of plan.text.match(/.{1,4}/gsu) ?? []) send({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
    }
    if (plan.cut) { setTimeout(() => res.socket.destroy(), 50); return; }
    if (plan.streamError) { res.write(`data: ${JSON.stringify({ error: plan.streamError })}\n\n`); res.end(); return; }
    send({ choices: [{ index: 0, delta: { content: "" }, finish_reason: finish }], usage });
    res.write("data: [DONE]\n\n");
    res.end();
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      port: server.address().port, url: `http://127.0.0.1:${server.address().port}`, requests, headers, state,
      close() { for (const s of sockets) s.destroy(); return new Promise((r) => server.close(() => r())); },
    }));
  });
}
