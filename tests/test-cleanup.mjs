// Уборка папки теста (tests/helpers/cleanup.mjs): занятость пережидается, настоящая ошибка видна сразу.
import assert from "node:assert/strict";
import { test } from "node:test";

import { removeTestDir } from "./helpers/cleanup.mjs";

/** Сколько раз пробовали убрать, если первые times попыток отказали кодом code. */
function attempts(code, platform, times = 2) {
  let count = 0;
  const remove = () => { count += 1; if (count <= times) throw Object.assign(new Error(code), { code }); };
  try { removeTestDir("x", { platform, remove }); } catch (error) { assert.equal(error.code, code); return { count, failed: true }; }
  return { count, failed: false };
}

test("в папку ещё дописывают — повтор на всех системах; отказ в правах — повтор только на Windows", () => {
  for (const platform of ["win32", "linux", "darwin"]) {
    assert.deepEqual(attempts("ENOTEMPTY", platform), { count: 3, failed: false }, platform);
    assert.deepEqual(attempts("EPERM", platform), platform === "win32" ? { count: 3, failed: false } : { count: 1, failed: true }, platform);
    assert.deepEqual(attempts("EINVAL", platform), { count: 1, failed: true }, platform);
  }
});

test("за срок не убралась — ошибка с тем же кодом", () => {
  const remove = () => { throw Object.assign(new Error("занята"), { code: "ENOTEMPTY" }); };
  assert.throws(() => removeTestDir("x", { platform: "linux", remove, timeoutMs: 0 }), (error) => error.code === "ENOTEMPTY" && /повторов/.test(error.message));
});
