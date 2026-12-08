// Запуск программ в чатах (run) выключен кодом на всех системах (docs/ПЕСОЧНИЦА.md): никакие
// настройки его не включают, а прежнего раннера и установщика в репозитории нет.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";

import * as sandbox from "../claude-router/sandbox.mjs";

const at = (path) => new URL(`../${path}`, import.meta.url);

test("модуль песочницы умеет только объяснить отказ: ни настроек, ни запуска программ", () => {
  assert.deepEqual(Object.keys(sandbox), ["sandboxMissing"]);
  assert.match(sandbox.sandboxMissing(), /песочница отключена/);
  assert.doesNotMatch(sandbox.sandboxMissing(), /install|PowerShell/, "установка не предлагается");
  assert.doesNotMatch(readFileSync(at("claude-router/sandbox.mjs"), "utf8"), /^import /m);
});

test("прежних раннера и установщика нет, и роутер ими не пользуется", () => {
  assert.equal(existsSync(at("sandbox")), false);
  for (const name of readdirSync(at("claude-router")).filter((file) => file.endsWith(".mjs"))) {
    const code = readFileSync(at(`claude-router/${name}`), "utf8").replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(code, /sandbox\.json|run-in-sandbox|install-sandbox|runInSandbox|readSandbox|extraWritable/, name);
  }
  const router = readFileSync(at("claude-router/router.mjs"), "utf8").replaceAll("\r\n", "\n");
  assert.match(router, /case "run":\n {8}return \{ error: sandboxMissing\(\) \};\n/);
});
