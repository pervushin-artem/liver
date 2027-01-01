// Общий клиент Bot API (console-core/telegram-api.mjs): токен не попадает в текст ошибки,
// сроки запросов, вид ошибки Telegram (статус, error_code, retry_after), повтор только при
// обрыве сети, multipart загрузки и альбома, скачивание, правила адреса из окружения.
// Сеть — поддельный fetch и поддельный Bot API на петле; в Telegram ничего не уходит.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import {
  DEFAULT_TIMEOUTS, NO_TIMEOUTS, TELEGRAM_API, TelegramError, apiBaseFromEnv, assertBotToken, createTelegramApi, hideToken,
} from "../console-core/telegram-api.mjs";
import { isConnectFailure, isNetworkFailure } from "../console-core/telegram-delivery.mjs";

const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test("JSON-метод: POST по адресу бота, ответ — result, запись в архив чата", async () => {
  const seen = [];
  const logged = [];
  const tg = createTelegramApi(TOKEN, {
    fetchImpl: async (url, init) => { seen.push({ url, init }); return json(200, { ok: true, result: { message_id: 7 } }); },
    onResult: (...args) => logged.push(args),
  });
  const result = await tg.call("sendMessage", { chat_id: 1, text: "привет" });
  assert.deepEqual(result, { message_id: 7 });
  assert.equal(seen[0].url, `${TELEGRAM_API}/bot${TOKEN}/sendMessage`);
  assert.equal(seen[0].init.method, "POST");
  assert.deepEqual(JSON.parse(seen[0].init.body), { chat_id: 1, text: "привет" });
  assert.deepEqual(logged, [["sendMessage", { chat_id: 1, text: "привет" }, { message_id: 7 }]]);
});

test("отказ Telegram — TelegramError: статус, error_code, retry_after, текст; без токена", async () => {
  const tg = createTelegramApi(TOKEN, {
    fetchImpl: async () => json(429, { ok: false, error_code: 429, description: "Too Many Requests: retry after 17", parameters: { retry_after: 17 } }),
  });
  const error = await tg.call("sendMessage", { chat_id: 1, text: "x" }).catch((e) => e);
  assert.ok(error instanceof TelegramError);
  assert.equal(error.message, "Telegram sendMessage failed: Too Many Requests: retry after 17");
  assert.equal(error.status, 429);
  assert.equal(error.errorCode, 429);
  assert.equal(error.retryAfter, 17);
  assert.equal(error.telegramHttpStatus, 429, "мост Codex решает по статусу о повторе фото документом");
  assert.equal(error.telegramResponseReceived, true);
  assert.ok(!JSON.stringify({ ...error, message: error.message, stack: error.stack }).includes(TOKEN));

  const noBody = await createTelegramApi(TOKEN, { fetchImpl: async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError("не JSON"); } }) })
    .call("getMe").catch((e) => e);
  assert.equal(noBody.message, "Telegram getMe failed: HTTP 502");
  assert.equal(noBody.retryAfter, 0, "нет parameters.retry_after — ноль");
  const okFalse = await createTelegramApi(TOKEN, { fetchImpl: async () => json(200, { ok: false, description: "Bad Request: x" }) }).call("getMe").catch((e) => e);
  assert.ok(okFalse instanceof TelegramError && okFalse.status === 200, "ok: false при HTTP 200 — тоже отказ");
});

test("ошибка сети с адресом в тексте — токен скрыт и в message, и в stack, и в cause", async () => {
  const tg = createTelegramApi(TOKEN, {
    fetchImpl: async (url) => {
      const error = new TypeError(`Failed to parse URL from ${url}`);
      error.cause = new Error(`connect ${url}`);
      throw error;
    },
  });
  const error = await tg.call("sendMessage", { chat_id: 1 }).catch((e) => e);
  assert.ok(error instanceof TypeError, "класс ошибки сохранён — по нему решают отправители");
  for (const text of [error.message, error.stack, error.cause.message, error.cause.stack]) assert.ok(!text.includes(TOKEN), text);
  assert.match(error.message, /bot•••\/sendMessage/);
  const deep = await createTelegramApi(TOKEN, { fetchImpl: async (url) => { throw new TypeError("fetch failed", { cause: new Error("a", { cause: new Error(`b ${url}`) }) }); } }).call("getMe").catch((e) => e);
  assert.ok(!deep.cause.cause.message.includes(TOKEN), "причина причины — тоже без токена");
  const upload = await tg.upload("sendPhoto", "photo", 1, { bytes: Buffer.from("x"), fileName: "a.png" }).catch((e) => e);
  assert.ok(!upload.message.includes(TOKEN));
  const download = await tg.download("photos/a.jpg").catch((e) => e);
  assert.ok(!download.message.includes(TOKEN));
  assert.equal(hideToken(`x ${TOKEN} y ${TOKEN}`, TOKEN), "x ••• y •••");
});

test("срок: зависший запрос обрывается; NO_TIMEOUTS — без срока; свой signal и срок действуют вместе", async () => {
  // Таймер AbortSignal.timeout не держит процесс — «зависший» запрос держит его сам до обрыва.
  const hang = (_, init) => new Promise((_, reject) => {
    const alive = setInterval(() => {}, 1000);
    init?.signal?.addEventListener("abort", () => { clearInterval(alive); reject(init.signal.reason); });
  });
  const started = Date.now();
  const error = await createTelegramApi(TOKEN, { fetchImpl: hang, timeouts: { call: 50 } }).call("getMe").catch((e) => e);
  assert.equal(error?.name, "TimeoutError");
  assert.ok(Date.now() - started < 5000);
  const perCall = await createTelegramApi(TOKEN, { fetchImpl: hang }).call("getMe", {}, { timeoutMs: 30 }).catch((e) => e);
  assert.equal(perCall?.name, "TimeoutError", "срок одного вызова");
  // Как опрос роутера: свой signal остановки и срок — зависший опрос обрывается сроком.
  const stop = new AbortController();
  // Запас сверх срока опроса — свой, короткий: настоящие 15 с проверять ожиданием незачем.
  const withSignal = await createTelegramApi(TOKEN, { fetchImpl: hang, longPollGraceMs: 30 }).call("getUpdates", { timeout: 0 }, { signal: stop.signal, timeoutMs: 30 }).catch((e) => e);
  assert.equal(withSignal?.name, "TimeoutError", "свой signal не отменяет срок");
  const stopping = new AbortController();
  const stopped = createTelegramApi(TOKEN, { fetchImpl: hang, longPollGraceMs: 60_000 }).call("getUpdates", { timeout: 0 }, { signal: stopping.signal }).catch((e) => e);
  stopping.abort(new Error("остановка"));
  assert.equal((await stopped)?.message, "остановка", "остановка — сразу, не дожидаясь срока");

  let signal = "unset";
  await createTelegramApi(TOKEN, { fetchImpl: async (_, init) => { signal = init.signal; return json(200, { ok: true, result: true }); }, timeouts: NO_TIMEOUTS }).call("getMe");
  assert.equal(signal, undefined, "без срока (только тесты) — без сигнала");
  const own = new AbortController();
  await createTelegramApi(TOKEN, { fetchImpl: async (_, init) => { signal = init.signal; return json(200, { ok: true, result: true }); }, timeouts: NO_TIMEOUTS }).call("getMe", {}, { signal: own.signal });
  assert.equal(signal, own.signal, "без срока — только свой signal");
  assert.deepEqual(DEFAULT_TIMEOUTS, { call: 30_000, upload: 600_000, album: 600_000, download: 120_000 });
});

test("соединение не состоялось — только причины до отправки; обрыв открытого соединения — не они", () => {
  const failed = (cause) => new TypeError("fetch failed", { cause });
  const code = (value, extra = {}) => Object.assign(new Error("x"), { code: value, ...extra });
  for (const cause of [code("ENOTFOUND"), code("EAI_AGAIN"), code("ECONNREFUSED"), code("ENETUNREACH"), code("EHOSTUNREACH"), code("UND_ERR_CONNECT_TIMEOUT"),
    code("ETIMEDOUT", { syscall: "connect" }), new AggregateError([code("ECONNREFUSED"), code("ENETUNREACH")])]) assert.equal(isConnectFailure(failed(cause)), true, cause.code);
  for (const cause of [undefined, code("ECONNRESET"), code("UND_ERR_SOCKET"), code("EPIPE"), code("ETIMEDOUT", { syscall: "read" }), code("UND_ERR_HEADERS_TIMEOUT"),
    new AggregateError([code("ECONNREFUSED"), code("ECONNRESET")])]) {
    assert.equal(isConnectFailure(failed(cause)), false, cause?.code);
    assert.equal(isNetworkFailure(failed(cause)), true, "правило повторов самого клиента прежнее");
  }
  assert.equal(isConnectFailure(code("ECONNREFUSED")), false);
});

test("повтор: только обрыв до ответа и только JSON-методы и скачивание; загрузка — без повтора", async () => {
  let calls = 0;
  const retried = [];
  const flaky = async () => { calls++; if (calls < 3) throw new TypeError("fetch failed"); return json(200, { ok: true, result: { ok: 1 } }); };
  const tg = createTelegramApi(TOKEN, { fetchImpl: flaky, retryDelaysMs: [1, 1, 1], onRetry: (e, ms) => retried.push([e.message, ms]) });
  assert.deepEqual(await tg.call("getUpdates", {}), { ok: 1 });
  assert.equal(calls, 3);
  assert.deepEqual(retried, [["fetch failed", 1], ["fetch failed", 1]]);

  calls = 0;
  const always = async () => { calls++; throw new TypeError("fetch failed"); };
  await assert.rejects(createTelegramApi(TOKEN, { fetchImpl: always, retryDelaysMs: [1, 1] }).call("getMe"), /fetch failed/);
  assert.equal(calls, 3, "повторов не больше, чем пауз");
  calls = 0;
  await assert.rejects(createTelegramApi(TOKEN, { fetchImpl: always, retryDelaysMs: [1, 1] }).upload("sendPhoto", "photo", 1, { bytes: Buffer.from("x"), fileName: "a.png" }), /fetch failed/);
  assert.equal(calls, 1, "Telegram мог принять файл до обрыва — повтор задвоил бы его");
  calls = 0;
  await assert.rejects(createTelegramApi(TOKEN, { fetchImpl: always }).call("getMe"), /fetch failed/);
  assert.equal(calls, 1, "без retryDelaysMs — без повтора (роутер, секретарь)");

  calls = 0;
  await assert.rejects(createTelegramApi(TOKEN, { fetchImpl: always, retryDelaysMs: [1, 1] }).uploadAlbum(1, [{ bytes: Buffer.from("a"), fileName: "a.png" }, { bytes: Buffer.from("b"), fileName: "b.png" }]), /fetch failed/);
  assert.equal(calls, 1, "альбом — тоже без повтора");

  calls = 0;
  const flakyFile = async () => { calls++; if (calls < 2) throw new TypeError("fetch failed"); return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([5]).buffer }; };
  assert.deepEqual([...await createTelegramApi(TOKEN, { fetchImpl: flakyFile, retryDelaysMs: [1] }).download("a.jpg")], [5]);
  assert.equal(calls, 2, "скачивание повторяется: оно ничего не отправляет");

  calls = 0;
  const timeout = async () => { calls++; throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
  await assert.rejects(createTelegramApi(TOKEN, { fetchImpl: timeout, retryDelaysMs: [1, 1] }).call("sendMessage", { chat_id: 1 }), (e) => e.name === "TimeoutError");
  assert.equal(calls, 1, "срок вышел — Telegram мог ответить, повтора нет");

  calls = 0;
  const refused = async () => { calls++; return json(429, { ok: false, description: "Too Many Requests", parameters: { retry_after: 3 } }); };
  await assert.rejects(createTelegramApi(TOKEN, { fetchImpl: refused, retryDelaysMs: [1, 1] }).call("sendMessage", { chat_id: 1 }), (e) => e.retryAfter === 3);
  assert.equal(calls, 1, "Telegram ответил — повтора нет: сообщение могло уйти; паузу 429 выдерживает отправитель");
});

test("загрузка и альбом: поля, файл, обложка attach://, тип части; ответ — result", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, form: init.body }); return json(200, { ok: true, result: url.endsWith("sendMediaGroup") ? [{ message_id: 1 }, { message_id: 2 }] : { message_id: 9 } }); };
  const logged = [];
  const tg = createTelegramApi(TOKEN, { fetchImpl, mimeTypeFor: (name) => (name.endsWith(".png") ? "image/png" : ""), onResult: (...args) => logged.push(args) });
  const file = { bytes: Buffer.from("png"), fileName: "a.png" };
  assert.deepEqual(await tg.upload("sendVideo", "video", 5, file, { caption: "подпись", reply_parameters: { message_id: 4 }, width: 640 }, { thumbnail: { bytes: Buffer.from("jpg"), fileName: "thumb.jpg" } }), { message_id: 9 });
  const form = seen[0].form;
  assert.deepEqual([...form.keys()], ["chat_id", "caption", "reply_parameters", "width", "video", "thumbnail", "thumbnail_file"]);
  assert.equal(form.get("chat_id"), "5");
  assert.equal(form.get("reply_parameters"), '{"message_id":4}');
  assert.equal(form.get("width"), "640");
  assert.equal(form.get("video").type, "image/png");
  assert.equal(form.get("thumbnail"), "attach://thumbnail_file");
  assert.ok(Buffer.from(await form.get("video").arrayBuffer()).equals(file.bytes));

  const second = { bytes: Buffer.from("b"), fileName: "b.jpg" };
  assert.equal((await tg.uploadAlbum(5, [file, second], { caption: "серия", parse_mode: "MarkdownV2", reply_parameters: { message_id: 4 } })).length, 2);
  const album = seen[1].form;
  const media = JSON.parse(album.get("media"));
  assert.deepEqual(media, [{ type: "photo", media: "attach://p0", caption: "серия", parse_mode: "MarkdownV2" }, { type: "photo", media: "attach://p1" }]);
  assert.equal(album.get("caption"), null, "подпись — у первой картинки, не полем сообщения");
  assert.equal(album.get("p1").type, "", "тип неизвестен — без типа");
  assert.deepEqual(logged, [["sendVideo", { chat_id: 5 }, { message_id: 9 }], ["sendMediaGroup", { chat_id: 5 }, [{ message_id: 1 }, { message_id: 2 }]]], "в архив чата — адресат и ответ, без байтов");
  await assert.rejects(tg.uploadAlbum(5, [file]), /от 2 до 10/);
  await assert.rejects(tg.upload("sendPhoto", "photo", 5, { bytes: "не Buffer", fileName: "a.png" }), /неизменяемый снимок/);
});

test("скачивание: адрес файла, отказ — TelegramError, больше предела — отказ", async () => {
  const seen = [];
  const tg = createTelegramApi(TOKEN, { fetchImpl: async (url) => { seen.push(url); return url.includes("missing") ? { ok: false, status: 404 } : { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }; } });
  assert.deepEqual([...await tg.download("photos/a.jpg")], [1, 2, 3]);
  assert.equal(seen[0], `${TELEGRAM_API}/file/bot${TOKEN}/photos/a.jpg`);
  const missing = await tg.download("missing.jpg").catch((e) => e);
  assert.ok(missing instanceof TelegramError && missing.status === 404 && missing.message === "Telegram file download failed: HTTP 404");
  await assert.rejects(tg.download("photos/a.jpg", { maxBytes: 2 }), /^Error: файл больше \d+ МБ$/);
});

test("request: ответ как есть, без payload — GET (проверка токена в панели)", async () => {
  const seen = [];
  const tg = createTelegramApi(TOKEN, { fetchImpl: async (url, init) => { seen.push({ url, init }); return { status: 401, json: async () => ({ ok: false }) }; } });
  const res = await tg.request("getMe", undefined, { timeoutMs: 10_000 });
  assert.equal(res.status, 401, "отказ не превращается в исключение: решает вызывающий");
  assert.equal(seen[0].init.method, undefined);
  assert.equal(seen[0].init.body, undefined);
  assert.ok(seen[0].init.signal);
});

test("токен: пустой или с символами адреса — отказ до запроса; форма токена роутера", () => {
  for (const bad of ["", "1:a/b", "1:a b", "1:a?b", "1:a#b", "1:a%2Fb", "1:a\nb", "1:a\tb", null]) assert.throws(() => createTelegramApi(bad), /неверного вида/, String(bad));
  assert.doesNotThrow(() => assertBotToken(TOKEN));
  assert.throws(() => assertBotToken("111:TEST"), /неверного вида/);
});

test("адрес из окружения: у всех отправителей — только тест и петля", () => {
  assert.equal(apiBaseFromEnv({}), TELEGRAM_API);
  assert.equal(apiBaseFromEnv({ AGENT_CONSOLE_TEST: "1", AGENT_CONSOLE_TELEGRAM_API: "http://127.0.0.1:9/" }), "http://127.0.0.1:9");
  assert.throws(() => apiBaseFromEnv({ AGENT_CONSOLE_TELEGRAM_API: "http://127.0.0.1:9" }), /только в тестах/);
  assert.throws(() => apiBaseFromEnv({ AGENT_CONSOLE_TEST: "1", AGENT_CONSOLE_TELEGRAM_API: "https://evil.example" }), /на петле/);
  assert.throws(() => apiBaseFromEnv({ AGENT_CONSOLE_TEST: "1", AGENT_CONSOLE_TELEGRAM_API: "не адрес" }), /не адрес/);
});

test("настоящий HTTP: поддельный Bot API на петле — запрос, multipart и отказ доходят как надо", async () => {
  const got = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      got.push({ url: req.url, type: req.headers["content-type"], body });
      res.setHeader("content-type", "application/json");
      if (req.url.endsWith("/getMe")) { res.statusCode = 401; res.end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" })); return; }
      res.end(JSON.stringify({ ok: true, result: { message_id: got.length } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const tg = createTelegramApi(TOKEN, { base: `http://127.0.0.1:${server.address().port}` });
    assert.deepEqual(await tg.call("sendMessage", { chat_id: 1, text: "т" }), { message_id: 1 });
    await tg.upload("sendDocument", "document", 1, { bytes: Buffer.from("doc"), fileName: "a.txt" }, { caption: "c" });
    const error = await tg.call("getMe").catch((e) => e);
    assert.equal(error.errorCode, 401);
    assert.equal(got[0].url, `/bot${TOKEN}/sendMessage`);
    assert.match(got[0].type, /application\/json/);
    assert.match(got[1].type, /multipart\/form-data/);
    assert.match(got[1].body, /name="document"; filename="a.txt"/);
  } finally { server.close(); }
});
