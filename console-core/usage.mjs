// Расход подписки Claude: окно 5 часов и неделя.
//
// Источник документированный: Claude Code передаёт команде строки состояния
// (statusLine) JSON на stdin, и у подписчиков Pro/Max в нём есть
//   rate_limits.five_hour.{used_percentage, resets_at}
//   rate_limits.seven_day.{used_percentage, resets_at}     (resets_at — epoch, с)
// Поле появляется только после первого ответа API, и любое из окон может
// отсутствовать. Подписка у флота одна, поэтому файл один на всех агентов:
// %AGENT_CONSOLE_HOME%\usage.json, побеждает самый свежий снимок.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic, stripBom } from "./fsutil.mjs";
import { translator } from "./i18n.mjs";
import { consoleHome } from "./paths.mjs";

export const USAGE_STALE_MINUTES = 15;

export function usagePath(env = process.env) {
  return join(consoleHome(env), "usage.json");
}

function window(raw) {
  if (!raw || typeof raw !== "object") return null;
  const used = Number(raw.used_percentage);
  if (!Number.isFinite(used)) return null;
  const resets = Number(raw.resets_at);
  return { used_percentage: Math.round(used * 10) / 10, resets_at: Number.isFinite(resets) ? resets : null };
}

/** Снимок из stdin строки состояния; null — расхода в нём нет. */
export function usageFromStatusInput(input, agentId = "", now = new Date()) {
  const limits = input?.rate_limits;
  if (!limits || typeof limits !== "object") return null;
  const fiveHour = window(limits.five_hour);
  const sevenDay = window(limits.seven_day);
  if (!fiveHour && !sevenDay) return null;
  return { five_hour: fiveHour, seven_day: sevenDay, captured_at: now.toISOString(), agent_id: String(agentId || "") };
}

function readRaw(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(stripBom(readFileSync(path, "utf8"))); } catch { return null; }
}

/** Записывает снимок, если он не старше лежащего. Возвращает true, если записал. */
export function recordUsage(snapshot, env = process.env) {
  if (!snapshot) return false;
  const path = usagePath(env);
  const current = readRaw(path);
  if (current?.captured_at && Date.parse(current.captured_at) > Date.parse(snapshot.captured_at)) return false;
  writeFileAtomic(path, `${JSON.stringify(snapshot)}\n`);
  return true;
}

/**
 * Для показа. Окно, чей срок сброса уже прошёл, помечается expired: его процент
 * относится к прошлому окну, и показывать его как текущий — врать.
 * stale — снимок давно не обновлялся (агенты спят): цифра верна на момент снимка.
 */
export function readUsage(env = process.env, now = new Date()) {
  const raw = readRaw(usagePath(env));
  if (!raw?.captured_at) return null;
  const nowSeconds = now.getTime() / 1000;
  const shape = (w) => (w ? { ...w, expired: w.resets_at !== null && w.resets_at <= nowSeconds } : null);
  const ageMinutes = Math.max(0, (now.getTime() - Date.parse(raw.captured_at)) / 60000);
  return {
    five_hour: shape(raw.five_hour),
    seven_day: shape(raw.seven_day),
    captured_at: raw.captured_at,
    agent_id: raw.agent_id ?? "",
    age_minutes: Math.round(ageMinutes),
    stale: ageMinutes > USAGE_STALE_MINUTES,
  };
}

/** Короткая строка: «5ч 34% · нед 12%». */
export function formatUsage(usage, t = translator("ru")) {
  if (!usage) return "";
  const parts = [];
  if (usage.five_hour) parts.push(t("registry.usage.five_hour", { percent: Math.round(usage.five_hour.used_percentage) }));
  if (usage.seven_day) parts.push(t("registry.usage.week", { percent: Math.round(usage.seven_day.used_percentage) }));
  return parts.join(" · ");
}
