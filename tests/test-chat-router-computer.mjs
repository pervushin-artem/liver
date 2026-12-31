// Роутер чатов сквозным прогоном (стенд — tests/helpers/chat-router.mjs): управление компьютером
// из лички владельца.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { DO, OWNER, STRANGER, dm, setup, waitFor } from "./helpers/chat-router.mjs";

test("управление компьютером — у лички владельца; забрал управление — закрыто до его нового сообщения; у гостя нет", async () => {
  const log = join(tmpdir(), `computer-ops-${process.pid}.log`);
  const stop = join(tmpdir(), `computer-stop-${process.pid}`);
  const t = await setup({ spec: { computerDriver: [process.execPath, fileURLToPath(new URL("./fixtures/fake-computer.mjs", import.meta.url))] }, env: { FAKE_COMPUTER_LOG: log, FAKE_COMPUTER_STOP_FILE: stop } });
  try {
    t.api.push(dm(STRANGER, DO({ call: "computer_screenshot" })));
    const guest = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.[0]?.call === "computer_screenshot"), 15_000, "попытка гостя");
    assert.equal(guest.results[0].isError, true);
    assert.match(guest.results[0].text, /неизвестный инструмент/);
    t.api.push(dm(OWNER, [DO({ call: "computer_screenshot" }), DO({ call: "computer_click", args: { x: 10, y: 10 } })].join("\n")));
    const own = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 2), 15_000, "вызовы владельца");
    assert.equal(own.results[0].images, 1, own.results[0].text);
    assert.match(own.results[0].text, /Монитор 2 из 2/);
    assert.match(own.results[1].text, /^Клик \(10, 10\)/);
    assert.ok(readFileSync(log, "utf8").includes('"op":"click"'));
    // Владелец нажал «Забрать управление»: в том же ходе агент не может ни кликнуть, ни смотреть.
    writeFileSync(stop, "");
    t.api.push(dm(OWNER, [DO({ call: "computer_click", args: { x: 1, y: 1 } }), DO({ call: "computer_screenshot" })].join("\n")));
    const stopped = await waitFor(() => t.turns().filter((e) => e.ev === "turn" && e.results?.length === 2)[1], 15_000, "остановка");
    assert.match(stopped.results[0].text, /владелец забрал управление/);
    assert.match(stopped.results[1].text, /закрыты до его нового сообщения/);
    const opsBefore = readFileSync(log, "utf8").trim().split("\n").length;
    assert.ok(!readFileSync(log, "utf8").split("\n").slice(-2).join("").includes("screenshot"), "после остановки — даже без снимка");
    // Гость открыть не может; новое сообщение владельца — может.
    t.api.push(dm(STRANGER, DO({ call: "computer_screenshot" })));
    await waitFor(() => t.turns().filter((e) => e.ev === "turn" && e.results?.[0]?.call === "computer_screenshot" && e.results.length === 1).length >= 2, 15_000, "гость");
    assert.equal(readFileSync(log, "utf8").trim().split("\n").length, opsBefore);
    t.api.push(dm(OWNER, DO({ call: "computer_click", args: { x: 1, y: 1 } })));
    const again = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 1 && /^Клик \(1, 1\)/.test(e.results[0].text)), 15_000, "снова можно");
    assert.equal(again.results[0].isError, false);
    assert.ok(readFileSync(log, "utf8").includes('"op":"resume"'));
    const starts = t.turns().filter((e) => e.ev === "start");
    const settingsOf = (start) => readFileSync(start.args[start.args.indexOf("--settings") + 1], "utf8");
    assert.doesNotMatch(settingsOf(starts.find((e) => e.mode === "dontAsk")), /computer_/);
    assert.match(settingsOf(starts.find((e) => e.mode === "auto")), /mcp__chat__computer_click/);
  } finally { await t.close(); rmSync(log, { force: true }); rmSync(stop, { force: true }); }
});

test("управление компьютером: сообщение владельца, пришедшее посреди хода, не открывает компьютер, пока агент его не получил", async () => {
  const log = join(tmpdir(), `computer-ops-mid-${process.pid}.log`);
  const stop = join(tmpdir(), `computer-stop-mid-${process.pid}`);
  const t = await setup({ spec: { computerDriver: [process.execPath, fileURLToPath(new URL("./fixtures/fake-computer.mjs", import.meta.url))] }, env: { FAKE_COMPUTER_LOG: log, FAKE_COMPUTER_STOP_FILE: stop } });
  try {
    t.api.push(dm(OWNER, DO({ call: "computer_screenshot" })));
    await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.[0]?.call === "computer_screenshot"), 15_000, "снимок");
    // Владелец забирает управление посреди хода и пишет «стоп»; агент в этом же ходе пробует снова.
    writeFileSync(stop, "");
    t.api.push(dm(OWNER, [DO({ call: "computer_click", args: { x: 1, y: 1 } }), DO({ sleep: 2500 }), DO({ call: "computer_click", args: { x: 2, y: 2 } })].join("\n")));
    await waitFor(() => t.turns().some((e) => e.ev === "start" || e.ev === "turn"), 15_000, "ход начался");
    await new Promise((r) => setTimeout(r, 800));
    t.api.push(dm(OWNER, "стоп, не трогай"));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 2), 20_000, "ход с двумя кликами");
    assert.match(turn.results[0].text, /владелец забрал управление/);
    assert.match(turn.results[1].text, /закрыты до его нового сообщения/, "«стоп» ещё не доставлен — компьютер закрыт");
    assert.ok(!readFileSync(log, "utf8").includes('"x":2'), "второй клик не дошёл до драйвера");
  } finally { await t.close(); rmSync(log, { force: true }); rmSync(stop, { force: true }); }
});
