// Что владелец делает с самой панелью из Telegram (/liver — telegram-liver.mjs, просьба агента —
// liver-ask.mjs) и что она о себе говорит. Новое действие — запись LIVER_ACTIONS и её тексты
// liver.action.<id>.button, .ask, .doing в словарях; приёмники, кнопки и просьба агента берут её сами.
//
// Здесь нет и не должно быть того, что меняет, кто и как управляет панелью: списков доступа, токенов,
// ролей, второго фактора (docs/БЕЗОПАСНОСТЬ.md, «Telegram: личка, группы, инъекции»).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { clockText, isPaused, readPause } from "./agent-pause.mjs";
import { AGENT_STATES, readFleetStatus } from "./agent-status.mjs";
import { currentVersion } from "./code-version.mjs";
import { formatVersion } from "./version.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * id — до 8 знаков a-z0-9 (данные кнопки Telegram). command — действие службы с её ответом; job — дело
 * панели (liver-jobs.mjs), итог приходит отдельно. available(facts) — есть ли что делать. checked — узнать
 * это можно только проверкой (check): до неё в меню действия нет, а попросить его можно. stopsAsker —
 * действие останавливает и того, кто спрашивал: об успехе скажет не он.
 */
export const LIVER_ACTIONS = Object.freeze([
  { id: "restart", job: true, available: () => true },
  { id: "update", job: true, checked: true, available: (facts) => Boolean(facts.update?.available) },
  { id: "pause", command: { action: "pause", value: "on" }, stopsAsker: true, available: (facts) => !facts.paused && !facts.resuming },
  { id: "resume", command: { action: "pause", value: "off" }, available: (facts) => facts.paused },
  { id: "sleepoff", command: { action: "sleep", value: "off" }, available: (facts) => facts.sleep === true },
  { id: "sleepon", command: { action: "sleep", value: "on" }, available: (facts) => facts.sleep === false },
  { id: "winnew", job: true, checked: true, available: (facts) => Boolean(facts.window?.ready && !facts.window.on) },
  { id: "winold", job: true, checked: true, available: (facts) => Boolean(facts.window?.ready && facts.window.on) },
]);

export const liverAction = (id) => LIVER_ACTIONS.find((action) => action.id === id) ?? null;
/** Номер новой версии; его история без меток — начало правки, как в окне обновления. */
const updateName = ({ latest, target }) => (latest ? formatVersion(latest) : String(target ?? "").slice(0, 7));

/** Вопрос о действии. Непроверенное обновление — без номера; историю на GitHub переписали — сказать до согласия. */
export function askText(action, facts, t) {
  if (action.id !== "update") return t(`liver.action.${action.id}.ask`);
  if (!facts.update?.available) return t("liver.ask.update");
  const text = t("liver.action.update.ask", { version: updateName(facts.update) });
  return facts.update.rewritten ? `${text}\n\n${t("update.rewritten_note")}` : text;
}

/** Почему действие сейчас ни к чему (mayRun — нет). */
export function whyNot(action, facts, t) {
  if (action.id === "update" && (!facts.update || facts.update.reason)) return t("liver.status.update.unknown", { reason: facts.update?.reason || t("liver.status.update.no_answer") });
  if (action.id === "winnew" && !facts.window?.on) return t("liver.job.window.not_ready");
  return t("liver.telegram.nothing");
}

/** Есть ли что делать; того, что ещё не проверено, не отрицает. */
export const mayRun = (action, facts) => (action.checked && !facts.checked) || action.available(facts);

// Состояния — четырьмя словами: подробности — в панели.
const GROUP_OF_TONE = { working: "working", idle: "idle", online: "idle", transition: "idle", sleep: "sleeping", reserve: "off", down: "off", off: "off" };
const TONES = new Map(AGENT_STATES.map((state) => [state.code, state.tone]));
const MAX_NAMES = 5;

/** Что известно сразу, по файлам панели. Проверенное службой (update, window) добавляет тот, кто проверял. */
export function liverFacts(env = process.env) {
  const fleet = readFleetStatus(env);
  const pause = readPause(env);
  const counts = { working: 0, idle: 0, sleeping: 0, off: 0 };
  const attention = [];
  for (const agent of fleet.agents) {
    const group = GROUP_OF_TONE[TONES.get(agent.state)];
    if (group) counts[group]++;
    else attention.push({ name: agent.name, state: agent.state });
  }
  return {
    version: formatVersion(currentVersion(ROOT)), running: fleet.running, starting: fleet.reason === "starting", sleep: fleet.sleepEnabled, counts, attention,
    paused: isPaused(pause), resuming: pause.state === "resuming", until: isPaused(pause) && pause.until ? clockText(pause.until, new Date().toISOString()) : "", checked: false,
  };
}

function updateLine({ update, checked }, t) {
  if (!checked) return t("liver.status.update.checking");
  if (!update || update.reason) return t("liver.status.update.unknown", { reason: update?.reason || t("liver.status.update.no_answer") });
  return update.available ? t("liver.status.update.available", { latest: updateName(update) }) : t("liver.status.update.none");
}

/** Состояние панели словами. */
export function liverStatusText(facts, t) {
  const lines = [t("liver.status.head", { version: facts.version })];
  if (!facts.running) return [...lines, t(facts.starting ? "liver.status.service.starting" : "liver.status.service.down")].join("\n");
  lines.push(updateLine(facts, t), t("liver.status.service.running"), t("liver.status.agents", facts.counts));
  if (facts.attention.length) {
    const names = facts.attention.slice(0, MAX_NAMES).map(({ name, state }) => `${name} (${t(state === "unknown" ? "liver.status.unknown_state" : `state.${state}.label`)})`);
    lines.push(t("liver.status.attention", { names: names.join(", ") + (facts.attention.length > MAX_NAMES ? "…" : "") }));
  }
  if (facts.paused) lines.push(facts.until ? t("liver.status.pause.until", { time: facts.until }) : t("liver.status.pause.on"));
  else if (facts.resuming) lines.push(t("liver.status.pause.resuming"));
  if (facts.sleep !== null) lines.push(t(facts.sleep ? "liver.status.sleep.on" : "liver.status.sleep.off"));
  return lines.join("\n");
}
