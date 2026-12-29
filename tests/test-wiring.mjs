// Связка модулей одного процесса (console-core/wiring.mjs): функция ищется при вызове, не
// подключённая — ошибка при сборке (assertWired), а не на редком пути посреди работы.
import { test } from "node:test";
import assert from "node:assert/strict";

import { assertWired, late } from "../console-core/wiring.mjs";

test("late: функция ищется при вызове, по кругу; assertWired называет не подключённые", () => {
  const target = {};
  const { ping, pong } = late(target, "проба");
  assert.throws(() => ping(1), /проба: функция ping не подключена/, "до сборки — понятная ошибка");
  assert.throws(() => assertWired(target, "проба"), /проба: не подключены ping, pong/);
  target.ping = (n) => (n > 0 ? pong(n - 1) : "ping");
  target.pong = (n) => (n > 0 ? ping(n - 1) : "pong");
  assert.doesNotThrow(() => assertWired(target, "проба"));
  assert.equal(ping(3), "pong", "модули зовут друг друга по кругу");
  target.ping = () => "новая";
  assert.equal(ping(), "новая", "ищется при каждом вызове");
  assert.doesNotThrow(() => assertWired({}), "ничего не запрошено — всё подключено");
});
