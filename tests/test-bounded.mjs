// Пределы памяти долгоживущих процессов: общий модуль console-core/bounded.mjs и набор
// «уже шло в консоль» моста Codex (codex-bridge/streamed-items.mjs).

import assert from "node:assert/strict";
import { test } from "node:test";

import { dropExpired, setBounded, streamLagging } from "../console-core/bounded.mjs";
import { STREAMED_ITEMS_LIMIT, createStreamedItems } from "../codex-bridge/streamed-items.mjs";

test("setBounded: не больше limit записей, уходят самые старые; повтор ключа переносит его в конец", () => {
  const map = new Map();
  for (let i = 0; i < 10; i++) setBounded(map, `k${i}`, i, 3);
  assert.deepEqual([...map.keys()], ["k7", "k8", "k9"]);
  setBounded(map, "k7", 70, 3);
  setBounded(map, "k10", 10, 3);
  assert.deepEqual([...map.entries()], [["k9", 9], ["k7", 70], ["k10", 10]]);
});

test("dropExpired: уходит прошедшее и испорченное, остаётся действующее", () => {
  const map = new Map([["old", 5], ["now", 10], ["later", 20], ["bad", undefined]]);
  dropExpired(map, 10);
  assert.deepEqual([...map.keys()], ["now", "later"]);
  const sessions = new Map([["a", { expires: 1 }], ["b", { expires: 100 }]]);
  dropExpired(sessions, 50, (s) => s.expires);
  assert.deepEqual([...sessions.keys()], ["b"]);
});

test("streamLagging: очередь сверх предела и законного снимка", () => {
  assert.equal(streamLagging({ writableLength: 100 }, 100), false);
  assert.equal(streamLagging({ writableLength: 101 }, 100), true);
  assert.equal(streamLagging({ writableLength: 5100 }, 100, 5000), false, "снимок в очереди — не отставание");
  assert.equal(streamLagging({ writableLength: 5101 }, 100, 5000), true);
  assert.equal(streamLagging({}, 100), false, "поток без очереди");
});

// «Сессия на чат»: ходы разных чатов перекрываются, и «ни одного хода» может не наступать.
// Раньше набор чистился только тогда, и элементы оборванных ходов копились.
test("мост Codex: набор «уже шло в консоль» не растёт при перекрытых ходах; живой элемент помнится", () => {
  const items = createStreamedItems();
  items.add("a-1", "A");   // ход A идёт всё время
  for (let i = 1; i <= 5000; i++) {
    items.add(`b${i}-1`, `B${i}`);
    items.add(`b${i}-2`, `B${i}`);
    items.endTurn(`B${i}`);   // ход оборван: item/completed его элементов не было
    assert.ok(items.size <= 1, `после хода B${i} в наборе ${items.size}`);
  }
  assert.ok(items.has("a-1"), "элемент идущего хода помнится: его готовая мысль не напечатается второй раз");
  items.complete("a-1");
  assert.equal(items.size, 0);
  // Без номера хода — запасной предел: старейшие уходят первыми.
  for (let i = 0; i < STREAMED_ITEMS_LIMIT + 50; i++) items.add(`x${i}`);
  assert.equal(items.size, STREAMED_ITEMS_LIMIT);
  assert.ok(!items.has("x0") && items.has(`x${STREAMED_ITEMS_LIMIT + 49}`));
  items.add(`x${STREAMED_ITEMS_LIMIT + 49}`, "T");
  assert.equal(items.size, STREAMED_ITEMS_LIMIT, "повтор элемента не добавляет записи");
  items.clear();
  assert.equal(items.size, 0);
});
