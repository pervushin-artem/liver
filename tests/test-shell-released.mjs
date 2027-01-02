// Выложенные программы окна (выпуски runtime-shell-<номер>) с панелью этой копии. Открытое окно переживает обновление
// панели, поэтому каждая программа нынешнего протокола обязана понимать её ответы: один незнакомый ей пункт меню —
// и вход не удаётся. Программы — настоящие, из выпусков, на экране машины CI (tests/helpers/shell-window.mjs).
// Список — tests/fixtures/shell/released.json: часть shell таблицы tools/package-parts.json каждого прежнего номера.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { shellProgramsIn } from "../console-core/platform/window-shell.mjs";
import { fetchPart, packageParts, partFiles, unpack } from "../console-core/runtime-parts.mjs";
import { PROTOCOL } from "../shell/host.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { ROOT, logOf, openWindow, opened, realPanel, skip } from "./helpers/shell-window.mjs";

const released = JSON.parse(readFileSync(new URL("fixtures/shell/released.json", import.meta.url), "utf8"));
const numbers = released.parts.map(({ version }) => version);

test("список выложенных программ — весь: нынешний протокол, номера подряд до нынешнего", () => {
  assert.equal(released.protocol, PROTOCOL, "новый протокол — список заново: прежние программы узнают о нём по номеру");
  const { version } = packageParts().shell;
  const series = (number) => number.slice(0, number.lastIndexOf("."));
  const last = (number) => Number(number.slice(number.lastIndexOf(".") + 1));
  const all = [...numbers, version];
  all.slice(1).forEach((number, at) => assert.ok(series(number) !== series(all[at]) || last(number) === last(all[at]) + 1,
    `между ${all[at]} и ${number} пропуск: часть shell прежнего номера — в released.json`));
});

for (const part of released.parts) {
  test(`программа ${part.version} с нынешней панелью: открывается, входит, входит заново`, { skip, timeout: 300_000 }, async () => {
    const files = partFiles(part);
    assert.equal(files.length, 1, "для этой системы программа выложена");
    const home = mkdtempSync(join(tmpdir(), "ac-shell-released-"));
    const panel = await realPanel();
    let window = null;
    try {
      const [[url, sha256]] = files;
      const dir = join(home, "program");
      mkdirSync(dir);
      await unpack(await fetchPart(url, join(home, "shell.tar.gz"), sha256), dir);
      const program = shellProgramsIn(dir).find((path) => existsSync(path));
      window = openWindow(join(ROOT, "shell"), panel.env, [], program);
      await window.seen(opened(panel.origin), { ms: 90_000 });
      await window.seen((event) => event.event === "title");
      const before = window.events().length;
      await window.send("start");
      await window.seen(opened(panel.origin), { from: before });
      assert.deepEqual(window.events().filter((event) => ["error", "refused"].includes(event.event)), []);
      await window.send("quit");
      assert.equal(await window.exited, 0);
      const log = logOf(panel.env.LIVER_TEST_REPORT);
      assert.doesNotMatch(existsSync(log) ? readFileSync(log, "utf8") : "", /unknown variant|missing field|invalid type/, "ответ не разобран");
    } finally {
      await window?.stop();
      await panel.stop();
      removeTestDir(home);
    }
  });
}
