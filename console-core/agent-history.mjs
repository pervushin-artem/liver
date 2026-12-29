// История агента для вкладки «История» карточки (GET /api/agents/<id>/history): что с агентом
// случалось — запуски и остановки, сон, падения, лимит подписки, смена модели и движка, правки
// настроек и доступа в панели, таймеры, решения владельца о разрешениях. Новые сверху.
//
// Хранение — свой журнал на агента: <каталог консоли>/agent-history/<id>.jsonl, строка — JSON
// { id, time, kind, params }. Только дописывание; файл больше HISTORY_MAX_BYTES уходит в
// <id>.jsonl.1 (прежний .1 пропадает) — на диске не больше двух частей. Пишут его те, кто
// совершает действие:
//   - супервизоры — смену состояния (kind state): служба Linux и macOS (service/service.mjs,
//     createStateRecorder) и супервизор Windows (panel/agent-status.ps1,
//     Update-AgentHistoryStates) — одинаково, по полю history в console-core/agent-states.json;
//   - веб-панель — действия пульта, настройки, модель, движок, доступ, роль, токен, создание;
//   - ядро таймеров (timers.mjs) — завести, убрать, пауза, возобновить (панель и сам агент);
//   - роутер чатов — решение владельца по вопросу о разрешении.
// В журнал не идёт ни текст сообщений, ни id людей, ни токены: только вид события и короткие
// параметры (название таймера, имя модели, движок, названия полей). Текст для человека —
// ключами history.* (locales/<язык>/history.json) при чтении, на языке панели.

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { engineOf, knownEngine } from "./engines.mjs";
import { stripBom } from "./fsutil.mjs";
import { consoleHome } from "./paths.mjs";
import { limitClock } from "./usage-limit.mjs";

export const HISTORY_DIR = "agent-history";
export const HISTORY_MAX_BYTES = 256 * 1024;
export const HISTORY_PAGE = 50;
export const HISTORY_PAGE_MAX = 200;
/** Виды событий. Неизвестный вид не пишется: опечатка не должна молча копить мусор. */
export const HISTORY_KINDS = Object.freeze(["state", "action", "created", "settings", "model", "engine", "access", "prompt", "token", "timer", "permission"]);

const AGENT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ENTRY_ID = /^[0-9a-z]{6,12}-[0-9a-f]{6}$/;
const here = dirname(fileURLToPath(import.meta.url));

/**
 * Класс состояния для истории — поле history в agent-states.json (его же читает супервизор
 * Windows). null — состояние не отмечается (переходное: «запускается», «в очереди»):
 * в истории остаётся прежний класс. «Работает» и «простаивает» — один класс running:
 * каждый ход в историю не идёт.
 */
export const STATE_CLASSES = Object.freeze(Object.fromEntries(
  JSON.parse(stripBom(readFileSync(join(here, "agent-states.json"), "utf8"))).states.map((s) => [s.code, s.history ?? null]),
));
export const HISTORY_CLASSES = Object.freeze([...new Set(Object.values(STATE_CLASSES).filter(Boolean))]);
export const stateClass = (code) => STATE_CLASSES[code] ?? null;

export function historyDir(env = process.env) { return join(consoleHome(env), HISTORY_DIR); }
export function historyFile(agentId, env = process.env) { return join(historyDir(env), `${agentId}.jsonl`); }

const short = (value, max = 80) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** Параметры — только плоские короткие значения: строки, числа, булевы, списки строк. */
function cleanParams(params) {
  const out = {};
  for (const [key, value] of Object.entries(params ?? {})) {
    if (!/^[a-zA-Z]{1,24}$/.test(key) || value === undefined || value === null) continue;
    if (typeof value === "string") out[key] = short(value);
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "boolean") out[key] = value;
    else if (Array.isArray(value)) out[key] = value.filter((x) => typeof x === "string").slice(0, 20).map((x) => short(x, 40));
  }
  return out;
}

/**
 * Дописать событие. Никогда не бросает: история — удобство, сбой записи не должен ронять
 * ни запуск, ни правку настроек. Возвращает запись или null.
 */
export function recordEvent(agentId, kind, params = {}, { env = process.env, now = new Date(), maxBytes = HISTORY_MAX_BYTES } = {}) {
  try {
    if (!AGENT_ID.test(String(agentId ?? "")) || !HISTORY_KINDS.includes(kind)) return null;
    const time = new Date(now);
    const entry = { id: `${time.getTime().toString(36)}-${randomBytes(3).toString("hex")}`, time: time.toISOString(), kind, params: cleanParams(params) };
    const file = historyFile(agentId, env);
    mkdirSync(dirname(file), { recursive: true });
    try { if (statSync(file).size > maxBytes) renameSync(file, `${file}.1`); } catch { /* файла ещё нет */ }
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
    return entry;
  } catch { return null; }
}

/** Строки журнала по порядку записи; битые и чужого вида пропускаются. */
function readAll(agentId, env) {
  if (!AGENT_ID.test(String(agentId ?? ""))) return [];
  const file = historyFile(agentId, env);
  const out = [];
  for (const path of [`${file}.1`, file]) {
    let text;
    try { text = readFileSync(path, "utf8"); } catch { continue; }
    for (const line of stripBom(text).split("\n")) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || typeof entry !== "object" || !HISTORY_KINDS.includes(entry.kind) || !ENTRY_ID.test(String(entry.id))
        || !Number.isFinite(Date.parse(entry.time))) continue;
      out.push({ id: entry.id, time: entry.time, kind: entry.kind, params: entry.params && typeof entry.params === "object" && !Array.isArray(entry.params) ? entry.params : {} });
    }
  }
  return out;
}

/** Страница истории, новые сверху. before — id последней показанной записи. */
export function readEvents(agentId, { env = process.env, before = null, limit = HISTORY_PAGE } = {}) {
  const size = Math.min(Math.max(1, Number.parseInt(limit, 10) || HISTORY_PAGE), HISTORY_PAGE_MAX);
  const all = readAll(agentId, env).reverse();
  let from = 0;
  if (before) {
    const at = all.findIndex((e) => e.id === before);
    // Записи уже нет (ушла с ротацией) — по времени из id.
    from = at >= 0 ? at + 1 : all.findIndex((e) => e.id < String(before));
    if (from < 0) from = all.length;
  }
  const entries = all.slice(from, from + size);
  return { entries, more: from + size < all.length };
}

/** Последний отмеченный класс состояния агента (с диска): после перезапуска супервизора не повторять его. */
export function lastStateClass(agentId, env = process.env) {
  return lastStateEntry(agentId, env)?.state ?? null;
}

/** Последняя запись класса состояния: { state, time } или null — с какого момента агент в этом классе. */
export function lastStateEntry(agentId, env = process.env) {
  const all = readAll(agentId, env);
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].kind !== "state") continue;
    const state = String(all[i].params.state ?? "");
    return state ? { state, time: all[i].time } : null;
  }
  return null;
}

/**
 * Запись смен состояния для супервизора: note(rows) на каждом снимке. rows — { agentId, engine,
 * state, limitUntil? }; агенты без движка (секретарь) не передаются. Пишется только смена класса.
 */
export function createStateRecorder({ env = process.env, now = () => Date.now() } = {}) {
  const seen = new Map();
  return {
    note(rows) {
      for (const { agentId, engine, state, limitUntil } of rows ?? []) {
        const cls = stateClass(state);
        if (!cls || !AGENT_ID.test(String(agentId ?? ""))) continue;
        if (!seen.has(agentId)) seen.set(agentId, lastStateClass(agentId, env));
        const from = seen.get(agentId);
        if (from === cls) continue;
        seen.set(agentId, cls);
        recordEvent(agentId, "state", { state: cls, from, ...(cls === "limit" ? { engine, until: limitUntil || undefined } : {}) }, { env, now: new Date(now()) });
      }
    },
  };
}

// --- текст для человека ----------------------------------------------------------------

/** «Снова работает» — разными словами, смотря откуда агент вернулся. */
const RUNNING_FROM = { sleeping: "woke", limit: "limit_over", crashed: "recovered", "crash-loop": "recovered", "api-stall": "stall_over", "need-login": "login_ok" };
/** Поля реестра, правку которых история называет словами. Прочие — «другие настройки». */
export const SETTING_FIELDS = Object.freeze(["purpose", "role", "project", "enabled", "chatRouting", "browser", "effort", "sandbox", "networkAccess", "approvalPolicy", "allowNoIsolation"]);
const ACCESS_CHANGES = ["user-added", "user-removed", "dm-policy", "group-added", "group-removed", "approved", "reverted", "disabled"];
const TIMER_CHANGES = ["added", "removed", "paused", "resumed", "changed"];

/** Подписи для ключей, которые собираются из частей: так их видит tests/test-i18n.mjs. */
function stateText(cls, from) {
  const keys = {
    running: "history.state.running", sleeping: "history.state.sleeping", stopped: "history.state.stopped", disabled: "history.state.disabled",
    crashed: "history.state.crashed", "crash-loop": "history.state.crash_loop", limit: "history.state.limit", "api-stall": "history.state.api_stall",
    "need-login": "history.state.need_login", "need-token": "history.state.need_token", "no-channel": "history.state.no_channel",
    "trust-prompt": "history.state.trust_prompt", duplicate: "history.state.duplicate", "access-blocked": "history.state.access_blocked",
    "isolation-blocked": "history.state.isolation_blocked", "loop-paused": "history.state.loop_paused",
  };
  if (cls === "running") {
    const back = { woke: "history.state.running.woke", limit_over: "history.state.running.limit_over", recovered: "history.state.running.recovered",
      stall_over: "history.state.running.stall_over", login_ok: "history.state.running.login_ok" }[RUNNING_FROM[from]];
    if (back) return back;
    return from ? "history.state.running.started" : keys.running;
  }
  return keys[cls] ?? "history.state.other";
}

const ACTION_KEYS = {
  start: "history.action.start", stop: "history.action.stop", restart: "history.action.restart", wake: "history.action.wake",
  model: "history.action.model", timers: "history.action.timers", "chat-stop": "history.action.chat_stop", "chat-restart": "history.action.chat_restart",
  "chat-reset-context": "history.action.chat_reset", "chat-resume-loop": "history.action.chat_resume",
};
const FIELD_KEYS = {
  purpose: "history.field.purpose", role: "history.field.role", project: "history.field.project", enabled: "history.field.enabled",
  chatRouting: "history.field.chat_routing", browser: "history.field.browser", effort: "history.field.effort", sandbox: "history.field.sandbox",
  networkAccess: "history.field.network", approvalPolicy: "history.field.approvals", allowNoIsolation: "history.field.no_isolation",
};
const ACCESS_KEYS = {
  "user-added": "history.access.user_added", "user-removed": "history.access.user_removed", "dm-policy": "history.access.dm_policy",
  "group-added": "history.access.group_added", "group-removed": "history.access.group_removed", approved: "history.access.approved",
  reverted: "history.access.reverted", disabled: "history.access.disabled",
};
const TIMER_KEYS = {
  added: "history.timer.added", removed: "history.timer.removed", paused: "history.timer.paused", resumed: "history.timer.resumed", changed: "history.timer.changed",
};
const engineName = (id) => knownEngine(id)?.label ?? short(id, 20);
const byText = (t, by) => (by === "agent" ? t("history.by.agent") : by === "owner" ? t("history.by.owner") : "");

/**
 * Запись журнала → строка вкладки: { key, params } (для разбора) и text, detail — на языке t.
 * lang — для времени в подробностях (срок лимита).
 */
export function describeEvent(entry, t, { lang = "ru", now = Date.now() } = {}) {
  const p = entry.params ?? {};
  let key = "history.unknown";
  let params = {};
  let detail = "";
  let tone = "";
  switch (entry.kind) {
    case "state": {
      key = stateText(String(p.state ?? ""), p.from ? String(p.from) : null);
      tone = ["crashed", "crash-loop", "need-login", "need-token", "access-blocked", "isolation-blocked"].includes(p.state) ? "bad"
        : ["limit", "api-stall", "no-channel", "trust-prompt", "duplicate", "loop-paused"].includes(p.state) ? "warn" : "";
      if (p.state === "limit") {
        const service = (knownEngine(p.engine) ?? engineOf(undefined)).service;
        const time = p.until ? limitClock(p.until, { lang, now }) : "";
        detail = time ? t("history.detail.limit_until", { time }) : t("history.detail.limit_unknown");
        params = { service };
      }
      break;
    }
    case "action":
      key = ACTION_KEYS[p.action] ?? "history.action.other";
      params = p.action === "model" ? { model: short(p.model, 60) } : {};
      if (p.ok === false) { detail = t("history.detail.failed"); tone = "warn"; }
      break;
    case "created":
      key = "history.created";
      params = { engine: engineName(p.engine) };
      break;
    case "settings": {
      const known = (Array.isArray(p.fields) ? p.fields : []).filter((f) => FIELD_KEYS[f]);
      key = "history.settings";
      params = {};
      detail = known.length ? known.map((f) => t(FIELD_KEYS[f])).join(", ") : t("history.field.other");
      if (known.length === 1 && known[0] === "enabled" && typeof p.enabled === "boolean") key = p.enabled ? "history.settings.enabled" : "history.settings.disabled";
      if (key !== "history.settings") detail = "";
      break;
    }
    case "model":
      key = p.from ? "history.model" : "history.model.set";
      params = { from: short(p.from, 60), to: short(p.to, 60) };
      break;
    case "engine":
      key = "history.engine";
      params = { from: engineName(p.from), to: engineName(p.to) };
      break;
    case "access":
      key = ACCESS_KEYS[p.change] ?? "history.access.other";
      if (p.change === "dm-policy" && p.policy) {
        const label = `access.policy.${short(p.policy, 20)}`;
        detail = t("history.detail.dm_policy", { policy: typeof t.has === "function" && t.has(label) ? t(label) : short(p.policy, 20) });
      }
      break;
    case "prompt": key = "history.prompt"; break;
    case "token": key = "history.token"; break;
    case "timer":
      key = TIMER_KEYS[p.change] ?? "history.timer.changed";
      params = { title: short(p.title, 60) };
      detail = byText(t, p.by);
      break;
    case "permission":
      key = p.decision === "allow" ? "history.permission.allowed" : p.decision === "timeout" ? "history.permission.timeout" : "history.permission.denied";
      params = { tool: short(p.tool, 40) || "?" };
      tone = p.decision === "allow" ? "" : "warn";
      break;
    default: break;
  }
  return { id: entry.id, time: entry.time, kind: entry.kind, key, params, text: t(key, params), ...(detail ? { detail } : {}), ...(tone ? { tone } : {}) };
}

/** Все ключи, которые может дать describeEvent: их наличие в словарях держит тест. */
export function historyKeys() {
  const keys = new Set(["history.unknown", "history.state.other", "history.action.other", "history.created", "history.settings", "history.settings.enabled",
    "history.settings.disabled", "history.field.other", "history.model", "history.model.set", "history.engine", "history.access.other", "history.prompt",
    "history.token", "history.permission.allowed", "history.permission.denied", "history.permission.timeout", "history.detail.limit_until",
    "history.detail.limit_unknown", "history.detail.failed", "history.detail.dm_policy", "history.by.agent", "history.by.owner"]);
  for (const cls of HISTORY_CLASSES) {
    for (const from of [null, "stopped", ...Object.keys(RUNNING_FROM)]) keys.add(stateText(cls, from));
  }
  for (const k of [...Object.values(ACTION_KEYS), ...Object.values(FIELD_KEYS), ...Object.values(ACCESS_KEYS), ...Object.values(TIMER_KEYS)]) keys.add(k);
  return [...keys].sort();
}

export { ACCESS_CHANGES, TIMER_CHANGES };
