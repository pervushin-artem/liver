// Проверка обновлений и автообновление (web-panel/auto-update.mjs).
// Проверка — при запуске и не чаще раза в сутки; автообновление по умолчанию
// выключено, и тогда без нажатия ничего не ставится; включено — ставится всё, кроме переписанной истории.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { noteProblem } from "../console-core/update-journal.mjs";
import { createAutoUpdater } from "../web-panel/auto-update.mjs";
import { OFFLINE_TTL_MS, createUpdate } from "../web-panel/server-update.mjs";

const withHome = async (fn) => { const home = mkdtempSync(join(tmpdir(), "liver-auto-")); try { await fn(home); } finally { removeTestDir(home); } };
const SHA = "a".repeat(40);
const info = (extra = {}) => ({ current: "1.3052.0", latest: "1.3054.0", available: true, target: SHA, notes: "1.3054 — голос", rewritten: false, ...extra });

test("по умолчанию выключено: проверка идёт, но ничего не ставится", () => withHome(async (home) => {
  let checks = 0;
  const auto = createAutoUpdater({ env: { AGENT_CONSOLE_HOME: home }, check: async () => { checks++; return info(); }, install: async () => assert.fail("не ставить") });
  assert.equal(auto.enabled(), false);
  assert.deepEqual(await auto.run(), { skipped: "off" });
  assert.equal(checks, 1, "проверка при запуске всё равно идёт — её видит панель");
}));

test("включено: обновление ставится, записка «что нового» — когда версия уже стоит", () => withHome(async (home) => {
  const installed = [];
  const env = { AGENT_CONSOLE_HOME: home };
  const auto = createAutoUpdater({ env, now: () => Date.parse("2026-12-16T10:00:00Z"), check: async () => info(), install: async (tag) => { installed.push(tag); } });
  assert.equal(auto.setEnabled(true), true);
  assert.deepEqual(await auto.run(), { installed: SHA });
  assert.deepEqual(installed, [SHA]);
  assert.equal(auto.notice("1.3052.0"), null, "записка — только когда версия уже стоит");
  assert.deepEqual(auto.notice("1.3054.0"), { from: "1.3052.0", to: "1.3054.0", notes: "1.3054 — голос", at: "2026-12-16T10:00:00.000Z" });
  assert.ok(auto.notice("v1.3054.0"), "сравнение номеров, а не строк");
  auto.dismiss();
  assert.equal(auto.notice("1.3054.0"), null);
  const none = createAutoUpdater({ env, check: async () => info({ available: false }), install: async () => assert.fail("нечего ставить") });
  assert.deepEqual(await none.run(), { skipped: "none" });
}));

test("включено: смена старшего номера ставится сама; переписанная история main — только кнопкой", () => withHome(async (home) => {
  const env = { AGENT_CONSOLE_HOME: home };
  const installed = [];
  const major = createAutoUpdater({ env, check: async () => info({ latest: "2.0.0" }), install: async (target) => { installed.push(target); } });
  major.setEnabled(true);
  assert.deepEqual(await major.run(), { installed: SHA });
  assert.equal(major.notice("2.0.0").to, "2.0.0");
  const other = createAutoUpdater({ env, check: async () => info({ rewritten: true, latest: "2.0.0" }), install: async () => assert.fail("другая история — только кнопкой") });
  assert.deepEqual(await other.run(), { skipped: "rewritten" });
  assert.deepEqual([installed, other.failure()], [[SHA], null]);
}));

test("включено: номер цели не узнать — ставится тоже; «Обновлено до …» называет номер поставленной, неудача — начало правки", () => withHome(async (home) => {
  const env = { AGENT_CONSOLE_HOME: home };
  const unknown = async () => info({ latest: null });
  const auto = createAutoUpdater({ env, check: unknown, install: async () => ({ to: "1.3055.0" }) });
  auto.setEnabled(true);
  assert.deepEqual(await auto.run(), { installed: SHA });
  assert.equal(auto.notice("1.3055.0").to, "1.3055.0");
  let current = "1.3052.0", available = true;
  const { world, update, view } = serverUpdate(home, async (n) => (n === 1 ? offline() : info({ latest: null, current, available })), { apply: async () => { throw new Error("нет места"); } });
  update.startAutoUpdate();
  await view();
  world.time += OFFLINE_TTL_MS;
  world.armed.shift().fn(); // повтор без связи — тот же ход, что у цикла
  for (let i = 0; i < 200 && !(await view()).autoFailed; i++) await new Promise((resolve) => { setTimeout(resolve, 5); });
  assert.deepEqual((await view()).autoFailed, { version: null, target: SHA, error: "нет места" });
  [current, available] = ["1.3055.0", false];
  world.time += 25 * 3600_000;
  assert.equal((await view()).autoFailed, null, "обновились иначе — говорить не о чем");
}));

test("не встало — причина видна, записки нет, сутки не пробуется никакое (у каждой правки main своя цель)", () => withHome(async (home) => {
  let time = Date.parse("2026-12-16T10:00:00Z");
  let tries = 0;
  const env = { AGENT_CONSOLE_HOME: home };
  let target = SHA;
  const auto = createAutoUpdater({ env, now: () => time, check: async () => info({ target }), install: async () => { tries++; throw new Error("нет сети"); } });
  auto.setEnabled(true);
  assert.equal((await auto.run()).error, "нет сети");
  assert.equal(auto.notice("1.3054.0"), null);
  assert.deepEqual(auto.failure(), { version: "1.3054.0", target: SHA, from: "1.3052.0", at: "2026-12-16T10:00:00.000Z", error: "нет сети" });
  target = "b".repeat(40);
  assert.deepEqual(await auto.run(), { skipped: "failed-recently" }, "новая правка main — не повод пробовать раньше");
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

// Установка требует интернета и доводит программу до последней правки.
// Сеть пропала после раскладки — пометка «не закончена»; панель доделывает сама, без настройки.
test("установка не закончена: панель доделывает обновление сразу после запуска, автообновление не нужно", () => withHome(async (home) => {
  const { clearInstallPending, markInstallPending, installPending } = await import("../console-core/install-finish.mjs");
  const env = { AGENT_CONSOLE_HOME: home };
  markInstallPending(env);
  const delays = [];
  const timers = { set: (fn, ms) => { delays.push(ms); return 1; }, clear: () => {} };
  let online = false;
  const installed = [];
  const auto = createAutoUpdater({ env, timers, check: async () => (online ? info() : { failed: true, offline: true }), install: async (t) => { installed.push(t); clearInstallPending(env); } });
  assert.equal(auto.enabled(), false);
  auto.start();
  assert.deepEqual(delays, [5_000], "сразу после запуска, а не через минуту");
  assert.deepEqual(await auto.run(), { skipped: "offline" });
  assert.equal(auto.installPending().pending, true, "нет сети — пометка остаётся, панель показывает полосу");
  assert.equal(auto.installPending().error, undefined, "причина — сеть: полоса про интернет");
  online = true;
  assert.deepEqual(await auto.run(), { installed: SHA });
  assert.deepEqual([installed, installPending(env)], [[SHA], false]);
  // Уже последняя — пометка просто снимается.
  markInstallPending(env);
  const latest = createAutoUpdater({ env, check: async () => ({ current: "1.3054.0", available: false }), install: async () => assert.fail("нечего ставить") });
  assert.deepEqual(await latest.run(), { finished: "1.3054.0" });
  assert.equal(installPending(env), false);
  assert.deepEqual(await createAutoUpdater({ env, check: async () => info(), install: async () => assert.fail("установка закончена") }).run(), { skipped: "off" });
}));

test("включили — проверка и установка сразу; не встало — повторное включение раньше суток не пробует", () => withHome(async (home) => {
  const applied = [];
  const { world, auto, view } = serverUpdate(home, async () => info(), { apply: async (target) => { applied.push(target); throw new Error("нет места"); } });
  const until = async (done) => { for (let i = 0; i < 400 && !(await done()); i++) await new Promise((resolve) => { setTimeout(resolve, 5); }); };
  assert.deepEqual(auto(false), { auto: false });
  await view();
  assert.deepEqual([applied, world.checks], [[], 1], "выключено — ничего, проверку спросила страница");
  assert.deepEqual(auto(true), { auto: true }, "ответ не ждёт установки");
  await until(async () => (await view()).autoFailed);
  assert.deepEqual([applied, world.checks], [[SHA], 2]);
  auto(false);
  auto(true);
  await until(() => world.checks === 3);
  await view();
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.deepEqual([applied, world.checks], [[SHA], 3], "проверили, но сутки не прошли");
  world.time += 25 * 3600_000;
  auto(true);
  await until(() => applied.length === 2);
  assert.deepEqual(applied, [SHA, SHA]);
}));

test("обновились кнопкой — начатая установка закончена: при выключенном автообновлении следующее без нажатия не встанет", () => withHome(async (home) => {
  const { installPending, markInstallPending, recordInstallFailure } = await import("../console-core/install-finish.mjs");
  const env = { AGENT_CONSOLE_HOME: home };
  const applied = [];
  const { install, view } = serverUpdate(home, async () => info(), { apply: async (target) => { applied.push(target); return { to: "1.3054.0" }; } });
  markInstallPending(env);
  recordInstallFailure(env, new Error("нет места"), new Date("2027-01-01T09:00:00Z"));
  assert.ok((await view()).installPending.error);
  await install(SHA);
  assert.deepEqual([applied, installPending(env), (await view()).installPending], [[SHA], false, null]);
}));

test("установка не доделалась не из-за сети — причина в полосе, пауза сутки, а не попытка каждый час", () => withHome(async (home) => {
  const { TextError } = await import("../console-core/i18n.mjs");
  const { markInstallPending, installPending } = await import("../console-core/install-finish.mjs");
  const env = { AGENT_CONSOLE_HOME: home };
  markInstallPending(env);
  let time = Date.parse("2026-12-29T10:00:00Z");
  let tries = 0;
  const auto = createAutoUpdater({ env, now: () => time, check: async () => info(), install: async () => { tries++; throw new TextError("update.rolled_back", { tag: "1.3054", current: "1.3052" }); } });
  assert.equal((await auto.run()).failed, SHA);
  assert.equal(auto.installPending().key, "update.rolled_back");
  time += 3600_000;
  assert.deepEqual(await auto.run(), { skipped: "failed-recently" });
  time += 24 * 3600_000;
  await auto.run();
  assert.deepEqual([tries, installPending(env)], [2, true]);
}));

test("конец установки: пометка снимается только при успехе; нет сети — «offline»", () => withHome(async (home) => {
  const { finishInstall, installPending } = await import("../console-core/install-finish.mjs");
  const env = { AGENT_CONSOLE_HOME: home };
  const offline = { checkForUpdate: async () => { throw Object.assign(new Error("could not resolve host"), { offline: true }); }, applyUpdate: async () => assert.fail("не ставить") };
  assert.equal((await finishInstall({ env, update: offline })).reason, "offline");
  assert.equal(installPending(env), true);
  const applied = [];
  const online = { checkForUpdate: async () => ({ supported: true, available: true, target: SHA }), applyUpdate: async (t) => { applied.push(t); return { to: "1.3054.0" }; } };
  assert.deepEqual(await finishInstall({ env, update: online }), { ok: true, to: "1.3054.0" });
  assert.deepEqual([applied, installPending(env)], [[SHA], false]);
  const broken = { checkForUpdate: async () => ({ supported: true, available: true, target: SHA }), applyUpdate: async () => { throw new Error("самопроверка"); } };
  assert.equal((await finishInstall({ env, update: broken })).reason, "failed");
  assert.equal(installPending(env), true, "не встало — первый запуск повторит");
}));

test("конец установки: git отказал не из-за сети, папка не читается, обновление не встало — неудача с причиной и паузой", () => withHome(async (home) => {
  const { finishInstall, installPendingState } = await import("../console-core/install-finish.mjs");
  const { TextError } = await import("../console-core/i18n.mjs");
  const env = { AGENT_CONSOLE_HOME: home };
  // fetch отказал не из-за сети (пересозданная метка и т. п.): не «offline», причина записана.
  const refused = new TextError("update.fetch_failed", { error: "would clobber existing tag" });
  refused.offline = false;
  let result = await finishInstall({ env, update: { checkForUpdate: async () => { throw refused; }, applyUpdate: async () => assert.fail("не ставить") } });
  assert.equal(result.reason, "failed");
  assert.match(result.error, /would clobber existing tag/);
  assert.equal(installPendingState(env).key, "update.fetch_failed");
  assert.ok(installPendingState(env).failedAt, "пауза сутки, а не повтор каждый час");
  // git не читает папку (dubious ownership) — не «готово».
  result = await finishInstall({ env, update: { checkForUpdate: async () => ({ supported: false, problem: "detected dubious ownership in repository" }), applyUpdate: async () => assert.fail("не ставить") } });
  assert.deepEqual([result.ok, result.reason], [false, "failed"]);
  assert.match(result.error, /dubious ownership/);
  assert.equal(installPendingState(env).key, "update.git_broken");
  // Обновление не встало — тоже записано (иначе панель повторила бы его сразу после запуска).
  result = await finishInstall({ env, update: { checkForUpdate: async () => ({ supported: true, available: true, target: SHA }), applyUpdate: async () => { throw new TextError("update.rolled_back", { tag: "1.3054", current: "1.3052" }); } } });
  assert.equal(result.reason, "failed");
  assert.equal(installPendingState(env).key, "update.rolled_back");
  assert.ok(installPendingState(env).failedAt);
}));

test("незаконченная установка: проверка отказала не из-за сети — причина в полосе, следующая попытка через сутки, а не через час", () => withHome(async (home) => {
  const { markInstallPending } = await import("../console-core/install-finish.mjs");
  const env = { AGENT_CONSOLE_HOME: home };
  markInstallPending(env);
  let time = Date.parse("2026-12-29T10:00:00Z");
  const delays = [];
  const pending = [];
  const timers = { set: (fn, ms) => { delays.push(ms); pending.push(fn); return 1; }, clear: () => {} };
  const refused = { failed: true, offline: false, error: "would clobber existing tag", errorKey: "update.fetch_failed", errorParams: { error: "would clobber existing tag" } };
  const auto = createAutoUpdater({ env, now: () => time, timers, check: async () => refused, install: async () => assert.fail("не ставить") });
  auto.start();
  assert.deepEqual(delays, [5_000]);
  await pending.shift()();
  assert.equal(auto.installPending().key, "update.fetch_failed", "причина — в полосе");
  assert.equal(delays.at(-1), 24 * 3600_000, "не каждый час");
  time += 3600_000;
  assert.deepEqual(await auto.run(), { skipped: "failed-recently" });
  // Нет сети — по-прежнему «offline» и повтор через час.
  const offline = createAutoUpdater({ env: { AGENT_CONSOLE_HOME: join(home, "other") }, check: async () => ({ failed: true, offline: true }), install: async () => assert.fail("не ставить") });
  markInstallPending({ AGENT_CONSOLE_HOME: join(home, "other") });
  assert.deepEqual(await offline.run(), { skipped: "offline" });
}));

test("незаконченная установка: git не читает папку — неудача с причиной; main переписан, номер старший или не известен — ставится вершина, как у установщика", () => withHome(async (home) => {
  const { markInstallPending } = await import("../console-core/install-finish.mjs");
  const env = { AGENT_CONSOLE_HOME: home };
  markInstallPending(env);
  const broken = createAutoUpdater({ env, check: async () => ({ supported: false, problem: "detected dubious ownership" }), install: async () => assert.fail("не ставить") });
  assert.equal((await broken.run()).failed, null);
  assert.equal(broken.installPending().key, "update.git_broken", "пометка не снята молча");
  for (const extra of [{ rewritten: true, latest: "1.3040.0" }, { latest: "2.0.0" }, { latest: null }]) {
    const home2 = mkdtempSync(join(tmpdir(), "liver-auto-"));
    try {
      const env2 = { AGENT_CONSOLE_HOME: home2 };
      markInstallPending(env2);
      const installed = [];
      const auto = createAutoUpdater({ env: env2, check: async () => info(extra), install: async (t) => { installed.push(t); } });
      assert.deepEqual(await auto.run(), { installed: SHA });
      assert.deepEqual(installed, [SHA]);
    } finally { removeTestDir(home2); }
  }
}));

// --- что помнит сервер (web-panel/server-update.mjs) -------------------------------

/** createUpdate на подставных часах: check() — ответ GitHub, due() — следующий отложенный ход. */
function serverUpdate(home, check, { apply = async () => ({}) } = {}) {
  const world = { time: Date.parse("2027-01-01T10:00:00Z"), checks: 0, armed: [] };
  const env = { AGENT_CONSOLE_HOME: home };
  const update = createUpdate({ env, clock: () => world.time, tr: (key) => key }, {
    updater: { check: () => { world.checks++; return check(world.checks); }, apply }, restartAfterUpdate: async () => {},
    partJobs: () => [],
    later: (fn, ms) => { world.armed.push({ fn, ms }); return {}; },
  });
  const call = (method, path, body) => update.routes.find(([m, re]) => m === method && re.test(path))[2](body);
  return { world, update, view: () => call("GET", "/api/update"), press: () => call("POST", "/api/update/check"), auto: (on) => call("PUT", "/api/update/auto", { auto: on }), install: (target) => call("POST", "/api/update", { target }) };
}
test("момент последней удачной проверки: сбой его не меняет, перезапуск не стирает; не клон — не проверка", () => withHome(async (home) => {
  const first = serverUpdate(home, async (n) => (n === 1 ? info() : offline()));
  const at = new Date(first.world.time).toISOString();
  assert.equal((await first.press()).checkedAt, at);
  first.world.time += 3600_000;
  const lost = await first.press();
  assert.deepEqual([lost.failed, lost.offline, lost.checkedAt], [true, true, at]);
  assert.equal((await serverUpdate(home, async () => offline()).view()).checkedAt, at, "после перезапуска без связи");
}));
test("проверок ещё не было: без связи и не через git — времени нет", () => withHome(async (home) => {
  assert.equal((await serverUpdate(home, async () => offline()).view()).checkedAt, null);
  assert.equal((await serverUpdate(home, async () => ({ supported: false, current: "1.3052.0", available: false })).view()).checkedAt, null);
}));

test("обновление оборвалось: панель говорит об этом словами, пока не нажали «Понятно»", () => withHome(async (home) => {
  const { update, view } = serverUpdate(home, async () => info());
  assert.deepEqual((await view()).problems, []);
  noteProblem(home, "update.recovered", { current: "1.5" });
  const [text] = (await view()).problems;
  assert.ok(text.includes("1.5") && !text.includes("update.recovered"), text);
  update.routes.find(([method, path]) => method === "POST" && path.test("/api/update/notice/dismiss"))[2]();
  assert.deepEqual((await view()).problems, []);
}));

const offline = () => Promise.reject(Object.assign(new Error("нет сети"), { offline: true }));

test("«нет связи» помнится 10 минут, а не сутки; отказ git и удачный ответ — сутки", () => withHome(async (home) => {
  const answers = { 1: offline, 2: () => Promise.reject(Object.assign(new Error("git"), { offline: false })), 3: async () => info() };
  const { world, view } = serverUpdate(home, (n) => answers[n]());
  assert.equal((await view()).offline, true);
  world.time += OFFLINE_TTL_MS - 1;
  assert.equal((await view()).offline, true);
  assert.equal(world.checks, 1, "срок не вышел — сеть не трогаем");
  world.time += 1;
  assert.deepEqual([(await view()).offline, world.checks], [false, 2], "связь появилась — ответ новый");
  world.time += 23 * 3600_000;
  await view();
  assert.equal(world.checks, 2, "отказ git сам не пройдёт — повтор через сутки");
  world.time += 3600_000;
  assert.equal((await view()).available, true);
  world.time += 23 * 3600_000;
  await view();
  assert.equal(world.checks, 3);
}));

test("неизвестный сбой проверки — не «нет связи»: причина видна, частых повторов нет, незаконченная установка ждёт сутки", () => withHome(async (home) => {
  const { finishInstall } = await import("../console-core/install-finish.mjs");
  const broken = () => Promise.reject(new Error("index file corrupt"));
  const { world, update, view } = serverUpdate(home, broken);
  update.startAutoUpdate();
  const shown = await view();
  assert.deepEqual([shown.failed, shown.offline, shown.error], [true, false, "index file corrupt"]);
  world.time += 23 * 3600_000;
  await view();
  assert.deepEqual([world.checks, world.armed], [1, []]);
  assert.equal((await finishInstall({ env: { AGENT_CONSOLE_HOME: home }, update: { checkForUpdate: broken } })).reason, "failed");
}));

test("проверки разом — один запрос к GitHub на всех, и на кнопку тоже; после неё кнопка спрашивает заново", () => withHome(async (home) => {
  let answer;
  const { world, view, press } = serverUpdate(home, () => new Promise((resolve) => { answer = resolve; }));
  const asked = [view(), press(), view()];
  assert.equal(world.checks, 1);
  answer(info());
  assert.deepEqual((await Promise.all(asked)).map((v) => v.latest), ["1.3054.0", "1.3054.0", "1.3054.0"]);
  const again = press();
  assert.equal(world.checks, 2);
  answer(info({ latest: "1.3055.0" }));
  assert.equal((await again).latest, "1.3055.0");
}));

test("версия встала, пока шла проверка, — её ответ о прежней версии не запоминается", () => withHome(async (home) => {
  const answers = [];
  const { world, view, install } = serverUpdate(home, () => new Promise((resolve) => { answers.push(resolve); }));
  const before = view();
  await install(SHA);
  answers[0](info());
  await before;
  const after = view();
  assert.equal(world.checks, 2);
  answers[1](info({ available: false }));
  assert.equal((await after).available, false);
}));

test("панель поднялась раньше сети — спрашивает снова сама, пока GitHub не ответит; незапущенный сервер сам не спрашивает", () => withHome(async (home) => {
  const { world, update, view } = serverUpdate(home, (n) => (n < 4 ? offline() : Promise.resolve(info())));
  await view();
  assert.deepEqual(world.armed, [], "цикл не запущен (проверки) — повторов нет");
  update.startAutoUpdate();
  world.time += OFFLINE_TTL_MS;
  await view();
  await view();
  assert.deepEqual(world.armed.map(({ ms }) => ms), [OFFLINE_TTL_MS], "повтор — один, сколько бы окон ни спросило");
  const next = async () => { const { fn } = world.armed.shift(); world.time += OFFLINE_TTL_MS; fn(); await view(); };
  await next();
  assert.equal(world.checks, 3);
  assert.equal(world.armed.length, 1, "связи всё нет — следующий повтор");
  await next();
  assert.deepEqual([world.checks, world.armed.length, (await view()).available], [4, 0, true], "ответил — повторов больше нет");
}));
