// Расход подписки для агента Codex — копией в его собственный каталог.
//
// Снимок расхода (usage.json) лежит в каталоге консоли, а его песочница Codex
// закрывает запретом "none" целиком: там реестр, секрет веб-панели и 2FA
// (panel/agent-isolation.ps1, Get-CodexIsolationPlan). Команда расхода
// (console-core/usage-report.mjs) внутри песочницы поэтому получала «Отказано в
// доступе». Открывать ради неё каталог консоли нельзя.
//
// Мост работает ВНЕ песочницы: перед каждым ходом он кладёт копию снимка в
// state\usage\usage.json агента (это его свой каталог, песочница его читает), а
// команда в памятке Codex смотрит туда (--home …\state\usage). В копии — только
// расход: окна и время снимка; кто из агентов его записал (agent_id) — нет: это
// имя агента, возможно, чужого проекта.
//
// Возвращает, что произошло, — разные исходы различимы: "copied", "removed"
// (снимка нет — копия убрана, команда честно скажет «данных нет», а не покажет
// вчерашнее), "unchanged" (нечего копировать и нечего убирать), "failed".

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { formatError } from "./bridge-util.mjs";

const WINDOWS = ["five_hour", "seven_day"];

export function usageMirrorPath(stateDir) {
  return join(stateDir, "usage", "usage.json");
}

export function mirrorUsage(sourceFile, stateDir) {
  const target = usageMirrorPath(stateDir);
  try {
    if (!sourceFile || !existsSync(sourceFile)) {
      if (!existsSync(target)) return { outcome: "unchanged" };
      rmSync(target, { force: true });
      return { outcome: "removed" };
    }
    const raw = JSON.parse(readFileSync(sourceFile, "utf8").replace(/^﻿/, ""));
    const copy = { captured_at: typeof raw?.captured_at === "string" ? raw.captured_at : null };
    for (const name of WINDOWS) {
      const w = raw?.[name];
      if (w && typeof w === "object" && Number.isFinite(Number(w.used_percentage))) {
        copy[name] = { used_percentage: Number(w.used_percentage), resets_at: Number.isFinite(Number(w.resets_at)) ? Number(w.resets_at) : null };
      }
    }
    mkdirSync(dirname(target), { recursive: true });
    const temporary = `${target}.tmp-${process.pid}`;
    writeFileSync(temporary, `${JSON.stringify(copy)}\n`, "utf8");
    renameSync(temporary, target);
    return { outcome: "copied" };
  } catch (error) {
    return { outcome: "failed", error: formatError(error) };
  }
}
