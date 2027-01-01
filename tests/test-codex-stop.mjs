// Просьба остановиться (stop.request) в каждый миг запуска моста Codex: настоящий bridge.mjs,
// поддельные Telegram и app-server. Данная этому запуску исполняется сразу, а не теряется до
// принудительного снятия; оставшаяся от прежнего убирается, и мост работает.
import "./fixtures/clean-agent-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { requestStop } from "../console-core/stop-request.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";
import { exited } from "./helpers/cleanup.mjs";
import { bridgeUp, closeBridges, readLog, requests, startBridge, textsTo, until } from "./helpers/codex-bridge.mjs";

const OWNER = "111";

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "codex-stop-"));
  const s = { root, home: join(root, "home"), stateDir: join(root, "agent", "state"), work: join(root, "work"), log: join(root, "codex.jsonl"), accessFile: join(root, "agent", "access.json") };
  t.after(() => closeBridges(s));
  for (const dir of [s.home, s.stateDir, s.work]) mkdirSync(dir, { recursive: true });
  writeFileSync(s.accessFile, JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} }));
  const bot = await startFakeBotApi({ username: "agent_one_bot" });
  const ask = (mode, at) => requestStop({ stateDir: join(root, "agent"), kind: "codex" }, mode, at);
  const leftovers = () => readdirSync(s.stateDir).filter((name) => name.startsWith("stop.request") || name === "bridge.pid");
  return { s, bot, ask, leftovers, start: () => startBridge(s, bot, []) };
}

const MOMENTS = {
  // Время просьбы — позже запуска, а файл уже лежит: мост ещё не следит.
  "до начала слежения": { before: ({ ask }, mode) => ask(mode, Date.now() + 60_000) },
  "поднимается app-server": { when: ({ s }) => readLog(s).some((entry) => entry.request === "initialize") },
  "мост спрашивает Telegram, кто он": { hold: "getMe", when: ({ bot }) => bot.calls.some(({ method }) => method === "getMe") },
  "мост записал свой номер": { when: ({ s }) => existsSync(join(s.stateDir, "bridge.pid")) },
  "мост слушает": { when: ({ bot }) => bot.calls.some(({ method }) => method === "getUpdates") },
};

for (const [moment, { before, hold, when }] of Object.entries(MOMENTS)) {
  for (const mode of ["interrupt", "drain"]) {
    test(`мост Codex: ${mode} — ${moment}`, { timeout: 120_000 }, async (t) => {
      const world = await setup(t);
      const release = hold ? world.bot.holdMethod(hold) : () => {};
      before?.(world, mode);
      const bridge = world.start();
      if (when) {
        await until(() => when(world), { what: () => `${moment}\n${bridge.output()}` });
        world.ask(mode);
      }
      // Ответ Telegram не отпущен: остановка его не ждёт.
      const { code } = await exited(bridge.child, { timeoutMs: 20_000, what: `мост (${moment})` }).finally(release);
      assert.equal(code, 0, bridge.output());
      assert.match(bridge.output(), /Останавливаю Telegram-мост/);
      assert.doesNotMatch(bridge.output(), /\[fatal\]/);
      assert.deepEqual(world.leftovers(), [], "ни просьбы, ни номера");
      if (before) assert.equal(requests(world.s, "thread/start").length, 0, "разговор не начинался");
    });
  }
}

test("мост Codex: просьба прежнего запуска убирается, и мост работает", { timeout: 120_000 }, async (t) => {
  const { s, bot, ask, leftovers, start } = await setup(t);
  ask("interrupt", Date.now() - 60_000);
  const bridge = start();
  await bridgeUp(bridge);
  assert.deepEqual(leftovers(), ["bridge.pid"]);
  bot.push({ message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: Number(OWNER), type: "private" }, from: { id: Number(OWNER) }, text: "привет" } });
  await until(() => textsTo(bot, OWNER).includes("ok"), { what: () => `ответ\n${bridge.output()}` });
  assert.equal(requests(s, "turn/start").length, 1);
});
