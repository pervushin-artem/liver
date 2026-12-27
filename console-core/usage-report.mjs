#!/usr/bin/env node
// Расход подписки Claude для агента: «сколько израсходовано и когда сбросится».
//
//   node console-core/usage-report.mjs [--home <AGENT_CONSOLE_HOME>] [--json]
//
// Агент читает расход через эту команду, а не файлом: usage.json лежит в каталоге
// консоли, который закрыт для агентов целиком (там реестр, секрет панели и 2FA).
// Команда отдаёт ТОЛЬКО расход — данных проектов в снимке нет.
//
// Как агенту об этом сказано — раздел «Расход подписки» памятки
// console-core/agent-guide.md (её собирает Get-AgentGuide в panel/agent-config.ps1).

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { translator } from "./i18n.mjs";
import { USAGE_STALE_MINUTES, readUsage, usagePath } from "./usage.mjs";

import { isMain } from "./platform/is-main.mjs";
const HERE = dirname(fileURLToPath(import.meta.url));

// Отчёт читает агент и пересказывает владельцу (console-core/agent-guide.md), поэтому
// он всегда по-русски, как памятка агента. Тексты всё равно в словаре (locales/*/cli.json):
// usageReport(env, now, t) умеет и другой язык.
let RU = null;
const ru = () => (RU ??= translator("ru"));

function pad(n) { return String(n).padStart(2, "0"); }

/** Местное время машины: «31.10 15:00». Часовой пояс — системный. */
export function localStamp(date, { withYear = false } = {}) {
  const day = `${pad(date.getDate())}.${pad(date.getMonth() + 1)}${withYear ? `.${date.getFullYear()}` : ""}`;
  return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function humanDuration(minutes, t = ru()) {
  const total = Math.max(0, Math.round(minutes));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const mins = total % 60;
  if (days) return t("cli.usage.days", { days, hours });
  if (hours) return t("cli.usage.hours", { hours, mins });
  return t("cli.usage.mins", { mins });
}

function windowLine(label, window, now, t) {
  if (!window) return t("cli.usage.no_data", { label });
  const used = `${Math.round(window.used_percentage)}%`;
  if (window.resets_at === null) return t("cli.usage.no_reset", { label, used });
  const resets = new Date(window.resets_at * 1000);
  if (window.expired) {
    return t("cli.usage.expired", { label, at: localStamp(resets), used });
  }
  return t("cli.usage.window", { label, used, at: localStamp(resets), left: humanDuration((resets - now) / 60000, t) });
}

export function usageReport(env = process.env, now = new Date(), t = ru()) {
  const usage = readUsage(env, now);
  if (!usage) {
    return t("cli.usage.none");
  }
  const captured = new Date(usage.captured_at);
  const lines = [
    t("cli.usage.head", { at: localStamp(captured, { withYear: true }), age: humanDuration(usage.age_minutes, t) }),
    windowLine(t("cli.usage.five_hour"), usage.five_hour, now, t),
    windowLine(t("cli.usage.week"), usage.seven_day, now, t),
  ];
  if (usage.stale) {
    lines.push(t("cli.usage.stale", { minutes: USAGE_STALE_MINUTES }));
  }
  return lines.join("\n");
}

/** Команда для агента — с прямыми слэшами: её исполняет и bash, и PowerShell. */
export function usageCommand(home) {
  const script = join(HERE, "usage-report.mjs").replace(/\\/g, "/");
  return `node "${script}" --home "${String(home).replace(/\\/g, "/")}"`;
}

if (isMain(import.meta.url)) {
  const index = process.argv.indexOf("--home");
  const env = { ...process.env };
  if (index > 0 && process.argv[index + 1]) env.AGENT_CONSOLE_HOME = process.argv[index + 1];
  if (process.argv.includes("--json")) process.stdout.write(`${JSON.stringify(readUsage(env))}\n`);
  else process.stdout.write(`${usageReport(env)}\n`);
}
