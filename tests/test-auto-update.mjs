// Проверка обновлений и автообновление исправлений (web-panel/auto-update.mjs). Владелец,
// 16.12.2026: проверка — при запуске и не чаще раза в сутки; автообновление по умолчанию
// выключено; новая версия — только кнопкой.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createAutoUpdater } from "../web-panel/auto-update.mjs";

const withHome = async (fn) => { const home = mkdtempSync(join(tmpdir(), "liver-auto-")); try { await fn(home); } finally { rmSync(home, { recursive: true, force: true }); } };
const info = (extra = {}) => ({ current: "1.1.0", patchTag: "v1.1.2", patchVersion: "1.1.2", patchNotes: "1.1.2\nголос", kind: "patch", ...extra });

test("по умолчанию выключено: проверка идёт, но ничего не ставится", () => withHome(async (home) => {
  let checks = 0;
  const auto = createAutoUpdater({ env: { AGENT_CONSOLE_HOME: home }, check: async () => { checks++; return info(); }, install: async () => assert.fail("не ставить") });
  assert.equal(auto.enabled(), false);
  assert.deepEqual(await auto.run(), { skipped: "off" });
  assert.equal(checks, 1, "проверка при запуске всё равно идёт — её видит панель");
}));

test("включено: исправление своей версии ставится, записка «что исправлено» — до показа владельцу", () => withHome(async (home) => {
  const installed = [];
  const env = { AGENT_CONSOLE_HOME: home };
  const auto = createAutoUpdater({ env, now: () => Date.parse("2026-12-16T10:00:00Z"), check: async () => info(), install: async (tag) => { installed.push(tag); } });
  assert.equal(auto.setEnabled(true), true);
  assert.deepEqual(await auto.run(), { installed: "v1.1.2" });
  assert.deepEqual(installed, ["v1.1.2"]);
  assert.equal(auto.notice("1.1.0"), null, "записка — только когда версия уже стоит");
  assert.deepEqual(auto.notice("1.1.2"), { from: "1.1.0", to: "1.1.2", notes: "1.1.2\nголос", at: "2026-12-16T10:00:00.000Z" });
  auto.dismiss();
  assert.equal(auto.notice("1.1.2"), null);
  // Только новая версия, без исправлений своей — сама не ставится.
  const none = createAutoUpdater({ env, check: async () => info({ patchTag: null, kind: "release" }), install: async () => assert.fail("новая версия — только кнопкой") });
  assert.deepEqual(await none.run(), { skipped: "none" });
}));

test("не встало — причина видна, записки нет, то же исправление не пробуется сутки", () => withHome(async (home) => {
  let time = Date.parse("2026-12-16T10:00:00Z");
  let tries = 0;
  const env = { AGENT_CONSOLE_HOME: home };
  const auto = createAutoUpdater({ env, now: () => time, check: async () => info(), install: async () => { tries++; throw new Error("нет сети"); } });
  auto.setEnabled(true);
  assert.equal((await auto.run()).error, "нет сети");
  assert.equal(auto.notice("1.1.2"), null);
  assert.deepEqual(auto.failure(), { tag: "v1.1.2", version: "1.1.2", error: "нет сети" });
  assert.deepEqual(await auto.run(), { skipped: "failed-recently" });
  time += 25 * 3600_000;
  await auto.run();
  assert.equal(tries, 2, "через сутки — снова");
  assert.ok(!existsSync(join(home, "update-notice.json")));
  assert.equal(JSON.parse(readFileSync(join(home, "update-settings.json"), "utf8")).auto, true);
}));

test("расписание: первая проверка через минуту после запуска, дальше — раз в сутки", () => withHome(async (home) => {
  const delays = [];
  const pending = [];
  const timers = { set: (fn, ms) => { delays.push(ms); pending.push(fn); return pending.length; }, clear: () => {} };
  const auto = createAutoUpdater({ env: { AGENT_CONSOLE_HOME: home }, timers, check: async () => info(), install: async () => {} });
  auto.start();
  auto.start();
  assert.deepEqual(delays, [60_000], "второй start ничего не добавляет");
  await pending[0]();
  assert.deepEqual(delays, [60_000, 24 * 3600_000]);
  auto.stop();
}));

test("кнопка уже обновляет — автообновление пропускает ход, неудачей это не считается", () => withHome(async (home) => {
  const auto = createAutoUpdater({ env: { AGENT_CONSOLE_HOME: home }, busy: () => true, check: async () => info(), install: async () => assert.fail("не мешать кнопке") });
  auto.setEnabled(true);
  assert.deepEqual(await auto.run(), { skipped: "busy" });
  assert.equal(auto.failure(), null);
}));

test("причина неудачи хранит ключ словаря — панель покажет её на своём языке", () => withHome(async (home) => {
  const { TextError, messageOf, translator } = await import("../console-core/i18n.mjs");
  const auto = createAutoUpdater({ env: { AGENT_CONSOLE_HOME: home }, check: async () => info(), install: async () => { throw new TextError("update.dirty"); } });
  auto.setEnabled(true);
  await auto.run();
  const failure = auto.failure();
  assert.equal(failure.key, "update.dirty");
  assert.equal(messageOf(failure, translator("en")), translator("en")("update.dirty"));
}));
