// Лимит подписки (состояние «ЛИМИТ», docs/ЭКСПЛУАТАЦИЯ.md): разбор отказа Codex и Claude,
// срок восстановления в разных формах, снятие по успешному ходу и по сроку, состояние у обеих
// панелей (служба Linux и macOS, снимок супервизора), строка «Требуют внимания» и текст
// человеку в Telegram на обоих языках. Проверки не зависят от пояса машины: ожидаемое время
// без пояса считается теми же местными часами.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  UNKNOWN_LIMIT_MS, clearUsageLimit, isUsageLimitText, limitActive, limitClock, limitText, limitUntil, noteUsageLimit, parseResetTime, parseUsageLimit,
} from "../console-core/usage-limit.mjs";
import { createWakePlan } from "../console-core/transcript-activity.mjs";
import { activityOfLines } from "./helpers/transcript.mjs";
import { sharedState } from "../console-core/claude-shared-facts.mjs";
import { activityOf } from "../console-core/service/fleet.mjs";
import { AGENT_STATES, readFleetStatus, statusPath } from "../console-core/agent-status.mjs";
import { translator } from "../console-core/i18n.mjs";
import { serviceText } from "../console-core/service-text.mjs";

const BASE = new Date(2026, 11, 27, 13, 58, 0).getTime(); // местные 13:58
const local = (y, m, d, h, min) => new Date(y, m, d, h, min, 0, 0).toISOString();

const CODEX_AT = "You've hit your usage limit. Upgrade to Pro (https://example.invalid/pricing), visit https://example.invalid/usage to purchase more credits or try again at 4:09 AM.";

test("лимит узнаётся по тексту отказа обоих CLI, а предел запросов API и разовый 429 — нет", () => {
  for (const text of [
    CODEX_AT, "You've hit your usage limit. Try again in 2 hours 13 minutes.", "Claude AI usage limit reached|1767225600",
    "5-hour limit reached ∙ resets 4am", "You've hit your limit · resets 4:30pm (Europe/Berlin)", "Weekly limit reached ∙ resets Mon 9am",
    '{"error":{"type":"usage_limit_reached","resets_in_seconds":600}}',
  ]) assert.equal(isUsageLimitText(text), true, text);
  for (const text of ["Rate limit reached for requests per min", "API Error: 429", "API Error: 529 Overloaded", "", null, "refresh token was revoked"]) {
    assert.equal(isUsageLimitText(text), false, String(text));
  }
  assert.equal(parseUsageLimit("API Error: 429"), null);
});

test("срок восстановления: время дня, «через», дата, эпоха, пояс в скобках, день недели", () => {
  const at = (text) => parseResetTime(text, { base: BASE });
  assert.equal(at(CODEX_AT), local(2026, 11, 28, 4, 9), "4:09 AM уже прошло сегодня — завтра");
  assert.equal(at("try again at 4:09 PM"), local(2026, 11, 27, 16, 9), "ещё сегодня");
  assert.equal(at("Try again in 2 hours 13 minutes."), new Date(BASE + (2 * 60 + 13) * 60_000).toISOString());
  assert.equal(at("try again in 1 day 3 hours"), new Date(BASE + 27 * 3600_000).toISOString());
  assert.equal(at("try again at Jan 3rd, 2027 4:09 AM."), local(2027, 0, 3, 4, 9));
  assert.equal(at("Claude AI usage limit reached|1767225600"), "2026-01-01T00:00:00.000Z");
  assert.equal(at('{"resets_in_seconds": 600}'), new Date(BASE + 600_000).toISOString());
  assert.equal(at("5-hour limit reached ∙ resets 4am"), local(2026, 11, 28, 4, 0));
  assert.equal(at("You've hit your limit · resets 4:30pm (Europe/Berlin)"), "2026-12-27T15:30:00.000Z", "пояс назван — по нему");
  assert.equal(at("resets 9am (UTC)"), "2026-12-28T09:00:00.000Z");
  // 27.12.2026 — воскресенье: «Mon 9am» — завтра, «Sun 9am» уже прошло — через неделю.
  assert.equal(at("Weekly limit reached ∙ resets Mon 9am"), local(2026, 11, 28, 9, 0));
  assert.equal(at("Weekly limit reached ∙ resets Sun 9am"), local(2027, 0, 3, 9, 0));
  for (const text of ["You've hit your usage limit.", "resets 5", "try again at 25:99", "try again later"]) assert.equal(at(text), null, text);
  assert.deepEqual(parseUsageLimit("usage limit reached", { at: BASE }), { at: new Date(BASE).toISOString(), until: null }, "срок не назван — неизвестен");
});

test("действует до срока; без срока — шесть часов после отказа; снимается успешным ходом", () => {
  const limit = { at: new Date(BASE).toISOString(), until: new Date(BASE + 3600_000).toISOString() };
  assert.equal(limitActive(limit, BASE + 60_000), true);
  assert.equal(limitActive(limit, BASE + 3600_000), false, "срок прошёл — лимита нет");
  assert.equal(limitUntil(limit, BASE), limit.until);
  assert.equal(limitUntil(limit, BASE + 2 * 3600_000), null);
  const unknown = { at: new Date(BASE).toISOString(), until: null };
  assert.equal(limitActive(unknown, BASE + UNKNOWN_LIMIT_MS - 1), true);
  assert.equal(limitActive(unknown, BASE + UNKNOWN_LIMIT_MS), false);
  assert.equal(limitActive(null), false);
  assert.equal(limitActive({ until: "мусор" }), false);

  const state = { usageLimit: null };
  assert.equal(noteUsageLimit(state, "Reconnecting… stream disconnected", { now: BASE }), null, "не лимит — состояние не трогается");
  assert.equal(state.usageLimit, null);
  const noted = noteUsageLimit(state, CODEX_AT, { now: BASE });
  assert.deepEqual(state.usageLimit, noted);
  assert.equal(noted.until, local(2026, 11, 28, 4, 9));
  assert.match(noted.message, /usage limit/);
  assert.equal(clearUsageLimit(state), true);
  assert.equal(state.usageLimit, null);
  assert.equal(clearUsageLimit(state), false);
});

test("транскрипт Claude: отказ «limit reached» — stallKind limit со сроком; будильник ждёт срока", () => {
  const stamp = new Date(BASE).toISOString();
  const record = (text, error = "rate_limit") => JSON.stringify({ type: "assistant", timestamp: stamp, error, isApiErrorMessage: true, message: { content: [{ type: "text", text }] } });
  const activity = activityOfLines([record("5-hour limit reached ∙ resets 4am")]);
  assert.equal(activity.stallKind, "limit");
  assert.deepEqual(activity.limit, { at: stamp, until: local(2026, 11, 28, 4, 0) });
  assert.equal(activityOfLines([record("API Error: 429")]).stallKind, "transient", "разовый 429 — обычный обрыв");
  assert.equal(activityOfLines([record("limit reached", "authentication_failed")]).stallKind, "auth", "разлогин важнее");

  assert.equal(sharedState(activity, { now: BASE + 60_000 }), "limit");
  assert.equal(sharedState(activity, { now: Date.parse(activity.limit.until) + 1 }), "api-stall", "срок прошёл — обычный обрыв, его будят");
  const plan = createWakePlan({ maxAttempts: 3, cooldownMs: 0 });
  assert.equal(plan.decide(activity, BASE + 60_000), "limit");
  assert.equal(plan.decide(activity, BASE + 120_000), "limit", "попытки не тратятся");
  assert.equal(plan.decide(activity, Date.parse(activity.limit.until) + 1), "wake");
});

test("служба Linux и macOS: Codex с usageLimit — limit со сроком, ход идёт — работает; общий режим и чаты — тоже", () => {
  const root = mkdtempSync(join(tmpdir(), "ac-limit-"));
  try {
    const now = Date.now();
    const until = new Date(now + 3600_000).toISOString();
    const cx = { kind: "codex", key: "codex:cx", stateDir: join(root, "cx") };
    mkdirSync(join(cx.stateDir, "state"), { recursive: true });
    writeFileSync(join(cx.stateDir, "state", "bridge.pid"), "7");
    const put = (state) => writeFileSync(join(cx.stateDir, "state", "state.json"), JSON.stringify(state));
    put({ usageLimit: { at: new Date(now).toISOString(), until } });
    assert.deepEqual(activityOf(cx, 7, { now }), { state: "limit", channel: true, chats: null, lastActivity: null, limit: { until, engine: "codex" } });
    put({ usageLimit: { at: new Date(now).toISOString(), until }, activeTurnId: "t" });
    assert.equal(activityOf(cx, 7, { now }).state, "working", "ход идёт — значит, пробует");
    put({ usageLimit: { at: new Date(now - 7200_000).toISOString(), until: new Date(now - 60_000).toISOString() } });
    assert.equal(activityOf(cx, 7, { now }).state, "idle", "срок прошёл");

    const shared = { kind: "claude", shared: true, key: "claude:sh", stateDir: join(root, "sh") };
    mkdirSync(join(shared.stateDir, "shared"), { recursive: true });
    writeFileSync(join(shared.stateDir, "shared", "status.json"), JSON.stringify({ pid: 7, updatedAt: new Date(now).toISOString(), state: "limit", limit: { at: new Date(now).toISOString(), until } }));
    assert.deepEqual(activityOf(shared, 7, { now }).limit, { until, engine: "claude" });

    const chats = { kind: "claude", key: "claude:ch", stateDir: join(root, "ch") };
    mkdirSync(join(chats.stateDir, "router"), { recursive: true });
    writeFileSync(join(chats.stateDir, "router", "status.json"), JSON.stringify({ pid: 7, updatedAt: new Date(now).toISOString(),
      chats: [{ key: "dm-1", state: "working" }, { key: "dm-2", state: "limit", limitUntil: until }] }));
    const seen = activityOf(chats, 7, { now });
    assert.deepEqual([seen.state, seen.limit], ["limit", { until, engine: "claude" }], "лимит общий для всех чатов");
  } finally { removeTestDir(root); }
});

test("снимок супервизора: limit со сроком и движком доходит до веба, у прочих — null; в каталоге — fix", () => {
  const root = mkdtempSync(join(tmpdir(), "ac-limit-snap-"));
  try {
    const env = { AGENT_CONSOLE_HOME: join(root, "home") };
    mkdirSync(join(root, "home", "runtime"), { recursive: true });
    const until = new Date(Date.now() + 3600_000).toISOString();
    writeFileSync(statusPath(env), JSON.stringify({ writtenAt: new Date().toISOString(), supervisor: { pid: process.pid }, agents: [
      { key: "codex:cx", kind: "codex", name: "cx", state: "limit", limit: { until, engine: "codex" } },
      { key: "claude:a", kind: "claude", name: "a", state: "limit", limit: { until: null, engine: "claude" } },
      { key: "claude:b", kind: "claude", name: "b", state: "idle", limit: { until, engine: "claude" } },
      { key: "claude:c", kind: "claude", name: "c", state: "working", chats: [{ key: "dm-5", state: "limit", limitUntil: until }] },
    ] }));
    const fleet = readFleetStatus(env);
    assert.equal(fleet.running, true);
    assert.deepEqual(fleet.agents.map((a) => a.limit), [{ until, engine: "codex" }, { until: null, engine: "claude" }, null, null]);
    assert.equal(fleet.agents[3].chats[0].limitUntil, until);
    const state = AGENT_STATES.find((s) => s.code === "limit");
    assert.deepEqual(state.fix, { page: "agent", label: state.fix.label });
    assert.equal(state.tone, "warn");
  } finally { removeTestDir(root); }
});

test("слова о лимите: «Требуют внимания» и Telegram на обоих языках, со временем и без", () => {
  const ru = translator("ru");
  const en = translator("en");
  const until = "2026-12-28T01:09:00.000Z";
  const now = Date.parse("2026-12-28T00:10:00.000Z");
  assert.equal(limitClock(until, { lang: "ru", now, zone: "UTC" }), "01:09");
  assert.match(limitClock(until, { lang: "ru", now: Date.parse("2026-12-26T10:00:00Z"), zone: "UTC" }), /28.*01:09/, "не сегодня — с датой");
  const attention = limitText(ru, { engine: "codex", until }, { lang: "ru", now, zone: "UTC" });
  assert.equal(attention, ru("limit.attention.until", { service: "ChatGPT", time: "01:09" }));
  assert.match(attention, /ChatGPT/);
  assert.match(attention, /01:09/);
  assert.equal(limitText(en, { engine: "claude", until: null }, { lang: "en" }), en("limit.attention.unknown", { service: "Claude" }));
  const telegram = serviceText(limitText(en, { engine: "codex", until }, { kind: "telegram", lang: "en", now, zone: "UTC" }), en);
  assert.ok(telegram.startsWith(en("panel.service_prefix")), "служебное — с пометкой панели");
  assert.match(telegram, /ChatGPT/);
  assert.doesNotMatch(telegram, /Upgrade to Pro|usage limit\./, "не сырой текст OpenAI");
  for (const t of [ru, en]) for (const key of ["limit.telegram.until", "limit.telegram.unknown", "limit.attention.until", "limit.attention.unknown"]) assert.notEqual(t(key), key, key);
});
