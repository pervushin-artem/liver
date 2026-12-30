// Сроки запросов Bot API у моста Codex и секретаря: поддельный Bot API, который принимает
// соединение и никогда не отвечает. Без срока такой запрос держал отправителя навсегда.
// Сроки в тесте ужаты в тысячу раз (AbortSignal.timeout под наблюдением): проверяется, какой
// срок попытки задал отправитель, и что зависшее соединение им действительно обрывается.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LONG_POLL_GRACE_MS, NO_TIMEOUTS, TELEGRAM_API, attemptTimeout, createTelegramApi } from "../console-core/telegram-api.mjs";
import { createBridgeTelegramApi } from "../codex-bridge/telegram-client.mjs";
import { Secretary } from "../secretary-bridge/bridge.mjs";
import { DEFAULT_CONFIG } from "../secretary-bridge/schedule.mjs";

const SCALE = 1000;

/** Bot API, который молчит; seen — какие запросы пришли. */
async function silentBotApi() {
  const sockets = new Set();
  const seen = [];
  const server = createServer((req) => { seen.push(req.url); /* ответа нет никогда */ });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`, seen,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r); }),
  };
}

/** Срок каждой попытки — записать и ужать; вернуть записанное. */
async function withScaledTimeouts(run) {
  const original = AbortSignal.timeout;
  const asked = [];
  AbortSignal.timeout = (ms) => { asked.push(ms); return original.call(AbortSignal, Math.max(1, Math.round(ms / SCALE))); };
  try { await run(asked); } finally { AbortSignal.timeout = original; }
}

/** Ошибка вызова; не кончился за 5 с — «висит» (без срока тест краснеет, а не зависает). */
const failureOf = (promise) => {
  let timer;
  const guard = new Promise((resolve) => { timer = setTimeout(() => resolve(new Error("висит: срока нет")), 5_000); });
  return Promise.race([promise.then(() => new Error("ответ"), (error) => error), guard]).finally(() => clearTimeout(timer));
};

const isTimeout = (error) => error?.name === "TimeoutError" || error?.cause?.name === "TimeoutError";

test("длинный опрос: срок попытки дольше его timeout, прочие методы — свой срок", () => {
  assert.equal(attemptTimeout("getUpdates", { timeout: 50 }, 30_000), 50_000 + LONG_POLL_GRACE_MS);
  assert.equal(attemptTimeout("getUpdates", { timeout: 25 }, 60_000), 60_000, "больший срок вызывающего остаётся");
  assert.equal(attemptTimeout("getUpdates", {}, 30_000), Math.max(30_000, LONG_POLL_GRACE_MS));
  assert.equal(attemptTimeout("sendMessage", { timeout: 50 }, 30_000), 30_000);
  assert.equal(attemptTimeout("getUpdates", { timeout: 50 }, 0), 0, "без срока — без срока (только тесты)");
});

test("мост Codex: зависший Bot API — каждая попытка обрывается сроком, опрос ждёт дольше своего timeout", { timeout: 20_000 }, async () => {
  const api = await silentBotApi();
  try {
    await withScaledTimeouts(async (asked) => {
      const tg = createBridgeTelegramApi("1:test", { base: api.url });
      assert.ok(isTimeout(await failureOf(tg.call("sendMessage", { chat_id: 1, text: "x" }))), "sendMessage оборван сроком");
      assert.ok(isTimeout(await failureOf(tg.call("getUpdates", { offset: 0, timeout: 25 }))), "getUpdates оборван сроком");
      assert.ok(isTimeout(await failureOf(tg.download("photos/a.jpg"))), "скачивание оборвано сроком");
      const snap = { bytes: Buffer.from("x"), fileName: "a.txt" };
      assert.ok(isTimeout(await failureOf(tg.upload("sendDocument", "document", 1, snap))), "загрузка оборвана сроком");
      assert.equal(asked.length, 4, "срок обрыва не повторяется: ответа могло не быть, а мог быть");
      assert.ok(asked.every((ms) => ms > 0));
      assert.ok(asked[1] > 25_000, `опрос: ${asked[1]} мс не дольше своего timeout 25 с`);
    });
    assert.equal(api.seen.length, 4, "запросы дошли до сервера");
  } finally { await api.close(); }
});

test("мост Codex берёт клиент со сроками, а не свой без сроков", () => {
  const bridge = readFileSync(new URL("../codex-bridge/bridge.mjs", import.meta.url), "utf8");
  assert.match(bridge, /const tg = createBridgeTelegramApi\(token, /);
  assert.doesNotMatch(bridge, /NO_TIMEOUTS|createTelegramApi\(/, "второго клиента у моста нет");
  const secretary = readFileSync(new URL("../secretary-bridge/bridge.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(secretary, /NO_TIMEOUTS|timeouts:/);
});

test("секретарь: зависший Bot API — опрос обрывается сроком дольше своих 50 с, а не висит", { timeout: 20_000 }, async () => {
  const api = await silentBotApi();
  const dir = mkdtempSync(join(tmpdir(), "secretary-timeout-"));
  const realFetch = globalThis.fetch;
  // Адрес секретаря зашит: запросы к api.telegram.org уводятся на молчащий сервер.
  globalThis.fetch = (input, init) => realFetch(String(input).replace(TELEGRAM_API, api.url), init);
  try {
    const secretary = new Secretary(dir, {
      token: "111:TEST", knowledgeDir: dir, operatorChatId: "555", businessOwnerUsername: "owner",
      draftMode: false, maxParallel: 6, model: "x", schedule: { ...DEFAULT_CONFIG },
    }, () => {});
    await withScaledTimeouts(async (asked) => {
      assert.ok(isTimeout(await failureOf(secretary.poll())), "опрос оборван сроком");
      assert.deepEqual(asked, [50_000 + LONG_POLL_GRACE_MS]);
    });
    assert.equal(api.seen.length, 1);
    assert.match(api.seen[0], /\/getUpdates$/);
  } finally {
    globalThis.fetch = realFetch;
    await api.close();
    removeTestDir(dir);
  }
});

test("негатив-контроль: клиент без сроков срока попытки не ставит — сроки выше задал отправитель", async () => {
  await withScaledTimeouts(async (asked) => {
    let signal = "нет вызова";
    const fetchImpl = async (_url, init) => { signal = init.signal; return new Response(JSON.stringify({ ok: true, result: [] })); };
    await createTelegramApi("1:test", { fetchImpl, timeouts: NO_TIMEOUTS }).call("getUpdates", { timeout: 25 });
    assert.equal(signal, undefined);
    assert.deepEqual(asked, []);
  });
});
