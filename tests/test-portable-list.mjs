// Список известных отказов переноса (tools/portable-tests.mjs) может только сокращаться.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { compare, failureText, knownFailures, skippedCount } from "../tools/portable-tests.mjs";

test("новый отказ, исправленный тест из списка и несуществующий файл — ошибки", () => {
  const results = new Map([["a.mjs", true], ["b.mjs", false], ["c.mjs", true], ["d.mjs", false]]);
  assert.deepEqual(compare(results, ["b.mjs", "d.mjs"]), []);
  assert.deepEqual(compare(results, ["b.mjs"]), ["упал и не в списке: d.mjs"]);
  assert.deepEqual(compare(results, ["b.mjs", "c.mjs", "d.mjs"]), ["теперь проходит — уберите из списка: c.mjs"]);
  assert.deepEqual(compare(results, ["b.mjs", "d.mjs", "x.mjs"]), ["в списке, но такого теста нет: x.mjs"]);
});

test("в списках только существующие тесты, без повторов; неизвестная система — ошибка", () => {
  for (const platform of ["linux", "darwin"]) {
    const list = knownFailures(platform);
    assert.equal(new Set(list).size, list.length);
    for (const file of list) assert.ok(existsSync(new URL(file, import.meta.url)), file);
  }
  assert.throws(() => knownFailures("freebsd"), /нет списка/);
});

test("пропущенные тесты видны: итог node --test в обоих видах", () => {
  assert.equal(skippedCount("# pass 3\n# skipped 2\n# todo 0"), 2);
  assert.equal(skippedCount("ℹ skipped 1\r\n"), 1);
  assert.equal(skippedCount("# skipped 0\n"), 0);
  assert.equal(skippedCount("оборвалось"), 0);
});

test("отказ в журнале прогона — с причиной целиком; нет блока отказа — весь вывод", () => {
  const output = "ok 1 - a\n  ---\n  ...\nnot ok 2 - b\n  ---\n  error: |-\n    не дождались: демон\n    журнала нет\n  ...\nok 3 - c\n[sandbox] x\n";
  assert.equal(failureText(output), "not ok 2 - b\n  ---\n  error: |-\n    не дождались: демон\n    журнала нет\n  ...\n[sandbox] x");
  assert.equal(failureText("SyntaxError"), "SyntaxError");
  assert.match(failureText(`not ok 1 - a\n${"  б\n".repeat(500)}  ...\n`), /^not ok 1 - a\n[^]*… ещё строк: 302$/);
  const cut = failureText(`${Array.from({ length: 500 }, (_, i) => `строка ${i}`).join("\n")}\nпредел времени 600 с`).split("\n");
  assert.deepEqual([cut.length, cut[0], cut.at(-1)], [201, "… пропущено строк: 301", "предел времени 600 с"], "блока отказа нет — конец вывода");
});

test("CI запускает все тесты на Linux и macOS через список, без послаблений", () => {
  const yml = readFileSync(new URL("../.github/workflows/checks.yml", import.meta.url), "utf8");
  assert.equal(yml.match(/run: node tools\/portable-tests\.mjs\s*$/gm)?.length, 2);
  assert.doesNotMatch(yml, /--report|continue-on-error/);
});
